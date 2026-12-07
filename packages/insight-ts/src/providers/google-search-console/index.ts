import { defineMetricAdapter, type MetricHistoryOptions } from '../../core/adapter.ts'
import {
    ProviderError,
    invalidConfiguration,
    invalidQuery,
    missingConfiguration,
    unsupported,
    type ProviderErrorOptions,
} from '../../core/errors.ts'
import { sortRows } from '../../core/rows.ts'
import type {
    CanonicalWhere,
    DimensionValue,
    MetricAdapterOutput,
    MetricMeta,
    MetricRow,
    MetricValues,
    NormalizedMetricQuery,
    QueryQuality,
    Warning,
} from '../../core/schema.ts'
import { isRecord } from '../../core/shared.ts'
import { dayMs, isValidCalendarDate, parseTimestamp } from '../../core/time.ts'
import { floorZoned, formatZonedDate, isZonedBoundary, zonedTime } from '../../core/zoned.ts'
import {
    checkToken,
    malformed as providerMalformed,
    postRequest,
    upstreamMessage,
    type Fetch,
} from '../shared/http.ts'
import { alpha2Country, alpha3Country, unknownCountry } from './countries.ts'

const endpoint = 'https://searchconsole.googleapis.com/webmasters/v3/sites'
const provider = 'google-search-console'
const product = 'Google Search Console'
const pageSize = 25_000
const defaultMaxRows = 250_000
/** Pages read at once after the first page comes back full. */
const pageConcurrency = 2
/** `final` data trails by about this long. */
const finalDataLag = 3 * dayMs
/** Search Console reports whole days in Pacific time. */
const sourceTimezone = 'America/Los_Angeles'

type DataState = 'all' | 'final' | 'hourly_all'

/** The options of `googleSearchConsole`. */
export interface GoogleSearchConsoleOptions {
    advanced?: {
        /** The most rows one query reads across Search Console pages. Defaults to 250,000. */
        maxRows?: number
    }
    auth: {
        /**
         * Return an OAuth access token with the `webmasters.readonly` scope. It is called for each
         * request, once for concurrent ones, and again once when Search Console answers 401.
         */
        getAccessToken(): Promise<string> | string
    }
    /** `final` (default) excludes fresh data; `all` includes it; `hourly_all` enables hourly rows. */
    dataState?: DataState
    fetch?: Fetch
    /**
     * History capture. Defaults to `clicks`, `impressions`, and `ctr` in Pacific day buckets, plus
     * hour buckets with `dataState: 'hourly_all'`.
     */
    history?: false | MetricHistoryOptions
    /** The Search Console property, such as `sc-domain:example.com`. */
    property: string
}

export type GoogleSearchConsoleProvider = ReturnType<typeof googleSearchConsole>

interface SearchAnalyticsRow {
    clicks: number
    ctr: number
    impressions: number
    keys?: readonly string[]
    position: number
}

interface SearchAnalyticsResult {
    /** The first row, which is the total when the request has no dimensions. */
    aggregateRow?: SearchAnalyticsRow
    executionLimited: boolean
    /** The earliest incomplete instant any page reported. */
    provisionalFrom?: number
    rows?: MetricRow[]
}

const filterOperators: ReadonlyMap<string, string> = /*#__PURE__*/ new Map([
    ['contains', 'contains'],
    ['eq', 'equals'],
    ['isNotNull', 'notEquals'],
    ['isNull', 'equals'],
    ['ne', 'notEquals'],
])

const numericFields = ['clicks', 'ctr', 'impressions', 'position'] as const

const dim = <
    const TOperators extends readonly ('contains' | 'eq' | 'isNotNull' | 'isNull' | 'ne')[],
>(
    description: string,
    operators: TOperators,
) => ({ description, operators, type: 'string' }) as const

/**
 * Query Search Console search analytics. Days are Pacific days; other time zones and unaligned
 * ranges are widened to whole Pacific days with an `INSIGHT_W6006` warning.
 */
export const googleSearchConsole = (options: GoogleSearchConsoleOptions) =>
    ({
        adapters: { searchAnalytics: searchAnalyticsAdapter(options) },
        id: provider,
        validate: () =>
            typeof options.property === 'string' && options.property.length > 0
                ? []
                : [missingConfiguration('Google Search Console requires property')],
    }) as const

