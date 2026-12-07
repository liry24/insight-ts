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
import { compareStrings } from '../core/shared.ts'
import { grainOrder, utcBucketStart, type TimeRange } from '../core/time.ts'
import type { PluginAdapter } from '../core/types.ts'
import { isTimeZone, isZonedBoundary } from '../core/zoned.ts'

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
    /** Convert a captured result to a JSON payload. */
    store(result: AdapterExecutionResult): unknown
    readonly timezone: string
}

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
    const storedSlot = new Map(stored.map((metric, index) => [metric, index]))
    const storedCount = stored.length
    const storedStart = 1 + dimensions.length
    const width = storedStart + storedCount
    const grainIndex = grainOrder.indexOf(grain)

    const resolveMetric = (
        metric: string,
        count: number,
        sums: Float64Array,
        has: Uint8Array,
    ): number | null => {
        const aggregation = definitions[metric]!.aggregation
        if (typeof aggregation === 'object' && aggregation.kind === 'ratio') {
            const numerator = resolveMetric(aggregation.numerator, count, sums, has)
            const denominator = resolveMetric(aggregation.denominator, count, sums, has)
            return numerator === null || !denominator ? null : numerator / denominator
        }
        if (count === 0) return 0
        const slot = storedSlot.get(metric)!
        return has[slot] === 1 ? sums[slot]! : null
    }

    const resolveValues = (
        metrics: readonly string[],
        count: number,
        sums: Float64Array,
        has: Uint8Array,
    ): MetricValues => {
        const values: Record<string, number | null> = {}
        for (const metric of metrics) values[metric] = resolveMetric(metric, count, sums, has)
        return values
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
            const withAggregate = query.include.aggregate
            const aggSums = withAggregate ? new Float64Array(storedCount) : undefined
            const aggHas = withAggregate ? new Uint8Array(storedCount) : undefined
            let aggCount = 0

            const dimIndices = query.dimensions.map((dimension) => dimensionColumn.get(dimension)!)
            const dimCount = dimIndices.length

            interface GroupAccumulator {
                count: number
                has: Uint8Array
                row: Omit<MetricRow, 'metrics'>
                sums: Float64Array
            }
            const groups = query.include.rows ? new Map<string, GroupAccumulator>() : undefined
            let minProvisionalFrom: string | undefined

            for (const part of parts) {
                const provisional = part.meta?.freshness?.provisionalFrom
                if (
                    provisional !== undefined &&
                    (minProvisionalFrom === undefined || provisional < minProvisionalFrom)
                ) {
                    minProvisionalFrom = provisional
                }
                const payload = part.payload
                if (!Array.isArray(payload)) throw historyCorrupt('Metric rows')
                const start = Math.max(from, Date.parse(part.range.from))
                const end = Math.min(to, Date.parse(part.range.to))
                for (let rowIndex = 0; rowIndex < payload.length; rowIndex += 1) {
                    const row: unknown = payload[rowIndex]
                    if (!Array.isArray(row) || row.length !== width || typeof row[0] !== 'string') {
                        throw historyCorrupt('Metric rows')
                    }
                    const rowTime = Date.parse(row[0])
                    if (!Number.isFinite(rowTime)) throw historyCorrupt('Metric rows')
                    if (rowTime < start || rowTime >= end) continue

                    if (withAggregate) {
                        aggCount += 1
                        accumulateRow(aggSums!, aggHas!, row, storedStart, storedCount)
                    }

                    if (groups) {
                        const time =
                            query.grain === undefined
                                ? undefined
                                : query.grain === grain
                                  ? row[0].length === 24 && row[0].charCodeAt(23) === 90
                                      ? row[0]
                                      : new Date(rowTime).toISOString()
                                  : utcBucketStart(rowTime, query.grain)
                        let key = time ?? ''
                        if (dimCount === 1) {
                            const value = asDimensionValue(row[dimIndices[0]!])
                            key = `${key}\0${typeof value === 'string' ? `\x01${value}` : String(value)}`
                        } else if (dimCount > 1) {
                            key = `${key}\0${JSON.stringify(dimIndices.map((col) => asDimensionValue(row[col])))}`
                        }
                        let group = groups.get(key)
                        if (!group) {
                            let rowDimensions: Record<string, DimensionValue> | undefined
                            if (dimCount > 0) {
                                rowDimensions = {}
                                for (let d = 0; d < dimCount; d += 1) {
                                    rowDimensions[query.dimensions[d]!] = asDimensionValue(
                                        row[dimIndices[d]!],
                                    )
                                }
                            }
                            group = {
                                count: 0,
                                has: new Uint8Array(storedCount),
                                row: {
                                    ...(rowDimensions ? { dimensions: rowDimensions } : {}),
                                    ...(time ? { time } : {}),
                                },
                                sums: new Float64Array(storedCount),
                            }
                            groups.set(key, group)
                        }
                        group.count += 1
                        accumulateRow(group.sums, group.has, row, storedStart, storedCount)
                    }
                }
            }

            const sorted = groups
                ? [...groups].toSorted(([left], [right]) => compareStrings(left, right))
                : undefined
            const rows = sorted?.slice(0, query.limit).map(([, group]) => ({
                ...group.row,
                metrics: resolveValues(query.metrics, group.count, group.sums, group.has),
            }))

            return {
                data: {
                    ...(withAggregate
                        ? { aggregate: resolveValues(query.metrics, aggCount, aggSums!, aggHas!) }
                        : {}),
                    ...(rows ? { rows } : {}),
                },
                meta: {
                    ...(minProvisionalFrom
                        ? { freshness: { provisionalFrom: minProvisionalFrom } }
                        : {}),
                    temporal: {
                        bucketTimezone: timezone,
                        ...(query.grain === undefined ? {} : { grain: query.grain }),
                    },
                },
            }
        },
        signature: JSON.stringify({ dimensions, grain, metrics: stored, timezone, version: 1 }),
        store(result) {
            return (result.data.rows ?? []).map((row): [string, ...DimensionValue[]] => {
                if (!row.time) throw historyCorrupt('captured Metric rows without time')
                return [
                    row.time,
                    ...dimensions.map((dimension) => row.dimensions?.[dimension] ?? null),
                    ...stored.map((metric) => row.metrics[metric] ?? null),
                ]
            })
        },
        timezone,
    }
}

const accumulateRow = (
    sums: Float64Array,
    has: Uint8Array,
    row: readonly unknown[],
    storedStart: number,
    storedCount: number,
): void => {
    for (let slot = 0; slot < storedCount; slot += 1) {
        const value: unknown = row[storedStart + slot]
        if (typeof value === 'number') {
            sums[slot]! += value
            has[slot] = 1
        }
    }
}

const asDimensionValue = (value: unknown): DimensionValue =>
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
        ? value
        : null
