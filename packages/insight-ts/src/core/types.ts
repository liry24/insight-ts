import type { InsightError } from './errors.ts'
import type {
    AdapterExecutionResult,
    DimensionDefinitions,
    DimensionValueType,
    Grain,
    HistoryGrain,
    MetricAdapterDefinition,
    MetricAggregation,
    MetricDefinitions,
    MetricMeta,
    MetricRow,
    MetricValues,
    NormalizedMetricQuery,
    ProviderDefinition,
    QueryQuality,
    Warning,
    WhereOperator,
} from './schema.ts'
import type { TimeRange } from './time.ts'

/** Flatten an intersection so editors show the resolved properties. */
export type Prettify<T> = { [K in keyof T]: T[K] } & {}

/** `T` with at least one of its optional properties present. */
export type AtLeastOne<T> = {
    [K in keyof T]-?: Required<Pick<T, K>> & Partial<Omit<T, K>>
}[keyof T]

/** The Metrics a query selects, as `{ metric: true }`. JSDoc on the Metric definition carries over. */
export type SelectMap<TMetrics extends MetricDefinitions> = AtLeastOne<{
    readonly [K in keyof TMetrics]?: true
}>

/** The dimensions a query groups rows by, as `{ dimension: true }`. */
export type GroupByMap<TDimensions extends DimensionDefinitions> = {
    readonly [K in keyof TDimensions]?: true
}

/** Which parts of the result to return. Defaults to `aggregate`, plus `rows` with `groupBy` or a grain. */
export type IncludeOptions = AtLeastOne<{
    readonly aggregate?: true
    readonly rows?: true
}>

/** The offset an RFC 3339 timestamp must end with: `Z` or `±hh:mm`. */
export type Rfc3339Offset = 'Z' | `+${number}:${number}` | `-${number}:${number}`

/** An RFC 3339 timestamp with an explicit offset, such as `2026-08-01T00:00:00Z`. */
export type Rfc3339Timestamp =
    `${number}-${number}-${number}T${number}:${number}:${number}${'' | `.${number}`}${Rfc3339Offset}`

/** A duration before now: minutes (`m`), hours (`h`), days (`d`), or weeks (`w`). */
export type RelativeDuration = `${number}${'m' | 'h' | 'd' | 'w'}`

/**
 * A timestamp a query accepts. A literal must be an `Rfc3339Timestamp`; a computed `string` is
 * validated when the query runs.
 */
export type TimestampInput = Rfc3339Timestamp | (string & {})

/**
 * A half-open range `[from, to)`, or the duration before now. `grain` splits rows into buckets.
 * With a grain, `last` counts back from the end of the current, incomplete bucket: `{ last: '7d',
 * grain: 'day' }` is today and the six days before it in the query's `timezone`.
 */
export type QueryTimeInput =
    | { readonly from: TimestampInput; readonly grain?: Grain; readonly to: TimestampInput }
    | { readonly grain?: Grain; readonly last: RelativeDuration }

/** The period to compare the aggregate with. `previous_period` is the same length just before `from`. */
export type CompareInput =
    | 'previous_period'
    | { readonly from: TimestampInput; readonly to: TimestampInput }

/** Where results come from: History when it can answer (`auto`), only History, or only the Provider. */
export type QuerySource = 'auto' | 'history' | 'live'

type ValueOfType<TType> = TType extends 'boolean'
    ? boolean
    : TType extends 'number'
      ? number
      : string

type DimensionTypeOf<TDefinition> = TDefinition extends DimensionValueType
    ? TDefinition
    : TDefinition extends { readonly type: infer TType }
      ? TType
      : never

type DefaultOperator<TType> =
    | 'eq'
    | 'ne'
    | 'in'
    | 'notIn'
    | 'isNull'
    | 'isNotNull'
    | (TType extends 'string' ? 'contains' | 'notContains' | 'matches' : never)
    | (TType extends 'number' | 'date' | 'datetime' ? 'gt' | 'gte' | 'lt' | 'lte' : never)

type OperatorOf<TDefinition> = TDefinition extends {
    readonly operators: readonly (infer TOperator extends WhereOperator)[]
}
    ? TOperator
    : DefaultOperator<DimensionTypeOf<TDefinition>>

