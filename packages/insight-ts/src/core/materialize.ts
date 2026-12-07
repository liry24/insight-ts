import { historyCorrupt, invalidConfiguration } from './errors.ts'
import type {
    DimensionDefinitions,
    DimensionValue,
    Grain,
    HistoryCapability,
    HistoryGrain,
    HistoryMaterializer,
    MetricDefinitions,
    MetricRow,
    MetricValues,
} from './schema.ts'
import { compareStrings } from './shared.ts'
import { utcBucketStart } from './time.ts'
import { isTimeZone, isZonedBoundary } from './zoned.ts'

/** What History captures for one Metric adapter. Only additive Metrics and their ratios are stored. */
export interface MetricHistoryOptions {
    /** Dimensions to capture. Restored queries may group by any subset. Defaults to none. */
    dimensions?: readonly string[]
    /**
     * Bucket sizes the adapter can capture; the History plugin stores the ones it is configured
     * with. Defaults to `['day']`.
     */
    grains?: readonly HistoryGrain[]
    /** Metrics to restore. Defaults to every additive Metric and every ratio of them. */
    metrics?: readonly string[]
    /** IANA timezone of buckets and storage partitions. Defaults to `UTC`. */
    timezone?: string
}

export const grainOrder: readonly Grain[] = ['minute', 'hour', 'day', 'week', 'month', 'year']

/**
 * History stores time-bucketed rows of additive Metrics. Sums of additive values and ratios of
 * those sums are exact for any bucket-aligned range, so History answers only those queries; every
 * other query runs live.
 */
export const metricHistory = (
    definitions: MetricDefinitions,
    dimensionDefinitions: DimensionDefinitions,
    options: MetricHistoryOptions,
): HistoryCapability | undefined => {
    const grains = options.grains ?? ['day']
    const timezone = options.timezone ?? 'UTC'
    if (
        !Array.isArray(grains) ||
        grains.length === 0 ||
        grains.some((grain) => grain !== 'day' && grain !== 'hour')
    ) {
        throw invalidConfiguration('Metric History grains must list "day", "hour", or both')
    }
    if (!isTimeZone(timezone)) {
        throw invalidConfiguration(`Invalid Metric History timezone "${timezone}"`)
    }
    const inputs = (metric: string, seen = new Set<string>()): readonly string[] | undefined => {
        const definition = Object.hasOwn(definitions, metric) ? definitions[metric] : undefined
        if (!definition || seen.has(metric)) return undefined
        if (definition.aggregation === 'sum' || definition.aggregation === 'count') return [metric]
        if (typeof definition.aggregation !== 'object' || definition.aggregation.kind !== 'ratio') {
            return undefined
        }
        const next = new Set(seen).add(metric)
        const numerator = inputs(definition.aggregation.numerator, next)
        const denominator = inputs(definition.aggregation.denominator, next)
        return numerator && denominator ? [...numerator, ...denominator] : undefined
    }
    const selected = options.metrics ?? Object.keys(definitions).filter((metric) => inputs(metric))
    for (const metric of selected) {
        if (!inputs(metric)) {
            throw invalidConfiguration(
                `History metric "${metric}" must be additive or a ratio of additive metrics`,
            )
        }
    }
    if (selected.length === 0) return undefined
    const restorable = new Set(selected)
    const stored = [...new Set(selected.flatMap((metric) => inputs(metric)!))].toSorted(
        compareStrings,
    )
    const dimensions = options.dimensions ?? []
    for (const dimension of dimensions) {
        if (!Object.hasOwn(dimensionDefinitions, dimension)) {
            throw invalidConfiguration(`Unknown History dimension "${dimension}"`)
        }
    }
    const shape: Shape = {
        definitions,
        dimensions,
        restorable,
        stored,
        timezone,
    }
    const materializers = new Map<HistoryGrain, HistoryMaterializer>()
    return {
        dimensions,
        grains: [...new Set(grains)],
        materializer(grain) {
            if (grain !== 'day' && grain !== 'hour') {
                throw invalidConfiguration('History grain must be "day" or "hour"')
            }
            let materializer = materializers.get(grain)
            if (!materializer) {
                materializer = materializerFor(shape, grain)
                materializers.set(grain, materializer)
            }
            return materializer
        },
        metrics: selected,
        timezone,
    }
}

interface Shape {
    definitions: MetricDefinitions
    dimensions: readonly string[]
    restorable: ReadonlySet<string>
    stored: readonly string[]
    timezone: string
}

const materializerFor = (
    { definitions, dimensions, restorable, stored, timezone }: Shape,
    grain: HistoryGrain,
): HistoryMaterializer => {
    const dimensionSet = new Set(dimensions)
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
        capture: (time) => ({
            dimensions,
            grain,
            include: { aggregate: false, rows: true },
            metrics: stored,
            time,
            timezone,
        }),
        grain,
        range(query) {
            if (query.where !== undefined || query.timezone !== timezone) return undefined
            const from = Date.parse(query.time.from)
            const to = Date.parse(query.time.to)
            if (!isZonedBoundary(from, grain, timezone) || !isZonedBoundary(to, grain, timezone)) {
                return undefined
            }
            if (
                query.metrics.some((metric) => !restorable.has(metric)) ||
                query.dimensions.some((dimension) => !dimensionSet.has(dimension))
            ) {
                return undefined
            }
            if (query.include.rows) {
                // Restored rows sort by time and dimensions; native orders stay with the Provider.
                if (query.orderBy !== undefined) return undefined
                if (query.grain === undefined && query.dimensions.length === 0) return undefined
                if (query.grain !== undefined && grainOrder.indexOf(query.grain) < grainIndex) {
                    return undefined
                }
                if (query.grain !== undefined && query.grain !== grain && timezone !== 'UTC') {
                    return undefined
                }
                if (
                    query.limit !== undefined &&
                    (query.grain === undefined || query.dimensions.length > 0)
                ) {
                    return undefined
                }
            }
            return query.time
        },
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
