/* oxlint-disable vitest/expect-expect -- compile errors are asserted with @ts-expect-error */

import * as v from 'valibot'
import { describe, expectTypeOf, it } from 'vitest'

import {
    createInsight,
    type InferQueryInput,
    type InferQueryResult,
    type InsightError,
} from '../src/core/index.ts'
import { eventsPlugin, type EventInputs } from '../src/events/index.ts'
import { defineMetricAdapter } from '../src/metrics/index.ts'
import {
    cloudflareAnalyticsEngine,
    cloudflareWebAnalytics,
} from '../src/providers/cloudflare/index.ts'
import { googleSearchConsole } from '../src/providers/google-search-console/index.ts'

const web = {
    adapters: {
        web: defineMetricAdapter({
            dimensions: {
                /** ISO 3166-1 alpha-2 country code. */
                country: { operators: ['eq', 'in'], type: 'string' },
                referer: { nullable: true, type: 'string' },
            },
            execute: () => ({}),
            metrics: {
                /** Page views. Additive. */
                pageViews: { aggregation: 'sum' },
                visits: { aggregation: 'sum' },
            },
        }),
    },
    id: 'web',
} as const

const seo = {
    adapters: {
        gsc: defineMetricAdapter({
            dimensions: { query: 'string' },
            execute: () => ({}),
            metrics: { clicks: { aggregation: 'sum' }, ctr: {} },
        }),
    },
    id: 'seo',
} as const

const insight = createInsight({ scopes: { both: [web, seo], web } })
const day = { from: '2026-08-01T00:00:00Z', to: '2026-08-02T00:00:00Z' } as const

describe('query results', () => {
    it('returns only the aggregate for a plain query', async () => {
        const result = await insight.scopes.both.query({ select: { clicks: true }, time: day })

        expectTypeOf(result.aggregate).toEqualTypeOf<{ readonly clicks: number | null }>()
        expectTypeOf(result).not.toHaveProperty('rows')
        expectTypeOf(result).not.toHaveProperty('comparison')
        expectTypeOf(result.meta.queriedAt).toEqualTypeOf<string>()
    })

    it('adds rows with required dimensions and time when the query splits', async () => {
        const result = await insight.scopes.web.query({
            groupBy: { country: true },
            select: { pageViews: true },
            time: { ...day, grain: 'day' },
        })
        const row = result.rows[0]!

        expectTypeOf(result.aggregate).toEqualTypeOf<{ readonly pageViews: number | null }>()
        expectTypeOf(row.dimensions.country).toEqualTypeOf<string>()
        expectTypeOf(row.metrics).toEqualTypeOf<{ readonly pageViews: number | null }>()
        expectTypeOf(row.time).toEqualTypeOf<string>()
        expectTypeOf(row.dimensions).not.toHaveProperty('referer')
    })

    it('omits time from rows without a grain and keeps nullable dimensions nullable', async () => {
        const result = await insight.scopes.web.query({
            groupBy: { referer: true },
            include: { rows: true },
            select: { visits: true },
            time: day,
        })

        expectTypeOf(result.rows[0]!.dimensions.referer).toEqualTypeOf<string | null>()
        expectTypeOf(result.rows[0]!).not.toHaveProperty('time')
        expectTypeOf(result).not.toHaveProperty('aggregate')
    })

    it('follows explicit include parts', async () => {
        const both = await insight.scopes.web.query({
            include: { aggregate: true, rows: true },
            select: { visits: true },
            time: { ...day, grain: 'hour' },
        })
        const aggregate = await insight.scopes.web.query({
            groupBy: { country: true },
            include: { aggregate: true },
            select: { visits: true },
            time: day,
        })

        expectTypeOf(both.aggregate.visits).toEqualTypeOf<number | null>()
        expectTypeOf(both.rows[0]!.time).toEqualTypeOf<string>()
        expectTypeOf(aggregate).not.toHaveProperty('rows')
    })

    it('adds a typed comparison when the query compares', async () => {
        const result = await insight.scopes.web.query({
            compare: 'previous_period',
            select: { pageViews: true, visits: true },
            time: day,
        })

        expectTypeOf(result.comparison.delta).toEqualTypeOf<{
            readonly pageViews: number | null
            readonly visits: number | null
        }>()
        expectTypeOf(result.comparison.rate.visits).toEqualTypeOf<number | null>()
    })

    it('returns a discriminated outcome with throw: false', async () => {
        const outcome = await insight.scopes.web.query(
            { select: { visits: true }, time: day },
            { throw: false },
        )

        if (outcome.ok) {
            expectTypeOf(outcome.data.aggregate).toEqualTypeOf<{ readonly visits: number | null }>()
            expectTypeOf(outcome.meta.queriedAt).toEqualTypeOf<string>()
        } else {
            expectTypeOf(outcome.error).toEqualTypeOf<InsightError>()
        }
    })

    it('infers results and inputs of a defined query', async () => {
        const topCountries = insight.scopes.web.defineQuery({
            groupBy: { country: true },
            orderBy: { pageViews: 'desc' },
            select: { pageViews: true },
            time: { ...day, grain: 'day' },
            where: { country: { in: ['JP', 'US'] } },
        })
        type Result = InferQueryResult<typeof topCountries>

        expectTypeOf(await insight.scopes.web.query(topCountries)).toEqualTypeOf<Result>()
        expectTypeOf<Result['rows'][number]['dimensions']['country']>().toEqualTypeOf<string>()
        expectTypeOf<InferQueryInput<typeof topCountries>['select']>().toEqualTypeOf<{
            readonly pageViews: true
        }>()
    })
})

