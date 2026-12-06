import { unsupported } from '../../core/errors.ts'
import { compareStrings, isRecord } from '../../core/shared.ts'
import type { QueryQuality } from '../../core/types.ts'
import {
    defineLogAdapter,
    type CanonicalLogFilter,
    type LogAdapterOutput,
    type LogRecord,
    type LogSeverity,
} from '../../logs/index.ts'
import {
    defineMetricAdapter,
    type MetricAdapterOutput,
    type MetricHistoryOptions,
    type MetricPoint,
    type NormalizedMetricQuery,
} from '../../metrics/index.ts'
import {
    defineTraceAdapter,
    type CanonicalTraceFilter,
    type TraceAdapterOutput,
    type TraceRecord,
} from '../../traces/index.ts'
import { fetchWithRetry } from '../shared/fetch-with-retry.ts'
import {
    accountEndpoint,
    apiError,
    captureResult,
    createBatcher,
    graphqlErrors,
    malformed,
    number,
    readJson,
    reportMeta,
    requireCredentials,
    requireUtc,
    rowDimensions,
    sampledQuality,
    text,
    utcTimestamp,
    type CloudflareCredentials,
} from './shared.ts'

export interface CloudflareWorkersObservabilityOptions extends CloudflareCredentials {
    datasets?: readonly string[]
    /** History capture for `workersMetrics`. Defaults to daily `workerInvocations`. */
    history?: false | MetricHistoryOptions
}

interface TelemetryFilter {
    key: string
    kind: 'filter'
    operation: string
    type: 'boolean' | 'number' | 'string'
    value?: boolean | number | string
}

interface TelemetryResponse {
    payload: unknown
    result: Record<string, unknown>
}

interface MetricRequest {
    batchKey: string
    body: Record<string, unknown>
    calculations: readonly Record<string, unknown>[]
    query: NormalizedMetricQuery
}

const maximumRows = 2000

export const cloudflareWorkersObservability = (
    options: CloudflareWorkersObservabilityOptions = {},
) =>
    ({
        adapters: workersObservabilityAdapters(options),
        id: 'cloudflare-workers-observability',
    }) as const

export type CloudflareWorkersObservabilityProvider = ReturnType<
    typeof cloudflareWorkersObservability
>

const workersObservabilityAdapters = (options: CloudflareWorkersObservabilityOptions) => {
    const batch = createBatcher<MetricRequest, MetricAdapterOutput>(async (requests, signal) => {
        const response = await telemetryQuery(options, metricBody(requests), signal)
        return requests.map(({ query }) => captureResult(() => metricReport(query, response)))
    })
    return {
        workersLogs: defineLogAdapter({
            attributes: true,
            async execute(query, { signal }): Promise<LogAdapterOutput> {
                const limit = Math.min(query.limit ?? maximumRows, maximumRows)
                const response = await telemetryQuery(
                    options,
                    telemetryBody(
                        'events',
                        query.time,
                        [
                            telemetryFilter('$metadata.type', 'eq', 'cf-worker-log'),
                            ...(query.where ?? []).map(logFilter),
                        ],
                        { limit, ...(query.nativeCursor ? { offset: query.nativeCursor } : {}) },
                    ),
                    signal,
                )
                const eventsBlock = isRecord(response.result.events)
                    ? response.result.events
                    : undefined
                const events = eventsBlock?.events
                if (!Array.isArray(events)) {
                    throw malformed('Cloudflare Workers Logs returned malformed events')
                }
                const logs = events.map(logRecord)
                const last = logs.at(-1)
                const truncated = events.some(
                    (event) =>
                        isRecord(event) &&
                        isRecord(event.$workers) &&
                        event.$workers.truncated === true,
                )
                return {
                    logs,
                    ...(logs.length === limit && last ? { nativeCursor: last.id } : {}),
                    ...telemetryQuality(response.payload, truncated),
                }
            },
            filters: ['service', 'severity', 'spanId', 'traceId'],
        }),
        workersMetrics: defineMetricAdapter({
            dimensions: { time: { operators: [], type: 'datetime' } },
            execute(query, { signal }) {
                requireCredentials(options, 'Workers Observability')
                return batch(metricRequest(options, query), signal)
            },
            history: options.history ?? {},
            metrics: {
                workerDurationP95: {
                    aggregation: { kind: 'percentile', quantile: 0.95 },
                    unit: 'ms',
                },
                workerInvocations: {
                    aggregation: 'count',
                    unit: '{request}',
                },
            },
        }),
        workersTraces: defineTraceAdapter({
            attributes: true,
            async execute(query, { signal }): Promise<TraceAdapterOutput> {
                const limit = Math.min(query.limit ?? maximumRows, maximumRows)
                const response = await telemetryQuery(
                    options,
                    telemetryBody('traces', query.time, (query.where ?? []).map(traceFilter), {
                        limit,
                        ...(query.nativeCursor ? { offset: query.nativeCursor } : {}),
                    }),
                    signal,
                )
                if (!Array.isArray(response.result.traces)) {
                    throw malformed('Cloudflare Workers Traces returned malformed traces')
                }
                const traces = response.result.traces.map(traceRecord)
                const last = traces.at(-1)
                return {
                    ...(traces.length === limit && last ? { nativeCursor: last.traceId } : {}),
                    ...telemetryQuality(response.payload),
                    traces,
                }
            },
            filters: ['durationMs', 'name', 'service', 'status', 'traceId'],
        }),
    }
}

