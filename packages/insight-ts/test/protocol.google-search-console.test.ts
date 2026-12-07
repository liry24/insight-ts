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
        let received: AbortSignal | null | undefined
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            received = init?.signal
            expect(received?.aborted).toBe(false)
            expect(requestBody(init?.body)).toMatchObject({ dimensions: [], rowLimit: 1 })
            return Response.json({ rows: [{ clicks: 2, ctr: 0.5, impressions: 4, position: 3 }] })
        })
        const provider = googleSearchConsole({
            auth: { getAccessToken: async () => 'token' },
            dataState: 'all',
            fetch: fetcher,
            property: 'sc-domain:example.com',
        })
        const result = await provider.adapters.searchAnalytics.execute(normalized({}), {
            ...context,
            signal: controller.signal,
        })
        controller.abort()
        expect(received?.aborted).toBe(true)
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

    it('asks for a fresh token once after a 401 and rejects unsafe tokens', async () => {
        const tokens = ['expired', 'fresh', 'still-expired']
        const getAccessToken = vi.fn<() => Promise<string>>(async () => tokens.shift() ?? 'none')
        const authorizations: unknown[] = []
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            const headers = new Headers(init?.headers)
            authorizations.push(headers.get('authorization'))
            return headers.get('authorization') === 'Bearer fresh'
                ? Response.json({ rows: [{ clicks: 1, ctr: 1, impressions: 1, position: 1 }] })
                : Response.json(
                      { error: { code: 401, message: 'Invalid Credentials' } },
                      { status: 401 },
                  )
        })
        const source = googleSearchConsole({
            auth: { getAccessToken },
            dataState: 'all',
            fetch: fetcher,
            property: 'sc-domain:example.com',
        }).adapters.searchAnalytics

        const result = await source.execute(normalized({}), context)
        expect(result.data).toEqual({ aggregate: { clicks: 1 } })
        expect(authorizations).toEqual(['Bearer expired', 'Bearer fresh'])

        tokens.push('still-expired')
        await expect(source.execute(normalized({}), context)).rejects.toMatchObject({
            code: 'INSIGHT_P5001',
            status: 401,
        })
        expect(getAccessToken).toHaveBeenCalledTimes(4)

        fetcher.mockClear()
        const unsafe = googleSearchConsole({
            auth: { getAccessToken: () => 'secret\r\nx-injected: 1' },
            fetch: fetcher,
            property: 'sc-domain:example.com',
        }).adapters.searchAnalytics
        const error: unknown = await unsafe
            .execute(normalized({}), context)
            .catch((caught: unknown) => caught)
        expect(error).toMatchObject({ code: 'INSIGHT_C1002' })
        expect(String(error)).not.toContain('secret')
        expect(fetcher).not.toHaveBeenCalled()
    })

    it('warns that final data lags and drops metadata past the range', async () => {
        const fetcher = vi.fn<Fetch>(async () =>
            Response.json({
                metadata: { first_incomplete_date: '2026-08-02' },
                rows: [{ clicks: 2, ctr: 0.5, impressions: 4, position: 3 }],
            }),
        )
        const source = (dataState?: 'all') =>
            googleSearchConsole({
                auth: { getAccessToken: () => 'token' },
                ...(dataState ? { dataState } : {}),
                fetch: fetcher,
                property: 'sc-domain:example.com',
            }).adapters.searchAnalytics

        // The range ends before the first incomplete day, so it is complete.
        const all = await source('all').execute(normalized({}), context)
        expect(all.meta?.freshness).toBeUndefined()
        expect(all.quality?.partial).toBeUndefined()

        // Final data for the last three days is not published yet.
        const final = await source().execute(normalized({}), context)
        expect(final.meta?.freshness).toEqual({ provisionalFrom: '2026-07-30T07:00:00.000Z' })
        expect(final.quality).toMatchObject({
            partial: true,
            warnings: expect.arrayContaining([expect.objectContaining({ code: 'INSIGHT_W6003' })]),
        })
        const settled = await source().execute(normalized({}), {
            ...context,
            now: () => new Date('2026-08-10T00:00:00.000Z'),
        })
        expect(settled.quality?.partial).toBeUndefined()
    })

    it('keeps widened days, filters countries without one, and nulls rates without impressions', async () => {
        const bodies: Record<string, unknown>[] = []
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            const body = requestBody(init?.body)
            bodies.push(body)
            return Response.json({
                rows:
                    Array.isArray(body.dimensions) && body.dimensions.length > 0
                        ? [{ clicks: 0, ctr: 0, impressions: 0, keys: ['2026-08-01'], position: 0 }]
                        : [{ clicks: 3, ctr: 0.5, impressions: 6, position: 2 }],
            })
        })
        const insight = createInsight({
            now,
            providers: [
                googleSearchConsole({
                    auth: { getAccessToken: () => 'token' },
                    dataState: 'all',
                    fetch: fetcher,
                    property: 'sc-domain:example.com',
                }),
            ],
        })

        // The range starts mid-day, so the first Pacific day is widened rather than dropped.
        const daily = await insight.query({
            include: { rows: true },
            select: { averagePosition: true, ctr: true },
            time: { from: '2026-08-01T12:00:00.000Z', grain: 'day', to: range.to },
            where: { country: { isNull: true } },
        })
        expect(daily.rows).toEqual([
            {
                metrics: { averagePosition: null, ctr: null },
                time: '2026-08-01T07:00:00.000Z',
            },
        ])
        expect(daily.meta.quality?.warnings).toContainEqual(
            expect.objectContaining({ code: 'INSIGHT_W6006' }),
        )
        expect(bodies[0]?.dimensionFilterGroups).toEqual([
            {
                filters: [{ dimension: 'country', expression: 'zzz', operator: 'equals' }],
                groupType: 'and',
            },
        ])

        // Without dimensions or a grain, one request answers the aggregate and the row.
        bodies.length = 0
        const total = await insight.query({
            include: { aggregate: true, rows: true },
            select: { clicks: true },
            time: range,
            where: { country: { isNotNull: true } },
        })
        expect(total.aggregate).toEqual({ clicks: 3 })
        expect(total.rows).toEqual([{ metrics: { clicks: 3 } }])
        expect(bodies).toEqual([
            expect.objectContaining({
                dimensionFilterGroups: [
                    {
                        filters: [
                            { dimension: 'country', expression: 'zzz', operator: 'notEquals' },
                        ],
                        groupType: 'and',
                    },
                ],
                rowLimit: 1,
            }),
        ])
    })

    it('reads further pages two at a time and cancels the ones past a short page', async () => {
        let cancelled: AbortSignal | null | undefined
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            const { rowLimit, startRow } = requestBody(init?.body)
            if (startRow === 0) {
                return Response.json({
                    rows: Array.from({ length: Number(rowLimit) }, (_, index) =>
                        row([`q${index}`], 1),
                    ),
                })
            }
            if (startRow === 25_000) return Response.json({ rows: [row(['last'], 1)] })
            cancelled = init?.signal
            return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
            })
        })
        const source = googleSearchConsole({
            advanced: { maxRows: 100_000 },
            auth: { getAccessToken: () => 'token' },
            dataState: 'all',
            fetch: fetcher,
            property: 'sc-domain:example.com',
        }).adapters.searchAnalytics

        const result = await source.execute(
            normalized({ dimensions: ['query'], include: { aggregate: false, rows: true } }),
            context,
        )

        expect(result.data.rows).toHaveLength(25_001)
        expect(fetcher.mock.calls.map(([, init]) => requestBody(init?.body).startRow)).toEqual([
            0, 25_000, 50_000,
        ])
        expect(cancelled?.aborted).toBe(true)
        expect(result.quality?.warnings).not.toContainEqual(
            expect.objectContaining({ code: 'INSIGHT_W6002' }),
        )
    })

    it('reads past a full page of hours outside the range until the requested rows arrive', async () => {
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            const { rowLimit, startRow } = requestBody(init?.body)
            return Response.json({
                rows:
                    startRow === 0
                        ? Array.from({ length: Number(rowLimit) }, () =>
                              row(['2026-08-01T00:00:00-07:00'], 1),
                          )
                        : [
                              row(['2026-08-01T03:00:00-07:00'], 2),
                              row(['2026-08-01T04:00:00-07:00'], 3),
                          ],
            })
        })
        const source = googleSearchConsole({
            advanced: { maxRows: 50_000 },
            auth: { getAccessToken: () => 'token' },
            dataState: 'hourly_all',
            fetch: fetcher,
            property: 'sc-domain:example.com',
        }).adapters.searchAnalytics

        const result = await source.execute(
            normalized({
                grain: 'hour',
                include: { aggregate: false, rows: true },
                limit: 2,
                time: { from: '2026-08-01T10:00:00.000Z', to: '2026-08-01T12:00:00.000Z' },
            }),
            context,
        )

        expect(result.data.rows).toEqual([
            { metrics: { clicks: 2 }, time: '2026-08-01T10:00:00.000Z' },
            { metrics: { clicks: 3 }, time: '2026-08-01T11:00:00.000Z' },
        ])
        expect(fetcher.mock.calls.map(([, init]) => requestBody(init?.body).startRow)).toEqual([
            0, 25_000,
        ])
        // Hour rows are cut to the hour-aligned range, so nothing was widened.
        const codes = result.quality?.warnings?.map((warning) => warning.code)
        expect(codes).toContain('INSIGHT_W6005')
        expect(codes).not.toContain('INSIGHT_W6006')
    })

    it('reports Pacific days for a range in another time zone', async () => {
        const bodies: Record<string, unknown>[] = []
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            bodies.push(requestBody(init?.body))
            return Response.json({ rows: [row(['2026-07-31'], 1), row(['2026-08-01'], 2)] })
        })
        const source = googleSearchConsole({
            auth: { getAccessToken: () => 'token' },
            dataState: 'all',
            fetch: fetcher,
            property: 'sc-domain:example.com',
        }).adapters.searchAnalytics

        // Midnight to midnight in Tokyo overlaps two Pacific days.
        const result = await source.execute(
            normalized({
                grain: 'day',
                include: { aggregate: false, rows: true },
                time: { from: '2026-07-31T15:00:00.000Z', to: '2026-08-01T15:00:00.000Z' },
                timezone: 'Asia/Tokyo',
            }),
            context,
        )

        expect(bodies[0]).toMatchObject({ endDate: '2026-08-01', startDate: '2026-07-31' })
        expect(result.data.rows?.map((entry) => entry.time)).toEqual([
            '2026-07-31T07:00:00.000Z',
            '2026-08-01T07:00:00.000Z',
        ])
        expect(result.quality?.warnings?.map((warning) => warning.code)).toEqual(
            expect.arrayContaining(['INSIGHT_W6005', 'INSIGHT_W6006']),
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
