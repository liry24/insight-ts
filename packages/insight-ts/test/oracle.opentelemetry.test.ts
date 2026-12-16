/*
The OpenTelemetry plugin owns trace span parenting, deduplication attributes, error recording,
and active trace context extraction without leaking query values or mixing request contexts.

```ts
createInsight({ plugins: [otelPlugin({ tracer })], scopes })
```

Naive implementations start execution spans under whichever ambient context is active when the
scheduler flushes, leave execution spans open when queries abort, expose filter literals on span
attributes, or accept invalid span contexts in `activeTraceContext()`.

The mechanism pairs a clean span state-machine expectation over enumerated OTel histories with a
recording Tracer driver implementing full OpenTelemetry `Span`/`Tracer` interfaces without type casts.

Laws:
- For every query trace scenario (`basic`, `deduplicated`, `adapter-failure`, `validation-failure`,
  `abort-under-foreign-context`, `history-no-execution`, `active-trace-context`), `otelPlugin`
  parents executions only to their own query, never leaks filter values or timestamps, records
  dedup counts and failures on both spans, closes orphan executions on abort, emits short validation
  error spans, and reads valid span contexts only.

How the oracle knows: models specify the exact expected projected span DAG and trace context for
each scenario from the scenario specification alone.

Limits: uses a lightweight structural `Tracer` rather than exporting over OTLP gRPC/HTTP.
*/

import {
    context,
    SpanKind,
    SpanStatusCode,
    trace,
    TraceFlags,
    type Attributes,
    type Context,
    type Span,
    type SpanContext,
    type SpanOptions,
    type Tracer,
} from '@opentelemetry/api'
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import { vi } from 'vitest'

import { createInsight, definePlugin, defineProvider } from '../src/core/index.ts'
import { activeTraceContext, otelPlugin } from '../src/integrations/opentelemetry/index.ts'
import { defineMetricAdapter, type MetricAdapterOutput } from '../src/metrics/index.ts'

const otelAuthority = 'docs/architecture.md § Architecture boundaries and public contract'

type OtelScenario =
    | 'basic-query-no-value-leak'
    | 'deduplicated-execution-counts'
    | 'adapter-failure-and-validation-failure'
    | 'abort-under-foreign-active-context'
    | 'history-answer-has-no-execution-span'
    | 'active-trace-context-validity'

interface SpanSnapshot {
    readonly attributes: Readonly<Record<string, unknown>>
    readonly ended: number
    readonly exceptions: readonly string[]
    readonly kind?: number | undefined
    readonly name: string
    readonly parentIndex?: number | undefined
    readonly statusCode?: number | undefined
    readonly statusMessage?: string | undefined
}