type OperatorValue<TOperator extends WhereOperator, TValue> = TOperator extends 'in' | 'notIn'
    ? readonly TValue[]
    : TOperator extends 'isNull' | 'isNotNull'
      ? true
      : TValue

type FieldCondition<TDefinition> =
    | ('eq' extends OperatorOf<TDefinition> ? ValueOfType<DimensionTypeOf<TDefinition>> : never)
    | {
          readonly [TOperator in OperatorOf<TDefinition>]?: OperatorValue<
              TOperator,
              ValueOfType<DimensionTypeOf<TDefinition>>
          >
      }

/** Filters on dimensions. A bare value means `eq`; `AND`, `OR`, and `NOT` combine filters. */
export type Where<TDimensions extends DimensionDefinitions> = {
    readonly [TField in keyof TDimensions]?: FieldCondition<TDimensions[TField]>
} & {
    readonly AND?: readonly Where<TDimensions>[]
    readonly NOT?: Where<TDimensions>
    readonly OR?: readonly Where<TDimensions>[]
}

/** The value type of one dimension in result rows. */
export type DimensionValueOf<TDefinition> =
    | ValueOfType<DimensionTypeOf<TDefinition>>
    | (TDefinition extends { readonly nullable: true } ? null : never)

type SelectedKeys<T> = Extract<keyof T, string>

/** A query against one adapter. A Scope accepts the union of its adapters' queries. */
export type SingleAdapterQuery<
    TMetrics extends MetricDefinitions,
    TDimensions extends DimensionDefinitions,
    TSelect extends SelectMap<TMetrics> = SelectMap<TMetrics>,
    TGroupBy extends GroupByMap<TDimensions> = Record<never, never>,
> = {
    /** Compare the aggregate with another period. Adds `comparison` to the result. */
    readonly compare?: CompareInput
    /**
     * The value of each Metric in a time bucket without data. Requires `time.grain` and no
     * `groupBy`. Missing buckets are filled before `orderBy` and `limit` apply.
     */
    readonly fillMissing?: 0 | null
    /** Dimensions to split rows by, as `{ dimension: true }`. */
    readonly groupBy?: TGroupBy
    /** Which parts of the result to return. Defaults to `aggregate`, plus `rows` with `groupBy` or a grain. */
    readonly include?: IncludeOptions
    /** The most rows to return. */
    readonly limit?: number
    /** Row order, by selected Metrics and `groupBy` dimensions. */
    readonly orderBy?: Partial<
        Record<SelectedKeys<TSelect> | SelectedKeys<TGroupBy>, 'asc' | 'desc'>
    >
    /** The Metrics to return, as `{ metric: true }`. One adapter must serve all of them. */
    readonly select: TSelect
    /** Where results come from. Defaults to `auto`: History when it can answer, else the Provider. */
    readonly source?: QuerySource
    /** The time range: `{ from, to }` with explicit offsets, or `{ last: '7d' }`. */
    readonly time: QueryTimeInput
    /** IANA time zone of `grain` buckets and of `time.last`. Defaults to `UTC`. */
    readonly timezone?: string
    /** Filters on dimensions. */
    readonly where?: Where<TDimensions>
}

/** The Metric definitions of an adapter. */
export type MetricsOf<TAdapter> =
    TAdapter extends MetricAdapterDefinition<infer TMetrics, infer _TDimensions> ? TMetrics : never

/** The dimension definitions of an adapter. */
export type DimensionsOf<TAdapter> =
    TAdapter extends MetricAdapterDefinition<infer _TMetrics, infer TDimensions>
        ? TDimensions
        : never

/** Every query a set of adapters accepts. */
export type ScopeQuery<TAdapters> = TAdapters extends unknown
    ? SingleAdapterQuery<
          MetricsOf<TAdapters>,
          DimensionsOf<TAdapters>,
          SelectMap<MetricsOf<TAdapters>>,
          GroupByMap<DimensionsOf<TAdapters>>
      >
    : never

/** The adapters a Scope's Providers declare. */
export type ScopeAdapters<TScope> = AdaptersOf<
    TScope extends readonly (infer TProvider)[] ? TProvider : TScope
>

type AdaptersOf<TProvider> = TProvider extends { readonly adapters: infer TAdapters }
    ? Extract<TAdapters[keyof TAdapters], MetricAdapterDefinition>
    : never

declare const queryTypes: unique symbol

