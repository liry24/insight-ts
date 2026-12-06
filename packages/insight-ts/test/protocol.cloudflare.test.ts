import * as v from 'valibot'
import { describe, expect, it, vi } from 'vitest'

import { createInsight, ProviderError } from '../src/core/index.ts'
import {
    cloudflareAnalyticsEngine,
    cloudflareWebAnalytics,
    cloudflareWorkersObservability,
} from '../src/providers/cloudflare/index.ts'

const time = {
    from: '2026-08-01T00:00:00.000Z',
    grain: 'hour' as const,
    to: '2026-08-02T00:00:00.000Z',
}
const now = () => new Date('2026-08-02T00:00:00.000Z')

describe('Cloudflare adapters', () => {
    it('exposes adapters and rejects missing credentials before network I/O', async () => {
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
        const source = cloudflareWebAnalytics({
            accountId: '',
            apiToken: '',
            fetch: fetcher,
            siteTag: 'site',
        }).adapters.webAnalytics
        const query = source.contract.normalize({ metrics: ['visits'], time }, [source])

        await expect(
            source.execute(query, {
                adapter: 'cloudflare-web-analytics.webAnalytics',
                provider: 'cloudflare-web-analytics',
                now,
                scope: 'default',
            }),
        ).rejects.toMatchObject({ code: 'CONFIGURATION_MISSING' })
        const workers = cloudflareWorkersObservability({
            accountId: '',
            apiToken: '',
            fetch: fetcher,
        }).adapters.workersLogs
        await expect(
            workers.execute(workers.contract.normalize({ time }, [workers]), {
                adapter: 'cloudflare-workers-observability.workersLogs',
                provider: 'cloudflare-workers-observability',
                now,
                scope: 'default',
            }),
        ).rejects.toMatchObject({ code: 'CONFIGURATION_MISSING' })
        expect(fetcher).not.toHaveBeenCalled()
        expect(cloudflareWebAnalytics({ siteTag: 'site' })).toMatchObject({
            id: 'cloudflare-web-analytics',
            adapters: { webAnalytics: expect.any(Object) },
        })
        expect(cloudflareWorkersObservability().adapters).toMatchObject({
            workersLogs: expect.any(Object),
            workersMetrics: expect.any(Object),
            workersTraces: expect.any(Object),
        })
    })

    it('translates typed where and returns Metric data with sampling quality', async () => {
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            async (_input, init) => {
                if (typeof init?.body !== 'string')
                    throw new TypeError('Expected a JSON request body')
                const body = JSON.parse(init.body)
                expect(body.variables.filter).toMatchObject({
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
                return Response.json({
                    data: {
                        viewer: {
                            accounts: [
                                {
                                    aggregate: [
                                        {
                                            avg: { sampleInterval: 2 },
                                            count: 120,
                                            sum: { visits: 80 },
                                        },
                                    ],
                                    rows: [
                                        {
                                            avg: { sampleInterval: 4 },
                                            count: 12,
                                            dimensions: {
                                                path: '/docs',
                                                time: '2026-08-01T10:00:00Z',
                                            },
                                            sum: { visits: 8 },
                                        },
                                    ],
                                },
                            ],
                        },
                    },
                })
            },
        )
        const provider = cloudflareWebAnalytics({
            accountId: 'account',
            apiToken: 'token',
            fetch: fetcher,
            siteTag: 'site',
        })
        const insight = createInsight({ now, providers: [provider] })
        const traffic = await insight.metrics({
            dimensions: ['path'],
            metrics: ['pageViews', 'visits'],
            time,
            where: {
                country: {
                    eq: 'JP',
                    in: ['JP', 'US'],
                    ne: 'CA',
                    notIn: ['GB'],
                },
            },
        })

        expect(traffic).toMatchObject({
            aggregate: { pageViews: 120, visits: 80 },
            rows: [
                {
                    dimensions: { path: '/docs' },
                    time: '2026-08-01T10:00:00.000Z',
                    values: { pageViews: 12, visits: 8 },
                },
            ],
        })
        expect(traffic.meta.quality).toMatchObject({
            approximate: true,
            sampled: true,
            sampleRate: 0.25,
        })
        await expect(
            insight.metrics({
                metrics: ['visits'],
                time,
                // @ts-expect-error Web Analytics does not advertise contains
                where: { country: { contains: 'JP' } },
            }),
        ).rejects.toThrow('does not support operator "contains"')
        expect(fetcher).toHaveBeenCalledOnce()
    })

    it('forwards AbortSignal and does not expose activeUsers', async () => {
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            async (_input, init) => {
                expect(init?.signal).toBe(controller.signal)
                const body = requestBody(init?.body)
                expect(body.query).toContain('aggregate: rumPageloadEventsAdaptiveGroups')
                expect(body.query).not.toContain('rows: rumPageloadEventsAdaptiveGroups')
                return Response.json({ data: { viewer: { accounts: [{ aggregate: [] }] } } })
            },
        )
        const provider = cloudflareWebAnalytics({
            accountId: 'account',
            apiToken: 'token',
            fetch: fetcher,
            siteTag: 'site',
        })
        const source = provider.adapters.webAnalytics
        const controller = new AbortController()
        const query = source.contract.normalize(
            { metrics: ['visits'], projection: 'aggregate', time },
            [source],
        )
        await source.execute(query, {
            adapter: 'cloudflare-web-analytics.webAnalytics',
            provider: provider.id,
            now,
            scope: 'default',
            signal: controller.signal,
        })
        const client = createInsight({ now, providers: [provider] })
        await expect(
            client.metrics({
                // @ts-expect-error online is an app KPI, not a Cloudflare native metric
                metrics: ['activeUsers'],
                time,
            }),
        ).rejects.toThrow('Unsupported metric: activeUsers')
    })

    it('requests only grouped Web Analytics rows for a rows projection', async () => {
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            async (_input, init) => {
                const body = requestBody(init?.body)
                expect(body.query).not.toContain('aggregate: rumPageloadEventsAdaptiveGroups')
                expect(body.query).toContain('rows: rumPageloadEventsAdaptiveGroups')
                return Response.json({
                    data: {
                        viewer: {
                            accounts: [
                                {
                                    rows: [
                                        {
                                            avg: { sampleInterval: 1 },
                                            count: 4,
                                            dimensions: {
                                                path: '/docs',
                                                time: '2026-08-01T10:00:00Z',
                                            },
                                        },
                                    ],
                                },
                            ],
                        },
                    },
                })
            },
        )
        const insight = createInsight({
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

        const result = await insight.metrics({
            dimensions: ['path'],
            metrics: ['pageViews'],
            projection: 'rows',
            time,
        })

        expect(result.rows).toEqual([
            {
                dimensions: { path: '/docs' },
                time: '2026-08-01T10:00:00.000Z',
                values: { pageViews: 4 },
            },
        ])
        expect(result).not.toHaveProperty('aggregate')
        expect(fetcher).toHaveBeenCalledOnce()
    })

    it('coalesces concurrent Web Analytics calls and demultiplexes their quality', async () => {
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            async (_input, init) => {
                const body = requestBody(init?.body)
                expect(body.query).toContain('q0Aggregate: rumPageloadEventsAdaptiveGroups')
                expect(body.query).toContain('q1Rows: rumPageloadEventsAdaptiveGroups')
                expect(body.variables).toMatchObject({
                    accountTag: 'account',
                    q0Filter: expect.any(Object),
                    q1Filter: expect.any(Object),
                    q1Limit: 10_000,
                })
                return Response.json({
                    data: {
                        viewer: {
                            accounts: [
                                {
                                    q0Aggregate: [
                                        { avg: { sampleInterval: 2 }, sum: { visits: 40 } },
                                    ],
                                    q1Rows: [
                                        {
                                            avg: { sampleInterval: 4 },
                                            count: 7,
                                            dimensions: {
                                                country: 'JP',
                                                time: '2026-08-01T00:00:00Z',
                                            },
                                        },
                                    ],
                                },
                            ],
                        },
                    },
                })
            },
        )
        const insight = createInsight({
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

        const [overview, countries] = await Promise.all([
            insight.metrics({ metrics: ['visits'], projection: 'aggregate', time }),
            insight.metrics({
                dimensions: ['country'],
                metrics: ['pageViews'],
                projection: 'rows',
                time,
            }),
        ])

        expect(fetcher).toHaveBeenCalledOnce()
        expect(overview.aggregate).toEqual({ visits: 40 })
        expect(overview.meta.quality?.sampleRate).toBe(0.5)
        expect(countries.rows).toEqual([
            {
                dimensions: { country: 'JP' },
                time: '2026-08-01T00:00:00.000Z',
                values: { pageViews: 7 },
            },
        ])
        expect(countries.meta.quality?.sampleRate).toBe(0.25)
    })

    it('attributes a Web Analytics alias failure to only its logical call', async () => {
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            async () =>
                Response.json({
                    data: {
                        viewer: {
                            accounts: [
                                {
                                    q1Aggregate: [
                                        { avg: { sampleInterval: 1 }, sum: { visits: 12 } },
                                    ],
                                },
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
        const insight = createInsight({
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

        const [japan, unitedStates] = await Promise.allSettled([
            insight.metrics({
                metrics: ['visits'],
                projection: 'aggregate',
                time,
                where: { country: 'JP' },
            }),
            insight.metrics({
                metrics: ['visits'],
                projection: 'aggregate',
                time,
                where: { country: 'US' },
            }),
        ])

        expect(fetcher).toHaveBeenCalledOnce()
        expect(japan).toMatchObject({
            reason: { message: 'JP query failed' },
            status: 'rejected',
        })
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
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            async (_input, init) => {
                transportSignal = init?.signal
                return response
            },
        )
        const insight = createInsight({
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
        const firstController = new AbortController()
        const secondController = new AbortController()
        const reason = new Error('cancel first Web Analytics call')
        const first = insight.metrics(
            {
                metrics: ['visits'],
                projection: 'aggregate',
                time,
                where: { country: 'JP' },
            },
            { signal: firstController.signal },
        )
        const second = insight.metrics(
            {
                metrics: ['pageViews'],
                projection: 'aggregate',
                time,
                where: { country: 'US' },
            },
            { signal: secondController.signal },
        )
        await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())

        firstController.abort(reason)

        await expect(first).rejects.toBe(reason)
        expect(transportSignal?.aborted).toBe(false)
        complete(
            Response.json({
                data: {
                    viewer: {
                        accounts: [
                            {
                                q0Aggregate: [{ avg: { sampleInterval: 1 }, sum: { visits: 3 } }],
                                q1Aggregate: [{ avg: { sampleInterval: 1 }, count: 7 }],
                            },
                        ],
                    },
                },
            }),
        )
        await expect(second).resolves.toMatchObject({ aggregate: { pageViews: 7 } })
        expect(fetcher).toHaveBeenCalledOnce()
    })

    it('maps Workers Logs filters, sampling, and native offsets behind opaque cursors', async () => {
        const bodies: Record<string, unknown>[] = []
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            async (_input, init) => {
                const body = requestBody(init?.body)
                bodies.push(body)
                const offset = body.offset
                return Response.json({
                    result: {
                        events: {
                            events: offset
                                ? [
                                      {
                                          $metadata: {
                                              id: 'event-3',
                                              level: 'error',
                                              service: 'api',
                                          },
                                          source: { message: 'last' },
                                          timestamp: Date.parse('2026-08-01T01:00:00Z'),
                                      },
                                  ]
                                : [
                                      {
                                          $metadata: {
                                              id: 'event-1',
                                              level: 'error',
                                              service: 'api',
                                              spanId: 'span-1',
                                              traceId: 'trace-1',
                                          },
                                          $workers: { truncated: true },
                                          dataset: 'cloudflare-workers',
                                          source: { message: 'failed' },
                                          timestamp: Date.parse('2026-08-01T03:00:00Z'),
                                      },
                                      {
                                          $metadata: {
                                              id: 'event-2',
                                              level: 'warn',
                                              service: 'api',
                                          },
                                          source: 'retrying',
                                          timestamp: Date.parse('2026-08-01T02:00:00Z'),
                                      },
                                  ],
                        },
                        run: { status: 'COMPLETED' },
                        statistics: { abr_level: 4 },
                    },
                })
            },
        )
        const provider = cloudflareWorkersObservability({
            accountId: 'account',
            apiToken: 'token',
            fetch: fetcher,
        })
        const insight = createInsight({ now, providers: [provider] })
        const where = {
            attributes: {
                boolEq: true,
                boolIn: { in: [true, false] },
                boolNe: { ne: false },
                boolNotIn: { notIn: [false, true] },
                numberEq: 1,
                numberIn: { in: [1, 2] },
                numberNe: { ne: 2 },
                numberNotIn: { notIn: [3, 4] },
                textEq: 'one',
                textIn: { in: ['one', 'two'] },
                textNe: { ne: 'two' },
                textNotIn: { notIn: ['three', 'four'] },
            },
            service: 'api',
            severity: 'error',
        } as const
        const first = await insight.logs({ limit: 2, time, where })
        const second = await insight.logs({
            cursor: first.meta.pagination!.next,
            limit: 2,
            time,
            where,
        })

        const parameters = recordBody(recordBody(bodies[0]).parameters)
        expect(parameters.filterCombination).toBe('and')
        expectTelemetryFilters(parameters.filters, [
            ['$metadata.type', 'eq', 'string', 'cf-worker-log'],
            ['$metadata.service', 'eq', 'string', 'api'],
            ['$metadata.level', 'eq', 'string', 'error'],
            ['$metadata.boolEq', 'eq', 'boolean', true],
            ['$metadata.boolIn', 'in', 'boolean', 'true,false'],
            ['$metadata.boolNe', 'neq', 'boolean', false],
            ['$metadata.boolNotIn', 'not_in', 'boolean', 'false,true'],
            ['$metadata.numberEq', 'eq', 'number', 1],
            ['$metadata.numberIn', 'in', 'number', '1,2'],
            ['$metadata.numberNe', 'neq', 'number', 2],
            ['$metadata.numberNotIn', 'not_in', 'number', '3,4'],
            ['$metadata.textEq', 'eq', 'string', 'one'],
            ['$metadata.textIn', 'in', 'string', 'one,two'],
            ['$metadata.textNe', 'neq', 'string', 'two'],
            ['$metadata.textNotIn', 'not_in', 'string', 'three,four'],
        ])
        expect(bodies[1]).toMatchObject({ offset: 'event-2', offsetDirection: 'next' })
        expect(first.logs[0]).toMatchObject({
            body: { message: 'failed' },
            id: 'event-1',
            service: 'api',
            severity: 'error',
            spanId: 'span-1',
            traceId: 'trace-1',
        })
        expect(first.meta.quality).toMatchObject({
            approximate: true,
            partial: true,
            sampled: true,
            sampleRate: 0.25,
        })
        expect(second.logs.map(({ id }) => id)).toEqual(['event-3'])
        expect(second.meta.pagination).toBeUndefined()

        const source = provider.adapters.workersLogs
        await expect(
            source.execute(
                source.contract.normalize(
                    {
                        time,
                        where: { attributes: { mixed: { in: [1, 'two'] } } },
                    },
                    [source],
                ),
                {
                    adapter: 'cloudflare-workers-observability.workersLogs',
                    provider: provider.id,
                    now,
                    scope: 'default',
                },
            ),
        ).rejects.toMatchObject({
            code: 'UNSUPPORTED_OPERATION',
            message: expect.stringContaining('one scalar type'),
        })
        expect(fetcher).toHaveBeenCalledTimes(2)
    })

    it('maps Workers trace summaries and canonical filters', async () => {
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            async (_input, init) => {
                const body = requestBody(init?.body)
                const parameters = recordBody(recordBody(body).parameters)
                expectTelemetryFilters(parameters.filters, [
                    ['$metadata.boolEq', 'eq', 'boolean', true],
                    ['$metadata.boolIn', 'in', 'boolean', 'true,false'],
                    ['$metadata.boolNe', 'neq', 'boolean', false],
                    ['$metadata.boolNotIn', 'not_in', 'boolean', 'false,true'],
                    ['$metadata.traceDuration', 'eq', 'number', 10],
                    ['$metadata.traceDuration', 'gt', 'number', 30],
                    ['$metadata.traceDuration', 'gte', 'number', 40],
                    ['$metadata.traceDuration', 'in', 'number', '70,80'],
                    ['$metadata.traceDuration', 'lt', 'number', 50],
                    ['$metadata.traceDuration', 'lte', 'number', 60],
                    ['$metadata.traceDuration', 'neq', 'number', 20],
                    ['$metadata.traceDuration', 'not_in', 'number', '90,100'],
                    ['$metadata.service', 'eq', 'string', 'api'],
                    ['$metadata.service', 'in', 'string', 'api,jobs'],
                    ['$metadata.service', 'neq', 'string', 'web'],
                    ['$metadata.service', 'not_in', 'string', 'web'],
                    ['$metadata.error', 'exists', 'string'],
                ])
                return Response.json({
                    result: {
                        run: { status: 'COMPLETED' },
                        traces: [
                            {
                                errors: ['boom'],
                                rootSpanName: 'fetch',
                                rootTransactionName: 'GET /checkout',
                                service: ['api'],
                                spans: 4,
                                traceDurationMs: 120,
                                traceEndMs: Date.parse('2026-08-01T03:00:00.120Z'),
                                traceId: 'trace-1',
                                traceStartMs: Date.parse('2026-08-01T03:00:00Z'),
                            },
                        ],
                    },
                })
            },
        )
        const provider = cloudflareWorkersObservability({
            accountId: 'account',
            apiToken: 'token',
            fetch: fetcher,
        })
        const insight = createInsight({ now, providers: [provider] })

        const result = await insight.traces({
            time,
            where: {
                attributes: {
                    boolEq: true,
                    boolIn: { in: [true, false] },
                    boolNe: { ne: false },
                    boolNotIn: { notIn: [false, true] },
                },
                durationMs: {
                    eq: 10,
                    gt: 30,
                    gte: 40,
                    in: [70, 80],
                    lt: 50,
                    lte: 60,
                    ne: 20,
                    notIn: [90, 100],
                },
                service: {
                    eq: 'api',
                    in: ['api', 'jobs'],
                    ne: 'web',
                    notIn: ['web'],
                },
                status: 'error',
            },
        })

        expect(result.traces).toEqual([
            expect.objectContaining({
                durationMs: 120,
                name: 'GET /checkout',
                service: 'api',
                spanCount: 4,
                status: 'error',
                traceId: 'trace-1',
            }),
        ])

        const source = provider.adapters.workersTraces
        await expect(
            source.execute(
                source.contract.normalize({ time, where: { status: { in: ['ok', 'error'] } } }, [
                    source,
                ]),
                {
                    adapter: 'cloudflare-workers-observability.workersTraces',
                    provider: provider.id,
                    now,
                    scope: 'default',
                },
            ),
        ).rejects.toMatchObject({
            code: 'UNSUPPORTED_OPERATION',
            message: expect.stringContaining('ok and error'),
        })
        expect(fetcher).toHaveBeenCalledOnce()
    })

    it('maps Workers telemetry calculations to canonical Metrics with Quality', async () => {
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            async (_input, init) => {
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
                            {
                                aggregates: [{ sampleInterval: 2, value: 120 }],
                                alias: 'workerDurationP95',
                                series: [
                                    {
                                        data: [{ sampleInterval: 2, value: 120 }],
                                        time: '2026-08-01T00:00:00Z',
                                    },
                                ],
                            },
                            {
                                aggregates: [{ sampleInterval: 2, value: 50 }],
                                alias: 'workerInvocations',
                                series: [
                                    {
                                        data: [{ sampleInterval: 2, value: 50 }],
                                        time: '2026-08-01T00:00:00Z',
                                    },
                                ],
                            },
                        ],
                        run: { status: 'COMPLETED' },
                    },
                })
            },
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

        const result = await insight.metrics({
            metrics: ['workerDurationP95', 'workerInvocations'],
            time,
        })

        expect(result.aggregate).toEqual({
            workerDurationP95: 120,
            workerInvocations: 50,
        })
        expect(result.rows?.[0]?.values).toEqual({
            workerDurationP95: 120,
            workerInvocations: 50,
        })
        expect(result.meta.quality).toMatchObject({
            approximate: true,
            sampled: true,
            sampleRate: 0.5,
        })
    })

    it('coalesces compatible Workers metric calculations and splits their results', async () => {
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            async (_input, init) => {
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
            },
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

        const [invocations, duration] = await Promise.all([
            insight.metrics({
                metrics: ['workerInvocations'],
                projection: 'aggregate',
                time,
            }),
            insight.metrics({
                metrics: ['workerDurationP95'],
                projection: 'aggregate',
                time,
            }),
        ])

        expect(fetcher).toHaveBeenCalledOnce()
        expect(invocations.aggregate).toEqual({ workerInvocations: 50 })
        expect(invocations.meta.quality?.sampleRate).toBe(0.5)
        expect(duration.aggregate).toEqual({ workerDurationP95: 120 })
        expect(duration.meta.quality?.sampleRate).toBe(0.25)
    })

    it('maps canonical grains to Workers telemetry bucket counts for rows-only queries', async () => {
        const bodies: Record<string, unknown>[] = []
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            async (_input, init) => {
                const body = requestBody(init?.body)
                bodies.push(body)
                return Response.json({
                    result: {
                        calculations: [{ alias: 'workerInvocations', series: [] }],
                        run: { status: 'COMPLETED' },
                    },
                })
            },
        )
        const source = cloudflareWorkersObservability({
            accountId: 'account',
            apiToken: 'token',
            fetch: fetcher,
        }).adapters.workersMetrics
        const cases = [
            ['minute', '2026-08-02T00:00:00.000Z', 1440],
            ['hour', '2026-08-02T00:00:00.000Z', 24],
            ['day', '2026-08-02T00:00:00.000Z', 1],
            ['week', '2026-08-15T00:00:00.000Z', 2],
        ] as const

        await Promise.all(
            cases.map(([grain, to]) =>
                Promise.resolve(
                    source.execute(
                        source.contract.normalize(
                            {
                                metrics: ['workerInvocations'],
                                projection: 'rows',
                                time: { from: time.from, grain, to },
                            },
                            [source],
                        ),
                        {
                            adapter: 'cloudflare-workers-observability.workersMetrics',
                            provider: 'cloudflare-workers-observability',
                            now,
                            scope: 'default',
                        },
                    ),
                ),
            ),
        )
        await source.execute(
            source.contract.normalize(
                {
                    metrics: ['workerInvocations'],
                    projection: 'aggregate',
                    time,
                },
                [source],
            ),
            {
                adapter: 'cloudflare-workers-observability.workersMetrics',
                provider: 'cloudflare-workers-observability',
                now,
                scope: 'default',
            },
        )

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
    })

    it('keeps Analytics Engine aggregate independent from limited grouped rows', async () => {
        const statements: string[] = []
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            async (_input, init) => {
                if (typeof init?.body !== 'string') throw new TypeError('Expected SQL request body')
                statements.push(init.body)
                return init.body.includes('GROUP BY time')
                    ? Response.json({
                          data: [
                              {
                                  events: 2,
                                  sampleInterval: 1,
                                  time: '2026-08-01T00:00:00.000Z',
                              },
                          ],
                      })
                    : Response.json({ data: [{ events: 10, sampleInterval: 1 }] })
            },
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

        const result = await insight.metrics({
            limit: 1,
            metrics: ['events'],
            projection: 'both',
            time,
        })

        expect(result.aggregate).toEqual({ events: 10 })
        expect(result.rows).toEqual([{ time: '2026-08-01T00:00:00.000Z', values: { events: 2 } }])
        expect(statements).toEqual(
            expect.arrayContaining([
                expect.stringContaining('SELECT SUM(_sample_interval)'),
                expect.stringContaining('GROUP BY time ORDER BY time ASC LIMIT 1'),
            ]),
        )
        expect(fetcher).toHaveBeenCalledTimes(2)
    })

    it('translates the Analytics Engine name equality filter before SQL execution', async () => {
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            async (_input, init) => {
                expect(init?.body).toContain("blob1 = 'deploy\\'s'")
                return Response.json({
                    data: [
                        {
                            events: 2,
                            sampleInterval: 1,
                            time: '2026-08-01T00:00:00.000Z',
                        },
                    ],
                })
            },
        )
        const provider = cloudflareAnalyticsEngine({
            accountId: 'account',
            apiToken: 'token',
            dataset: 'events',
            fetch: fetcher,
        })
        const source = provider.adapters.analyticsEngine
        const client = createInsight({ now, providers: [provider] })

        await expect(
            client.metrics({
                metrics: ['events'],
                time,
                // @ts-expect-error Analytics Engine advertises equality only
                where: { name: { ne: 'deploy' } },
            }),
        ).rejects.toThrow('does not support operator "ne"')
        expect(fetcher).not.toHaveBeenCalled()

        const result = await source.execute(
            source.contract.normalize(
                {
                    metrics: ['events'],
                    projection: 'aggregate',
                    time,
                    where: { name: "deploy's" },
                },
                [source],
            ),
            {
                adapter: 'cloudflare-analytics-engine.analyticsEngine',
                provider: provider.id,
                now,
                scope: 'default',
            },
        )
        expect(result.data.aggregate).toEqual({ events: 2 })
        expect(fetcher).toHaveBeenCalledOnce()
    })

    it('keeps Analytics Engine event and query capabilities independent', () => {
        const writeDataPoint =
            vi.fn<(point: { blobs?: string[]; doubles?: number[]; indexes?: string[] }) => void>()
        const provider = cloudflareAnalyticsEngine({ binding: { writeDataPoint } })
        expect(provider.events).toBeDefined()
        expect(Object.hasOwn(provider.adapters, 'analyticsEngine')).toBe(false)
        expect(new ProviderError('cloudflare', 'Unavailable', { status: 503 })).toMatchObject({
            code: 'PROVIDER_ERROR',
            provider: 'cloudflare',
            retryable: true,
            status: 503,
        })
    })

    it('writes Analytics Engine events within the binding limits', async () => {
        const writeDataPoint =
            vi.fn<(point: { blobs?: string[]; doubles?: number[]; indexes?: string[] }) => void>()
        const insight = createInsight({
            events: { deploy: v.object({ version: v.string() }) },
            now,
            providers: [cloudflareAnalyticsEngine({ binding: { writeDataPoint } })],
        })

        await insight.track('deploy', { version: '1.0.0' })
        await expect(
            insight.track('deploy', { version: 'x'.repeat(17 * 1024) }),
        ).rejects.toMatchObject({ code: 'INVALID_EVENT' })

        expect(writeDataPoint).toHaveBeenCalledOnce()
        expect(writeDataPoint).toHaveBeenCalledWith({
            blobs: ['deploy', '{"version":"1.0.0"}', 'server'],
            indexes: ['name:deploy'],
        })
    })

    it('reads Analytics Engine SQL times as UTC and rejects ranges beyond retention', async () => {
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            async (_input, init) =>
                // The SQL API formats times without a zone and returns no aggregate row when no
                // data point matches.
                Response.json({
                    data: (typeof init?.body === 'string' ? init.body : '').includes(
                        'GROUP BY time',
                    )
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

        const result = await insight.metrics({
            metrics: ['events'],
            projection: 'both',
            time: { ...time, grain: 'day' },
        })
        expect(result.aggregate).toEqual({ events: 0 })
        expect(result.rows).toEqual([{ time: '2026-08-01T00:00:00.000Z', values: { events: 3 } }])

        fetcher.mockClear()
        await expect(
            insight.metrics({
                metrics: ['events'],
                time: { from: '2026-04-01T00:00:00Z', to: '2026-04-02T00:00:00Z' },
            }),
        ).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' })
        expect(fetcher).not.toHaveBeenCalled()
    })

    it('maps Workers log levels to canonical severities in both directions', async () => {
        const bodies: Record<string, unknown>[] = []
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            async (_input, init) => {
                bodies.push(requestBody(init?.body))
                return Response.json({
                    result: {
                        events: {
                            events: [
                                workersEvent('log', 'log', 4),
                                workersEvent('warning', 'WARNING', 3),
                                workersEvent('critical', 'critical', 2),
                                workersEvent('custom', 'verbose', 1),
                            ],
                        },
                        run: { status: 'COMPLETED' },
                    },
                })
            },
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

        const result = await insight.logs({ time, where: { severity: { in: ['info', 'warn'] } } })

        expectTelemetryFilters(recordBody(bodies[0]?.parameters).filters, [
            ['$metadata.level', 'in', 'string', 'info,log,warn,warning'],
        ])
        expect(
            result.logs.map(({ id, severity, severityText }) => ({ id, severity, severityText })),
        ).toEqual([
            { id: 'log', severity: 'info', severityText: 'log' },
            { id: 'warning', severity: 'warn', severityText: 'WARNING' },
            { id: 'critical', severity: 'fatal', severityText: 'critical' },
            { id: 'custom', severityText: 'verbose' },
        ])
    })

    it('rolls Web Analytics days up into week buckets', async () => {
        const fetcher = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            async (_input, init) => {
                const body = requestBody(init?.body)
                expect(body.query).toContain('time: date')

                return Response.json({
                    data: {
                        viewer: {
                            accounts: [
                                {
                                    rows: [
                                        webDay('2026-08-03', 2),
                                        webDay('2026-08-09', 3),
                                        webDay('2026-08-10', 4),
                                    ],
                                },
                            ],
                        },
                    },
                })
            },
        )
        const insight = createInsight({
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

        const result = await insight.metrics({
            metrics: ['pageViews', 'visits'],
            projection: 'rows',
            time: { from: '2026-08-03T00:00:00Z', grain: 'week', to: '2026-08-17T00:00:00Z' },
        })

        expect(result.rows).toEqual([
            { time: '2026-08-03T00:00:00.000Z', values: { pageViews: 5, visits: 3 } },
            { time: '2026-08-10T00:00:00.000Z', values: { pageViews: 4, visits: 3 } },
        ])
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

type TelemetryFilterFixture = readonly [
    key: string,
    operation: string,
    type: string,
    value?: unknown,
]

const expectTelemetryFilters = (
    actual: unknown,
    fixtures: readonly TelemetryFilterFixture[],
): void => {
    expect(actual).toEqual(
        expect.arrayContaining(
            fixtures.map((fixture) => {
                const [key, operation, type, value] = fixture
                return expect.objectContaining({
                    key,
                    kind: 'filter',
                    operation,
                    type,
                    ...(fixture.length === 4 ? { value } : {}),
                })
            }),
        ),
    )
}

/** A Workers Observability event at an hour of 2026-08-01. */
const workersEvent = (id: string, level: string, hour: number) => ({
    $metadata: { id, level },
    timestamp: Date.UTC(2026, 7, 1, hour),
})

/** A Web Analytics daily row with `count` page views and one fewer visit. */
const webDay = (date: string, count: number) => ({
    avg: { sampleInterval: 1 },
    count,
    dimensions: { time: date },
    sum: { visits: count - 1 },
})