const createRecordingTracer = () => {
    const indexBySpan = new WeakMap<Span, number>()
    const stateList: {
        attributes: Record<string, unknown>
        ended: number
        exceptions: string[]
        kind?: number | undefined
        name: string
        parentIndex?: number | undefined
        statusCode?: number | undefined
        statusMessage?: string | undefined
    }[] = []

    const startSpan = (name: string, options: SpanOptions = {}, parentContext?: Context): Span => {
        const parentSpan = parentContext ? trace.getSpan(parentContext) : undefined
        const parentIndex = parentSpan ? indexBySpan.get(parentSpan) : undefined
        const idx = stateList.length
        const entry = {
            attributes: { ...options.attributes },
            ended: 0,
            exceptions: [] as string[],
            kind: options.kind,
            name,
            parentIndex,
            statusCode: undefined as number | undefined,
            statusMessage: undefined as string | undefined,
        }
        stateList.push(entry)
        const spanCtx: SpanContext = {
            spanId: '00f067aa0ba902b7',
            traceFlags: TraceFlags.SAMPLED,
            traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        }
        const span: Span = {
            addEvent: () => span,
            addLink: () => span,
            addLinks: () => span,
            end: () => {
                entry.ended += 1
            },
            isRecording: () => true,
            recordException: (exc) => {
                entry.exceptions.push(
                    exc instanceof Error
                        ? exc.message
                        : typeof exc === 'string'
                          ? exc
                          : JSON.stringify(exc),
                )
            },
            setAttribute: (key, value) => {
                entry.attributes[key] = value
                return span
            },
            setAttributes: (attrs: Attributes) => {
                Object.assign(entry.attributes, attrs)
                return span
            },
            setStatus: (status) => {
                entry.statusCode = status.code
                entry.statusMessage = status.message
                return span
            },
            spanContext: () => spanCtx,
            updateName: () => span,
        }
        indexBySpan.set(span, idx)
        return span
    }

    const tracer: Tracer = {
        startActiveSpan: (
            name: string,
            optionsOrFn: SpanOptions | ((span: Span) => unknown),
            ctxOrFn?: Context | ((span: Span) => unknown),
            maybeFn?: (span: Span) => unknown,
        ) => {
            const fn =
                typeof optionsOrFn === 'function'
                    ? optionsOrFn
                    : typeof ctxOrFn === 'function'
                      ? ctxOrFn
                      : maybeFn!
            const opts = typeof optionsOrFn === 'function' ? {} : optionsOrFn
            const span = startSpan(name, opts)
            return fn(span)
        },
        startSpan,
    }

    return {
        read: (): readonly SpanSnapshot[] =>
            stateList.map((e) => ({
                attributes: { ...e.attributes },
                ended: e.ended,
                exceptions: [...e.exceptions],
                ...(e.kind !== undefined ? { kind: e.kind } : {}),
                name: e.name,
                ...(e.parentIndex !== undefined ? { parentIndex: e.parentIndex } : {}),
                ...(e.statusCode !== undefined ? { statusCode: e.statusCode } : {}),
                ...(e.statusMessage !== undefined ? { statusMessage: e.statusMessage } : {}),
            })),
        tracer,
    }
}

const makeOtelClient = (
    tracer: Tracer,
    execute: () => MetricAdapterOutput | Promise<MetricAdapterOutput>,
) =>
    createInsight({
        plugins: [otelPlugin({ tracer })],
        providers: [
            defineProvider({
                adapters: {
                    usage: defineMetricAdapter({
                        dimensions: { account: { operators: ['eq'], type: 'string' } },
                        execute,
                        metrics: { spent: {} },
                    }),
                },
                id: 'app',
            }),
        ],
    })

const sampleQuery = {
    select: { spent: true },
    time: { from: '2026-08-01T00:00:00Z', to: '2026-08-02T00:00:00Z' },
    where: { account: 'secret-account' },
} as const

