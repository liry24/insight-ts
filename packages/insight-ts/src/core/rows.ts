import { invalidQuery } from './errors.ts'
import type { DimensionValue, Grain, MetricOrder, MetricRow } from './schema.ts'
import { compareStrings } from './shared.ts'
import type { TimeRange } from './time.ts'
import { floorGrain, nextGrain } from './zoned.ts'

/** The most buckets `fillMissing` creates for one query. */
const maximumFilledBuckets = 100_000

/**
 * Order complete rows in memory. Nulls sort last in either direction, and time breaks ties so the
 * order is deterministic.
 */
export const sortRows = (rows: readonly MetricRow[], order: readonly MetricOrder[]): MetricRow[] =>
    rows.toSorted((left, right) => {
        for (const { direction, field } of order) {
            const a = valueOf(left, field)
            const b = valueOf(right, field)
            if (a === b) continue
            if (a === null) return 1
            if (b === null) return -1
            return a < b === (direction === 'asc') ? -1 : 1
        }
        return compareStrings(left.time ?? '', right.time ?? '')
    })

const valueOf = (row: MetricRow, field: string): DimensionValue =>
    Object.hasOwn(row.metrics, field) ? row.metrics[field]! : (row.dimensions?.[field] ?? null)

/** Add a row with `value` for every Metric to each bucket of `time` that has no row. */
export const fillRows = (
    rows: readonly MetricRow[],
    options: {
        grain: Grain
        metrics: readonly string[]
        time: TimeRange
        timezone: string
        value: 0 | null
    },
): MetricRow[] => {
    const present = new Set<string>()
    for (const row of rows) if (row.time !== undefined) present.add(row.time)
    const filled = [...rows]
    const to = Date.parse(options.time.to)
    let count = 0
    for (
        let start = floorGrain(Date.parse(options.time.from), options.grain, options.timezone);
        start < to;
        start = nextGrain(start, options.grain, options.timezone)
    ) {
        count += 1
        if (count > maximumFilledBuckets) {
            throw invalidQuery(
                `fillMissing would create more than ${maximumFilledBuckets} buckets; use a coarser grain`,
            )
        }
        const time = new Date(start).toISOString()
        if (present.has(time)) continue
        const metrics: Record<string, number | null> = {}
        for (const metric of options.metrics) metrics[metric] = options.value
        filled.push({ metrics, time })
    }
    return filled
}
