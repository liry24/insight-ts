/* oxlint-disable no-await-in-loop -- packed consumers intentionally run in isolated directories */

import { access, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { bunCache, installConsumer, packTarball, run, tempEnv } from './shared/pack.ts'

interface Consumer {
    dependencies: readonly string[]
    files: Readonly<Record<string, string>>
    forbiddenDependencies?: readonly string[]
    name: string
    /** Build, type-check the server, and exercise the production server over HTTP. */
    nuxt?: 2 | 3
}

const packageRoot = join(import.meta.dir, '..')
const cache = bunCache()
const root = await mkdtemp(join(tmpdir(), 'insight-ts-consumers-'))

const coreSource = `import { createInsight, defineInsightConfig, defineProvider, InsightError, relayEvents } from 'insight-ts'
import { createBrowserInsight } from 'insight-ts/browser'
import { cloudflareAnalyticsEngine, cloudflareWebAnalytics } from 'insight-ts/cloudflare'
import { googleSearchConsole } from 'insight-ts/google-search-console'
import { createHistory } from 'insight-ts/history'
import { defineLogAdapter } from 'insight-ts/logs'
import { defineMetricAdapter, type MetricProjection } from 'insight-ts/metrics'
import { createOpenTelemetryInstrumentation } from 'insight-ts/opentelemetry'
import { defineTraceAdapter } from 'insight-ts/traces'

const time = { from: '2026-08-01T00:00:00Z', to: '2026-08-02T00:00:00Z' }
const value = defineMetricAdapter({
  execute: (query) => ({ points: [{ time: query.time.from, values: { value: 42 } }], values: { value: 42 } }),
  metrics: { value: { aggregation: 'sum' } },
})
const logs = defineLogAdapter({
  execute: ({ nativeCursor }) => nativeCursor
    ? { logs: [{ id: 'log-0', timestamp: '2026-08-01T00:00:00Z' }] }
    : { logs: [{ id: 'log-1', timestamp: '2026-08-01T00:01:00Z' }], nativeCursor: 'next' },
})
const traces = defineTraceAdapter({ execute: () => ({ traces: [{ startTime: '2026-08-01T00:00:00Z', traceId: 'trace-1' }] }) })
const delivered: string[] = []
const provider = defineProvider({
  adapters: { logs, traces, value },
  events: { track: (event) => void delivered.push(event.name) },
  id: 'app',
})
const config = defineInsightConfig({
  events: { ping: true },
  instrumentation: createOpenTelemetryInstrumentation(),
  providers: [provider],
})
const insight = createInsight(config)

const [first, traceResult, valueResult] = await Promise.all([
  insight.logs({ limit: 1, time }),
  insight.traces({ time }),
  insight.metrics({ metrics: ['value'], time }),
])
if (!first.meta.pagination) throw new Error('Packed Log pagination failed')
const second = await insight.logs({ cursor: first.meta.pagination.next, limit: 1, time })
if (valueResult.aggregate.value !== 42 || second.logs[0]?.id !== 'log-0' || traceResult.traces[0]?.traceId !== 'trace-1') {
  throw new Error('Packed Core runtime failed')
}
const rowsProjection: MetricProjection = 'rows'
const rowResult = await insight.metrics({ metrics: ['value'], projection: rowsProjection, time: { ...time, grain: 'day' } })
if (rowResult.rows[0]?.values.value !== 42 || 'aggregate' in rowResult) throw new Error('Packed Metric projection failed')
// @ts-expect-error rows-only results do not expose aggregate
void rowResult.aggregate

const relayed = await relayEvents(new Request('https://app.example/api/_insight/events', {
  body: JSON.stringify({ events: [{ name: 'ping' }] }),
  headers: { 'content-type': 'application/json' },
  method: 'POST',
}), insight)
if (relayed.status !== 204 || delivered.join() !== 'ping') throw new Error('Packed event relay failed')

const rejected = await insight.metrics({ metrics: ['value'], time: { from: '2026-08-01', to: '2026-08-02' } }).catch((error: unknown) => error)
if (!(rejected instanceof InsightError) || rejected.code !== 'INVALID_QUERY') throw new Error('Packed InsightError failed')

const items = new Map<string, unknown>()
const archived = createInsight({
  history: createHistory({
    storage: {
      getItem: (key) => items.get(key) ?? null,
      removeItem: (key) => void items.delete(key),
      setItem: (key, item) => void items.set(key, item),
    },
  }),
  providers: [provider],
})
await archived.history.sync({ range: time })
const restored = await archived.metrics({ metrics: ['value'], time })
if (restored.aggregate.value !== 42 || restored.meta.quality?.source !== 'history') throw new Error('Packed History failed')

const webOnly = cloudflareWebAnalytics({ accountId: 'account', apiToken: 'token', siteTag: 'site' })
const cloudflareInsight = createInsight({ providers: [webOnly] })
const fullCloudflare = createInsight({
  providers: [
    cloudflareWebAnalytics({ siteTag: 'site' }),
    cloudflareAnalyticsEngine({ dataset: 'events' }),
  ],
})
const searchInsight = createInsight({ providers: [googleSearchConsole({
  auth: { getAccessToken: async () => 'token' }, property: 'sc-domain:example.com',
})] })

async function verifyPublishedTypes() {
  const traffic = await cloudflareInsight.metrics({
    dimensions: ['path'], metrics: ['pageViews'], time,
    where: { country: { in: ['JP'] } },
  })
  const pageViews: number | null = traffic.aggregate.pageViews
  void pageViews
  // @ts-expect-error an unconfigured canonical Metric is absent
  cloudflareInsight.metrics({ metrics: ['events'], time })
  // @ts-expect-error unsupported metric
  cloudflareInsight.metrics({ metrics: ['clicks'], time })
  // @ts-expect-error unsupported dimension
  cloudflareInsight.metrics({ dimensions: ['query'], metrics: ['visits'], time })
  // @ts-expect-error unsupported filter operator on country
  cloudflareInsight.metrics({ metrics: ['visits'], time, where: { country: { contains: 'JP' } } })
  // @ts-expect-error results continue by sending the query with its cursor
  void insight.next
  fullCloudflare.metrics({ metrics: ['events', 'visits'], time })
  await searchInsight.metrics({ metrics: ['clicks'], time, where: { country: 'JP' } })
  createBrowserInsight<{ ping: Record<never, never> }>({ endpoint: '/api/_insight/events' }).track('ping')
}
void verifyPublishedTypes
`

const consumers: readonly Consumer[] = [
    {
        dependencies: ['typescript@6.0.3', '@opentelemetry/api@1.9.1'],
        files: { 'verify.ts': coreSource },
        forbiddenDependencies: ['nuxt'],
        name: 'core-ts6',
    },
    {
        dependencies: ['typescript@7.0.2', '@opentelemetry/api@1.9.1'],
        files: { 'verify.ts': coreSource },
        forbiddenDependencies: ['nuxt'],
        name: 'core-ts7',
    },
    nuxtConsumer('nuxt-nitro2', 2, ['nuxt@4.7.0', 'typescript@6.0.3']),
    nuxtConsumer('nuxt-nitro3', 3, [
        'nuxt@4.7.1',
        '@nuxt/nitro-v3-server@4.7.1',
        'nitro@3.0.261103-rc',
        'typescript@7.0.2',
    ]),
]

try {
    const tarball = await packTarball(packageRoot, root)
    // `bun scripts/test-consumers.ts nuxt-nitro3` verifies only the named consumers.
    const names = process.argv.slice(2)
    for (const consumer of consumers) {
        if (names.length === 0 || names.includes(consumer.name)) {
            await verifyConsumer(consumer, tarball)
        }
    }
} finally {
    await rm(root, { force: true, recursive: true })
}

/** A Nuxt app with a browser relay Scope, History on Nitro storage, and the sync Task. */
function nuxtConsumer(name: string, nitro: 2 | 3, dependencies: readonly string[]): Consumer {
    const storage = nitro === 3 ? 'kv' : 'storage'
    return {
        dependencies,
        files: {
            'app.vue': `<script setup lang="ts">
const insight = useInsightBrowser()
onMounted(() => insight.track('deploy'))
</script>

<template><main>Packed Nuxt</main></template>
`,
            'nuxt.config.ts': `export default defineNuxtConfig({
  insight: { browser: { scope: 'web' }, history: { scopes: ['analytics'], sync: { days: 3 } } },
  modules: ['insight-ts/nuxt'],
  nitro: { ${storage}: { insight: { driver: 'memory' } } },
${nitro === 3 ? "  server: { builder: '@nuxt/nitro-v3-server' },\n" : ''}})
`,
            'server/api/state.get.ts': `import { defineHandler } from 'nuxt/server'
import { delivered, executions } from '../insight.config'

export default defineHandler(() => ({ delivered, executions }))
`,
            'server/api/sync.post.ts': `import { defineHandler } from 'nuxt/server'
import { runTask } from '${nitro === 3 ? 'nitro/task' : 'nitropack/runtime'}'

export default defineHandler(async (event) => {
  const { result } = await runTask('insight:history:sync', { payload: await event.req.json() })
  return result
})
`,
            'server/api/traffic.get.ts': `import { defineHandler } from 'nuxt/server'

const time = { from: '2026-08-01T00:00:00Z', to: '2026-08-04T00:00:00Z' }

export default defineHandler(async () => {
  const insight = useInsight()
  const result = await insight.scope('analytics').metrics({ metrics: ['requests'], time })
  const requests: number | null | undefined = result.aggregate.requests
  // @ts-expect-error the generated client knows the configured Metrics
  void (() => insight.scope('analytics').metrics({ metrics: ['missing'], time }))
  // @ts-expect-error the generated client knows the configured Scopes
  void (() => insight.scope('missing'))
  const sync: (range: typeof time) => Promise<{ fetched: number; skipped: number }> = (range) =>
    insight.history.sync({ range })
  void sync
  return { quality: result.meta.quality, requests }
})
`,
            'server/insight.config.ts': `import { defineInsightConfig, defineProvider, type Event } from 'insight-ts'
import { defineMetricAdapter } from 'insight-ts/metrics'

const day = 86_400_000
export const delivered: Event[] = []
export const executions: string[] = []

export default defineInsightConfig({
  events: { deploy: true },
  scopes: {
    analytics: [defineProvider({
      adapters: {
        traffic: defineMetricAdapter({
          execute(query) {
            executions.push(query.time.from)
            const points: { time: string; values: { requests: number } }[] = []
            for (let time = Date.parse(query.time.from); time < Date.parse(query.time.to); time += day) {
              points.push({ time: new Date(time).toISOString(), values: { requests: new Date(time).getUTCDate() } })
            }
            return { points, values: { requests: points.reduce((sum, point) => sum + point.values.requests, 0) } }
          },
          history: {},
          metrics: { requests: { aggregation: 'sum' } },
        }),
      },
      id: 'analytics',
    })],
    web: [defineProvider({ events: { track: (event) => void delivered.push(event) }, id: 'web' })],
  },
})
`,
        },
        name,
        nuxt: nitro,
    }
}

async function verifyConsumer(consumer: Consumer, tarball: string): Promise<void> {
    const directory = join(root, consumer.name)
    const temporary = join(directory, 'tmp')
    await mkdir(temporary, { recursive: true })
    const env = tempEnv(temporary)
    await installConsumer({
        cache,
        dependencies: ['@types/bun@1.4.5', ...consumer.dependencies],
        directory,
        env,
        name: consumer.name,
        tarball,
    })
    for (const dependency of consumer.forbiddenDependencies ?? []) {
        if (await exists(join(directory, 'node_modules', dependency))) {
            throw new Error(`${consumer.name} unexpectedly installed ${dependency}`)
        }
    }
    for (const [file, source] of Object.entries(consumer.files)) {
        await mkdir(dirname(join(directory, file)), { recursive: true })
        await Bun.write(join(directory, file), source)
    }
    if (consumer.nuxt) {
        await verifyNuxt(directory, env)
        return
    }
    await Bun.write(
        join(directory, 'tsconfig.json'),
        JSON.stringify({
            compilerOptions: {
                lib: ['DOM', 'ES2022'],
                module: 'ESNext',
                moduleResolution: 'Bundler',
                noEmit: true,
                skipLibCheck: true,
                strict: true,
                target: 'ES2022',
                types: ['bun'],
            },
            include: ['verify.ts'],
        }),
    )
    await run([process.execPath, 'x', 'tsc', '--noEmit'], directory, env)
    await run([process.execPath, 'run', 'verify.ts'], directory, env)
}

async function verifyNuxt(directory: string, env: Record<string, string | undefined>) {
    await run([process.execPath, 'x', 'nuxt', 'build'], directory, {
        ...env,
        NITRO_PRESET: 'node_server',
    })
    await run(
        [process.execPath, 'x', 'tsc', '--noEmit', '-p', '.nuxt/tsconfig.server.json'],
        directory,
        env,
    )
    const port = await freePort()
    const server = Bun.spawn(['node', join(directory, '.output', 'server', 'index.mjs')], {
        cwd: directory,
        env: { ...env, NITRO_HOST: '127.0.0.1', NITRO_PORT: String(port) },
        stderr: 'pipe',
        stdout: 'ignore',
    })
    const request = (path: string, body?: unknown) =>
        fetch(
            `http://127.0.0.1:${port}${path}`,
            body === undefined
                ? {}
                : {
                      body: JSON.stringify(body),
                      headers: { 'content-type': 'application/json' },
                      method: 'POST',
                  },
        )
    try {
        await ready(() => request('/'))
        const range = { from: '2026-08-01T00:00:00Z', to: '2026-08-04T00:00:00Z' }
        const relay = await request('/api/_insight/events', { events: [{ name: 'deploy' }] })
        const sync = await (await request('/api/sync', { range })).json()
        const traffic = await (await request('/api/traffic')).json()
        const state = await (await request('/api/state')).json()
        const expected = {
            relay: 204,
            state: { delivered: ['deploy:client'], executions: ['2026-08-01T00:00:00.000Z'] },
            sync: { fetched: 1, skipped: 0 },
            traffic: { quality: { source: 'history' }, requests: 6 },
        }
        const actual = {
            relay: relay.status,
            state: {
                delivered: state.delivered.map(
                    (event: { name: string; origin: string }) => `${event.name}:${event.origin}`,
                ),
                executions: state.executions,
            },
            sync,
            traffic,
        }
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
            throw new Error(`Packed Nuxt server failed: ${JSON.stringify(actual)}`)
        }
    } finally {
        server.kill()
        await server.exited
    }
}

async function ready(probe: () => Promise<Response>): Promise<void> {
    for (let attempt = 0; attempt < 150; attempt += 1) {
        try {
            await probe()
            return
        } catch {
            await Bun.sleep(100)
        }
    }
    throw new Error('The packed Nuxt server did not start')
}

function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = createServer()
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
            const address = server.address()
            server.close(() =>
                typeof address === 'object' && address
                    ? resolve(address.port)
                    : reject(new Error('No port')),
            )
        })
    })
}

async function exists(path: string): Promise<boolean> {
    try {
        await access(path)
        return true
    } catch {
        return false
    }
}
