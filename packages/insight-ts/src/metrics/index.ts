import { InsightError, invalidConfiguration, invalidQuery } from '../core/errors.ts'
import { compareStrings, isRecord, requireRecord, uniqueStrings } from '../core/shared.ts'
import {
    normalizeTimeRange,
    normalizeTimestamp,
    utcBucketStart,
    type TimeRange,
} from '../core/time.ts'
import type {
    AdapterExecutionContext,
    CapabilityAdapterDefinition,
    CapabilityContract,
    CapabilityContribution,
    CapabilitySchema,
    HistoryGrain,
    HistoryMaterializer,
    QueryQuality,
} from '../core/types.ts'
import { isTimeZone, isZonedBoundary } from '../core/zoned.ts'

export type { TimeRange }
export type Grain = 'minute' | 'hour' | 'day' | 'week' | 'month' | 'year'
export type MetricProjection = 'aggregate' | 'both' | 'rows'
export type DimensionValue = boolean | number | string | null
export type DimensionValueType = 'boolean' | 'date' | 'datetime' | 'number' | 'string'

export type MetricAggregation =
    | 'sum'
    | 'count'
    | 'mean'
    | 'non-additive'
    | { kind: 'percentile'; quantile: number }
    | { denominator: string; kind: 'ratio'; numerator: string }

export interface MetricDefinition {
    aggregation?: MetricAggregation
    unit?: string
}

export type MetricDefinitions = Readonly<Record<string, MetricDefinition>>

export type WhereOperator =
    | 'eq'
    | 'ne'
    | 'gt'
    | 'gte'
    | 'lt'
    | 'lte'
    | 'in'
    | 'notIn'
    | 'contains'
    | 'notContains'
    | 'matches'
    | 'isNull'
    | 'isNotNull'

export interface DimensionDefinition<
    TType extends DimensionValueType = DimensionValueType,
    TOperator extends WhereOperator = WhereOperator,
> {
    operators?: readonly TOperator[]
    type: TType
}

export type DimensionInput = DimensionDefinition | DimensionValueType
export type DimensionDefinitions = Readonly<Record<string, DimensionInput>>

type ValueOfType<TType> = TType extends 'boolean'
    ? boolean
    : TType extends 'number'
      ? number
      : string

type DimensionType<TDefinition> = TDefinition extends DimensionValueType
    ? TDefinition
    : TDefinition extends DimensionDefinition<infer TType>
      ? TType
      : never

type DefaultOperator<TType extends DimensionValueType> =
    | 'eq'
    | 'ne'
    | 'in'
    | 'notIn'
    | 'isNull'
    | 'isNotNull'
    | (TType extends 'string' ? 'contains' | 'notContains' | 'matches' : never)
    | (TType extends 'number' | 'date' | 'datetime' ? 'gt' | 'gte' | 'lt' | 'lte' : never)

type OperatorOf<TDefinition> = TDefinition extends {
    operators: readonly (infer TOperator extends WhereOperator)[]
}
    ? TOperator
    : DefaultOperator<DimensionType<TDefinition>>

type OperatorValue<TOperator extends WhereOperator, TValue> = TOperator extends 'in' | 'notIn'
    ? readonly TValue[]
    : TOperator extends 'isNull' | 'isNotNull'
      ? true
      : TValue

type FieldCondition<TDefinition> =
    | ('eq' extends OperatorOf<TDefinition> ? ValueOfType<DimensionType<TDefinition>> : never)
    | {
          readonly [TOperator in OperatorOf<TDefinition>]?: OperatorValue<
              TOperator,
              ValueOfType<DimensionType<TDefinition>>
          >
      }

export type Where<TDimensions extends DimensionDefinitions> = {
    readonly [TField in keyof TDimensions]?: FieldCondition<TDimensions[TField]>
} & {
    readonly AND?: readonly Where<TDimensions>[]
    readonly NOT?: Where<TDimensions>
    readonly OR?: readonly Where<TDimensions>[]
}

export type CanonicalWhere =
    | {
          field: string
          operator: WhereOperator
          value?: DimensionValue | readonly Exclude<DimensionValue, null>[]
      }
    | { filters: readonly CanonicalWhere[]; operator: 'and' | 'or' }
    | { filter: CanonicalWhere; operator: 'not' }