const searchAnalyticsAdapter = (options: GoogleSearchConsoleOptions) => {
    // JavaScript callers can omit the typed callback; fail before any query is planned.
    const auth: Partial<GoogleSearchConsoleOptions['auth']> | undefined = options.auth
    if (typeof auth?.getAccessToken !== 'function') {
        throw missingConfiguration('Google Search Console requires auth.getAccessToken')
    }
    const getAccessToken = auth.getAccessToken.bind(auth)
    const fetcher = options.fetch ?? globalThis.fetch
    const dataState = options.dataState ?? 'final'
    const maxRows = options.advanced?.maxRows ?? defaultMaxRows
    if (!Number.isSafeInteger(maxRows) || maxRows <= 0) {
        throw invalidConfiguration('Google Search Console maxRows must be a positive safe integer')
    }
    // Concurrent requests share one token request.
    let pendingToken: Promise<string> | undefined
    const accessToken = (): Promise<string> => {
        pendingToken ??= (async () => {
            try {
                const token: unknown = await getAccessToken()
                if (typeof token !== 'string' || token.length === 0) {
                    throw missingConfiguration('Google Search Console returned no access token')
                }
                return checkToken(token, 'Google Search Console access')
            } finally {
                pendingToken = undefined
            }
        })()
        return pendingToken
    }
    return defineMetricAdapter({
        dimensions: {
            /** Searcher country as an ISO 3166-1 alpha-2 code, such as `JP`; `null` when it has none. */
            country: {
                ...dim('Searcher country as an ISO 3166-1 alpha-2 code; null when it has none', [
                    'eq',
                    'ne',
                    'isNull',
                    'isNotNull',
                ]),
                nullable: true,
            },
            /** Searcher device: `DESKTOP`, `MOBILE`, or `TABLET`. */
            device: dim('Searcher device: DESKTOP, MOBILE, or TABLET', ['eq', 'ne']),
            /** The canonical URL shown in results. */
            page: dim('The canonical URL shown in results', ['eq', 'ne', 'contains']),
            /** The search query. Anonymized queries are omitted by Search Console. */
            query: dim('The search query; Search Console omits anonymized queries', [
                'eq',
                'ne',
                'contains',
            ]),
            /** The search result feature, such as `AMP_BLUE_LINK`. */
            searchAppearance: dim('The search result feature', ['eq', 'ne']),
        },
        async execute(query, context) {
            const property: unknown = options.property
            if (typeof property !== 'string' || property.length === 0) {
                throw missingConfiguration('Google Search Console requires property')
            }
            const dimensions = rowDimensions(query)
            validate(query, dataState)
            const filters = compileFilters(query.where)
            const run = (
                requestDimensions: readonly string[],
                requestedRows: number,
                collectRows: boolean,
            ) =>
                searchAnalytics({
                    accessToken,
                    collectRows,
                    dataState,
                    dimensions: requestDimensions,
                    fetcher,
                    filters,
                    maxRows,
                    property,
                    query,
                    requestedRows,
                    signal: context.signal,
                })
            let aggregate: SearchAnalyticsResult | undefined
            let grouped: SearchAnalyticsResult | undefined
            if (query.include.aggregate && query.include.rows && dimensions.length === 0) {
                // Without dimensions, the one row is also the aggregate.
                aggregate = grouped = await run([], 1, true)
            } else {
                ;[aggregate, grouped] = await Promise.all([
                    query.include.aggregate ? run([], 1, false) : undefined,
                    query.include.rows
                        ? run(
                              dimensions,
                              nativeOrder(query)
                                  ? (query.limit ?? Number.POSITIVE_INFINITY)
                                  : Number.POSITIVE_INFINITY,
                              true,
                          )
                        : undefined,
                ])
            }
            return report(query, aggregate, grouped, dataState, context.now().getTime())
        },
        history: options.history ?? {
            grains: dataState === 'hourly_all' ? ['day', 'hour'] : ['day'],
            timezone: sourceTimezone,
        },
        metrics: {
            /** Average top position of the site in results. It cannot be re-aggregated. */
            averagePosition: {
                aggregation: 'non-additive',
                description: 'Average top position of the site in results',
                unit: '{position}',
            },
            /** Clicks from Google Search results. Additive. */
            clicks: {
                aggregation: 'sum',
                description: 'Clicks from Google Search results',
                sortable: true,
                unit: '{click}',
            },
            /** Click-through rate: clicks divided by impressions. */
            ctr: {
                aggregation: { denominator: 'impressions', kind: 'ratio', numerator: 'clicks' },
                description: 'Click-through rate: clicks divided by impressions',
                unit: '1',
            },
            /** Times a result of the site appeared in Google Search. Additive. */
            impressions: {
                aggregation: 'sum',
                description: 'Times a result of the site appeared in Google Search',
                unit: '{impression}',
            },
        },
    })
}

