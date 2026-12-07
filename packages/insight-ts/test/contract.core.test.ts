/* oxlint-disable unicorn/consistent-function-scoping */

import { readFile } from 'node:fs/promises'

import { describe, expect, expectTypeOf, it, vi } from 'vitest'

import {
    createInsight,
    definePlugin,
    defineProvider,
    isInsightError,
    isProviderError,
    ProviderError,
    validateConfig,
    type InsightHooks,
    type ResolveRequest,
    type TimeRange,
} from '../src/core/index.ts'
import {
    formatDiagnostic,
    insightDiagnostics,
    warningDiagnostic,
} from '../src/diagnostics/index.ts'
import {
    defineMetricAdapter,
    type AdapterExecutionContext,
    type MetricAdapterOutput,
    type NormalizedMetricQuery,
} from '../src/metrics/index.ts'

const time = {
    from: '2026-08-01T00:00:00.000Z',
    to: '2026-08-02T00:00:00.000Z',
} as const satisfies TimeRange

/** The account an `account` equality filter selects. */
const accountOf = (query: NormalizedMetricQuery): string =>
    query.where && 'field' in query.where && typeof query.where.value === 'string'
        ? query.where.value
        : ''

type Execute = (
    query: NormalizedMetricQuery,
    context: AdapterExecutionContext,
) => MetricAdapterOutput | Promise<MetricAdapterOutput>

const usageProvider = (execute: Execute) =>
    defineProvider({
        adapters: {
            usage: defineMetricAdapter({
                dimensions: { account: { operators: ['eq'], type: 'string' } },
                execute,
                metrics: { spent: {} },
            }),
        },
        id: 'app',
    })

/** A one-adapter client whose `spent` Metric is filtered by account. */
const usage = (execute: Execute) => createInsight({ providers: [usageProvider(execute)] })

const spent = (account: string) => ({ select: { spent: true }, time, where: { account } }) as const

