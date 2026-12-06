import { InsightError } from '../core/errors.ts'
import { createRecordCapability, isRecordScalar } from '../core/records.ts'
import { compareStrings, isRecord } from '../core/shared.ts'
import { normalizeTimestamp, type TimeRange } from '../core/time.ts'
import type {
    AdapterExecutionContext,
    CapabilityAdapterDefinition,
    CapabilitySchema,
    InsightCursor,
    QueryQuality,
} from '../core/types.ts'

export type TraceStatus = 'unset' | 'ok' | 'error'
export type SpanKind = 'internal' | 'server' | 'client' | 'producer' | 'consumer'
export type TraceScalar = boolean | number | string | null
export type TraceFilterOperator = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'notIn'
export type TraceFilterField =
    | 'durationMs'
    | 'environment'
    | 'name'
    | 'service'
    | 'status'
    | 'traceId'

export type TraceCondition<T extends TraceScalar = TraceScalar> =
    | T
    | {
          eq?: T
          gt?: T
          gte?: T
          in?: readonly T[]
          lt?: T
          lte?: T
          ne?: T
          notIn?: readonly T[]
      }

export interface TraceWhere {
    attributes?: Readonly<Record<string, TraceCondition>>
    durationMs?: TraceCondition<number>
    environment?: TraceCondition<string>
    name?: TraceCondition<string>
    service?: TraceCondition<string>
    status?: TraceCondition<TraceStatus>
    traceId?: TraceCondition<string>
}

export interface TraceSpan {
    attributes?: Readonly<Record<string, unknown>>
    durationMs?: number
    endTime?: string
    id: string
    kind?: SpanKind
    name: string
    parentSpanId?: string
    service?: string
    startTime: string
    status?: TraceStatus
    traceId: string
}

export interface TraceRecord {
    attributes?: Readonly<Record<string, unknown>>
    durationMs?: number
    endTime?: string
    environment?: string
    name?: string
    rootSpanId?: string
    service?: string
    spanCount?: number
    spans?: readonly TraceSpan[]
    startTime: string
    status?: TraceStatus
    traceId: string
}

export interface TraceData {
    traces: readonly TraceRecord[]
}

export type TraceMeta = Record<never, never>

export interface TraceQuery {
    /** Continue a result: resend the same query with its `meta.pagination.next`. */
    cursor?: InsightCursor
    limit?: number
    time: TimeRange
    where?: TraceWhere
}

export interface CanonicalTraceFilter {
    field: TraceFilterField | `attributes.${string}`
    operator: TraceFilterOperator
    value: TraceScalar | readonly TraceScalar[]
}

export interface NormalizedTraceQuery {
    limit?: number
    nativeCursor?: string
    time: TimeRange
    where?: readonly CanonicalTraceFilter[]
}

export interface TraceAdapterOutput {
    nativeCursor?: string
    quality?: QueryQuality
    traces: readonly TraceRecord[]
}

type TraceCapabilitySchema = CapabilitySchema<TraceQuery, TraceData, TraceMeta>

export interface TraceAdapterDefinition extends CapabilityAdapterDefinition<
    'traces',
    TraceCapabilitySchema,
    NormalizedTraceQuery,
    TraceData,
    TraceMeta
> {
    attributes: true | readonly string[]
    filters: readonly TraceFilterField[]
    traceAdapter: true
}

export interface TraceAdapterOptions {
    attributes?: true | readonly string[]
    execute(
        query: NormalizedTraceQuery,
        context: AdapterExecutionContext,
    ): Promise<TraceAdapterOutput> | TraceAdapterOutput
    filters?: readonly TraceFilterField[]
}

const traceStatuses = new Set<unknown>(['unset', 'ok', 'error'])
const spanKinds = new Set<unknown>(['internal', 'server', 'client', 'producer', 'consumer'])

const validateStatus = (status: unknown, name: string): void => {
    if (status !== undefined && !traceStatuses.has(status)) {
        throw new InsightError(
            'INVALID_QUERY',
            `Unsupported ${name.toLowerCase()} status: ${JSON.stringify(status)}`,
        )
    }
}

const validateDuration = (duration: unknown, name: string): void => {
    if (
        duration !== undefined &&
        (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0)
    ) {
        throw new InsightError('INVALID_QUERY', `${name} must be a non-negative finite number`)
    }
}