/** Search Console grouping: `date` or `hour` first when the query has a grain. */
const rowDimensions = (query: NormalizedMetricQuery): readonly string[] => {
    if (!query.include.rows) return []
    if (query.grain === undefined) return query.dimensions
    return [query.grain === 'hour' ? 'hour' : 'date', ...query.dimensions]
}

/** Search Console returns rows by clicks, descending; other orders need every row in memory. */
const nativeOrder = (query: NormalizedMetricQuery): boolean =>
    query.orderBy === undefined ||
    (query.orderBy.length === 1 &&
        query.orderBy[0]!.field === 'clicks' &&
        query.orderBy[0]!.direction === 'desc')

const validate = (query: NormalizedMetricQuery, dataState: DataState): void => {
    if (!query.include.rows || query.grain === undefined) {
        // Aggregates ignore the grain.
    } else if (query.grain === 'hour') {
        if (dataState !== 'hourly_all') {
            throw unsupported('Hourly Search Console rows require dataState: hourly_all')
        }
    } else if (query.grain !== 'day') {
        throw unsupported('Search Console rows support only day and hour grains')
    }
    if (query.include.rows && !nativeOrder(query) && query.limit !== undefined) {
        throw unsupported(
            'Search Console orders rows by clicks, descending; other orders cannot combine with limit',
        )
    }
}

interface PageResult {
    metadata: unknown
    rows: unknown[]
}