describe('query scheduling', () => {
    it('deduplicates exact concurrent queries', async () => {
        const execute = vi.fn<Execute>(() => ({ aggregate: { spent: 1 } }))
        const insight = usage(execute)

        const [first, second] = await Promise.all([
            insight.query(spent('acme')),
            insight.query(spent('acme')),
        ])

        expect(execute).toHaveBeenCalledOnce()
        expect(first.aggregate).toEqual(second.aggregate)
        expect(first.aggregate).not.toBe(second.aggregate)
    })

    it('cancels queued work before the scheduler flushes', async () => {
        const execute = vi.fn<Execute>(() => ({ aggregate: { spent: 1 } }))
        const insight = usage(execute)
        const controller = new AbortController()
        const reason = new Error('cancel queued query')

        const result = insight.query(spent('acme'), { signal: controller.signal })
        controller.abort(reason)

        await expect(result).rejects.toBe(reason)
        expect(execute).not.toHaveBeenCalled()

        const alreadyAborted = new AbortController()
        alreadyAborted.abort(reason)
        await expect(
            insight.query(spent('already-aborted'), { signal: alreadyAborted.signal }),
        ).rejects.toBe(reason)
        expect(execute).not.toHaveBeenCalled()
    })

    it('keeps shared in-flight work alive until its last caller aborts', async () => {
        const resolutions: ((value: MetricAdapterOutput) => void)[] = []
        const nativeSignals: AbortSignal[] = []
        const execute = vi.fn<Execute>(
            (_query, { signal }) =>
                new Promise<MetricAdapterOutput>((resolve, reject) => {
                    nativeSignals.push(signal!)
                    resolutions.push(resolve)
                    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
                }),
        )
        const insight = usage(execute)
        const firstController = new AbortController()
        const secondController = new AbortController()
        const firstReason = new Error('cancel first caller')
        const first = insight.query(spent('shared'), { signal: firstController.signal })
        await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce())
        const second = insight.query(spent('shared'), { signal: secondController.signal })

        firstController.abort(firstReason)

        await expect(first).rejects.toBe(firstReason)
        expect(nativeSignals[0]?.aborted).toBe(false)
        resolutions[0]!({ aggregate: { spent: 6 } })
        await expect(second).resolves.toMatchObject({ aggregate: { spent: 6 } })

        const thirdController = new AbortController()
        const fourthController = new AbortController()
        const thirdReason = new Error('cancel third caller')
        const fourthReason = new Error('cancel fourth caller')
        const third = insight.query(spent('abandoned'), { signal: thirdController.signal })
        const fourth = insight.query(spent('abandoned'), { signal: fourthController.signal })
        await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2))

        thirdController.abort(thirdReason)
        fourthController.abort(fourthReason)

        await expect(third).rejects.toBe(thirdReason)
        await expect(fourth).rejects.toBe(fourthReason)
        expect(nativeSignals[1]?.aborted).toBe(true)
    })

    it('applies one concurrency limit across queries', async () => {
        let active = 0
        let maximum = 0
        let release!: () => void
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        const execute = vi.fn<Execute>(async (query) => {
            active += 1
            maximum = Math.max(maximum, active)
            await gate
            active -= 1
            return { aggregate: { spent: accountOf(query).length } }
        })
        const insight = usage(execute)

        const results = Array.from({ length: 12 }, (_, index) =>
            insight.query(spent(`account-${index}`)),
        )
        await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(8))

        expect(maximum).toBe(8)
        release()
        await Promise.all(results)
        expect(execute).toHaveBeenCalledTimes(12)
        expect(maximum).toBe(8)
    })

    it('keeps failures from different scheduled queries independent', async () => {
        const failure = new Error('account unavailable')
        const insight = usage((query) => {
            if (accountOf(query) === 'broken') throw failure
            return { aggregate: { spent: accountOf(query).length } }
        })

        const [broken, working] = await Promise.allSettled([
            insight.query(spent('broken')),
            insight.query(spent('working')),
        ])

        expect(broken).toEqual({ reason: failure, status: 'rejected' })
        expect(working).toMatchObject({ status: 'fulfilled', value: { aggregate: { spent: 7 } } })
    })

    it('forwards an AbortSignal only when the caller supplies one', async () => {
        const signals: (AbortSignal | undefined)[] = []
        const insight = usage((_query, context) => {
            signals.push(context.signal)
            return { aggregate: { spent: 1 } }
        })

        await insight.query(spent('first'))
        await insight.query(spent('second'), { signal: new AbortController().signal })

        expect(signals[0]).toBeUndefined()
        expect(signals[1]).toBeInstanceOf(AbortSignal)
        expect(signals[1]?.aborted).toBe(false)
    })
})

describe('query results', () => {
    it('merges adapter quality into meta and stamps queriedAt from the client clock', async () => {
        const insight = createInsight({
            now: () => new Date('2026-08-02T00:00:00Z'),
            providers: [
                defineProvider({
                    adapters: {
                        usage: defineMetricAdapter({
                            execute: () => ({
                                aggregate: { spent: 7 },
                                meta: {
                                    freshness: { provisionalFrom: '2026-08-01T12:00:00.000Z' },
                                },
                                quality: { sampled: true, sampleRate: 0.5 },
                            }),
                            metrics: { spent: {} },
                        }),
                    },
                    id: 'app',
                }),
            ],
        })

        await expect(insight.query({ select: { spent: true }, time })).resolves.toEqual({
            aggregate: { spent: 7 },
            meta: {
                freshness: { provisionalFrom: '2026-08-01T12:00:00.000Z' },
                quality: { sampled: true, sampleRate: 0.5 },
                queriedAt: '2026-08-02T00:00:00.000Z',
            },
        })
    })

    it('returns Insight diagnostics as values with throw: false and rethrows other failures', async () => {
        const failure = new Error('adapter bug')
        const outage = new ProviderError('app', 'Upstream unavailable', {
            retryable: true,
            status: 503,
        })
        const insight = usage((query) => {
            if (accountOf(query) === 'bug') throw failure
            if (accountOf(query) === 'outage') throw outage
            return { aggregate: { spent: 3 } }
        })

        const success = await insight.query(spent('acme'), { throw: false })
        // @ts-expect-error invalid queries are rejected by the types too
        const invalid = await insight.query({ select: { spen: true }, time }, { throw: false })
        const unavailable = await insight.query(spent('outage'), { throw: false })

        expect(success).toEqual({
            data: { aggregate: { spent: 3 } },
            meta: { queriedAt: expect.any(String) },
            ok: true,
        })
        expect(invalid.ok).toBe(false)
        expect(!invalid.ok && isInsightError(invalid.error)).toBe(true)
        expect(!invalid.ok && invalid.error).toMatchObject({
            code: 'INSIGHT_Q2002',
            data: { metric: 'spen', suggestion: 'spent' },
            docs: 'https://insight.liria.me/errors#insight_q2002',
            fix: 'Did you mean "spent"?',
            message: 'Unsupported Metric: spen',
        })
        expect(unavailable).toEqual({ error: outage, ok: false })
        await expect(insight.query(spent('bug'), { throw: false })).rejects.toBe(failure)
    })
})

