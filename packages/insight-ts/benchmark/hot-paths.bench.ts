/* oxlint-disable vitest/expect-expect -- benchmarks measure execution; semantic assertions belong in contract suites */

import * as v from 'valibot'
import { beforeAll, describe, test } from 'vitest'

import { createInsight, defineProvider, relayEvents } from '../src/core/index.ts'
import { createHistory } from '../src/history/index.ts'
import { defineLogAdapter, type LogRecord } from '../src/logs/index.ts'
import { defineMetricAdapter } from '../src/metrics/index.ts'
import { cloudflareWebAnalytics } from '../src/providers/cloudflare/index.ts'
import { googleSearchConsole } from '../src/providers/google-search-console/index.ts'
import { defineTraceAdapter, type TraceRecord } from '../src/traces/index.ts'

const time = {
    from: '2026-01-01T00:00:00.000Z',
    grain: 'hour' as const,
    to: '2026-01-08T00:00:00.000Z',
}
const now = () => new Date('2026-02-01T00:00:00.000Z')
const context = (adapter: string, provider: string) => ({
    adapter,
    now,
    provider,
    scope: 'default',
})

const coreSource = defineMetricAdapter({
    execute: () => ({ values: { value: 1 } }),
    metrics: { value: {} },
})
const core = createInsight({
    now,
    providers: [defineProvider({ adapters: { value: coreSource }, id: 'app' })],
})

describe('Core query', () => {
    test('execute one canonical contribution', async ({ bench }) => {
        await bench('execute', async () => {
            await core.metrics({ metrics: ['value'], time })
        }).run()
    })

    test('schedule and deduplicate concurrent capability calls', async ({ bench }) => {
        await bench('execute', async () => {
            await Promise.all([
                core.metrics({ metrics: ['value'], time }),
                core.metrics({ metrics: ['value'], time }),
                core.metrics({
                    metrics: ['value'],
                    time: { ...time, to: '2026-01-09T00:00:00.000Z' },
                }),
            ])
        }).run()
    })
})

const metrics = defineMetricAdapter({
    dimensions: {
        country: { operators: ['eq', 'in', 'notIn'], type: 'string' },
        status: { operators: ['eq', 'gte'], type: 'number' },
    },
    execute: () => ({ values: { errors: 1, requests: 10 } }),
    metrics: {
        errors: { aggregation: 'sum' },
        requests: { aggregation: 'sum' },
    },
})

const mergeCount = 2000
const mergeBase = Date.parse('2026-01-01T00:00:00.000Z')
const requestsPoints = Array.from({ length: mergeCount }, (_, index) => ({
    dimensions: { country: index % 2 === 0 ? 'JP' : 'US' },
    time: new Date(mergeBase + index * 3_600_000).toISOString(),
    values: { requests: index + 1 },
}))
const errorsPoints = Array.from({ length: mergeCount }, (_, index) => ({
    dimensions: { country: index % 2 === 0 ? 'JP' : 'US' },
    time: new Date(mergeBase + index * 3_600_000).toISOString(),
    values: { errors: index % 5 },
}))
const mergeInsight = createInsight({
    now,
    providers: [
        defineProvider({
            adapters: {
                requests: defineMetricAdapter({
                    dimensions: { country: 'string' },
                    execute: () => ({ points: requestsPoints, values: { requests: mergeCount } }),
                    metrics: { requests: { aggregation: 'sum' } },
                }),
            },
            id: 'traffic',
        }),
        defineProvider({
            adapters: {
                errors: defineMetricAdapter({
                    dimensions: { country: 'string' },
                    execute: () => ({ points: errorsPoints, values: { errors: 100 } }),
                    metrics: { errors: { aggregation: 'sum' } },
                }),
            },
            id: 'errors',
        }),
    ],
})

