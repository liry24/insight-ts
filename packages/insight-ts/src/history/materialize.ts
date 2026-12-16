import { additiveInputs } from '../core/adapter.ts'
import { historyCorrupt, invalidConfiguration } from '../core/errors.ts'
import type {
    AdapterExecutionResult,
    DimensionValue,
    HistoryGrain,
    MetricMeta,
    MetricRow,
    MetricValues,
    NormalizedMetricQuery,
    QueryQuality,
} from '../core/schema.ts'
import { compareStrings, isDimensionValue } from '../core/shared.ts'
import { grainOrder, isNormalizedUtcIso, parseTimestamp, type TimeRange } from '../core/time.ts'
import type { PluginAdapter } from '../core/types.ts'
import { floorGrain, isTimeZone, isZonedBoundary } from '../core/zoned.ts'

/** One time slice of History input: a stored partition or a live result for an uncovered range. */
export interface HistoryPart {
    meta?: MetricMeta
    payload: unknown
    quality?: QueryQuality
    /** The range this part answers. Restoration keeps only the payload inside it. */
    range: TimeRange
}

/**
 * Stores and restores one adapter's buckets of one grain. Each stored row is
 * `[time, ...dimensions, ...additive Metrics]`; `signature` names that shape, so a changed shape
 * starts new History.
 */
export interface Materializer {
    /** Whether History holds what `query` needs. Otherwise only the live Provider can answer it. */
    answers(query: NormalizedMetricQuery): boolean
    /** The Provider query that captures `range`. */
    capture(range: TimeRange): NormalizedMetricQuery
    readonly grain: HistoryGrain
    restore(query: NormalizedMetricQuery, parts: readonly HistoryPart[]): AdapterExecutionResult
    readonly signature: string
    /** Convert a captured result to a JSON payload, keeping only rows before `until`. */
    store(result: AdapterExecutionResult, until?: number): unknown
    readonly timezone: string
}

/** A Metric's value from one group's sums, which start at `base` in the arena. */
type Resolve = (sums: Float64Array, has: Uint8Array, base: number, count: number) => number | null

const corrupt = () => historyCorrupt('Metric rows')

