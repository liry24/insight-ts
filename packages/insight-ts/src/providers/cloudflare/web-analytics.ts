import { defineMetricAdapter, type MetricHistoryOptions } from '../../core/adapter.ts'
import { unsupported } from '../../core/errors.ts'
import { sortRows } from '../../core/rows.ts'
import type {
    CanonicalWhere,
    Grain,
    MetricAdapterOutput,
    MetricRow,
    MetricValues,
    NormalizedMetricQuery,
    Warning,
} from '../../core/schema.ts'
import { dimensionValue, isRecord } from '../../core/shared.ts'
import { dayMs } from '../../core/time.ts'
import { floorGrain } from '../../core/zoned.ts'
import { postRequest } from '../shared/http.ts'
import {
    apiError,
    captureResult,
    createBatcher,
    credentialDiagnostics,
    graphqlEndpoint,
    graphqlErrors,
    malformed,
    number,
    partialError,
    reportMeta,
    requireCredentials,
    requireUtc,
    rowDimensions,
    utcTime,
    utcTimestamp,
    withSampling,
    type CloudflareCredentials,
    type Credentials,
    type GraphQLErrorShape,
} from './shared.ts'

/** The options of `cloudflareWebAnalytics`. The API token needs Account Analytics Read. */
export interface CloudflareWebAnalyticsOptions extends CloudflareCredentials {
    /** History capture. Defaults to `pageViews` and `visits` in UTC day and hour buckets. */
    history?: false | MetricHistoryOptions
    /** Limit results to one hostname of the site. */
    host?: string
    /** The Web Analytics site tag from the Cloudflare dashboard. */
    siteTag: string
}

const maximumRows = 10_000

const dimensionFields: ReadonlyMap<string, string> = /*#__PURE__*/ new Map([
    ['browser', 'userAgentBrowser'],
    ['country', 'countryName'],
    ['device', 'deviceType'],
    ['host', 'requestHost'],
    ['os', 'userAgentOS'],
    ['path', 'requestPath'],
    ['referer', 'refererHost'],
])

const metricFields: ReadonlyMap<string, { order: string; selection: string }> =
    /*#__PURE__*/ new Map([
        ['pageViews', { order: 'count', selection: 'count' }],
        ['visits', { order: 'sum_visits', selection: 'sum { visits }' }],
    ])

interface WebAnalyticsRow {
    avg?: { sampleInterval?: unknown }
    count?: unknown
    dimensions?: Record<string, unknown>
    sum?: { visits?: unknown }
}

interface WebAnalyticsRequest {
    batchKey: string
    credentials: Credentials
    /** The GraphQL `dimensions` selection of rows. */
    dimensionSelection: string
    filter: Record<string, unknown>
    includeAggregate: boolean
    includeRows: boolean
    /** The GraphQL Metric selection. */
    metricSelection: string
    nativeLimit: number
    orderBy: readonly string[]
    query: NormalizedMetricQuery
    /** Day rows summed into week, month, or year buckets after the request. */
    rollup: boolean
}

const stringDimension = (description: string) =>
    ({ description, operators: ['eq', 'ne', 'in', 'notIn'], type: 'string' }) as const

/**
 * Query Cloudflare Web Analytics page views and visits through the GraphQL Analytics API.
 * Credentials are read on each request; `insight.validateConfig()` reports missing ones.
 */
export const cloudflareWebAnalytics = (options: CloudflareWebAnalyticsOptions) =>
    ({
        adapters: { webAnalytics: webAnalyticsAdapter(options) },
        id: 'cloudflare-web-analytics',
        validate: () => credentialDiagnostics(options, 'Web Analytics'),
    }) as const

export type CloudflareWebAnalyticsProvider = ReturnType<typeof cloudflareWebAnalytics>

