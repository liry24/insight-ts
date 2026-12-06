import { InsightError, invalidConfiguration, unsupported } from '../../core/errors.ts'
import { isRecord, textEncoder } from '../../core/shared.ts'
import type { Event, EventDestination } from '../../core/types.ts'
import {
    defineMetricAdapter,
    type CanonicalWhere,
    type MetricHistoryOptions,
    type MetricPoint,
    type NormalizedMetricQuery,
} from '../../metrics/index.ts'
import { fetchWithRetry } from '../shared/fetch-with-retry.ts'
import {
    accountEndpoint,
    apiError,
    malformed,
    number,
    readJson,
    reportMeta,
    requireCredentials,
    requireUtc,
    rowDimensions,
    sampledQuality,
    utcTimestamp,
    type CloudflareCredentials,
} from './shared.ts'

export interface CloudflareAnalyticsEngineBinding {
    writeDataPoint(point: { blobs?: string[]; doubles?: number[]; indexes?: string[] }): void
}

/** Write events through a Workers binding, read them through the SQL API, or both. */
export interface CloudflareAnalyticsEngineOptions extends CloudflareCredentials {
    binding?: CloudflareAnalyticsEngineBinding
    /** The dataset name to query. Reading requires it. */
    dataset?: string
    /** History capture for this adapter. Defaults to daily `events`. */
    history?: false | MetricHistoryOptions
}

export type CloudflareAnalyticsEngineProvider<TOptions extends CloudflareAnalyticsEngineOptions> = {
    readonly adapters: TOptions extends { dataset: string }
        ? { readonly analyticsEngine: ReturnType<typeof analyticsEngineAdapter> }
        : Record<never, never>
    readonly events?: EventDestination
    readonly id: 'cloudflare-analytics-engine'
}

const maximumIndexBytes = 96
const maximumBlobBytes = 16 * 1024
const retentionMonths = 3

export const cloudflareAnalyticsEngine = <const TOptions extends CloudflareAnalyticsEngineOptions>(
    options: TOptions,
): CloudflareAnalyticsEngineProvider<TOptions> => {
    if (options.dataset === undefined && options.binding === undefined) {
        throw invalidConfiguration('Cloudflare Analytics Engine requires a dataset or binding')
    }
    const provider = {
        adapters:
            options.dataset === undefined
                ? {}
                : {
                      analyticsEngine: analyticsEngineAdapter({
                          ...(options.accountId === undefined
                              ? {}
                              : { accountId: options.accountId }),
                          ...(options.apiToken === undefined ? {} : { apiToken: options.apiToken }),
                          dataset: options.dataset,
                          ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
                          ...(options.history === undefined ? {} : { history: options.history }),
                      }),
                  },
        ...(options.binding === undefined
            ? {}
            : { events: analyticsEngineEvents(options.binding) }),
        id: 'cloudflare-analytics-engine',
    }
    // The adapter map follows the same `dataset` predicate as `CloudflareAnalyticsEngineProvider`.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return provider as unknown as CloudflareAnalyticsEngineProvider<TOptions>
}

const analyticsEngineAdapter = (
    options: { dataset: string; history?: false | MetricHistoryOptions } & CloudflareCredentials,
) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(options.dataset)) {
        throw invalidConfiguration('Analytics Engine dataset must be a SQL identifier')
    }
    const fetcher = options.fetch ?? globalThis.fetch
    return defineMetricAdapter({
        dimensions: {
            name: { operators: ['eq'], type: 'string' },
            time: { operators: [], type: 'datetime' },
        },
        async execute(query, context) {
            const { signal } = context
            const { accountId, apiToken } = requireCredentials(options, 'Analytics Engine')
            requireUtc(query, 'Analytics Engine')
            const dimensions = rowDimensions(query)
            if (
                dimensions.length > 1 ||
                (dimensions.length === 1 && dimensions[0] !== 'time' && dimensions[0] !== 'name')
            ) {
                throw unsupported(
                    'Analytics Engine supports aggregate, time series, or name breakdown queries',
                )
            }
            const earliest = context.now()
            earliest.setUTCMonth(earliest.getUTCMonth() - retentionMonths)
            if (Date.parse(query.time.from) < earliest.getTime()) {
                throw unsupported(
                    `Analytics Engine queries cannot start beyond its ${retentionMonths}-month retention`,
                )
            }
            const nameFilter = compileNameFilter(query.where)
            const dimension = dimensions[0]
            const request = async (projection: 'aggregate' | 'rows') => {
                const response = await fetchWithRetry(
                    fetcher,
                    accountEndpoint(accountId, 'analytics_engine/sql'),
                    {
                        body: sql(options.dataset, query, projection, dimension, nameFilter),
                        headers: { authorization: `Bearer ${apiToken}` },
                        method: 'POST',
                        ...(signal ? { signal } : {}),
                    },
                )
                const payload = await readJson(response, 'Cloudflare Analytics Engine')
                if (!response.ok) {
                    throw apiError(
                        payload,
                        response.status,
                        'Cloudflare Analytics Engine query failed',
                    )
                }
                const data = isRecord(payload) ? payload.data : undefined
                const expectedDimension = projection === 'aggregate' ? undefined : dimension
                if (!Array.isArray(data) || !data.every((row) => isRow(row, expectedDimension))) {
                    throw malformed('Cloudflare Analytics Engine returned malformed rows')
                }
                return data
            }
            const [aggregate, rows] = await Promise.all([
                query.projection === 'rows' ? undefined : request('aggregate'),
                query.projection === 'aggregate' ? undefined : request('rows'),
            ])
            let maxInterval = 1
            for (const row of aggregate ?? []) {
                maxInterval = Math.max(maxInterval, number(row.sampleInterval) ?? 1)
            }
            const points = rows?.map((row): MetricPoint => {
                maxInterval = Math.max(maxInterval, number(row.sampleInterval) ?? 1)
                return {
                    ...(dimension === 'name' ? { dimensions: { name: String(row.name) } } : {}),
                    ...(dimension === 'time' ? { time: utcTimestamp(row.time) } : {}),
                    values: { events: number(row.events) },
                }
            })
            return {
                ...reportMeta(query, sampledQuality(maxInterval)),
                ...(aggregate ? { values: { events: number(aggregate[0]?.events) ?? 0 } } : {}),
                ...(points ? { points } : {}),
            }
        },
        history: options.history ?? {},
        metrics: {
            events: { aggregation: 'count', unit: '{event}' },
        },
    })
}

