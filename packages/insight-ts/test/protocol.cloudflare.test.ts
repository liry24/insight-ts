import { describe, expect, it, vi } from 'vitest'

import { createInsight, ProviderError } from '../src/core/index.ts'
import type { NormalizedMetricQuery } from '../src/metrics/index.ts'
import {
    cloudflareAnalyticsEngine,
    cloudflareAnalyticsEngineEvents,
    cloudflareWebAnalytics,
    cloudflareWorkersObservability,
} from '../src/providers/cloudflare/index.ts'

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

const range = {
    from: '2026-08-01T00:00:00.000Z',
    to: '2026-08-02T00:00:00.000Z',
} as const
const time = { ...range, grain: 'hour' } as const
const now = () => new Date('2026-08-02T00:00:00.000Z')
const context = (provider: string, adapter: string) => ({
    adapter: `${provider}.${adapter}`,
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

const webAnalytics = (fetcher: Fetch) =>
    createInsight({
        now,
        providers: [
            cloudflareWebAnalytics({
                accountId: 'account',
                apiToken: 'token',
                fetch: fetcher,
                siteTag: 'site',
            }),
        ],
    })

const graphql = (account: Record<string, unknown>) =>
    Response.json({ data: { viewer: { accounts: [account] } } })

describe('Cloudflare adapters', () => {
    it('exposes adapters and rejects missing credentials before network I/O', async () => {
        const fetcher = vi.fn<Fetch>()
        const source = cloudflareWebAnalytics({
            accountId: '',
            apiToken: '',
            fetch: fetcher,
            siteTag: 'site',
        }).adapters.webAnalytics

        await expect(
            source.execute(
                normalized({ metrics: ['visits'] }),
                context('cloudflare-web-analytics', 'webAnalytics'),
            ),
        ).rejects.toMatchObject({ code: 'INSIGHT_C1001' })
        const workers = cloudflareWorkersObservability({
            accountId: '',
            apiToken: '',
            fetch: fetcher,
        }).adapters.workersMetrics
        await expect(
            workers.execute(
                normalized({ metrics: ['workerInvocations'] }),
                context('cloudflare-workers-observability', 'workersMetrics'),
            ),
        ).rejects.toMatchObject({ code: 'INSIGHT_C1001' })
        expect(fetcher).not.toHaveBeenCalled()
        expect(cloudflareWebAnalytics({ siteTag: 'site' })).toMatchObject({
            adapters: { webAnalytics: expect.any(Object) },
            id: 'cloudflare-web-analytics',
        })
        expect(Object.keys(cloudflareWorkersObservability().adapters)).toEqual(['workersMetrics'])
    })

    it('translates typed where and returns Metric data with sampling quality', async () => {
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            const body = requestBody(init?.body)
            expect(recordBody(body.variables).filter).toMatchObject({
                AND: [
                    expect.objectContaining({ siteTag: 'site' }),
                    {
                        AND: [
                            { countryName: 'JP' },
                            { countryName_in: ['JP', 'US'] },
                            { countryName_neq: 'CA' },
                            { countryName_notin: ['GB'] },
                        ],
                    },
                ],
            })
            expect(body.query).toContain('time: datetimeHour')
            expect(body.query).toContain('path: requestPath')
            expect(body.query).toContain('aggregate: rumPageloadEventsAdaptiveGroups')
            expect(body.query).toContain('rows: rumPageloadEventsAdaptiveGroups')
            expect(body.query).toContain('orderBy: [datetimeHour_ASC]')
            return graphql({
                aggregate: [{ avg: { sampleInterval: 2 }, count: 120, sum: { visits: 80 } }],
                rows: [
                    {
                        avg: { sampleInterval: 4 },
                        count: 12,
                        dimensions: { path: '/docs', time: '2026-08-01T10:00:00Z' },
                        sum: { visits: 8 },
                    },
                ],
            })
        })
        const insight = webAnalytics(fetcher)

        const traffic = await insight.query({
            groupBy: { path: true },
            select: { pageViews: true, visits: true },
            time,
            where: { country: { eq: 'JP', in: ['JP', 'US'], ne: 'CA', notIn: ['GB'] } },
        })

        expect(traffic).toMatchObject({
            aggregate: { pageViews: 120, visits: 80 },
            rows: [
                {
                    dimensions: { path: '/docs' },
                    metrics: { pageViews: 12, visits: 8 },
                    time: '2026-08-01T10:00:00.000Z',
                },
            ],
        })
        expect(traffic.meta.quality).toMatchObject({
            approximate: true,
            sampled: true,
            sampleRate: 0.25,
            warnings: [
                {
                    code: 'INSIGHT_W6001',
                    message: 'Cloudflare sampled one in 4 events; values are estimates',
                },
            ],
        })
        await expect(
            insight.query({
                select: { visits: true },
                time,
                // @ts-expect-error Web Analytics does not advertise contains
                where: { country: { contains: 'JP' } },
            }),
        ).rejects.toThrow('does not support operator "contains"')
        expect(fetcher).toHaveBeenCalledOnce()
    })

    it('orders Web Analytics rows natively', async () => {
        const queries: string[] = []
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            queries.push(String(requestBody(init?.body).query))
            return graphql({ rows: [] })
        })
        const insight = webAnalytics(fetcher)
        const rows = { include: { rows: true }, time: range } as const

        await insight.query({ ...rows, groupBy: { path: true }, select: { visits: true } })
        await insight.query({
            ...rows,
            groupBy: { path: true },
            orderBy: { path: 'asc', visits: 'desc' },
            select: { visits: true },
        })
        await insight.query({
            ...rows,
            orderBy: { pageViews: 'desc' },
            select: { pageViews: true },
            time: { ...range, grain: 'hour' },
        })

        expect(queries.map((query) => /orderBy: \[([^\]]*)\]/.exec(query)?.[1])).toEqual([
            'sum_visits_DESC',
            'requestPath_ASC, sum_visits_DESC',
            'count_DESC, datetimeHour_ASC',
        ])
    })

    it('forwards AbortSignal and does not expose activeUsers', async () => {
        const controller = new AbortController()
        let received: AbortSignal | null | undefined
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            received = init?.signal
            expect(received?.aborted).toBe(false)
            const body = requestBody(init?.body)
            expect(body.query).toContain('aggregate: rumPageloadEventsAdaptiveGroups')
            expect(body.query).not.toContain('rows: rumPageloadEventsAdaptiveGroups')
            return graphql({ aggregate: [] })
        })
        const provider = cloudflareWebAnalytics({
            accountId: 'account',
            apiToken: 'token',
            fetch: fetcher,
            siteTag: 'site',
        })
        await provider.adapters.webAnalytics.execute(normalized({ metrics: ['visits'] }), {
            ...context(provider.id, 'webAnalytics'),
            signal: controller.signal,
        })
        // Each attempt combines the caller's signal with its own timeout.
        controller.abort()
        expect(received?.aborted).toBe(true)
        const client = createInsight({ now, providers: [provider] })
        await expect(
            client.query({
                // @ts-expect-error online is an app KPI, not a Cloudflare native metric
                select: { activeUsers: true },
                time,
            }),
        ).rejects.toThrow('Unsupported Metric: activeUsers')
    })

    it('requests only grouped Web Analytics rows when the aggregate is excluded', async () => {
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            const body = requestBody(init?.body)
            expect(body.query).not.toContain('aggregate: rumPageloadEventsAdaptiveGroups')
            expect(body.query).toContain('rows: rumPageloadEventsAdaptiveGroups')
            return graphql({
                rows: [
                    {
                        avg: { sampleInterval: 1 },
                        count: 4,
                        dimensions: { path: '/docs', time: '2026-08-01T10:00:00Z' },
                    },
                ],
            })
        })

        const result = await webAnalytics(fetcher).query({
            groupBy: { path: true },
            include: { rows: true },
            select: { pageViews: true },
            time,
        })

        expect(result.rows).toEqual([
            {
                dimensions: { path: '/docs' },
                metrics: { pageViews: 4 },
                time: '2026-08-01T10:00:00.000Z',
            },
        ])
        expect(result).not.toHaveProperty('aggregate')
        expect(fetcher).toHaveBeenCalledOnce()
    })

    it('coalesces concurrent Web Analytics calls and demultiplexes their quality', async () => {
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            const body = requestBody(init?.body)
            expect(body.query).toContain('q0Rows: rumPageloadEventsAdaptiveGroups')
            expect(body.query).toContain('q1Rows: rumPageloadEventsAdaptiveGroups')
            expect(body.variables).toMatchObject({
                accountTag: 'account',
                q0Filter: expect.any(Object),
                q1Filter: expect.any(Object),
                q1Limit: 10_000,
            })
            return graphql({
                q0Rows: [
                    {
                        avg: { sampleInterval: 2 },
                        count: 5,
                        dimensions: { path: '/docs', time: '2026-08-01T00:00:00Z' },
                    },
                ],
                q1Rows: [
                    {
                        avg: { sampleInterval: 4 },
                        count: 7,
                        dimensions: { country: 'JP', time: '2026-08-01T00:00:00Z' },
                    },
                ],
            })
        })
        const insight = webAnalytics(fetcher)
        const rows = { include: { rows: true }, select: { pageViews: true }, time } as const

        const [paths, countries] = await Promise.all([
            insight.query({ ...rows, groupBy: { path: true } }),
            insight.query({ ...rows, groupBy: { country: true } }),
        ])

        expect(fetcher).toHaveBeenCalledOnce()
        expect(paths.rows).toEqual([
            {
                dimensions: { path: '/docs' },
                metrics: { pageViews: 5 },
                time: '2026-08-01T00:00:00.000Z',
            },
        ])
        expect(paths.meta.quality?.sampleRate).toBe(0.5)
        expect(countries.rows).toEqual([
            {
                dimensions: { country: 'JP' },
                metrics: { pageViews: 7 },
                time: '2026-08-01T00:00:00.000Z',
            },
        ])
        expect(countries.meta.quality?.sampleRate).toBe(0.25)
    })

    it('keeps aggregate-only Web Analytics calls apart from large row reads', async () => {
        const fetcher = vi.fn<Fetch>(async () =>
            graphql({
                aggregate: [{ avg: { sampleInterval: 1 }, count: 3, sum: { visits: 2 } }],
                rows: [],
            }),
        )
        const insight = webAnalytics(fetcher)

        const [overview] = await Promise.all([
            insight.query({ select: { visits: true }, time: range }),
            insight.query({
                groupBy: { country: true },
                include: { rows: true },
                select: { pageViews: true },
                time,
            }),
        ])

        expect(overview.aggregate).toEqual({ visits: 2 })
        expect(fetcher).toHaveBeenCalledTimes(2)
    })

    it('attributes a Web Analytics alias failure to only its logical call', async () => {
        const fetcher = vi.fn<Fetch>(async () =>
            Response.json({
                data: {
                    viewer: {
                        accounts: [
                            { q1Aggregate: [{ avg: { sampleInterval: 1 }, sum: { visits: 12 } }] },
                        ],
                    },
                },
                errors: [
                    {
                        message: 'JP query failed',
                        path: ['viewer', 'accounts', 0, 'q0Aggregate'],
                    },
                ],
            }),
        )
        const insight = webAnalytics(fetcher)

        const [japan, unitedStates] = await Promise.allSettled([
            insight.query({ select: { visits: true }, time: range, where: { country: 'JP' } }),
            insight.query({ select: { visits: true }, time: range, where: { country: 'US' } }),
        ])

        expect(fetcher).toHaveBeenCalledOnce()
        expect(japan).toMatchObject({ reason: { message: 'JP query failed' }, status: 'rejected' })
        expect(unitedStates).toMatchObject({
            status: 'fulfilled',
            value: { aggregate: { visits: 12 } },
        })
    })

    it('keeps a coalesced Web Analytics request alive for an active caller', async () => {
        let complete!: (response: Response) => void
        const response = new Promise<Response>((resolve) => {
            complete = resolve
        })
        let transportSignal: AbortSignal | null | undefined
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            transportSignal = init?.signal
            return response
        })
        const insight = webAnalytics(fetcher)
        const firstController = new AbortController()
        const secondController = new AbortController()
        const reason = new Error('cancel first Web Analytics call')
        const first = insight.query(
            { select: { visits: true }, time: range, where: { country: 'JP' } },
            { signal: firstController.signal },
        )
        const second = insight.query(
            { select: { pageViews: true }, time: range, where: { country: 'US' } },
            { signal: secondController.signal },
        )
        await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())

        firstController.abort(reason)

        await expect(first).rejects.toBe(reason)
        expect(transportSignal?.aborted).toBe(false)
        complete(
            graphql({
                q0Aggregate: [{ avg: { sampleInterval: 1 }, sum: { visits: 3 } }],
                q1Aggregate: [{ avg: { sampleInterval: 1 }, count: 7 }],
            }),
        )
        await expect(second).resolves.toMatchObject({ aggregate: { pageViews: 7 } })
        expect(fetcher).toHaveBeenCalledOnce()
    })

    it('rolls Web Analytics days up into week buckets and orders them in memory', async () => {
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            const body = requestBody(init?.body)
            expect(body.query).toContain('time: date')
            expect(body.query).toContain('orderBy: [date_ASC]')
            return graphql({
                rows: [webDay('2026-08-03', 2), webDay('2026-08-09', 3), webDay('2026-08-10', 4)],
            })
        })
        const insight = webAnalytics(fetcher)
        const weeks = {
            include: { rows: true },
            select: { pageViews: true, visits: true },
            time: { from: '2026-08-03T00:00:00Z', grain: 'week', to: '2026-08-17T00:00:00Z' },
        } as const

        const result = await insight.query(weeks)
        const ordered = await insight.query({ ...weeks, limit: 1, orderBy: { pageViews: 'asc' } })

        expect(result.rows).toEqual([
            { metrics: { pageViews: 5, visits: 3 }, time: '2026-08-03T00:00:00.000Z' },
            { metrics: { pageViews: 4, visits: 3 }, time: '2026-08-10T00:00:00.000Z' },
        ])
        expect(ordered.rows).toEqual([
            { metrics: { pageViews: 4, visits: 3 }, time: '2026-08-10T00:00:00.000Z' },
        ])
    })

    it('maps Workers telemetry calculations to Metrics with Quality', async () => {
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            const body = requestBody(init?.body)
            expect(body).toMatchObject({
                chart: true,
                chartType: 'timeseries_and_aggregate',
                granularity: 24,
                parameters: {
                    calculations: [
                        { alias: 'workerDurationP95', operator: 'p95' },
                        { alias: 'workerInvocations', operator: 'count' },
                    ],
                },
                view: 'calculations',
            })
            return Response.json({
                result: {
                    calculations: [
                        workersCalculation('workerDurationP95', 120, ['2026-08-01T00:00:00Z']),
                        workersCalculation('workerInvocations', 50, ['2026-08-01T00:00:00Z']),
                    ],
                    run: { status: 'COMPLETED' },
                },
            })
        })
        const insight = createInsight({
            now,
            providers: [
                cloudflareWorkersObservability({
                    accountId: 'account',
                    apiToken: 'token',
                    fetch: fetcher,
                }),
            ],
        })

        const result = await insight.query({
            select: { workerDurationP95: true, workerInvocations: true },
            time,
        })

        expect(result.aggregate).toEqual({ workerDurationP95: 120, workerInvocations: 50 })
        expect(result.rows[0]?.metrics).toEqual({ workerDurationP95: 120, workerInvocations: 50 })
        expect(result.meta.quality).toMatchObject({
            approximate: true,
            sampled: true,
            sampleRate: 0.5,
        })
    })

    it('orders and limits Workers metric buckets in memory', async () => {
        const fetcher = vi.fn<Fetch>(async () =>
            Response.json({
                result: {
                    calculations: [
                        {
                            alias: 'workerInvocations',
                            series: [
                                ['2026-08-01T02:00:00Z', 5],
                                ['2026-08-01T00:00:00Z', 9],
                                ['2026-08-01T01:00:00Z', 1],
                            ].map(([bucket, value]) => ({
                                data: [{ sampleInterval: 1, value }],
                                time: bucket,
                            })),
                        },
                    ],
                    run: { status: 'COMPLETED' },
                },
            }),
        )
        const insight = createInsight({
            now,
            providers: [
                cloudflareWorkersObservability({
                    accountId: 'account',
                    apiToken: 'token',
                    fetch: fetcher,
                }),
            ],
        })
        const series = {
            include: { rows: true },
            select: { workerInvocations: true },
            time,
        } as const

        const chronological = await insight.query(series)
        const busiest = await insight.query({
            ...series,
            limit: 2,
            orderBy: { workerInvocations: 'desc' },
        })

        expect(chronological.rows.map((row) => row.metrics.workerInvocations)).toEqual([9, 1, 5])
        expect(busiest.rows.map((row) => row.metrics.workerInvocations)).toEqual([9, 5])
        expect(fetcher).toHaveBeenCalledTimes(2)
    })

    it('coalesces compatible Workers metric calculations and splits their results', async () => {
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            const body = requestBody(init?.body)
            expect(recordBody(body.parameters).calculations).toEqual([
                { alias: 'workerInvocations', operator: 'count' },
                {
                    alias: 'workerDurationP95',
                    key: '$metadata.duration',
                    keyType: 'number',
                    operator: 'p95',
                },
            ])
            return Response.json({
                result: {
                    calculations: [
                        {
                            aggregates: [{ sampleInterval: 2, value: 50 }],
                            alias: 'workerInvocations',
                        },
                        {
                            aggregates: [{ sampleInterval: 4, value: 120 }],
                            alias: 'workerDurationP95',
                        },
                    ],
                    run: { status: 'COMPLETED' },
                },
            })
        })
        const insight = createInsight({
            now,
            providers: [
                cloudflareWorkersObservability({
                    accountId: 'account',
                    apiToken: 'token',
                    fetch: fetcher,
                }),
            ],
        })

        const [invocations, duration] = await Promise.all([
            insight.query({ select: { workerInvocations: true }, time: range }),
            insight.query({ select: { workerDurationP95: true }, time: range }),
        ])

        expect(fetcher).toHaveBeenCalledOnce()
        expect(invocations.aggregate).toEqual({ workerInvocations: 50 })
        expect(invocations.meta.quality?.sampleRate).toBe(0.5)
        expect(duration.aggregate).toEqual({ workerDurationP95: 120 })
        expect(duration.meta.quality?.sampleRate).toBe(0.25)
    })

    it('maps grains to Workers telemetry bucket counts for rows-only queries', async () => {
        const bodies: Record<string, unknown>[] = []
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            bodies.push(requestBody(init?.body))
            return Response.json({
                result: {
                    calculations: [{ alias: 'workerInvocations', series: [] }],
                    run: { status: 'COMPLETED' },
                },
            })
        })
        const source = cloudflareWorkersObservability({
            accountId: 'account',
            apiToken: 'token',
            fetch: fetcher,
        }).adapters.workersMetrics
        const cases = [
            ['minute', '2026-08-01T06:00:00.000Z', 360],
            ['hour', '2026-08-02T00:00:00.000Z', 24],
            ['day', '2026-08-02T00:00:00.000Z', 1],
            ['week', '2026-08-15T00:00:00.000Z', 2],
        ] as const
        const workers = context('cloudflare-workers-observability', 'workersMetrics')

        await Promise.all(
            cases.map(async ([grain, to]) =>
                source.execute(
                    normalized({
                        grain,
                        include: { aggregate: false, rows: true },
                        metrics: ['workerInvocations'],
                        time: { from: range.from, to },
                    }),
                    workers,
                ),
            ),
        )
        await source.execute(normalized({ metrics: ['workerInvocations'] }), workers)

        expect(
            bodies.slice(0, cases.length).map((body) => ({
                chart: body.chart,
                chartType: body.chartType,
                granularity: body.granularity,
            })),
        ).toEqual(
            cases.map(([, , granularity]) => ({
                chart: true,
                chartType: 'timeseries',
                granularity,
            })),
        )
        expect(bodies.at(-1)).toMatchObject({
            chart: false,
            chartType: 'aggregate',
            ignoreSeries: true,
        })
        // A day of minutes is more buckets than one telemetry query returns.
        await expect(
            source.execute(
                normalized({
                    grain: 'minute',
                    include: { aggregate: false, rows: true },
                    metrics: ['workerInvocations'],
                }),
                workers,
            ),
        ).rejects.toMatchObject({ code: 'INSIGHT_Q2004' })
        expect(fetcher).toHaveBeenCalledTimes(cases.length + 1)
    })

    it('keeps Analytics Engine aggregate independent from limited time rows', async () => {
        const statements: string[] = []
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            if (typeof init?.body !== 'string') throw new TypeError('Expected SQL request body')
            statements.push(init.body)
            return init.body.includes('GROUP BY time')
                ? Response.json({
                      data: [{ events: 2, sampleInterval: 1, time: '2026-08-01T00:00:00.000Z' }],
                  })
                : Response.json({ data: [{ events: 10, sampleInterval: 1 }] })
        })
        const insight = createInsight({
            now,
            providers: [
                cloudflareAnalyticsEngine({
                    accountId: 'account',
                    apiToken: 'token',
                    dataset: 'events',
                    fetch: fetcher,
                }),
            ],
        })

        const result = await insight.query({ limit: 1, select: { events: true }, time })

        expect(result.aggregate).toEqual({ events: 10 })
        expect(result.rows).toEqual([{ metrics: { events: 2 }, time: '2026-08-01T00:00:00.000Z' }])
        expect(statements).toEqual(
            expect.arrayContaining([
                expect.stringContaining('SELECT SUM(_sample_interval)'),
                expect.stringContaining('GROUP BY time ORDER BY time ASC LIMIT 1'),
            ]),
        )
        expect(fetcher).toHaveBeenCalledTimes(2)
    })

    it('orders Analytics Engine name breakdowns in SQL', async () => {
        const statements: string[] = []
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            statements.push(typeof init?.body === 'string' ? init.body : '')
            return Response.json({ data: [{ events: 4, name: 'deploy', sampleInterval: 1 }] })
        })
        const insight = createInsight({
            now,
            providers: [
                cloudflareAnalyticsEngine({
                    accountId: 'account',
                    apiToken: 'token',
                    dataset: 'events',
                    fetch: fetcher,
                }),
            ],
        })
        const names = {
            groupBy: { name: true },
            include: { rows: true },
            select: { events: true },
            time: range,
        } as const

        const top = await insight.query(names)
        await insight.query({ ...names, limit: 5, orderBy: { name: 'asc' } })

        expect(top.rows).toEqual([{ dimensions: { name: 'deploy' }, metrics: { events: 4 } }])
        // One row past the Provider cap shows whether the cap cut rows off.
        expect(statements).toEqual([
            expect.stringContaining('GROUP BY blob1 ORDER BY events DESC LIMIT 10001'),
            expect.stringContaining('GROUP BY blob1 ORDER BY name ASC LIMIT 5'),
        ])
        await expect(
            insight.query({ ...names, time: { ...range, grain: 'hour' } }),
        ).rejects.toMatchObject({ code: 'INSIGHT_Q2004' })
        expect(fetcher).toHaveBeenCalledTimes(2)
    })

    it('translates the Analytics Engine name equality filter before SQL execution', async () => {
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            expect(init?.body).toContain("blob1 = 'deploy''s'")
            return Response.json({ data: [{ events: 2, sampleInterval: 1 }] })
        })
        const provider = cloudflareAnalyticsEngine({
            accountId: 'account',
            apiToken: 'token',
            dataset: 'events',
            fetch: fetcher,
        })
        const client = createInsight({ now, providers: [provider] })

        await expect(
            client.query({
                select: { events: true },
                time,
                // @ts-expect-error Analytics Engine advertises equality only
                where: { name: { ne: 'deploy' } },
            }),
        ).rejects.toThrow('does not support operator "ne"')
        expect(fetcher).not.toHaveBeenCalled()

        const result = await client.query({
            select: { events: true },
            time: range,
            where: { name: "deploy's" },
        })
        expect(result.aggregate).toEqual({ events: 2 })
        expect(fetcher).toHaveBeenCalledOnce()
    })

    it('keeps the Analytics Engine event destination separate from the reader', () => {
        const writeDataPoint =
            vi.fn<(point: { blobs?: string[]; doubles?: number[]; indexes?: string[] }) => void>()
        const destination = cloudflareAnalyticsEngineEvents({ binding: { writeDataPoint } })
        const reader = cloudflareAnalyticsEngine({ dataset: 'events' })

        expect(Object.keys(destination)).toEqual(['track'])
        expect(Object.keys(reader.adapters)).toEqual(['analyticsEngine'])
        expect(reader.validate()).toEqual([
            expect.objectContaining({
                code: 'INSIGHT_C1001',
                message: 'Cloudflare Analytics Engine needs accountId and apiToken',
            }),
        ])
        // @ts-expect-error the reader needs a dataset; bindings belong to the destination
        expect(() => cloudflareAnalyticsEngine({ binding: { writeDataPoint } })).toThrow(
            expect.objectContaining({ code: 'INSIGHT_C1002' }),
        )
        // @ts-expect-error the destination needs a binding
        expect(() => cloudflareAnalyticsEngineEvents({})).toThrow(
            expect.objectContaining({ code: 'INSIGHT_C1002' }),
        )
        expect(new ProviderError('cloudflare', 'Unavailable', { status: 503 })).toMatchObject({
            code: 'INSIGHT_P5002',
            provider: 'cloudflare',
            retryable: true,
            status: 503,
        })
    })

    it('writes Analytics Engine events within the binding limits', () => {
        const writeDataPoint =
            vi.fn<(point: { blobs?: string[]; doubles?: number[]; indexes?: string[] }) => void>()
        const destination = cloudflareAnalyticsEngineEvents({ binding: { writeDataPoint } })
        const event = {
            id: 'event',
            name: 'deploy',
            origin: 'server',
            properties: { version: '1.0.0' },
            timestamp: '2026-08-01T00:00:00.000Z',
        } as const

        void destination.track(event)
        expect(() =>
            destination.track({ ...event, properties: { version: 'x'.repeat(17 * 1024) } }),
        ).toThrow(expect.objectContaining({ code: 'INSIGHT_E3001' }))

        expect(writeDataPoint).toHaveBeenCalledOnce()
        expect(writeDataPoint).toHaveBeenCalledWith({
            blobs: ['deploy', '{"version":"1.0.0"}', 'server'],
            indexes: ['name:deploy'],
        })
    })
    it('reads Analytics Engine SQL times as UTC and rejects ranges beyond retention', async () => {
        const fetcher = vi.fn<Fetch>(async (_input, init) =>
            // The SQL API formats times without a zone and returns no aggregate row when no
            // data point matches.
            Response.json({
                data: (typeof init?.body === 'string' ? init.body : '').includes('GROUP BY time')
                    ? [{ events: 3, sampleInterval: 1, time: '2026-08-01 00:00:00' }]
                    : [],
            }),
        )
        const insight = createInsight({
            now,
            providers: [
                cloudflareAnalyticsEngine({
                    accountId: 'account',
                    apiToken: 'token',
                    dataset: 'events',
                    fetch: fetcher,
                }),
            ],
        })

        const empty = await insight.query({ select: { events: true }, time: range })
        expect(empty.aggregate).toEqual({ events: 0 })
        const result = await insight.query({
            select: { events: true },
            time: { ...range, grain: 'day' },
        })
        // Every bucket of the range adds up to the aggregate, so one statement serves both.
        expect(result.aggregate).toEqual({ events: 3 })
        expect(result.rows).toEqual([{ metrics: { events: 3 }, time: '2026-08-01T00:00:00.000Z' }])
        expect(fetcher).toHaveBeenCalledTimes(2)

        fetcher.mockClear()
        await expect(
            insight.query({
                select: { events: true },
                time: { from: '2026-04-01T00:00:00Z', to: '2026-04-02T00:00:00Z' },
            }),
        ).rejects.toMatchObject({ code: 'INSIGHT_Q2004' })
        expect(fetcher).not.toHaveBeenCalled()
    })
})

