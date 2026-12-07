import { defineMetricAdapter, type MetricHistoryOptions } from '../../core/adapter.ts'
import { invalidConfiguration, invalidQuery, unsupported } from '../../core/errors.ts'
import type {
    CanonicalWhere,
    MetricRow,
    NormalizedMetricQuery,
    Warning,
} from '../../core/schema.ts'
import { isObject, isRecord } from '../../core/shared.ts'
import { isNormalizedUtcIso } from '../../core/time.ts'
import { shiftMonths } from '../../core/zoned.ts'
import { postRequest } from '../shared/http.ts'
import {
    accountEndpoint,
    apiError,
    credentialDiagnostics,
    malformed,
    number,
    reportMeta,
    requireCredentials,
    requireUtc,
    utcTimestamp,
    withSampling,
    type CloudflareCredentials,
} from './shared.ts'

/** Read events that `cloudflareAnalyticsEngineEvents` wrote, through the SQL API. */
export interface CloudflareAnalyticsEngineOptions extends CloudflareCredentials {
    /** The dataset to query, as bound to the Worker that writes it. */
    dataset: string
    /** History capture for this adapter. Defaults to `events` in day and hour buckets. */
    history?: false | MetricHistoryOptions
}

const maximumRows = 10_000
const retentionMonths = 3
const product = 'Cloudflare Analytics Engine'

/**
 * Query an Analytics Engine dataset that `cloudflareAnalyticsEngineEvents` writes. Sampled
 * results are corrected for sampling and carry an `INSIGHT_W6001` warning.
 */
export const cloudflareAnalyticsEngine = (options: CloudflareAnalyticsEngineOptions) => {
    const dataset: unknown = isObject(options) ? options.dataset : undefined
    if (typeof dataset !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(dataset)) {
        throw invalidConfiguration('Cloudflare Analytics Engine requires a SQL identifier dataset')
    }
    return {
        adapters: { analyticsEngine: analyticsEngineAdapter(options, dataset) },
        id: 'cloudflare-analytics-engine',
        validate: () => credentialDiagnostics(options, 'Analytics Engine'),
    } as const
}

/** The Provider `cloudflareAnalyticsEngine` returns, with the `analyticsEngine` adapter. */
export type CloudflareAnalyticsEngineProvider = ReturnType<typeof cloudflareAnalyticsEngine>

type Row = Record<string, unknown>

