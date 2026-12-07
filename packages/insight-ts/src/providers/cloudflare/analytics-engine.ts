import { defineMetricAdapter } from '../../core/adapter.ts'
import { invalidConfiguration, unsupported, type InsightError } from '../../core/errors.ts'
import type { MetricHistoryOptions } from '../../core/materialize.ts'
import type { CanonicalWhere, MetricRow, NormalizedMetricQuery } from '../../core/schema.ts'
import { isRecord } from '../../core/shared.ts'
import { fetchWithRetry } from '../shared/fetch-with-retry.ts'
import {
    accountEndpoint,
    apiError,
    credentialDiagnostics,
    malformed,
    number,
    readJson,
    reportMeta,
    requireCredentials,
    requireUtc,
    sampledQuality,
    utcTimestamp,
    type CloudflareCredentials,
} from './shared.ts'

/** Read events that `cloudflareAnalyticsEngineEvents` wrote, through the SQL API. */
export interface CloudflareAnalyticsEngineOptions extends CloudflareCredentials {
    /** The dataset to query, as bound to the Worker that writes it. */
    dataset: string
    /** History capture for this adapter. Defaults to `events` in day and hour buckets. */
    history?: false | MetricHistoryOptions
}

/** The Provider `cloudflareAnalyticsEngine` returns, with the `analyticsEngine` adapter. */
export interface CloudflareAnalyticsEngineProvider {
    readonly adapters: { readonly analyticsEngine: ReturnType<typeof analyticsEngineAdapter> }
    readonly id: 'cloudflare-analytics-engine'
    validate(): readonly InsightError[]
}

const maximumRows = 10_000
const retentionMonths = 3

/**
 * Query an Analytics Engine dataset that `cloudflareAnalyticsEngineEvents` writes. Sampled
 * results are corrected for sampling and carry an `INSIGHT_W6001` warning.
 */
export const cloudflareAnalyticsEngine = (
    options: CloudflareAnalyticsEngineOptions,
): CloudflareAnalyticsEngineProvider => {
    if (!isRecord(options) || typeof options.dataset !== 'string') {
        throw invalidConfiguration('Cloudflare Analytics Engine requires a dataset')
    }
    return {
        adapters: {
            analyticsEngine: analyticsEngineAdapter({
                ...(options.accountId === undefined ? {} : { accountId: options.accountId }),
                ...(options.apiToken === undefined ? {} : { apiToken: options.apiToken }),
                dataset: options.dataset,
                ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
                ...(options.history === undefined ? {} : { history: options.history }),
            }),
        },
        id: 'cloudflare-analytics-engine',
        validate: () => credentialDiagnostics(options, 'Analytics Engine'),
    }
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
            /** The event name written as the data point's index. */
            name: { description: 'Event name', operators: ['eq'], type: 'string' },
        },
        async execute(query, context) {
            const { signal } = context
            const { accountId, apiToken } = requireCredentials(options, 'Analytics Engine')
            requireUtc(query, 'Analytics Engine')
            if (query.include.rows && query.grain !== undefined && query.dimensions.length > 0) {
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
            const request = async (part: 'aggregate' | 'rows') => {
                const response = await fetchWithRetry(
                    fetcher,
                    accountEndpoint(accountId, 'analytics_engine/sql'),
                    {
                        body: sql(options.dataset, query, part, nameFilter),
                        headers: { authorization: `Bearer ${apiToken}` },
                        method: 'POST',
                        ...(signal ? { signal } : {}),
                    },
                    { provider: 'cloudflare' },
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
                if (
                    !Array.isArray(data) ||
                    !data.every((row) => isRow(row, part === 'rows' ? query : undefined))
                ) {
                    throw malformed('Cloudflare Analytics Engine returned malformed rows')
                }
                return data
            }
            const [aggregate, rows] = await Promise.all([
                query.include.aggregate ? request('aggregate') : undefined,
                query.include.rows ? request('rows') : undefined,
            ])
            let maxInterval = 1
            for (const row of aggregate ?? []) {
                maxInterval = Math.max(maxInterval, number(row.sampleInterval) ?? 1)
            }
            const grouped = query.dimensions.includes('name')
            const resultRows = rows?.map((row): MetricRow => {
                maxInterval = Math.max(maxInterval, number(row.sampleInterval) ?? 1)
                return {
                    ...(grouped ? { dimensions: { name: String(row.name) } } : {}),
                    metrics: { events: number(row.events) },
                    ...(query.grain === undefined ? {} : { time: utcTimestamp(row.time) }),
                }
            })
            return {
                ...reportMeta(query, sampledQuality(maxInterval)),
                ...(aggregate ? { aggregate: { events: number(aggregate[0]?.events) ?? 0 } } : {}),
                ...(resultRows ? { rows: resultRows } : {}),
            }
        },
        history: options.history ?? { grains: ['day', 'hour'] },
        metrics: {
            /** Events written to the dataset, corrected for sampling. Additive. */
            events: {
                aggregation: 'count',
                description: 'Events written to the dataset, corrected for sampling',
                sortable: true,
                unit: '{event}',
            },
        },
    })
}

