import {
    invalidConfiguration,
    invalidQuery,
    ProviderError,
    requireRecord,
    unsupportedDimension,
} from './errors.ts'
import { defaultOperators, isDimensionValueType, isWhereOperator } from './operators.ts'
import { isQuality } from './quality.ts'
import type {
    AdapterExecutionContext,
    AdapterExecutionResult,
    Awaitable,
    CanonicalWhere,
    DimensionDefinitions,
    DimensionValue,
    DimensionValueType,
    HistoryCapability,
    HistoryGrain,
    MetricAdapterDefinition,
    MetricAdapterOutput,
    MetricData,
    MetricDefinitions,
    MetricRow,
    MetricValues,
    NormalizedMetricQuery,
    WhereOperator,
} from './schema.ts'
import { compareStrings, isObject, isRecord, prototypeNames } from './shared.ts'
import {
    isNormalizedUtcIso,
    isRepresentableTime,
    isValidCalendarDate,
    parseTimestamp,
} from './time.ts'
import { normalizeTimeZone } from './zoned.ts'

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

/** The options of `defineMetricAdapter`. */
export interface MetricAdapterOptions<
    TMetrics extends MetricDefinitions,
    TDimensions extends DimensionDefinitions,
> {
    /** Dimensions the adapter can group and filter by. A JSDoc comment on a key reaches queries. */
    dimensions?: TDimensions
    /**
     * Answer a validated query. Return the aggregate and rows it includes; Core keeps only those
     * and checks every value. Throw `ProviderError` for Provider and network failures.
     */
    execute(
        query: NormalizedMetricQuery,
        context: AdapterExecutionContext,
    ): Awaitable<MetricAdapterOutput>
    /** What History can capture. Defaults to daily UTC buckets of every additive Metric; `false` disables it. */
    history?: false | MetricHistoryOptions
    /** Metrics the adapter serves. A JSDoc comment on a key reaches `select` completions. */
    metrics: TMetrics
}

interface CompiledDimension {
    nullable: boolean
    operators: ReadonlySet<WhereOperator>
    type: DimensionValueType
}

type CompiledDimensions = Readonly<Record<string, CompiledDimension>>

const compiled = new WeakMap<object, CompiledDimensions>()
const checked = new WeakSet<object>()

/** Dimension names `where` reserves for combining filters. */
const filterCombinators: ReadonlySet<string> = new Set(['AND', 'NOT', 'OR'])

/**
 * Define a Metric adapter. Each Metric and dimension key becomes a typed `select` and `groupBy`
 * field, and a JSDoc comment on the key appears in editor completions for queries.
 */
export const defineMetricAdapter = <
    const TMetrics extends MetricDefinitions,
    const TDimensions extends DimensionDefinitions = Record<never, never>,
>(
    options: MetricAdapterOptions<TMetrics, TDimensions>,
): MetricAdapterDefinition<TMetrics, TDimensions> => {
    const input: unknown = options
    if (
        !isObject(input) ||
        !isRecord(input.metrics) ||
        typeof input.execute !== 'function' ||
        (input.dimensions !== undefined && !isRecord(input.dimensions))
    ) {
        throw invalidConfiguration(
            'defineMetricAdapter requires metrics, an execute function, and optional dimensions',
        )
    }
    validateMetricDefinitions(options.metrics)
    // `dimensions` defaults to no dimensions, which is what `Record<never, never>` describes.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const dimensions = (options.dimensions ?? {}) as TDimensions
    const compiledDimensions = compileDimensions(dimensions, options.metrics)
    const history =
        options.history === false
            ? undefined
            : historyCapability(options.metrics, dimensions, options.history ?? {})
    const adapter: MetricAdapterDefinition<TMetrics, TDimensions> = {
        dimensions,
        async execute(query, context) {
            const output: MetricAdapterOutput | undefined = await options.execute(query, context)
            if (!isRecord(output)) {
                throw malformed(context.provider, 'Adapter output must be a plain object')
            }
            return resultOf(query, output, output, compiledDimensions, context.provider)
        },
        ...(history ? { history } : {}),
        metricAdapter: true,
        metrics: options.metrics,
    }
    compiled.set(adapter, compiledDimensions)
    checked.add(adapter)
    return adapter
}

