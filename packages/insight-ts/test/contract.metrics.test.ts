import { describe, expect, it, vi } from 'vitest'

import { createInsight, defineProvider } from '../src/core/index.ts'
import {
    defineMetricAdapter,
    type MetricAdapterOutput,
    type NormalizedMetricQuery,
} from '../src/metrics/index.ts'

const time = {
    from: '2026-08-01T00:00:00.000Z',
    to: '2026-08-02T00:00:00.000Z',
} as const

const single = <const TAdapter extends ReturnType<typeof defineMetricAdapter>>(adapter: TAdapter) =>
    createInsight({ providers: [defineProvider({ adapters: { usage: adapter }, id: 'app' })] })

/** Query as a JavaScript caller would, past the compile-time checks. */
const untyped = (client: { query(query: never): Promise<unknown> }, query: unknown) =>
    // The runtime contract is what these tests check, so the query skips its static type.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    client.query(query as never)

describe('Metric queries', () => {
    it('normalizes the query and returns grouped rows with metrics, dimensions, and time', async () => {
        const execute = vi.fn<(query: NormalizedMetricQuery) => MetricAdapterOutput>(() => ({
            aggregate: { errors: 1, requests: 7 },
            rows: [
                {
                    dimensions: { country: 'JP' },
                    metrics: { errors: 1, requests: 7 },
                    time: '2026-08-01T10:00:00Z',
                },
            ],
        }))
        const insight = single(
            defineMetricAdapter({
                dimensions: { country: { operators: ['eq'], type: 'string' } },
                execute,
                metrics: { errors: {}, requests: {} },
            }),
        )

        const result = await insight.query({
            groupBy: { country: true },
            select: { requests: true },
            time: { ...time, grain: 'hour' },
            where: { country: 'JP' },
        })

        expect(execute).toHaveBeenCalledOnce()
        expect(execute.mock.calls[0]![0]).toEqual({
            dimensions: ['country'],
            grain: 'hour',
            include: { aggregate: true, rows: true },
            metrics: ['requests'],
            time,
            timezone: 'UTC',
            where: { field: 'country', operator: 'eq', value: 'JP' },
        })
        expect(result).toMatchObject({
            aggregate: { requests: 7 },
            rows: [
                {
                    dimensions: { country: 'JP' },
                    metrics: { requests: 7 },
                    time: '2026-08-01T10:00:00.000Z',
                },
            ],
        })
    })

    it('includes the aggregate by default and rows when the query splits by dimension or time', async () => {
        const execute = vi.fn<(query: NormalizedMetricQuery) => MetricAdapterOutput>(() => ({
            aggregate: { requests: 7 },
            rows: [
                {
                    dimensions: { country: 'JP' },
                    metrics: { requests: 3 },
                    time: '2026-08-01T00:00:00Z',
                },
            ],
        }))
        const insight = single(
            defineMetricAdapter({
                dimensions: { country: 'string' },
                execute,
                metrics: { requests: {} },
            }),
        )

        const total = await insight.query({ select: { requests: true }, time })
        const grouped = await insight.query({
            groupBy: { country: true },
            select: { requests: true },
            time,
        })
        const series = await insight.query({
            select: { requests: true },
            time: { ...time, grain: 'day' },
        })
        const rowsOnly = await insight.query({
            groupBy: { country: true },
            include: { rows: true },
            select: { requests: true },
            time,
        })

        expect(total).toMatchObject({ aggregate: { requests: 7 } })
        expect(total).not.toHaveProperty('rows')
        expect(grouped).toMatchObject({
            aggregate: { requests: 7 },
            rows: [{ dimensions: { country: 'JP' }, metrics: { requests: 3 } }],
        })
        expect(grouped.rows[0]).not.toHaveProperty('time')
        expect(series.rows[0]).toEqual({
            metrics: { requests: 3 },
            time: '2026-08-01T00:00:00.000Z',
        })
        expect(rowsOnly).not.toHaveProperty('aggregate')
        expect(execute.mock.calls.map(([query]) => query.include)).toEqual([
            { aggregate: true, rows: false },
            { aggregate: true, rows: true },
            { aggregate: true, rows: true },
            { aggregate: false, rows: true },
        ])
    })

    it('sends equivalent filters to the adapter in one canonical form', async () => {
        const execute = vi.fn<(query: NormalizedMetricQuery) => MetricAdapterOutput>(() => ({
            aggregate: { requests: 1 },
        }))
        const insight = single(
            defineMetricAdapter({
                dimensions: {
                    country: { operators: ['eq', 'in'], type: 'string' },
                    latency: { operators: ['gt'], type: 'number' },
                },
                execute,
                metrics: { requests: {} },
            }),
        )

        await insight.query({
            select: { requests: true },
            time,
            where: { country: 'JP', latency: { gt: 10 } },
        })
        await insight.query({
            select: { requests: true },
            time,
            where: { AND: [{ latency: { gt: 10 } }, { country: { eq: 'JP' } }] },
        })

        expect(execute).toHaveBeenCalledTimes(2)
        expect(execute.mock.calls[0]![0].where).toEqual(execute.mock.calls[1]![0].where)
    })

    it('rejects invalid queries with typed codes before I/O', async () => {
        const execute = vi.fn<() => MetricAdapterOutput>(() => ({ aggregate: { requests: 1 } }))
        const insight = single(
            defineMetricAdapter({
                dimensions: {
                    country: { operators: ['eq', 'in'], type: 'string' },
                    latency: { operators: ['gt'], type: 'number' },
                },
                execute,
                metrics: { requests: {} },
            }),
        )
        const day = { ...time, grain: 'day' } as const
        const invalid: [query: unknown, code: string, detail?: Record<string, unknown>][] = [
            [
                { select: { requets: true }, time },
                'INSIGHT_Q2002',
                { fix: 'Did you mean "requests"?' },
            ],
            [
                { groupBy: { contry: true }, select: { requests: true }, time },
                'INSIGHT_Q2003',
                { fix: 'Did you mean "country"?' },
            ],
            [{ select: { requests: true }, time, where: { country: { gt: 10 } } }, 'INSIGHT_Q2001'],
            [
                { select: { requests: true }, time, where: { latency: { gt: 'slow' } } },
                'INSIGHT_Q2001',
            ],
            [{ select: {}, time }, 'INSIGHT_Q2001'],
            [{ select: { requests: 1 }, time }, 'INSIGHT_Q2001'],
            [
                { selct: { requests: true }, time },
                'INSIGHT_Q2001',
                { message: expect.stringMatching(/did you mean "select"/) },
            ],
            [{ include: {}, select: { requests: true }, time }, 'INSIGHT_Q2001'],
            [{ limit: 0, select: { requests: true }, time }, 'INSIGHT_Q2001'],
            [{ select: { requests: true }, time, timezone: 'Mars/Base' }, 'INSIGHT_Q2001'],
            [{ orderBy: { country: 'desc' }, select: { requests: true }, time }, 'INSIGHT_Q2001'],
            [{ orderBy: { requests: 'up' }, select: { requests: true }, time }, 'INSIGHT_Q2001'],
            [
                { select: { requests: true }, time: { ...time, grain: 'fortnight' } },
                'INSIGHT_Q2001',
            ],
            [{ fillMissing: 0, select: { requests: true }, time }, 'INSIGHT_Q2006'],
            [{ fillMissing: 1, select: { requests: true }, time: day }, 'INSIGHT_Q2001'],
            [
                {
                    fillMissing: 0,
                    groupBy: { country: true },
                    select: { requests: true },
                    time: day,
                },
                'INSIGHT_Q2001',
                { message: expect.stringMatching(/groupBy/) },
            ],
            [{ select: { requests: true }, time: { last: '7y' } }, 'INSIGHT_Q2001'],
            [{ select: { requests: true }, time: { last: '0d' } }, 'INSIGHT_Q2001'],
            [{ select: { requests: true }, time: { ...time, last: '7d' } }, 'INSIGHT_Q2001'],
            [{ select: { requests: true }, source: 'cache', time }, 'INSIGHT_Q2001'],
        ]

        await Promise.all(
            invalid.map(([query, code, detail]) =>
                expect(untyped(insight, query)).rejects.toMatchObject({ code, ...detail }),
            ),
        )
        expect(execute).not.toHaveBeenCalled()
    })

    it('rejects timestamps without an explicit offset before I/O', async () => {
        const execute = vi.fn<() => MetricAdapterOutput>(() => ({ aggregate: { requests: 1 } }))
        const insight = single(defineMetricAdapter({ execute, metrics: { requests: {} } }))

        await Promise.all(
            [
                { from: '2026-08-01', to: '2026-08-02' },
                { from: '2026-08-01T00:00:00', to: '2026-08-02T00:00:00' },
                { from: '2026-08-02T00:00:00Z', to: '2026-08-01T00:00:00Z' },
            ].map((range) =>
                expect(
                    untyped(insight, { select: { requests: true }, time: range }),
                ).rejects.toMatchObject({ code: 'INSIGHT_Q2001' }),
            ),
        )
        expect(execute).not.toHaveBeenCalled()
    })

    it('rejects queries that span adapters before I/O', async () => {
        const execute = vi.fn<() => MetricAdapterOutput>(() => ({}))
        const insight = createInsight({
            providers: [
                defineProvider({
                    adapters: {
                        traffic: defineMetricAdapter({ execute, metrics: { requests: {} } }),
                    },
                    id: 'traffic',
                }),
                defineProvider({
                    adapters: {
                        errors: defineMetricAdapter({ execute, metrics: { errors: {} } }),
                    },
                    id: 'errors',
                }),
            ],
        })

        await expect(
            // @ts-expect-error a query reads Metrics of one adapter
            insight.query({ select: { errors: true, requests: true }, time }),
        ).rejects.toMatchObject({
            code: 'INSIGHT_Q2005',
            data: { metrics: ['errors', 'requests'] },
        })
        expect(execute).not.toHaveBeenCalled()
    })

    it('applies the row limit to adapter rows', async () => {
        const insight = single(
            defineMetricAdapter({
                execute: () => ({
                    rows: [1, 2, 3].map((hour) => ({
                        metrics: { requests: hour },
                        time: `2026-08-01T0${hour}:00:00Z`,
                    })),
                }),
                metrics: { requests: {} },
            }),
        )

        const result = await insight.query({
            include: { rows: true },
            limit: 2,
            select: { requests: true },
            time: { ...time, grain: 'hour' },
        })

        expect(result.rows.map((row) => row.metrics.requests)).toEqual([1, 2])
    })

    it('compares the aggregate with the previous period', async () => {
        const execute = vi.fn<(query: NormalizedMetricQuery) => MetricAdapterOutput>((query) => ({
            aggregate:
                query.time.from === time.from
                    ? { errors: 3, requests: 15 }
                    : { errors: 0, requests: 10 },
            ...(query.include.rows
                ? {
                      rows: [
                          { dimensions: { country: 'JP' }, metrics: { errors: 3, requests: 15 } },
                      ],
                  }
                : {}),
        }))
        const insight = single(
            defineMetricAdapter({
                dimensions: { country: 'string' },
                execute,
                metrics: { errors: {}, requests: {} },
            }),
        )

        const result = await insight.query({
            compare: 'previous_period',
            groupBy: { country: true },
            select: { errors: true, requests: true },
            time,
        })

        expect(execute).toHaveBeenCalledTimes(2)
        expect(execute.mock.calls[1]![0]).toEqual({
            dimensions: [],
            include: { aggregate: true, rows: false },
            metrics: ['errors', 'requests'],
            time: { from: '2026-07-31T00:00:00.000Z', to: time.from },
            timezone: 'UTC',
        })
        expect(result.comparison).toEqual({
            aggregate: { errors: 0, requests: 10 },
            delta: { errors: 3, requests: 5 },
            rate: { errors: null, requests: 0.5 },
        })
        expect(result.rows).toHaveLength(1)
    })

    it('reports Provider errors for rows that break the adapter contract', async () => {
        const cases: [output: MetricAdapterOutput, query: Record<string, unknown>][] = [
            [{ aggregate: {} }, {}],
            [{ aggregate: { requests: Number.NaN } }, {}],
            [
                { rows: [{ dimensions: { country: null }, metrics: { requests: 1 } }] },
                { groupBy: { country: true }, include: { rows: true } },
            ],
            [
                { rows: [{ metrics: { requests: 1 } }] },
                { include: { rows: true }, time: { ...time, grain: 'day' } },
            ],
        ]
        await Promise.all(
            cases.map(([output, query]) => {
                const insight = single(
                    defineMetricAdapter({
                        dimensions: {
                            country: 'string',
                            referer: { nullable: true, type: 'string' },
                        },
                        execute: () => output,
                        metrics: { requests: {} },
                    }),
                )
                return expect(
                    untyped(insight, { select: { requests: true }, time, ...query }),
                ).rejects.toMatchObject({
                    code: 'INSIGHT_P5001',
                    provider: 'app',
                    retryable: false,
                })
            }),
        )

        const nullable = single(
            defineMetricAdapter({
                dimensions: { referer: { nullable: true, type: 'string' } },
                execute: () => ({
                    rows: [{ dimensions: { referer: null }, metrics: { requests: null } }],
                }),
                metrics: { requests: {} },
            }),
        )
        await expect(
            nullable.query({
                groupBy: { referer: true },
                include: { rows: true },
                select: { requests: true },
                time,
            }),
        ).resolves.toMatchObject({
            rows: [{ dimensions: { referer: null }, metrics: { requests: null } }],
        })
    })
})

