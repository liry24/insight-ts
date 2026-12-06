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

export type LogSeverity = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal'
export type LogScalar = boolean | number | string | null
export type LogFilterOperator = 'eq' | 'ne' | 'in' | 'notIn'
export type LogFilterField = 'environment' | 'service' | 'severity' | 'spanId' | 'traceId'

export type LogCondition<T extends LogScalar = LogScalar> =
    | T
    | {
          eq?: T
          in?: readonly T[]
          ne?: T
          notIn?: readonly T[]
      }

export interface LogWhere {
    attributes?: Readonly<Record<string, LogCondition>>
    environment?: LogCondition<string>
    service?: LogCondition<string>
    severity?: LogCondition<LogSeverity>
    spanId?: LogCondition<string>
    traceId?: LogCondition<string>
}

export interface LogRecord {
    attributes?: Readonly<Record<string, unknown>>
    body?: unknown
    environment?: string
    id: string
    observedTimestamp?: string
    service?: string
    severity?: LogSeverity
    severityText?: string
    spanId?: string
    timestamp: string
    traceId?: string
}

export interface LogData {
    logs: readonly LogRecord[]
}

export type LogMeta = Record<never, never>

export interface LogQuery {
    /** Continue a result: resend the same query with its `meta.pagination.next`. */
    cursor?: InsightCursor
    limit?: number
    time: TimeRange
    where?: LogWhere
}

export interface CanonicalLogFilter {
    field: LogFilterField | `attributes.${string}`
    operator: LogFilterOperator
    value: LogScalar | readonly LogScalar[]
}

export interface NormalizedLogQuery {
    limit?: number
    nativeCursor?: string
    time: TimeRange
    where?: readonly CanonicalLogFilter[]
}

export interface LogAdapterOutput {
    logs: readonly LogRecord[]
    nativeCursor?: string
    quality?: QueryQuality
}

type LogCapabilitySchema = CapabilitySchema<LogQuery, LogData, LogMeta>

export interface LogAdapterDefinition extends CapabilityAdapterDefinition<
    'logs',
    LogCapabilitySchema,
    NormalizedLogQuery,
    LogData,
    LogMeta
> {
    attributes: true | readonly string[]
    filters: readonly LogFilterField[]
    logAdapter: true
}

export interface LogAdapterOptions {
    attributes?: true | readonly string[]
    execute(
        query: NormalizedLogQuery,
        context: AdapterExecutionContext,
    ): LogAdapterOutput | Promise<LogAdapterOutput>
    filters?: readonly LogFilterField[]
}

const logSeverities = new Set<unknown>(['trace', 'debug', 'info', 'warn', 'error', 'fatal'])
const optionalLogStrings = [
    'environment',
    'observedTimestamp',
    'service',
    'severityText',
    'spanId',
    'traceId',
] as const

const normalizeLogs = (logs: unknown): readonly LogRecord[] => {
    if (!Array.isArray(logs)) {
        throw new InsightError('INVALID_QUERY', 'Log adapter returned invalid data')
    }
    return logs.map((log: unknown) => {
        if (!isRecord(log) || typeof log.id !== 'string' || log.id.length === 0) {
            throw new InsightError('INVALID_QUERY', 'Log records require a stable non-empty id')
        }
        if (typeof log.timestamp !== 'string') {
            throw new InsightError('INVALID_QUERY', 'Log records require a timestamp')
        }
        for (const field of optionalLogStrings) {
            if (log[field] !== undefined && typeof log[field] !== 'string') {
                throw new InsightError('INVALID_QUERY', `Log ${field} must be a string`)
            }
        }
        if (log.attributes !== undefined && !isRecord(log.attributes)) {
            throw new InsightError('INVALID_QUERY', 'Log attributes must be an object')
        }
        if (log.severity !== undefined && !logSeverities.has(log.severity)) {
            throw new InsightError(
                'INVALID_QUERY',
                `Unsupported log severity: ${JSON.stringify(log.severity)}`,
            )
        }
        // The required and optional canonical fields are validated above.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        const record = log as unknown as LogRecord
        return {
            ...record,
            ...(typeof record.observedTimestamp === 'string'
                ? {
                      observedTimestamp: normalizeTimestamp(
                          record.observedTimestamp,
                          'Log observed time',
                      ),
                  }
                : {}),
            timestamp: normalizeTimestamp(record.timestamp, 'Log timestamp'),
        }
    })
}

const logsCapability = createRecordCapability<
    'logs',
    LogFilterField,
    LogFilterOperator,
    LogRecord,
    LogData,
    LogAdapterOutput
>({
    compare: (left, right) =>
        compareStrings(right.timestamp, left.timestamp) || compareStrings(left.id, right.id),
    data: (logs) => ({ logs }),
    extractRecords: (data) => data.logs,
    flag: 'logAdapter',
    id: (log) => log.id,
    label: 'Log',
    matches: (_field, value): value is LogScalar => isRecordScalar(value),
    name: 'logs',
    normalizeRecords: (output) => normalizeLogs(output.logs),
    operators: new Set<LogFilterOperator>(['eq', 'ne', 'in', 'notIn']),
    supportedFields: new Set<string>(['environment', 'service', 'severity', 'spanId', 'traceId']),
})

export const defineLogAdapter = (options: LogAdapterOptions): LogAdapterDefinition => ({
    ...logsCapability.adapterBase(options),
    logAdapter: true,
})
