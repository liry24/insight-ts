import { invalidQuery } from './errors.ts'
import type { DimensionValue, Grain, MetricOrder, MetricRow } from './schema.ts'
import { compareStrings } from './shared.ts'
import type { TimeRange } from './time.ts'
import { floorGrain, nextGrain } from './zoned.ts'

/** The most buckets `fillMissing` creates for one query. */
const maximumFilledBuckets = 100_000

type Read = (row: MetricRow) => DimensionValue | undefined

/** Read a field from the part of the row that holds it, decided once per sort. */
const reader = (field: string, rows: readonly MetricRow[]): Read => {
    const sample = rows.find(
        (row) =>
            Object.hasOwn(row.metrics, field) ||
            (row.dimensions !== undefined && Object.hasOwn(row.dimensions, field)),
    )
    if (sample !== undefined && Object.hasOwn(sample.metrics, field)) {
        return (row) => (Object.hasOwn(row.metrics, field) ? row.metrics[field] : null)
    }
    return (row) =>
        row.dimensions !== undefined && Object.hasOwn(row.dimensions, field)
            ? row.dimensions[field]
            : null
}

const compareValues = (
    a: DimensionValue | undefined,
    b: DimensionValue | undefined,
    ascending: boolean,
): number => {
    const left = a ?? null
    const right = b ?? null
    if (left === right) return 0
    if (left === null) return 1
    if (right === null) return -1
    return left < right === ascending ? -1 : 1
}

const byTime = (left: MetricRow, right: MetricRow): number =>
    compareStrings(left.time ?? '', right.time ?? '')

/**
 * Order complete rows in memory. Nulls sort last in either direction, and time breaks ties so the
 * order is deterministic.
 */
export const sortRows = (rows: readonly MetricRow[], order: readonly MetricOrder[]): MetricRow[] => {
    const sorted = [...rows]
    if (order.length === 1) {
        const read = reader(order[0]!.field, rows)
        const ascending = order[0]!.direction === 'asc'
        return sorted.sort(
            (left, right) =>
                compareValues(read(left), read(right), ascending) || byTime(left, right),
        )
    }
    const readers = order.map(({ direction, field }) => ({
        ascending: direction === 'asc',
        read: reader(field, rows),
    }))
    return sorted.sort((left, right) => {
        for (const { ascending, read } of readers) {
            const result = compareValues(read(left), read(right), ascending)
            if (result !== 0) return result
        }
        return byTime(left, right)
    })
}

/**
 * Add a row with `value` for every Metric to each bucket of `time` that has no row, then order and
 * limit the rows. A row counts for the bucket that contains its time, so a row whose time is not
 * the exact bucket start is not doubled by a filled one. `truncated` says the limit dropped rows.
 */
export const fillRows = (
    rows: readonly MetricRow[],
    options: {
        grain: Grain
        limit?: number | undefined
        metrics: readonly string[]
        order: readonly MetricOrder[]
        time: TimeRange
        timezone: string
        value: 0 | null
    },
): { rows: MetricRow[]; truncated: boolean } => {
    const { grain, timezone } = options
    const buckets = new Map<number, MetricRow>()
    const unplaced: MetricRow[] = []
    for (const row of rows) {
        const time = row.time === undefined ? Number.NaN : Date.parse(row.time)
        const bucket = Number.isFinite(time) ? floorGrain(time, grain, timezone) : Number.NaN
        if (Number.isNaN(bucket) || buckets.has(bucket)) unplaced.push(row)
        else buckets.set(bucket, row)
    }
    // Without an order, buckets come out in time order and the limit can stop filling early.
    const direct = options.order.length === 0 && unplaced.length === 0
    const limit = direct ? (options.limit ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY
    const filled: MetricRow[] = []
    const to = Date.parse(options.time.to)
    let count = 0
    let start = floorGrain(Date.parse(options.time.from), grain, timezone)
    for (; start < to && filled.length < limit; start = nextGrain(start, grain, timezone)) {
        count += 1
        if (count > maximumFilledBuckets) {
            throw invalidQuery(
                `fillMissing would create more than ${maximumFilledBuckets} buckets; use a coarser grain`,
            )
        }
        const existing = buckets.get(start)
        if (existing) {
            filled.push(existing)
            buckets.delete(start)
            continue
        }
        const metrics: Record<string, number | null> = {}
        for (const metric of options.metrics) metrics[metric] = options.value
        filled.push({ metrics, time: new Date(start).toISOString() })
    }
    if (direct && buckets.size === 0) return { rows: filled, truncated: start < to }
    // Rows outside the range, without a time, or sharing a bucket keep their place by time.
    const ordered = sortRows([...filled, ...buckets.values(), ...unplaced], options.order)
    if (options.limit === undefined || ordered.length <= options.limit) {
        return { rows: ordered, truncated: false }
    }
    return { rows: ordered.slice(0, options.limit), truncated: true }
}
