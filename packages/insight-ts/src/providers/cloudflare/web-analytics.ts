import { unsupported } from '../../core/errors.ts'
import { isRecord } from '../../core/shared.ts'
import { utcBucketStart } from '../../core/time.ts'
import {
    defineMetricAdapter,
    type CanonicalWhere,
    type MetricAdapterOutput,
    type MetricHistoryOptions,
    type MetricPoint,
    type MetricValues,
    type NormalizedMetricQuery,
} from '../../metrics/index.ts'
import { fetchWithRetry } from '../shared/fetch-with-retry.ts'
import {
    apiError,
    captureResult,
    createBatcher,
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
    sampledQuality,
    utcTimestamp,
    type CloudflareCredentials,
    type GraphQLErrorShape,
} from './shared.ts'

export interface CloudflareWebAnalyticsOptions extends CloudflareCredentials {
    /** History capture for this adapter. Defaults to daily `pageViews` and `visits`. */
    history?: false | MetricHistoryOptions
    /** Limit results to one hostname of the site. */
    host?: string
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
    query: NormalizedMetricQuery
    timeField?: string
}

const stringDimension = { operators: ['eq', 'ne', 'in', 'notIn'], type: 'string' } as const

export const cloudflareWebAnalytics = (options: CloudflareWebAnalyticsOptions) =>
    ({
        adapters: { webAnalytics: webAnalyticsAdapter(options) },
        id: 'cloudflare-web-analytics',
    }) as const

export type CloudflareWebAnalyticsProvider = ReturnType<typeof cloudflareWebAnalytics>

const webAnalyticsAdapter = (options: CloudflareWebAnalyticsOptions) => {
    const fetcher = options.fetch ?? globalThis.fetch
    const batch = createBatcher<WebAnalyticsRequest, MetricAdapterOutput>(
        async (requests, signal) => {
            const { accountId, apiToken } = requireCredentials(options, 'Web Analytics')
            const response = await fetchWithRetry(fetcher, graphqlEndpoint, {
                body: JSON.stringify(graphqlBody(accountId, requests)),
                headers: {
                    accept: 'application/json',
                    authorization: `Bearer ${apiToken}`,
                    'content-type': 'application/json',
                },
                method: 'POST',
                ...(signal ? { signal } : {}),
            })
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
            browser: stringDimension,
            country: stringDimension,
            device: stringDimension,
            host: stringDimension,
            os: stringDimension,
            path: stringDimension,
            referer: stringDimension,
            time: { operators: [], type: 'datetime' },
        },
        execute(query, { signal }) {
            requireCredentials(options, 'Web Analytics')
            requireUtc(query, 'Web Analytics')
            const includeAggregate = query.projection !== 'rows'
            const includeRows = query.projection !== 'aggregate'
            const dimensions = rowDimensions(query)
            const timeField =
                includeRows && dimensions.includes('time') ? timeFieldFor(query.grain) : undefined
            const nativeLimit =
                timeField === 'date' && query.grain !== 'auto' && query.grain !== 'day'
                    ? maximumRows
                    : Math.min((includeRows ? query.limit : undefined) ?? maximumRows, maximumRows)
            const providerFilter = compileFilter(query.where)
            return batch(
                {
                    batchKey: 'webAnalytics',
                    dimensions,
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
                    includeAggregate,
                    includeRows,
                    nativeLimit,
                    query,
                    ...(timeField ? { timeField } : {}),
                },
                signal,
            )
        },
        history: options.history ?? {},
        metrics: {
            pageViews: { aggregation: 'sum', unit: '{view}' },
            visits: { aggregation: 'sum', unit: '{visit}' },
        },
    })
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
    { dimensions: requestDimensions, includeRows, query, timeField }: WebAnalyticsRequest,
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
    const orderBy =
        timeField === undefined
            ? query.metrics[0] === 'visits'
                ? 'sum_visits_DESC'
                : 'count_DESC'
            : `${timeField}_ASC`
    const fields = `${metrics}
        avg { sampleInterval }`
    const aggregateAlias = prefix ? `${prefix}Aggregate` : 'aggregate'
    const rowsAlias = prefix ? `${prefix}Rows` : 'rows'
    const aggregate =
        query.projection === 'rows'
            ? ''
            : `${aggregateAlias}: rumPageloadEventsAdaptiveGroups(filter: ${filterVariable}, limit: 1) {
        ${fields}
      }`
    const rows = includeRows
        ? `${rowsAlias}: rumPageloadEventsAdaptiveGroups(filter: ${filterVariable}, limit: ${limitVariable}, orderBy: [${orderBy}]) {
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
    const truncated = input.length === request.nativeLimit
    const warnings = [
        ...requestErrors.map((error) => ({
            code: String(error.extensions?.code ?? error.code ?? 'cloudflare-graphql-error'),
            message: error.message ?? 'Cloudflare returned a GraphQL error',
        })),
        ...(truncated
            ? [
                  {
                      code: 'cloudflare-row-limit',
                      message: `Cloudflare returned the maximum ${request.nativeLimit} rows; results may be incomplete`,
                  },
              ]
            : []),
    ]
    const timed = request.dimensions.includes('time')
    const dimensions = request.dimensions.filter((dimension) => dimension !== 'time')
    const points = request.includeRows
        ? rollup(request, input)
              .slice(0, query.limit)
              .map((row): MetricPoint => {
                  const pointDimensions =
                      dimensions.length === 0
                          ? undefined
                          : Object.fromEntries(
                                dimensions.map((d) => [d, dimensionValue(row.dimensions?.[d])]),
                            )
                  return {
                      ...(timed ? { time: utcTimestamp(row.dimensions?.time) } : {}),
                      ...(pointDimensions ? { dimensions: pointDimensions } : {}),
                      values: metricValues(query.metrics, row),
                  }
              })
        : undefined
    return {
        ...reportMeta(query, {
            ...sampledQuality(maxInterval),
            ...(requestErrors.length > 0 || truncated ? { partial: true } : {}),
            ...(warnings.length > 0 ? { warnings } : {}),
        }),
        ...(request.includeAggregate
            ? { values: sumMetrics(query.metrics, aggregateRows ?? []) }
            : {}),
        ...(points ? { points } : {}),
    }
}

/** Cloudflare has day buckets at most, so week, month, and year rows are summed here. */
const rollup = (request: WebAnalyticsRequest, rows: WebAnalyticsRow[]): WebAnalyticsRow[] => {
    const grain = request.query.grain
    if (
        !request.dimensions.includes('time') ||
        (grain !== 'week' && grain !== 'month' && grain !== 'year')
    ) {
        return rows
    }
    const groups = new Map<string, WebAnalyticsRow>()
    for (const row of rows) {
        const time = utcBucketStart(Date.parse(utcTimestamp(row.dimensions?.time)), grain)
        const dimensions: Record<string, unknown> = { ...row.dimensions, time }
        const key = JSON.stringify(request.dimensions.map((dimension) => dimensions[dimension]))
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

const timeFieldFor = (grain: NormalizedMetricQuery['grain']): string =>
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