const analyticsEngineAdapter = (options: CloudflareAnalyticsEngineOptions, dataset: string) =>
    defineMetricAdapter({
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
            // Month-end clamped: three months before May 31 is the end of February.
            const earliest = shiftMonths(context.now().getTime(), -retentionMonths, 'UTC')
            if (Date.parse(query.time.from) < earliest) {
                throw unsupported(
                    `Analytics Engine queries cannot start beyond its ${retentionMonths}-month retention`,
                )
            }
            const where = whereClause(query)
            const request = async (statement: string, rows: boolean): Promise<Row[]> => {
                const { payload, response } = await postRequest(
                    options.fetch ?? globalThis.fetch,
                    accountEndpoint(accountId, 'analytics_engine/sql'),
                    { body: statement, product, provider: 'cloudflare', signal, token: apiToken },
                )
                if (!response.ok)
                    throw apiError(payload, response.status, `${product} query failed`)
                const data = isRecord(payload) ? payload.data : undefined
                if (
                    !Array.isArray(data) ||
                    !data.every((row) => isRow(row, rows ? query : undefined))
                ) {
                    throw malformed(`${product} returned malformed rows`)
                }
                return data
            }
            const capped = query.limit === undefined || query.limit > maximumRows
            const limit = Math.min(query.limit ?? maximumRows, maximumRows)
            const aggregateStatement = `SELECT ${measures} FROM ${dataset} WHERE ${where} FORMAT JSON`
            // Rows that are every group of the range add up to the aggregate, so one request does.
            const [rowData, separate] = await Promise.all([
                query.include.rows
                    ? request(rowsStatement(dataset, query, where, limit, capped), true)
                    : undefined,
                query.include.aggregate && (!query.include.rows || query.limit !== undefined)
                    ? request(aggregateStatement, false)
                    : undefined,
            ])
            // The Provider's row cap, not a caller's limit, means rows are missing.
            const truncated = rowData !== undefined && capped && rowData.length > limit
            const rows = truncated ? rowData.slice(0, limit) : rowData
            let aggregateData = separate
            if (query.include.aggregate && aggregateData === undefined) {
                aggregateData = truncated ? await request(aggregateStatement, false) : [sum(rows!)]
            }
            let maxInterval = 1
            for (const row of aggregateData ?? []) {
                maxInterval = Math.max(maxInterval, number(row.sampleInterval) ?? 1)
            }
            const grouped = query.dimensions.includes('name')
            const timed = query.grain !== undefined
            const resultRows = rows?.map((row): MetricRow => {
                maxInterval = Math.max(maxInterval, number(row.sampleInterval) ?? 1)
                const result: MetricRow = { metrics: { events: number(row.events) } }
                if (grouped) result.dimensions = { name: String(row.name) }
                if (timed) result.time = utcTimestamp(row.time)
                return result
            })
            const warnings: Warning[] = []
            if (truncated) {
                warnings.push({
                    code: 'INSIGHT_W6002',
                    message: `Analytics Engine returned its maximum of ${maximumRows} rows; rows may be missing`,
                })
            }
            const output = reportMeta(
                query,
                withSampling(maxInterval, truncated ? { partial: true, warnings } : {}),
            )
            return {
                ...output,
                ...(aggregateData
                    ? { aggregate: { events: number(aggregateData[0]?.events) ?? 0 } }
                    : {}),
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

const measures = 'SUM(_sample_interval) AS events, MAX(_sample_interval) AS sampleInterval'

/** Buckets other than weeks, which start on Monday. */
const intervalUnits: Readonly<Record<string, string>> = {
    day: 'DAY',
    hour: 'HOUR',
    minute: 'MINUTE',
    month: 'MONTH',
    year: 'YEAR',
}

/** Fields `orderBy` may name, as the statement selects them. */
const orderFields: ReadonlyMap<string, string> = new Map([
    ['events', 'events'],
    ['name', 'name'],
])

const whereClause = (query: NormalizedMetricQuery): string => {
    const name = nameFilter(query.where)
    return [
        `timestamp >= ${sqlTime(query.time.from)}`,
        `timestamp < ${sqlTime(query.time.to)}`,
        ...(name === undefined ? [] : [`blob1 = ${sqlString(name)}`]),
    ].join(' AND ')
}

const rowsStatement = (
    dataset: string,
    query: NormalizedMetricQuery,
    where: string,
    limit: number,
    capped: boolean,
): string => {
    // One row past the cap shows whether the cap cut rows off.
    const fetched = capped ? limit + 1 : limit
    const order = orderClause(query)
    if (query.grain === undefined) {
        const grouped = query.dimensions.includes('name')
        return `SELECT ${grouped ? 'blob1 AS name, ' : ''}${measures} FROM ${dataset} WHERE ${where}${grouped ? ' GROUP BY blob1' : ''} ORDER BY ${order ?? 'events DESC'} LIMIT ${fetched} FORMAT JSON`
    }
    const bucket =
        query.grain === 'week'
            ? 'toStartOfWeek(timestamp)'
            : `toStartOfInterval(timestamp, INTERVAL '1' ${intervalUnits[query.grain]!})`
    return `SELECT ${bucket} AS time, ${measures} FROM ${dataset} WHERE ${where} GROUP BY time ORDER BY ${order ? `${order}, time ASC` : 'time ASC'} LIMIT ${fetched} FORMAT JSON`
}

const orderClause = (query: NormalizedMetricQuery): string | undefined =>
    query.orderBy
        ?.map(({ direction, field }) => {
            const column = orderFields.get(field)
            if (column === undefined) throw unsupported(`Analytics Engine cannot order by ${field}`)
            return `${column} ${direction === 'asc' ? 'ASC' : 'DESC'}`
        })
        .join(', ')

/** The aggregate of rows that together cover the whole range. */
const sum = (rows: readonly Row[]): Row => {
    let events = 0
    let sampleInterval = 1
    for (const row of rows) {
        events += number(row.events) ?? 0
        sampleInterval = Math.max(sampleInterval, number(row.sampleInterval) ?? 1)
    }
    return { events, sampleInterval }
}

const nameFilter = (filter: CanonicalWhere | undefined): string | undefined => {
    if (filter === undefined) return undefined
    if (
        'field' in filter &&
        filter.field === 'name' &&
        filter.operator === 'eq' &&
        typeof filter.value === 'string'
    ) {
        return filter.value
    }
    throw unsupported('Analytics Engine supports only an equality filter on event name')
}

const isRow = (value: unknown, query: NormalizedMetricQuery | undefined): value is Row => {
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

/**
 * A UTC timestamp literal. Whole seconds use `toDateTime`; a sub-second bound keeps its
 * milliseconds, so the half-open range neither drops nor adds an event at its edges.
 */
const sqlTime = (value: string): string => {
    if (!isNormalizedUtcIso(value)) throw invalidQuery(`Invalid Analytics Engine time ${value}`)
    // Analytics Engine timestamps have second precision; ceiling both ends preserves [from, to).
    const rounded = new Date(Math.ceil(Date.parse(value) / 1000) * 1000).toISOString()
    return `toDateTime('${rounded.slice(0, 10)} ${rounded.slice(11, 19)}')`
}

/** A SQL string literal: quotes are doubled and backslashes, which escape in ClickHouse, too. */
const sqlString = (value: string): string => {
    if (value.includes('\0')) throw invalidQuery('Analytics Engine filters cannot contain NUL')
    return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`
}
