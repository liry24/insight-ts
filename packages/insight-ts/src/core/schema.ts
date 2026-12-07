import type { InsightWarningCode } from '../diagnostics/catalog.ts'
import type { InsightError } from './errors.ts'
import type { TimeRange } from './time.ts'

export type Awaitable<T> = Promise<T> | T

/** Calendar buckets a query can group rows by. Weeks start on Monday. */
export type Grain = 'minute' | 'hour' | 'day' | 'week' | 'month' | 'year'

/** A dimension value in result rows. */
export type DimensionValue = boolean | number | string | null
/** The value type of a dimension; it decides the default filter operators. */
export type DimensionValueType = 'boolean' | 'date' | 'datetime' | 'number' | 'string'

/**
 * How a Metric combines across rows and time. History stores only `sum` and `count` Metrics and
 * ratios of them, because only those reproduce exactly from smaller buckets.
 */
export type MetricAggregation =
    | 'sum'
    | 'count'
    | 'mean'
    | 'non-additive'
    | { kind: 'percentile'; quantile: number }
    | { denominator: string; kind: 'ratio'; numerator: string }

/** One Metric of `defineMetricAdapter({ metrics })`. */
export interface MetricDefinition {
    /** How the Metric combines across rows and time. History stores only additive Metrics. */
    aggregation?: MetricAggregation
    /** What the Metric measures, shown by `describe()`. */
    description?: string
    /** Whether the adapter can order rows by this Metric before applying `limit`. */
    sortable?: boolean
    /** A UCUM-style unit such as `ms`, `1`, or `{view}`. */
    unit?: string
}

export type MetricDefinitions = Readonly<Record<string, MetricDefinition>>

/** A filter operator in `where`. */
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

/** One dimension of `defineMetricAdapter({ dimensions })`. A bare type such as `'string'` also works. */
export interface DimensionDefinition<
    TType extends DimensionValueType = DimensionValueType,
    TOperator extends WhereOperator = WhereOperator,
> {
    /** What the dimension describes, shown by `describe()`. */
    description?: string
    /** Whether rows can hold `null` for this dimension. Defaults to `false`. */
    nullable?: boolean
    /** Filter operators the adapter supports. Defaults to every operator valid for `type`. */
    operators?: readonly TOperator[]
    type: TType
}

export type DimensionInput = DimensionDefinition | DimensionValueType
export type DimensionDefinitions = Readonly<Record<string, DimensionInput>>

export type CanonicalWhere =
    | {
          field: string
          operator: WhereOperator
          value?: DimensionValue | readonly Exclude<DimensionValue, null>[]
      }
    | { filters: readonly CanonicalWhere[]; operator: 'and' | 'or' }
    | { filter: CanonicalWhere; operator: 'not' }

export interface MetricOrder {
    direction: 'asc' | 'desc'
    /** A selected Metric or a grouped dimension. */
    field: string
}

/** The query an adapter receives after Core validated and canonicalized it. */
export interface NormalizedMetricQuery {
    dimensions: readonly string[]
    /** Time buckets for rows. Without it, rows are not split by time. */
    grain?: Grain
    include: { readonly aggregate: boolean; readonly rows: boolean }
    limit?: number
    metrics: readonly string[]
    orderBy?: readonly MetricOrder[]
    time: TimeRange
    timezone: string
    where?: CanonicalWhere
}

export type MetricValues<TMetric extends string = string> = Readonly<Record<TMetric, number | null>>

export interface MetricRow {
    dimensions?: Readonly<Record<string, DimensionValue>>
    metrics: MetricValues
    /** The bucket start, present when the query has a grain. */
    time?: string
}

/**
 * A data-quality notice. Built-in Providers use `INSIGHT_W6xxx` codes, documented at
 * `https://insight.liria.me/errors/<code>`; custom adapters may use their own.
 */
export interface Warning {
    code: InsightWarningCode | (string & {})
    message: string
}

/** How far the data can be trusted. Every flag is conservative: any part that has it sets it. */
export interface QueryQuality {
    /** Values are estimates, for example from sampling or a widened range. */
    approximate?: boolean
    /** Some data is missing, for example from a row limit or a partial Provider error. */
    partial?: boolean
    sampled?: boolean
    /** The lowest fraction of events the Provider sampled, such as `0.1` for one in ten. */
    sampleRate?: number
    /** Where the data came from when History took part in the query. */
    source?: 'history' | 'live' | 'mixed'
    thresholded?: boolean
    warnings?: readonly Warning[]
}