const searchAnalytics = async (options: {
    accessToken: () => Promise<string>
    collectRows: boolean
    dataState: DataState
    dimensions: readonly string[]
    fetcher: Fetch
    filters: ReturnType<typeof compileFilters>
    maxRows: number
    property: string
    query: NormalizedMetricQuery
    requestedRows: number
    signal: AbortSignal | undefined
}): Promise<SearchAnalyticsResult> => {
    const { dimensions, query } = options
    const dimensionCount = dimensions.length
    const timeIndex = dimensions.findIndex(
        (dimension) => dimension === 'date' || dimension === 'hour',
    )
    const hourly = timeIndex !== -1 && dimensions[timeIndex] === 'hour'
    const dimSpecs: { index: number; isCountry: boolean; name: string }[] = []
    for (let index = 0; index < dimensionCount; index += 1) {
        if (index !== timeIndex) {
            const name = dimensions[index]!
            dimSpecs.push({ index, isCountry: name === 'country', name })
        }
    }
    const metrics = query.metrics
    const times = new Map<string, { iso: string; ms: number }>()
    const from = Date.parse(query.time.from)
    const to = Date.parse(query.time.to)
    const hourFrom = hourly ? floorZoned(from, 'hour', sourceTimezone) : from
    const startDate = formatZonedDate(from, sourceTimezone)
    const endDate = formatZonedDate(to - 1, sourceTimezone)
    // Hourly rows outside the range are dropped, so pages continue until enough rows remain.
    const target = hourly ? options.maxRows : Math.min(options.requestedRows, options.maxRows)
    const url = `${endpoint}/${encodeURIComponent(options.property)}/searchAnalytics/query`
    const rows: MetricRow[] | undefined = options.collectRows ? [] : undefined
    let aggregateRow: SearchAnalyticsRow | undefined
    let provisionalFrom: number | undefined
    let fetchedRows = 0

    // Later pages are cancelled once a short page or enough rows end the read.
    const controller = new AbortController()
    const signal = options.signal
        ? AbortSignal.any([options.signal, controller.signal])
        : controller.signal
    const limitOf = (page: number) => Math.min(pageSize, target - page * pageSize)
    const fetchPage = async (page: number): Promise<PageResult> => {
        const body = {
            dataState: options.dataState,
            dimensions,
            endDate,
            rowLimit: limitOf(page),
            startDate,
            startRow: page * pageSize,
            ...options.filters,
        }
        const payload = await send(options.fetcher, url, body, options.accessToken, signal)
        const pageRows = isRecord(payload) ? (payload.rows ?? []) : undefined
        if (!Array.isArray(pageRows))
            throw malformed('Google Search Console returned malformed rows')
        return { metadata: isRecord(payload) ? payload.metadata : undefined, rows: pageRows }
    }

    const inFlight: Promise<PageResult>[] = [fetchPage(0)]
    let nextPage = 1
    try {
        for (let page = 0; inFlight.length > 0; page += 1) {
            // Pages are processed in order; each one waits for the one before it.
            // oxlint-disable-next-line no-await-in-loop
            const { metadata, rows: pageRows } = await inFlight.shift()!
            fetchedRows += pageRows.length
            provisionalFrom = earliest(provisionalFrom, incompleteFrom(metadata))
            for (const raw of pageRows) {
                if (!isRow(raw, dimensionCount)) {
                    throw malformed('Google Search Console returned malformed rows')
                }
                const keys = raw.keys ?? []
                let timeIso: string | undefined
                if (timeIndex !== -1) {
                    const key = keys[timeIndex]!
                    let cached = times.get(key)
                    if (!cached) {
                        const ms = hourly ? parseTimestamp(key) : pacificDayStart(key)
                        if (ms === undefined) {
                            throw malformed('Google Search Console returned an invalid time')
                        }
                        cached = { iso: new Date(ms).toISOString(), ms }
                        times.set(key, cached)
                    }
                    // Day rows cover the widened range; hour rows are cut to the requested one.
                    if (hourly && (cached.ms < hourFrom || cached.ms >= to)) continue
                    timeIso = cached.iso
                }
                aggregateRow ??= raw
                if (!rows) continue
                const row: MetricRow = { metrics: metricValues(metrics, raw) }
                if (dimSpecs.length > 0) {
                    const values: Record<string, DimensionValue> = {}
                    for (const spec of dimSpecs) {
                        const value = keys[spec.index]!
                        values[spec.name] = spec.isCountry ? alpha2Country(value) : value
                    }
                    row.dimensions = values
                }
                if (timeIso !== undefined) row.time = timeIso
                rows.push(row)
            }
            const done =
                pageRows.length < limitOf(page) ||
                fetchedRows >= target ||
                (rows !== undefined && rows.length >= options.requestedRows)
            if (done) break
            // After a full first page, keep a few pages in flight.
            while (inFlight.length < pageConcurrency && nextPage * pageSize < target) {
                const prefetched = fetchPage(nextPage)
                prefetched.catch(() => undefined)
                inFlight.push(prefetched)
                nextPage += 1
            }
        }
    } finally {
        if (inFlight.length > 0) controller.abort()
    }
    const collected = rows ? rows.length : fetchedRows
    const result: SearchAnalyticsResult = {
        executionLimited: fetchedRows >= options.maxRows && collected < options.requestedRows,
    }
    if (aggregateRow) result.aggregateRow = aggregateRow
    if (provisionalFrom !== undefined) result.provisionalFrom = provisionalFrom
    if (rows)
        result.rows =
            rows.length > options.requestedRows ? rows.slice(0, options.requestedRows) : rows
    return result
}

/** POST one page, asking for a fresh token once when Search Console rejects the current one. */
const send = async (
    fetcher: Fetch,
    url: string,
    body: object,
    accessToken: () => Promise<string>,
    signal: AbortSignal,
): Promise<unknown> => {
    for (let attempt = 0; ; attempt += 1) {
        signal.throwIfAborted()
        // oxlint-disable-next-line no-await-in-loop
        const token = await accessToken()
        // oxlint-disable-next-line no-await-in-loop
        const { payload, response } = await postRequest(fetcher, url, {
            body,
            product,
            provider,
            signal,
            token,
        })
        if (response.ok) return payload
        if (response.status !== 401 || attempt > 0) throw apiError(payload, response.status)
    }
}

