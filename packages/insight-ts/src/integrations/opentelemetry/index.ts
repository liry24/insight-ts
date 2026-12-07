import {
    context,
    isSpanContextValid,
    SpanStatusCode,
    trace,
    type Span,
    type Tracer,
} from '@opentelemetry/api'

import type { NormalizedMetricQuery } from '../../core/schema.ts'
import type { AdapterExecution, InsightPlugin } from '../../core/types.ts'

/** The options of `otelPlugin`. */
export interface OtelPluginOptions {
    /** The tracer name when `tracer` is omitted. Defaults to `insight-ts`. */
    name?: string
    /** A host-owned tracer. Defaults to the global tracer provider's. */
    tracer?: Tracer
    /** The tracer version when `tracer` is omitted. */
    version?: string
}

/**
 * Trace queries with OpenTelemetry. Each query is an `insight.query` span, and each Provider
 * execution an `insight.provider.execute` span with its de-duplication counts. History answers
 * execute no Provider, so they have no execution span.
 *
 * @example
 * ```ts
 * createInsight({ plugins: [otelPlugin({ tracer })], scopes })
 * ```
 */
export const otelPlugin = (
    options: OtelPluginOptions = {},
): InsightPlugin<'opentelemetry', undefined> => ({
    name: 'opentelemetry',
    setup() {
        const tracer =
            options.tracer ?? trace.getTracer(options.name ?? 'insight-ts', options.version)
        const queries = new WeakMap<NormalizedMetricQuery, Span>()
        const executions = new WeakMap<AdapterExecution, Span>()
        return {
            hooks: {
                afterAdapter(event) {
                    const span = executions.get(event.execution)
                    if (!span) return
                    executions.delete(event.execution)
                    span.setAttribute('insight.request.count', event.requests)
                    span.setAttribute('insight.scheduler.deduplicated.count', event.requests - 1)
                    if ('error' in event) fail(span, event.error)
                    span.end()
                },
                afterQuery({ query, result }) {
                    const span = queries.get(query)
                    if (!span) return
                    queries.delete(query)
                    if (result.rows) span.setAttribute('insight.rows.count', result.rows.length)
                    const source = result.meta.quality?.source
                    if (source) span.setAttribute('insight.data.source', source)
                    span.end()
                },
                beforeAdapter({ batchSize, execution }) {
                    const parent = queries.get(execution.query)
                    executions.set(
                        execution,
                        tracer.startSpan(
                            'insight.provider.execute',
                            {
                                attributes: {
                                    'insight.adapter': execution.adapter,
                                    'insight.provider': execution.provider,
                                    'insight.scheduler.flush.size': batchSize,
                                    'insight.scope': execution.scope,
                                },
                            },
                            parent ? trace.setSpan(context.active(), parent) : context.active(),
                        ),
                    )
                },
                beforeQuery({ adapter, provider, query, scope, source }) {
                    queries.set(
                        query,
                        tracer.startSpan('insight.query', {
                            attributes: {
                                'insight.adapter': adapter,
                                'insight.provider': provider,
                                'insight.scope': scope,
                                'insight.source': source,
                            },
                        }),
                    )
                },
                onError({ error, query }) {
                    const span = query ? queries.get(query) : undefined
                    if (!span || !query) return
                    queries.delete(query)
                    fail(span, error)
                    span.end()
                },
            },
        }
    },
})

/**
 * The active span's ids, for `eventsPlugin({ traceContext: activeTraceContext })`.
 */
export const activeTraceContext = (): { spanId: string; traceId: string } | undefined => {
    const spanContext = trace.getSpan(context.active())?.spanContext()
    return spanContext && isSpanContextValid(spanContext)
        ? { spanId: spanContext.spanId, traceId: spanContext.traceId }
        : undefined
}

const fail = (span: Span, error: unknown): void => {
    span.recordException(
        error instanceof Error ? error : new Error('Non-Error exception', { cause: error }),
    )
    span.setStatus({ code: SpanStatusCode.ERROR })
}