const webAnalyticsAdapter = (options: CloudflareWebAnalyticsOptions) => {
    const batch = createBatcher<WebAnalyticsRequest, MetricAdapterOutput>(
        async (requests, signal) => {
            // Requests of one batch share their account and token.
            const { accountId, apiToken } = requests[0]!.credentials
            const { payload, response } = await postRequest(
                options.fetch ?? globalThis.fetch,
                graphqlEndpoint,
                {
                    body: graphqlBody(accountId, requests),
                    product: 'Cloudflare GraphQL',
                    provider: 'cloudflare',
                    signal,
                    token: apiToken,
                },
            )
            if (!response.ok) {
                throw apiError(payload, response.status, 'Cloudflare GraphQL request failed')
            }
            const errors = graphqlErrors(payload)
            const prefix = (index: number) => (requests.length === 1 ? undefined : `q${index}`)
            const batchAliases = requests.flatMap((request, index) =>
                aliases(request, prefix(index)),
            )
            return requests.map((request, index) =>
                captureResult(() =>
                    report(request, payload, response.status, errors, batchAliases, prefix(index)),
                ),
            )
        },
    )

    return defineMetricAdapter({
        dimensions: {
            /** Browser family from the User-Agent, such as `Chrome`. */
            browser: stringDimension('Browser family from the User-Agent'),
            /** Visitor country as an ISO 3166-1 alpha-2 code, such as `JP`. */
            country: stringDimension('Visitor country as an ISO 3166-1 alpha-2 code'),
            /** Device type: `desktop`, `mobile`, or `tablet`. */
            device: stringDimension('Device type: desktop, mobile, or tablet'),
            /** Hostname of the page. */
            host: stringDimension('Hostname of the page'),
            /** Operating system from the User-Agent. */
            os: stringDimension('Operating system from the User-Agent'),
            /** URL path of the page, without the query string. */
            path: stringDimension('URL path of the page, without the query string'),
            /** Hostname of the referring page; empty for direct visits. */
            referer: stringDimension('Hostname of the referring page; empty for direct visits'),
        },
        execute(query, { signal }) {
            const credentials = requireCredentials(options, 'Web Analytics')
            requireUtc(query, 'Web Analytics')
            const includeRows = query.include.rows
            const timeField =
                includeRows && query.grain !== undefined ? timeFieldFor(query.grain) : undefined
            const rollup =
                includeRows &&
                (query.grain === 'week' || query.grain === 'month' || query.grain === 'year')
            const providerFilter = compileFilter(query.where)
            const filters: Record<string, unknown>[] = [
                {
                    datetime_geq: query.time.from,
                    datetime_lt: query.time.to,
                    siteTag: options.siteTag,
                },
            ]
            if (options.host) filters.push({ requestHost: options.host })
            if (providerFilter !== undefined) filters.push(providerFilter)
            // Rolled-up buckets need every day row before limit and order apply; without
            // dimensions, that is one row per day of the range.
            const nativeLimit = rollup
                ? query.dimensions.length === 0
                    ? Math.min(
                          maximumRows,
                          Math.ceil(
                              (Date.parse(query.time.to) - Date.parse(query.time.from)) / dayMs,
                          ) + 1,
                      )
                    : maximumRows
                : Math.min(query.limit ?? maximumRows, maximumRows)
            // Small requests do not wait behind large ones in the same batch.
            const kind = !includeRows
                ? 'aggregate-only'
                : nativeLimit === maximumRows
                  ? 'rows-large'
                  : 'rows-small'
            return batch(
                {
                    batchKey: `${credentials.key}:${kind}`,
                    credentials,
                    dimensionSelection: rowDimensions(query)
                        .map((dimension) =>
                            dimension === 'time'
                                ? `time: ${timeField!}`
                                : `${dimension}: ${dimensionField(dimension)}`,
                        )
                        .join('\n'),
                    filter: { AND: filters },
                    includeAggregate: query.include.aggregate,
                    includeRows,
                    metricSelection: query.metrics
                        .map((metric) => metricField(metric).selection)
                        .join('\n'),
                    nativeLimit,
                    orderBy: rollup ? ['date_ASC'] : nativeOrder(query, timeField),
                    query,
                    rollup,
                },
                signal,
            )
        },
        history: options.history ?? { grains: ['day', 'hour'] },
        metrics: {
            /** Page loads counted by Web Analytics. Additive across rows and time. */
            pageViews: {
                aggregation: 'sum',
                description: 'Page loads counted by Web Analytics',
                sortable: true,
                unit: '{view}',
            },
            /** Visits: page loads whose referrer is another host or empty. Additive. */
            visits: {
                aggregation: 'sum',
                description: 'Page loads whose referrer is another host or empty',
                sortable: true,
                unit: '{visit}',
            },
        },
    })
}