export type MetricValues<TMetric extends string = string> = Readonly<Record<TMetric, number | null>>
export type DimensionValues<TDimension extends string = string> = Readonly<
    Record<TDimension, DimensionValue>
>

export interface MetricPoint<TMetric extends string = string, TDimension extends string = string> {
    dimensions?: Partial<DimensionValues<TDimension>>
    time?: string
    values: MetricValues<TMetric>
}

export interface MetricData<TMetric extends string = string, TDimension extends string = string> {
    readonly aggregate: MetricValues<TMetric>
    readonly rows?: readonly MetricPoint<TMetric, TDimension>[]
}

export interface MetricQuery<
    TMetrics extends MetricDefinitions = MetricDefinitions,
    TDimensions extends DimensionDefinitions = DimensionDefinitions,
> {
    dimensions?: readonly Extract<keyof TDimensions, string>[]
    limit?: number
    metrics: readonly Extract<keyof TMetrics, string>[]
    projection?: MetricProjection
    time: TimeRange & { grain?: Grain }
    timezone?: string
    where?: Where<TDimensions>
}

export interface NormalizedMetricQuery {
    dimensions: readonly string[]
    grain: Grain | 'auto'
    limit?: number
    metrics: readonly string[]
    projection: MetricProjection
    time: TimeRange
    timezone: string
    where?: CanonicalWhere
}

export interface MetricAdapterOutput {
    meta?: MetricMeta
    points?: readonly MetricPoint[]
    quality?: QueryQuality
    values?: MetricValues
}

interface MetricExecutionData {
    readonly aggregate?: MetricValues
    readonly rows?: readonly MetricPoint[]
}

export interface MetricMeta {
    freshness?: {
        provisionalFrom?: string
    }
    temporal?: {
        bucketTimezone?: string
        grain?: Grain
        sourceTimezone?: string
    }
}

/** What History captures for one Metric adapter. Only additive Metrics and their ratios are stored. */
export interface MetricHistoryOptions {
    /** Dimensions to capture. Restored queries may group by any subset. Defaults to none. */
    dimensions?: readonly string[]
    /** Capture bucket. Defaults to `day`. */
    grain?: HistoryGrain
    /** Metrics to restore. Defaults to every additive Metric and every ratio of them. */
    metrics?: readonly string[]
    /** IANA timezone of buckets and storage partitions. Defaults to `UTC`. */
    timezone?: string
}

interface CanonicalMetricQueryInput<
    TDimensions extends DimensionDefinitions = DimensionDefinitions,
> {
    limit?: number
    projection?: MetricProjection
    time: TimeRange & { grain?: Grain }
    timezone?: string
    where?: Where<TDimensions>
}

type MetricCapabilitySchema<
    TMetrics extends MetricDefinitions,
    TDimensions extends DimensionDefinitions,
> = CapabilitySchema<
    CanonicalMetricQueryInput<TDimensions>,
    MetricData,
    MetricMeta,
    {
        dimensions: Extract<keyof TDimensions, string>
        metrics: Extract<keyof TMetrics, string>
    },
    'metrics'
>

type MetricContract = CapabilityContract<'metrics', NormalizedMetricQuery>

export interface MetricAdapterDefinition<
    TMetrics extends MetricDefinitions = MetricDefinitions,
    TDimensions extends DimensionDefinitions = DimensionDefinitions,
> extends CapabilityAdapterDefinition<
    'metrics',
    MetricCapabilitySchema<TMetrics, TDimensions>,
    NormalizedMetricQuery,
    MetricExecutionData,
    MetricMeta
> {
    dimensions: DimensionDefinitions
    metricAdapter: true
    metrics: TMetrics
}

export interface MetricAdapterOptions<
    TMetrics extends MetricDefinitions,
    TDimensions extends DimensionDefinitions,
> {
    dimensions?: TDimensions
    execute(
        query: NormalizedMetricQuery,
        context: AdapterExecutionContext,
    ): Promise<MetricAdapterOutput> | MetricAdapterOutput
    /** History capture. Defaults to daily UTC buckets of every additive Metric; `false` disables it. */
    history?: false | MetricHistoryOptions
    metrics: TMetrics
}

interface CompiledDimension {
    operators: ReadonlySet<WhereOperator>
    type: DimensionValueType
}

