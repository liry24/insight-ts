import { compiledDimensionsOf, normalizeWhere } from './adapter.ts'
import {
    crossAdapterQuery,
    fillMissingWithoutGrain,
    invalidQuery,
    requireRecord,
    unsupportedDimension,
    unsupportedMetric,
} from './errors.ts'
import { grainOrder } from './materialize.ts'
import type {
    AdapterExecutionResult,
    Grain,
    MetricAdapterDefinition,
    MetricOrder,
    MetricValues,
    NormalizedMetricQuery,
} from './schema.ts'
import { closest, isRecord } from './shared.ts'
import { normalizeTimeRange, type TimeRange } from './time.ts'
import type { QuerySource } from './types.ts'
import { floorGrain, isTimeZone, nextGrain, shiftDays } from './zoned.ts'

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

const queryFields = new Set([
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
])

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
        if (!queryFields.has(field)) {
            const match = closest(field, [...queryFields])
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

    if (
        query.timezone !== undefined &&
        (typeof query.timezone !== 'string' || !isTimeZone(query.timezone))
    ) {
        throw invalidQuery('timezone must be an IANA time zone')
    }
    const timezone = typeof query.timezone === 'string' ? query.timezone : 'UTC'
    const { grain, time } = timeOf(query.time, timezone, now)
    const include = includeOf(query.include, groups.length > 0 || grain !== undefined)
    const orderBy =
        query.orderBy === undefined ? undefined : orderOf(query.orderBy, metrics, groups)
    if (
        query.limit !== undefined &&
        (typeof query.limit !== 'number' || !Number.isSafeInteger(query.limit) || query.limit <= 0)
    ) {
        throw invalidQuery('limit must be a positive integer')
    }
    const where = query.where === undefined ? undefined : normalizeWhere(query.where, dimensions)
    const source = sourceOf(query.source)
    const compare = query.compare === undefined ? undefined : compareOf(query.compare, time)
    const fillMissing = fillMissingOf(query, grain, groups)
    // Filling runs before ordering and the limit, so the adapter returns every row unordered.
    const filled = fillMissing !== undefined && include.rows
    const limit = typeof query.limit === 'number' && !filled ? query.limit : undefined

    return {
        adapter,
        ...(compare ? { compare } : {}),
        ...(fillMissing === undefined ? {} : { fillMissing }),
        include,
        ...(filled && typeof query.limit === 'number' ? { limit: query.limit } : {}),
        ...(filled && orderBy ? { orderBy } : {}),
        query: {
            dimensions: groups,
            ...(grain === undefined ? {} : { grain }),
            include: compare ? { aggregate: true, rows: include.rows } : include,
            ...(limit === undefined ? {} : { limit }),
            metrics,
            ...(orderBy && !filled ? { orderBy } : {}),
            time,
            timezone,
            ...(where ? { where } : {}),
        },
        source,
    }
}

/** The query that reads the comparison period's aggregate. */
export const comparisonQuery = (
    query: NormalizedMetricQuery,
    time: TimeRange,
): NormalizedMetricQuery => ({
    dimensions: [],
    include: { aggregate: true, rows: false },
    metrics: query.metrics,
    time,
    timezone: query.timezone,
    ...(query.where ? { where: query.where } : {}),
})

/** Combine the current and comparison aggregates into `{ aggregate, delta, rate }`. */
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
        const value = now[metric] ?? null
        const base = before[metric] ?? null
        aggregate[metric] = base
        const change = value === null || base === null ? null : value - base
        delta[metric] = change
        rate[metric] = change === null || base === 0 ? null : change / base!
    }
    return { aggregate, delta, rate }
}

const keySet = (value: unknown, name: string): string[] => {
    if (!isRecord(value)) throw invalidQuery(`${name} must be an object of field: true`)
    const keys = Object.keys(value)
    for (const key of keys) {
        if (value[key] !== true) throw invalidQuery(`${name}.${key} must be true`)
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
        if (candidate === undefined) throw unsupportedMetric(metric, [...owners.keys()])
        if (owner !== undefined && candidate !== owner) throw crossAdapterQuery(metrics)
        owner = candidate
    }
    return owner!
}

const timeOf = (
    value: unknown,
    timezone: string,
    now: () => Date,
): { grain?: Grain; time: TimeRange } => {
    const input = requireRecord(value, 'time')
    const grain = input.grain
    if (grain !== undefined && !isGrain(grain)) {
        throw invalidQuery(`Unsupported time grain: ${JSON.stringify(grain)}`)
    }
    if (Object.hasOwn(input, 'last')) {
        if (Object.hasOwn(input, 'from') || Object.hasOwn(input, 'to')) {
            throw invalidQuery('time takes either last or from and to')
        }
        const time = lastRange(input.last, grain, timezone, now().getTime())
        return grain === undefined ? { time } : { grain, time }
    }
    // normalizeTimeRange validates both ends.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const time = normalizeTimeRange(input as unknown as TimeRange)
    return grain === undefined ? { time } : { grain, time }
}

const durationPattern = /^([1-9]\d{0,5})([mhdw])$/
const unitMilliseconds = { d: 86_400_000, h: 3_600_000, m: 60_000, w: 604_800_000 } as const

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
    if (grain === undefined) {
        return {
            from: new Date(now - amount * unitMilliseconds[unit]).toISOString(),
            to: new Date(now).toISOString(),
        }
    }
    const to = nextGrain(floorGrain(now, grain, timezone), grain, timezone)
    const start =
        unit === 'd' || unit === 'w'
            ? shiftDays(to, -amount * (unit === 'w' ? 7 : 1), 0, timezone)
            : to - amount * unitMilliseconds[unit]
    return {
        from: new Date(floorGrain(start, grain, timezone)).toISOString(),
        to: new Date(to).toISOString(),
    }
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
): readonly MetricOrder[] => {
    const input = requireRecord(value, 'orderBy')
    const order: MetricOrder[] = []
    for (const field of Object.keys(input)) {
        if (!metrics.includes(field) && !groups.includes(field)) {
            throw invalidQuery(`orderBy.${field} must be a selected Metric or a groupBy dimension`)
        }
        const direction = input[field]
        if (direction !== 'asc' && direction !== 'desc') {
            throw invalidQuery(`orderBy.${field} must be "asc" or "desc"`)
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

const compareOf = (value: unknown, time: TimeRange): TimeRange => {
    if (value === 'previous_period') {
        const from = Date.parse(time.from)
        const to = Date.parse(time.to)
        return {
            from: new Date(from - (to - from)).toISOString(),
            to: time.from,
        }
    }
    if (!isRecord(value)) throw invalidQuery('compare must be "previous_period" or { from, to }')
    // normalizeTimeRange validates both ends.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return normalizeTimeRange(value as unknown as TimeRange)
}

const fillMissingOf = (
    query: Record<string, unknown>,
    grain: Grain | undefined,
    groups: readonly string[],
): 0 | null | undefined => {
    if (!Object.hasOwn(query, 'fillMissing') || query.fillMissing === undefined) return undefined
    if (query.fillMissing !== 0 && query.fillMissing !== null) {
        throw invalidQuery('fillMissing must be 0 or null')
    }
    if (grain === undefined) throw fillMissingWithoutGrain()
    if (groups.length > 0) throw invalidQuery('fillMissing cannot be combined with groupBy')
    return query.fillMissing
}