/** A query from `defineQuery`. It is the query object itself and carries its result type. */
export type DefinedQuery<TQuery, TResult> = TQuery & {
    readonly [queryTypes]?: { readonly input: TQuery; readonly result: TResult }
}

/** The result type of a query from `defineQuery`. */
export type InferQueryResult<TQuery> = TQuery extends {
    readonly [queryTypes]?: { readonly result: infer TResult }
}
    ? TResult
    : never

/** The input type of a query from `defineQuery`. */
export type InferQueryInput<TQuery> = TQuery extends {
    readonly [queryTypes]?: { readonly input: infer TInput }
}
    ? TInput
    : never

type SelectKeys<TQuery> = TQuery extends { readonly select: infer TSelect }
    ? SelectedKeys<TSelect>
    : never
type GroupKeys<TQuery> = TQuery extends { readonly groupBy: infer TGroupBy }
    ? SelectedKeys<TGroupBy>
    : never
type OrderKeys<TQuery> = TQuery extends { readonly orderBy: infer TOrderBy }
    ? SelectedKeys<TOrderBy>
    : never
type IncludeKeys<TQuery> = TQuery extends { readonly include: infer TInclude }
    ? SelectedKeys<TInclude>
    : never
type HasGrain<TQuery> = TQuery extends { readonly time: { readonly grain: Grain } } ? true : false
type HasGroups<TQuery> = [GroupKeys<TQuery>] extends [never] ? false : true

/** The adapter that serves every selected Metric, or `never` when none does. */
type OwnerOf<TAdapters, TMetric extends string> = TAdapters extends unknown
    ? [TMetric] extends [keyof MetricsOf<TAdapters>]
        ? TAdapters
        : never
    : never

type ScopeMetricKeys<TAdapters> = TAdapters extends unknown ? keyof MetricsOf<TAdapters> : never

type QueryField =
    | keyof SingleAdapterQuery<MetricDefinitions, DimensionDefinitions>
    | typeof queryTypes

/**
 * A compile-time query error. Its message appears in the editor where the value is wrong. It is an
 * object type because a literal intersected with another literal reduces the whole query to `never`.
 */
export interface QueryTypeError<TMessage extends string> {
    readonly '~insight-error': TMessage
}

type CrossAdapterError =
    QueryTypeError<'INSIGHT_Q2005: select Metrics that one adapter serves; query other adapters separately'>
type UnknownMetricError = QueryTypeError<'INSIGHT_Q2002: unsupported Metric'>
type UnknownDimensionError = QueryTypeError<'INSIGHT_Q2003: unsupported dimension'>
type OrderByError =
    QueryTypeError<'INSIGHT_Q2001: orderBy accepts only selected Metrics and groupBy dimensions'>
type IncludeError = QueryTypeError<'INSIGHT_Q2001: include accepts only aggregate and rows'>
type FillMissingError = QueryTypeError<'INSIGHT_Q2006: fillMissing requires time.grain'>
type FillMissingGroupError =
    QueryTypeError<'INSIGHT_Q2001: fillMissing cannot be combined with groupBy'>
type UnknownFieldError = QueryTypeError<'INSIGHT_Q2001: unknown query field'>

type UnsupportedOperatorError =
    QueryTypeError<'INSIGHT_Q2004: the dimension does not support this operator'>
type TimestampError =
    QueryTypeError<'INSIGHT_Q2001: timestamps need an explicit offset, such as Z or +09:00'>

/**
 * A timestamp literal must carry an offset. A computed `string`, such as `toISOString()` returns,
 * is accepted here and validated when the query runs.
 */
type TimestampCheck<TValue> = string extends TValue
    ? string
    : TValue extends Rfc3339Timestamp
      ? TValue
      : TimestampError

type RangeCheck<TRange> = TRange extends {
    readonly from: infer TFrom
    readonly to: infer TTo
}
    ? { readonly from: TimestampCheck<TFrom>; readonly to: TimestampCheck<TTo> }
    : { readonly from: Rfc3339Timestamp; readonly to: Rfc3339Timestamp }

type TimeCheck<TQuery> = TQuery extends { readonly time: infer TTime }
    ? TTime extends { readonly last: unknown }
        ? { readonly grain?: Grain; readonly last: RelativeDuration }
        : RangeCheck<TTime> & { readonly grain?: Grain }
    : QueryTimeInput

