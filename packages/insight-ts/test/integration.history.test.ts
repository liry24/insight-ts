/* eslint-disable vitest/require-mock-type-parameters */

import { createStorage, prefixStorage } from 'unstorage'
import { describe, expect, it, vi } from 'vitest'

import { createInsight, defineProvider } from '../src/core/index.ts'
import {
    historyPlugin,
    type HistoryPluginOptions,
    type HistoryStorage,
} from '../src/history/index.ts'
import {
    defineMetricAdapter,
    type MetricAdapterOutput,
    type MetricHistoryOptions,
    type MetricRow,
    type NormalizedMetricQuery,
} from '../src/metrics/index.ts'

const now = new Date('2026-08-10T12:00:00Z')
const day = 86_400_000
const countries = ['JP', 'US'] as const

/**
 * A deterministic daily source: on day N of August, JP serves N requests with 1 error and US
 * serves 2N requests with no error data.
 */
interface SourceRecord {
    country: (typeof countries)[number]
    errors: number | null
    requests: number
    time: string
}

const source = (query: NormalizedMetricQuery): MetricAdapterOutput => {
    const records: SourceRecord[] = []
    for (let time = Date.parse(query.time.from); time < Date.parse(query.time.to); time += day) {
        const date = new Date(time).getUTCDate()
        for (const country of countries) {
            records.push({
                country,
                errors: country === 'JP' ? 1 : null,
                requests: country === 'JP' ? date : 2 * date,
                time: new Date(time).toISOString(),
            })
        }
    }
    const values = (group: readonly SourceRecord[]) => {
        const requests = group.reduce((total, record) => total + record.requests, 0)
        const errors = group.some((record) => record.errors !== null)
            ? group.reduce((total, record) => total + (record.errors ?? 0), 0)
            : group.length === 0
              ? 0
              : null
        return Object.fromEntries(
            query.metrics.map((metric) => [
                metric,
                metric === 'requests'
                    ? requests
                    : metric === 'errors'
                      ? errors
                      : metric === 'errorRate'
                        ? errors === null || requests === 0
                            ? null
                            : errors / requests
                        : 99,
            ]),
        )
    }
    const groups = new Map<string, { records: SourceRecord[]; row: Omit<MetricRow, 'metrics'> }>()
    for (const record of records) {
        const time = query.grain === undefined ? undefined : bucket(record.time, query.grain)
        const dimensions = query.dimensions.includes('country')
            ? { country: record.country }
            : undefined
        const key = `${time ?? ''}\0${dimensions?.country ?? ''}`
        const group: { records: SourceRecord[]; row: Omit<MetricRow, 'metrics'> } = groups.get(
            key,
        ) ?? {
            records: [],
            row: { ...(dimensions ? { dimensions } : {}), ...(time ? { time } : {}) },
        }
        group.records.push(record)
        groups.set(key, group)
    }
    return {
        aggregate: values(records),
        meta: {
            temporal: {
                bucketTimezone: 'UTC',
                ...(query.grain === undefined ? {} : { grain: query.grain }),
            },
        },
        rows: [...groups]
            .toSorted(([left], [right]) => left.localeCompare(right))
            .map(([, group]) => ({ ...group.row, metrics: values(group.records) })),
    }
}

/** UTC day or Monday-week buckets. */
const bucket = (time: string, grain: string): string => {
    const date = new Date(time)
    if (grain === 'week') date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7))
    return date.toISOString()
}

const metricAdapter = (
    execute: (query: NormalizedMetricQuery) => MetricAdapterOutput,
    history: false | MetricHistoryOptions = { dimensions: ['country'] },
) =>
    defineMetricAdapter({
        dimensions: { country: { operators: ['eq'], type: 'string' } },
        execute,
        history,
        metrics: {
            errorRate: {
                aggregation: { denominator: 'requests', kind: 'ratio', numerator: 'errors' },
            },
            errors: { aggregation: 'sum' },
            p95: { aggregation: { kind: 'percentile', quantile: 0.95 } },
            requests: { aggregation: 'sum' },
        },
    })