oracleProperty({
    owns: ['src/integrations/opentelemetry/index.ts'],
    id: 'opentelemetry-span-hierarchy-and-trace-context',
    work: { ratio: 1 },
    law: {
        statement:
            'For every traced query outcome, otelPlugin records no filter values, parents each Provider execution strictly to its own query span, closes open execution spans on abort or failure, counts deduplicated requests, omits execution spans on History cache hits, and extracts only valid active trace contexts.',
        authority: otelAuthority,
        limits: 'Enumerates every execution and trace-context scenario against an in-memory OpenTelemetry Tracer.',
    },
    histories: {
        enumerated: [
            'basic-query-no-value-leak',
            'deduplicated-execution-counts',
            'adapter-failure-and-validation-failure',
            'abort-under-foreign-active-context',
            'history-answer-has-no-execution-span',
            'active-trace-context-validity',
        ] as const satisfies readonly OtelScenario[],
        states: [
            'basic-query-no-value-leak',
            'deduplicated-execution-counts',
            'adapter-failure-and-validation-failure',
            'abort-under-foreign-active-context',
            'history-answer-has-no-execution-span',
            'active-trace-context-validity',
        ],
    },
    model: (plan) => {
        switch (plan) {
            case 'basic-query-no-value-leak':
                return {
                    leakedSecretOrTime: false,
                    noController: true,
                    spans: [
                        {
                            attributes: {
                                'insight.adapter': 'app.usage',
                                'insight.provider': 'app',
                                'insight.rows.count': 1,
                                'insight.scope': 'default',
                                'insight.source': 'auto',
                            },
                            ended: 1,
                            exceptions: [],
                            name: 'insight.query',
                        },
                        {
                            attributes: {
                                'insight.adapter': 'app.usage',
                                'insight.provider': 'app',
                                'insight.request.count': 1,
                                'insight.scheduler.deduplicated.count': 0,
                                'insight.scheduler.flush.size': 1,
                                'insight.scope': 'default',
                            },
                            ended: 1,
                            exceptions: [],
                            kind: SpanKind.CLIENT,
                            name: 'insight.provider.execute',
                            parentIndex: 0,
                        },
                    ],
                    tracerArgs: [
                        ['insight-ts', undefined],
                        ['custom-otel', '2.0.0'],
                    ],
                }
            case 'deduplicated-execution-counts':
                return {
                    compareParentsMatch: true,
                    executionCounts: {
                        'insight.request.count': 2,
                        'insight.scheduler.deduplicated.count': 1,
                    },
                    executeSpans: 1,
                    querySpans: 2,
                }
            case 'adapter-failure-and-validation-failure':
                return {
                    adapterFailBothClosedWithError: true,
                    nonErrorSpan: {
                        exceptions: ['raw-failure'],
                        statusCode: SpanStatusCode.ERROR,
                        statusMessage: 'raw-failure',
                    },
                    validationSpan: {
                        attributes: { 'insight.scope': 'default' },
                        ended: 1,
                        exceptions: ['Unsupported Metric: missing'],
                        name: 'insight.query',
                        statusCode: SpanStatusCode.ERROR,
                        statusMessage: 'Unsupported Metric: missing',
                    },
                }
            case 'abort-under-foreign-active-context':
                return {
                    endedAfterRelease: [1, 1],
                    endedBeforeRelease: [1, 0],
                    parentIsQuerySpan: true,
                    queryAborted: true,
                }
            case 'history-answer-has-no-execution-span':
                return {
                    dataSourceAttr: 'history',
                    executeSpanCount: 0,
                    querySpanCount: 1,
                }
            case 'active-trace-context-validity':
            default:
                return {
                    activeSpanCtx: {
                        spanId: '3333333333333333',
                        traceId: '44444444444444444444444444444444',
                    },
                    inactive: undefined,
                    invalid: undefined,
                }
        }
    },
    driver: async (plan, observe) => {
        try {
            switch (plan) {
                case 'basic-query-no-value-leak': {
                    const { read, tracer } = createRecordingTracer()
                    const tracerCalls: [string, string | undefined][] = []
                    const getTracerSpy = vi
                        .spyOn(trace, 'getTracer')
                        .mockImplementation((name, version) => {
                            tracerCalls.push([name, version])
                            return tracer
                        })
                    try {
                        createInsight({
                            plugins: [otelPlugin()],
                            providers: [
                                defineProvider({
                                    adapters: {
                                        usage: defineMetricAdapter({
                                            execute: () => ({ aggregate: { spent: 1 } }),
                                            metrics: { spent: {} },
                                        }),
                                    },
                                    id: 'app',
                                }),
                            ],
                        })
                        createInsight({
                            plugins: [otelPlugin({ name: 'custom-otel', version: '2.0.0' })],
                            providers: [
                                defineProvider({
                                    adapters: {
                                        usage: defineMetricAdapter({
                                            execute: () => ({ aggregate: { spent: 1 } }),
                                            metrics: { spent: {} },
                                        }),
                                    },
                                    id: 'app',
                                }),
                            ],
                        })
                    } finally {
                        getTracerSpy.mockRestore()
                    }
                    const insight = makeOtelClient(tracer, () => ({
                        aggregate: { spent: 1 },
                        rows: [
                            { dimensions: { account: 'secret-account' }, metrics: { spent: 1 } },
                        ],
                    }))
                    await insight.query({ ...sampleQuery, groupBy: { account: true } })
                    const spans = read()
                    observe('outcome', {
                        leakedSecretOrTime: /secret-account|2026-08-0/.test(
                            JSON.stringify(spans.map((s) => s.attributes)),
                        ),
                        // @ts-expect-error otelPlugin exposes no controller on client
                        noController: insight.opentelemetry === undefined,
                        spans,
                        tracerArgs: tracerCalls,
                    })
                    break
                }
                case 'deduplicated-execution-counts': {
                    const { read, tracer } = createRecordingTracer()
                    const insight = makeOtelClient(tracer, () => ({ aggregate: { spent: 1 } }))
                    await Promise.all([insight.query(sampleQuery), insight.query(sampleQuery)])
                    const spans = read()
                    const execs = spans.filter((s) => s.name === 'insight.provider.execute')

                    const { read: readCmp, tracer: cmpTracer } = createRecordingTracer()
                    const cmpInsight = makeOtelClient(cmpTracer, () => ({
                        aggregate: { spent: 5 },
                    }))
                    await cmpInsight.query({ ...sampleQuery, compare: 'previous_period' })
                    const cmpSpans = readCmp()
                    const cmpQueryIdx = cmpSpans.findIndex((s) => s.name === 'insight.query')
                    const cmpExecs = cmpSpans.filter((s) => s.name === 'insight.provider.execute')

                    observe('outcome', {
                        compareParentsMatch:
                            cmpExecs.length === 2 &&
                            cmpExecs.every((s) => s.parentIndex === cmpQueryIdx),
                        executionCounts: {
                            'insight.request.count': execs[0]?.attributes['insight.request.count'],
                            'insight.scheduler.deduplicated.count':
                                execs[0]?.attributes['insight.scheduler.deduplicated.count'],
                        },
                        executeSpans: execs.length,
                        querySpans: spans.filter((s) => s.name === 'insight.query').length,
                    })
                    break
                }
                case 'adapter-failure-and-validation-failure': {
                    const { read, tracer } = createRecordingTracer()
                    let failStep = 0
                    const insight = makeOtelClient(tracer, () => {
                        failStep += 1
                        if (failStep === 1) throw new Error('down')
                        const nonError: unknown = 'raw-failure'
                        throw nonError
                    })
                    await insight.query(sampleQuery).catch(() => undefined)
                    await insight
                        .query({
                            ...sampleQuery,
                            // @ts-expect-error deliberate validation failure span test
                            select: { missing: true },
                        })
                        .catch(() => undefined)
                    await insight.query(sampleQuery).catch(() => undefined)
                    const spans = read()
                    observe('outcome', {
                        adapterFailBothClosedWithError:
                            spans.length === 5 &&
                            spans[0]?.ended === 1 &&
                            spans[1]?.ended === 1 &&
                            spans[0]?.statusCode === SpanStatusCode.ERROR &&
                            spans[1]?.statusCode === SpanStatusCode.ERROR,
                        nonErrorSpan: {
                            exceptions: spans[4]?.exceptions,
                            statusCode: spans[4]?.statusCode,
                            statusMessage: spans[4]?.statusMessage,
                        },
                        validationSpan: spans[2],
                    })
                    break
                }
                case 'abort-under-foreign-active-context': {
                    const { read, tracer } = createRecordingTracer()
                    let release!: () => void
                    let notifyExec!: () => void
                    const blocked = new Promise<void>((r) => {
                        release = r
                    })
                    const execStarted = new Promise<void>((r) => {
                        notifyExec = r
                    })
                    const insight = makeOtelClient(tracer, async () => {
                        notifyExec()
                        await blocked
                        return { aggregate: { spent: 1 } }
                    })
                    const other = trace.setSpan(
                        context.active(),
                        trace.wrapSpanContext({
                            spanId: '1111111111111111',
                            traceFlags: TraceFlags.SAMPLED,
                            traceId: '22222222222222222222222222222222',
                        }),
                    )
                    const ctrl = new AbortController()
                    const activeSpy = vi.spyOn(context, 'active').mockReturnValue(other)
                    let aborted = false
                    let endedBeforeRelease: number[] = []
                    try {
                        const pending = insight.query(sampleQuery, { signal: ctrl.signal })
                        await execStarted
                        ctrl.abort(new Error('caller left'))
                        aborted = await pending.then(
                            () => false,
                            () => true,
                        )
                        endedBeforeRelease = read().map((s) => s.ended)
                        release()
                        await Promise.resolve()
                        await Promise.resolve()
                        await Promise.resolve()
                        await Promise.resolve()
                    } finally {
                        activeSpy.mockRestore()
                    }
                    const spans = read()
                    observe('outcome', {
                        endedAfterRelease: spans.map((s) => s.ended),
                        endedBeforeRelease,
                        parentIsQuerySpan: spans[1]?.parentIndex === 0,
                        queryAborted: aborted,
                    })
                    break
                }
                case 'history-answer-has-no-execution-span': {
                    const { read, tracer } = createRecordingTracer()
                    const store = definePlugin({
                        name: 'mem',
                        setup(ctx) {
                            ctx.serve(ctx.adapters[0]!, async () => ({
                                data: { aggregate: { spent: 9 } },
                                quality: { source: 'history' },
                            }))
                            return {}
                        },
                    })
                    const insight = createInsight({
                        plugins: [otelPlugin({ tracer }), store],
                        providers: [
                            defineProvider({
                                adapters: {
                                    usage: defineMetricAdapter({
                                        execute: () => ({ aggregate: { spent: 1 } }),
                                        metrics: { spent: {} },
                                    }),
                                },
                                id: 'app',
                            }),
                        ],
                    })
                    await insight.query({ select: { spent: true }, time: sampleQuery.time })
                    const spans = read()
                    observe('outcome', {
                        dataSourceAttr: spans[0]?.attributes['insight.data.source'],
                        executeSpanCount: spans.filter((s) => s.name === 'insight.provider.execute')
                            .length,
                        querySpanCount: spans.length,
                    })
                    break
                }
                case 'active-trace-context-validity':
                default: {
                    const inactive = activeTraceContext()
                    const sampledCtx = trace.setSpan(
                        context.active(),
                        trace.wrapSpanContext({
                            spanId: '3333333333333333',
                            traceFlags: TraceFlags.SAMPLED,
                            traceId: '44444444444444444444444444444444',
                        }),
                    )
                    const invalidCtx = trace.setSpan(
                        context.active(),
                        trace.wrapSpanContext({
                            spanId: '0000000000000000',
                            traceFlags: TraceFlags.NONE,
                            traceId: '00000000000000000000000000000000',
                        }),
                    )
                    const spy = vi.spyOn(context, 'active')
                    try {
                        spy.mockReturnValueOnce(sampledCtx)
                        const activeSpanCtx = activeTraceContext()
                        spy.mockReturnValueOnce(invalidCtx)
                        const invalid = activeTraceContext()
                        observe('outcome', { activeSpanCtx, inactive, invalid })
                    } finally {
                        spy.mockRestore()
                    }
                    break
                }
            }
        } catch (error) {
            observe('outcome', {
                crashed: true,
                errorName: error instanceof Error ? error.name : 'non-error',
            })
        }
    },
    reached: (plan) => [plan],
    check: (_plan, observations: ReadonlyArray<Observation>, expected) => {
        const actual = observations.find((o) => o.checkpoint === 'outcome')?.value
        return (
            differs(
                'outcome',
                'otelPlugin traces spans cleanly without leaks or orphaned spans',
                actual,
                expected,
            ) ?? pass
        )
    },
    calibrations: [
        {
            name: 'rejects exposing secret filter value in span attributes',
            law: 'otelPlugin traces spans cleanly without leaks or orphaned spans',
            history: { enumerated: 0 },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, leakedSecretOrTime: true } }
                        : obs,
                ),
        },
        {
            name: 'rejects leaving aborted execution span open',
            law: 'otelPlugin traces spans cleanly without leaks or orphaned spans',
            history: { enumerated: 3 },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, endedAfterRelease: [1, 0] } }
                        : obs,
                ),
        },
    ],
})