describe('query errors', () => {
    it('accepts computed timestamps, which are validated when the query runs', async () => {
        const to = new Date('2026-08-02T00:00:00Z').toISOString()
        const result = await insight.scopes.web.query({
            compare: { from: '2026-07-31T00:00:00Z', to },
            select: { visits: true },
            time: { from: day.from, to },
        })

        expectTypeOf(result.comparison.aggregate.visits).toEqualTypeOf<number | null>()
    })

    it('accepts relative ranges, filled series, and History sources', async () => {
        const recent = await insight.scopes.web.query({
            fillMissing: 0,
            select: { visits: true },
            source: 'history',
            time: { grain: 'day', last: '7d' },
            timezone: 'Asia/Tokyo',
        })

        expectTypeOf(recent.rows[0]!.metrics.visits).toEqualTypeOf<number | null>()
    })

    it('rejects date literals without a time and an offset', () => {
        void insight.scopes.web.query({
            select: { visits: true },
            // @ts-expect-error a date alone is not an instant; write 2026-08-01T00:00:00Z
            time: { from: '2026-08-01', to: '2026-08-02T00:00:00Z' },
        })
        void insight.scopes.web.query({
            select: { visits: true },
            // @ts-expect-error the end needs an offset as well
            time: { from: '2026-08-01T00:00:00Z', to: '2026-08-02' },
        })
    })

    it('rejects queries the Scope cannot run', () => {
        // @ts-expect-error select needs at least one Metric
        void insight.scopes.web.query({ select: {}, time: day })
        void insight.scopes.both.query({
            // @ts-expect-error Metrics of two adapters cannot share a query
            select: { clicks: true, pageViews: true },
            time: day,
        })
        void insight.scopes.web.query({
            select: { visits: true },
            // @ts-expect-error timestamps need an explicit offset
            time: { from: '2026-08-01T00:00:00', to: '2026-08-02T00:00:00Z' },
        })
        void insight.scopes.web.query({
            // @ts-expect-error comparison timestamps need an explicit offset too
            compare: { from: '2026-07-31', to: '2026-08-01T00:00:00Z' },
            select: { visits: true },
            time: day,
        })
        void insight.scopes.web.query({
            // @ts-expect-error orderBy accepts only selected Metrics and grouped dimensions
            orderBy: { pageViews: 'desc' },
            select: { visits: true },
            time: day,
        })
        void insight.scopes.web.query({
            // @ts-expect-error fillMissing needs time.grain
            fillMissing: 0,
            select: { visits: true },
            time: day,
        })
        void insight.scopes.web.query({
            // @ts-expect-error fillMissing fills one series, so it cannot group
            fillMissing: 0,
            groupBy: { country: true },
            select: { visits: true },
            time: { ...day, grain: 'day' },
        })
        void insight.scopes.web.query({
            select: { visits: true },
            // @ts-expect-error relative ranges use m, h, d, or w
            time: { last: '1y' },
        })
        void insight.scopes.both.query({
            // @ts-expect-error groupBy accepts only dimensions of the selected Metrics' adapter
            groupBy: { query: true },
            select: { visits: true },
            time: day,
        })
        void insight.scopes.web.query({
            select: { visits: true },
            time: day,
            // @ts-expect-error country does not declare contains
            where: { country: { contains: 'J' } },
        })
        void insight.scopes.web.query({
            // @ts-expect-error unknown query fields are rejected
            groupby: { country: true },
            select: { visits: true },
            time: day,
        })
        // @ts-expect-error unknown Metrics are rejected
        void insight.scopes.web.query({ select: { sessions: true }, time: day })
    })

    it('widens query result when options.throw is optional boolean', () => {
        const options = undefined as { readonly throw?: boolean } | undefined
        const pending = insight.scopes.web.query({ select: { visits: true }, time: day }, options)
        type RunResult = Awaited<typeof pending>
        expectTypeOf<RunResult>().toExtend<
            | { readonly aggregate: { readonly visits: number | null } }
            | { readonly ok: true }
            | { readonly ok: false }
        >()
        expectTypeOf<{ readonly ok: false }>().not.toExtend<
            Awaited<
                ReturnType<
                    typeof insight.scopes.web.query<{ select: { visits: true }; time: typeof day }>
                >
            >
        >()
    })

    it('marks optional groupBy, grain, and compare parts optional in the result', () => {
        const flag = Math.random() > 0.5
        const pending = insight.scopes.web.query({
            ...(flag ? { compare: 'previous_period' as const } : {}),
            groupBy: flag ? { country: true as const } : {},
            select: { visits: true },
            time: { ...day, ...(flag ? { grain: 'day' as const } : {}) },
        })
        type Result = Awaited<typeof pending>
        expectTypeOf<Result['comparison']>().toExtend<
            { readonly aggregate: { readonly visits: number | null } } | undefined
        >()
        expectTypeOf<undefined>().toExtend<Result['comparison']>()
        expectTypeOf<undefined>().toExtend<Result['rows']>()
        type Row = NonNullable<Result['rows']>[number]
        expectTypeOf<undefined>().toExtend<Row['dimensions']>()
        expectTypeOf<undefined>().toExtend<Row['time']>()
    })

    it('rejects unknown Scopes', () => {
        // @ts-expect-error Scope names are inferred from configuration
        void insight.scopes.seo
    })
})