type CompiledDimensions = Readonly<Record<string, CompiledDimension>>

interface CompiledScope {
    metrics: MetricDefinitions
    owners: ReadonlyMap<string, MetricAdapterDefinition>
}

const compiledAdapterDimensions = new WeakMap<object, CompiledDimensions>()
const compiledScopes = new WeakMap<readonly object[], CompiledScope>()

export const defineMetricAdapter = <
    const TMetrics extends MetricDefinitions,
    const TDimensions extends DimensionDefinitions = Record<never, never>,
>(
    options: MetricAdapterOptions<TMetrics, TDimensions>,
): MetricAdapterDefinition<TMetrics, TDimensions> => {
    validateMetricDefinitions(options.metrics)
    const dimensions = options.dimensions ?? {}
    const compiled = compileDimensions(dimensions)
    const materialize =
        options.history === false
            ? undefined
            : metricHistory(options.metrics, dimensions, options.history ?? {})
    const adapter: MetricAdapterDefinition<TMetrics, TDimensions> = {
        contract: metricContract,
        dimensions,
        async execute(query: NormalizedMetricQuery, context: AdapterExecutionContext) {
            const output = await options.execute(query, context)
            return {
                data: metricData(query, output),
                ...(output.meta ? { meta: output.meta } : {}),
                ...(output.quality ? { quality: output.quality } : {}),
            }
        },
        ...(materialize ? { materialize } : {}),
        metricAdapter: true as const,
        metrics: options.metrics,
    }
    compiledAdapterDimensions.set(adapter, compiled)
    return adapter
}

const getCompiledDimensions = (adapter: MetricAdapterDefinition): CompiledDimensions => {
    let compiled = compiledAdapterDimensions.get(adapter)
    if (!compiled) {
        compiled = compileDimensions(adapter.dimensions)
        compiledAdapterDimensions.set(adapter, compiled)
    }
    return compiled
}

const compileDimensions = (definitions: DimensionDefinitions): CompiledDimensions => {
    const compiled: Record<string, CompiledDimension> = {}
    for (const [field, definition] of Object.entries(definitions)) {
        compiled[field] = {
            operators: defaultedOperators(definition),
            type: dimensionType(definition),
        }
    }
    return compiled
}

const normalizeMetricQuery = (
    query: Record<string, unknown>,
    metricDefinitions: MetricDefinitions,
    compiledDimensions: CompiledDimensions,
    metrics: readonly string[],
): NormalizedMetricQuery => {
    const dimensions =
        query.dimensions === undefined ? [] : stringArray(query.dimensions, 'dimensions')
    validateSelection(metricDefinitions, compiledDimensions, metrics, dimensions)
    const time = requireRecord(query.time, 'time')
    const inputGrain = time.grain
    if (inputGrain !== undefined && !isGrain(inputGrain)) {
        throw invalidQuery(`Unsupported time grain: ${JSON.stringify(inputGrain)}`)
    }
    const grain = inputGrain ?? 'auto'
    if (query.limit !== undefined && (!Number.isInteger(query.limit) || Number(query.limit) <= 0)) {
        throw invalidQuery('Query limit must be a positive integer')
    }
    if (
        query.timezone !== undefined &&
        (typeof query.timezone !== 'string' || !isTimeZone(query.timezone))
    ) {
        throw invalidQuery('Timezone must be an IANA time zone')
    }
    const where =
        query.where === undefined ? undefined : normalizeWhere(query.where, compiledDimensions)
    const projection =
        query.projection === undefined
            ? grain === 'auto' && dimensions.length === 0
                ? 'aggregate'
                : 'both'
            : metricProjection(query.projection)
    return {
        dimensions,
        grain,
        ...(typeof query.limit === 'number' ? { limit: query.limit } : {}),
        metrics,
        projection,
        // `time` is checked as an object above; normalizeTimeRange validates both ends.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        time: normalizeTimeRange(time as unknown as TimeRange),
        timezone: typeof query.timezone === 'string' ? query.timezone : 'UTC',
        ...(where ? { where } : {}),
    }
}