export interface MetricMeta {
    freshness?: {
        /** The first instant whose data the Provider may still revise. */
        provisionalFrom?: string
    }
    temporal?: {
        /** The time zone of the returned buckets. */
        bucketTimezone?: string
        grain?: Grain
        /** The time zone the Provider stores data in, when it differs from the buckets. */
        sourceTimezone?: string
    }
}

/** What an adapter's `execute` returns. Core keeps only what the query includes. */
export interface MetricAdapterOutput {
    aggregate?: MetricValues
    meta?: MetricMeta
    quality?: QueryQuality
    rows?: readonly MetricRow[]
}

export interface MetricData {
    readonly aggregate?: MetricValues
    readonly rows?: readonly MetricRow[]
}

export interface AdapterExecutionResult {
    data: MetricData
    meta?: MetricMeta
    quality?: QueryQuality
}

/** The second argument of an adapter's `execute`. */
export interface AdapterExecutionContext {
    /** The adapter id, such as `app.usage`. */
    adapter: string
    /** The client clock from `createInsight({ now })`. */
    now(): Date
    /** The Provider id. */
    provider: string
    /** The Scope the query runs in. */
    scope: string
    /** Aborts when every caller sharing the execution has aborted. */
    signal?: AbortSignal
}

/** Time buckets History stores. Partitions span one day of hours or one month of days. */
export type HistoryGrain = 'day' | 'hour'

/** One time slice of History input: a stored partition or a live result for an uncovered range. */
export interface HistoryPart {
    meta?: MetricMeta
    payload: unknown
    quality?: QueryQuality
    /** The range this part answers. Restoration keeps only the payload inside it. */
    range: TimeRange
}

/**
 * How an adapter stores and restores History. A materializer captures time-bucketed data in one
 * fixed shape; `signature` identifies that shape, so a changed shape starts new History.
 */
export interface HistoryMaterializer {
    capture(range: TimeRange): NormalizedMetricQuery
    readonly grain: HistoryGrain
    /** The range History can answer for `query`, or `undefined` when only the live Provider can. */
    range(query: NormalizedMetricQuery): TimeRange | undefined
    restore(query: NormalizedMetricQuery, parts: readonly HistoryPart[]): AdapterExecutionResult
    readonly signature: string
    /** Convert a captured result to a JSON payload. */
    store(result: AdapterExecutionResult): unknown
    readonly timezone: string
}

/** What History can store and restore for one adapter. The History plugin picks the grains. */
export interface HistoryCapability {
    /** Dimensions History captures. Restored queries may group by any subset. */
    readonly dimensions: readonly string[]
    /** Bucket sizes this adapter can capture. */
    readonly grains: readonly HistoryGrain[]
    /** The materializer that stores and restores buckets of `grain`. */
    materializer(grain: HistoryGrain): HistoryMaterializer
    /** Metrics History can restore. */
    readonly metrics: readonly string[]
    /** IANA time zone of buckets and storage partitions. */
    readonly timezone: string
}

/** A Metric adapter, as `defineMetricAdapter` returns it. */
export interface MetricAdapterDefinition<
    TMetrics extends MetricDefinitions = MetricDefinitions,
    TDimensions extends DimensionDefinitions = DimensionDefinitions,
> {
    readonly dimensions: TDimensions
    execute(
        query: NormalizedMetricQuery,
        context: AdapterExecutionContext,
    ): Promise<AdapterExecutionResult>
    /** What History can capture. Without it, the adapter always answers live. */
    readonly history?: HistoryCapability
    readonly metricAdapter: true
    readonly metrics: TMetrics
}

/** A Provider: an id and its adapters, such as `cloudflareWebAnalytics()` or `defineProvider()`. */
export interface ProviderDefinition<
    TId extends string = string,
    TAdapters extends Readonly<Record<string, MetricAdapterDefinition>> = Readonly<
        Record<string, MetricAdapterDefinition>
    >,
> {
    adapters: TAdapters
    /** ASCII kebab-case id, unique within a Scope. */
    id: TId
    /**
     * Report configuration problems, such as missing credentials, without I/O. `validateConfig`
     * collects them.
     */
    validate?(): readonly InsightError[]
}
