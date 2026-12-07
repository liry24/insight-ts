import { defineMetricAdapter } from '../../core/adapter.ts'
import { unsupported } from '../../core/errors.ts'
import type { MetricHistoryOptions } from '../../core/materialize.ts'
import { sortRows } from '../../core/rows.ts'
import type {
    CanonicalWhere,
    Grain,
    MetricAdapterOutput,
    MetricRow,
    MetricValues,
    NormalizedMetricQuery,
} from '../../core/schema.ts'
import { isRecord } from '../../core/shared.ts'
import { utcBucketStart } from '../../core/time.ts'
import { fetchWithRetry } from '../shared/fetch-with-retry.ts'
import {
    apiError,
    captureResult,
    createBatcher,
    credentialDiagnostics,
    dimensionValue,
    graphqlEndpoint,
    graphqlErrors,
    malformed,
    number,
    readJson,
    reportMeta,
    requireCredentials,
    requireUtc,
    rowDimensions,
    partialError,
    utcTimestamp,
    withSampling,
    type CloudflareCredentials,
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

const dimensionFields: ReadonlyMap<string, string> = new Map([
    ['browser', 'userAgentBrowser'],
    ['country', 'countryName'],
    ['device', 'deviceType'],
    ['host', 'requestHost'],
    ['os', 'userAgentOS'],
    ['path', 'requestPath'],
    ['referer', 'refererHost'],
])

const metricFields: ReadonlyMap<string, string> = new Map([
    ['pageViews', 'count'],
    ['visits', 'sum_visits'],
])

interface WebAnalyticsRow {
    avg?: { sampleInterval?: unknown }
    count?: unknown
    dimensions?: Record<string, unknown>
    sum?: { visits?: unknown }
}

interface WebAnalyticsRequest {
    batchKey: string
    dimensions: readonly string[]
    filter: Record<string, unknown>
    includeAggregate: boolean
    includeRows: boolean
    nativeLimit: number
    orderBy: readonly string[]
    query: NormalizedMetricQuery
    /** Day rows summed into week, month, or year buckets after the request. */
    rollup: boolean
    timeField?: string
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
    const fetcher = options.fetch ?? globalThis.fetch
    const batch = createBatcher<WebAnalyticsRequest, MetricAdapterOutput>(
        async (requests, signal) => {
            const { accountId, apiToken } = requireCredentials(options, 'Web Analytics')
            const response = await fetchWithRetry(
                fetcher,
                graphqlEndpoint,
                {
                    body: JSON.stringify(graphqlBody(accountId, requests)),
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
            const payload = await readJson(response, 'Cloudflare GraphQL')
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
            /** Hostname of the referring page. */
            referer: stringDimension('Hostname of the referring page'),
        },
        execute(query, { signal }) {
            requireCredentials(options, 'Web Analytics')
            requireUtc(query, 'Web Analytics')
            const includeRows = query.include.rows
            const timeField =
                includeRows && query.grain !== undefined ? timeFieldFor(query.grain) : undefined
            const rollup =
                includeRows &&
                (query.grain === 'week' || query.grain === 'month' || query.grain === 'year')
            const providerFilter = compileFilter(query.where)
            return batch(
                {
                    batchKey: 'webAnalytics',
                    dimensions: rowDimensions(query),
                    filter: {
                        AND: [
                            {
                                datetime_geq: query.time.from,
                                datetime_lt: query.time.to,
                                siteTag: options.siteTag,
                            },
                            ...(options.host ? [{ requestHost: options.host }] : []),
                            ...(providerFilter === undefined ? [] : [providerFilter]),
                        ],
                    },
                    includeAggregate: query.include.aggregate,
                    includeRows,
                    // Rolled-up buckets need every day row before limit and order apply.
                    nativeLimit: rollup
                        ? maximumRows
                        : Math.min(query.limit ?? maximumRows, maximumRows),
                    orderBy: rollup ? ['date_ASC'] : nativeOrder(query, timeField),
                    query,
                    rollup,
                    ...(timeField ? { timeField } : {}),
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

/** Cloudflare orders rows natively; time breaks ties and orders time series by default. */
const nativeOrder = (query: NormalizedMetricQuery, timeField: string | undefined): string[] => {
    const time = timeField === undefined ? [] : [`${timeField}_ASC`]
    if (query.orderBy === undefined) {
        return time.length > 0 ? time : [`${metricFields.get(query.metrics[0]!)!}_DESC`]
    }
    return [
        ...query.orderBy.map(
            ({ direction, field }) =>
                `${metricFields.get(field) ?? dimensionFields.get(field)!}_${direction === 'asc' ? 'ASC' : 'DESC'}`,
        ),
        ...time,
    ]
}

const graphqlBody = (
    accountTag: string,
    requests: readonly WebAnalyticsRequest[],
): Record<string, unknown> => {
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
    {
        dimensions: requestDimensions,
        includeAggregate,
        includeRows,
        orderBy,
        query,
        timeField,
    }: WebAnalyticsRequest,
    filterVariable: string,
    limitVariable: string,
    prefix: string,
): string => {
    const dimensions = requestDimensions
        .map((dimension) =>
            dimension === 'time'
                ? `time: ${timeField!}`
                : `${dimension}: ${dimensionFields.get(dimension)!}`,
        )
        .join('\n')
    const metrics = [
        ...(query.metrics.includes('pageViews') ? ['count'] : []),
        ...(query.metrics.includes('visits') ? ['sum { visits }'] : []),
    ].join('\n')
    const fields = `${metrics}
        avg { sampleInterval }`
    const aggregateAlias = prefix ? `${prefix}Aggregate` : 'aggregate'
    const rowsAlias = prefix ? `${prefix}Rows` : 'rows'
    const aggregate = includeAggregate
        ? `${aggregateAlias}: rumPageloadEventsAdaptiveGroups(filter: ${filterVariable}, limit: 1) {
        ${fields}
      }`
        : ''
    const rows = includeRows
        ? `${rowsAlias}: rumPageloadEventsAdaptiveGroups(filter: ${filterVariable}, limit: ${limitVariable}, orderBy: [${orderBy.join(', ')}]) {
        ${fields}
        ${dimensions.length === 0 ? '' : `dimensions { ${dimensions} }`}
      }`
        : ''
    return `${aggregate}
      ${rows}`
}

const aliases = (request: WebAnalyticsRequest, prefix?: string): string[] => [
    ...(request.includeAggregate ? [prefix ? `${prefix}Aggregate` : 'aggregate'] : []),
    ...(request.includeRows ? [prefix ? `${prefix}Rows` : 'rows'] : []),
]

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
    if (
        (aggregateRows && !aggregateRows.every((row) => isRow(row, query, []))) ||
        (rows && !rows.every((row) => isRow(row, query, request.dimensions)))
    ) {
        throw malformed('Cloudflare Web Analytics returned malformed rows')
    }
    if (requestErrors.length > 0 && (aggregateRows?.length ?? 0) + (rows?.length ?? 0) === 0) {
        throw apiError(payload, status, 'Cloudflare GraphQL query failed', requestErrors)
    }
    const input = rows ?? []
    let maxInterval = 1
    for (const row of [...(aggregateRows ?? []), ...input]) {
        maxInterval = Math.max(maxInterval, number(row.avg?.sampleInterval) ?? 1)
    }
    // A caller's own limit is not a truncation; the Provider's row cap is.
    const truncated = request.nativeLimit === maximumRows && input.length === maximumRows
    const warnings = [
        ...requestErrors.map((error) => partialError('GraphQL', error)),
        ...(truncated
            ? [
                  {
                      code: 'INSIGHT_W6002',
                      message: `Cloudflare returned its maximum of ${maximumRows} rows; rows may be missing`,
                  },
              ]
            : []),
    ]
    const timed = query.grain !== undefined
    const resultRows = request.includeRows ? resultRowsOf(request, input, timed) : undefined
    return {
        ...reportMeta(
            query,
            withSampling(maxInterval, {
                ...(requestErrors.length > 0 || truncated ? { partial: true } : {}),
                ...(warnings.length > 0 ? { warnings } : {}),
            }),
        ),
        ...(request.includeAggregate
            ? { aggregate: sumMetrics(query.metrics, aggregateRows ?? []) }
            : {}),
        ...(resultRows ? { rows: resultRows } : {}),
    }
}

const resultRowsOf = (
    request: WebAnalyticsRequest,
    input: readonly WebAnalyticsRow[],
    timed: boolean,
): MetricRow[] => {
    const { query } = request
    const grain = query.grain
    const rolled =
        request.rollup && (grain === 'week' || grain === 'month' || grain === 'year')
            ? rollup(request.dimensions, input, grain)
            : input
    const rows = rolled.map((row): MetricRow => ({
        ...(query.dimensions.length > 0
            ? {
                  dimensions: Object.fromEntries(
                      query.dimensions.map((d) => [d, dimensionValue(row.dimensions?.[d])]),
                  ),
              }
            : {}),
        metrics: metricValues(query.metrics, row),
        ...(timed ? { time: utcTimestamp(row.dimensions?.time) } : {}),
    }))
    const ordered = request.rollup && query.orderBy ? sortRows(rows, query.orderBy) : rows
    return ordered.slice(0, query.limit)
}

/** Cloudflare has day buckets at most, so week, month, and year rows are summed here. */
const rollup = (
    requestDimensions: readonly string[],
    rows: readonly WebAnalyticsRow[],
    grain: Extract<Grain, 'week' | 'month' | 'year'>,
): WebAnalyticsRow[] => {
    const groups = new Map<string, WebAnalyticsRow>()
    for (const row of rows) {
        const time = utcBucketStart(Date.parse(utcTimestamp(row.dimensions?.time)), grain)
        const dimensions: Record<string, unknown> = { ...row.dimensions, time }
        const key = JSON.stringify(requestDimensions.map((dimension) => dimensions[dimension]))
        const existing = groups.get(key)
        groups.set(key, {
            count: (number(existing?.count) ?? 0) + (number(row.count) ?? 0),
            dimensions,
            sum: { visits: (number(existing?.sum?.visits) ?? 0) + (number(row.sum?.visits) ?? 0) },
        })
    }
    return [...groups.values()]
}

const metricValues = (metrics: readonly string[], row: WebAnalyticsRow): MetricValues => {
    const values: Record<string, number | null> = {}
    for (const metric of metrics) {
        values[metric] = metric === 'pageViews' ? number(row.count) : number(row.sum?.visits)
    }
    return values
}

const sumMetrics = (metrics: readonly string[], rows: readonly WebAnalyticsRow[]): MetricValues => {
    let pageViews = 0
    let visits = 0
    for (const row of rows) {
        pageViews += number(row.count) ?? 0
        visits += number(row.sum?.visits) ?? 0
    }
    const values: Record<string, number> = {}
    for (const metric of metrics) values[metric] = metric === 'pageViews' ? pageViews : visits
    return values
}

const timeFieldFor = (grain: Grain): string =>
    grain === 'minute' ? 'datetimeMinute' : grain === 'hour' ? 'datetimeHour' : 'date'

const filterSuffixes: Partial<Record<string, string>> = {
    eq: '',
    in: '_in',
    ne: '_neq',
    notIn: '_notin',
}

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
    const suffix = filterSuffixes[filter.operator]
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
        dimensions.every((d) => typeof values[d] === 'string' && values[d].length > 0)
    )
}
