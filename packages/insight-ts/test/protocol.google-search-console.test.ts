import { describe, expect, it, vi } from 'vitest'

import { createInsight, ProviderError } from '../src/core/index.ts'
import type { NormalizedMetricQuery } from '../src/metrics/index.ts'
import { googleSearchConsole } from '../src/providers/google-search-console/index.ts'

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

const range = {
    from: '2026-08-01T07:00:00.000Z',
    to: '2026-08-02T07:00:00.000Z',
} as const
const time = { ...range, grain: 'day' } as const
const now = () => new Date('2026-08-03T00:00:00.000Z')
const context = {
    adapter: 'google-search-console.searchAnalytics',
    now,
    provider: 'google-search-console',
    scope: 'default',
}

const normalized = (query: Partial<NormalizedMetricQuery>): NormalizedMetricQuery => ({
    dimensions: [],
    include: { aggregate: true, rows: false },
    metrics: ['clicks'],
    time: range,
    timezone: 'UTC',
    ...query,
})

const row = (keys: readonly string[], clicks: number) => ({
    clicks,
    ctr: 0.5,
    impressions: clicks * 2,
    keys,
    position: 1,
})

describe('Google Search Console adapter', () => {
    it('requires a host-owned access-token callback before network I/O', async () => {
        const fetcher = vi.fn<Fetch>()
        expect(() =>
            googleSearchConsole({
                // @ts-expect-error JavaScript callers can omit the access-token callback
                auth: {},
                fetch: fetcher,
                property: 'sc-domain:example.com',
            }),
        ).toThrow(expect.objectContaining({ code: 'INSIGHT_C1001' }))
        const insight = createInsight({
            now,
            providers: [
                googleSearchConsole({
                    auth: { getAccessToken: () => '' },
                    fetch: fetcher,
                    property: 'sc-domain:example.com',
                }),
            ],
        })

        await expect(insight.query({ select: { clicks: true }, time })).rejects.toMatchObject({
            code: 'INSIGHT_C1001',
        })
        expect(fetcher).not.toHaveBeenCalled()
        expect(
            new ProviderError('google-search-console', 'Unavailable', { status: 503 }),
        ).toMatchObject({
            code: 'INSIGHT_P5002',
            provider: 'google-search-console',
            retryable: true,
            status: 503,
        })
    })

    it('translates typed filters and preserves Source-specific metadata', async () => {
        const getAccessToken = vi.fn<() => Promise<string>>(async () => 'access-token')
        const requests: { dimensions: unknown; rowLimit: unknown }[] = []
        const fetcher = vi.fn<Fetch>(async (input, init) => {
            const url = input instanceof Request ? input.url : input.toString()
            expect(url).toContain('/sites/sc-domain%3Aexample.com/searchAnalytics/query')
            expect(init?.headers).toMatchObject({ authorization: 'Bearer access-token' })
            const body = requestBody(init?.body)
            expect(body).toMatchObject({
                dataState: 'all',
                dimensionFilterGroups: [
                    {
                        filters: expect.arrayContaining([
                            { dimension: 'country', expression: 'jpn', operator: 'equals' },
                            { dimension: 'device', expression: 'MOBILE', operator: 'equals' },
                            { dimension: 'page', expression: '/docs', operator: 'contains' },
                            { dimension: 'page', expression: '/docs/start', operator: 'equals' },
                            { dimension: 'page', expression: '/private', operator: 'notEquals' },
                            {
                                dimension: 'searchAppearance',
                                expression: 'AMP_BLUE_LINK',
                                operator: 'equals',
                            },
                        ]),
                        groupType: 'and',
                    },
                ],
                endDate: '2026-08-01',
                startDate: '2026-08-01',
                startRow: 0,
            })
            requests.push({ dimensions: body.dimensions, rowLimit: body.rowLimit })
            if (Array.isArray(body.dimensions) && body.dimensions.length === 0) {
                return Response.json({
                    rows: [{ clicks: 40, ctr: 0.4, impressions: 100, position: 7 }],
                })
            }
            return Response.json({
                metadata: { first_incomplete_date: '2026-08-01' },
                rows: [
                    {
                        clicks: 4,
                        ctr: 0.5,
                        impressions: 8,
                        keys: ['2026-08-01', 'jpn', 'insight ts'],
                        position: 3,
                    },
                ],
            })
        })
        const insight = createInsight({
            now,
            providers: [
                googleSearchConsole({
                    auth: { getAccessToken },
                    dataState: 'all',
                    fetch: fetcher,
                    property: 'sc-domain:example.com',
                }),
            ],
        })

        const result = await insight.query({
            groupBy: { country: true, query: true },
            select: { averagePosition: true, clicks: true, ctr: true, impressions: true },
            time,
            where: {
                country: 'JP',
                device: 'MOBILE',
                page: { contains: '/docs', eq: '/docs/start', ne: '/private' },
                searchAppearance: 'AMP_BLUE_LINK',
            },
        })

        expect(getAccessToken).toHaveBeenCalledOnce()
        expect(requests).toEqual([
            { dimensions: [], rowLimit: 1 },
            { dimensions: ['date', 'country', 'query'], rowLimit: 25_000 },
        ])
        expect(result.aggregate).toEqual({
            averagePosition: 7,
            clicks: 40,
            ctr: 0.4,
            impressions: 100,
        })
        expect(result.rows).toEqual([
            {
                dimensions: { country: 'JP', query: 'insight ts' },
                metrics: { averagePosition: 3, clicks: 4, ctr: 0.5, impressions: 8 },
                time: '2026-08-01T07:00:00.000Z',
            },
        ])
        expect(result.meta).toMatchObject({
            freshness: { provisionalFrom: '2026-08-01T07:00:00.000Z' },
            quality: { partial: true },
            temporal: { grain: 'day', sourceTimezone: 'America/Los_Angeles' },
        })
    })

    it('uses alpha-2 countries and reports countries without one as null', async () => {
        const fetcher = vi.fn<Fetch>(async () => Response.json({ rows: [row(['zzz'], 1)] }))
        const getAccessToken = vi.fn<() => string>(() => 'token')
        const insight = createInsight({
            now,
            providers: [
                googleSearchConsole({
                    auth: { getAccessToken },
                    fetch: fetcher,
                    property: 'sc-domain:example.com',
                }),
            ],
        })

        await expect(
            insight.query({ select: { clicks: true }, time, where: { country: 'jpn' } }),
        ).rejects.toMatchObject({ code: 'INSIGHT_Q2001' })
        expect(getAccessToken).not.toHaveBeenCalled()
        expect(fetcher).not.toHaveBeenCalled()
        const result = await insight.query({
            groupBy: { country: true },
            include: { rows: true },
            select: { clicks: true },
            time: range,
        })
        expect(result.rows).toEqual([{ dimensions: { country: null }, metrics: { clicks: 1 } }])
    })

    it('maps time grains to Search Console date and hour rows', async () => {
        const fetcher = vi.fn<Fetch>(async () =>
            Response.json({ rows: [row(['2026-08-01T05:00:00-07:00'], 3)] }),
        )
        const provider = (dataState?: 'hourly_all') =>
            googleSearchConsole({
                auth: { getAccessToken: () => 'token' },
                ...(dataState ? { dataState } : {}),
                fetch: fetcher,
                property: 'sc-domain:example.com',
            })
        const daily = createInsight({ now, providers: [provider()] })
        const hourly = createInsight({ now, providers: [provider('hourly_all')] })

        const rows = { include: { rows: true }, select: { clicks: true } } as const

        await expect(
            hourly.query({ ...rows, time: { ...range, grain: 'hour' } }),
        ).resolves.toMatchObject({
            rows: [{ metrics: { clicks: 3 }, time: '2026-08-01T12:00:00.000Z' }],
        })
        expect(requestBody(fetcher.mock.calls[0]?.[1]?.body)).toMatchObject({
            dataState: 'hourly_all',
            dimensions: ['hour'],
        })
        await expect(
            daily.query({ ...rows, time: { ...range, grain: 'hour' } }),
        ).rejects.toMatchObject({ code: 'INSIGHT_Q2004' })
        await expect(
            daily.query({ ...rows, time: { ...range, grain: 'week' } }),
        ).rejects.toMatchObject({ code: 'INSIGHT_Q2004' })
        expect(fetcher).toHaveBeenCalledOnce()
    })

    it('orders rows natively by clicks and sorts other orders over every row', async () => {
        const fetcher = vi.fn<Fetch>(async () =>
            Response.json({
                rows: [row(['beta'], 9), row(['alpha'], 5), row(['gamma'], 1)],
            }),
        )
        const insight = createInsight({
            now,
            providers: [
                googleSearchConsole({
                    auth: { getAccessToken: () => 'token' },
                    fetch: fetcher,
                    property: 'sc-domain:example.com',
                }),
            ],
        })
        const grouped = {
            groupBy: { query: true },
            include: { rows: true },
            time: range,
        } as const

        const native = await insight.query({
            ...grouped,
            limit: 2,
            orderBy: { clicks: 'desc' },
            select: { clicks: true },
        })
        expect(requestBody(fetcher.mock.calls[0]?.[1]?.body)).toMatchObject({ rowLimit: 2 })
        expect(native.rows.map((item) => item.dimensions.query)).toEqual(['beta', 'alpha'])

        const sorted = await insight.query({
            ...grouped,
            orderBy: { query: 'asc' },
            select: { clicks: true },
        })
        expect(requestBody(fetcher.mock.calls[1]?.[1]?.body)).toMatchObject({ rowLimit: 25_000 })
        expect(sorted.rows.map((item) => item.dimensions.query)).toEqual(['alpha', 'beta', 'gamma'])

        await expect(
            insight.query({
                ...grouped,
                limit: 2,
                orderBy: { impressions: 'desc' },
                select: { clicks: true, impressions: true },
            }),
        ).rejects.toMatchObject({ code: 'INSIGHT_Q2004' })
        expect(fetcher).toHaveBeenCalledTimes(2)
    })

    it('forwards AbortSignal and restricts operators by field', async () => {
        const controller = new AbortController()
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            expect(init?.signal).toBe(controller.signal)
            expect(requestBody(init?.body)).toMatchObject({ dimensions: [], rowLimit: 1 })
            return Response.json({ rows: [{ clicks: 2, ctr: 0.5, impressions: 4, position: 3 }] })
        })
        const provider = googleSearchConsole({
            auth: { getAccessToken: async () => 'token' },
            fetch: fetcher,
            property: 'sc-domain:example.com',
        })
        const result = await provider.adapters.searchAnalytics.execute(normalized({}), {
            ...context,
            signal: controller.signal,
        })
        expect(result.data).toEqual({ aggregate: { clicks: 2 } })
        expect(result.quality?.partial).toBeUndefined()
        expect(result.quality?.warnings).not.toContainEqual(
            expect.objectContaining({ code: 'INSIGHT_W6004' }),
        )
        const client = createInsight({ now, providers: [provider] })
        await expect(
            client.query({
                select: { clicks: true },
                time,
                // @ts-expect-error country only exposes equality
                where: { country: { contains: 'jpn' } },
            }),
        ).rejects.toThrow('does not support operator "contains"')
        expect(fetcher).toHaveBeenCalledOnce()
    })

    it('keeps execution limits advanced and separate from query limits', async () => {
        for (const maxRows of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
            expect(() =>
                googleSearchConsole({
                    advanced: { maxRows },
                    auth: { getAccessToken: async () => 'token' },
                    property: 'sc-domain:example.com',
                }),
            ).toThrow('maxRows must be a positive safe integer')
        }

        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            const body = requestBody(init?.body)
            return Response.json({
                rows: [row(['first'], 1), row(['second'], 2)].slice(0, Number(body.rowLimit)),
            })
        })
        const source = googleSearchConsole({
            advanced: { maxRows: 2 },
            auth: { getAccessToken: async () => 'token' },
            fetch: fetcher,
            property: 'sc-domain:example.com',
        }).adapters.searchAnalytics
        const rows = { dimensions: ['query'], include: { aggregate: false, rows: true } }
        const result = await source.execute(normalized(rows), context)

        expect(fetcher).toHaveBeenCalledOnce()
        expect(result.data).not.toHaveProperty('aggregate')
        expect(result.data.rows).toHaveLength(2)
        expect(result.quality?.warnings).toContainEqual(
            expect.objectContaining({ code: 'INSIGHT_W6002' }),
        )

        fetcher.mockClear()
        const limited = await source.execute(normalized({ ...rows, limit: 1 }), context)
        expect(requestBody(fetcher.mock.calls[0]?.[1]?.body)).toMatchObject({ rowLimit: 1 })
        expect(limited.quality?.warnings).not.toContainEqual(
            expect.objectContaining({ code: 'INSIGHT_W6002' }),
        )
    })
})

const requestBody = (value: BodyInit | null | undefined): Record<string, unknown> => {
    if (typeof value !== 'string') throw new TypeError('Expected a JSON request body')
    const parsed: unknown = JSON.parse(value)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new TypeError('Expected a JSON request body')
    }
    return Object.fromEntries(Object.entries(parsed))
}