/** Whether `defineMetricAdapter` built the adapter, so it already checks every value it returns. */
export const isCheckedAdapter = (adapter: MetricAdapterDefinition): boolean => checked.has(adapter)

export const isMetricAdapter = (value: unknown): value is MetricAdapterDefinition =>
    isObject(value) &&
    value.metricAdapter === true &&
    isRecord(value.metrics) &&
    isRecord(value.dimensions) &&
    typeof value.execute === 'function'

export const compiledDimensionsOf = (adapter: MetricAdapterDefinition): CompiledDimensions => {
    let value = compiled.get(adapter)
    if (!value) {
        value = compileDimensions(adapter.dimensions, adapter.metrics)
        compiled.set(adapter, value)
    }
    return value
}

const compileDimensions = (
    definitions: DimensionDefinitions,
    metrics: MetricDefinitions,
): CompiledDimensions => {
    const result: Record<string, CompiledDimension> = {}
    for (const [field, definition] of Object.entries(definitions)) {
        if (prototypeNames.has(field) || filterCombinators.has(field)) {
            throw invalidConfiguration(`Dimension "${field}" is a reserved name`)
        }
        if (Object.hasOwn(metrics, field)) {
            throw invalidConfiguration(`"${field}" cannot be both a Metric and a dimension`)
        }
        const input: unknown = definition
        const type = typeof input === 'string' ? input : isObject(input) ? input.type : undefined
        if (!isDimensionValueType(type)) {
            throw invalidConfiguration(
                `Dimension "${field}" type must be boolean, date, datetime, number, or string`,
            )
        }
        const listed = isObject(input) ? input.operators : undefined
        let operators: readonly WhereOperator[]
        if (listed === undefined) operators = defaultOperators(type)
        else if (Array.isArray(listed) && listed.every(isWhereOperator)) operators = listed
        else throw invalidConfiguration(`Dimension "${field}" lists an unknown where operator`)
        result[field] = {
            nullable: isObject(input) && input.nullable === true,
            operators: new Set(operators),
            type,
        }
    }
    return result
}

const validateMetricDefinitions = (definitions: MetricDefinitions): void => {
    for (const [metric, definition] of Object.entries(definitions)) {
        if (prototypeNames.has(metric)) {
            throw invalidConfiguration(`Metric "${metric}" is a reserved name`)
        }
        if (!isRecord(definition)) {
            throw invalidConfiguration(`Metric "${metric}" must be an object`)
        }
        const aggregation = definition.aggregation
        if (!aggregation || typeof aggregation !== 'object') continue
        if (
            aggregation.kind === 'percentile' &&
            (!(aggregation.quantile > 0) || aggregation.quantile >= 1)
        ) {
            throw invalidConfiguration(`Metric "${metric}" percentile quantile must be in (0, 1)`)
        }
        if (
            aggregation.kind === 'ratio' &&
            (!Object.hasOwn(definitions, aggregation.numerator) ||
                !Object.hasOwn(definitions, aggregation.denominator))
        ) {
            throw invalidConfiguration(`Metric "${metric}" ratio inputs must be declared metrics`)
        }
    }
    rejectRatioCycles(definitions)
}

/** Ratios form a graph over Metrics; a Metric that reaches itself through it has no value. */
const rejectRatioCycles = (definitions: MetricDefinitions): void => {
    const done = new Set<string>()
    const visit = (metric: string, path: Set<string>): void => {
        if (done.has(metric)) return
        if (path.has(metric)) {
            throw invalidConfiguration(
                `Metric "${metric}" is a ratio that depends on itself: ${[...path, metric].join(' -> ')}`,
            )
        }
        const aggregation = definitions[metric]!.aggregation
        if (typeof aggregation === 'object' && aggregation.kind === 'ratio') {
            path.add(metric)
            visit(aggregation.numerator, path)
            visit(aggregation.denominator, path)
            path.delete(metric)
        }
        done.add(metric)
    }
    for (const metric of Object.keys(definitions)) visit(metric, new Set())
}

/**
 * The `sum` and `count` Metrics a Metric is computed from: itself, or the inputs of both sides of a
 * ratio. `undefined` when History cannot reproduce the Metric exactly from smaller buckets.
 */