type CompareCheck<TQuery> = TQuery extends { readonly compare: infer TCompare }
    ? TCompare extends string
        ? 'previous_period'
        : RangeCheck<TCompare>
    : CompareInput

type ConditionCheck<TDefinition, TCondition> = TCondition extends object
    ? {
          readonly [O in keyof TCondition]: O extends OperatorOf<TDefinition>
              ? OperatorValue<O, ValueOfType<DimensionTypeOf<TDefinition>>>
              : UnsupportedOperatorError
      }
    : 'eq' extends OperatorOf<TDefinition>
      ? ValueOfType<DimensionTypeOf<TDefinition>>
      : UnsupportedOperatorError

/** Checks each top-level `where` field and operator against the adapter's dimensions. */
type WhereCheck<TDimensions extends DimensionDefinitions, TQuery> = TQuery extends {
    readonly where: infer TWhere
}
    ? {
          readonly [K in keyof TWhere]: K extends 'AND' | 'OR'
              ? readonly Where<TDimensions>[]
              : K extends 'NOT'
                ? Where<TDimensions>
                : K extends keyof TDimensions
                  ? ConditionCheck<TDimensions[K], TWhere[K]>
                  : UnknownDimensionError
      }
    : Where<TDimensions>

type AdapterQueryCheck<
    TAdapter,
    TQuery,
    TMetrics extends MetricDefinitions = MetricsOf<TAdapter>,
    TDimensions extends DimensionDefinitions = DimensionsOf<TAdapter>,
> = {
    readonly compare?: CompareCheck<TQuery>
    readonly fillMissing?: HasGrain<TQuery> extends true
        ? HasGroups<TQuery> extends true
            ? FillMissingGroupError
            : 0 | null
        : FillMissingError
    readonly groupBy?: {
        readonly [K in GroupKeys<TQuery>]: K extends keyof TDimensions
            ? true
            : UnknownDimensionError
    }
    readonly include?: IncludeOptions & {
        readonly [K in IncludeKeys<TQuery>]: K extends 'aggregate' | 'rows' ? true : IncludeError
    }
    readonly limit?: number
    readonly orderBy?: {
        readonly [K in OrderKeys<TQuery>]: K extends SelectKeys<TQuery> | GroupKeys<TQuery>
            ? 'asc' | 'desc'
            : OrderByError
    }
    readonly select: SelectMap<TMetrics>
    readonly source?: QuerySource
    readonly time: TimeCheck<TQuery>
    readonly timezone?: string
    readonly where?: WhereCheck<TDimensions, TQuery>
} & { readonly [K in Exclude<keyof TQuery, QueryField>]: UnknownFieldError }

/**
 * The loosest query shape. Inference accepts it so that `CheckedQuery` reports each mistake on the
 * field that has it; the Scope's query union still drives editor completions.
 */
type QueryShape = { readonly select: object; readonly time: object }

/** What a Scope's `query` and `defineQuery` infer a query against. */
export type QueryConstraint<TAdapters> = ScopeQuery<TAdapters> | QueryShape

/** Checks a query against the one adapter that serves its selected Metrics. */
export type CheckedQuery<TAdapters, TQuery> = TQuery &
    ([OwnerOf<TAdapters, SelectKeys<TQuery>>] extends [never]
        ? {
              readonly select: {
                  readonly [K in SelectKeys<TQuery>]: K extends ScopeMetricKeys<TAdapters>
                      ? CrossAdapterError
                      : UnknownMetricError
              }
          }
        : AdapterQueryCheck<OwnerOf<TAdapters, SelectKeys<TQuery>>, TQuery>)

type IncludedParts<TQuery> = [IncludeKeys<TQuery>] extends [never]
    ? HasGroups<TQuery> extends true
        ? 'aggregate' | 'rows'
        : HasGrain<TQuery> extends true
          ? 'aggregate' | 'rows'
          : 'aggregate'
    : IncludeKeys<TQuery>

type MetricValuesOf<TMetrics, TKey extends string> = {
    readonly [K in keyof Pick<TMetrics, TKey & keyof TMetrics>]: number | null
}

