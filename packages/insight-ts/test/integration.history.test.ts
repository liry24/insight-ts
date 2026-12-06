/* eslint-disable vitest/require-mock-type-parameters */

import { createStorage, prefixStorage } from 'unstorage'
import { describe, expect, it, vi } from 'vitest'

import { createInsight, defineProvider } from '../src/core/index.ts'
import { createHistory, type HistoryStorage } from '../src/history/index.ts'
import {
    defineMetricAdapter,
    type MetricAdapterOutput,
    type MetricHistoryOptions,
    type MetricPoint,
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
    const groups = new Map<
        string,
        { point: Omit<MetricPoint, 'values'>; records: SourceRecord[] }
    >()
    for (const record of records) {
        const time = query.grain === 'auto' ? undefined : bucket(record.time, query.grain)
        const dimensions = query.dimensions.includes('country')
            ? { country: record.country }
            : undefined
        const key = `${time ?? ''}\0${dimensions?.country ?? ''}`
        const group: { point: Omit<MetricPoint, 'values'>; records: SourceRecord[] } = groups.get(
            key,
        ) ?? {
            point: { ...(dimensions ? { dimensions } : {}), ...(time ? { time } : {}) },
            records: [],
        }
        group.records.push(record)
        groups.set(key, group)
    }
    return {
        meta: {
            temporal: {
                bucketTimezone: 'UTC',
                ...(query.grain === 'auto' ? {} : { grain: query.grain }),
            },
        },
        points: [...groups]
            .toSorted(([left], [right]) => left.localeCompare(right))
            .map(([, group]) => ({ ...group.point, values: values(group.records) })),
        values: values(records),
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

const setup = (options: { history?: MetricHistoryOptions; storage?: HistoryStorage } = {}) => {
    const execute = vi.fn(source)
    const kv = createKv()
    const adapter = metricAdapter(execute, options.history)
    const insight = createInsight({
        history: createHistory({ storage: options.storage ?? kv.storage }),
        now: () => now,
        providers: [defineProvider({ adapters: { traffic: adapter }, id: 'app' })],
    })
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
            metrics: ['errors', 'requests'],
            projection: 'rows',
            time: { from: '2026-08-01T00:00:00.000Z', to: '2026-08-10T00:00:00.000Z' },
        })
        execute.mockClear()
        kv.reset()

        for (const query of [
            { metrics: ['requests', 'errors', 'errorRate'] as const, time: august(2, 9) },
            {
                dimensions: ['country'] as const,
                metrics: ['requests', 'errorRate'] as const,
                time: { ...august(1, 10), grain: 'day' as const },
            },
            {
                limit: 3,
                metrics: ['requests'] as const,
                projection: 'rows' as const,
                time: { ...august(3, 10), grain: 'day' as const },
            },
            {
                metrics: ['requests'] as const,
                projection: 'rows' as const,
                time: { ...august(1, 8), grain: 'week' as const },
            },
        ]) {
            // Each shape is compared on its own so a failure names the query.
            // oxlint-disable-next-line no-await-in-loop
            const [restored, expected] = await Promise.all([
                insight.metrics(query),
                live.metrics(query),
            ])
            expect(restored.meta.quality).toEqual({ source: 'history' })
            expect({ ...restored, meta: undefined }).toEqual({ ...expected, meta: undefined })
        }
        expect(execute).not.toHaveBeenCalled()
        // One batched read per query, never a key listing.
        expect(kv.calls).toEqual({ getItems: 4 })
    })

    it('fills uncovered buckets live and marks the result as mixed', async () => {
        const { execute, insight, live } = setup()
        await insight.history.sync({ range: august(1, 10) })
        execute.mockClear()

        const query = {
            dimensions: ['country'] as const,
            metrics: ['requests', 'errors'] as const,
            time: { ...august(5, 12), grain: 'day' as const },
        }
        const result = await insight.metrics(query)

        expect(execute).toHaveBeenCalledOnce()
        expect(execute.mock.calls[0]![0].time).toEqual({
            from: '2026-08-10T00:00:00.000Z',
            to: '2026-08-12T00:00:00.000Z',
        })
        expect(result.meta.quality).toEqual({ source: 'mixed' })
        expect({ ...result, meta: undefined }).toEqual({
            ...(await live.metrics(query)),
            meta: undefined,
        })
    })

    it('runs queries History cannot answer exactly against the live Provider without storage I/O', async () => {
        const { execute, insight, kv } = setup()
        await insight.history.sync({ range: august(1, 10) })
        execute.mockClear()
        kv.reset()

        await insight.metrics({ metrics: ['p95'], time: august(1, 9) })
        await insight.metrics({
            metrics: ['requests'],
            time: august(1, 9),
            where: { country: 'JP' },
        })
        await insight.metrics({
            metrics: ['requests'],
            time: { from: '2026-08-01T06:00:00Z', to: '2026-08-09T00:00:00Z' },
        })
        await insight.metrics({ metrics: ['requests'], time: august(1, 9), timezone: 'Asia/Tokyo' })

        expect(execute).toHaveBeenCalledTimes(4)
        expect(kv.calls).toEqual({})
    })

    it('runs live and marks the source when History has nothing for the range', async () => {
        const { execute, insight } = setup()

        const result = await insight.metrics({ metrics: ['requests'], time: august(1, 3) })

        expect(execute).toHaveBeenCalledOnce()
        expect(result.meta.quality).toEqual({ source: 'live' })
        expect(result.aggregate.requests).toBe(9)
    })

    it('keeps null for buckets without values and returns zero for empty stored ranges', async () => {
        const { insight } = setup()
        await insight.history.sync({ range: august(1, 10) })

        const us = await insight.metrics({
            dimensions: ['country'],
            metrics: ['errors', 'errorRate'],
            projection: 'rows',
            time: { ...august(1, 2), grain: 'day' },
        })
        expect(us.rows).toEqual([
            {
                dimensions: { country: 'JP' },
                time: '2026-08-01T00:00:00.000Z',
                values: { errorRate: 1, errors: 1 },
            },
            {
                dimensions: { country: 'US' },
                time: '2026-08-01T00:00:00.000Z',
                values: { errorRate: null, errors: null },
            },
        ])

        const empty = createInsight({
            history: createHistory({ storage: createKv().storage }),
            now: () => now,
            providers: [
                defineProvider({
                    adapters: { traffic: metricAdapter(() => ({ points: [] })) },
                    id: 'app',
                }),
            ],
        })
        await empty.history.sync({ range: august(1, 10) })
        const result = await empty.metrics({
            metrics: ['requests', 'errorRate'],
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
        const insight = createInsight({
            history: createHistory({ storage: kv.storage }),
            now: () => clock,
            providers: [
                defineProvider({ adapters: { traffic: metricAdapter(execute) }, id: 'app' }),
            ],
        })

        await insight.history.sync({ range: august(1, 10) })
        execute.mockClear()
        const partial = await insight.metrics({ metrics: ['requests'], time: august(1, 10) })
        expect(execute).toHaveBeenCalledOnce()
        expect(execute.mock.calls[0]![0].time.from).toBe('2026-08-08T00:00:00.000Z')
        expect(partial.meta.quality).toEqual({ source: 'mixed' })
        expect(partial.meta.freshness).toEqual({ provisionalFrom: '2026-08-08T00:00:00Z' })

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
        const complete = await insight.metrics({ metrics: ['requests'], time: august(1, 12) })
        expect(execute).not.toHaveBeenCalled()
        expect(complete.meta.quality).toEqual({ source: 'history' })
    })

    it('partitions hourly History by local day in its time zone', async () => {
        const execute = vi.fn((_query: NormalizedMetricQuery) => ({ points: [] }))
        const kv = createKv()
        const insight = createInsight({
            history: createHistory({ storage: kv.storage }),
            now: () => now,
            providers: [
                defineProvider({
                    adapters: {
                        traffic: metricAdapter(execute, { grain: 'hour', timezone: 'Asia/Tokyo' }),
                    },
                    id: 'app',
                }),
            ],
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
            createInsight({
                history: createHistory({ storage: kv.storage }),
                now: () => now,
                providers: [
                    defineProvider({
                        adapters: { traffic: metricAdapter(source, history) },
                        id: 'app',
                    }),
                ],
            })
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
            insight.metrics({ metrics: ['requests'], time: august(1, 9) }),
        ).rejects.toMatchObject({ code: 'HISTORY_CORRUPT' })
        await expect(
            insight.history.sync({ range: august(1, 10), scopes: ['missing'] }),
        ).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' })
        await expect(
            insight.history.sync({ capabilities: ['logs'], range: august(1, 10) }),
        ).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' })
        await expect(
            insight.history.sync({ range: { from: '2026-08-01', to: '2026-08-02' } }),
        ).rejects.toMatchObject({ code: 'INVALID_QUERY' })
        // @ts-expect-error storage must provide getItem, setItem, and removeItem
        expect(() => createHistory({ storage: {} })).toThrow(
            expect.objectContaining({ code: 'CONFIGURATION_INVALID' }),
        )
    })

    it('rejects Metric History options that cannot be restored exactly', () => {
        expect(() => metricAdapter(source, { metrics: ['p95'] })).toThrow(
            expect.objectContaining({ code: 'CONFIGURATION_INVALID' }),
        )
        expect(() => metricAdapter(source, { dimensions: ['city'] })).toThrow(
            expect.objectContaining({ code: 'CONFIGURATION_INVALID' }),
        )
        expect(() => metricAdapter(source, { timezone: 'Mars/Olympus' })).toThrow(
            expect.objectContaining({ code: 'CONFIGURATION_INVALID' }),
        )
    })
})
