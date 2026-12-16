import { defineMetricAdapter, type MetricHistoryOptions } from '../../core/adapter.ts'
import { unsupported } from '../../core/errors.ts'
import { sortRows } from '../../core/rows.ts'
import type {
    MetricAdapterOutput,
    MetricRow,
    NormalizedMetricQuery,
    QueryQuality,
} from '../../core/schema.ts'
import { compareStrings, isRecord } from '../../core/shared.ts'
import { dayMs, hourMs, minuteMs, weekMs } from '../../core/time.ts'
import { postRequest } from '../shared/http.ts'
import {
    accountEndpoint,
    apiError,
    captureResult,
    createBatcher,
    credentialDiagnostics,
    graphqlErrors,
    malformed,
    number,
    partialError,
    reportMeta,
    requireCredentials,
    requireUtc,
    text,
    utcTimestamp,
    withSampling,
    type CloudflareCredentials,
    type Credentials,
} from './shared.ts'

/** The options of `cloudflareWorkersObservability`. The API token needs Workers Observability Read. */
export interface CloudflareWorkersObservabilityOptions extends CloudflareCredentials {
    /** Telemetry datasets to query. Defaults to every dataset of the account. */
    datasets?: readonly string[]
    /** History capture. Defaults to `workerInvocations` in UTC day and hour buckets. */
    history?: false | MetricHistoryOptions
}

interface TelemetryResponse {
    payload: unknown
    result: Record<string, unknown>
}

interface MetricRequest {
    batchKey: string
    calculations: readonly Record<string, unknown>[]
    credentials: Credentials
    granularity: number | undefined
    query: NormalizedMetricQuery
}