type RowOf<TAdapter, TQuery, TDimensions = DimensionsOf<TAdapter>> = Prettify<
    {
        readonly metrics: MetricValuesOf<MetricsOf<TAdapter>, SelectKeys<TQuery>>
    } & (HasGroups<TQuery> extends true
        ? {
              readonly dimensions: {
                  readonly [
                      K in keyof Pick<TDimensions, GroupKeys<TQuery> & keyof TDimensions>
                  ]: DimensionValueOf<TDimensions[K]>
              }
          }
        : {}) &
        (HasGrain<TQuery> extends true
            ? {
                  /** The bucket start as a UTC RFC 3339 timestamp. */
                  readonly time: string
              }
            : {})
>

/** The comparison period's aggregate and its change. `rate` is `delta / previous`. */
export interface Comparison<TValues> {
    readonly aggregate: TValues
    readonly delta: TValues
    readonly rate: TValues
}

/** `meta` of every query result: time zones, freshness, quality, and when the query ran. */
export interface QueryMeta extends MetricMeta {
    readonly quality?: QueryQuality
    /** When the client clock answered the query. */
    readonly queriedAt: string
}

type ResultOfAdapter<TAdapter, TQuery> = Prettify<
    ('aggregate' extends IncludedParts<TQuery>
        ? { readonly aggregate: MetricValuesOf<MetricsOf<TAdapter>, SelectKeys<TQuery>> }
        : {}) &
        ('rows' extends IncludedParts<TQuery>
            ? { readonly rows: readonly RowOf<TAdapter, TQuery>[] }
            : {}) &
        (TQuery extends { readonly compare: CompareInput }
            ? {
                  readonly comparison: Comparison<
                      MetricValuesOf<MetricsOf<TAdapter>, SelectKeys<TQuery>>
                  >
              }
            : {}) & { readonly meta: QueryMeta }
>

/** The result of `query` for a query against a set of adapters. */
export type QueryResult<TAdapters, TQuery> = ResultOfAdapter<
    OwnerOf<TAdapters, SelectKeys<TQuery>>,
    TQuery
>

/** The second argument of `query`. */
export interface QueryOptions {
    /** Cancels this caller's query. A request other callers share keeps running for them. */
    readonly signal?: AbortSignal
    /** `false` resolves `{ ok: false, error }` instead of rejecting. Defaults to `true`. */
    readonly throw?: boolean
}

/** The result of a query run with `{ throw: false }`. */
export type QueryOutcome<TResult extends { readonly meta: QueryMeta }> =
    | {
          readonly data: Prettify<Omit<TResult, 'meta'>>
          readonly meta: TResult['meta']
          readonly ok: true
      }
    | { readonly error: InsightError; readonly ok: false }

type Resolved<TResult extends { readonly meta: QueryMeta }, TOptions> = TOptions extends {
    readonly throw: infer TThrow
}
    ? [TThrow] extends [false]
        ? QueryOutcome<TResult>
        : [TThrow] extends [true]
          ? TResult
          : QueryOutcome<TResult> | TResult
    : TResult

/** The query methods of one Scope: `insight` itself, or `insight.scopes.<name>`. */
export interface ScopeClient<TAdapters> {
    /** Type a query once for reuse; the query object is returned unchanged. */
    defineQuery<const TQuery extends QueryConstraint<TAdapters>>(
        query: CheckedQuery<TAdapters, TQuery>,
    ): DefinedQuery<TQuery, QueryResult<TAdapters, TQuery>>
    /** Run a query against the adapter that serves its selected Metrics. */
    query<
        const TQuery extends QueryConstraint<TAdapters>,
        const TOptions extends QueryOptions = {},
    >(
        query: CheckedQuery<TAdapters, TQuery>,
        options?: TOptions,
    ): Promise<Resolved<QueryResult<TAdapters, TQuery>, TOptions>>
}

/** One Provider, or several whose adapters serve different Metrics. */
export type ScopeInput = ProviderDefinition | readonly ProviderDefinition[]

/** Named Scopes for `createInsight({ scopes })`, keyed by lower-camel-case names. */
export type ScopeDefinitions = Readonly<Record<string, ScopeInput>>

/** A configured adapter, as plugins see it. */
export interface PluginAdapter {
    readonly definition: MetricAdapterDefinition
    /** `<provider id>.<adapter key>`, such as `cloudflare-web-analytics.webAnalytics`. */
    readonly id: string
    readonly key: string
    /** The Provider id. */
    readonly provider: string
    readonly scope: string
}