const metricRequest = (
    options: CloudflareWorkersObservabilityOptions,
    query: NormalizedMetricQuery,
): MetricRequest => {
    requireUtc(query, 'Workers metrics')
    const dimensions = rowDimensions(query)
    if (dimensions.some((dimension) => dimension !== 'time')) {
        throw unsupported('Cloudflare Workers metrics support only the time dimension')
    }
    const calculations = query.metrics.map((metric) =>
        metric === 'workerInvocations'
            ? { alias: metric, operator: 'count' }
            : { alias: metric, key: '$metadata.duration', keyType: 'number', operator: 'p95' },
    )
    const includeRows = query.projection !== 'aggregate'
    const granularity = includeRows ? telemetryGranularity(query) : undefined
    const filters = [telemetryFilter('$metadata.type', 'eq', 'cf-worker-event')]
    const parameters = { datasets: options.datasets ?? [], filterCombination: 'and', filters }
    const base = {
        ...telemetryBody('calculations', query.time, filters, {}),
        chart: includeRows,
        chartType:
            query.projection === 'both'
                ? 'timeseries_and_aggregate'
                : query.projection === 'rows'
                  ? 'timeseries'
                  : 'aggregate',
        ...(includeRows ? { granularity } : { ignoreSeries: true }),
        parameters,
    }
    return {
        batchKey: JSON.stringify(base),
        body: { ...base, parameters: { ...parameters, calculations } },
        calculations,
        query,
    }
}

/** Requests with the same range and shape share one telemetry query with merged calculations. */
const metricBody = (requests: readonly MetricRequest[]): Record<string, unknown> => {
    const first = requests[0]!
    if (requests.length === 1) return first.body
    const calculations = new Map<string, Record<string, unknown>>()
    for (const request of requests) {
        for (const calculation of request.calculations) {
            calculations.set(text(calculation.alias), calculation)
        }
    }
    return {
        ...first.body,
        parameters: {
            ...(isRecord(first.body.parameters) ? first.body.parameters : {}),
            calculations: [...calculations.values()],
        },
    }
}