/** Real unstorage under the `insight` prefix, as Nitro's `useStorage('insight')` returns it. */
const createKv = () => {
    const raw = createStorage()
    const insight = prefixStorage(raw, 'insight')
    const calls: Record<string, number> = {}
    const storage = new Proxy(insight, {
        get(target, property) {
            const value: unknown = Reflect.get(target, property)
            if (typeof value !== 'function') return value
            return (...arguments_: unknown[]) => {
                calls[String(property)] = (calls[String(property)] ?? 0) + 1
                return Reflect.apply(value, target, arguments_)
            }
        },
    }) satisfies HistoryStorage
    const reset = () => {
        for (const key of Object.keys(calls)) delete calls[key]
    }
    return { calls, raw, reset, storage }
}

/** A client with History over one `app.traffic` adapter. */
const historyClient = (
    execute: (query: NormalizedMetricQuery) => MetricAdapterOutput,
    storage: HistoryStorage,
    options: {
        clock?: () => Date
        history?: MetricHistoryOptions
        plugin?: Omit<HistoryPluginOptions, 'storage'>
    } = {},
) =>
    createInsight({
        now: options.clock ?? (() => now),
        plugins: [historyPlugin({ storage, ...options.plugin })],
        providers: [
            defineProvider({
                adapters: { traffic: metricAdapter(execute, options.history) },
                id: 'app',
            }),
        ],
    })

const setup = (options: { history?: MetricHistoryOptions; storage?: HistoryStorage } = {}) => {
    const execute = vi.fn(source)
    const kv = createKv()
    const insight = historyClient(
        execute,
        options.storage ?? kv.storage,
        options.history ? { history: options.history } : {},
    )
    const live = createInsight({
        now: () => now,
        providers: [
            defineProvider({ adapters: { traffic: metricAdapter(source, false) }, id: 'app' }),
        ],
    })
    return { execute, insight, kv, live }
}

const august = (from: number, to: number) => ({
    from: `2026-08-${String(from).padStart(2, '0')}T00:00:00Z`,
    to: `2026-08-${String(to).padStart(2, '0')}T00:00:00Z`,
})

/** Expect a History-served result to equal the live Provider's, apart from its metadata. */
const same = async (
    restoring: Promise<{ meta: { quality?: object } }>,
    expecting: Promise<object>,
) => {
    const [restored, expected] = await Promise.all([restoring, expecting])
    expect(restored.meta.quality).toEqual({ source: 'history' })
    expect({ ...restored, meta: undefined }).toEqual({ ...expected, meta: undefined })
}

