import * as v from 'valibot'

import {
    createInsight,
    defineInsightConfig,
    defineProvider,
    relayEvents,
    type InsightConfigOptions,
    type ProviderDefinition,
} from '../src/core/index.ts'
import { createHistory, type HistoryStorage } from '../src/history/index.ts'
import { createBrowserInsight } from '../src/integrations/browser/index.ts'
import nuxtInsightModule, { type NuxtInsightModuleOptions } from '../src/integrations/nuxt/index.ts'
import { createOpenTelemetryInstrumentation } from '../src/integrations/opentelemetry/index.ts'
import { defineLogAdapter } from '../src/logs/index.ts'
import { defineMetricAdapter, type MetricQuery } from '../src/metrics/index.ts'
import {
    cloudflareAnalyticsEngine,
    cloudflareWebAnalytics,
    cloudflareWorkersObservability,
} from '../src/providers/cloudflare/index.ts'
import {
    googleSearchConsole,
    type GoogleSearchConsoleOptions,
} from '../src/providers/google-search-console/index.ts'
import { defineTraceAdapter } from '../src/traces/index.ts'

const time = { from: '2026-08-01T00:00:00Z', to: '2026-08-02T00:00:00Z' }
const provider = defineProvider({
    adapters: {
        logs: defineLogAdapter({ execute: () => ({ logs: [] }) }),
        traces: defineTraceAdapter({
            execute: () => ({ traces: [] }),
            filters: ['status', 'durationMs'],
        }),
        usage: defineMetricAdapter({
            dimensions: { country: { operators: ['eq', 'in'], type: 'string' } },
            execute: () => ({ values: { requests: 1 } }),
            metrics: { requests: { aggregation: 'sum' } },
        }),
    },
    id: 'app',
})
const insight = createInsight({
    instrumentation: createOpenTelemetryInstrumentation({ name: 'test' }),
    providers: [provider],
})
const scoped = createInsight({ scopes: { production: [provider], staging: [provider] } })
declare const storage: HistoryStorage
const archived = createInsight({ history: createHistory({ storage }), providers: [provider] })

async function verifyPublicTypes() {
    const result = await insight.metrics({
        dimensions: ['country'],
        metrics: ['requests'],
        time,
        where: { country: { in: ['JP'] } },
    })
    const requests: number | null | undefined = result.aggregate.requests
    void requests

    // @ts-expect-error country does not support numeric gt operator
    void insight.metrics({ metrics: ['requests'], time, where: { country: { gt: 10 } } })

    const firstLogs = await insight.logs({ limit: 10, time })
    if (firstLogs.meta.pagination) {
        const nextLogs: typeof firstLogs = await insight.logs({
            cursor: firstLogs.meta.pagination.next,
            limit: 10,
            time,
        })
        void nextLogs.logs[0]?.id
    }

    const firstTraces = await insight.traces({
        limit: 10,
        time,
        where: { durationMs: { gte: 100 }, status: 'error' },
    })
    if (firstTraces.meta.pagination) {
        const nextTraces: typeof firstTraces = await insight.traces({
            cursor: firstTraces.meta.pagination.next,
            limit: 10,
            time,
        })
        void nextTraces.traces[0]?.traceId
    }

    // @ts-expect-error results are continued by sending the same query with its cursor
    void insight.next
    // @ts-expect-error Metric queries are not paginated
    await insight.metrics({ cursor: 'insight:v3:e30', metrics: ['requests'], time })

    const aggregate = await insight.metrics({
        metrics: ['requests'],
        projection: 'aggregate',
        time,
    })
    const rows = await insight.metrics({
        dimensions: ['country'],
        metrics: ['requests'],
        projection: 'rows',
        time,
    })
    const both = await insight.metrics({
        dimensions: ['country'],
        metrics: ['requests'],
        projection: 'both',
        time,
    })
    void aggregate.aggregate.requests
    void rows.rows[0]?.values.requests
    void both.aggregate.requests
    void both.rows
    // @ts-expect-error aggregate-only results do not expose rows
    void aggregate.rows
    // @ts-expect-error rows-only results do not expose aggregate
    void rows.aggregate

    const dynamicQuery: MetricQuery<{ requests: Record<never, never> }, { country: 'string' }> = {
        metrics: ['requests'],
        projection: Math.random() > 0.5 ? 'aggregate' : 'rows',
        time,
    }
    const dynamic = await insight.metrics(dynamicQuery)
    // @ts-expect-error a dynamic projection does not guarantee either field
    void dynamic.aggregate
    // @ts-expect-error a dynamic projection does not guarantee either field
    void dynamic.rows

    await scoped.scope('production').metrics({ metrics: ['requests'], time })
    // @ts-expect-error Scope names are inferred as literals
    scoped.scope('preview')
    // @ts-expect-error unsupported Metric names are rejected
    await insight.metrics({ metrics: ['errors'], time })
    // @ts-expect-error unsupported dimensions are rejected
    await insight.metrics({ dimensions: ['service'], metrics: ['requests'], time })
    // @ts-expect-error Provider/Source accessors are not part of the canonical API
    insight.source.app.usage({})

    const synced: { fetched: number; skipped: number } = await archived.history.sync({
        range: time,
        scopes: ['default'],
    })
    const expired: { deleted: number } = await archived.history.expire({ before: time.from })
    void synced
    void expired
    // @ts-expect-error History controls exist only when History is configured
    void insight.history
}

