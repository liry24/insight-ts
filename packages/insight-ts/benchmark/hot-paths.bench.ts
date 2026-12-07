/* oxlint-disable vitest/expect-expect -- benchmarks measure execution; semantic assertions belong in contract suites */

import { beforeAll, describe, test } from 'vitest'

import { createInsight, defineProvider } from '../src/core/index.ts'
import { planQuery } from '../src/core/query.ts'
import { historyPlugin } from '../src/history/index.ts'
import { defineMetricAdapter, type NormalizedMetricQuery } from '../src/metrics/index.ts'
import { cloudflareWebAnalytics } from '../src/providers/cloudflare/index.ts'
import { googleSearchConsole } from '../src/providers/google-search-console/index.ts'

const time = {
    from: '2026-01-01T00:00:00.000Z',
    grain: 'hour',
    to: '2026-01-08T00:00:00.000Z',
} as const
const range = { from: time.from, to: time.to }
const now = () => new Date('2026-02-01T00:00:00.000Z')
const context = (adapter: string, provider: string) => ({
    adapter,
    now,
    provider,
    scope: 'default',
})
const normalized = (query: Partial<NormalizedMetricQuery>): NormalizedMetricQuery => ({
    dimensions: [],
    include: { aggregate: true, rows: false },
    metrics: [],
    time: range,
    timezone: 'UTC',
    ...query,
})

const coreSource = defineMetricAdapter({
    execute: () => ({ aggregate: { value: 1 } }),
    metrics: { value: {} },
})
const core = createInsight({
    now,
    providers: [defineProvider({ adapters: { value: coreSource }, id: 'app' })],
})