describe('Metrics', () => {
    test('normalize typed filters and time ranges', async ({ bench }) => {
        const adapters = [metrics]
        await bench('execute', () => {
            metrics.contract.normalize(
                {
                    dimensions: ['country'],
                    metrics: ['requests', 'errors'],
                    time,
                    where: {
                        AND: [{ country: { in: ['US', 'JP', 'US'] } }, { status: { gte: 400 } }],
                    },
                },
                adapters,
            )
        }).run()
    })

    test('merge multi-adapter rows (2 adapters x 2,000 points)', async ({ bench }) => {
        await bench('execute', async () => {
            await mergeInsight.metrics({
                dimensions: ['country'],
                metrics: ['requests', 'errors'],
                projection: 'both',
                time: {
                    from: '2026-01-01T00:00:00.000Z',
                    grain: 'hour',
                    to: '2026-04-01T00:00:00.000Z',
                },
            })
        }).run()
    })
})

const materializationCases = [1, 5, 10].flatMap((metricCount) =>
    [100, 10_000].map((pointCount) => {
        const names = Array.from({ length: metricCount }, (_, index) => `metric${index}`)
        const values = Object.fromEntries(names.map((metric, index) => [metric, index]))
        const points = Array.from({ length: pointCount }, (_, index) => ({
            time: new Date(Date.parse(time.from) + index * 60_000).toISOString(),
            values,
        }))
        const source = defineMetricAdapter({
            execute: () => ({ points, values }),
            metrics: Object.fromEntries(names.map((metric) => [metric, {}])),
        })
        return {
            metricCount,
            pointCount,
            query: source.contract.normalize({ metrics: names, time }, [source]),
            source,
        }
    }),
)

describe('Metric materialization', () => {
    for (const fixture of materializationCases) {
        test(`${fixture.metricCount} metrics x ${fixture.pointCount} points`, async ({ bench }) => {
            await bench('execute', async () => {
                await fixture.source.execute(
                    fixture.query,
                    context('benchmark.metrics', 'benchmark'),
                )
            }).run()
        })
    }
})

const historyPoints = Array.from({ length: 24 * 7 }, (_, index) => ({
    dimensions: { service: index % 2 === 0 ? 'api' : 'worker' },
    time: new Date(Date.parse(time.from) + index * 3_600_000).toISOString(),
    values: { errorRate: 0.05, errors: 5, requests: 100 },
}))
const historySource = defineMetricAdapter({
    dimensions: { service: 'string' },
    execute: () => ({
        points: historyPoints,
        values: { errorRate: 0.05, errors: 840, requests: 16_800 },
    }),
    history: {
        dimensions: ['service'],
        grain: 'hour',
        metrics: ['errorRate', 'errors', 'requests'],
    },
    metrics: {
        errorRate: { aggregation: { denominator: 'requests', kind: 'ratio', numerator: 'errors' } },
        errors: { aggregation: 'sum' },
        requests: { aggregation: 'sum' },
    },
})

const pacificTime = {
    from: '2026-01-01T08:00:00.000Z',
    grain: 'day' as const,
    to: '2026-02-01T08:00:00.000Z',
}
const pacificPoints = Array.from({ length: 31 * 20 }, (_, index) => ({
    dimensions: { country: index % 2 === 0 ? 'JP' : 'US' },
    time: new Date(
        Date.parse(pacificTime.from) + Math.floor(index / 20) * 86_400_000,
    ).toISOString(),
    values: { clicks: 10, ctr: 0.1, impressions: 100 },
}))
const pacificHistorySource = defineMetricAdapter({
    dimensions: { country: 'string' },
    execute: () => ({
        points: pacificPoints,
        values: { clicks: 6200, ctr: 0.1, impressions: 62_000 },
    }),
    history: {
        dimensions: ['country'],
        grain: 'day',
        metrics: ['clicks', 'ctr', 'impressions'],
        timezone: 'America/Los_Angeles',
    },
    metrics: {
        clicks: { aggregation: 'sum' },
        ctr: { aggregation: { denominator: 'impressions', kind: 'ratio', numerator: 'clicks' } },
        impressions: { aggregation: 'sum' },
    },
})