const config = defineInsightConfig(() => ({
    events: { signup: v.object({ plan: v.picklist(['free', 'pro']) }) },
    providers: [provider],
}))
type ConfigEvents = InsightConfigOptions<typeof config>['events']
const signup: v.InferOutput<ConfigEvents['signup']> = { plan: 'pro' }
void signup

const relayResponse: Promise<Response> = relayEvents(
    new Request('https://app.example/api/_insight/events', { method: 'POST' }),
    insight,
)
void relayResponse

const nuxtOptions: NuxtInsightModuleOptions = {
    browser: { scope: 'default' },
    history: { sync: { cron: '0 3 * * *', days: 7 } },
}
void nuxtOptions
void nuxtInsightModule

const browser = createBrowserInsight<{ ping: Record<never, never>; signup: { plan: string } }>({
    fetch: async () => new Response(null, { status: 204 }),
})
browser.track('ping')
browser.track('signup', { plan: 'pro' })
// @ts-expect-error events with required properties need them
browser.track('signup')

const webOnly = cloudflareWebAnalytics({
    accountId: 'account',
    apiToken: 'token',
    siteTag: 'site',
})
void webOnly.adapters.webAnalytics
// @ts-expect-error Workers Observability is a separate provider
void webOnly.adapters.workersLogs

const writeOnlyEngine = cloudflareAnalyticsEngine({
    binding: { writeDataPoint() {} },
})
// @ts-expect-error Analytics Engine read adapter exists only when a dataset is configured
void writeOnlyEngine.adapters.analyticsEngine

const workersProvider = cloudflareWorkersObservability()
void workersProvider.adapters.workersLogs

const advanced: GoogleSearchConsoleOptions = {
    advanced: { maxRows: 500_000 },
    auth: { getAccessToken: async () => 'token' },
    property: 'sc-domain:example.com',
}
googleSearchConsole(advanced)

const obsolete: GoogleSearchConsoleOptions = {
    auth: { getAccessToken: async () => 'token' },
    // @ts-expect-error execution tuning is not a top-level Provider option
    maxRows: 500_000,
    property: 'sc-domain:example.com',
}

const providerBatch: ProviderDefinition = {
    // @ts-expect-error Provider batching belongs inside an adapter or Provider-local transport
    execute: () => [],
    id: 'app',
}

void obsolete
void providerBatch
void verifyPublicTypes