const sql = (
    dataset: string,
    query: NormalizedMetricQuery,
    projection: 'aggregate' | 'rows',
    dimension: string | undefined,
    nameFilter: string | undefined,
): string => {
    const where = [
        `timestamp >= toDateTime('${sqlTime(query.time.from)}')`,
        `timestamp < toDateTime('${sqlTime(query.time.to)}')`,
        ...(nameFilter === undefined ? [] : [`blob1 = '${sqlString(nameFilter)}'`]),
    ].join(' AND ')
    const limit = query.limit ?? 10_000
    const measures = 'SUM(_sample_interval) AS events, MAX(_sample_interval) AS sampleInterval'
    if (projection === 'aggregate') {
        return `SELECT ${measures} FROM ${dataset} WHERE ${where} FORMAT JSON`
    }
    if (dimension === 'name') {
        return `SELECT blob1 AS name, ${measures} FROM ${dataset} WHERE ${where} GROUP BY blob1 ORDER BY events DESC LIMIT ${limit} FORMAT JSON`
    }
    const unit = query.grain === 'auto' ? 'DAY' : query.grain.toUpperCase()
    return `SELECT toStartOfInterval(timestamp, INTERVAL '1' ${unit}) AS time, ${measures} FROM ${dataset} WHERE ${where} GROUP BY time ORDER BY time ASC LIMIT ${limit} FORMAT JSON`
}

const compileNameFilter = (filter: CanonicalWhere | undefined): string | undefined => {
    if (filter === undefined) return undefined
    if ('field' in filter && filter.field === 'name' && typeof filter.value === 'string') {
        return filter.value
    }
    throw unsupported('Analytics Engine supports only an equality filter on event name')
}

const isRow = (value: unknown, dimension: string | undefined): value is Record<string, unknown> => {
    if (
        !isRecord(value) ||
        number(value.events) === null ||
        number(value.sampleInterval) === null
    ) {
        return false
    }
    if (dimension === 'name') return typeof value.name === 'string'
    if (dimension === 'time') return typeof value.time === 'string'
    return true
}

const sqlTime = (value: string): string => value.slice(0, 19).replace('T', ' ')

const sqlString = (value: string): string => value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")

const utf8Bytes = (value: string): number => textEncoder.encode(value).byteLength

/** Write each event as one data point: index `name:<event>`, blobs name, properties, origin. */
const analyticsEngineEvents = (binding: CloudflareAnalyticsEngineBinding): EventDestination => ({
    track(event: Event) {
        const index = `name:${event.name}`
        if (event.name.length === 0 || utf8Bytes(index) > maximumIndexBytes) {
            throw new InsightError(
                'INVALID_EVENT',
                `Analytics Engine event names must be 1 to ${maximumIndexBytes - 5} bytes`,
            )
        }
        const blobs = [event.name, JSON.stringify(event.properties), event.origin]
        if (blobs.reduce((total, blob) => total + utf8Bytes(blob), 0) > maximumBlobBytes) {
            throw new InsightError(
                'INVALID_EVENT',
                `Analytics Engine event data exceeds ${maximumBlobBytes} bytes`,
            )
        }
        binding.writeDataPoint({ blobs, indexes: [index] })
    },
})