const metricReport = (
    query: NormalizedMetricQuery,
    response: TelemetryResponse,
): MetricAdapterOutput => {
    if (!Array.isArray(response.result.calculations)) {
        throw malformed('Cloudflare Workers metrics returned malformed calculations')
    }
    const includeRows = query.projection !== 'aggregate'
    const values: Record<string, number | null> | undefined =
        query.projection === 'rows' ? undefined : {}
    if (values) {
        for (const metric of query.metrics) values[metric] = null
    }
    const points = new Map<string, MetricPoint & { values: Record<string, number | null> }>()
    let sampleInterval = 1
    for (const value of response.result.calculations) {
        const calculation = isRecord(value) ? value : undefined
        const metric = text(calculation?.alias) || text(calculation?.calculation)
        if (!query.metrics.includes(metric)) continue
        if (values) {
            const aggregates = Array.isArray(calculation?.aggregates) ? calculation.aggregates : []
            const aggregate = isRecord(aggregates[0]) ? aggregates[0] : undefined
            values[metric] = number(aggregate?.value)
            sampleInterval = Math.max(sampleInterval, number(aggregate?.sampleInterval) ?? 1)
        }
        const series = includeRows && Array.isArray(calculation?.series) ? calculation.series : []
        for (const entry of series) {
            const item = isRecord(entry) ? entry : undefined
            if (typeof item?.time !== 'string' || !Array.isArray(item.data)) continue
            const datum = isRecord(item.data[0]) ? item.data[0] : undefined
            sampleInterval = Math.max(sampleInterval, number(datum?.sampleInterval) ?? 1)
            const time = utcTimestamp(item.time)
            const point = points.get(time) ?? { time, values: {} }
            point.values[metric] = number(datum?.value)
            points.set(time, point)
        }
    }
    return {
        ...reportMeta(
            query,
            telemetryQuality(response.payload, false, sampleInterval).quality ?? {},
        ),
        ...(includeRows
            ? {
                  points: [...points.values()]
                      .toSorted((left, right) => compareStrings(left.time!, right.time!))
                      .slice(0, query.limit),
              }
            : {}),
        ...(values ? { values } : {}),
    }
}

const telemetryBody = (
    view: 'calculations' | 'events' | 'traces',
    time: { from: string; to: string },
    filters: readonly TelemetryFilter[],
    pagination: { limit?: number; offset?: string },
): Record<string, unknown> => ({
    dry: true,
    ...pagination,
    ...(pagination.offset ? { offsetDirection: 'next' } : {}),
    parameters: { datasets: [], filterCombination: 'and', filters },
    queryId: 'insight',
    timeframe: { from: Date.parse(time.from), to: Date.parse(time.to) },
    view,
})

const telemetryQuery = async (
    options: CloudflareWorkersObservabilityOptions,
    body: Record<string, unknown>,
    signal?: AbortSignal,
): Promise<TelemetryResponse> => {
    const { accountId, apiToken } = requireCredentials(options, 'Workers Observability')
    const response = await fetchWithRetry(
        options.fetch ?? globalThis.fetch,
        accountEndpoint(accountId, 'workers/observability/telemetry/query'),
        {
            body: JSON.stringify({
                ...body,
                parameters: {
                    ...(isRecord(body.parameters) ? body.parameters : {}),
                    datasets: options.datasets ?? [],
                },
            }),
            headers: {
                accept: 'application/json',
                authorization: `Bearer ${apiToken}`,
                'content-type': 'application/json',
            },
            method: 'POST',
            ...(signal ? { signal } : {}),
        },
    )
    const payload = await readJson(response, 'Cloudflare Workers Observability')
    const result = isRecord(payload) && isRecord(payload.result) ? payload.result : undefined
    if (!response.ok || !result) {
        throw apiError(payload, response.status, 'Cloudflare Workers Observability query failed')
    }
    return { payload, result }
}

/**
 * Workers levels map to canonical severities on read (`log` is `info`), and a canonical
 * severity filter matches every level that reads as it.
 */
const nativeLevels: Readonly<Record<LogSeverity, readonly string[]>> = {
    debug: ['debug'],
    error: ['error'],
    fatal: ['fatal', 'critical'],
    info: ['info', 'log'],
    trace: ['trace'],
    warn: ['warn', 'warning'],
}

const severityLookup = new Map<string, LogSeverity>([
    ['critical', 'fatal'],
    ['debug', 'debug'],
    ['error', 'error'],
    ['fatal', 'fatal'],
    ['info', 'info'],
    ['log', 'info'],
    ['trace', 'trace'],
    ['warn', 'warn'],
    ['warning', 'warn'],
])

const isLogSeverity = (value: unknown): value is LogSeverity =>
    typeof value === 'string' && Object.hasOwn(nativeLevels, value)