export const additiveInputs = (
    definitions: MetricDefinitions,
    metric: string,
    seen: ReadonlySet<string> = new Set(),
): readonly string[] | undefined => {
    const aggregation = Object.hasOwn(definitions, metric)
        ? definitions[metric]!.aggregation
        : undefined
    if (aggregation === 'sum' || aggregation === 'count') return [metric]
    // `seen` guards adapters that were not built by `defineMetricAdapter`, which rejects cycles.
    if (typeof aggregation !== 'object' || aggregation.kind !== 'ratio' || seen.has(metric)) {
        return undefined
    }
    const next = new Set(seen).add(metric)
    const numerator = additiveInputs(definitions, aggregation.numerator, next)
    const denominator = additiveInputs(definitions, aggregation.denominator, next)
    return numerator && denominator ? [...numerator, ...denominator] : undefined
}

/**
 * The History grains a list names, finest last and without duplicates, or `undefined` when it is
 * not a non-empty list of `day` and `hour`.
 */
export const normalizeHistoryGrains = (value: unknown): readonly HistoryGrain[] | undefined => {
    if (
        !Array.isArray(value) ||
        value.length === 0 ||
        !value.every((grain) => grain === 'day' || grain === 'hour')
    ) {
        return undefined
    }
    return (['day', 'hour'] as const).filter((grain) => value.includes(grain))
}

/**
 * History stores time-bucketed rows of additive Metrics: sums of additive values and ratios of those
 * sums are exact for any bucket-aligned range. This declares what History can capture; the History
 * plugin stores and restores it.
 */
const historyCapability = (
    definitions: MetricDefinitions,
    dimensionDefinitions: DimensionDefinitions,
    options: MetricHistoryOptions,
): HistoryCapability | undefined => {
    if (!isRecord(options)) throw invalidConfiguration('Metric History options must be an object')
    const grains = normalizeHistoryGrains(options.grains ?? ['day'])
    if (!grains) {
        throw invalidConfiguration('Metric History grains must list "day", "hour", or both')
    }
    const timezone =
        typeof options.timezone === 'string' || options.timezone === undefined
            ? normalizeTimeZone(options.timezone ?? 'UTC')
            : undefined
    if (timezone === undefined) {
        throw invalidConfiguration(`Invalid Metric History timezone "${String(options.timezone)}"`)
    }
    const metrics =
        options.metrics ??
        Object.keys(definitions).filter((metric) => additiveInputs(definitions, metric))
    for (const metric of metrics) {
        if (!additiveInputs(definitions, metric)) {
            throw invalidConfiguration(
                `History metric "${metric}" must be additive or a ratio of additive metrics`,
            )
        }
    }
    if (metrics.length === 0) return undefined
    const dimensions = options.dimensions ?? []
    for (const dimension of dimensions) {
        if (!Object.hasOwn(dimensionDefinitions, dimension)) {
            throw invalidConfiguration(`Unknown History dimension "${dimension}"`)
        }
    }
    return { dimensions, grains, metrics, timezone }
}

/** Canonicalize `where`: sorted fields and operators, flattened AND/OR, one filter tree. */
export const normalizeWhere = (
    input: unknown,
    dimensions: CompiledDimensions,
): CanonicalWhere | undefined => {
    const where = requireRecord(input, 'where')
    const filters: CanonicalWhere[] = []
    for (const field of Object.keys(where).toSorted(compareStrings)) {
        const value = where[field]
        if (value === undefined) continue
        if (field === 'AND' || field === 'OR') {
            if (!Array.isArray(value) || value.length === 0) {
                throw invalidQuery(`where.${field} must be a non-empty array`)
            }
            filters.push(
                combine(
                    field === 'AND' ? 'and' : 'or',
                    value.map((child) => normalizeWhere(child, dimensions)),
                ),
            )
            continue
        }
        if (field === 'NOT') {
            const child = normalizeWhere(value, dimensions)
            if (!child) throw invalidQuery('where.NOT cannot be empty')
            filters.push({ filter: child, operator: 'not' })
            continue
        }
        const dimension = Object.hasOwn(dimensions, field) ? dimensions[field] : undefined
        if (!dimension) throw unsupportedDimension(field, Object.keys(dimensions))
        fieldFiltersInto(field, value, dimension, filters)
    }
    return filters.length === 0 ? undefined : combine('and', filters)
}

