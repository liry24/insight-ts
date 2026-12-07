import { defineMetricAdapter } from '../../core/adapter.ts'
import {
    ProviderError,
    invalidConfiguration,
    invalidQuery,
    missingConfiguration,
    unsupported,
} from '../../core/errors.ts'
import type { MetricHistoryOptions } from '../../core/materialize.ts'
import { sortRows } from '../../core/rows.ts'
import type {
    CanonicalWhere,
    DimensionValue,
    MetricAdapterOutput,
    MetricRow,
    MetricValues,
    NormalizedMetricQuery,
} from '../../core/schema.ts'
import { isRecord } from '../../core/shared.ts'
import { parseTimestamp } from '../../core/time.ts'
import { formatZonedDate, isZonedBoundary, zonedTime } from '../../core/zoned.ts'
import { fetchWithRetry } from '../shared/fetch-with-retry.ts'
import { alpha2Country, alpha3Country } from './countries.ts'

const endpoint = 'https://www.googleapis.com/webmasters/v3/sites'
const pageSize = 25_000
const defaultMaxRows = 250_000
/** Search Console reports whole days in Pacific time. */
const sourceTimezone = 'America/Los_Angeles'

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
type DataState = 'all' | 'final' | 'hourly_all'

/** The options of `googleSearchConsole`. */
export interface GoogleSearchConsoleOptions {
    advanced?: {
        /** The most rows one query reads across Search Console pages. Defaults to 250,000. */
        maxRows?: number
    }
    auth: {
        /** Return an OAuth access token with the `webmasters.readonly` scope. */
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
    aggregateRow?: SearchAnalyticsRow
    executionLimited: boolean
    metadata?: Record<string, unknown>
    rows?: MetricRow[]
}

const filterOperators: Partial<Record<string, string>> = {
    contains: 'contains',
    eq: 'equals',
    ne: 'notEquals',
}

/**
 * Query Search Console search analytics. Days are Pacific days; other time zones and unaligned
 * ranges are widened to whole Pacific days with an `INSIGHT_W6006` warning.
 */
export const googleSearchConsole = (options: GoogleSearchConsoleOptions) =>
    ({
        adapters: { searchAnalytics: searchAnalyticsAdapter(options) },
        id: 'google-search-console',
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
    const fetcher = options.fetch ?? globalThis.fetch
    const dataState = options.dataState ?? 'final'
    const maxRows = options.advanced?.maxRows ?? defaultMaxRows
    if (!Number.isSafeInteger(maxRows) || maxRows <= 0) {
        throw invalidConfiguration('Google Search Console maxRows must be a positive safe integer')
    }
    return defineMetricAdapter({
        dimensions: {
            /** Searcher country as an ISO 3166-1 alpha-2 code, such as `JP`; `null` when it has none. */
            country: {
                description:
                    'Searcher country as an ISO 3166-1 alpha-2 code; null when it has none',
                nullable: true,
                operators: ['eq', 'ne'],
                type: 'string',
            },
            /** Searcher device: `DESKTOP`, `MOBILE`, or `TABLET`. */
            device: {
                description: 'Searcher device: DESKTOP, MOBILE, or TABLET',
                operators: ['eq', 'ne'],
                type: 'string',
            },
            /** The canonical URL shown in results. */
            page: {
                description: 'The canonical URL shown in results',
                operators: ['eq', 'ne', 'contains'],
                type: 'string',
            },
            /** The search query. Anonymized queries are omitted by Search Console. */
            query: {
                description: 'The search query; Search Console omits anonymized queries',
                operators: ['eq', 'ne', 'contains'],
                type: 'string',
            },
            /** The search result feature, such as `AMP_BLUE_LINK`. */
            searchAppearance: {
                description: 'The search result feature',
                operators: ['eq', 'ne'],
                type: 'string',
            },
        },
        async execute(query, { signal }) {
            const dimensions = rowDimensions(query)
            validate(query, dataState)
            const filters = compileFilters(query.where)
            const accessToken = await options.auth.getAccessToken()
            if (typeof accessToken !== 'string' || accessToken.length === 0) {
                throw missingConfiguration('Google Search Console returned no access token')
            }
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
                    property: options.property,
                    query,
                    requestedRows,
                    ...(signal ? { signal } : {}),
                })
            const [aggregate, grouped] = await Promise.all([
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
            return report(query, aggregate, grouped)
        },
        history: options.history ?? {
            grains: dataState === 'hourly_all' ? ['day', 'hour'] : ['day'],
            timezone: sourceTimezone,
        },
        metrics: {
            /** Average top position of the site in results. Not additive. */
            averagePosition: {
                aggregation: 'mean',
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

const searchAnalytics = async (options: {
    accessToken: string
    collectRows: boolean
    dataState: DataState
    dimensions: readonly string[]
    fetcher: Fetch
    filters: ReturnType<typeof compileFilters>
    maxRows: number
    property: string
    query: NormalizedMetricQuery
    requestedRows: number
    signal?: AbortSignal
}): Promise<SearchAnalyticsResult> => {
    const { collectRows, dimensions, query } = options
    const dimensionCount = dimensions.length
    const timeIndex = dimensions.findIndex(
        (dimension) => dimension === 'date' || dimension === 'hour',
    )
    const isHourlyTime = timeIndex !== -1 && dimensions[timeIndex] === 'hour'
    const dimSpecs: { index: number; isCountry: boolean; name: string }[] = []
    for (let index = 0; index < dimensionCount; index += 1) {
        if (index !== timeIndex) {
            const name = dimensions[index]!
            dimSpecs.push({ index, isCountry: name === 'country', name })
        }
    }
    const dimSpecCount = dimSpecs.length
    const metrics = query.metrics
    const metricCount = metrics.length
    const times = new Map<string, { iso: string; ms: number }>()
    const from = Date.parse(query.time.from)
    const to = Date.parse(query.time.to)
    const startDate = formatZonedDate(from, sourceTimezone)
    const endDate = formatZonedDate(to - 1, sourceTimezone)
    const rowCount = Math.min(options.requestedRows, options.maxRows)
    const url = `${endpoint}/${encodeURIComponent(options.property)}/searchAnalytics/query`
    const headers = {
        accept: 'application/json',
        authorization: `Bearer ${options.accessToken}`,
        'content-type': 'application/json',
    }
    const rows: MetricRow[] | undefined = collectRows ? [] : undefined
    let aggregateRow: SearchAnalyticsRow | undefined
    let metadata: Record<string, unknown> | undefined
    let fetchedRows = 0

    while (fetchedRows < rowCount) {
        const rowLimit = Math.min(pageSize, rowCount - fetchedRows)
        // Each page offset depends on the previous page, so pages are read in order.
        // oxlint-disable-next-line no-await-in-loop
        const response = await fetchWithRetry(
            options.fetcher,
            url,
            {
                body: JSON.stringify({
                    dataState: options.dataState,
                    dimensions,
                    endDate,
                    rowLimit,
                    startDate,
                    startRow: fetchedRows,
                    ...options.filters,
                }),
                headers,
                method: 'POST',
                ...(options.signal ? { signal: options.signal } : {}),
            },
            { provider: 'google-search-console' },
        )
        // oxlint-disable-next-line no-await-in-loop
        const payload = await readJson(response)
        if (!response.ok) throw apiError(payload, response.status)
        const page = isRecord(payload) ? (payload.rows ?? []) : undefined
        if (!Array.isArray(page)) throw malformed('Google Search Console returned malformed rows')
        fetchedRows += page.length
        for (let rowIndex = 0; rowIndex < page.length; rowIndex += 1) {
            const raw: unknown = page[rowIndex]
            if (!isRow(raw, dimensionCount)) {
                throw malformed('Google Search Console returned malformed rows')
            }
            const keys = raw.keys ?? []
            let timeIso: string | undefined
            if (timeIndex !== -1) {
                const key = keys[timeIndex]!
                let cached = times.get(key)
                if (!cached) {
                    const ms = isHourlyTime ? parseTimestamp(key) : pacificDayStart(key)
                    if (ms === undefined) {
                        throw malformed('Google Search Console returned an invalid time')
                    }
                    cached = { iso: new Date(ms).toISOString(), ms }
                    times.set(key, cached)
                }
                if (cached.ms < from || cached.ms >= to) continue
                timeIso = cached.iso
            }
            if (!rows) {
                aggregateRow ??= raw
                continue
            }
            const values: Record<string, number> = {}
            for (let m = 0; m < metricCount; m += 1) {
                const metric = metrics[m]!
                values[metric] =
                    metric === 'averagePosition'
                        ? raw.position
                        : metric === 'clicks'
                          ? raw.clicks
                          : metric === 'impressions'
                            ? raw.impressions
                            : raw.ctr
            }
            let rowDimensionValues: Record<string, DimensionValue> | undefined
            if (dimSpecCount > 0) {
                rowDimensionValues = {}
                for (let d = 0; d < dimSpecCount; d += 1) {
                    const spec = dimSpecs[d]!
                    const value = keys[spec.index]!
                    rowDimensionValues[spec.name] = spec.isCountry ? alpha2Country(value) : value
                }
            }
            rows.push({
                ...(rowDimensionValues ? { dimensions: rowDimensionValues } : {}),
                metrics: values,
                ...(timeIso !== undefined ? { time: timeIso } : {}),
            })
        }
        if (isRecord(payload) && isRecord(payload.metadata)) metadata = payload.metadata
        if (page.length < rowLimit) break
    }
    return {
        ...(aggregateRow ? { aggregateRow } : {}),
        executionLimited:
            fetchedRows === options.maxRows && options.requestedRows > options.maxRows,
        ...(metadata ? { metadata } : {}),
        ...(rows ? { rows } : {}),
    }
}

const compileFilters = (
    filter: CanonicalWhere | undefined,
): { dimensionFilterGroups?: unknown[] } => {
    if (filter === undefined) return {}
    return {
        dimensionFilterGroups: [
            {
                filters: andLeaves(filter).map((leaf) => {
                    const operator = filterOperators[leaf.operator]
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
): MetricAdapterOutput => {
    const unit = query.include.rows && query.grain === 'hour' ? 'hour' : 'day'
    const exact =
        isZonedBoundary(Date.parse(query.time.from), unit, sourceTimezone) &&
        isZonedBoundary(Date.parse(query.time.to), unit, sourceTimezone)
    const provisionalFrom = provisionalStart([aggregate?.metadata, grouped?.metadata])
    const warnings = [
        ...(grouped
            ? [
                  {
                      code: 'INSIGHT_W6004',
                      message: 'Search Analytics returns top rows and does not guarantee every row',
                  },
              ]
            : []),
        ...(provisionalFrom === undefined
            ? []
            : [
                  {
                      code: 'INSIGHT_W6003',
                      message: `Search Console data is incomplete from ${provisionalFrom}`,
                  },
              ]),
        ...(query.timezone === sourceTimezone
            ? []
            : [
                  {
                      code: 'INSIGHT_W6005',
                      message: `Search Console days use ${sourceTimezone} regardless of the requested timezone`,
                  },
              ]),
        ...(exact
            ? []
            : [
                  {
                      code: 'INSIGHT_W6006',
                      message:
                          'Search Console reports whole Pacific days; the range was expanded to the days it overlaps',
                  },
              ]),
        ...(grouped?.executionLimited
            ? [
                  {
                      code: 'INSIGHT_W6002',
                      message: 'Search Console reached the row limit; results may be incomplete',
                  },
              ]
            : []),
    ]
    return {
        meta: {
            ...(provisionalFrom === undefined ? {} : { freshness: { provisionalFrom } }),
            temporal: {
                bucketTimezone: sourceTimezone,
                ...(query.include.rows && query.grain !== undefined ? { grain: query.grain } : {}),
                sourceTimezone,
            },
        },
        quality: {
            ...(exact ? {} : { approximate: true }),
            ...(grouped || provisionalFrom ? { partial: true } : {}),
            ...(warnings.length > 0 ? { warnings } : {}),
        },
        ...(aggregate ? { aggregate: aggregateValues(query.metrics, aggregate.aggregateRow) } : {}),
        ...(grouped?.rows
            ? {
                  rows: nativeOrder(query)
                      ? grouped.rows
                      : sortRows(grouped.rows, query.orderBy ?? []),
              }
            : {}),
    }
}

const aggregateValues = (
    metrics: readonly string[],
    row: SearchAnalyticsRow | undefined,
): MetricValues => {
    const clicks = row?.clicks ?? 0
    const impressions = row?.impressions ?? 0
    const values: Record<string, number | null> = {}
    for (let index = 0; index < metrics.length; index += 1) {
        const metric = metrics[index]!
        values[metric] =
            metric === 'clicks'
                ? clicks
                : metric === 'impressions'
                  ? impressions
                  : metric === 'ctr'
                    ? impressions === 0
                        ? null
                        : clicks / impressions
                    : (row?.position ?? null)
    }
    return values
}

/** The earliest `first_incomplete_date` or `first_incomplete_hour` Search Console reports. */
const provisionalStart = (
    values: readonly (Record<string, unknown> | undefined)[],
): string | undefined => {
    let earliest: number | undefined
    const minBoundary = (value: unknown, boundary: number | undefined, field: string): void => {
        if (value === undefined) return
        if (boundary === undefined) {
            throw malformed(`Google Search Console returned an invalid ${field}`)
        }
        earliest = earliest === undefined ? boundary : Math.min(earliest, boundary)
    }
    for (const metadata of values) {
        if (!metadata) continue
        minBoundary(
            metadata.first_incomplete_date,
            pacificDayStart(metadata.first_incomplete_date),
            'first_incomplete_date',
        )
        minBoundary(
            metadata.first_incomplete_hour,
            parseTimestamp(metadata.first_incomplete_hour),
            'first_incomplete_hour',
        )
    }
    return earliest === undefined ? undefined : new Date(earliest).toISOString()
}

const malformed = (message: string): ProviderError =>
    new ProviderError('google-search-console', message, { status: 502 })

const readJson = async (response: Response): Promise<unknown> => {
    try {
        return await response.json()
    } catch {
        throw new ProviderError(
            'google-search-console',
            'Google Search Console returned invalid JSON',
            { status: response.status },
        )
    }
}

const apiError = (payload: unknown, status: number): ProviderError => {
    const error = isRecord(payload) && isRecord(payload.error) ? payload.error : undefined
    const nested =
        Array.isArray(error?.errors) && isRecord(error.errors[0]) ? error.errors[0] : undefined
    const message =
        typeof error?.message === 'string'
            ? error.message
            : `Google Search Console request failed (${status})`
    const providerCode =
        typeof nested?.reason === 'string'
            ? nested.reason
            : typeof error?.code === 'string' || typeof error?.code === 'number'
              ? error.code
              : undefined
    return new ProviderError('google-search-console', message, {
        ...(providerCode === undefined ? {} : { providerCode }),
        status,
    })
}

const isRow = (value: unknown, dimensionCount: number): value is SearchAnalyticsRow => {
    if (
        !isRecord(value) ||
        typeof value.clicks !== 'number' ||
        !Number.isFinite(value.clicks) ||
        typeof value.ctr !== 'number' ||
        !Number.isFinite(value.ctr) ||
        typeof value.impressions !== 'number' ||
        !Number.isFinite(value.impressions) ||
        typeof value.position !== 'number' ||
        !Number.isFinite(value.position)
    ) {
        return false
    }
    if (dimensionCount === 0) {
        return value.keys === undefined || (Array.isArray(value.keys) && value.keys.length === 0)
    }
    if (!Array.isArray(value.keys) || value.keys.length !== dimensionCount) return false
    for (let index = 0; index < dimensionCount; index += 1) {
        if (typeof value.keys[index] !== 'string') return false
    }
    return true
}

const pacificDayStart = (value: unknown): number | undefined => {
    const match = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null
    if (!match) return undefined
    const [, year, month, day] = match.map(Number)
    return zonedTime(
        { day: day!, hour: 0, minute: 0, month: month!, second: 0, year: year! },
        sourceTimezone,
    )
}