const metricValues = (
    metrics: readonly string[],
    row: SearchAnalyticsRow | undefined,
): MetricValues => {
    const clicks = row?.clicks ?? 0
    const impressions = row?.impressions ?? 0
    const values: Record<string, number | null> = {}
    for (const metric of metrics) {
        values[metric] =
            metric === 'clicks'
                ? clicks
                : metric === 'impressions'
                  ? impressions
                  : // Without impressions, neither a rate nor a position exists.
                    impressions === 0
                    ? null
                    : metric === 'ctr'
                      ? clicks / impressions
                      : row!.position
    }
    return values
}

const compileFilters = (
    filter: CanonicalWhere | undefined,
): { dimensionFilterGroups?: unknown[] } => {
    if (filter === undefined) return {}
    return {
        dimensionFilterGroups: [
            {
                filters: andLeaves(filter).map((leaf) => {
                    const operator = filterOperators.get(leaf.operator)
                    // Searches without a country are `zzz`.
                    if (
                        leaf.field === 'country' &&
                        (leaf.operator === 'isNull' || leaf.operator === 'isNotNull')
                    ) {
                        return { dimension: 'country', expression: unknownCountry, operator }
                    }
                    if (operator === undefined || typeof leaf.value !== 'string') {
                        throw unsupported(
                            'Google Search Console filters support string eq, ne, and contains',
                        )
                    }
                    if (leaf.value.length > 4096) {
                        throw invalidQuery(
                            'Google Search Console filters cannot exceed 4096 characters',
                        )
                    }
                    let expression = leaf.value
                    if (leaf.field === 'country') {
                        const code = alpha3Country(leaf.value)
                        if (!code) {
                            throw invalidQuery(
                                'Google Search Console country filters require an ISO 3166-1 alpha-2 code',
                            )
                        }
                        expression = code
                    }
                    if (
                        leaf.field === 'device' &&
                        !['DESKTOP', 'MOBILE', 'TABLET'].includes(expression)
                    ) {
                        throw invalidQuery(
                            'Google Search Console device filters require DESKTOP, MOBILE, or TABLET',
                        )
                    }
                    return { dimension: leaf.field, expression, operator }
                }),
                groupType: 'and',
            },
        ],
    }
}

const andLeaves = (filter: CanonicalWhere): Extract<CanonicalWhere, { field: string }>[] => {
    if ('field' in filter) return [filter]
    if ('filters' in filter && filter.operator === 'and') return filter.filters.flatMap(andLeaves)
    throw unsupported('Google Search Console supports only AND filters')
}

const report = (
    query: NormalizedMetricQuery,
    aggregate: SearchAnalyticsResult | undefined,
    grouped: SearchAnalyticsResult | undefined,
    dataState: DataState,
    now: number,
): MetricAdapterOutput => {
    const from = Date.parse(query.time.from)
    const to = Date.parse(query.time.to)
    // The aggregate always covers whole days, even beside hourly rows.
    const unit =
        !query.include.aggregate && query.include.rows && query.grain === 'hour' ? 'hour' : 'day'
    const exact =
        isZonedBoundary(from, unit, sourceTimezone) && isZonedBoundary(to, unit, sourceTimezone)
    let provisional = earliest(aggregate?.provisionalFrom, grouped?.provisionalFrom)
    // `final` data for the last days is not published yet, so those days read as empty.
    const lagging = dataState === 'final' && to > now - finalDataLag
    if (lagging)
        provisional = earliest(provisional, floorZoned(now - finalDataLag, 'day', sourceTimezone))
    // Data that ends before the first incomplete instant is complete.
    if (provisional !== undefined && provisional >= to) provisional = undefined
    const provisionalFrom =
        provisional === undefined ? undefined : new Date(provisional).toISOString()

    const warnings: Warning[] = []
    if (grouped) {
        warnings.push({
            code: 'INSIGHT_W6004',
            message: 'Search Analytics returns top rows and does not guarantee every row',
        })
    }
    if (provisionalFrom !== undefined) {
        warnings.push({
            code: 'INSIGHT_W6003',
            message: lagging
                ? `Search Console final data lags about three days; data from ${provisionalFrom} may be missing`
                : `Search Console data is incomplete from ${provisionalFrom}`,
        })
    }
    if (query.timezone !== sourceTimezone) {
        warnings.push({
            code: 'INSIGHT_W6005',
            message: `Search Console days use ${sourceTimezone} regardless of the requested timezone`,
        })
    }
    if (!exact) {
        warnings.push({
            code: 'INSIGHT_W6006',
            message:
                unit === 'hour'
                    ? 'Search Console reports whole Pacific hours; the range was expanded to the hours it overlaps'
                    : 'Search Console reports whole Pacific days; the range was expanded to the days it overlaps',
        })
    }
    if (grouped?.executionLimited) {
        warnings.push({
            code: 'INSIGHT_W6002',
            message: 'Search Console reached the row limit; results may be incomplete',
        })
    }
    const temporal: NonNullable<MetricMeta['temporal']> = {
        bucketTimezone: sourceTimezone,
        sourceTimezone,
    }
    if (query.include.rows && query.grain !== undefined) temporal.grain = query.grain
    const meta: MetricMeta = { temporal }
    if (provisionalFrom !== undefined) meta.freshness = { provisionalFrom }
    const quality: QueryQuality = {}
    if (!exact) quality.approximate = true
    if (grouped || provisionalFrom !== undefined) quality.partial = true
    if (warnings.length > 0) quality.warnings = warnings
    const output: MetricAdapterOutput = { meta, quality }
    if (aggregate) output.aggregate = metricValues(query.metrics, aggregate.aggregateRow)
    if (grouped?.rows) {
        output.rows = nativeOrder(query)
            ? grouped.rows
            : sortRows(grouped.rows, query.orderBy ?? [])
    }
    return output
}