const fieldFiltersInto = (
    field: string,
    input: unknown,
    dimension: CompiledDimension,
    out: CanonicalWhere[],
): void => {
    const push = (operator: WhereOperator, raw: unknown) => {
        const value = operatorValue(operator, raw, dimension.type)
        out.push(value === undefined ? { field, operator } : { field, operator, value })
    }
    if (!isRecord(input)) {
        if (!dimension.operators.has('eq')) {
            throw invalidQuery(`where field "${field}" does not support operator "eq"`)
        }
        push('eq', input)
        return
    }
    let count = 0
    for (const name of Object.keys(input).toSorted(compareStrings)) {
        if (input[name] === undefined) continue
        if (!isWhereOperator(name) || !dimension.operators.has(name)) {
            throw invalidQuery(`where field "${field}" does not support operator "${name}"`)
        }
        push(name, input[name])
        count += 1
    }
    if (count === 0) throw invalidQuery(`where field "${field}" needs at least one operator`)
}

const operatorValue = (
    operator: WhereOperator,
    value: unknown,
    type: DimensionValueType,
): DimensionValue | readonly Exclude<DimensionValue, null>[] | undefined => {
    if (operator === 'isNull' || operator === 'isNotNull') {
        if (value !== true) throw invalidQuery(`where operator "${operator}" requires true`)
        return undefined
    }
    if (operator === 'in' || operator === 'notIn') {
        if (
            !Array.isArray(value) ||
            value.length === 0 ||
            !value.every((item) => valueMatches(item, type))
        ) {
            throw invalidQuery(`where operator "${operator}" has an invalid value`)
        }
        return value
    }
    if (!valueMatches(value, type)) {
        throw invalidQuery(`where operator "${operator}" has an invalid value`)
    }
    return value
}

const datePattern = /^(\d{4})-(\d{2})-(\d{2})$/

/** A `YYYY-MM-DD` date that exists in the Gregorian calendar. */
const isCalendarDate = (value: string): boolean => {
    const match = datePattern.exec(value)
    return (
        match !== null && isValidCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]))
    )
}

const valueMatches = (
    value: unknown,
    type: DimensionValueType,
): value is Exclude<DimensionValue, null> => {
    switch (type) {
        case 'boolean':
            return typeof value === 'boolean'
        case 'number':
            return typeof value === 'number' && Number.isFinite(value)
        case 'date':
            return typeof value === 'string' && isCalendarDate(value)
        case 'datetime':
            return parseTimestamp(value) !== undefined
        default:
            return typeof value === 'string'
    }
}

const combine = (
    operator: 'and' | 'or',
    input: readonly (CanonicalWhere | undefined)[],
): CanonicalWhere => {
    const flat: CanonicalWhere[] = []
    for (const filter of input) {
        if (!filter) continue
        if ('filters' in filter && filter.operator === operator) flat.push(...filter.filters)
        else flat.push(filter)
    }
    if (flat.length === 0) throw invalidQuery(`where ${operator.toUpperCase()} cannot be empty`)
    if (flat.length === 1) return flat[0]!
    const keyed = flat.map((filter) => ({ filter, key: JSON.stringify(filter) }))
    keyed.sort((left, right) => compareStrings(left.key, right.key))
    return { filters: keyed.map((entry) => entry.filter), operator }
}

/**
 * Check a result that did not come from a `defineMetricAdapter` wrapper, such as a plugin's answer,
 * and keep what the query includes.
 */
export const checkedResult = (
    adapter: MetricAdapterDefinition,
    query: NormalizedMetricQuery,
    value: unknown,
    provider: string,
): AdapterExecutionResult => {
    if (!isRecord(value) || !isRecord(value.data)) {
        throw malformed(provider, 'An execution result must be a plain object with data')
    }
    return resultOf(query, value.data, value, compiledDimensionsOf(adapter), provider)
}