const recordBody = (value: unknown): Record<string, unknown> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new TypeError('Expected an object')
    }
    return Object.fromEntries(Object.entries(value))
}

const requestBody = (value: BodyInit | null | undefined): Record<string, unknown> => {
    if (typeof value !== 'string') throw new TypeError('Expected a JSON request body')
    return recordBody(JSON.parse(value))
}

/** A Workers telemetry calculation with one aggregate and a value per series bucket. */
const workersCalculation = (alias: string, value: number, buckets: readonly string[]) => ({
    aggregates: [{ sampleInterval: 2, value }],
    alias,
    series: buckets.map((bucket) => ({ data: [{ sampleInterval: 2, value }], time: bucket })),
})

/** A Web Analytics daily row with `count` page views and one fewer visit. */
const webDay = (date: string, count: number) => ({
    avg: { sampleInterval: 1 },
    count,
    dimensions: { time: date },
    sum: { visits: count - 1 },
})

const analyticsEngine = (fetcher: Fetch, clock = now) =>
    createInsight({
        now: clock,
        providers: [
            cloudflareAnalyticsEngine({
                accountId: 'account',
                apiToken: 'token',
                dataset: 'events',
                fetch: fetcher,
            }),
        ],
    })

const sql = (init: RequestInit | undefined): string =>
    typeof init?.body === 'string' ? init.body : ''