/** Field names reach the GraphQL document, so only known ones are accepted. */
const dimensionField = (dimension: string): string => {
    const field = dimensionFields.get(dimension)
    if (field === undefined)
        throw unsupported(`Cloudflare Web Analytics has no dimension ${dimension}`)
    return field
}

const metricField = (metric: string) => {
    const field = metricFields.get(metric)
    if (field === undefined) throw unsupported(`Cloudflare Web Analytics has no Metric ${metric}`)
    return field
}

/** Cloudflare orders rows natively; time breaks ties and orders time series by default. */
const nativeOrder = (query: NormalizedMetricQuery, timeField: string | undefined): string[] => {
    const order: string[] = []
    if (query.orderBy === undefined) {
        order.push(
            timeField === undefined
                ? `${metricField(query.metrics[0]!).order}_DESC`
                : `${timeField}_ASC`,
        )
        return order
    }
    for (const { direction, field } of query.orderBy) {
        const native = metricFields.get(field)?.order ?? dimensionField(field)
        order.push(`${native}_${direction === 'asc' ? 'ASC' : 'DESC'}`)
    }
    if (timeField !== undefined) order.push(`${timeField}_ASC`)
    return order
}

const graphqlBody = (accountTag: string, requests: readonly WebAnalyticsRequest[]): object => {
    const single = requests.length === 1
    const declarations: string[] = ['$accountTag: String!']
    const variables: Record<string, unknown> = { accountTag }
    const selections: string[] = []
    for (const [index, request] of requests.entries()) {
        const prefix = single ? '' : `q${index}`
        const filterVar = single ? '$filter' : `$q${index}Filter`
        const limitVar = single ? '$limit' : `$q${index}Limit`
        declarations.push(`${filterVar}: AccountRumPageloadEventsAdaptiveGroupsFilter_InputObject!`)
        variables[filterVar.slice(1)] = request.filter
        if (request.includeRows) {
            declarations.push(`${limitVar}: Int!`)
            variables[limitVar.slice(1)] = request.nativeLimit
        }
        selections.push(selection(request, filterVar, limitVar, prefix))
    }
    return {
        query: `query ${single ? 'WebAnalytics' : 'WebAnalyticsBatch'}(${declarations.join(', ')}) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      ${selections.join('\n')}
    }
  }
}`,
        variables,
    }
}

const selection = (
    request: WebAnalyticsRequest,
    filterVariable: string,
    limitVariable: string,
    prefix: string,
): string => {
    const fields = `${request.metricSelection}
        avg { sampleInterval }`
    const aggregate = request.includeAggregate
        ? `${prefix ? `${prefix}Aggregate` : 'aggregate'}: rumPageloadEventsAdaptiveGroups(filter: ${filterVariable}, limit: 1) {
        ${fields}
      }`
        : ''
    const rows = request.includeRows
        ? `${prefix ? `${prefix}Rows` : 'rows'}: rumPageloadEventsAdaptiveGroups(filter: ${filterVariable}, limit: ${limitVariable}, orderBy: [${request.orderBy.join(', ')}]) {
        ${fields}
        ${request.dimensionSelection.length === 0 ? '' : `dimensions { ${request.dimensionSelection} }`}
      }`
        : ''
    return `${aggregate}
      ${rows}`
}

const aliases = (request: WebAnalyticsRequest, prefix?: string): string[] => {
    const names: string[] = []
    if (request.includeAggregate) names.push(prefix ? `${prefix}Aggregate` : 'aggregate')
    if (request.includeRows) names.push(prefix ? `${prefix}Rows` : 'rows')
    return names
}

