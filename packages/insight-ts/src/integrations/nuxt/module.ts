import { dirname, join, relative } from 'node:path'

import {
    addImports,
    addServerHandler,
    addServerImports,
    addServerTemplate,
    addTemplate,
    addTypeTemplate,
    defineNuxtModule,
    findPath,
    getNitroVersion,
} from 'nuxt/kit'
import type { Nuxt, NuxtModule } from 'nuxt/schema'

import { invalidConfiguration, missingConfiguration } from '../../core/errors.ts'
import { isObject } from '../../core/shared.ts'
import type { NuxtInsightHistoryOptions, NuxtInsightModuleOptions } from './types.ts'

const relayRoute = '/api/_insight/events'
const describeRoute = '/api/_insight/describe'
const syncTask = 'insight:history:sync'
/** About a hundred years of days. */
const maximumSyncDays = 36_500

/** `insight.history` with its defaults applied; `cron` is unset when the task is not scheduled. */
interface History extends Omit<NuxtInsightHistoryOptions, 'sync'> {
    cron?: string
    days: number
    sync: boolean
}

const module: NuxtModule<NuxtInsightModuleOptions> =
    /*#__PURE__*/ defineNuxtModule<NuxtInsightModuleOptions>({
        defaults: { browser: true, history: false },
        meta: {
            compatibility: { nuxt: '>=4.7.0' },
            configKey: 'insight',
            name: 'insight-ts',
        },
        async setup(options, nuxt) {
            const configPath = await findPath(join(nuxt.options.serverDir, 'insight.config'))
            if (!configPath)
                throw missingConfiguration('insight-ts/nuxt requires server/insight.config.ts')
            const history = options.history ? historyOptions(options.history) : undefined
            const dev = nuxt.options.dev
            const nitro3 = () => getNitroVersion(nuxt) === 3

            addServerTemplate({
                filename: '#insight/server',
                getContents: () => serverTemplate(configPath, history, dev, nitro3()),
            })
            addServerImports([{ from: '#insight/server', name: 'useInsight' }])
            // Server code only: the client tsconfig never sees `#insight/server`.
            addTypeTemplate(
                {
                    filename: 'types/insight-server.d.ts',
                    getContents: () =>
                        serverTypes(
                            typePath(nuxt, 'types/insight-server.d.ts', configPath),
                            history,
                        ),
                },
                { nitro: true },
            )

            if (dev) {
                const describe = addTemplate({
                    filename: 'insight/describe.mjs',
                    getContents: () => describeTemplate,
                    write: true,
                })
                addServerHandler({ handler: describe.dst, method: 'get', route: describeRoute })
            }

            if (options.browser !== false) {
                const relay = addTemplate({
                    filename: 'insight/relay.mjs',
                    getContents: () => relayTemplate,
                    write: true,
                })
                addServerHandler({ handler: relay.dst, method: 'post', route: relayRoute })
                const browser = addTemplate({
                    filename: 'insight/browser.mjs',
                    getContents: () => browserTemplate,
                    write: true,
                })
                addTemplate({
                    filename: 'insight/browser.d.mts',
                    getContents: () =>
                        browserTypes(typePath(nuxt, 'insight/browser.d.mts', configPath)),
                    write: true,
                })
                addImports({ from: browser.dst, name: 'useInsightBrowser' })
            }

            if (!history) return
            const task = history.sync
                ? addTemplate({
                      filename: 'insight/history-sync.mjs',
                      getContents: () => syncTemplate(history, nitro3()),
                      write: true,
                  }).dst
                : undefined
            nuxt.hook('nitro:config', (config) => {
                // The hook receives the Nitro 2 or Nitro 3 config; only shared fields are used.
                configureNitro(config, { dev, history, nitro3: nitro3(), task })
            })
        },
    })

export default module

interface NitroConfig {
    devStorage?: Record<string, unknown>
    experimental?: Record<string, unknown>
    kv?: Record<string, unknown>
    scheduledTasks?: Record<string, string | string[]>
    storage?: Record<string, unknown>
    tasks?: Record<string, { description?: string; handler: string }>
}

