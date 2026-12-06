/* oxlint-disable typescript/no-unsafe-type-assertion, typescript/unbound-method -- OTel interfaces are structurally mocked at the adapter boundary */

import { context, trace, TraceFlags, type Span, type Tracer } from '@opentelemetry/api'
import { describe, expect, it, vi } from 'vitest'

import { createOpenTelemetryInstrumentation } from '../src/integrations/opentelemetry/index.ts'

describe('OpenTelemetry instrumentation adapter', () => {
    it('uses a host-owned Tracer and closes spans on success', async () => {
        const span = fakeSpan()
        const startActiveSpan = vi.fn<
            (name: string, options: unknown, operation: (span: Span) => unknown) => unknown
        >((_name, _options, operation) => operation(span))
        const instrumentation = createOpenTelemetryInstrumentation({
            // oxlint-disable-next-line typescript/no-unnecessary-type-assertion
            tracer: { startActiveSpan } as unknown as Tracer,
        })

        await expect(
            instrumentation.run('insight.query', { 'insight.query.count': 2 }, (active) => {
                active.setAttribute('insight.provider', 'demo')
                return 42
            }),
        ).resolves.toBe(42)
        expect(startActiveSpan).toHaveBeenCalledWith(
            'insight.query',
            { attributes: { 'insight.query.count': 2 } },
            expect.any(Function),
        )
        expect(span.setAttribute).toHaveBeenCalledWith('insight.provider', 'demo')
        expect(span.end).toHaveBeenCalledOnce()
    })

    it('records errors and wraps non-Error rejections while still closing the span', async () => {
        const span = fakeSpan()
        const tracer = {
            startActiveSpan: vi.fn<
                (name: string, options: unknown, operation: (span: Span) => unknown) => unknown
            >((_name, _options, operation) => operation(span)),
        } as unknown as Tracer
        const instrumentation = createOpenTelemetryInstrumentation({ tracer })
        const error = new Error('failed')

        await expect(
            instrumentation.run('insight.provider.execute', {}, () => {
                throw error
            }),
        ).rejects.toBe(error)
        expect(span.recordException).toHaveBeenCalledWith(error)
        expect(span.setStatus).toHaveBeenCalledWith(expect.objectContaining({ code: 2 }))
        expect(span.end).toHaveBeenCalledOnce()

        await expect(
            instrumentation.run('insight.provider.execute', {}, () => {
                throw 'string-failure'
            }),
        ).rejects.toBe('string-failure')
        expect(span.recordException).toHaveBeenLastCalledWith(
            expect.objectContaining({ cause: 'string-failure', message: 'Non-Error exception' }),
        )
    })

    it('reads active trace context only when a valid span is active', () => {
        const instrumentation = createOpenTelemetryInstrumentation({
            name: 'test-service',
            version: '1.0.0',
        })
        expect(instrumentation.activeTraceContext?.()).toBeUndefined()

        const spanContext = {
            spanId: '00f067aa0ba902b7',
            traceFlags: TraceFlags.SAMPLED,
            traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        }
        const active = trace.setSpan(context.active(), trace.wrapSpanContext(spanContext))
        const activeSpy = vi.spyOn(context, 'active').mockReturnValue(active)
        try {
            expect(instrumentation.activeTraceContext?.()).toEqual({
                spanId: '00f067aa0ba902b7',
                traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
            })
        } finally {
            activeSpy.mockRestore()
        }
    })
})

function fakeSpan(): Span {
    // oxlint-disable-next-line typescript/no-unnecessary-type-assertion
    return {
        end: vi.fn<Span['end']>(),
        recordException: vi.fn<Span['recordException']>(),
        setAttribute: vi.fn<Span['setAttribute']>(),
        setStatus: vi.fn<Span['setStatus']>(),
    } as unknown as Span
}