describe('History', () => {
    it('restores synced partitions with the same data as the live Provider and no Provider I/O', async () => {
        const { execute, insight, kv, live } = setup()

        await expect(insight.history.sync({ range: august(1, 10) })).resolves.toEqual({
            fetched: 1,
            skipped: 0,
        })
        expect(execute).toHaveBeenCalledOnce()
        expect(execute.mock.calls[0]![0]).toMatchObject({
            dimensions: ['country'],
            grain: 'day',
            include: { aggregate: false, rows: true },
            metrics: ['errors', 'requests'],
            time: { from: '2026-08-01T00:00:00.000Z', to: '2026-08-10T00:00:00.000Z' },
        })
        execute.mockClear()
        kv.reset()

        const total = {
            select: { errorRate: true, errors: true, requests: true },
            time: august(2, 9),
        } as const
        const byCountry = {
            groupBy: { country: true },
            select: { errorRate: true, requests: true },
            time: { ...august(1, 10), grain: 'day' },
        } as const
        const limited = {
            include: { rows: true },
            limit: 3,
            select: { requests: true },
            time: { ...august(3, 10), grain: 'day' },
        } as const
        const weekly = {
            include: { rows: true },
            select: { requests: true },
            time: { ...august(1, 8), grain: 'week' },
        } as const

        await same(insight.query(total), live.query(total))
        await same(insight.query(byCountry), live.query(byCountry))
        await same(insight.query(limited), live.query(limited))
        await same(insight.query(weekly), live.query(weekly))
        expect(execute).not.toHaveBeenCalled()
        // One batched read per query, never a key listing.
        expect(kv.calls).toEqual({ getItems: 4 })
    })

    it('fills uncovered buckets live and marks the result as mixed', async () => {
        const { execute, insight, live } = setup()
        await insight.history.sync({ range: august(1, 10) })
        execute.mockClear()

        const query = {
            groupBy: { country: true },
            select: { errors: true, requests: true },
            time: { ...august(5, 12), grain: 'day' },
        } as const
        const result = await insight.query(query)

        expect(execute).toHaveBeenCalledOnce()
        expect(execute.mock.calls[0]![0].time).toEqual({
            from: '2026-08-10T00:00:00.000Z',
            to: '2026-08-12T00:00:00.000Z',
        })
        expect(result.meta.quality).toEqual({ source: 'mixed' })
        expect({ ...result, meta: undefined }).toEqual({
            ...(await live.query(query)),
            meta: undefined,
        })
    })

    it('runs queries History cannot answer exactly against the live Provider without storage I/O', async () => {
        const { execute, insight, kv } = setup()
        await insight.history.sync({ range: august(1, 10) })
        execute.mockClear()
        kv.reset()

        await insight.query({ select: { p95: true }, time: august(1, 9) })
        await insight.query({
            select: { requests: true },
            time: august(1, 9),
            where: { country: 'JP' },
        })
        await insight.query({
            select: { requests: true },
            time: { from: '2026-08-01T06:00:00Z', to: '2026-08-09T00:00:00Z' },
        })
        await insight.query({
            select: { requests: true },
            time: august(1, 9),
            timezone: 'Asia/Tokyo',
        })
        await insight.query({ select: { requests: true }, source: 'live', time: august(1, 9) })

        expect(execute).toHaveBeenCalledTimes(5)
        expect(kv.calls).toEqual({})
    })

    it('runs live and marks the source when History has nothing for the range', async () => {
        const { execute, insight } = setup()

        const result = await insight.query({ select: { requests: true }, time: august(1, 3) })

        expect(execute).toHaveBeenCalledOnce()
        expect(result.meta.quality).toEqual({ source: 'live' })
        expect(result.aggregate.requests).toBe(9)
    })

    it('keeps null for buckets without values and returns zero for empty stored ranges', async () => {
        const { insight } = setup()
        await insight.history.sync({ range: august(1, 10) })

        const us = await insight.query({
            groupBy: { country: true },
            include: { rows: true },
            select: { errorRate: true, errors: true },
            time: { ...august(1, 2), grain: 'day' },
        })
        expect(us.rows).toEqual([
            {
                dimensions: { country: 'JP' },
                metrics: { errorRate: 1, errors: 1 },
                time: '2026-08-01T00:00:00.000Z',
            },
            {
                dimensions: { country: 'US' },
                metrics: { errorRate: null, errors: null },
                time: '2026-08-01T00:00:00.000Z',
            },
        ])

        const empty = historyClient(() => ({ rows: [] }), createKv().storage)
        await empty.history.sync({ range: august(1, 10) })
        const result = await empty.query({
            select: { errorRate: true, requests: true },
            time: august(1, 9),
        })
        expect(result.aggregate).toEqual({ errorRate: null, requests: 0 })
        expect(result.meta.quality).toEqual({ source: 'history' })
    })

    it('stores only the stable range a Provider reports and completes it on a later sync', async () => {
        let provisional = '2026-08-08T00:00:00Z'
        const execute = vi.fn((query: NormalizedMetricQuery) => ({
            ...source(query),
            meta: { freshness: { provisionalFrom: provisional } },
        }))
        const kv = createKv()
        let clock = now
        const insight = historyClient(execute, kv.storage, { clock: () => clock })

        await insight.history.sync({ range: august(1, 10) })
        execute.mockClear()
        const partial = await insight.query({ select: { requests: true }, time: august(1, 10) })
        expect(execute).toHaveBeenCalledOnce()
        expect(execute.mock.calls[0]![0].time.from).toBe('2026-08-08T00:00:00.000Z')
        expect(partial.meta.quality).toEqual({ source: 'mixed' })
        expect(partial.meta.freshness).toEqual({ provisionalFrom: '2026-08-08T00:00:00.000Z' })

        provisional = '2026-08-12T00:00:00Z'
        clock = new Date('2026-08-12T01:00:00Z')
        execute.mockClear()
        await expect(insight.history.sync({ range: august(1, 10) })).resolves.toEqual({
            fetched: 1,
            skipped: 0,
        })
        await expect(insight.history.sync({ range: august(1, 10) })).resolves.toEqual({
            fetched: 0,
            skipped: 1,
        })
        execute.mockClear()
        const complete = await insight.query({ select: { requests: true }, time: august(1, 12) })
        expect(execute).not.toHaveBeenCalled()
        expect(complete.meta.quality).toEqual({ source: 'history' })
    })

    it('partitions hourly History by local day in its time zone', async () => {
        const execute = vi.fn((_query: NormalizedMetricQuery) => ({ rows: [] }))
        const kv = createKv()
        const insight = historyClient(execute, kv.storage, {
            history: { grains: ['hour'], timezone: 'Asia/Tokyo' },
            plugin: { grains: ['hour'] },
        })

        await insight.history.sync({
            range: { from: '2026-08-01T00:00:00Z', to: '2026-08-02T00:00:00Z' },
        })

        expect(execute.mock.calls.map(([query]) => query.time)).toEqual([
            { from: '2026-07-31T15:00:00.000Z', to: '2026-08-01T15:00:00.000Z' },
            { from: '2026-08-01T15:00:00.000Z', to: '2026-08-02T15:00:00.000Z' },
        ])
        expect(execute.mock.calls[0]![0]).toMatchObject({ grain: 'hour', timezone: 'Asia/Tokyo' })
    })

    it('writes keys every unstorage driver accepts and expires through manifests', async () => {
        const { insight, kv } = setup()
        await insight.history.sync({
            range: { from: '2026-06-01T00:00:00Z', to: '2026-08-10T00:00:00Z' },
        })

        const keys = await kv.raw.getKeys()
        expect(keys).toHaveLength(5)
        for (const key of keys) {
            expect(key).toMatch(
                /^insight:history:v5:(?:targets|[\da-f]{32}:(?:\d{8}T\d{6}Z|partitions))$/,
            )
        }
        kv.reset()

        await expect(insight.history.expire({ before: '2026-08-01T00:00:00Z' })).resolves.toEqual({
            deleted: 2,
        })
        expect(kv.calls.getKeys).toBeUndefined()
        expect(await kv.raw.getKeys()).toHaveLength(3)

        await expect(insight.history.expire({ before: '2026-09-01T00:00:00Z' })).resolves.toEqual({
            deleted: 1,
        })
        expect(await kv.raw.getKeys()).toEqual([])
    })

    it('expires History left by an earlier adapter configuration', async () => {
        const kv = createKv()
        const client = (history: MetricHistoryOptions) =>
            historyClient(source, kv.storage, { history })
        await client({}).history.sync({ range: august(1, 10) })
        const current = client({ dimensions: ['country'] })
        await current.history.sync({ range: august(1, 10) })
        expect(await kv.raw.getKeys()).toHaveLength(5)

        await expect(current.history.expire({ before: '2026-09-01T00:00:00Z' })).resolves.toEqual({
            deleted: 2,
        })
        expect(await kv.raw.getKeys()).toEqual([])
    })

    it('rejects corrupt documents and invalid selections', async () => {
        const { insight, kv } = setup()
        await insight.history.sync({ range: august(1, 10) })
        const document = (await kv.raw.getKeys()).find((key) => /\d{8}T\d{6}Z$/.test(key))
        await kv.raw.setItem(document!, { v: 5, from: 'yesterday' })

        await expect(
            insight.query({ select: { requests: true }, time: august(1, 9) }),
        ).rejects.toMatchObject({ code: 'INSIGHT_H4001' })
        await expect(
            insight.history.sync({ range: august(1, 10), scopes: ['missing'] }),
        ).rejects.toMatchObject({ code: 'INSIGHT_C1003' })
        await expect(
            insight.history.sync({ adapters: ['app.missing'], range: august(1, 10) }),
        ).rejects.toMatchObject({ code: 'INSIGHT_Q2001' })
        await expect(
            insight.history.sync({ range: { from: '2026-08-01', to: '2026-08-02' } }),
        ).rejects.toMatchObject({ code: 'INSIGHT_Q2001' })
    })

    it.each([
        ['unparseable JSON', () => '{"v":5,"from":'],
        [
            'a malformed quality',
            (document: Record<string, unknown>) => ({ ...document, quality: { source: 'bogus' } }),
        ],
        [
            'a non-numeric Metric value',
            (document: Record<string, unknown>) => ({
                ...document,
                payload: Array.isArray(document.payload)
                    ? document.payload.map((row: unknown) =>
                          Array.isArray(row) ? [...row.slice(0, -1), 'NaN'] : row,
                      )
                    : document.payload,
            }),
        ],
    ])('fails a query over a partition with %s', async (_name, corrupt) => {
        const { execute, insight, kv } = setup()
        await insight.history.sync({ range: august(1, 10) })
        const key = (await kv.raw.getKeys()).find((stored) => /\d{8}T\d{6}Z$/.test(stored))!
        const document: unknown = await kv.raw.getItem(key)
        if (typeof document !== 'object' || document === null) throw new TypeError('No document')
        await kv.raw.setItem(key, corrupt({ ...document }))
        execute.mockClear()

        await expect(
            insight.query({ select: { requests: true }, source: 'history', time: august(1, 9) }),
        ).rejects.toMatchObject({ code: 'INSIGHT_H4001' })
        expect(execute).not.toHaveBeenCalled()
    })

    it('leaves consistent manifests when sync and expire run concurrently', async () => {
        const { execute, insight, kv, live } = setup()

        await Promise.all([
            insight.history.sync({ range: august(1, 10) }),
            insight.history.sync({ range: august(1, 10) }),
            insight.history.expire({ before: '2026-08-05T00:00:00Z' }),
        ])
        await insight.history.sync({ range: august(1, 10) })
        execute.mockClear()

        const total = { select: { requests: true }, time: august(1, 10) } as const
        await same(insight.query(total), live.query(total))
        expect(execute).not.toHaveBeenCalled()

        // Every stored document is reachable from a manifest, so expiry removes them all.
        await Promise.all([
            insight.history.expire({ before: '2026-09-01T00:00:00Z' }),
            insight.history.expire({ before: '2026-09-01T00:00:00Z' }),
        ])
        expect(await kv.raw.getKeys()).toEqual([])
    })

    it('rejects History configuration the adapters cannot store exactly', () => {
        const storage = createKv().storage
        const invalid: { history?: MetricHistoryOptions; plugin?: object; storage?: unknown }[] = [
            { storage: {} },
            { plugin: { grains: ['hour'] } },
            { plugin: { grains: [] } },
            { plugin: { adapters: ['app.missing'] } },
            { plugin: { scopes: ['missing'] } },
        ]
        for (const options of invalid) {
            expect(() =>
                historyClient(
                    source,
                    // The storage and plugin options are invalid for JavaScript callers.
                    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
                    (options.storage ?? storage) as HistoryStorage,
                    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
                    { plugin: options.plugin as never },
                ),
            ).toThrow(
                expect.objectContaining({ code: expect.stringMatching(/^INSIGHT_C100[23]$/) }),
            )
        }
        expect(() => metricAdapter(source, { metrics: ['p95'] })).toThrow(
            expect.objectContaining({ code: 'INSIGHT_C1002' }),
        )
        expect(() => metricAdapter(source, { dimensions: ['city'] })).toThrow(
            expect.objectContaining({ code: 'INSIGHT_C1002' }),
        )
        expect(() => metricAdapter(source, { timezone: 'Mars/Olympus' })).toThrow(
            expect.objectContaining({ code: 'INSIGHT_C1002' }),
        )
    })
})