const historyOptions = (options: NuxtInsightHistoryOptions): History => {
    const sync = options.sync === false ? undefined : (options.sync ?? {})
    const days = sync?.days ?? 7
    if (!Number.isSafeInteger(days) || days < 1 || days > maximumSyncDays) {
        throw invalidConfiguration(
            `insight.history.sync.days must be an integer from 1 to ${maximumSyncDays}`,
        )
    }
    const history: History = { days, sync: sync !== undefined }
    if (options.adapters) history.adapters = options.adapters
    if (options.grains) history.grains = options.grains
    if (options.scopes) history.scopes = options.scopes
    if (sync?.cron) history.cron = sync.cron
    return history
}

const configureNitro = (
    config: NitroConfig,
    {
        dev,
        history,
        nitro3,
        task,
    }: { dev: boolean; history: History; nitro3: boolean; task: string | undefined },
): void => {
    // `useKV('insight')` reads `kv` mounts on Nitro 3, and `useStorage` reads `storage` on Nitro 2.
    const mounts = nitro3
        ? [config.kv]
        : dev
          ? [config.storage, config.devStorage]
          : [config.storage]
    if (!mounts.some((mount) => isObject(mount?.insight))) {
        throw missingConfiguration(
            nitro3
                ? 'Insight History requires an "insight" storage mount: nitro.kv.insight'
                : 'Insight History requires an "insight" storage mount: nitro.storage.insight',
        )
    }
    if (!task || !history.sync) return
    config.experimental = { ...config.experimental, tasks: true }
    config.tasks = {
        ...config.tasks,
        [syncTask]: { description: 'Capture missing Insight History', handler: task },
    }
    const cron = history.cron
    if (cron) {
        const existing = config.scheduledTasks?.[cron] ?? []
        const scheduled = Array.isArray(existing) ? existing : [existing]
        // Nuxt may run the hook again for the same config, as on a dev server restart.
        if (!scheduled.includes(syncTask)) {
            config.scheduledTasks = { ...config.scheduledTasks, [cron]: [...scheduled, syncTask] }
        }
    }
}

/** A module path from a generated file to the config, without its extension. */
const typePath = (nuxt: Nuxt, filename: string, configPath: string): string => {
    const path = relative(dirname(join(nuxt.options.buildDir, filename)), configPath)
        .replaceAll('\\', '/')
        .replace(/\.[cm]?[jt]s$/, '')
    return path.startsWith('.') ? path : `./${path}`
}

const historyPluginOptions = (history: History): string =>
    [
        "storage: useKV('insight')",
        history.grains ? `grains: ${JSON.stringify(history.grains)}` : '',
        history.adapters ? `adapters: ${JSON.stringify(history.adapters)}` : '',
        history.scopes ? `scopes: ${JSON.stringify(history.scopes)}` : '',
    ]
        .filter(Boolean)
        .join(', ')

/**
 * The dev server prints each warning code once per adapter, with its fix and documentation link.
 * Messages vary with their ranges, so they are not part of the key, and the set is bounded.
 */
const devWarningsPlugin = `const reported = new Set()
const devWarnings = {
  name: 'nuxtDevWarnings',
  setup: () => ({
    hooks: {
      onWarning({ adapter, warning }) {
        const key = adapter + '\\n' + warning.code
        if (reported.has(key) || reported.size >= 200) return
        reported.add(key)
        console.warn(formatDiagnostic(warningDiagnostic(warning)))
      },
    },
  }),
}
`

const serverTemplate = (
    configPath: string,
    history: History | undefined,
    dev: boolean,
    nitro3: boolean,
): string => {
    const imports = [
        "import { createInsight } from 'insight-ts'",
        ...(history
            ? [
                  "import { historyPlugin } from 'insight-ts/history'",
                  nitro3
                      ? "import { useKV } from 'nitro/kv'"
                      : "import { useStorage as useKV } from 'nitropack/runtime'",
              ]
            : []),
        ...(dev
            ? ["import { formatDiagnostic, warningDiagnostic } from 'insight-ts/diagnostics'"]
            : []),
        // Windows paths are written with forward slashes, as bundlers resolve them.
        `import config from ${JSON.stringify(configPath.replaceAll('\\', '/'))}`,
    ]
    const plugins = [
        '...(options.plugins ?? [])',
        ...(history ? [`historyPlugin({ ${historyPluginOptions(history)} })`] : []),
        ...(dev ? ['devWarnings'] : []),
    ]
    return `${imports.join('\n')}

${dev ? devWarningsPlugin : ''}let client
export function useInsight() {
  if (client) return client
  const options = typeof config === 'function' ? config() : config
  client = createInsight(${plugins.length === 1 ? 'options' : `{ ...options, plugins: [${plugins.join(', ')}] }`})
  return client
}
`
}