describe('events, plugin controllers, and provider operators', () => {
    it('infers typed Standard Schema event inputs and unknown event errors', () => {
        const events = {
            search: v.strictObject({ count: v.number(), kind: v.picklist(['docs', 'api']) }),
        }
        const eventsClient = createInsight({
            plugins: [eventsPlugin({ destinations: [], events })],
            providers: [],
        })
        expectTypeOf<EventInputs<typeof events>['search']>().toEqualTypeOf<{
            count: number
            kind: 'docs' | 'api'
        }>()
        // @ts-expect-error unknown events are rejected by types
        void eventsClient.events.track('unknown')
        // @ts-expect-error event names are strings
        void eventsClient.events.track(123)
    })

    it('attaches typed plugin controllers and enforces provider field operators', () => {
        const storePlugin = {
            name: 'store' as const,
            setup: () => ({ controller: { ready: true as const } }),
        }
        const withPlugin = createInsight({
            plugins: [storePlugin],
            providers: [],
        })
        expectTypeOf(withPlugin.store).toEqualTypeOf<{ ready: true }>()

        const webClient = createInsight({
            providers: [cloudflareWebAnalytics({ accountId: 'a', apiToken: 't', siteTag: 's' })],
        })
        void webClient.query({
            select: { visits: true },
            time: day,
            // @ts-expect-error Web Analytics does not advertise contains
            where: { country: { contains: 'JP' } },
        })
        void webClient.query({
            // @ts-expect-error activeUsers is not a Cloudflare native metric
            select: { activeUsers: true },
            time: day,
        })

        const aeClient = createInsight({
            providers: [
                cloudflareAnalyticsEngine({ accountId: 'a', apiToken: 't', dataset: 'events' }),
            ],
        })
        void aeClient.query({
            select: { events: true },
            time: day,
            // @ts-expect-error Analytics Engine advertises equality only
            where: { name: { ne: 'deploy' } },
        })

        const gscClient = createInsight({
            providers: [
                googleSearchConsole({
                    auth: { getAccessToken: () => 'tok' },
                    property: 'sc-domain:example.com',
                }),
            ],
        })
        void gscClient.query({
            select: { clicks: true },
            time: day,
            // @ts-expect-error country only exposes equality
            where: { country: { contains: 'jpn' } },
        })
    })
})