const report = (
    request: WebAnalyticsRequest,
    payload: unknown,
    status: number,
    errors: readonly GraphQLErrorShape[],
    batchAliases: readonly string[],
    prefix?: string,
): MetricAdapterOutput => {
    const own = aliases(request, prefix)
    const requestErrors = errors.filter((error) => {
        const target = error.path?.find(
            (part): part is string => typeof part === 'string' && batchAliases.includes(part),
        )
        return target === undefined || own.includes(target)
    })
    const aggregateRows = request.includeAggregate ? accountRows(payload, own[0]!) : undefined
    const rows = request.includeRows ? accountRows(payload, own.at(-1)!) : undefined
    if (
        (request.includeAggregate && aggregateRows === undefined) ||
        (request.includeRows && rows === undefined)
    ) {
        throw apiError(
            payload,
            status,
            'Cloudflare GraphQL response contained no account data',
            requestErrors,
        )
    }
    const { query } = request
    const rowDimensionNames = rowDimensions(query)
    let maxInterval = 1
    for (const list of [aggregateRows, rows]) {
        for (const row of list ?? []) {
            if (!isRow(row, query, list === rows ? rowDimensionNames : [])) {
                throw malformed('Cloudflare Web Analytics returned malformed rows')
            }
            maxInterval = Math.max(maxInterval, number(row.avg?.sampleInterval) ?? 1)
        }
    }
    if (requestErrors.length > 0 && (aggregateRows?.length ?? 0) + (rows?.length ?? 0) === 0) {
        throw apiError(payload, status, 'Cloudflare GraphQL query failed', requestErrors)
    }
    const input = rows ?? []
    // A caller's own limit is not a truncation; the Provider's row cap is.
    const capped = request.rollup || query.limit === undefined || query.limit > maximumRows
    const truncated = capped && request.nativeLimit === maximumRows && input.length === maximumRows
    const warnings: Warning[] = requestErrors.map((error) => partialError('GraphQL', error))
    if (truncated) {
        warnings.push({
            code: 'INSIGHT_W6002',
            message: `Cloudflare returned its maximum of ${maximumRows} rows; rows may be missing`,
        })
    }
    const output: MetricAdapterOutput = reportMeta(
        query,
        withSampling(
            maxInterval,
            requestErrors.length > 0 || truncated ? { partial: true, warnings } : {},
        ),
    )
    if (request.includeAggregate) {
        let pageViews = 0
        let visits = 0
        for (const row of aggregateRows!) {
            pageViews += number(row.count) ?? 0
            visits += number(row.sum?.visits) ?? 0
        }
        output.aggregate = metricValues(query.metrics, pageViews, visits)
    }
    if (request.includeRows) output.rows = resultRowsOf(request, input)
    return output
}

const metricValues = (
    metrics: readonly string[],
    pageViews: number | null,
    visits: number | null,
): MetricValues => {
    const values: Record<string, number | null> = {}
    for (const metric of metrics) values[metric] = metric === 'pageViews' ? pageViews : visits
    return values
}

const resultRowsOf = (
    request: WebAnalyticsRequest,
    input: readonly WebAnalyticsRow[],
): MetricRow[] => {
    const { query } = request
    const { dimensions, grain } = query
    const rows: MetricRow[] = []
    const add = (
        source: Record<string, unknown> | undefined,
        values: MetricValues,
        time?: string,
    ) => {
        const row: MetricRow = { metrics: values }
        if (dimensions.length > 0) {
            const selected: Record<string, ReturnType<typeof dimensionValue>> = {}
            for (const dimension of dimensions)
                selected[dimension] = dimensionValue(source?.[dimension])
            row.dimensions = selected
        }
        if (time !== undefined) row.time = time
        rows.push(row)
    }
    if (request.rollup && (grain === 'week' || grain === 'month' || grain === 'year')) {
        for (const group of rollup(dimensions, input, grain)) {
            add(
                group.dimensions,
                metricValues(query.metrics, group.pageViews, group.visits),
                group.time,
            )
        }
    } else {
        for (const row of input) {
            add(
                row.dimensions,
                metricValues(query.metrics, number(row.count), number(row.sum?.visits)),
                grain === undefined ? undefined : utcTimestamp(row.dimensions?.time),
            )
        }
    }
    const ordered = request.rollup && query.orderBy ? sortRows(rows, query.orderBy) : rows
    return query.limit === undefined ? ordered : ordered.slice(0, query.limit)
}