export const materializerFor = (adapter: PluginAdapter, grain: HistoryGrain): Materializer => {
    const { history, metrics: definitions } = adapter.definition
    const { dimensions, metrics: restorable, timezone } = history!
    const inputs = restorable.map((metric) => additiveInputs(definitions, metric))
    if (!isTimeZone(timezone) || inputs.some((list) => list === undefined)) {
        throw invalidConfiguration(`Adapter "${adapter.id}" declares History it cannot restore`)
    }
    const stored = [...new Set(inputs.flatMap((list) => list!))].toSorted(compareStrings)
    const restorableSet = new Set(restorable)
    const dimensionColumn = new Map(dimensions.map((dimension, index) => [dimension, 1 + index]))
    const storedCount = stored.length
    const storedStart = 1 + dimensions.length
    const width = storedStart + storedCount
    const grainIndex = grainOrder.indexOf(grain)

    /** Resolvers compiled once per Metric: ratios divide their inputs' resolved sums. */
    const resolvers = new Map<string, Resolve>()
    const resolverOf = (metric: string): Resolve => {
        const known = resolvers.get(metric)
        if (known) return known
        const aggregation = definitions[metric]!.aggregation
        let resolve: Resolve
        if (typeof aggregation === 'object' && aggregation.kind === 'ratio') {
            const numerator = resolverOf(aggregation.numerator)
            const denominator = resolverOf(aggregation.denominator)
            resolve = (sums, has, base, count) => {
                const top = numerator(sums, has, base, count)
                const bottom = denominator(sums, has, base, count)
                if (top === null || !bottom) return null
                const value = top / bottom
                return Number.isFinite(value) ? value : null
            }
        } else {
            const slot = stored.indexOf(metric)
            resolve = (sums, has, base, count) => {
                if (count === 0) return 0
                if (has[base + slot] !== 1) return null
                const value = sums[base + slot]!
                return Number.isFinite(value) ? value : null
            }
        }
        resolvers.set(metric, resolve)
        return resolve
    }
    for (const metric of restorable) resolverOf(metric)

    /** Add a stored row's Metrics to the sums at `base`. Stored values are finite or `null`. */
    const accumulate = (sums: Float64Array, has: Uint8Array, base: number, row: unknown[]) => {
        for (let slot = 0; slot < storedCount; slot += 1) {
            const value: unknown = row[storedStart + slot]
            if (value === null) continue
            if (typeof value !== 'number' || !Number.isFinite(value)) throw corrupt()
            sums[base + slot]! += value
            has[base + slot] = 1
        }
    }

    return {
        answers(query) {
            if (query.where !== undefined || query.timezone !== timezone) return false
            if (
                !isZonedBoundary(Date.parse(query.time.from), grain, timezone) ||
                !isZonedBoundary(Date.parse(query.time.to), grain, timezone)
            ) {
                return false
            }
            if (
                query.metrics.some((metric) => !restorableSet.has(metric)) ||
                query.dimensions.some((dimension) => !dimensionColumn.has(dimension))
            ) {
                return false
            }
            if (!query.include.rows) return true
            // Restored rows sort by time and dimensions; native orders stay with the Provider.
            if (query.orderBy !== undefined) return false
            if (query.grain === undefined) {
                return query.dimensions.length > 0 && query.limit === undefined
            }
            return (
                grainOrder.indexOf(query.grain) >= grainIndex &&
                (query.grain === grain || timezone === 'UTC') &&
                (query.limit === undefined || query.dimensions.length === 0)
            )
        },
        capture: (time) => ({
            dimensions,
            grain,
            include: { aggregate: false, rows: true },
            metrics: stored,
            time,
            timezone,
        }),
        grain,
        restore(query, parts) {
            const from = Date.parse(query.time.from)
            const to = Date.parse(query.time.to)
            const metrics = query.metrics
            const resolve = metrics.map(resolverOf)
            const values = (sums: Float64Array, has: Uint8Array, base: number, count: number) => {
                const result: Record<string, number | null> = {}
                for (let index = 0; index < metrics.length; index += 1) {
                    result[metrics[index]!] = resolve[index]!(sums, has, base, count)
                }
                return result
            }

            const aggregate = query.include.aggregate
                ? {
                      count: 0,
                      has: new Uint8Array(storedCount),
                      sums: new Float64Array(storedCount),
                  }
                : undefined

            // Groups live in flat arrays indexed by group number; the map only finds the number.
            const grouped = query.include.rows
            const queryGrain = query.grain
            const columns = query.dimensions.map((dimension) => dimensionColumn.get(dimension)!)
            const dimensionCount = columns.length
            const groupOf = new Map<string, number>()
            const keys: string[] = []
            const times: (string | undefined)[] = []
            const groupValues: DimensionValue[] = []
            let capacity = 16
            let counts = new Uint32Array(capacity)
            let sums = new Float64Array(capacity * storedCount)
            let has = new Uint8Array(capacity * storedCount)
            const scratch: DimensionValue[] = []

            let provisional = Number.POSITIVE_INFINITY
            let lastRaw: unknown
            let lastTime = Number.NaN
            let lastBucket: string | undefined

            for (const part of parts) {
                const provisionalFrom = parseTimestamp(part.meta?.freshness?.provisionalFrom)
                if (provisionalFrom !== undefined && provisionalFrom < provisional) {
                    provisional = provisionalFrom
                }
                const payload = part.payload
                if (!Array.isArray(payload)) throw corrupt()
                const start = Math.max(from, Date.parse(part.range.from))
                const end = Math.min(to, Date.parse(part.range.to))
                for (let rowIndex = 0; rowIndex < payload.length; rowIndex += 1) {
                    const row: unknown = payload[rowIndex]
                    if (!Array.isArray(row) || row.length !== width) throw corrupt()
                    const raw: unknown = row[0]
                    // Rows of one bucket share their time, so it is parsed once per bucket.
                    if (raw !== lastRaw) {
                        if (typeof raw !== 'string') throw corrupt()
                        const time = parseTimestamp(raw)
                        if (time === undefined) throw corrupt()
                        lastRaw = raw
                        lastTime = time
                        lastBucket =
                            queryGrain === undefined
                                ? undefined
                                : queryGrain === grain &&
                                    isNormalizedUtcIso(raw) &&
                                    isZonedBoundary(time, grain, timezone)
                                  ? raw
                                  : new Date(floorGrain(time, queryGrain, timezone)).toISOString()
                    }
                    if (lastTime < start || lastTime >= end) continue

                    if (aggregate) {
                        aggregate.count += 1
                        accumulate(aggregate.sums, aggregate.has, 0, row)
                    }
                    if (!grouped) continue

                    let key = lastBucket ?? ''
                    for (let index = 0; index < dimensionCount; index += 1) {
                        const value: unknown = row[columns[index]!]
                        if (!isDimensionValue(value)) throw corrupt()
                        scratch[index] = value
                        key += `\0${dimensionKey(value)}`
                    }
                    let group = groupOf.get(key)
                    if (group === undefined) {
                        group = keys.length
                        if (group === capacity) {
                            capacity *= 2
                            counts = grow(counts, new Uint32Array(capacity))
                            sums = grow(sums, new Float64Array(capacity * storedCount))
                            has = grow(has, new Uint8Array(capacity * storedCount))
                        }
                        groupOf.set(key, group)
                        keys.push(key)
                        times.push(lastBucket)
                        for (let index = 0; index < dimensionCount; index += 1) {
                            groupValues.push(scratch[index]!)
                        }
                    }
                    counts[group]! += 1
                    accumulate(sums, has, group * storedCount, row)
                }
            }

            const data: { aggregate?: MetricValues; rows?: MetricRow[] } = {}
            if (aggregate)
                data.aggregate = values(aggregate.sums, aggregate.has, 0, aggregate.count)
            if (grouped) {
                const order = firstByKey(keys, query.limit)
                const rows: MetricRow[] = []
                for (const group of order) {
                    const row: MetricRow = {
                        metrics: values(sums, has, group * storedCount, counts[group]!),
                    }
                    if (dimensionCount > 0) {
                        const rowDimensions: Record<string, DimensionValue> = {}
                        const base = group * dimensionCount
                        for (let column = 0; column < dimensionCount; column += 1) {
                            rowDimensions[query.dimensions[column]!] = groupValues[base + column]!
                        }
                        row.dimensions = rowDimensions
                    }
                    const time = times[group]
                    if (time !== undefined) row.time = time
                    rows.push(row)
                }
                data.rows = rows
            }
            const temporal: NonNullable<MetricMeta['temporal']> = { bucketTimezone: timezone }
            if (queryGrain !== undefined) temporal.grain = queryGrain
            const meta: MetricMeta = { temporal }
            if (provisional !== Number.POSITIVE_INFINITY) {
                meta.freshness = { provisionalFrom: new Date(provisional).toISOString() }
            }
            return { data, meta }
        },
        signature: JSON.stringify({ dimensions, grain, metrics: stored, timezone, version: 1 }),
        store(result, until) {
            const rows = result.data.rows ?? []
            const payload: unknown[][] = []
            for (const row of rows) {
                const { time } = row
                if (time === undefined) throw historyCorrupt('captured Metric rows without time')
                const parsed = parseTimestamp(time)
                if (parsed === undefined)
                    throw historyCorrupt('captured Metric rows with invalid time')
                if (until !== undefined && parsed >= until) continue
                // Columns: time, then each dimension, then each stored Metric.
                const values: unknown[] = [time]
                const rowDimensions = row.dimensions
                for (const dimension of dimensions) {
                    values.push(
                        rowDimensions && Object.hasOwn(rowDimensions, dimension)
                            ? (rowDimensions[dimension] ?? null)
                            : null,
                    )
                }
                for (const metric of stored) {
                    const value = Object.hasOwn(row.metrics, metric) ? row.metrics[metric] : null
                    values.push(typeof value === 'number' && Number.isFinite(value) ? value : null)
                }
                payload.push(values)
            }
            return payload
        },
        timezone,
    }
}