const serverTypes = (
    configModule: string,
    history: History | undefined,
): string => `declare module '#insight/server' {
  type InsightOptions = import('insight-ts').InsightConfigOptions<typeof import(${JSON.stringify(configModule)}).default>
  export function useInsight(): import('insight-ts').InsightClient<InsightOptions>${history ? `\n    & { readonly history: import('insight-ts/history').HistoryController }` : ''}
}
`

const describeTemplate = `import { defineHandler } from 'nuxt/server'
import { useInsight } from '#insight/server'

export default defineHandler(() => useInsight().describe())
`

/**
 * Without `eventsPlugin` the relay answers 404 and logs the fix once on the server; the response
 * says nothing about the server's files or configuration.
 */
const relayTemplate = `import { defineHandler } from 'nuxt/server'
import { relayEvents } from 'insight-ts/events'
import { useInsight } from '#insight/server'

let reported = false

export default defineHandler((event) => {
  const events = useInsight().events
  if (events) return relayEvents(event.req, events)
  if (!reported) {
    reported = true
    console.error('[insight-ts] INSIGHT_C1001: The browser event relay requires eventsPlugin in server/insight.config.ts; set insight.browser: false to remove the relay. https://insight.liria.me/errors#insight_c1001')
  }
  return new Response(null, { status: 404 })
})
`

const browserTemplate = `import { createBrowserInsight } from 'insight-ts/browser'
import { useRuntimeConfig } from '#imports'

const server = { dispose() {}, flush: () => Promise.resolve(), track() {} }
let client

export function useInsightBrowser() {
  if (import.meta.server) return server
  if (!client) {
    let baseURL = '/'
    try {
      // Outside a Nuxt context, such as in a DOM event listener, the runtime config is unavailable.
      baseURL = useRuntimeConfig().app.baseURL
    } catch {}
    client = createBrowserInsight({ endpoint: baseURL.replace(/\\/$/, '') + ${JSON.stringify(relayRoute)} })
  }
  return client
}
`

const browserTypes = (
    configModule: string,
): string => `import type { InsightConfigOptions, InsightPlugin } from 'insight-ts'
import type { BrowserInsight } from 'insight-ts/browser'
import type { EventDefinitions, EventInputs, EventsController } from 'insight-ts/events'
import type config from ${JSON.stringify(configModule)}

type Plugin = InsightConfigOptions<typeof config> extends { readonly plugins: readonly (infer TPlugin)[] }
  ? TPlugin
  : never
type EventsPlugin = Extract<Plugin, { readonly name: 'events' }>
type Events = [EventsPlugin] extends [never]
  ? Record<never, never>
  : EventsPlugin extends InsightPlugin<'events', EventsController<infer TEvents extends EventDefinitions>>
    ? TEvents
    : Record<never, never>

/** Track browser events through the relay. Calls on the server do nothing. */
export declare function useInsightBrowser(): BrowserInsight<EventInputs<Events>>
`

const syncTemplate = (
    history: History,
    nitro3: boolean,
): string => `import { defineTask } from ${JSON.stringify(nitro3 ? 'nitro/task' : 'nitropack/runtime')}
import { useInsight } from '#insight/server'

export default defineTask({
  meta: { description: 'Capture missing Insight History', name: ${JSON.stringify(syncTask)} },
  async run({ payload }) {
    // A scheduled task covers the days before the real time it runs at.
    const to = Date.now()
    const range = payload?.range ?? { from: new Date(to - ${history.days} * 86400000).toISOString(), to: new Date(to).toISOString() }
    const result = await useInsight().history.sync({
      range,
      ...(payload?.scopes ? { scopes: payload.scopes } : {}),
      ...(payload?.adapters ? { adapters: payload.adapters } : {}),
    })
    return { result }
  },
})
`