describe('Core query', () => {
    test('execute one query', async ({ bench }) => {
        await bench('execute', async () => {
            await core.query({ select: { value: true }, time: range })
        }).run()
    })

    test('schedule and deduplicate concurrent queries', async ({ bench }) => {
        await bench('execute', async () => {
            await Promise.all([
                core.query({ select: { value: true }, time: range }),
                core.query({ select: { value: true }, time: range }),
                core.query({
                    select: { value: true },
                    time: { ...range, to: '2026-01-09T00:00:00.000Z' },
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
    execute: () => ({ aggregate: { errors: 1, requests: 10 } }),
    metrics: {
        errors: { aggregation: 'sum' },
        requests: { aggregation: 'sum' },
    },
})
const owner = { definition: metrics }
const owners = new Map([
    ['errors', owner],
    ['requests', owner],
])

const rowCount = 4000
const rowBase = Date.parse('2026-01-01T00:00:00.000Z')
const groupedRows = Array.from({ length: rowCount }, (_, index) => ({
    dimensions: { country: index % 2 === 0 ? 'JP' : 'US' },
    metrics: { errors: index % 5, requests: index + 1 },
    time: new Date(rowBase + Math.floor(index / 2) * 3_600_000).toISOString(),
}))
const rowsInsight = createInsight({
    now,
    providers: [
        defineProvider({
            adapters: {
                traffic: defineMetricAdapter({
                    dimensions: { country: 'string' },
                    execute: () => ({
                        aggregate: { errors: 100, requests: rowCount },
                        rows: groupedRows,
                    }),
                    metrics: { errors: { aggregation: 'sum' }, requests: { aggregation: 'sum' } },
                }),
            },
            id: 'traffic',
        }),
    ],
})

describe('Metrics', () => {
    test('plan a query with typed filters and time ranges', async ({ bench }) => {
        await bench('execute', () => {
            planQuery(
                {
                    groupBy: { country: true },
                    orderBy: { requests: 'desc' },
                    select: { errors: true, requests: true },
                    time,
                    where: {
                        AND: [{ country: { in: ['US', 'JP', 'US'] } }, { status: { gte: 400 } }],
                    },
                },
                owners,
                now,
            )
        }).run()
    })

    test(`validate ${rowCount.toLocaleString('en')} grouped rows`, async ({ bench }) => {
        await bench('execute', async () => {
            await rowsInsight.query({
                groupBy: { country: true },
                select: { errors: true, requests: true },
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
    [100, 10_000].map((rowTotal) => {
        const names = Array.from({ length: metricCount }, (_, index) => `metric${index}`)
        const values = Object.fromEntries(names.map((metric, index) => [metric, index]))
        const rows = Array.from({ length: rowTotal }, (_, index) => ({
            metrics: values,
            time: new Date(Date.parse(time.from) + index * 60_000).toISOString(),
        }))
        const source = defineMetricAdapter({
            execute: () => ({ aggregate: values, rows }),
            metrics: Object.fromEntries(names.map((metric) => [metric, {}])),
        })
        return {
            metricCount,
            query: normalized({
                grain: 'minute',
                include: { aggregate: true, rows: true },
                metrics: names,
            }),
            rowTotal,
            source,
        }
    }),
)

describe('Metric materialization', () => {
    for (const fixture of materializationCases) {
        test(`${fixture.metricCount} metrics x ${fixture.rowTotal} rows`, async ({ bench }) => {
            await bench('execute', async () => {
                await fixture.source.execute(
                    fixture.query,
                    context('benchmark.metrics', 'benchmark'),
                )
            }).run()
        })
    }
})

const historyRows = Array.from({ length: 24 * 7 }, (_, index) => ({
    dimensions: { service: index % 2 === 0 ? 'api' : 'worker' },
    metrics: { errorRate: 0.05, errors: 5, requests: 100 },
    time: new Date(Date.parse(time.from) + index * 3_600_000).toISOString(),
}))
const historySource = defineMetricAdapter({
    dimensions: { service: 'string' },
    execute: () => ({
        aggregate: { errorRate: 0.05, errors: 840, requests: 16_800 },
        rows: historyRows,
    }),
    history: {
        dimensions: ['service'],
        grains: ['hour'],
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
    grain: 'day',
    to: '2026-02-01T08:00:00.000Z',
} as const
const pacificRange = { from: pacificTime.from, to: pacificTime.to }
const pacificRows = Array.from({ length: 31 * 20 }, (_, index) => ({
    dimensions: { country: index % 2 === 0 ? 'JP' : 'US' },
    metrics: { clicks: 10, ctr: 0.1, impressions: 100 },
    time: new Date(
        Date.parse(pacificTime.from) + Math.floor(index / 20) * 86_400_000,
    ).toISOString(),
}))
const pacificHistorySource = defineMetricAdapter({
    dimensions: { country: 'string' },
    execute: () => ({
        aggregate: { clicks: 6200, ctr: 0.1, impressions: 62_000 },
        rows: pacificRows,
    }),
    history: {
        dimensions: ['country'],
        grains: ['day'],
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
        now,
        plugins: [historyPlugin({ grains: ['hour'], storage: mapStorage() })],
        providers: [defineProvider({ adapters: { metrics: historySource }, id: 'app' })],
    })
const coveredHistory = benchmarkHistory()
const coveredPacific = createInsight({
    now: () => new Date('2026-03-01T00:00:00.000Z'),
    plugins: [historyPlugin({ storage: mapStorage() })],
    providers: [defineProvider({ adapters: { search: pacificHistorySource }, id: 'app' })],
})

describe('History', () => {
    beforeAll(async () => {
        await coveredHistory.history.sync({ range })
        await coveredPacific.history.sync({ range: pacificRange })
    })

    test('cold materialization', async ({ bench }) => {
        await bench('execute', async () => {
            const history = benchmarkHistory()
            await history.history.sync({ range })
        }).run()
    })

    test('read an already-covered range', async ({ bench }) => {
        await bench('execute', async () => {
            await coveredHistory.query({
                groupBy: { service: true },
                select: { errorRate: true, requests: true },
                time: { ...range, grain: 'day' },
            })
        }).run()
    })

    test('read an already-covered non-UTC month with ratio rollup', async ({ bench }) => {
        await bench('execute', async () => {
            await coveredPacific.query({
                groupBy: { country: true },
                select: { clicks: true, ctr: true },
                time: pacificTime,
                timezone: 'America/Los_Angeles',
            })
        }).run()
    })
})

const cloudflareAggregate = [{ avg: { sampleInterval: 1 }, count: 10, sum: { visits: 8 } }]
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
const cloudflareQuery = normalized({
    dimensions: ['country'],
    grain: 'hour',
    include: { aggregate: true, rows: true },
    metrics: ['pageViews', 'visits'],
    where: { field: 'country', operator: 'in', value: ['JP', 'US'] },
})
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
const searchConsoleQuery = normalized({
    dimensions: ['country', 'query', 'page'],
    grain: 'day',
    include: { aggregate: true, rows: true },
    limit: 25_000,
    metrics: ['clicks', 'impressions', 'ctr', 'averagePosition'],
    time: { from: '2026-01-01T08:00:00.000Z', to: '2026-01-08T08:00:00.000Z' },
})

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

const yearFrom = Date.parse('2025-01-01T00:00:00.000Z')
const iso = (instant: number) => new Date(instant).toISOString()

/** 25,000 distinct (country, device, page) groups in one day. */
const wideRows = Array.from({ length: 25_000 }, (_, index) => ({
    dimensions: {
        country: `c${index % 10}`,
        device: `d${Math.floor(index / 10) % 5}`,
        page: `/p${Math.floor(index / 50)}`,
    },
    metrics: { requests: index + 1 },
    time: '2025-12-01T00:00:00.000Z',
}))
const wideHistory = createInsight({
    now,
    plugins: [historyPlugin({ grains: ['day'], storage: mapStorage() })],
    providers: [
        defineProvider({
            adapters: {
                pages: defineMetricAdapter({
                    dimensions: { country: 'string', device: 'string', page: 'string' },
                    execute: () => ({ rows: wideRows }),
                    history: {
                        dimensions: ['country', 'device', 'page'],
                        grains: ['day'],
                        metrics: ['requests'],
                    },
                    metrics: { requests: { aggregation: 'sum' } },
                }),
            },
            id: 'app',
        }),
    ],
})
const wideDay = { from: '2025-12-01T00:00:00.000Z', to: '2025-12-02T00:00:00.000Z' }

/** One value every 24 hours of a range; `fillMissing` creates the other 23 buckets of each day. */
const sparseRows = new Map<string, { metrics: { requests: number }; time: string }[]>()
const sparseInsight = createInsight({
    now,
    providers: [
        defineProvider({
            adapters: {
                sparse: defineMetricAdapter({
                    execute(query) {
                        let rows = sparseRows.get(query.time.from)
                        if (!rows) {
                            const from = Date.parse(query.time.from)
                            rows = Array.from({ length: 365 }, (_, index) => ({
                                metrics: { requests: index },
                                time: iso(from + index * 86_400_000),
                            }))
                            sparseRows.set(query.time.from, rows)
                        }
                        return { rows }
                    },
                    metrics: { requests: { aggregation: 'sum' } },
                }),
            },
            id: 'app',
        }),
    ],
})
const yearOfHours = (timezone: string, from: string) =>
    ({
        fillMissing: 0,
        include: { rows: true },
        select: { requests: true },
        time: { from, grain: 'hour', to: iso(Date.parse(from) + 8760 * 3_600_000) },
        timezone,
    }) as const

const largeRows = Array.from({ length: 10_000 }, (_, index) => ({
    metrics: { requests: index },
    time: iso(yearFrom + index * 60_000),
}))
const largeInsight = createInsight({
    now,
    providers: [
        defineProvider({
            adapters: {
                large: defineMetricAdapter({
                    execute: () => ({ aggregate: { requests: 1 }, rows: largeRows }),
                    metrics: { requests: { aggregation: 'sum' } },
                }),
            },
            id: 'app',
        }),
    ],
})
const largeQuery = {
    include: { aggregate: true, rows: true },
    select: { requests: true },
    time: { from: iso(yearFrom), grain: 'minute', to: iso(yearFrom + 10_000 * 60_000) },
} as const

/** Storage that serializes every document, as remote drivers do, and answers asynchronously. */
const jsonStorage = () => {
    const items = new Map<string, string>()
    return {
        getItem: async (key: string): Promise<unknown> => {
            const value = items.get(key)
            const parsed: unknown = value === undefined ? null : JSON.parse(value)
            return parsed
        },
        removeItem: async (key: string) => {
            items.delete(key)
        },
        setItem: async (key: string, value: unknown) => {
            items.set(key, JSON.stringify(value))
        },
    }
}
const hourlySource = defineMetricAdapter({
    execute(query) {
        const rows = []
        for (let at = Date.parse(query.time.from); at < Date.parse(query.time.to);) {
            rows.push({ metrics: { requests: 1 }, time: iso(at) })
            at += 3_600_000
        }
        return { rows }
    },
    history: { grains: ['hour'], metrics: ['requests'] },
    metrics: { requests: { aggregation: 'sum' } },
})

describe('Scale', () => {
    beforeAll(async () => {
        await wideHistory.history.sync({ range: wideDay })
    })

    test('restore 25,000 rows of three dimensions from History', async ({ bench }) => {
        await bench('execute', async () => {
            await wideHistory.query({
                groupBy: { country: true, device: true, page: true },
                select: { requests: true },
                source: 'history',
                time: wideDay,
            })
        }).run()
    })

    for (const [timezone, from] of [
        ['Asia/Tokyo', '2024-12-31T15:00:00.000Z'],
        ['America/Los_Angeles', '2025-01-01T08:00:00.000Z'],
    ] as const) {
        test(`fill 8,760 hours in ${timezone}`, async ({ bench }) => {
            await bench('execute', async () => {
                await sparseInsight.query(yearOfHours(timezone, from))
            }).run()
        })
    }

    test('share one 10,000-row execution among concurrent queries', async ({ bench }) => {
        await bench('execute', async () => {
            await Promise.all([
                largeInsight.query(largeQuery),
                largeInsight.query(largeQuery),
                largeInsight.query(largeQuery),
            ])
        }).run()
    })

    for (const days of [90, 365]) {
        test(`sync, answer, and expire ${days} partitions in JSON storage`, async ({ bench }) => {
            const span = { from: iso(yearFrom), to: iso(yearFrom + days * 86_400_000) }
            await bench('execute', async () => {
                const insight = createInsight({
                    now,
                    plugins: [historyPlugin({ grains: ['hour'], storage: jsonStorage() })],
                    providers: [defineProvider({ adapters: { hourly: hourlySource }, id: 'app' })],
                })
                await insight.history.sync({ range: span })
                await insight.query({
                    select: { requests: true },
                    source: 'history',
                    time: { ...span, grain: 'day' },
                })
                await insight.history.expire({ before: span.to })
            }).run()
        })
    }
})
