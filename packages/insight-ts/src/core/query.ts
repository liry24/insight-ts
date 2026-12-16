import { insightDiagnostics } from '../diagnostics/catalog.ts'
import { compiledDimensionsOf, normalizeWhere } from './adapter.ts'
import { invalidQuery, requireRecord, unsupported, unsupportedDimension } from './errors.ts'
import type {
    AdapterExecutionResult,
    Grain,
    MetricAdapterDefinition,
    MetricOrder,
    MetricValues,
    NormalizedMetricQuery,
} from './schema.ts'
import { closest, isRecord } from './shared.ts'
import {
    dayMs,
    grainOrder,
    hourMs,
    isRepresentableTime,
    minuteMs,
    normalizeTimeRange,
    utcFullYear,
    weekMs,
    type TimeRange,
} from './time.ts'
import type { QuerySource } from './types.ts'
import {
    floorGrain,
    nextGrain,
    normalizeTimeZone,
    shiftDays,
    shiftMonths,
    wallTime,
} from './zoned.ts'

/** A query Core validated, bound to the adapter that serves it. */
export interface PlannedQuery<TAdapter> {
    adapter: TAdapter
    /** The comparison period, when the query compares. */
    compare?: TimeRange
    fillMissing?: 0 | null
    /** What the caller asked for; `query.include` may add the aggregate a comparison needs. */
    include: { readonly aggregate: boolean; readonly rows: boolean }
    /** The limit Core applies after filling missing buckets. */
    limit?: number
    /** The order Core applies after filling missing buckets. */
    orderBy?: readonly MetricOrder[]
    query: NormalizedMetricQuery
    source: QuerySource
}

const queryFields = [
    'compare',
    'fillMissing',
    'groupBy',
    'include',
    'limit',
    'orderBy',
    'select',
    'source',
    'time',
    'timezone',
    'where',
] as const
const queryFieldSet: ReadonlySet<string> = new Set(queryFields)
const timeFields: ReadonlySet<string> = new Set(['from', 'grain', 'last', 'to'])

const grains: ReadonlySet<unknown> = new Set(grainOrder)
const isGrain = (value: unknown): value is Grain => grains.has(value)

/**
 * Validate a query and find the one adapter that serves all of its selected Metrics. `now` resolves
 * `time.last`.
 */
export const planQuery = <TAdapter extends { readonly definition: MetricAdapterDefinition }>(
    input: unknown,
    owners: ReadonlyMap<string, TAdapter>,
    now: () => Date,
): PlannedQuery<TAdapter> => {
    const query = requireRecord(input, 'Query')
    for (const field of Object.keys(query)) {
        if (!queryFieldSet.has(field)) {
            const match = closest(field, queryFields)
            throw invalidQuery(
                `Unknown query field "${field}"${match ? ` (did you mean "${match}"?)` : ''}`,
            )
        }
    }
    const metrics = keySet(query.select, 'select')
    if (metrics.length === 0) throw invalidQuery('select must include at least one Metric')
    const adapter = ownerOf(metrics, owners)
    const definition = adapter.definition
    const dimensions = compiledDimensionsOf(definition)

    const groups = query.groupBy === undefined ? [] : keySet(query.groupBy, 'groupBy')
    for (const dimension of groups) {
        if (!Object.hasOwn(dimensions, dimension)) {
            throw unsupportedDimension(dimension, Object.keys(dimensions))
        }
    }

    const timezone = timezoneOf(query.timezone)
    const { grain, time } = timeOf(query.time, timezone, now)
    const include = includeOf(query.include, groups.length > 0 || grain !== undefined)
    const orderBy =
        query.orderBy === undefined
            ? undefined
            : orderOf(query.orderBy, metrics, groups, definition)
    if (
        query.limit !== undefined &&
        (typeof query.limit !== 'number' || !Number.isSafeInteger(query.limit) || query.limit <= 0)
    ) {
        throw invalidQuery('limit must be a positive integer')
    }
    const where = query.where === undefined ? undefined : normalizeWhere(query.where, dimensions)
    const source = sourceOf(query.source)
    const compare =
        query.compare === undefined ? undefined : compareOf(query.compare, time, grain, timezone)
    const fillMissing = fillMissingOf(query, grain, groups)
    // Filling runs before ordering and the limit, so the adapter returns every row unordered.
    const filled = fillMissing !== undefined && include.rows

    const normalized: NormalizedMetricQuery = {
        dimensions: groups,
        include: compare ? { aggregate: true, rows: include.rows } : include,
        metrics,
        time,
        timezone,
    }
    if (grain !== undefined) normalized.grain = grain
    if (typeof query.limit === 'number' && !filled) normalized.limit = query.limit
    if (orderBy && !filled) normalized.orderBy = orderBy
    if (where) normalized.where = where

    const planned: PlannedQuery<TAdapter> = { adapter, include, query: normalized, source }
    if (compare) planned.compare = compare
    if (fillMissing !== undefined) planned.fillMissing = fillMissing
    if (filled && typeof query.limit === 'number') planned.limit = query.limit
    if (filled && orderBy) planned.orderBy = orderBy
    return planned
}