/** A group key segment: strings are tagged so they never equal another type's text. */
const dimensionKey = (value: DimensionValue): string => {
    if (typeof value !== 'string') return String(value)
    // A NUL inside a value would end the segment early, so such values are escaped.
    return value.includes('\0') ? `\x02${JSON.stringify(value)}` : `\x01${value}`
}

const grow = <T extends Float64Array | Uint8Array | Uint32Array>(from: T, to: T): T => {
    to.set(from)
    return to
}

/** Group numbers in key order, only the first `limit` of them. A small limit uses a heap. */
const firstByKey = (keys: readonly string[], limit: number | undefined): number[] => {
    if (limit !== undefined && limit <= 0) return []
    const byKey = (left: number, right: number) => compareStrings(keys[left]!, keys[right]!)
    if (limit === undefined || limit >= keys.length / 4) {
        const order = keys.map((_, index) => index).toSorted(byKey)
        return limit === undefined ? order : order.slice(0, limit)
    }
    // A max-heap of the `limit` smallest keys seen so far, backed by a fixed typed array.
    const heap = new Uint32Array(limit)
    let size = 0
    const swap = (left: number, right: number) => {
        const value = heap[left]!
        heap[left] = heap[right]!
        heap[right] = value
    }
    for (let group = 0; group < keys.length; group += 1) {
        if (size < limit) {
            heap[size] = group
            let child = size
            size += 1
            while (child > 0) {
                const parent = (child - 1) >> 1
                if (byKey(heap[parent]!, heap[child]!) >= 0) break
                swap(parent, child)
                child = parent
            }
        } else if (byKey(group, heap[0]!) < 0) {
            heap[0] = group
            let parent = 0
            for (;;) {
                const left = parent * 2 + 1
                const right = left + 1
                let largest = parent
                if (left < size && byKey(heap[left]!, heap[largest]!) > 0) largest = left
                if (right < size && byKey(heap[right]!, heap[largest]!) > 0) largest = right
                if (largest === parent) break
                swap(parent, largest)
                parent = largest
            }
        }
    }
    return Array.from(heap.subarray(0, size)).toSorted(byKey)
}
