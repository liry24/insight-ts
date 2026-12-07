/* oxlint-disable typescript/no-unsafe-type-assertion -- OTel interfaces are structurally mocked at the plugin boundary */

import {
    context,
    SpanKind,
    trace,
    TraceFlags,
    type Context,
    type Span,
    type SpanOptions,
    type Tracer,
} from '@opentelemetry/api'
import { describe, expect, it, vi } from 'vitest'

import { createInsight, defineProvider } from '../src/core/index.ts'
import { activeTraceContext, otelPlugin } from '../src/integrations/opentelemetry/index.ts'
import { defineMetricAdapter, type MetricAdapterOutput } from '../src/metrics/index.ts'

interface RecordedSpan {
    attributes: Record<string, unknown>
    ended: number
    exceptions: unknown[]
    kind: SpanKind | undefined
    name: string
    parent: RecordedSpan | undefined
    status: unknown
}

/** A tracer that records spans and the span each one is parented to. */
const recordingTracer = () => {
    const spans: RecordedSpan[] = []
    const bySpan = new WeakMap<Span, RecordedSpan>()
    const startSpan = (name: string, options: SpanOptions = {}, parentContext?: Context) => {
        const parentSpan = parentContext ? trace.getSpan(parentContext) : undefined
        const recorded: RecordedSpan = {
            attributes: { ...options.attributes },
            ended: 0,
            exceptions: [],
            kind: options.kind,
            name,
            parent: parentSpan ? bySpan.get(parentSpan) : undefined,
            status: undefined,
        }
        const span = {
            end: () => {
                recorded.ended += 1
            },
            isRecording: () => true,
            recordException: (exception: unknown) => {
                recorded.exceptions.push(exception)
            },
            setAttribute: (key: string, value: unknown) => {
                recorded.attributes[key] = value
                return span
            },
            setStatus: (status: unknown) => {
                recorded.status = status
                return span
            },
            spanContext: () => ({
                spanId: '00f067aa0ba902b7',
                traceFlags: TraceFlags.SAMPLED,
                traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
            }),
        } as unknown as Span
        bySpan.set(span, recorded)
        spans.push(recorded)
        return span
    }
    return { spans, tracer: { startSpan } as unknown as Tracer }
}