const august3 = () => new Date('2026-08-03T10:30:00Z')

const series = (execute: (query: NormalizedMetricQuery) => MetricAdapterOutput) =>
    createInsight({
        now: august3,
        providers: [
            defineProvider({
                adapters: {
                    usage: defineMetricAdapter({ execute, metrics: { requests: {} } }),
                },
                id: 'app',
            }),
        ],
    })

describe('relative time and filled series', () => {
    it('resolves time.last from the client clock, ending with the current bucket', async () => {
        const execute = vi.fn<(query: NormalizedMetricQuery) => MetricAdapterOutput>(() => ({
            aggregate: { requests: 1 },
            rows: [],
        }))
        const insight = series(execute)

        await insight.query({ select: { requests: true }, time: { last: '24h' } })
        await insight.query({ select: { requests: true }, time: { grain: 'hour', last: '3h' } })
        await insight.query({
            select: { requests: true },
            time: { grain: 'day', last: '7d' },
            timezone: 'Asia/Tokyo',
        })
        await insight.query({ select: { requests: true }, time: { grain: 'week', last: '2w' } })

        expect(execute.mock.calls.map(([query]) => query.time)).toEqual([
            { from: '2026-08-02T10:30:00.000Z', to: '2026-08-03T10:30:00.000Z' },
            { from: '2026-08-03T08:00:00.000Z', to: '2026-08-03T11:00:00.000Z' },
            { from: '2026-07-27T15:00:00.000Z', to: '2026-08-03T15:00:00.000Z' },
            { from: '2026-07-27T00:00:00.000Z', to: '2026-08-10T00:00:00.000Z' },
        ])
    })

    it('fills missing buckets before ordering and limiting rows', async () => {
        const execute = vi.fn<(query: NormalizedMetricQuery) => MetricAdapterOutput>(() => ({
            aggregate: { requests: 12 },
            rows: [
                { metrics: { requests: 7 }, time: '2026-08-03T00:00:00Z' },
                { metrics: { requests: 5 }, time: '2026-08-01T00:00:00Z' },
            ],
        }))
        const insight = series(execute)
        const days = {
            from: '2026-08-01T00:00:00Z',
            grain: 'day',
            to: '2026-08-04T00:00:00Z',
        } as const

        const top = await insight.query({
            fillMissing: 0,
            limit: 2,
            orderBy: { requests: 'asc' },
            select: { requests: true },
            time: days,
        })
        const gaps = await insight.query({
            fillMissing: null,
            select: { requests: true },
            time: days,
        })

        expect(execute.mock.calls[0]![0]).not.toHaveProperty('limit')
        expect(execute.mock.calls[0]![0]).not.toHaveProperty('orderBy')
        expect(top.rows).toEqual([
            { metrics: { requests: 0 }, time: '2026-08-02T00:00:00.000Z' },
            { metrics: { requests: 5 }, time: '2026-08-01T00:00:00.000Z' },
        ])
        expect(gaps.rows).toEqual([
            { metrics: { requests: 5 }, time: '2026-08-01T00:00:00.000Z' },
            { metrics: { requests: null }, time: '2026-08-02T00:00:00.000Z' },
            { metrics: { requests: 7 }, time: '2026-08-03T00:00:00.000Z' },
        ])
    })
})
