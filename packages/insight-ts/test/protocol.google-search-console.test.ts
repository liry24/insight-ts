import { describe, expect, it, vi } from 'vitest'

import { createInsight, ProviderError } from '../src/core/index.ts'
import { googleSearchConsole } from '../src/providers/google-search-console/index.ts'

const time = {
    from: '2026-08-01T07:00:00.000Z',
    grain: 'day' as const,
    to: '2026-08-02T07:00:00.000Z',
}
const now = () => new Date('2026-08-03T00:00:00.000Z')

describe('Google Search Console adapter', () => {
    it('requires a host-owned access-token callback before network I/O', async () => {
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
        expect(() =>
            googleSearchConsole({
                // @ts-expect-error JavaScript callers can omit the access-token callback
                auth: {},
                fetch: fetcher,
                property: 'sc-domain:example.com',
            }),
        ).toThrow(expect.objectContaining({ code: 'CONFIGURATION_MISSING' }))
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

        await expect(insight.metrics({ metrics: ['clicks'], time })).rejects.toMatchObject({
            code: 'CONFIGURATION_MISSING',
        })
        expect(fetcher).not.toHaveBeenCalled()
        expect(
            new ProviderError('google-search-console', 'Unavailable', { status: 503 }),
        ).toMatchObject({
            code: 'PROVIDER_ERROR',
            provider: 'google-search-console',
            retryable: true,
            status: 503,
        })
    })

    it('translates typed filters and preserves Source-specific metadata', async () => {
        const getAccessToken = vi.fn<() => Promise<string>>(async () => 'access-token')
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            async (input, init) => {
                const url = input instanceof Request ? input.url : input.toString()
                expect(url).toContain('/sites/sc-domain%3Aexample.com/searchAnalytics/query')
                expect(init?.headers).toMatchObject({ authorization: 'Bearer access-token' })
                if (typeof init?.body !== 'string')
                    throw new TypeError('Expected a JSON request body')
                const body = JSON.parse(init.body)
                expect(body).toMatchObject({
                    dataState: 'all',
                    dimensionFilterGroups: [
                        {
                            filters: expect.arrayContaining([
                                {
                                    dimension: 'country',
                                    expression: 'jpn',
                                    operator: 'equals',
                                },
                                {
                                    dimension: 'device',
                                    expression: 'MOBILE',
                                    operator: 'equals',
                                },
                                {
                                    dimension: 'page',
                                    expression: '/docs',
                                    operator: 'contains',
                                },
                                {
                                    dimension: 'page',
                                    expression: '/docs/start',
                                    operator: 'equals',
                                },
                                {
                                    dimension: 'page',
                                    expression: '/private',
                                    operator: 'notEquals',
                                },
                                {
                                    dimension: 'searchAppearance',
                                    expression: 'AMP_BLUE_LINK',
                                    operator: 'equals',
                                },
                            ]),
                            groupType: 'and',
                        },
                    ],
                    rowLimit: body.dimensions.length === 0 ? 1 : 25_000,
                    startRow: 0,
                })
                if (body.dimensions.length === 0) {
                    return Response.json({
                        rows: [
                            {
                                clicks: 40,
                                ctr: 0.4,
                                impressions: 100,
                                position: 7,
                            },
                        ],
                    })
                }
                expect(body).toMatchObject({
                    dimensions: ['date', 'query', 'country'],
                })
                return Response.json({
                    metadata: { first_incomplete_date: '2026-08-01' },
                    rows: [
                        {
                            clicks: 4,
                            ctr: 0.5,
                            impressions: 8,
                            keys: ['2026-08-01', 'insight ts', 'jpn'],
                            position: 3,
                        },
                    ],
                })
            },
        )
        const provider = googleSearchConsole({
            auth: { getAccessToken },
            dataState: 'all',
            fetch: fetcher,
            property: 'sc-domain:example.com',
        })
        const insight = createInsight({ now, providers: [provider] })
        const result = await insight.metrics({
            dimensions: ['query', 'country'],
            metrics: ['clicks', 'impressions', 'ctr', 'averagePosition'],
            time,
            where: {
                country: 'JP',
                device: 'MOBILE',
                page: { contains: '/docs', eq: '/docs/start', ne: '/private' },
                searchAppearance: 'AMP_BLUE_LINK',
            },
        })

        expect(getAccessToken).toHaveBeenCalledOnce()
        expect(fetcher).toHaveBeenCalledTimes(2)
        expect(result.aggregate).toEqual({
            averagePosition: 7,
            clicks: 40,
            ctr: 0.4,
            impressions: 100,
        })
        expect(result.rows?.[0]).toMatchObject({
            dimensions: { country: 'JP', query: 'insight ts' },
            values: { averagePosition: 3, clicks: 4, ctr: 0.5, impressions: 8 },
        })
        expect(result.meta).toMatchObject({
            freshness: { provisionalFrom: '2026-08-01T07:00:00.000Z' },
            quality: { partial: true },
            temporal: { sourceTimezone: 'America/Los_Angeles' },
        })
    })

    it('uses alpha-2 countries and reports countries without one as null', async () => {
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            async () =>
                Response.json({
                    rows: [
                        {
                            clicks: 1,
                            ctr: 1,
                            impressions: 1,
                            keys: ['2026-08-01', 'zzz'],
                            position: 1,
                        },
                    ],
                }),
        )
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
            insight.metrics({ metrics: ['clicks'], time, where: { country: 'jpn' } }),
        ).rejects.toMatchObject({ code: 'INVALID_QUERY' })
        expect(getAccessToken).not.toHaveBeenCalled()
        expect(fetcher).not.toHaveBeenCalled()
        const result = await insight.metrics({
            dimensions: ['country'],
            metrics: ['clicks'],
            projection: 'rows',
            time,
        })
        expect(result.rows).toEqual([
            {
                dimensions: { country: null },
                time: '2026-08-01T07:00:00.000Z',
                values: { clicks: 1 },
            },
        ])
    })

    it('forwards AbortSignal and restricts operators by field', async () => {
        const controller = new AbortController()
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            async (_input, init) => {
                expect(init?.signal).toBe(controller.signal)
                expect(requestBody(init?.body)).toMatchObject({ dimensions: [], rowLimit: 1 })
                return Response.json({
                    rows: [{ clicks: 2, ctr: 0.5, impressions: 4, position: 3 }],
                })
            },
        )
        const provider = googleSearchConsole({
            auth: { getAccessToken: async () => 'token' },
            fetch: fetcher,
            property: 'sc-domain:example.com',
        })
        const source = provider.adapters.searchAnalytics
        const query = source.contract.normalize(
            { metrics: ['clicks'], projection: 'aggregate', time },
            [source],
        )
        const result = await source.execute(query, {
            adapter: 'google-search-console.searchAnalytics',
            provider: 'google-search-console',
            now,
            scope: 'default',
            signal: controller.signal,
        })
        expect(result.data).toEqual({ aggregate: { clicks: 2 } })
        expect(result.quality?.partial).toBeUndefined()
        expect(result.quality?.warnings).not.toContainEqual(
            expect.objectContaining({ code: 'google-search-console-top-rows' }),
        )
        const client = createInsight({ now, providers: [provider] })
        await expect(
            client.metrics({
                metrics: ['clicks'],
                time,
                // @ts-expect-error country only exposes equality
                where: { country: { contains: 'jpn' } },
            }),
        ).rejects.toThrow('does not support operator "contains"')
        expect(fetcher).toHaveBeenCalledOnce()
    })

    it('keeps execution limits advanced and separate from canonical query limits', async () => {
        for (const maxRows of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
            expect(() =>
                googleSearchConsole({
                    advanced: { maxRows },
                    auth: { getAccessToken: async () => 'token' },
                    property: 'sc-domain:example.com',
                }),
            ).toThrow('maxRows must be a positive safe integer')
        }

        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            async (_input, init) => {
                const body =
                    typeof init?.body === 'string' ? JSON.parse(init.body) : { rowLimit: 25_000 }
                return Response.json({
                    rows: [
                        {
                            clicks: 1,
                            ctr: 0.5,
                            impressions: 2,
                            keys: ['2026-08-01', 'first'],
                            position: 1,
                        },
                        {
                            clicks: 2,
                            ctr: 0.5,
                            impressions: 4,
                            keys: ['2026-08-01', 'second'],
                            position: 2,
                        },
                    ].slice(0, body.rowLimit),
                })
            },
        )
        const source = googleSearchConsole({
            advanced: { maxRows: 2 },
            auth: { getAccessToken: async () => 'token' },
            fetch: fetcher,
            property: 'sc-domain:example.com',
        }).adapters.searchAnalytics
        const result = await source.execute(
            source.contract.normalize(
                {
                    dimensions: ['query'],
                    metrics: ['clicks'],
                    projection: 'rows',
                    time,
                },
                [source],
            ),
            {
                adapter: 'google-search-console.searchAnalytics',
                provider: 'google-search-console',
                now,
                scope: 'default',
            },
        )

        expect(fetcher).toHaveBeenCalledOnce()
        expect(result.data).not.toHaveProperty('aggregate')
        expect(result.data.rows).toHaveLength(2)
        expect(result.quality?.warnings).toContainEqual(
            expect.objectContaining({ code: 'execution-limit' }),
        )

        fetcher.mockClear()
        const limited = await source.execute(
            source.contract.normalize(
                {
                    dimensions: ['query'],
                    limit: 1,
                    metrics: ['clicks'],
                    projection: 'rows',
                    time,
                },
                [source],
            ),
            {
                adapter: 'google-search-console.searchAnalytics',
                provider: 'google-search-console',
                now,
                scope: 'default',
            },
        )
        const request = fetcher.mock.calls[0]?.[1]
        expect(
            typeof request?.body === 'string' ? JSON.parse(request.body) : undefined,
        ).toMatchObject({ rowLimit: 1 })
        expect(limited.quality?.warnings).not.toContainEqual(
            expect.objectContaining({ code: 'execution-limit' }),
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