/** The Map-backed key-value store History needs; Nitro storage behaves the same way. */
const mapStorage = () => {
    const items = new Map<string, object>()
    return {
        getItem: (key: string) => items.get(key) ?? null,
        removeItem: (key: string) => items.delete(key),
        setItem: (key: string, value: object) => items.set(key, value),
    }
}

const benchmarkHistory = () =>
    createInsight({
        history: createHistory({ storage: mapStorage() }),
        now,
        providers: [defineProvider({ adapters: { metrics: historySource }, id: 'app' })],
    })
const coveredHistory = benchmarkHistory()
const coveredPacific = createInsight({
    history: createHistory({ storage: mapStorage() }),
    now: () => new Date('2026-03-01T00:00:00.000Z'),
    providers: [defineProvider({ adapters: { search: pacificHistorySource }, id: 'app' })],
})

describe('History', () => {
    beforeAll(async () => {
        await coveredHistory.history.sync({ range: time })
        await coveredPacific.history.sync({ range: pacificTime })
    })

    test('cold materialization', async ({ bench }) => {
        await bench('execute', async () => {
            const history = benchmarkHistory()
            await history.history.sync({ range: time })
        }).run()
    })

    test('read an already-covered range', async ({ bench }) => {
        await bench('execute', async () => {
            await coveredHistory.metrics({
                dimensions: ['service'],
                metrics: ['errorRate', 'requests'],
                time: { ...time, grain: 'day' },
            })
        }).run()
    })

    test('read an already-covered non-UTC month with ratio rollup', async ({ bench }) => {
        await bench('execute', async () => {
            await coveredPacific.metrics({
                dimensions: ['country'],
                metrics: ['clicks', 'ctr'],
                time: pacificTime,
                timezone: 'America/Los_Angeles',
            })
        }).run()
    })
})

const cloudflareAggregate = [
    {
        avg: { sampleInterval: 1 },
        count: 10,
        sum: { visits: 8 },
    },
]
const cloudflareRows = [
    {
        avg: { sampleInterval: 1 },
        count: 10,
        dimensions: { country: 'JP', time: time.from },
        sum: { visits: 8 },
    },
]
const cloudflarePayload = JSON.stringify({
    data: {
        viewer: {
            accounts: [
                {
                    aggregate: cloudflareAggregate,
                    q0Aggregate: cloudflareAggregate,
                    q0Rows: cloudflareRows,
                    q1Aggregate: cloudflareAggregate,
                    q1Rows: cloudflareRows,
                    rows: cloudflareRows,
                },
            ],
        },
    },
})
const cloudflare = cloudflareWebAnalytics({
    accountId: 'account',
    apiToken: 'token',
    fetch: async () =>
        new Response(cloudflarePayload, { headers: { 'content-type': 'application/json' } }),
    siteTag: 'site',
}).adapters.webAnalytics
const cloudflareQuery = cloudflare.contract.normalize(
    {
        dimensions: ['country'],
        metrics: ['pageViews', 'visits'],
        time,
        where: { country: { in: ['JP', 'US'] } },
    },
    [cloudflare],
)
const searchConsoleAggregatePayload = JSON.stringify({
    rows: [{ clicks: 25_000, ctr: 0.5, impressions: 50_000, position: 3 }],
})
const searchConsolePayload = JSON.stringify({
    rows: Array.from({ length: 25_000 }, (_, index) => ({
        clicks: 1,
        ctr: 0.5,
        impressions: 2,
        keys: ['2026-01-01', index % 2 === 0 ? 'jpn' : 'usa', `query-${index}`, `/page-${index}`],
        position: 3,
    })),
})
const searchConsole = googleSearchConsole({
    auth: { getAccessToken: async () => 'token' },
    fetch: async (_input, init) => {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
        return body?.dimensions?.length === 0
            ? new Response(searchConsoleAggregatePayload, {
                  headers: { 'content-type': 'application/json' },
              })
            : new Response(searchConsolePayload, {
                  headers: { 'content-type': 'application/json' },
              })
    },
    property: 'sc-domain:example.com',
}).adapters.searchAnalytics
const searchConsoleQuery = searchConsole.contract.normalize(
    {
        dimensions: ['date', 'country', 'query', 'page'],
        limit: 25_000,
        metrics: ['clicks', 'impressions', 'ctr', 'averagePosition'],
        time: { ...time, grain: 'day' },
    },
    [searchConsole],
)

