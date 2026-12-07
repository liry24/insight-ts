import { defineMetricAdapter } from '../../core/adapter.ts'
import { unsupported } from '../../core/errors.ts'
import type { MetricHistoryOptions } from '../../core/materialize.ts'
import { sortRows } from '../../core/rows.ts'
import type {
    MetricAdapterOutput,
    MetricRow,
    NormalizedMetricQuery,
    QueryQuality,
} from '../../core/schema.ts'
import { compareStrings, isRecord } from '../../core/shared.ts'
import { fetchWithRetry } from '../shared/fetch-with-retry.ts'
import {
    accountEndpoint,
    apiError,
    captureResult,
    createBatcher,
    credentialDiagnostics,
    graphqlErrors,
    malformed,
    number,
    readJson,
    reportMeta,
    requireCredentials,
    requireUtc,
    partialError,
    text,
    utcTimestamp,
    withSampling,
    type CloudflareCredentials,
} from './shared.ts'

/** The options of `cloudflareWorkersObservability`. The API token needs Workers Observability Read. */
export interface CloudflareWorkersObservabilityOptions extends CloudflareCredentials {
    /** Telemetry datasets to query. Defaults to every dataset of the account. */
    datasets?: readonly string[]
    /** History capture. Defaults to `workerInvocations` in UTC day and hour buckets. */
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

/**
 * Query Workers invocation Metrics through the Workers Observability telemetry API. Rows need a
 * grain of a minute to a week.
 */
export const cloudflareWorkersObservability = (
    options: CloudflareWorkersObservabilityOptions = {},
) =>
    ({
        adapters: { workersMetrics: workersMetricsAdapter(options) },
        id: 'cloudflare-workers-observability',
        validate: () => credentialDiagnostics(options, 'Workers Observability'),
    }) as const

export type CloudflareWorkersObservabilityProvider = ReturnType<
    typeof cloudflareWorkersObservability
>

const workersMetricsAdapter = (options: CloudflareWorkersObservabilityOptions) => {
    const batch = createBatcher<MetricRequest, MetricAdapterOutput>(async (requests, signal) => {
        const response = await telemetryQuery(options, metricBody(requests), signal)
        return requests.map(({ query }) => captureResult(() => metricReport(query, response)))
    })
    return defineMetricAdapter({
        execute(query, { signal }) {
            requireCredentials(options, 'Workers Observability')
            return batch(metricRequest(options, query), signal)
        },
        history: options.history ?? { grains: ['day', 'hour'] },
        metrics: {
            /** 95th percentile Worker invocation duration in milliseconds. Not additive. */
            workerDurationP95: {
                aggregation: { kind: 'percentile', quantile: 0.95 },
                description: '95th percentile Worker invocation duration',
                unit: 'ms',
            },
            /** Worker invocations. Additive across time. */
            workerInvocations: {
                aggregation: 'count',
                description: 'Worker invocations',
                unit: '{request}',
            },
        },
    })
}

const metricRequest = (
    options: CloudflareWorkersObservabilityOptions,
    query: NormalizedMetricQuery,
): MetricRequest => {
    requireUtc(query, 'Workers metrics')
    const calculations = query.metrics.map((metric) =>
        metric === 'workerInvocations'
            ? { alias: metric, operator: 'count' }
            : { alias: metric, key: '$metadata.duration', keyType: 'number', operator: 'p95' },
    )
    const includeRows = query.include.rows
    const granularity = includeRows ? telemetryGranularity(query) : undefined
    const filters = [telemetryFilter('$metadata.type', 'eq', 'cf-worker-event')]
    const parameters = { datasets: options.datasets ?? [], filterCombination: 'and', filters }
    const base = {
        ...telemetryBody(query.time, filters),
        chart: includeRows,
        chartType: includeRows
            ? query.include.aggregate
                ? 'timeseries_and_aggregate'
                : 'timeseries'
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
    const includeRows = query.include.rows
    const aggregate: Record<string, number | null> | undefined = query.include.aggregate
        ? {}
        : undefined
    if (aggregate) {
        for (const metric of query.metrics) aggregate[metric] = null
    }
    const rows = new Map<string, MetricRow & { metrics: Record<string, number | null> }>()
    let sampleInterval = 1
    for (const value of response.result.calculations) {
        const calculation = isRecord(value) ? value : undefined
        const metric = text(calculation?.alias) || text(calculation?.calculation)
        if (!query.metrics.includes(metric)) continue
        if (aggregate) {
            const aggregates = Array.isArray(calculation?.aggregates) ? calculation.aggregates : []
            const first = isRecord(aggregates[0]) ? aggregates[0] : undefined
            aggregate[metric] = number(first?.value)
            sampleInterval = Math.max(sampleInterval, number(first?.sampleInterval) ?? 1)
        }
        const series = includeRows && Array.isArray(calculation?.series) ? calculation.series : []
        for (const entry of series) {
            const item = isRecord(entry) ? entry : undefined
            if (typeof item?.time !== 'string' || !Array.isArray(item.data)) continue
            const datum = isRecord(item.data[0]) ? item.data[0] : undefined
            sampleInterval = Math.max(sampleInterval, number(datum?.sampleInterval) ?? 1)
            const time = utcTimestamp(item.time)
            const row = rows.get(time) ?? { metrics: {}, time }
            row.metrics[metric] = number(datum?.value)
            rows.set(time, row)
        }
    }
    const series = [...rows.values()].toSorted((left, right) =>
        compareStrings(left.time!, right.time!),
    )
    return {
        ...reportMeta(query, telemetryQuality(response.payload, sampleInterval).quality ?? {}),
        ...(aggregate ? { aggregate } : {}),
        // Every bucket of the range is returned, so any order applies in memory.
        ...(includeRows
            ? {
                  rows: (query.orderBy ? sortRows(series, query.orderBy) : series).slice(
                      0,
                      query.limit,
                  ),
              }
            : {}),
    }
}

const telemetryBody = (
    time: { from: string; to: string },
    filters: readonly TelemetryFilter[],
): Record<string, unknown> => ({
    dry: true,
    parameters: { datasets: [], filterCombination: 'and', filters },
    queryId: 'insight',
    timeframe: { from: Date.parse(time.from), to: Date.parse(time.to) },
    view: 'calculations',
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
        { provider: 'cloudflare' },
    )
    const payload = await readJson(response, 'Cloudflare Workers Observability')
    const result = isRecord(payload) && isRecord(payload.result) ? payload.result : undefined
    if (!response.ok || !result) {
        throw apiError(payload, response.status, 'Cloudflare Workers Observability query failed')
    }
    return { payload, result }
}

const telemetryFilter = (
    key: string,
    operation: string,
    value: boolean | number | string,
): TelemetryFilter => ({
    key,
    kind: 'filter',
    operation,
    type: typeof value === 'boolean' ? 'boolean' : typeof value === 'number' ? 'number' : 'string',
    value,
})

const bucketMilliseconds = { day: 86_400_000, hour: 3_600_000, minute: 60_000, week: 604_800_000 }

const telemetryGranularity = (query: NormalizedMetricQuery): number => {
    if (query.grain === undefined) {
        throw unsupported('Cloudflare Workers metric rows require time.grain')
    }
    if (query.grain === 'month' || query.grain === 'year') {
        throw unsupported(`Cloudflare Workers metrics do not support ${query.grain} buckets`)
    }
    const duration = Date.parse(query.time.to) - Date.parse(query.time.from)
    return Math.max(1, Math.ceil(duration / bucketMilliseconds[query.grain]))
}

const telemetryQuality = (payload: unknown, resultInterval = 1): { quality?: QueryQuality } => {
    const result = isRecord(payload) && isRecord(payload.result) ? payload.result : undefined
    const statistics = isRecord(result?.statistics) ? result.statistics : undefined
    const run = isRecord(result?.run) ? result.run : undefined
    const interval = Math.max(number(statistics?.abr_level) ?? 1, resultInterval)
    const status = run?.status
    const warnings = graphqlErrors(payload).map((error) => partialError('telemetry', error))
    const quality: QueryQuality = withSampling(interval, {
        ...(warnings.length > 0 || (status !== undefined && status !== 'COMPLETED')
            ? { partial: true }
            : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
    })
    return Object.keys(quality).length > 0 ? { quality } : {}
}
