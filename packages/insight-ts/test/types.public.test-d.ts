/* oxlint-disable vitest/expect-expect -- compile errors are asserted with @ts-expect-error */

import {
    createInsight,
    defineInsightConfig,
    defineProvider,
    type InsightConfigOptions,
    type ProviderDefinition,
    type QueryTimeInput,
} from 'insight-ts'
import {
    cloudflareAnalyticsEngine,
    cloudflareAnalyticsEngineEvents,
    cloudflareWebAnalytics,
    cloudflareWorkersObservability,
} from 'insight-ts/cloudflare'
import { insightDiagnostics, type InsightDiagnosticCode } from 'insight-ts/diagnostics'
import { eventsPlugin, type EventDestination } from 'insight-ts/events'
import {
    googleSearchConsole,
    type GoogleSearchConsoleOptions,
} from 'insight-ts/google-search-console'
import { historyPlugin, type HistoryStorage } from 'insight-ts/history'
import { defineMetricAdapter } from 'insight-ts/metrics'
import nuxtInsightModule, { type NuxtInsightModuleOptions } from 'insight-ts/nuxt'
import { otelPlugin } from 'insight-ts/opentelemetry'
// Imports use the package name: `tsconfig.json` maps it to the sources, and
// `tsconfig.dist.json` checks the same file against the built declarations without
// `exactOptionalPropertyTypes`, as a consumer's default compiler options would.
import { describe, expectTypeOf, it } from 'vitest'

const time = { from: '2026-08-01T00:00:00Z', to: '2026-08-02T00:00:00Z' } as const
const provider = defineProvider({
    adapters: {
        usage: defineMetricAdapter({
            dimensions: { country: { operators: ['eq', 'in'], type: 'string' } },
            execute: () => ({ aggregate: { requests: 1 } }),
            metrics: { requests: { aggregation: 'sum' } },
        }),
    },
    id: 'app',
})
const insight = createInsight({ plugins: [otelPlugin({ name: 'test' })], providers: [provider] })
const scoped = createInsight({ scopes: { production: [provider], staging: provider } })
declare const storage: HistoryStorage
declare const destination: EventDestination
const archived = createInsight({
    plugins: [
        historyPlugin({ grains: ['day', 'hour'], storage }),
        eventsPlugin({ destinations: [destination], events: { deploy: true } }),
    ],
    providers: [provider],
})

async function verifyPublicTypes() {
    const result = await insight.query({
        groupBy: { country: true },
        select: { requests: true },
        time,
        where: { country: { in: ['JP'] } },
    })
    const requests: number | null = result.aggregate.requests
    const country: string = result.rows[0]!.dimensions.country
    void requests
    void country

    // @ts-expect-error country does not support numeric gt operator
    void insight.query({ select: { requests: true }, time, where: { country: { gt: 10 } } })
    // @ts-expect-error Metric queries are not paginated
    void insight.query({ cursor: 'insight:v3:e30', select: { requests: true }, time })
    // @ts-expect-error capability methods were replaced by query
    void insight.metrics
    // @ts-expect-error logs are not part of Core
    void insight.logs

    const computed: QueryTimeInput = { from: new Date(0).toISOString(), to: time.to }
    void computed

    await scoped.scopes.production.query({ select: { requests: true }, time })
    // @ts-expect-error Scope names are inferred as literals
    void scoped.scopes.preview
    // @ts-expect-error a client with scopes queries through a Scope
    void scoped.query
    // @ts-expect-error unsupported Metric names are rejected
    await insight.query({ select: { errors: true }, time })
    // @ts-expect-error unsupported dimensions are rejected
    await insight.query({ groupBy: { service: true }, select: { requests: true }, time })

    const synced: { fetched: number; skipped: number } = await archived.history.sync({
        adapters: ['app.usage'],
        range: time,
        scopes: ['default'],
    })
    const expired: { deleted: number } = await archived.history.expire({ before: time.from })
    await archived.events.track('deploy')
    // @ts-expect-error events are declared by the events plugin
    await archived.events.track('signup')
    void synced
    void expired
    // @ts-expect-error History controls exist only when History is configured
    void insight.history
    // @ts-expect-error events exist only when the events plugin is configured
    void insight.events
    // @ts-expect-error otelPlugin has no controller
    void insight.opentelemetry
    // @ts-expect-error capabilities were replaced by adapter selection
    void archived.history.sync({ capabilities: ['metrics'], range: time })

    const outcome = await insight.query({ select: { requests: true }, time }, { throw: false })
    if (!outcome.ok) {
        const code: InsightDiagnosticCode = outcome.error.code
        void code
    }
    void insightDiagnostics.INSIGHT_Q2006()
    const description = insight.describe()
    const validation = insight.validateConfig()
    void description.scopes
    void validation.ok
}

const config = defineInsightConfig(() => ({ providers: [provider] }))
type ConfigProviders = InsightConfigOptions<typeof config>['providers']
const configured: ConfigProviders = [provider]
void configured

const nuxtOptions: NuxtInsightModuleOptions = {
    browser: false,
    history: {
        adapters: ['cloudflare-web-analytics.webAnalytics'],
        grains: ['day'],
        sync: { cron: '0 3 * * *', days: 7 },
    },
}
void nuxtOptions
void nuxtInsightModule

const webOnly = cloudflareWebAnalytics({
    accountId: 'account',
    apiToken: 'token',
    siteTag: 'site',
})
void webOnly.adapters.webAnalytics
// @ts-expect-error Workers Observability is a separate provider
void webOnly.adapters.workersMetrics

const engineEvents: EventDestination = cloudflareAnalyticsEngineEvents({
    binding: { writeDataPoint() {} },
})
void engineEvents
// @ts-expect-error the Analytics Engine reader takes a dataset, not a binding
cloudflareAnalyticsEngine({ binding: { writeDataPoint() {} } })

const workersProvider = cloudflareWorkersObservability()
void workersProvider.adapters.workersMetrics
// @ts-expect-error Workers logs are not part of Core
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
    adapters: {},
    // @ts-expect-error Provider batching belongs inside an adapter or Provider-local transport
    execute: () => [],
    id: 'app',
}

void obsolete
void providerBatch

describe('public types', () => {
    it('compiles every entrypoint as a consumer uses it', () => {
        expectTypeOf(verifyPublicTypes).returns.resolves.toBeVoid()
    })
})