describe('History answers', () => {
    it('runs the whole range live when stored data has a gap in the middle', async () => {
        const { execute, insight } = setup()
        await insight.history.sync({
            range: { from: '2026-06-01T00:00:00Z', to: '2026-06-30T00:00:00Z' },
        })
        await insight.history.sync({ range: august(1, 10) })
        execute.mockClear()

        const result = await insight.query({
            select: { requests: true },
            time: { from: '2026-06-01T00:00:00Z', to: '2026-08-05T00:00:00Z' },
        })

        expect(execute).toHaveBeenCalledOnce()
        expect(execute.mock.calls[0]![0].time).toEqual({
            from: '2026-06-01T00:00:00.000Z',
            to: '2026-08-05T00:00:00.000Z',
        })
        expect(result.meta.quality).toEqual({ source: 'live' })
    })

    it('answers source: history only from stored data and never queries the Provider', async () => {
        const { execute, insight } = setup()
        await insight.history.sync({ range: august(1, 10) })
        execute.mockClear()

        const stored = await insight.query({
            select: { requests: true },
            source: 'history',
            time: august(1, 10),
        })
        await expect(
            insight.query({ select: { requests: true }, source: 'history', time: august(5, 12) }),
        ).rejects.toMatchObject({ code: 'INSIGHT_H4002' })
        await expect(
            insight.query({
                select: { requests: true },
                source: 'history',
                time: august(1, 10),
                where: { country: 'JP' },
            }),
        ).rejects.toMatchObject({ code: 'INSIGHT_H4002' })
        await expect(
            insight.query({
                select: { requests: true },
                source: 'history',
                time: { from: '2026-07-01T00:00:00Z', to: '2026-07-02T00:00:00Z' },
            }),
        ).rejects.toMatchObject({ code: 'INSIGHT_H4002' })

        expect(stored.meta.quality).toEqual({ source: 'history' })
        expect(stored.aggregate.requests).toBe(135)
        expect(execute).not.toHaveBeenCalled()
    })

    it('stores several grains and answers each query from the coarsest that fits', async () => {
        const execute = vi.fn(source)
        const kv = createKv()
        const insight = historyClient(execute, kv.storage, {
            history: { dimensions: ['country'], grains: ['day', 'hour'] },
            plugin: { grains: ['hour', 'day'] },
        })

        await expect(insight.history.sync({ range: august(1, 3) })).resolves.toEqual({
            fetched: 3,
            skipped: 0,
        })
        expect(
            execute.mock.calls
                .map(([query]) => query.grain ?? '')
                .toSorted((left, right) => left.localeCompare(right)),
        ).toEqual(['day', 'hour', 'hour'])
        execute.mockClear()

        const daily = await insight.query({
            select: { requests: true },
            time: { ...august(1, 3), grain: 'day' },
        })
        const hourly = await insight.query({
            select: { requests: true },
            time: { from: '2026-08-01T06:00:00Z', grain: 'hour', to: '2026-08-01T08:00:00Z' },
        })

        expect(daily.meta.quality).toEqual({ source: 'history' })
        expect(hourly.meta.quality).toEqual({ source: 'history' })
        expect(execute).not.toHaveBeenCalled()
        expect(insight.describe().plugins).toEqual({
            history: { adapters: ['app.traffic'], grains: ['day', 'hour'] },
        })
    })

    it('limits History to the selected adapters', async () => {
        const stored = vi.fn(source)
        const direct = vi.fn(source)
        const insight = createInsight({
            now: () => now,
            plugins: [historyPlugin({ adapters: ['app.stored'], storage: createKv().storage })],
            providers: [
                defineProvider({
                    adapters: {
                        direct: defineMetricAdapter({
                            execute: direct,
                            metrics: { visits: { aggregation: 'sum' } },
                        }),
                        stored: metricAdapter(stored),
                    },
                    id: 'app',
                }),
            ],
        })

        await insight.history.sync({ range: august(1, 10) })
        const visits = await insight.query({ select: { visits: true }, time: august(1, 9) })

        expect(stored).toHaveBeenCalledOnce()
        expect(direct).toHaveBeenCalledOnce()
        expect(visits.meta).not.toHaveProperty('quality')
        await expect(
            insight.query({ select: { visits: true }, source: 'history', time: august(1, 9) }),
        ).rejects.toMatchObject({ code: 'INSIGHT_H4002' })
    })
})