const client = (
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

const query = {
    select: { spent: true },
    time: { from: '2026-08-01T00:00:00Z', to: '2026-08-02T00:00:00Z' },
    where: { account: 'secret-account' },
} as const

describe('otelPlugin', () => {
    it('traces a query and its Provider execution without exposing query values', async () => {
        const { spans, tracer } = recordingTracer()
        const insight = client(tracer, () => ({ aggregate: { spent: 1 } }))

        await insight.query(query)

        expect(spans.map(({ name }) => name)).toEqual(['insight.query', 'insight.provider.execute'])
        expect(spans[0]).toMatchObject({
            attributes: {
                'insight.adapter': 'app.usage',
                'insight.provider': 'app',
                'insight.scope': 'default',
                'insight.source': 'auto',
            },
            ended: 1,
        })
        expect(spans[1]).toMatchObject({
            attributes: {
                'insight.request.count': 1,
                'insight.scheduler.deduplicated.count': 0,
                'insight.scheduler.flush.size': 1,
            },
            ended: 1,
            parent: spans[0],
        })
        expect(JSON.stringify(spans.map(({ attributes }) => attributes))).not.toMatch(
            /secret-account|2026-08-0/,
        )
        // The plugin has no controller.
        // @ts-expect-error otelPlugin adds nothing to the client
        expect(insight.opentelemetry).toBeUndefined()
    })

    it('reports a shared execution once with its de-duplication count', async () => {
        const { spans, tracer } = recordingTracer()
        const insight = client(tracer, () => ({ aggregate: { spent: 1 } }))

        await Promise.all([insight.query(query), insight.query(query)])

        const executions = spans.filter(({ name }) => name === 'insight.provider.execute')
        expect(spans.filter(({ name }) => name === 'insight.query')).toHaveLength(2)
        expect(executions).toHaveLength(1)
        expect(executions[0]?.attributes).toMatchObject({
            'insight.request.count': 2,
            'insight.scheduler.deduplicated.count': 1,
        })
    })

    it('records failures on both spans and closes them', async () => {
        const { spans, tracer } = recordingTracer()
        const failure = new Error('down')
        const insight = client(tracer, () => {
            throw failure
        })

        await expect(insight.query(query)).rejects.toBe(failure)
        expect(spans).toHaveLength(2)
        for (const span of spans) {
            expect(span).toMatchObject({
                ended: 1,
                exceptions: [failure],
                status: { code: 2, message: 'down' },
            })
        }

        // A query that fails validation still records one short error span.
        // @ts-expect-error the invalid query is deliberate
        await expect(insight.query({ ...query, select: { missing: true } })).rejects.toMatchObject({
            code: 'INSIGHT_Q2002',
        })
        expect(spans).toHaveLength(3)
        expect(spans[2]).toMatchObject({
            attributes: { 'insight.scope': 'default' },
            ended: 1,
            exceptions: [expect.objectContaining({ code: 'INSIGHT_Q2002' })],
            name: 'insight.query',
            parent: undefined,
            status: { code: 2 },
        })
    })

    it('parents executions to their own query, never to another request context', async () => {
        const { spans, tracer } = recordingTracer()
        let release!: () => void
        const blocked = new Promise<void>((resolve) => {
            release = resolve
        })
        const insight = client(tracer, async () => {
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
        const controller = new AbortController()

        const pending = insight.query(query, { signal: controller.signal })
        // Another request's context is active when the scheduler starts the execution.
        const activeSpy = vi.spyOn(context, 'active').mockReturnValue(other)
        await vi.waitFor(() => expect(spans).toHaveLength(2))
        activeSpy.mockRestore()
        controller.abort(new Error('caller left'))
        await expect(pending).rejects.toThrow('caller left')
        release()

        expect(spans[1]).toMatchObject({
            kind: SpanKind.CLIENT,
            name: 'insight.provider.execute',
            parent: spans[0],
        })
        // The execution finishes and closes its span once the Provider settles.
        await vi.waitFor(() => expect(spans.map(({ ended }) => ended)).toEqual([1, 1]))
    })

    it('keeps a shared execution span open until afterAdapter when one caller aborts', async () => {
        const { spans, tracer } = recordingTracer()
        let release!: () => void
        const blocked = new Promise<void>((resolve) => {
            release = resolve
        })
        const insight = client(tracer, async () => {
            await blocked
            return { aggregate: { spent: 3 } }
        })
        const controller = new AbortController()
        const first = insight.query(query, { signal: controller.signal })
        const second = insight.query(query)
        await vi.waitFor(() => expect(spans).toHaveLength(3))

        controller.abort(new Error('first caller left'))
        await expect(first).rejects.toThrow('first caller left')
        const executionSpan = spans.find((span) => span.name === 'insight.provider.execute')!
        expect(executionSpan.ended).toBe(0)

        release()
        await expect(second).resolves.toMatchObject({ aggregate: { spent: 3 } })
        expect(executionSpan.ended).toBe(1)
        expect(executionSpan.status).toBeUndefined()
        expect(executionSpan.attributes['insight.request.count']).toBe(2)
        expect(executionSpan.attributes['insight.scheduler.deduplicated.count']).toBe(1)
    })

    it('reads the active trace context only when a valid span is active', () => {
        expect(activeTraceContext()).toBeUndefined()

        const spanContext = {
            spanId: '00f067aa0ba902b7',
            traceFlags: TraceFlags.SAMPLED,
            traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        }
        const active = trace.setSpan(context.active(), trace.wrapSpanContext(spanContext))
        const activeSpy = vi.spyOn(context, 'active').mockReturnValue(active)
        try {
            expect(activeTraceContext()).toEqual({
                spanId: '00f067aa0ba902b7',
                traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
            })
        } finally {
            activeSpy.mockRestore()
        }
    })

    it('parents comparison period executions to the compare query span', async () => {
        const { spans, tracer } = recordingTracer()
        const insight = client(tracer, () => ({ aggregate: { spent: 5 } }))
        await insight.query({ ...query, compare: 'previous_period' })
        const querySpan = spans.find((span) => span.name === 'insight.query')!
        const executionSpans = spans.filter((span) => span.name === 'insight.provider.execute')
        expect(executionSpans).toHaveLength(2)
        expect(executionSpans.every((span) => span.parent === querySpan)).toBe(true)
    })
})