/** The query that reads the comparison period's aggregate. */
export const comparisonQuery = (
    query: NormalizedMetricQuery,
    time: TimeRange,
): NormalizedMetricQuery => {
    const comparison: NormalizedMetricQuery = {
        dimensions: [],
        include: { aggregate: true, rows: false },
        metrics: query.metrics,
        time,
        timezone: query.timezone,
    }
    if (query.where) comparison.where = query.where
    return comparison
}

/**
 * Combine the current and comparison aggregates into `{ aggregate, delta, rate }`. `rate` is
 * `null` when the comparison value is not positive or the change is not finite.
 */
export const comparisonOf = (
    metrics: readonly string[],
    current: AdapterExecutionResult,
    previous: AdapterExecutionResult,
): { aggregate: MetricValues; delta: MetricValues; rate: MetricValues } => {
    const now = current.data.aggregate ?? {}
    const before = previous.data.aggregate ?? {}
    const aggregate: Record<string, number | null> = {}
    const delta: Record<string, number | null> = {}
    const rate: Record<string, number | null> = {}
    for (const metric of metrics) {
        const value = finiteOrNull(Object.hasOwn(now, metric) ? now[metric] : null)
        const base = finiteOrNull(Object.hasOwn(before, metric) ? before[metric] : null)
        aggregate[metric] = base
        const change = value === null || base === null ? null : finiteOrNull(value - base)
        delta[metric] = change
        rate[metric] =
            change === null || base === null || base <= 0 ? null : finiteOrNull(change / base)
    }
    return { aggregate, delta, rate }
}

const finiteOrNull = (value: number | null | undefined): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null

/** The keys of a `{ key: true }` map. A key whose value is `undefined` selects nothing. */
const keySet = (value: unknown, name: string): string[] => {
    if (!isRecord(value)) throw invalidQuery(`${name} must be an object of field: true`)
    const keys: string[] = []
    for (const key of Object.keys(value)) {
        const selected = value[key]
        if (selected === undefined) continue
        if (selected !== true) throw invalidQuery(`${name}.${key} must be true`)
        keys.push(key)
    }
    return keys
}

const ownerOf = <TAdapter>(
    metrics: readonly string[],
    owners: ReadonlyMap<string, TAdapter>,
): TAdapter => {
    let owner: TAdapter | undefined
    for (const metric of metrics) {
        const candidate = owners.get(metric)
        if (candidate === undefined) {
            throw insightDiagnostics.INSIGHT_Q2002({
                metric,
                suggestion: closest(metric, [...owners.keys()]),
            })
        }
        if (owner !== undefined && candidate !== owner) {
            throw insightDiagnostics.INSIGHT_Q2005({ metrics })
        }
        owner = candidate
    }
    return owner!
}