const resultOf = (
    query: NormalizedMetricQuery,
    data: Record<string, unknown>,
    output: Record<string, unknown>,
    dimensions: CompiledDimensions,
    provider: string,
): AdapterExecutionResult => {
    const result: AdapterExecutionResult = { data: metricData(query, data, dimensions, provider) }
    const { meta, quality } = output
    if (meta !== undefined) {
        if (
            !isRecord(meta) ||
            (meta.freshness !== undefined && !isRecord(meta.freshness)) ||
            (meta.temporal !== undefined && !isRecord(meta.temporal))
        ) {
            throw malformed(provider, 'Adapter meta is malformed')
        }
        result.meta = meta
    }
    if (quality !== undefined) {
        if (!isQuality(quality)) throw malformed(provider, 'Adapter quality is malformed')
        result.quality = quality
    }
    return result
}

/** Keep what the query includes and check every value the adapter returned. */
const metricData = (
    query: NormalizedMetricQuery,
    output: Record<string, unknown>,
    dimensions: CompiledDimensions,
    provider: string,
): MetricData => {
    const data: { aggregate?: MetricValues; rows?: readonly MetricRow[] } = {}
    if (query.include.aggregate) {
        const aggregate = output.aggregate ?? {}
        if (!isRecord(aggregate)) throw malformed(provider, 'Adapter aggregate must be an object')
        data.aggregate = selectedValues(query.metrics, aggregate, provider)
    }
    if (query.include.rows) {
        const input = output.rows ?? []
        if (!Array.isArray(input)) throw malformed(provider, 'Adapter rows must be an array')
        const count = query.limit === undefined ? input.length : Math.min(input.length, query.limit)
        const rows: MetricRow[] = []
        const selected =
            query.dimensions.length === 0
                ? undefined
                : query.dimensions.map((field) => [field, dimensions[field]!] as const)
        const grained = query.grain !== undefined
        let lastRawTime: unknown
        let lastTime = ''
        for (let index = 0; index < count; index += 1) {
            const row: unknown = input[index]
            if (!isRecord(row) || !isRecord(row.metrics)) {
                throw malformed(provider, 'Metric rows must be objects with metrics')
            }
            const metrics = selectedValues(query.metrics, row.metrics, provider)
            const values = selected && rowDimensions(selected, row, provider)
            if (!grained) {
                rows.push(values ? { dimensions: values, metrics } : { metrics })
                continue
            }
            const raw = row.time
            if (raw !== lastRawTime || lastTime === '') {
                lastTime = rowTime(raw, provider)
                lastRawTime = raw
            }
            rows.push(
                values
                    ? { dimensions: values, metrics, time: lastTime }
                    : { metrics, time: lastTime },
            )
        }
        data.rows = rows
    }
    return data
}

const rowTime = (value: unknown, provider: string): string => {
    if (typeof value === 'string' && isNormalizedUtcIso(value)) return value
    const time = parseTimestamp(value)
    if (time === undefined || !isRepresentableTime(time)) {
        throw malformed(
            provider,
            'Metric rows require an RFC 3339 time with an offset when the query has a grain',
        )
    }
    return new Date(time).toISOString()
}

const rowDimensions = (
    selected: readonly (readonly [string, CompiledDimension])[],
    row: Record<string, unknown>,
    provider: string,
): Readonly<Record<string, DimensionValue>> => {
    const source = row.dimensions
    if (source !== undefined && !isRecord(source)) {
        throw malformed(provider, 'Metric row dimensions must be an object')
    }
    const values: Record<string, DimensionValue> = {}
    for (let index = 0; index < selected.length; index += 1) {
        const [field, dimension] = selected[index]!
        const value: unknown = source && Object.hasOwn(source, field) ? source[field] : null
        if (value === null || value === undefined) {
            if (dimension.nullable) {
                values[field] = null
                continue
            }
        } else if (valueMatches(value, dimension.type)) {
            values[field] = value
            continue
        }
        throw malformed(provider, `Dimension "${field}" has an invalid row value`)
    }
    return values
}

const selectedValues = (
    metrics: readonly string[],
    values: Record<string, unknown>,
    provider: string,
): MetricValues => {
    const selected: Record<string, number | null> = {}
    for (let index = 0; index < metrics.length; index += 1) {
        const metric = metrics[index]!
        const value = Object.hasOwn(values, metric) ? values[metric] : undefined
        if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) {
            throw malformed(provider, `Metric "${metric}" must be finite or null`)
        }
        selected[metric] = value
    }
    return selected
}

const malformed = (provider: string, message: string): ProviderError =>
    new ProviderError(provider, message)
