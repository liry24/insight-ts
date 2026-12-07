import {
    context,
    isSpanContextValid,
    ROOT_CONTEXT,
    SpanKind,
    SpanStatusCode,
    trace,
    type Attributes,
    type Context,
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

interface TracedQuery {
    /** The query span's context: executions for this query are its children. */
    readonly context: Context
    /** Executions still open, closed with the query if it settles first. */
    readonly executions: Set<AdapterExecution>
    readonly span: Span
}

/**
 * Trace queries with OpenTelemetry. Each query is an `insight.query` span, and each Provider
 * execution an `insight.provider.execute` client span with its de-duplication counts, a child of
 * the query that started it, including the comparison period of a query with `compare`. History
 * answers execute no Provider, so they have no execution span. A query that fails validation
 * still records an `insight.query` span with the error.
 *
 * `@opentelemetry/api` is an optional peer dependency: install it to import `insight-ts/opentelemetry`.
 *
 * @example
 * ```ts
 * createInsight({ plugins: [otelPlugin({ tracer })], scopes })
 * ```
 */
export const otelPlugin = (options: OtelPluginOptions = {}): InsightPlugin<'opentelemetry'> => ({
    name: 'opentelemetry',
    setup() {
        const tracer =
            options.tracer ?? trace.getTracer(options.name ?? 'insight-ts', options.version)
        const queries = new WeakMap<NormalizedMetricQuery, TracedQuery>()
        const executions = new WeakMap<AdapterExecution, Span>()

        const endExecution = (execution: AdapterExecution, error?: unknown): Span | undefined => {
            const span = executions.get(execution)
            if (!span) return undefined
            executions.delete(execution)
            queries.get(execution.parentQuery ?? execution.query)?.executions.delete(execution)
            if (error !== undefined) fail(span, error)
            return span
        }

        /** End a query span and any execution it left open. */
        const endQuery = (
            query: NormalizedMetricQuery,
            error: unknown,
        ): TracedQuery | undefined => {
            const traced = queries.get(query)
            if (!traced) return undefined
            queries.delete(query)
            for (const execution of traced.executions) {
                endExecution(
                    execution,
                    error ?? new Error('The query settled before its Provider execution'),
                )?.end()
            }
            if (error !== undefined) fail(traced.span, error)
            return traced
        }

        return {
            hooks: {
                afterAdapter(event) {
                    const span = endExecution(
                        event.execution,
                        'error' in event ? event.error : undefined,
                    )
                    if (!span) return
                    if (span.isRecording()) {
                        span.setAttribute('insight.request.count', event.requests)
                        span.setAttribute(
                            'insight.scheduler.deduplicated.count',
                            event.requests - 1,
                        )
                    }
                    span.end()
                },
                afterQuery({ query, result }) {
                    const traced = endQuery(query, undefined)
                    if (!traced) return
                    const { span } = traced
                    if (span.isRecording()) {
                        if (result.rows) span.setAttribute('insight.rows.count', result.rows.length)
                        const source = result.meta.quality?.source
                        if (source) span.setAttribute('insight.data.source', source)
                    }
                    span.end()
                },
                beforeAdapter({ batchSize, execution }) {
                    const parent = queries.get(execution.parentQuery ?? execution.query)
                    // The scheduler runs executions outside their callers' async context, so the
                    // active context could belong to another request: only the query's own is used.
                    const span = tracer.startSpan(
                        'insight.provider.execute',
                        {
                            attributes: {
                                'insight.adapter': execution.adapter,
                                'insight.provider': execution.provider,
                                'insight.scheduler.flush.size': batchSize,
                                'insight.scope': execution.scope,
                            },
                            kind: SpanKind.CLIENT,
                        },
                        parent?.context ?? ROOT_CONTEXT,
                    )
                    executions.set(execution, span)
                    parent?.executions.add(execution)
                },
                beforeQuery({ adapter, provider, query, scope, source }) {
                    const active = context.active()
                    const span = tracer.startSpan(
                        'insight.query',
                        {
                            attributes: {
                                'insight.adapter': adapter,
                                'insight.provider': provider,
                                'insight.scope': scope,
                                'insight.source': source,
                            },
                        },
                        active,
                    )
                    queries.set(query, {
                        context: trace.setSpan(active, span),
                        executions: new Set(),
                        span,
                    })
                },
                onError({ adapter, error, provider, query, scope }) {
                    const traced = query ? endQuery(query, error) : undefined
                    if (traced) {
                        traced.span.end()
                        return
                    }
                    // A query that failed validation never reached beforeQuery.
                    const attributes: Attributes = { 'insight.scope': scope }
                    if (adapter !== undefined) attributes['insight.adapter'] = adapter
                    if (provider !== undefined) attributes['insight.provider'] = provider
                    const span = tracer.startSpan('insight.query', { attributes })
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
    if (!span.isRecording()) return
    const message = error instanceof Error ? error.message : String(error)
    span.recordException(error instanceof Error ? error : message)
    span.setStatus({ code: SpanStatusCode.ERROR, message })
}