/** The most buckets one telemetry query returns. */
const maximumBuckets = 1000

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
        // Group by granularity; aggregate-only requests hitchhike on the first timeseries group.
        const groups = new Map<number, { indices: number[]; requests: MetricRequest[] }>()
        const aggregateOnly: { index: number; request: MetricRequest }[] = []
        for (const [index, request] of requests.entries()) {
            if (request.granularity === undefined) {
                aggregateOnly.push({ index, request })
            } else {
                const existing = groups.get(request.granularity)
                if (existing) {
                    existing.indices.push(index)
                    existing.requests.push(request)
                } else {
                    groups.set(request.granularity, { indices: [index], requests: [request] })
                }
            }
        }
        const batches: { indices: number[]; requests: MetricRequest[] }[] = [...groups.values()]
        if (aggregateOnly.length > 0) {
            const target = batches[0]
            if (target) {
                for (const item of aggregateOnly) {
                    target.indices.push(item.index)
                    target.requests.push(item.request)
                }
            } else {
                batches.push({
                    indices: aggregateOnly.map((item) => item.index),
                    requests: aggregateOnly.map((item) => item.request),
                })
            }
        }
        const results: PromiseSettledResult<MetricAdapterOutput>[] = []
        await Promise.all(
            batches.map(async (group) => {
                try {
                    const response = await telemetryQuery(options, group.requests, signal)
                    for (const [position, index] of group.indices.entries()) {
                        results[index] = captureResult(() =>
                            metricReport(group.requests[position]!.query, response),
                        )
                    }
                } catch (reason) {
                    for (const index of group.indices) {
                        results[index] = { reason, status: 'rejected' }
                    }
                }
            }),
        )
        return results
    })
    return defineMetricAdapter({
        execute(query, { signal }) {
            const credentials = requireCredentials(options, 'Workers Observability')
            return batch(metricRequest(options, query, credentials), signal)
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

/**
 * Requests for the same account, range, datasets, and buckets share one telemetry query, whatever
 * parts each needs: the query returns the aggregate and the series together.
 */
const metricRequest = (
    options: CloudflareWorkersObservabilityOptions,
    query: NormalizedMetricQuery,
    credentials: Credentials,
): MetricRequest => {
    requireUtc(query, 'Workers metrics')
    const calculations = query.metrics.map((metric) =>
        metric === 'workerInvocations'
            ? { alias: metric, operator: 'count' }
            : { alias: metric, key: '$metadata.duration', keyType: 'number', operator: 'p95' },
    )
    const granularity = query.include.rows ? telemetryGranularity(query) : undefined
    return {
        batchKey: JSON.stringify([
            credentials.key,
            query.time.from,
            query.time.to,
            options.datasets ?? [],
        ]),
        calculations,
        credentials,
        granularity,
        query,
    }
}

const metricBody = (
    options: CloudflareWorkersObservabilityOptions,
    requests: readonly MetricRequest[],
): object => {
    const first = requests[0]!
    const calculations = new Map<string, Record<string, unknown>>()
    let aggregate = false
    for (const request of requests) {
        if (request.query.include.aggregate) aggregate = true
        for (const calculation of request.calculations) {
            calculations.set(text(calculation.alias), calculation)
        }
    }
    const granularity = requests.find((request) => request.granularity !== undefined)?.granularity
    const rows = granularity !== undefined
    return {
        chart: rows,
        chartType: rows ? (aggregate ? 'timeseries_and_aggregate' : 'timeseries') : 'aggregate',
        dry: true,
        ...(rows ? { granularity } : { ignoreSeries: true }),
        parameters: {
            calculations: [...calculations.values()],
            datasets: options.datasets ?? [],
            filterCombination: 'and',
            filters: [
                {
                    key: '$metadata.type',
                    kind: 'filter',
                    operation: 'eq',
                    type: 'string',
                    value: 'cf-worker-event',
                },
            ],
        },
        queryId: 'insight',
        timeframe: { from: Date.parse(first.query.time.from), to: Date.parse(first.query.time.to) },
        view: 'calculations',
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
    let aggregate: Record<string, number | null> | undefined
    if (query.include.aggregate) {
        aggregate = {}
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
            if (!isRecord(entry) || typeof entry.time !== 'string') {
                throw malformed('Cloudflare Workers metrics returned a malformed series')
            }
            const datum =
                Array.isArray(entry.data) && isRecord(entry.data[0]) ? entry.data[0] : undefined
            sampleInterval = Math.max(sampleInterval, number(datum?.sampleInterval) ?? 1)
            const time = utcTimestamp(entry.time)
            let row = rows.get(time)
            if (!row) {
                // A bucket one series lacks is null for that Metric, not missing.
                const metrics: Record<string, number | null> = {}
                for (const selected of query.metrics) metrics[selected] = null
                row = { metrics, time }
                rows.set(time, row)
            }
            row.metrics[metric] = number(datum?.value)
        }
    }
    const output: MetricAdapterOutput = reportMeta(
        query,
        telemetryQuality(response.payload, sampleInterval),
    )
    if (aggregate) output.aggregate = aggregate
    if (includeRows) {
        // Every bucket of the range is returned, so any order applies in memory.
        const series = [...rows.values()]
        const ordered = query.orderBy
            ? sortRows(series, query.orderBy)
            : series.toSorted((left, right) => compareStrings(left.time!, right.time!))
        output.rows = query.limit === undefined ? ordered : ordered.slice(0, query.limit)
    }
    return output
}

const telemetryQuery = async (
    options: CloudflareWorkersObservabilityOptions,
    requests: readonly MetricRequest[],
    signal?: AbortSignal,
): Promise<TelemetryResponse> => {
    // Requests of one batch share their account and token.
    const { accountId, apiToken } = requests[0]!.credentials
    const { payload, response } = await postRequest(
        options.fetch ?? globalThis.fetch,
        accountEndpoint(accountId, 'workers/observability/telemetry/query'),
        {
            body: metricBody(options, requests),
            product: 'Cloudflare Workers Observability',
            provider: 'cloudflare',
            signal,
            token: apiToken,
        },
    )
    const result = isRecord(payload) && isRecord(payload.result) ? payload.result : undefined
    if (!response.ok || !result) {
        throw apiError(payload, response.status, 'Cloudflare Workers Observability query failed')
    }
    return { payload, result }
}

const bucketMilliseconds = { day: dayMs, hour: hourMs, minute: minuteMs, week: weekMs }

const telemetryGranularity = (query: NormalizedMetricQuery): number => {
    if (query.grain === undefined) {
        throw unsupported('Cloudflare Workers metric rows require time.grain')
    }
    if (query.grain === 'month' || query.grain === 'year') {
        throw unsupported(`Cloudflare Workers metrics do not support ${query.grain} buckets`)
    }
    const duration = Date.parse(query.time.to) - Date.parse(query.time.from)
    const buckets = Math.max(1, Math.ceil(duration / bucketMilliseconds[query.grain]))
    if (buckets > maximumBuckets) {
        throw unsupported(
            `Cloudflare Workers metrics return at most ${maximumBuckets} buckets; use a coarser grain or a shorter range`,
        )
    }
    return buckets
}

const telemetryQuality = (payload: unknown, resultInterval: number): QueryQuality => {
    const result = isRecord(payload) && isRecord(payload.result) ? payload.result : undefined
    const statistics = isRecord(result?.statistics) ? result.statistics : undefined
    const status = isRecord(result?.run) ? result.run.status : undefined
    const interval = Math.max(number(statistics?.abr_level) ?? 1, resultInterval)
    const warnings = graphqlErrors(payload).map((error) => partialError('telemetry', error))
    const partial = warnings.length > 0 || (status !== undefined && status !== 'COMPLETED')
    const quality: QueryQuality = {}
    if (partial) quality.partial = true
    if (warnings.length > 0) quality.warnings = warnings
    return withSampling(interval, quality)
}