const earliest = (left: number | undefined, right: number | undefined): number | undefined =>
    left === undefined ? right : right === undefined ? left : Math.min(left, right)

/** The earliest `first_incomplete_date` or `first_incomplete_hour` of a page's metadata. */
const incompleteFrom = (metadata: unknown): number | undefined => {
    if (!isRecord(metadata)) return undefined
    let result: number | undefined
    const { first_incomplete_date: date, first_incomplete_hour: hour } = metadata
    if (date !== undefined) {
        const time = pacificDayStart(date)
        if (time === undefined)
            throw malformed('Google Search Console returned an invalid first_incomplete_date')
        result = time
    }
    if (hour !== undefined) {
        const time = parseTimestamp(hour)
        if (time === undefined)
            throw malformed('Google Search Console returned an invalid first_incomplete_hour')
        result = earliest(result, time)
    }
    return result
}

const malformed = (message: string): ProviderError => providerMalformed(provider, message)

const apiError = (payload: unknown, status: number): ProviderError => {
    const error = isRecord(payload) && isRecord(payload.error) ? payload.error : undefined
    const nested =
        Array.isArray(error?.errors) && isRecord(error.errors[0]) ? error.errors[0] : undefined
    const message =
        typeof error?.message === 'string'
            ? upstreamMessage(error.message)
            : `Google Search Console request failed (${status})`
    const options: ProviderErrorOptions = { status }
    if (typeof nested?.reason === 'string') options.providerCode = nested.reason
    else if (typeof error?.code === 'string' || typeof error?.code === 'number') {
        options.providerCode = error.code
    }
    return new ProviderError(provider, message, options)
}

const isRow = (value: unknown, dimensionCount: number): value is SearchAnalyticsRow => {
    if (
        !isRecord(value) ||
        !numericFields.every((field) => {
            const number = value[field]
            return typeof number === 'number' && Number.isFinite(number)
        })
    ) {
        return false
    }
    const { keys } = value
    if (dimensionCount === 0)
        return keys === undefined || (Array.isArray(keys) && keys.length === 0)
    return (
        Array.isArray(keys) &&
        keys.length === dimensionCount &&
        keys.every((key) => typeof key === 'string')
    )
}

/** The Pacific start of a `YYYY-MM-DD` day that exists in the calendar. */
const pacificDayStart = (value: unknown): number | undefined => {
    const match = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null
    if (!match) return undefined
    const year = Number(match[1])
    const month = Number(match[2])
    const day = Number(match[3])
    if (!isValidCalendarDate(year, month, day)) return undefined
    return zonedTime({ day, hour: 0, minute: 0, month, second: 0, year }, sourceTimezone)
}