/** A validated query about to run, as hooks see it. */
export interface QueryEvent {
    /** The adapter id, such as `cloudflare-web-analytics.webAnalytics`. */
    readonly adapter: string
    /** The comparison period, when the query compares. */
    readonly compare?: TimeRange
    readonly provider: string
    /** The validated query. The same object reaches `afterQuery` or `onError`, so it can key a `WeakMap`. */
    readonly query: NormalizedMetricQuery
    readonly scope: string
    readonly source: QuerySource
}

/** The result `query` resolves, without the per-query type. */
export interface QueryResultData {
    readonly aggregate?: MetricValues
    readonly comparison?: Comparison<MetricValues>
    readonly meta: QueryMeta
    readonly rows?: readonly MetricRow[]
}

/** What `afterQuery` receives: the query and its result. */
export interface AfterQueryEvent extends QueryEvent {
    readonly result: QueryResultData
}

/** What `onWarning` receives: the query and one of its quality warnings. */
export interface WarningEvent extends QueryEvent {
    readonly warning: Warning
}

/** A failed query. Validation failures happen before an adapter is chosen, so only `scope` is certain. */
export interface QueryErrorEvent extends Partial<QueryEvent> {
    readonly error: unknown
    readonly scope: string
}

/** One Provider execution. Concurrent identical queries share it. */
export interface AdapterExecution {
    readonly adapter: string
    readonly provider: string
    readonly query: NormalizedMetricQuery
    readonly scope: string
}

/** What `beforeAdapter` receives. */
export interface BeforeAdapterEvent {
    /** How many executions the scheduler started together. */
    readonly batchSize: number
    /** The same object reaches `afterAdapter`, so it can key a `WeakMap`. */
    readonly execution: AdapterExecution
}

/** What `afterAdapter` receives: the execution and its `result` or `error`. */
export type AfterAdapterEvent = {
    readonly execution: AdapterExecution
    /** How many queries shared the execution. */
    readonly requests: number
} & ({ readonly error: unknown } | { readonly result: AdapterExecutionResult })

/**
 * Observers of queries and Provider executions. Hooks run synchronously, their return values are
 * ignored, and an exception a hook throws fails the query. A query with `compare` is one query.
 */
export interface InsightHooks {
    /** After a Provider execution settles. */
    readonly afterAdapter?: (event: AfterAdapterEvent) => void
    /** After a query succeeds, before `query` resolves. */
    readonly afterQuery?: (event: AfterQueryEvent) => void
    /** Before a Provider execution starts. History answers do not execute the Provider. */
    readonly beforeAdapter?: (event: BeforeAdapterEvent) => void
    /** After a query is validated, before it runs. */
    readonly beforeQuery?: (event: QueryEvent) => void
    /** When a query fails, including validation failures. */
    readonly onError?: (event: QueryErrorEvent) => void
    /** For each `meta.quality.warnings` entry of a successful query, before `afterQuery`. */
    readonly onWarning?: (event: WarningEvent) => void
}

/** How a plugin answers an adapter's `auto` and `history` queries. */
export interface ResolveRequest {
    /** `history` forbids Provider I/O: answer from stored data or throw `INSIGHT_H4002`. */
    readonly source: 'auto' | 'history'
    readonly signal?: AbortSignal
}

/** A plugin's answer to an adapter's query, registered with `context.serve`. */
export type QueryResolver = (
    query: NormalizedMetricQuery,
    request: ResolveRequest,
) => Promise<AdapterExecutionResult>

/** What a plugin's `setup` receives. */
export interface PluginContext {
    /** Every configured adapter in every Scope. */
    readonly adapters: readonly PluginAdapter[]
    /**
     * Run a query on the Provider through the client scheduler, with its concurrency limit,
     * de-duplication, and adapter hooks.
     */
    execute(
        adapter: PluginAdapter,
        query: NormalizedMetricQuery,
        options?: { readonly signal?: AbortSignal },
    ): Promise<AdapterExecutionResult>
    /** The client clock from `createInsight({ now })`. */
    now(): Date
    /** Answer `adapter`'s `auto` and `history` queries. One plugin may serve an adapter. */
    serve(adapter: PluginAdapter, resolver: QueryResolver): void
}

/** What a plugin's `setup` returns. */
export interface PluginSetup<TController = unknown> {
    /** Exposed as `insight.<plugin name>`. */
    readonly controller?: TController
    /** Pure JSON that `insight.describe()` shows under `plugins.<plugin name>`. */
    describe?(): unknown
    readonly hooks?: InsightHooks
}