const validateSelection = (
    metrics: MetricDefinitions,
    dimensions: CompiledDimensions,
    selectedMetrics: readonly string[],
    selectedDimensions: readonly string[],
): void => {
    if (selectedMetrics.length === 0) throw invalidQuery('At least one metric is required')
    for (const metric of selectedMetrics) {
        if (!Object.hasOwn(metrics, metric)) {
            throw new InsightError('UNSUPPORTED_METRIC', `Unsupported metric: ${metric}`)
        }
    }
    for (const dimension of selectedDimensions) {
        if (!Object.hasOwn(dimensions, dimension)) {
            throw new InsightError('UNSUPPORTED_DIMENSION', `Unsupported dimension: ${dimension}`)
        }
    }
}

const validateMetricDefinitions = (definitions: MetricDefinitions): void => {
    for (const [metric, definition] of Object.entries(definitions)) {
        if (metric === '__proto__') {
            throw invalidConfiguration('Metric name "__proto__" is not allowed')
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
}

const normalizeWhere = (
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
        const compiled = dimensions[field]
        if (!compiled) {
            throw new InsightError('UNSUPPORTED_DIMENSION', `Unsupported where field: ${field}`)
        }
        fieldFiltersInto(field, value, compiled, filters)
    }
    return filters.length === 0 ? undefined : combine('and', filters)
}

const fieldFiltersInto = (
    field: string,
    input: unknown,
    compiled: CompiledDimension,
    out: CanonicalWhere[],
): void => {
    const push = (operator: WhereOperator, raw: unknown) => {
        const value = normalizeOperatorValue(operator, raw, compiled.type)
        out.push(value === undefined ? { field, operator } : { field, operator, value })
    }
    if (!isRecord(input)) {
        push('eq', input)
        return
    }
    for (const name of Object.keys(input).toSorted(compareStrings)) {
        if (!isWhereOperator(name) || !compiled.operators.has(name)) {
            throw invalidQuery(`where field "${field}" does not support operator "${name}"`)
        }
        push(name, input[name])
    }
}

const defaultOperators = (type: DimensionValueType): readonly WhereOperator[] => [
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

const normalizeOperatorValue = (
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

const isWhereOperator = (value: string): value is WhereOperator => whereOperators.has(value)

const whereOperators = new Set<string>([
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

const metricData = (
    query: NormalizedMetricQuery,
    output: MetricAdapterOutput,
): MetricExecutionData => {
    const data: { aggregate?: MetricValues; rows?: readonly MetricPoint[] } = {}
    const metrics = query.metrics
    if (includesAggregate(query.projection)) {
        data.aggregate = selectedValues(metrics, output.values ?? {}, 'value')
    }
    if (includesRows(query.projection)) {
        const points = output.points
        if (!points || points.length === 0) {
            data.rows = []
        } else {
            const count =
                query.limit === undefined ? points.length : Math.min(points.length, query.limit)
            const rows: MetricPoint[] = []
            for (let index = 0; index < count; index += 1) {
                const point = points[index]!
                rows.push({
                    ...(point.dimensions ? { dimensions: point.dimensions } : {}),
                    ...(point.time
                        ? { time: normalizeTimestamp(point.time, 'Metric point time') }
                        : {}),
                    values: selectedValues(metrics, point.values, 'point'),
                })
            }
            data.rows = rows
        }
    }
    return data
}

const selectedValues = (
    metrics: readonly string[],
    values: MetricValues,
    location: 'point' | 'value',
): MetricValues => {
    const selected: Record<string, number | null> = {}
    for (let index = 0; index < metrics.length; index += 1) {
        const metric = metrics[index]!
        const value = values[metric]
        if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) {
            throw invalidQuery(`Metric "${metric}" ${location} must be finite or null`)
        }
        selected[metric] = value
    }
    return selected
}

const grainOrder: readonly Grain[] = ['minute', 'hour', 'day', 'week', 'month', 'year']
const grainSet = new Set<string>(grainOrder)
const isGrain = (value: unknown): value is Grain => typeof value === 'string' && grainSet.has(value)

const metricProjection = (value: unknown): MetricProjection => {
    if (value !== 'aggregate' && value !== 'both' && value !== 'rows') {
        throw invalidQuery(`Unsupported Metric projection: ${JSON.stringify(value)}`)
    }
    return value
}

const includesAggregate = (projection: MetricProjection): boolean => projection !== 'rows'
const includesRows = (projection: MetricProjection): boolean => projection !== 'aggregate'

const stringArray = (value: unknown, name: string): string[] => {
    if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
        throw invalidQuery(`${name} must be a string array`)
    }
    return uniqueStrings(value)
}

const emptyValues = (metrics: readonly string[]): Record<string, number | null> => {
    const values: Record<string, number | null> = {}
    for (let index = 0; index < metrics.length; index += 1) values[metrics[index]!] = null
    return values
}

const metricContract: MetricContract = {
    key: (query) => JSON.stringify(query),
    merge(query, contributions) {
        const single = contributions.length === 1 ? contributions[0] : undefined
        if (single) {
            return {
                data: single.result.data,
                ...(single.result.meta ? { meta: single.result.meta } : {}),
                ...(single.result.quality ? { quality: single.result.quality } : {}),
            }
        }
        const withAggregate = includesAggregate(query.projection)
        const withRows = includesRows(query.projection)
        const aggregate = withAggregate ? emptyValues(query.metrics) : undefined
        const rows = withRows
            ? new Map<string, MetricPoint & { values: Record<string, number | null> }>()
            : undefined

        for (const contribution of contributions) {
            // Metric adapters canonicalize their result before Core invokes the contract.
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion
            const data = contribution.result.data as MetricExecutionData
            if (aggregate && data.aggregate) {
                for (const metric of query.metrics) {
                    if (Object.hasOwn(data.aggregate, metric)) {
                        aggregate[metric] = data.aggregate[metric] ?? null
                    }
                }
            }
            if (rows && data.rows) {
                for (const point of data.rows) {
                    const key = pointKey(point, query.dimensions)
                    let row = rows.get(key)
                    if (!row) {
                        row = {
                            ...(point.dimensions ? { dimensions: point.dimensions } : {}),
                            ...(point.time ? { time: point.time } : {}),
                            values: emptyValues(query.metrics),
                        }
                        rows.set(key, row)
                    }
                    for (const metric of query.metrics) {
                        if (Object.hasOwn(point.values, metric)) {
                            row.values[metric] = point.values[metric] ?? null
                        }
                    }
                }
            }
        }
        const mergedRows = rows
            ? [...rows]
                  .toSorted(([left], [right]) => compareStrings(left, right))
                  .slice(0, query.limit)
                  .map(([, row]) => row)
            : undefined
        return {
            contributions: contributions.map(({ result }) =>
                result.quality ? { quality: result.quality } : {},
            ),
            data: {
                ...(aggregate ? { aggregate } : {}),
                ...(mergedRows ? { rows: mergedRows } : {}),
            },
            ...mergeMetricMeta(contributions),
        }
    },
    name: 'metrics',
    normalize(input, adapters) {
        const query = requireRecord(input, 'Metric query')
        if (adapters.length === 1) {
            const adapter = adapters[0]!
            if (!isMetricAdapter(adapter)) {
                throw invalidConfiguration('Metrics contract received an invalid adapter')
            }
            const metrics = stringArray(query.metrics, 'metrics')
            return normalizeMetricQuery(
                query,
                adapter.metrics,
                getCompiledDimensions(adapter),
                metrics,
            )
        }
        const scope = getCompiledScope(adapters)
        const selectedMetrics = stringArray(query.metrics, 'metrics')
        if (selectedMetrics.length === 0) throw invalidQuery('At least one metric is required')
        const contributing: MetricAdapterDefinition[] = []
        for (const metric of selectedMetrics) {
            const owner = scope.owners.get(metric)
            if (!owner)
                throw new InsightError('UNSUPPORTED_METRIC', `Unsupported metric: ${metric}`)
            if (!contributing.includes(owner)) contributing.push(owner)
        }
        const dimensions =
            contributing.length === 1
                ? getCompiledDimensions(contributing[0]!)
                : compatibleCompiledDimensions(contributing)
        return normalizeMetricQuery(query, scope.metrics, dimensions, selectedMetrics)
    },
    plan(query, adapter) {
        if (!isMetricAdapter(adapter)) return undefined
        const metrics = query.metrics.filter((metric) => Object.hasOwn(adapter.metrics, metric))
        return metrics.length === 0 ? undefined : { ...query, metrics }
    },
    validate(adapters) {
        const owners = new Set<string>()
        for (const adapter of metricAdapters(adapters)) {
            for (const metric of Object.keys(adapter.metrics)) {
                if (owners.has(metric)) {
                    throw invalidConfiguration(
                        `Metric "${metric}" has more than one adapter in the Scope`,
                    )
                }
                owners.add(metric)
            }
        }
    },
}

const getCompiledScope = (adapters: readonly object[]): CompiledScope => {
    let cached = compiledScopes.get(adapters)
    if (!cached) {
        const owners = new Map<string, MetricAdapterDefinition>()
        const metrics: Record<string, MetricDefinition> = {}
        for (const adapter of metricAdapters(adapters)) {
            for (const [metric, definition] of Object.entries(adapter.metrics)) {
                owners.set(metric, adapter)
                metrics[metric] = definition
            }
        }
        cached = { metrics, owners }
        compiledScopes.set(adapters, cached)
    }
    return cached
}

const metricAdapters = (adapters: readonly object[]): MetricAdapterDefinition[] => {
    const metrics = adapters.filter(isMetricAdapter)
    if (metrics.length !== adapters.length) {
        throw invalidConfiguration('Metrics contract received an invalid adapter')
    }
    return metrics
}

const isMetricAdapter = (value: object): value is MetricAdapterDefinition =>
    isRecord(value) &&
    value.metricAdapter === true &&
    isRecord(value.metrics) &&
    isRecord(value.dimensions)

const compatibleCompiledDimensions = (
    adapters: readonly MetricAdapterDefinition[],
): CompiledDimensions => {
    const [first, ...rest] = adapters
    if (!first) return {}
    const firstCompiled = getCompiledDimensions(first)
    const restCompiled = rest.map(getCompiledDimensions)
    const dimensions: Record<string, CompiledDimension> = {}
    for (const [field, def] of Object.entries(firstCompiled)) {
        if (restCompiled.every((candidate) => candidate[field]?.type === def.type)) {
            const operators = new Set<WhereOperator>()
            for (const operator of def.operators) {
                if (restCompiled.every((candidate) => candidate[field]!.operators.has(operator))) {
                    operators.add(operator)
                }
            }
            dimensions[field] = { operators, type: def.type }
        }
    }
    return dimensions
}

const dimensionType = (definition: DimensionInput): DimensionValueType =>
    typeof definition === 'string' ? definition : definition.type

const defaultedOperators = (definition: DimensionInput): ReadonlySet<WhereOperator> =>
    new Set(
        typeof definition === 'string' || !definition.operators
            ? defaultOperators(dimensionType(definition))
            : definition.operators,
    )

const pointKey = (
    point: { dimensions?: Partial<DimensionValues>; time?: string },
    dimensions: readonly string[],
): string => {
    const time = point.time ?? ''
    if (dimensions.length === 0) return time
    if (dimensions.length === 1) {
        const value = point.dimensions?.[dimensions[0]!] ?? null
        return `${time}\0${typeof value === 'string' ? `\x01${value}` : String(value)}`
    }
    return `${time}\0${JSON.stringify(dimensions.map((dimension) => point.dimensions?.[dimension] ?? null))}`
}

const mergeMetricMeta = (
    contributions: readonly CapabilityContribution[],
): { meta?: MetricMeta } => {
    let first: MetricMeta | undefined
    let firstJson: string | undefined
    for (const { result } of contributions) {
        if (!result.meta) continue
        if (!first) {
            first = result.meta
        } else {
            firstJson ??= JSON.stringify(first)
            if (JSON.stringify(result.meta) !== firstJson) return {}
        }
    }
    return first ? { meta: first } : {}
}

/**
 * History stores time-bucketed rows of additive Metrics. Sums of additive values and ratios of
 * those sums are exact for any bucket-aligned range, so History answers only those queries; every
 * other query runs live.
 */
const metricHistory = (
    definitions: MetricDefinitions,
    dimensionDefinitions: DimensionDefinitions,
    options: MetricHistoryOptions,
): HistoryMaterializer<NormalizedMetricQuery, MetricExecutionData, MetricMeta> | undefined => {
    const grain = options.grain ?? 'day'
    const timezone = options.timezone ?? 'UTC'
    if (grain !== 'day' && grain !== 'hour') {
        throw invalidConfiguration('Metric History grain must be "hour" or "day"')
    }
    if (!isTimeZone(timezone)) {
        throw invalidConfiguration(`Invalid Metric History timezone "${timezone}"`)
    }
    const inputs = (metric: string, seen = new Set<string>()): readonly string[] | undefined => {
        const definition = definitions[metric]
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
        if (!Object.hasOwn(dimensionDefinitions, dimension) || dimension === 'time') {
            throw invalidConfiguration(`Unknown History dimension "${dimension}"`)
        }
    }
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
            metrics: stored,
            projection: 'rows',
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
            if (includesRows(query.projection)) {
                const rollup = query.grain !== 'auto' && query.grain !== grain
                if (query.grain === 'auto' && query.dimensions.length === 0) return undefined
                if (query.grain !== 'auto' && grainOrder.indexOf(query.grain) < grainIndex) {
                    return undefined
                }
                if (rollup && timezone !== 'UTC') return undefined
                if (
                    query.limit !== undefined &&
                    (query.grain === 'auto' || query.dimensions.length > 0)
                ) {
                    return undefined
                }
            }
            return query.time
        },
        restore(query, parts) {
            const from = Date.parse(query.time.from)
            const to = Date.parse(query.time.to)
            const withAggregate = includesAggregate(query.projection)
            const withRows = includesRows(query.projection)
            const aggSums = withAggregate ? new Float64Array(storedCount) : undefined
            const aggHas = withAggregate ? new Uint8Array(storedCount) : undefined
            let aggCount = 0

            const dimIndices = query.dimensions.map((dimension) => dimensionColumn.get(dimension)!)
            const dimCount = dimIndices.length

            interface GroupAccumulator {
                count: number
                has: Uint8Array
                point: Omit<MetricPoint, 'values'>
                sums: Float64Array
            }
            const groups = withRows ? new Map<string, GroupAccumulator>() : undefined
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
                if (!Array.isArray(payload)) {
                    throw new InsightError(
                        'HISTORY_CORRUPT',
                        'History contains invalid Metric rows',
                    )
                }
                const start = Math.max(from, Date.parse(part.range.from))
                const end = Math.min(to, Date.parse(part.range.to))
                for (let rowIndex = 0; rowIndex < payload.length; rowIndex += 1) {
                    const row: unknown = payload[rowIndex]
                    if (!Array.isArray(row) || row.length !== width || typeof row[0] !== 'string') {
                        throw new InsightError(
                            'HISTORY_CORRUPT',
                            'History contains invalid Metric rows',
                        )
                    }
                    const rowTime = Date.parse(row[0])
                    if (!Number.isFinite(rowTime)) {
                        throw new InsightError(
                            'HISTORY_CORRUPT',
                            'History contains invalid Metric rows',
                        )
                    }
                    if (rowTime < start || rowTime >= end) continue

                    if (withAggregate) {
                        aggCount += 1
                        accumulateRow(aggSums!, aggHas!, row, storedStart, storedCount)
                    }

                    if (groups) {
                        const time =
                            query.grain === 'auto'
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
                            let pointDimensions: Record<string, DimensionValue> | undefined
                            if (dimCount > 0) {
                                pointDimensions = {}
                                for (let d = 0; d < dimCount; d += 1) {
                                    pointDimensions[query.dimensions[d]!] = asDimensionValue(
                                        row[dimIndices[d]!],
                                    )
                                }
                            }
                            group = {
                                count: 0,
                                has: new Uint8Array(storedCount),
                                point: {
                                    ...(pointDimensions ? { dimensions: pointDimensions } : {}),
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
                ...group.point,
                values: resolveValues(query.metrics, group.count, group.sums, group.has),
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
                        ...(query.grain === 'auto' ? {} : { grain: query.grain }),
                    },
                },
            }
        },
        signature: JSON.stringify({ dimensions, grain, metrics: stored, timezone, version: 1 }),
        store(result) {
            return (result.data.rows ?? []).map((point): [string, ...DimensionValue[]] => {
                if (!point.time) {
                    throw new InsightError('HISTORY_CORRUPT', 'Captured Metric rows require time')
                }
                return [
                    point.time,
                    ...dimensions.map((dimension) => point.dimensions?.[dimension] ?? null),
                    ...stored.map((metric) => point.values[metric] ?? null),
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
