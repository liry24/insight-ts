import {
    invalidConfiguration,
    invalidQuery,
    ProviderError,
    requireRecord,
    unsupportedDimension,
} from './errors.ts'
import type {
    AdapterExecutionContext,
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
import { compareStrings, isRecord } from './shared.ts'
import { normalizeTimestamp } from './time.ts'
import { isTimeZone } from './zoned.ts'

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

export interface CompiledDimension {
    nullable: boolean
    operators: ReadonlySet<WhereOperator>
    type: DimensionValueType
}

export type CompiledDimensions = Readonly<Record<string, CompiledDimension>>

const compiled = new WeakMap<object, CompiledDimensions>()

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
    validateMetricDefinitions(options.metrics)
    // `dimensions` defaults to no dimensions, which is what `Record<never, never>` describes.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const dimensions = (options.dimensions ?? {}) as TDimensions
    const compiledDimensions = compileDimensions(dimensions)
    const history =
        options.history === false
            ? undefined
            : historyCapability(options.metrics, dimensions, options.history ?? {})
    const adapter: MetricAdapterDefinition<TMetrics, TDimensions> = {
        dimensions,
        async execute(query, context) {
            const output = await options.execute(query, context)
            return {
                data: metricData(query, output, compiledDimensions, context.provider),
                ...(output.meta ? { meta: output.meta } : {}),
                ...(output.quality ? { quality: output.quality } : {}),
            }
        },
        ...(history ? { history } : {}),
        metricAdapter: true,
        metrics: options.metrics,
    }
    compiled.set(adapter, compiledDimensions)
    return adapter
}

export const isMetricAdapter = (value: unknown): value is MetricAdapterDefinition =>
    isRecord(value) &&
    value.metricAdapter === true &&
    isRecord(value.metrics) &&
    isRecord(value.dimensions) &&
    typeof value.execute === 'function'

export const compiledDimensionsOf = (adapter: MetricAdapterDefinition): CompiledDimensions => {
    let value = compiled.get(adapter)
    if (!value) {
        value = compileDimensions(adapter.dimensions)
        compiled.set(adapter, value)
    }
    return value
}

const compileDimensions = (definitions: DimensionDefinitions): CompiledDimensions => {
    const result: Record<string, CompiledDimension> = {}
    for (const [field, definition] of Object.entries(definitions)) {
        if (field === '__proto__')
            throw invalidConfiguration('Dimension "__proto__" is not allowed')
        const type = typeof definition === 'string' ? definition : definition.type
        result[field] = {
            nullable: typeof definition !== 'string' && definition.nullable === true,
            operators: new Set(
                typeof definition === 'string' || !definition.operators
                    ? defaultOperators(type)
                    : definition.operators,
            ),
            type,
        }
    }
    return result
}