interface RolledRow {
    dimensions: Record<string, unknown> | undefined
    pageViews: number
    time: string
    visits: number
}

/** Cloudflare has day buckets at most, so week, month, and year rows are summed here. */
const rollup = (
    dimensions: readonly string[],
    rows: readonly WebAnalyticsRow[],
    grain: Extract<Grain, 'week' | 'month' | 'year'>,
): Iterable<RolledRow> => {
    const groups = new Map<string, RolledRow>()
    for (const row of rows) {
        const time = new Date(floorGrain(utcTime(row.dimensions?.time), grain, 'UTC')).toISOString()
        let key = time
        for (const dimension of dimensions) {
            const value = String(row.dimensions?.[dimension])
            key += `\0${value.length}:${value}`
        }
        const pageViews = number(row.count) ?? 0
        const visits = number(row.sum?.visits) ?? 0
        const group = groups.get(key)
        if (group) {
            group.pageViews += pageViews
            group.visits += visits
        } else {
            groups.set(key, { dimensions: row.dimensions, pageViews, time, visits })
        }
    }
    return groups.values()
}

const timeFieldFor = (grain: Grain): string =>
    grain === 'minute' ? 'datetimeMinute' : grain === 'hour' ? 'datetimeHour' : 'date'

const filterSuffixes: ReadonlyMap<string, string> = /*#__PURE__*/ new Map([
    ['eq', ''],
    ['in', '_in'],
    ['ne', '_neq'],
    ['notIn', '_notin'],
])

const compileFilter = (filter: CanonicalWhere | undefined): Record<string, unknown> | undefined => {
    if (filter === undefined) return undefined
    if ('filters' in filter) {
        return {
            [filter.operator === 'and' ? 'AND' : 'OR']: filter.filters.map(compileFilter),
        }
    }
    if ('filter' in filter) {
        throw unsupported('Cloudflare Web Analytics does not support NOT filters')
    }
    const suffix = filterSuffixes.get(filter.operator)
    const field = dimensionFields.get(filter.field)
    if (field === undefined || suffix === undefined) {
        throw unsupported(
            `Cloudflare Web Analytics cannot filter ${filter.field} with ${filter.operator}`,
        )
    }
    return { [`${field}${suffix}`]: filter.value }
}

const accountRows = (payload: unknown, field: string): WebAnalyticsRow[] | undefined => {
    if (!isRecord(payload) || !isRecord(payload.data) || !isRecord(payload.data.viewer)) {
        return undefined
    }
    const accounts = payload.data.viewer.accounts
    if (!Array.isArray(accounts) || accounts.length === 0) return undefined
    const first = accounts[0]
    const rows = isRecord(first) ? first[field] : undefined
    return Array.isArray(rows) ? rows : undefined
}

/** A row with its selected Metrics. Dimensions are strings; only `time` must be non-empty. */
const isRow = (
    value: unknown,
    query: NormalizedMetricQuery,
    dimensions: readonly string[],
): value is WebAnalyticsRow => {
    if (!isRecord(value) || !isRecord(value.avg) || number(value.avg.sampleInterval) === null) {
        return false
    }
    if (query.metrics.includes('pageViews') && number(value.count) === null) return false
    if (
        query.metrics.includes('visits') &&
        (!isRecord(value.sum) || number(value.sum.visits) === null)
    ) {
        return false
    }
    if (dimensions.length === 0) return true
    const values = value.dimensions
    return (
        isRecord(values) &&
        dimensions.every((dimension) => {
            const item = values[dimension]
            return typeof item === 'string' && (dimension !== 'time' || item.length > 0)
        })
    )
}