const timezoneOf = (value: unknown): string => {
    if (value === undefined) return 'UTC'
    const timezone = typeof value === 'string' ? normalizeTimeZone(value) : undefined
    if (timezone === undefined) throw invalidQuery('timezone must be an IANA time zone')
    return timezone
}

const timeOf = (
    value: unknown,
    timezone: string,
    now: () => Date,
): { grain?: Grain; time: TimeRange } => {
    const input = requireRecord(value, 'time')
    for (const field of Object.keys(input)) {
        if (!timeFields.has(field)) {
            throw invalidQuery(
                `Unknown time field "${field}"; time takes from, to, last, and grain`,
            )
        }
    }
    const grain = input.grain
    if (grain !== undefined && !isGrain(grain)) {
        throw invalidQuery(`Unsupported time grain: ${JSON.stringify(grain)}`)
    }
    let time: TimeRange
    if (input.last !== undefined) {
        if (input.from !== undefined || input.to !== undefined) {
            throw invalidQuery('time takes either last or from and to')
        }
        time = lastRange(input.last, grain, timezone, now().getTime())
    } else {
        // normalizeTimeRange validates both ends.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        time = normalizeTimeRange(input as unknown as TimeRange)
    }
    return grain === undefined ? { time } : { grain, time }
}

const durationPattern = /^([1-9]\d{0,5})([mhdw])$/
const unitMilliseconds = { d: dayMs, h: hourMs, m: minuteMs, w: weekMs } as const

/** A range from instants, or `INSIGHT_Q2001` when either end has no four-digit-year timestamp. */
const rangeOf = (from: number, to: number, name: string): TimeRange => {
    if (!isRepresentableTime(from) || !isRepresentableTime(to)) {
        throw invalidQuery(`${name} reaches beyond the years 0000 to 9999`)
    }
    return { from: new Date(from).toISOString(), to: new Date(to).toISOString() }
}

/**
 * Resolve `{ last }`. Without a grain it is `[now - duration, now)`. With a grain it ends with the
 * current, incomplete bucket and starts at the bucket that contains `end - duration`, so `last: '7d'`
 * with `grain: 'day'` is today and the six days before it. Days and weeks follow the calendar of
 * `timezone`.
 */
const lastRange = (
    value: unknown,
    grain: Grain | undefined,
    timezone: string,
    now: number,
): TimeRange => {
    const match = typeof value === 'string' ? durationPattern.exec(value) : null
    if (!match) {
        throw invalidQuery('time.last must be a positive duration such as 30m, 24h, 7d, or 2w')
    }
    const amount = Number(match[1])
    // The pattern admits only these units.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const unit = match[2] as keyof typeof unitMilliseconds
    if (!isRepresentableTime(now)) throw invalidQuery('The client clock is out of range')
    if (grain === undefined) {
        return rangeOf(now - amount * unitMilliseconds[unit], now, 'time.last')
    }
    const to = nextGrain(floorGrain(now, grain, timezone), grain, timezone)
    const start =
        unit === 'd' || unit === 'w'
            ? shiftDays(to, -amount * (unit === 'w' ? 7 : 1), 0, timezone)
            : to - amount * unitMilliseconds[unit]
    if (!isRepresentableTime(start)) throw invalidQuery('time.last reaches before the year 0000')
    return rangeOf(floorGrain(start, grain, timezone), to, 'time.last')
}

const includeOf = (
    value: unknown,
    split: boolean,
): { readonly aggregate: boolean; readonly rows: boolean } => {
    if (value === undefined) return { aggregate: true, rows: split }
    const parts = keySet(value, 'include')
    if (parts.length === 0) throw invalidQuery('include must include aggregate or rows')
    for (const part of parts) {
        if (part !== 'aggregate' && part !== 'rows') {
            throw invalidQuery(`include accepts only aggregate and rows, not "${part}"`)
        }
    }
    return { aggregate: parts.includes('aggregate'), rows: parts.includes('rows') }
}