const logFilter = (filter: CanonicalLogFilter): TelemetryFilter => {
    if (filter.field !== 'severity') {
        return compileFilter(filter, `$metadata.${attributeKey(filter.field)}`)
    }
    const rawValues = Array.isArray(filter.value) ? filter.value : [filter.value]
    const values = rawValues.flatMap((value) =>
        isLogSeverity(value) ? nativeLevels[value] : [String(value)],
    )
    const negated = filter.operator === 'ne' || filter.operator === 'notIn'
    return compileFilter(
        {
            field: filter.field,
            operator: values.length === 1 ? (negated ? 'ne' : 'eq') : negated ? 'notIn' : 'in',
            value: values.length === 1 ? values[0]! : values,
        },
        '$metadata.level',
    )
}

const traceFilter = (filter: CanonicalTraceFilter): TelemetryFilter => {
    if (filter.field === 'status') {
        if (
            (filter.operator !== 'eq' && filter.operator !== 'ne') ||
            (filter.value !== 'ok' && filter.value !== 'error')
        ) {
            throw unsupported(
                'Cloudflare supports only eq and ne Trace status filters for ok and error',
            )
        }
        const error = (filter.operator === 'eq') === (filter.value === 'error')
        return {
            key: '$metadata.error',
            kind: 'filter',
            operation: error ? 'exists' : 'is_null',
            type: 'string',
        }
    }
    const key =
        filter.field === 'durationMs'
            ? '$metadata.traceDuration'
            : filter.field === 'name'
              ? '$metadata.spanName'
              : `$metadata.${attributeKey(filter.field)}`
    return compileFilter(filter, key)
}

const attributeKey = (field: string): string =>
    field.startsWith('attributes.') ? field.slice('attributes.'.length) : field

const operations: Readonly<Record<string, string>> = { in: 'in', ne: 'neq', notIn: 'not_in' }

const compileFilter = (
    filter: Pick<CanonicalLogFilter | CanonicalTraceFilter, 'field' | 'operator' | 'value'>,
    key: string,
): TelemetryFilter => {
    const values = Array.isArray(filter.value) ? filter.value : [filter.value]
    const type = typeof values[0]
    if (
        values.length === 0 ||
        (type !== 'boolean' && type !== 'number' && type !== 'string') ||
        values.some((value) => typeof value !== type)
    ) {
        throw unsupported(`Cloudflare ${filter.field} filters require values of one scalar type`)
    }
    return telemetryFilter(
        key,
        operations[filter.operator] ?? filter.operator,
        values.length === 1 ? values[0]! : values.join(','),
        type,
    )
}

const telemetryFilter = (
    key: string,
    operation: string,
    value: boolean | number | string,
    type: TelemetryFilter['type'] = scalarType(value),
): TelemetryFilter => ({ key, kind: 'filter', operation, type, value })

const scalarType = (value: boolean | number | string): TelemetryFilter['type'] =>
    typeof value === 'boolean' ? 'boolean' : typeof value === 'number' ? 'number' : 'string'

const ignoredMetadata = new Set(['id', 'level', 'message', 'service', 'spanId', 'traceId'])

const logRecord = (value: unknown): LogRecord => {
    const event = isRecord(value) ? value : undefined
    const metadata = isRecord(event?.$metadata) ? event.$metadata : undefined
    const timestamp = number(event?.timestamp)
    if (!event || !metadata || typeof metadata.id !== 'string' || timestamp === null) {
        throw malformed('Cloudflare Workers Logs returned a malformed event')
    }
    const attributes: Record<string, unknown> = {}
    let hasAttributes = false
    for (const key in metadata) {
        if (Object.hasOwn(metadata, key) && !ignoredMetadata.has(key)) {
            attributes[key] = metadata[key]
            hasAttributes = true
        }
    }
    if (typeof event.dataset === 'string') {
        attributes.dataset = event.dataset
        hasAttributes = true
    }
    if (isRecord(event.$workers)) {
        attributes.workers = event.$workers
        hasAttributes = true
    }
    const body = event.source ?? metadata.message ?? metadata.error
    const severity =
        typeof metadata.level === 'string'
            ? severityLookup.get(metadata.level.toLowerCase())
            : undefined
    return {
        ...(hasAttributes ? { attributes } : {}),
        ...(body === undefined ? {} : { body }),
        id: metadata.id,
        ...(typeof metadata.service === 'string' ? { service: metadata.service } : {}),
        ...(severity ? { severity } : {}),
        ...(typeof metadata.level === 'string' ? { severityText: metadata.level } : {}),
        ...(typeof metadata.spanId === 'string' ? { spanId: metadata.spanId } : {}),
        timestamp: new Date(timestamp).toISOString(),
        ...(typeof metadata.traceId === 'string' ? { traceId: metadata.traceId } : {}),
    }
}