describe('diagnostics', () => {
    it('brands ProviderError as an Insight diagnostic with Provider failure data', () => {
        const error = new ProviderError('cloudflare', 'Rate limited', {
            providerCode: 'RATE',
            retryable: true,
            status: 429,
        })

        expect(error).toBeInstanceOf(ProviderError)
        expect(isProviderError(error)).toBe(true)
        expect(isInsightError(error)).toBe(true)
        expect(insightDiagnostics.is(error)).toBe(true)
        expect(insightDiagnostics.INSIGHT_P5002.is(error)).toBe(true)
        expect(insightDiagnostics.INSIGHT_P5001.is(error)).toBe(false)
        expect(error).toMatchObject({
            code: 'INSIGHT_P5002',
            data: { provider: 'cloudflare', providerCode: 'RATE', retryable: true, status: 429 },
            docs: 'https://insight.liria.me/errors#insight_p5002',
            provider: 'cloudflare',
            retryable: true,
            status: 429,
        })
        expect(new ProviderError('app', 'Denied', { retryable: false }).code).toBe('INSIGHT_P5001')
        expect(formatDiagnostic(error)).toContain(
            'see: https://insight.liria.me/errors#insight_p5002',
        )
    })

    it('documents every code under its own heading, which docs links target', async () => {
        const page = await readFile(
            new URL('../../../apps/docs/content/8.errors/00.index.md', import.meta.url),
            'utf8',
        )
        // Headings become anchors such as #insight_q2002, the fragment of each `docs` URL.
        const headings = [...page.matchAll(/^### (INSIGHT_[A-Z]\d{4})$/gm)].map(([, code]) => code)

        expect(new Set(headings)).toEqual(new Set(Object.keys(insightDiagnostics)))
        expect(headings).toHaveLength(Object.keys(insightDiagnostics).length)
    })

    it('does not treat warnings or foreign errors as thrown Insight errors', () => {
        expect(isInsightError(insightDiagnostics.INSIGHT_W6001({ message: 'sampled' }))).toBe(false)
        expect(isInsightError(new Error('INSIGHT_Q2001'))).toBe(false)
        expect(isProviderError(insightDiagnostics.INSIGHT_C1001({ message: 'missing' }))).toBe(
            false,
        )
    })
})

describe('configuration', () => {
    const adapter = (value: number) =>
        defineMetricAdapter({
            execute: () => ({ aggregate: { requests: value } }),
            metrics: { requests: {} },
        })

    it('selects named Scopes and rejects unknown Scope names', async () => {
        const provider = (value: number) =>
            defineProvider({ adapters: { traffic: adapter(value) }, id: 'traffic' })
        const insight = createInsight({
            scopes: { production: [provider(10)], staging: provider(1) },
        })

        const production = await insight.scopes.production.query({
            select: { requests: true },
            time,
        })
        const staging = await insight.scopes.staging.query({ select: { requests: true }, time })

        expect(production.aggregate.requests).toBe(10)
        expect(staging.aggregate.requests).toBe(1)
        expect(
            // @ts-expect-error Scope names are inferred from configuration
            () => insight.scopes.provider,
        ).toThrow(
            expect.objectContaining({
                code: 'INSIGHT_C1003',
                fix: 'Use a configured Scope: "production", "staging".',
            }),
        )
    })

    it('rejects ambiguous Metric ownership and malformed configuration at construction', () => {
        const app = defineProvider({ adapters: { first: adapter(1) }, id: 'app' })
        const plugin = definePlugin({ name: 'probe', setup: () => ({}) })
        const invalid: [unknown, string][] = [
            [
                {
                    providers: [
                        defineProvider({ adapters: { first: adapter(1) }, id: 'first' }),
                        defineProvider({ adapters: { second: adapter(2) }, id: 'second' }),
                    ],
                },
                'INSIGHT_C1004',
            ],
            [{}, 'INSIGHT_C1002'],
            [{ providers: [], scopes: {} }, 'INSIGHT_C1002'],
            [{ scopes: {} }, 'INSIGHT_C1002'],
            [{ scopes: { Production: [app] } }, 'INSIGHT_C1002'],
            [
                { providers: [defineProvider({ adapters: { first: adapter(1) }, id: 'App' })] },
                'INSIGHT_C1002',
            ],
            [{ providers: [app, defineProvider({ adapters: {}, id: 'app' })] }, 'INSIGHT_C1002'],
            [{ providers: [{ adapters: { first: {} }, id: 'app' }] }, 'INSIGHT_C1002'],
            [{ plugins: [plugin, plugin], providers: [app] }, 'INSIGHT_C1002'],
            [
                { plugins: [{ name: 'query', setup: () => ({}) }], providers: [app] },
                'INSIGHT_C1002',
            ],
            [{ hooks: { beforeFetch() {} }, providers: [app] }, 'INSIGHT_C1002'],
            [{ hooks: { afterQuery: 'log' }, providers: [app] }, 'INSIGHT_C1002'],
        ]
        for (const [options, code] of invalid) {
            // Each configuration is invalid for JavaScript callers the types would reject.
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion
            expect(() => createInsight(options as never)).toThrow(expect.objectContaining({ code }))
        }
        expect(() => createInsight({ providers: [] })).not.toThrow()
    })

    it('validates configuration without I/O and reports every problem at once', () => {
        const execute = vi.fn<Execute>(() => ({ aggregate: { spent: 1 } }))
        const credentialed = defineProvider({
            ...usageProvider(execute),
            validate: () => [insightDiagnostics.INSIGHT_C1001({ message: 'app needs a token' })],
        })

        const standalone = validateConfig({
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion
            plugins: [{ name: 'Bad', setup: () => ({}) }] as never,
            scopes: { Production: [credentialed], staging: [credentialed] },
        })
        const insight = createInsight({ providers: [credentialed] })

        expect(standalone.ok).toBe(false)
        expect(!standalone.ok && standalone.diagnostics.map(({ code }) => code)).toEqual([
            'INSIGHT_C1002',
            'INSIGHT_C1002',
            'INSIGHT_C1001',
        ])
        expect(insight.validateConfig()).toEqual({
            diagnostics: [expect.objectContaining({ code: 'INSIGHT_C1001' })],
            ok: false,
        })
        expect(validateConfig({ providers: [usageProvider(execute)] })).toEqual({ ok: true })
        expect(execute).not.toHaveBeenCalled()
    })
})

describe('plugins', () => {
    const managedProvider = (execute: Execute) =>
        defineProvider({
            adapters: {
                direct: defineMetricAdapter({
                    execute: () => ({ aggregate: { direct: 1 } }),
                    metrics: { direct: {} },
                }),
                managed: defineMetricAdapter({ execute, metrics: { managed: {} } }),
            },
            id: 'mixed',
        })

    it('serves auto and history queries through one plugin and exposes its controller', async () => {
        const execute = vi.fn<Execute>(() => ({ aggregate: { managed: 2 } }))
        const requests: ResolveRequest['source'][] = []
        const store = definePlugin({
            name: 'store',
            setup(context) {
                const managed = context.adapters.find(({ key }) => key === 'managed')!
                context.serve(managed, async (query, request) => {
                    requests.push(request.source)
                    // Two identical executions share one Provider request.
                    const [result] = await Promise.all([
                        context.execute(managed, query, request),
                        context.execute(managed, query, request),
                    ])
                    return { ...result, quality: { source: 'history' } }
                })
                return {
                    controller: { ready: true as const },
                    describe: () => ({ adapters: [managed.id] }),
                }
            },
        })
        const insight = createInsight({ plugins: [store], providers: [managedProvider(execute)] })

        const managed = await insight.query({ select: { managed: true }, time })
        const stored = await insight.query({ select: { managed: true }, source: 'history', time })
        const live = await insight.query({ select: { managed: true }, source: 'live', time })

        expect(requests).toEqual(['auto', 'history'])
        expect(execute).toHaveBeenCalledTimes(3)
        expect(managed).toMatchObject({ meta: { quality: { source: 'history' } } })
        expect(stored).toMatchObject({ aggregate: { managed: 2 } })
        expect(live.meta).not.toHaveProperty('quality')
        await expect(
            insight.query({ select: { direct: true }, source: 'history', time }),
        ).rejects.toMatchObject({ code: 'INSIGHT_H4002' })
        expectTypeOf(insight.store).toEqualTypeOf<{ ready: true }>()
        expect(insight.store).toEqual({ ready: true })
        expect(insight.describe().plugins).toEqual({ store: { adapters: ['mixed.managed'] } })
    })

    it('rejects a second resolver for an adapter and serve after setup', () => {
        let late: (() => void) | undefined
        const serving = (name: string) =>
            definePlugin({
                name,
                setup(context) {
                    const adapter = context.adapters[0]!
                    context.serve(adapter, () => Promise.reject(new Error('unused')))
                    late = () => context.serve(adapter, () => Promise.reject(new Error('late')))
                    return {}
                },
            })
        const provider = managedProvider(() => ({ aggregate: { managed: 1 } }))

        expect(() =>
            createInsight({
                plugins: [serving('first'), serving('second')],
                providers: [provider],
            }),
        ).toThrow(expect.objectContaining({ code: 'INSIGHT_C1002' }))
        createInsight({ plugins: [serving('only')], providers: [provider] })
        expect(() => late?.()).toThrow(expect.objectContaining({ code: 'INSIGHT_C1002' }))
    })
})

describe('hooks', () => {
    const now = () => new Date('2026-08-03T00:00:00Z')
    const sampled: Execute = () => ({
        aggregate: { spent: 1 },
        quality: { warnings: [{ code: 'INSIGHT_W6001', message: 'Sampled' }] },
    })

    it('observes each query once, plugins first, with the same validated query object', async () => {
        const calls: string[] = []
        const queries = new Set<NormalizedMetricQuery>()
        const recorder = (prefix: string): InsightHooks => ({
            afterAdapter: (event) => calls.push(`${prefix}:afterAdapter:${event.requests}`),
            afterQuery: (event) => {
                queries.add(event.query)
                calls.push(`${prefix}:afterQuery`)
            },
            beforeAdapter: (event) =>
                calls.push(`${prefix}:beforeAdapter:${event.execution.adapter}`),
            beforeQuery: (event) => {
                queries.add(event.query)
                calls.push(
                    `${prefix}:beforeQuery:${event.source}:${event.compare ? 'compare' : ''}`,
                )
            },
            onWarning: (event) => calls.push(`${prefix}:onWarning:${event.warning.code}`),
        })
        const insight = createInsight({
            hooks: recorder('options'),
            now,
            plugins: [
                definePlugin({ name: 'observer', setup: () => ({ hooks: recorder('plugin') }) }),
            ],
            providers: [usageProvider(sampled)],
        })

        await insight.query({ ...spent('acme'), compare: 'previous_period' })

        expect(queries.size).toBe(1)
        expect(calls).toEqual([
            'plugin:beforeQuery:auto:compare',
            'options:beforeQuery:auto:compare',
            'plugin:beforeAdapter:app.usage',
            'options:beforeAdapter:app.usage',
            'plugin:beforeAdapter:app.usage',
            'options:beforeAdapter:app.usage',
            'plugin:afterAdapter:1',
            'options:afterAdapter:1',
            'plugin:afterAdapter:1',
            'options:afterAdapter:1',
            'plugin:onWarning:INSIGHT_W6001',
            'options:onWarning:INSIGHT_W6001',
            'plugin:afterQuery',
            'options:afterQuery',
        ])
    })

    it('reports a shared execution once with the number of requests it served', async () => {
        const afterAdapter = vi.fn<NonNullable<InsightHooks['afterAdapter']>>()
        const beforeAdapter = vi.fn<NonNullable<InsightHooks['beforeAdapter']>>()
        const insight = createInsight({
            hooks: { afterAdapter, beforeAdapter },
            providers: [usageProvider(() => ({ aggregate: { spent: 1 } }))],
        })

        await Promise.all([insight.query(spent('acme')), insight.query(spent('acme'))])

        expect(beforeAdapter).toHaveBeenCalledOnce()
        expect(beforeAdapter.mock.calls[0]?.[0]).toMatchObject({ batchSize: 1 })
        expect(afterAdapter).toHaveBeenCalledOnce()
        expect(afterAdapter.mock.calls[0]?.[0]).toMatchObject({
            execution: beforeAdapter.mock.calls[0]?.[0].execution,
            requests: 2,
            result: { data: { aggregate: { spent: 1 } } },
        })
    })

    it('reports validation and Provider failures to onError, and only before-hook exceptions fail the query', async () => {
        const onError = vi.fn<NonNullable<InsightHooks['onError']>>()
        const failure = new Error('down')
        const insight = createInsight({
            hooks: { onError },
            providers: [
                usageProvider((query) => {
                    if (accountOf(query) === 'down') throw failure
                    return { aggregate: { spent: 1 } }
                }),
            ],
        })
        const hookFailure = new Error('hook failed')
        const throwing = () => {
            throw hookFailure
        }
        const observed = createInsight({
            hooks: { afterAdapter: throwing, afterQuery: throwing, onError: throwing },
            providers: [usageProvider(() => ({ aggregate: { spent: 1 } }))],
        })
        const guarded = createInsight({
            hooks: { beforeQuery: throwing },
            providers: [usageProvider(() => ({ aggregate: { spent: 1 } }))],
        })
        const reportError = vi.fn<(error: unknown) => void>()
        vi.stubGlobal('reportError', reportError)

        try {
            // @ts-expect-error invalid queries are rejected by the types too
            await expect(insight.query({ select: { missing: true }, time })).rejects.toMatchObject({
                code: 'INSIGHT_Q2002',
            })
            await expect(insight.query(spent('down'))).rejects.toBe(failure)
            await expect(observed.query(spent('acme'))).resolves.toMatchObject({
                aggregate: { spent: 1 },
            })
            await expect(observed.query(spent('acme'), { throw: false })).resolves.toMatchObject({
                ok: true,
            })
            await expect(guarded.query(spent('acme'))).rejects.toBe(hookFailure)
        } finally {
            vi.unstubAllGlobals()
        }

        // Each observed query reports its `afterAdapter` and `afterQuery` exceptions.
        expect(reportError).toHaveBeenCalledTimes(4)
        expect(reportError).toHaveBeenCalledWith(hookFailure)
        expect(onError).toHaveBeenCalledTimes(2)
        expect(onError.mock.calls[0]?.[0]).toEqual({
            error: expect.objectContaining({ code: 'INSIGHT_Q2002' }),
            scope: 'default',
        })
        expect(onError.mock.calls[1]?.[0]).toMatchObject({
            adapter: 'app.usage',
            error: failure,
            provider: 'app',
            scope: 'default',
            source: 'auto',
        })
    })
})

describe('client description', () => {
    it('describes Scopes, adapters, Metrics, and dimensions as JSON without I/O', () => {
        const execute = vi.fn<Execute>(() => ({ aggregate: { spent: 1 } }))
        const insight = createInsight({
            providers: [
                defineProvider({
                    adapters: {
                        usage: defineMetricAdapter({
                            dimensions: {
                                account: {
                                    description: 'The billing account',
                                    operators: ['eq', 'in'],
                                    type: 'string',
                                },
                                region: 'string',
                            },
                            execute,
                            metrics: {
                                cost: {
                                    aggregation: {
                                        denominator: 'units',
                                        kind: 'ratio',
                                        numerator: 'spent',
                                    },
                                },
                                spent: {
                                    aggregation: 'sum',
                                    description: 'Spend in cents',
                                    sortable: true,
                                    unit: 'cent',
                                },
                                units: { aggregation: 'sum' },
                            },
                        }),
                    },
                    id: 'app',
                }),
            ],
        })

        const description = insight.describe()

        expect(JSON.parse(JSON.stringify(description))).toEqual(description)
        expect(description).toEqual({
            plugins: {},
            scopes: {
                default: {
                    adapters: {
                        'app.usage': {
                            dimensions: {
                                account: {
                                    description: 'The billing account',
                                    nullable: false,
                                    operators: ['eq', 'in'],
                                    type: 'string',
                                },
                                region: {
                                    nullable: false,
                                    operators: expect.any(Array),
                                    type: 'string',
                                },
                            },
                            history: {
                                dimensions: [],
                                grains: ['day'],
                                metrics: ['cost', 'spent', 'units'],
                                timezone: 'UTC',
                            },
                            metrics: {
                                cost: {
                                    aggregation: {
                                        denominator: 'units',
                                        kind: 'ratio',
                                        numerator: 'spent',
                                    },
                                },
                                spent: {
                                    aggregation: 'sum',
                                    description: 'Spend in cents',
                                    sortable: true,
                                    unit: 'cent',
                                },
                                units: { aggregation: 'sum' },
                            },
                            provider: 'app',
                        },
                    },
                },
            },
        })
        expect(execute).not.toHaveBeenCalled()
    })
})

describe('audit regressions', () => {
    const grouped = (execute: Execute, sortable?: boolean) =>
        createInsight({
            providers: [
                defineProvider({
                    adapters: {
                        usage: defineMetricAdapter({
                            dimensions: { account: { operators: ['eq', 'ne'], type: 'string' } },
                            execute,
                            metrics: {
                                spent: sortable === undefined ? {} : { sortable },
                                units: {},
                            },
                        }),
                    },
                    id: 'app',
                }),
            ],
        })

    it('rejects non-value filters and prototype names without reaching the adapter', async () => {
        const execute = vi.fn<Execute>(() => ({ aggregate: { spent: 1 } }))
        const insight = grouped(execute)

        await Promise.all([
            expect(
                // @ts-expect-error a RegExp is not a dimension value
                insight.query({ select: { spent: true }, time, where: { account: /a/ } }),
            ).rejects.toMatchObject({ code: 'INSIGHT_Q2001' }),
            expect(
                // @ts-expect-error a field condition needs an operator
                insight.query({ select: { spent: true }, time, where: { account: {} } }),
            ).rejects.toMatchObject({ code: 'INSIGHT_Q2001' }),
            expect(
                // @ts-expect-error prototype members are not Metrics
                insight.query({ select: { toString: true }, time }),
            ).rejects.toMatchObject({ code: 'INSIGHT_Q2002' }),
            expect(
                // @ts-expect-error prototype members are not dimensions
                insight.query({ select: { spent: true }, time, where: { constructor: 'x' } }),
            ).rejects.toMatchObject({ code: 'INSIGHT_Q2003' }),
        ])
        expect(execute).not.toHaveBeenCalled()

        await insight.query({
            select: { spent: true },
            time,
            where: { OR: [{ account: 'a' }, { account: { ne: 'b' } }] },
        })
        expect(execute.mock.calls[0]?.[0].where).toEqual({
            filters: [
                { field: 'account', operator: 'eq', value: 'a' },
                { field: 'account', operator: 'ne', value: 'b' },
            ],
            operator: 'or',
        })
    })

    it('refuses to order by a Metric the adapter declares not sortable', async () => {
        const execute = vi.fn<Execute>(() => ({ aggregate: { spent: 1, units: 1 }, rows: [] }))
        const insight = grouped(execute, false)

        await expect(
            insight.query({
                groupBy: { account: true },
                orderBy: { spent: 'desc' },
                select: { spent: true },
                time,
            }),
        ).rejects.toMatchObject({ code: 'INSIGHT_Q2004' })
        await insight.query({
            groupBy: { account: true },
            orderBy: { units: 'desc' },
            select: { spent: true, units: true },
            time,
        })
        expect(execute).toHaveBeenCalledOnce()
    })

    it('gives each caller of a shared execution its own copy of the result', async () => {
        // structuredClone would throw on a function a JavaScript adapter adds; sharing must not.
        const meta = { cursor: () => 'next', temporal: { bucketTimezone: 'UTC' } }
        const execute = vi.fn<Execute>(() => ({
            aggregate: { spent: 2, units: 1 },
            meta,
            rows: [{ dimensions: { account: 'acme' }, metrics: { spent: 2, units: 1 } }],
        }))
        const insight = grouped(execute)
        const query = {
            groupBy: { account: true },
            select: { spent: true, units: true },
            time,
        } as const

        const [first, second] = await Promise.all([insight.query(query), insight.query(query)])

        expect(execute).toHaveBeenCalledOnce()
        expect(second).toEqual(first)
        expect(second.rows[0]).not.toBe(first.rows[0])
        expect(second.rows[0]?.metrics).not.toBe(first.rows[0]?.metrics)
        expect(second.meta).not.toBe(first.meta)
    })

    it('recognizes errors and warnings from another copy of the package', () => {
        const foreign = Object.defineProperties(new Error('Unavailable'), {
            code: { value: 'INSIGHT_P5002' },
            retryable: { value: true },
            [Symbol.for('insight-ts.ProviderError')]: { value: true },
        })
        expect(isProviderError(foreign)).toBe(true)
        expect(isInsightError(foreign)).toBe(true)
        expect(isProviderError(new Error('plain'))).toBe(false)

        const builtIn = warningDiagnostic({ code: 'INSIGHT_W6001', message: 'Sampled' })
        expect(insightDiagnostics.INSIGHT_W6001.is(builtIn)).toBe(true)
        expect(builtIn).toMatchObject({ code: 'INSIGHT_W6001', fix: expect.any(String) })
        const custom = warningDiagnostic({ code: 'APP_W1', message: 'Custom' })
        expect(insightDiagnostics.is(custom)).toBe(false)
        expect(custom).toMatchObject({ code: 'APP_W1', message: 'Custom' })
    })

    it('drains queued queries without stack overflow when execute throws synchronously', async () => {
        const execute = vi.fn<Execute>(() => {
            throw new Error('sync boom')
        })
        const insight = grouped(execute)
        const results = await Promise.allSettled(
            Array.from({ length: 30 }, (_, index) =>
                insight.query({
                    select: { spent: true },
                    time: {
                        from: new Date(Date.UTC(2026, 7, 1, 0, index)).toISOString(),
                        to: new Date(Date.UTC(2026, 7, 1, 0, index + 1)).toISOString(),
                    },
                }),
            ),
        )
        expect(execute).toHaveBeenCalledTimes(30)
        expect(results.every((r) => r.status === 'rejected')).toBe(true)
    })
})