describe('Provider normalization', () => {
    test('translate and normalize a Cloudflare response', async ({ bench }) => {
        await bench('execute', async () => {
            await cloudflare.execute(
                cloudflareQuery,
                context('cloudflare-web-analytics.webAnalytics', 'cloudflare-web-analytics'),
            )
        }).run()
    })

    test('coalesce concurrent Cloudflare responses', async ({ bench }) => {
        await bench('execute', async () => {
            await Promise.all([
                cloudflare.execute(
                    cloudflareQuery,
                    context('cloudflare-web-analytics.webAnalytics', 'cloudflare-web-analytics'),
                ),
                cloudflare.execute(
                    cloudflareQuery,
                    context('cloudflare-web-analytics.webAnalytics', 'cloudflare-web-analytics'),
                ),
            ])
        }).run()
    })

    test('normalize 25,000 Search Console multi-dimension rows', async ({ bench }) => {
        await bench('execute', async () => {
            await searchConsole.execute(
                searchConsoleQuery,
                context('google-search-console.searchAnalytics', 'google-search-console'),
            )
        }).run()
    })
})

const relayClient = createInsight({
    events: {
        signup: v.strictObject({ plan: v.picklist(['free', 'pro']) }),
    },
    now,
    providers: [defineProvider({ events: { track() {} }, id: 'sink' })],
})
const relayBody = JSON.stringify({
    events: Array.from({ length: 100 }, (_, index) => ({
        name: 'signup',
        properties: { plan: index % 2 === 0 ? 'free' : 'pro' },
    })),
})

const logsPageA: readonly LogRecord[] = Array.from({ length: 500 }, (_, index) => ({
    id: `a-${index}`,
    severity: 'info',
    timestamp: new Date(mergeBase + index * 1000).toISOString(),
}))
const logsPageB: readonly LogRecord[] = Array.from({ length: 500 }, (_, index) => ({
    id: `b-${index}`,
    severity: 'error',
    timestamp: new Date(mergeBase + index * 1000).toISOString(),
}))
const tracePageA: readonly TraceRecord[] = Array.from({ length: 250 }, (_, index) => ({
    durationMs: 10 + index,
    startTime: new Date(mergeBase + index * 1000).toISOString(),
    status: 'ok',
    traceId: `ta-${index}`,
}))
const tracePageB: readonly TraceRecord[] = Array.from({ length: 250 }, (_, index) => ({
    durationMs: 20 + index,
    startTime: new Date(mergeBase + index * 1000).toISOString(),
    status: 'error',
    traceId: `tb-${index}`,
}))
const recordsInsight = createInsight({
    now,
    providers: [
        defineProvider({
            adapters: {
                logs: defineLogAdapter({ execute: () => ({ logs: logsPageA }) }),
                traces: defineTraceAdapter({ execute: () => ({ traces: tracePageA }) }),
            },
            id: 'edge',
        }),
        defineProvider({
            adapters: {
                logs: defineLogAdapter({ execute: () => ({ logs: logsPageB }) }),
                traces: defineTraceAdapter({ execute: () => ({ traces: tracePageB }) }),
            },
            id: 'worker',
        }),
    ],
})

describe('Events and record capabilities', () => {
    test('relay a 100-event batch', async ({ bench }) => {
        await bench('execute', async () => {
            await relayEvents(
                new Request('https://app.example/api/_insight/events', {
                    body: relayBody,
                    headers: { 'content-type': 'application/json' },
                    method: 'POST',
                }),
                relayClient,
            )
        }).run()
    })

    test('merge 2 adapters x 500 logs and 250 traces', async ({ bench }) => {
        await bench('execute', async () => {
            await Promise.all([
                recordsInsight.logs({ limit: 500, time }),
                recordsInsight.traces({ limit: 250, time }),
            ])
        }).run()
    })
})