/** A plugin for `createInsight({ plugins })`. Its controller is `insight.<name>`. */
export interface InsightPlugin<TName extends string = string, TController = unknown> {
    /** A lower-camel-case name, unique among the client's plugins. */
    readonly name: TName
    setup(context: PluginContext): PluginSetup<TController>
}

/** The options of `createInsight`: `providers` or `scopes`, plus plugins, hooks, and the clock. */
export interface CreateInsightOptions<
    TProviders extends readonly ProviderDefinition[] = readonly ProviderDefinition[],
    TScopes extends ScopeDefinitions = ScopeDefinitions,
    TPlugins extends readonly InsightPlugin[] = readonly InsightPlugin[],
> {
    /** Observers of every query. They run after the plugins' hooks. */
    hooks?: InsightHooks
    /** The client clock. Every relative time and `queriedAt` reads it. */
    now?: () => Date
    /** Plugins such as `historyPlugin`, `eventsPlugin`, and `otelPlugin`, set up in order. */
    plugins?: TPlugins
    /** The Providers of a client with one Scope, queried as `insight.query`. */
    providers?: TProviders
    /** Named Scopes, queried as `insight.scopes.<name>.query`. One Provider needs no array. */
    scopes?: TScopes
}

/** Metric and dimension metadata of one adapter, from `insight.describe()`. */
export interface AdapterDescription {
    readonly dimensions: Readonly<
        Record<
            string,
            {
                readonly description?: string
                readonly nullable: boolean
                readonly operators: readonly WhereOperator[]
                readonly type: DimensionValueType
            }
        >
    >
    /** What History can capture for the adapter. */
    readonly history?: {
        readonly dimensions: readonly string[]
        readonly grains: readonly HistoryGrain[]
        readonly metrics: readonly string[]
        readonly timezone: string
    }
    readonly metrics: Readonly<
        Record<
            string,
            {
                readonly aggregation?: MetricAggregation
                readonly description?: string
                readonly sortable?: boolean
                readonly unit?: string
            }
        >
    >
    readonly provider: string
}

/** The configuration as pure JSON, from `insight.describe()`. It performs no I/O. */
export interface InsightDescription {
    /** Each plugin's `describe()` output, or `{}`. */
    readonly plugins: Readonly<Record<string, unknown>>
    /** Each Scope's adapters, by adapter id. */
    readonly scopes: Readonly<
        Record<string, { readonly adapters: Readonly<Record<string, AdapterDescription>> }>
    >
}

/** The result of `validateConfig`. */
export type ConfigValidation =
    | { readonly ok: true }
    | { readonly diagnostics: readonly InsightError[]; readonly ok: false }

/** Methods every client has. */
export interface InsightClientMethods {
    /** Describe Scopes, adapters, Metrics, dimensions, and plugins as JSON, without I/O. */
    describe(): InsightDescription
    /** Report missing credentials and other Provider configuration problems, without I/O. */
    validateConfig(): ConfigValidation
}

type ClientForConfiguration<TOptions extends CreateInsightOptions> = TOptions extends {
    readonly scopes: infer TScopes extends ScopeDefinitions
}
    ? {
          readonly scopes: {
              readonly [K in keyof TScopes]: ScopeClient<ScopeAdapters<TScopes[K]>>
          }
      }
    : TOptions extends {
            readonly providers: infer TProviders extends readonly ProviderDefinition[]
        }
      ? ScopeClient<ScopeAdapters<TProviders>>
      : never

type PluginControllers<TOptions> = TOptions extends {
    readonly plugins: readonly (infer TPlugin)[]
}
    ? {
          readonly [
              P in TPlugin as P extends InsightPlugin<infer TName, infer TController>
                  ? [TController] extends [undefined]
                      ? never
                      : TName
                  : never
          ]: P extends InsightPlugin<string, infer TController> ? TController : never
      }
    : {}

/**
 * The client `createInsight` returns: `query` (or `scopes.<name>.query`), `describe`,
 * `validateConfig`, and one property per plugin controller, such as `history` or `events`.
 */
export type InsightClient<TOptions extends CreateInsightOptions> =
    ClientForConfiguration<TOptions> & PluginControllers<TOptions> & InsightClientMethods