const validateCount = (count: unknown, name: string): void => {
    if (count !== undefined && (!Number.isInteger(count) || Number(count) < 0)) {
        throw new InsightError('INVALID_QUERY', `${name} must be a non-negative integer`)
    }
}

const normalizeSpan = (span: TraceSpan, traceId: string): TraceSpan => {
    if (
        !isRecord(span) ||
        typeof span.id !== 'string' ||
        span.id.length === 0 ||
        typeof span.name !== 'string' ||
        span.name.length === 0 ||
        span.traceId !== traceId ||
        typeof span.startTime !== 'string'
    ) {
        throw new InsightError('INVALID_QUERY', 'Trace spans require matching IDs, name, and time')
    }
    validateStatus(span.status, 'Span')
    validateDuration(span.durationMs, 'Span durationMs')
    if (span.kind !== undefined && !spanKinds.has(span.kind)) {
        throw new InsightError(
            'INVALID_QUERY',
            `Unsupported span kind: ${JSON.stringify(span.kind)}`,
        )
    }
    return {
        ...span,
        ...(typeof span.endTime === 'string'
            ? { endTime: normalizeTimestamp(span.endTime, 'Span endTime') }
            : {}),
        startTime: normalizeTimestamp(span.startTime, 'Span startTime'),
    }
}

const normalizeTraces = (traces: unknown): readonly TraceRecord[] => {
    if (!Array.isArray(traces)) {
        throw new InsightError('INVALID_QUERY', 'Trace adapter returned invalid data')
    }
    return traces.map((trace: unknown) => {
        if (!isRecord(trace) || typeof trace.traceId !== 'string' || trace.traceId.length === 0) {
            throw new InsightError('INVALID_QUERY', 'Trace records require a stable traceId')
        }
        if (typeof trace.startTime !== 'string') {
            throw new InsightError('INVALID_QUERY', 'Trace records require a startTime')
        }
        if (trace.spans !== undefined && !Array.isArray(trace.spans)) {
            throw new InsightError('INVALID_QUERY', 'Trace spans must be an array')
        }
        // All required fields and the optional span container are validated above.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        const record = trace as unknown as TraceRecord
        validateStatus(record.status, 'Trace')
        validateCount(record.spanCount, 'Trace spanCount')
        validateDuration(record.durationMs, 'Trace durationMs')
        const spans = record.spans?.map((span) => normalizeSpan(span, record.traceId))
        return {
            ...record,
            ...(typeof record.endTime === 'string'
                ? { endTime: normalizeTimestamp(record.endTime, 'Trace endTime') }
                : {}),
            ...(spans ? { spans, spanCount: record.spanCount ?? spans.length } : {}),
            startTime: normalizeTimestamp(record.startTime, 'Trace startTime'),
        }
    })
}

const tracesCapability = createRecordCapability<
    'traces',
    TraceFilterField,
    TraceFilterOperator,
    TraceRecord,
    TraceData,
    TraceAdapterOutput
>({
    allowsRange: (field) => field === 'durationMs',
    compare: (left, right) =>
        compareStrings(right.startTime, left.startTime) ||
        compareStrings(left.traceId, right.traceId),
    data: (traces) => ({ traces }),
    extractRecords: (data) => data.traces,
    flag: 'traceAdapter',
    id: (trace) => trace.traceId,
    label: 'Trace',
    matches: (field, value): value is TraceScalar =>
        field === 'durationMs'
            ? typeof value === 'number' && Number.isFinite(value)
            : field === 'status'
              ? traceStatuses.has(value)
              : field === 'attributes'
                ? isRecordScalar(value)
                : typeof value === 'string',
    name: 'traces',
    normalizeRecords: (output) => normalizeTraces(output.traces),
    operators: new Set<TraceFilterOperator>(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'notIn']),
    rangeOperators: new Set<string>(['gt', 'gte', 'lt', 'lte']),
    supportedFields: new Set<string>([
        'durationMs',
        'environment',
        'name',
        'service',
        'status',
        'traceId',
    ]),
})

export const defineTraceAdapter = (options: TraceAdapterOptions): TraceAdapterDefinition => ({
    ...tracesCapability.adapterBase(options),
    traceAdapter: true,
})