const sql = (
    dataset: string,
    query: NormalizedMetricQuery,
    part: 'aggregate' | 'rows',
    nameFilter: string | undefined,
): string => {
    const where = [
        `timestamp >= toDateTime('${sqlTime(query.time.from)}')`,
        `timestamp < toDateTime('${sqlTime(query.time.to)}')`,
        ...(nameFilter === undefined ? [] : [`blob1 = '${sqlString(nameFilter)}'`]),
    ].join(' AND ')
    const measures = 'SUM(_sample_interval) AS events, MAX(_sample_interval) AS sampleInterval'
    if (part === 'aggregate') return `SELECT ${measures} FROM ${dataset} WHERE ${where} FORMAT JSON`
    const limit = query.limit ?? maximumRows
    const order = orderClause(query)
    if (query.grain === undefined) {
        const group = query.dimensions.includes('name') ? ['blob1 AS name'] : []
        return `SELECT ${[...group, measures].join(', ')} FROM ${dataset} WHERE ${where}${group.length > 0 ? ' GROUP BY blob1' : ''} ORDER BY ${order ?? 'events DESC'} LIMIT ${limit} FORMAT JSON`
    }
    const unit = query.grain.toUpperCase()
    return `SELECT toStartOfInterval(timestamp, INTERVAL '1' ${unit}) AS time, ${measures} FROM ${dataset} WHERE ${where} GROUP BY time ORDER BY ${order ? `${order}, time ASC` : 'time ASC'} LIMIT ${limit} FORMAT JSON`
}

const orderClause = (query: NormalizedMetricQuery): string | undefined =>
    query.orderBy
        ?.map(({ direction, field }) => `${field} ${direction === 'asc' ? 'ASC' : 'DESC'}`)
        .join(', ')

const compileNameFilter = (filter: CanonicalWhere | undefined): string | undefined => {
    if (filter === undefined) return undefined
    if ('field' in filter && filter.field === 'name' && typeof filter.value === 'string') {
        return filter.value
    }
    throw unsupported('Analytics Engine supports only an equality filter on event name')
}

const isRow = (
    value: unknown,
    query: NormalizedMetricQuery | undefined,
): value is Record<string, unknown> => {
    if (
        !isRecord(value) ||
        number(value.events) === null ||
        number(value.sampleInterval) === null
    ) {
        return false
    }
    if (query?.dimensions.includes('name') && typeof value.name !== 'string') return false
    if (query?.grain !== undefined && typeof value.time !== 'string') return false
    return true
}

const sqlTime = (value: string): string => value.slice(0, 19).replace('T', ' ')

const sqlString = (value: string): string => value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")