const traceRecord = (value: unknown): TraceRecord => {
    const trace = isRecord(value) ? value : undefined
    const start = number(trace?.traceStartMs)
    const end = number(trace?.traceEndMs)
    const duration = number(trace?.traceDurationMs)
    const spans = number(trace?.spans)
    const services = Array.isArray(trace?.service)
        ? trace.service.filter((service): service is string => typeof service === 'string')
        : undefined
    if (
        !trace ||
        typeof trace.traceId !== 'string' ||
        start === null ||
        end === null ||
        duration === null ||
        spans === null ||
        !services
    ) {
        throw malformed('Cloudflare Workers Traces returned a malformed trace')
    }
    const errors = Array.isArray(trace.errors)
        ? trace.errors.filter((error): error is string => typeof error === 'string')
        : []
    return {
        attributes: {
            ...(errors.length > 0 ? { errors } : {}),
            ...(typeof trace.rootSpanName === 'string' ? { rootSpanName: trace.rootSpanName } : {}),
            services,
        },
        durationMs: duration,
        endTime: new Date(end).toISOString(),
        ...(typeof trace.rootTransactionName === 'string'
            ? { name: trace.rootTransactionName }
            : typeof trace.rootSpanName === 'string'
              ? { name: trace.rootSpanName }
              : {}),
        ...(services.length === 1 ? { service: services[0] } : {}),
        spanCount: spans,
        startTime: new Date(start).toISOString(),
        status: errors.length > 0 ? 'error' : 'ok',
        traceId: trace.traceId,
    }
}

const bucketMilliseconds = { day: 86_400_000, hour: 3_600_000, minute: 60_000, week: 604_800_000 }

const telemetryGranularity = (query: NormalizedMetricQuery): number => {
    if (query.grain === 'auto') {
        throw unsupported('Cloudflare Workers metric rows require an explicit time grain')
    }
    if (query.grain === 'month' || query.grain === 'year') {
        throw unsupported(`Cloudflare Workers metrics do not support ${query.grain} buckets`)
    }
    const duration = Date.parse(query.time.to) - Date.parse(query.time.from)
    return Math.max(1, Math.ceil(duration / bucketMilliseconds[query.grain]))
}

const telemetryQuality = (
    payload: unknown,
    truncated = false,
    resultInterval = 1,
): { quality?: QueryQuality } => {
    const result = isRecord(payload) && isRecord(payload.result) ? payload.result : undefined
    const statistics = isRecord(result?.statistics) ? result.statistics : undefined
    const run = isRecord(result?.run) ? result.run : undefined
    const interval = Math.max(number(statistics?.abr_level) ?? 1, resultInterval)
    const status = run?.status
    const errors = graphqlErrors(payload)
    const warnings = [
        ...errors.map((error) => ({
            code: String(error.extensions?.code ?? error.code ?? 'cloudflare-telemetry-error'),
            message: error.message ?? 'Cloudflare returned a telemetry error',
        })),
        ...(truncated
            ? [
                  {
                      code: 'cloudflare-log-truncated',
                      message: 'Cloudflare truncated at least one Workers log event',
                  },
              ]
            : []),
    ]
    const quality: QueryQuality = {
        ...sampledQuality(interval),
        ...(warnings.length > 0 || (status !== undefined && status !== 'COMPLETED')
            ? { partial: true }
            : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
    }
    return Object.keys(quality).length > 0 ? { quality } : {}
}