describe('Cloudflare audit regressions', () => {
    it('buckets Analytics Engine weeks from Monday and escapes or rejects filter text', async () => {
        const statements: string[] = []
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            statements.push(sql(init))
            return Response.json({
                data: sql(init).includes('GROUP BY time')
                    ? [{ events: 2, sampleInterval: 1, time: '2026-07-13 00:00:00' }]
                    : [{ events: 2, sampleInterval: 1 }],
            })
        })
        const insight = analyticsEngine(fetcher)

        const weekly = await insight.query({
            select: { events: true },
            time: { from: '2026-07-13T00:00:00Z', grain: 'week', to: '2026-07-27T00:00:00Z' },
        })
        await insight.query({ select: { events: true }, time: range, where: { name: "a\\b'" } })

        expect(weekly.rows[0]).toEqual({
            metrics: { events: 2 },
            time: '2026-07-13T00:00:00.000Z',
        })
        expect(statements).toEqual([
            expect.stringContaining('SELECT toStartOfWeek(timestamp, 1) AS time'),
            expect.stringContaining("blob1 = 'a\\\\b'''"),
        ])
        await expect(
            insight.query({ select: { events: true }, time: range, where: { name: 'a\0b' } }),
        ).rejects.toMatchObject({ code: 'INSIGHT_Q2001' })
        expect(fetcher).toHaveBeenCalledTimes(2)
    })

    it('marks Analytics Engine rows past the Provider cap as partial and keeps the aggregate exact', async () => {
        const fetcher = vi.fn<Fetch>(async (_input, init) =>
            Response.json({
                data: sql(init).includes('GROUP BY blob1')
                    ? Array.from({ length: 10_001 }, (_, index) => ({
                          events: 1,
                          name: `event-${index}`,
                          sampleInterval: 1,
                      }))
                    : [{ events: 12_345, sampleInterval: 1 }],
            }),
        )
        const insight = analyticsEngine(fetcher)

        const result = await insight.query({
            groupBy: { name: true },
            include: { aggregate: true, rows: true },
            select: { events: true },
            time: range,
        })

        expect(result.rows).toHaveLength(10_000)
        expect(result.aggregate).toEqual({ events: 12_345 })
        expect(result.meta.quality).toMatchObject({
            partial: true,
            warnings: [expect.objectContaining({ code: 'INSIGHT_W6002' })],
        })
        expect(fetcher).toHaveBeenCalledTimes(2)
    })

    it('clamps the Analytics Engine retention to the month end', async () => {
        const fetcher = vi.fn<Fetch>(async () =>
            Response.json({ data: [{ events: 1, sampleInterval: 1 }] }),
        )
        // Three months before May 31 is February 28, not a rolled-over March 3.
        const insight = analyticsEngine(fetcher, () => new Date('2026-05-31T00:00:00.000Z'))

        await insight.query({
            select: { events: true },
            time: { from: '2026-03-01T00:00:00Z', to: '2026-03-02T00:00:00Z' },
        })
        await expect(
            insight.query({
                select: { events: true },
                time: { from: '2026-02-27T00:00:00Z', to: '2026-02-28T00:00:00Z' },
            }),
        ).rejects.toMatchObject({ code: 'INSIGHT_Q2004' })
        expect(fetcher).toHaveBeenCalledOnce()
    })

    it('keeps an empty Web Analytics referer as a value and filters by it', async () => {
        const fetcher = vi.fn<Fetch>(async (_input, init) => {
            const body = requestBody(init?.body)
            expect(recordBody(body.variables).filter).toMatchObject({
                AND: [expect.objectContaining({ siteTag: 'site' }), { refererHost: '' }],
            })
            return graphql({
                aggregate: [{ avg: { sampleInterval: 1 }, count: 3, sum: { visits: 3 } }],
                rows: [
                    {
                        avg: { sampleInterval: 1 },
                        count: 3,
                        dimensions: { referer: '' },
                        sum: { visits: 3 },
                    },
                ],
            })
        })

        const direct = await webAnalytics(fetcher).query({
            groupBy: { referer: true },
            select: { visits: true },
            time: range,
            where: { referer: '' },
        })

        expect(direct.rows).toEqual([{ dimensions: { referer: '' }, metrics: { visits: 3 } }])
        expect(fetcher).toHaveBeenCalledOnce()
    })

    it('reports a Workers bucket one calculation lacks as null for that Metric', async () => {
        const fetcher = vi.fn<Fetch>(async () =>
            Response.json({
                result: {
                    calculations: [
                        workersCalculation('workerInvocations', 50, [
                            '2026-08-01T00:00:00Z',
                            '2026-08-01T01:00:00Z',
                        ]),
                        workersCalculation('workerDurationP95', 120, ['2026-08-01T01:00:00Z']),
                    ],
                    run: { status: 'COMPLETED' },
                },
            }),
        )
        const insight = createInsight({
            now,
            providers: [
                cloudflareWorkersObservability({
                    accountId: 'account',
                    apiToken: 'token',
                    fetch: fetcher,
                }),
            ],
        })

        const result = await insight.query({
            include: { rows: true },
            select: { workerDurationP95: true, workerInvocations: true },
            time: { from: range.from, grain: 'hour', to: '2026-08-01T02:00:00.000Z' },
        })

        expect(result.rows).toEqual([
            {
                metrics: { workerDurationP95: null, workerInvocations: 50 },
                time: '2026-08-01T00:00:00.000Z',
            },
            {
                metrics: { workerDurationP95: 120, workerInvocations: 50 },
                time: '2026-08-01T01:00:00.000Z',
            },
        ])
    })
})