const orderOf = (
    value: unknown,
    metrics: readonly string[],
    groups: readonly string[],
    definition: MetricAdapterDefinition,
): readonly MetricOrder[] => {
    const input = requireRecord(value, 'orderBy')
    const order: MetricOrder[] = []
    for (const field of Object.keys(input)) {
        const direction = input[field]
        if (direction === undefined) continue
        if (!metrics.includes(field) && !groups.includes(field)) {
            throw invalidQuery(`orderBy.${field} must be a selected Metric or a groupBy dimension`)
        }
        if (direction !== 'asc' && direction !== 'desc') {
            throw invalidQuery(`orderBy.${field} must be "asc" or "desc"`)
        }
        if (
            Object.hasOwn(definition.metrics, field) &&
            definition.metrics[field]!.sortable === false
        ) {
            throw unsupported(`Metric "${field}" is not sortable`)
        }
        order.push({ direction, field })
    }
    if (order.length === 0) throw invalidQuery('orderBy cannot be empty')
    return order
}

const sourceOf = (value: unknown): QuerySource => {
    if (value === undefined) return 'auto'
    if (value === 'auto' || value === 'history' || value === 'live') return value
    throw invalidQuery('source must be "auto", "history", or "live"')
}

const compareOf = (
    value: unknown,
    time: TimeRange,
    grain: Grain | undefined,
    timezone: string,
): TimeRange => {
    if (value === 'previous_period') {
        const from = Date.parse(time.from)
        const to = Date.parse(time.to)
        return rangeOf(previousStart(from, to, grain, timezone), from, 'compare')
    }
    if (!isRecord(value)) throw invalidQuery('compare must be "previous_period" or { from, to }')
    for (const key of Object.keys(value)) {
        if (key !== 'from' && key !== 'to') {
            throw invalidQuery(`Unknown compare field: ${key}`)
        }
    }
    // normalizeTimeRange validates both ends.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return normalizeTimeRange(value as unknown as TimeRange)
}

/**
 * The start of the period before `[from, to)`. A range aligned to day, week, month, or year
 * buckets shifts by the same number of calendar buckets, so a month compares with the month before
 * it and a day across a DST change with the whole day before it; any other range shifts by its
 * length.
 */
const previousStart = (
    from: number,
    to: number,
    grain: Grain | undefined,
    timezone: string,
): number => {
    if (
        grain === undefined ||
        grain === 'minute' ||
        grain === 'hour' ||
        floorGrain(from, grain, timezone) !== from ||
        floorGrain(to, grain, timezone) !== to
    ) {
        return from - (to - from)
    }
    const start = wallTime(from, timezone)
    const end = wallTime(to, timezone)
    if (grain === 'month' || grain === 'year') {
        const months = (end.year - start.year) * 12 + (end.month - start.month)
        return shiftMonths(from, -months, timezone)
    }
    const days = Math.round(
        (utcFullYear(end.year, end.month - 1, end.day) -
            utcFullYear(start.year, start.month - 1, start.day)) /
            dayMs,
    )
    return shiftDays(from, -days, 0, timezone)
}

const fillMissingOf = (
    query: Record<string, unknown>,
    grain: Grain | undefined,
    groups: readonly string[],
): 0 | null | undefined => {
    if (query.fillMissing === undefined) return undefined
    if (query.fillMissing !== 0 && query.fillMissing !== null) {
        throw invalidQuery('fillMissing must be 0 or null')
    }
    if (grain === undefined) throw insightDiagnostics.INSIGHT_Q2006()
    if (groups.length > 0) throw invalidQuery('fillMissing cannot be combined with groupBy')
    return query.fillMissing
}