const validateMetricDefinitions = (definitions: MetricDefinitions): void => {
    for (const [metric, definition] of Object.entries(definitions)) {
        if (metric === '__proto__') throw invalidConfiguration('Metric "__proto__" is not allowed')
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
    if (typeof aggregation !== 'object' || aggregation.kind !== 'ratio' || seen.has(metric)) {
        return undefined
    }
    const next = new Set(seen).add(metric)
    const numerator = additiveInputs(definitions, aggregation.numerator, next)
    const denominator = additiveInputs(definitions, aggregation.denominator, next)
    return numerator && denominator ? [...numerator, ...denominator] : undefined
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
    return { dimensions, grains: [...new Set(grains)], metrics, timezone }
}

export const defaultOperators = (type: DimensionValueType): readonly WhereOperator[] => [
    'eq',
    'ne',
    'in',
    'notIn',
    'isNull',
    'isNotNull',
    ...(type === 'string' ? (['contains', 'notContains', 'matches'] as const) : []),
    ...(type === 'number' || type === 'date' || type === 'datetime'
        ? (['gt', 'gte', 'lt', 'lte'] as const)
        : []),
]

const whereOperators: ReadonlySet<string> = new Set<WhereOperator>([
    'eq',
    'ne',
    'gt',
    'gte',
    'lt',
    'lte',
    'in',
    'notIn',
    'contains',
    'notContains',
    'matches',
    'isNull',
    'isNotNull',
])

const isWhereOperator = (value: string): value is WhereOperator => whereOperators.has(value)

/** Canonicalize `where`: sorted fields and operators, flattened AND/OR, one filter tree. */
export const normalizeWhere = (
    input: unknown,
    dimensions: CompiledDimensions,
): CanonicalWhere | undefined => {
    const where = requireRecord(input, 'where')
    const filters: CanonicalWhere[] = []
    for (const field of Object.keys(where).toSorted(compareStrings)) {
        const value = where[field]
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
    for (const name of Object.keys(input).toSorted(compareStrings)) {
        if (!isWhereOperator(name) || !dimension.operators.has(name)) {
            throw invalidQuery(`where field "${field}" does not support operator "${name}"`)
        }
        push(name, input[name])
    }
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

const valueMatches = (
    value: unknown,
    type: DimensionValueType,
): value is Exclude<DimensionValue, null> =>
    type === 'boolean'
        ? typeof value === 'boolean'
        : type === 'number'
          ? typeof value === 'number' && Number.isFinite(value)
          : typeof value === 'string'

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
    return {
        filters: flat
            .map((filter) => ({ filter, key: JSON.stringify(filter) }))
            .toSorted((left, right) => compareStrings(left.key, right.key))
            .map((entry) => entry.filter),
        operator,
    }
}

/** Keep what the query includes and check every value the adapter returned. */
const metricData = (
    query: NormalizedMetricQuery,
    output: MetricAdapterOutput,
    dimensions: CompiledDimensions,
    provider: string,
): MetricData => {
    const data: { aggregate?: MetricValues; rows?: readonly MetricRow[] } = {}
    if (query.include.aggregate) {
        data.aggregate = selectedValues(query.metrics, output.aggregate ?? {}, provider)
    }
    if (query.include.rows) {
        const input = output.rows ?? []
        const count = query.limit === undefined ? input.length : Math.min(input.length, query.limit)
        const rows: MetricRow[] = []
        for (let index = 0; index < count; index += 1) {
            const row = input[index]!
            if (query.grain !== undefined && row.time === undefined) {
                throw malformed(provider, 'Metric rows require time when the query has a grain')
            }
            rows.push({
                ...(query.dimensions.length > 0
                    ? { dimensions: rowDimensions(query.dimensions, row, dimensions, provider) }
                    : {}),
                metrics: selectedValues(query.metrics, row.metrics, provider),
                ...(query.grain !== undefined && row.time !== undefined
                    ? { time: normalizeTimestamp(row.time, 'Metric row time') }
                    : {}),
            })
        }
        data.rows = rows
    }
    return data
}

const rowDimensions = (
    selected: readonly string[],
    row: MetricRow,
    dimensions: CompiledDimensions,
    provider: string,
): Readonly<Record<string, DimensionValue>> => {
    const values: Record<string, DimensionValue> = {}
    for (const field of selected) {
        const value = row.dimensions?.[field] ?? null
        const dimension = dimensions[field]!
        if (value === null ? !dimension.nullable : !valueMatches(value, dimension.type)) {
            throw malformed(provider, `Dimension "${field}" has an invalid row value`)
        }
        values[field] = value
    }
    return values
}

const selectedValues = (
    metrics: readonly string[],
    values: MetricValues,
    provider: string,
): MetricValues => {
    const selected: Record<string, number | null> = {}
    for (let index = 0; index < metrics.length; index += 1) {
        const metric = metrics[index]!
        const value = values[metric]
        if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) {
            throw malformed(provider, `Metric "${metric}" must be finite or null`)
        }
        selected[metric] = value
    }
    return selected
}

const malformed = (provider: string, message: string): ProviderError =>
    new ProviderError(provider, message)
