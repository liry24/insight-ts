import type { InsightError } from './errors.ts'
import type { DefaultOperator } from './operators.ts'
import type {
    AdapterExecutionResult,
    DimensionDefinition,
    DimensionDefinitions,
    DimensionValueType,
    Grain,
    HistoryCapability,
    MetricAdapterDefinition,
    MetricDefinition,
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
export type AtLeastOne<T> = Partial<T> & { [K in keyof T]-?: Required<Pick<T, K>> }[keyof T]

/** A non-empty array. */
type NonEmpty<T> = readonly [T, ...T[]]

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

/** The offset an RFC 3339 timestamp must end with: `Z` (or `z`) or `±hh:mm`. */
export type Rfc3339Offset = 'Z' | 'z' | `+${number}:${number}` | `-${number}:${number}`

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

type OperatorOf<TDefinition> = TDefinition extends {
    readonly operators: readonly (infer TOperator extends WhereOperator)[]
}
    ? TOperator
    : DefaultOperator<DimensionTypeOf<TDefinition>>

type OperatorValue<TOperator extends WhereOperator, TValue> = TOperator extends 'in' | 'notIn'
    ? NonEmpty<TValue>
    : TOperator extends 'isNull' | 'isNotNull'
      ? true
      : TValue

type FieldCondition<TDefinition> =
    | ('eq' extends OperatorOf<TDefinition> ? ValueOfType<DimensionTypeOf<TDefinition>> : never)
    | AtLeastOne<{
          readonly [TOperator in OperatorOf<TDefinition>]?: OperatorValue<
              TOperator,
              ValueOfType<DimensionTypeOf<TDefinition>>
          >
      }>

/** Filters on dimensions. A bare value means `eq`; `AND`, `OR`, and `NOT` combine filters. */
export type Where<TDimensions extends DimensionDefinitions> = {
    readonly [TField in keyof TDimensions]?: FieldCondition<TDimensions[TField]>
} & {
    readonly AND?: NonEmpty<Where<TDimensions>>
    readonly NOT?: Where<TDimensions>
    readonly OR?: NonEmpty<Where<TDimensions>>
}

/** The value type of one dimension in result rows. */
export type DimensionValueOf<TDefinition> =
    | ValueOfType<DimensionTypeOf<TDefinition>>
    | (TDefinition extends { readonly nullable: true } ? null : never)

/**
 * The keys of a `{ key: true }` map that may be selected. A key whose value is only `undefined`
 * selects nothing, as at runtime.
 */
type SelectedKeys<T> = T extends object
    ? { [K in keyof T]-?: [Exclude<T[K], undefined>] extends [never] ? never : K }[keyof T] & string
    : never

/** The keys of a `{ key: true }` map that are always selected: required and never `undefined`. */
type CertainKeys<T, TKeys extends keyof T = keyof T> = [T] extends [object]
    ? {
          [K in TKeys]-?: {} extends Pick<T, K> ? never : undefined extends T[K] ? never : K
      }[TKeys] &
          string
    : never

/** `SelectedKeys` of the map at `TQuery[TField]`. */
type KeysOf<TQuery, TField extends string> = TQuery extends {
    readonly [P in TField]: infer TMap
}
    ? SelectedKeys<TMap>
    : never

/** `CertainKeys` of the map at `TQuery[TField]`. */
type CertainKeysOf<TQuery, TField extends string> = TQuery extends {
    readonly [P in TField]: infer TMap
}
    ? CertainKeys<TMap>
    : never

/**
 * A query against one adapter. A Scope accepts the union of its adapters' queries. The keys of
 * `TSelect` and `TGroupBy`, the selected Metrics and grouped dimensions, are what `orderBy` accepts.
 */
export type SingleAdapterQuery<
    TMetrics extends MetricDefinitions,
    TDimensions extends DimensionDefinitions,
    TSelect = SelectMap<TMetrics>,
    TGroupBy = Record<never, never>,
> = {
    /** Compare the aggregate with another period. Adds `comparison` to the result. */
    readonly compare?: CompareInput
    /**
     * The value of each Metric in a time bucket without data. Requires `time.grain` and no
     * `groupBy`. Missing buckets are filled before `orderBy` and `limit` apply.
     */
    readonly fillMissing?: 0 | null
    /** Dimensions to split rows by, as `{ dimension: true }`. */
    readonly groupBy?: GroupByMap<TDimensions>
    /** Which parts of the result to return. Defaults to `aggregate`, plus `rows` with `groupBy` or a grain. */
    readonly include?: IncludeOptions
    /** The most rows to return. */
    readonly limit?: number
    /** Row order, by selected Metrics and `groupBy` dimensions. */
    readonly orderBy?: AtLeastOne<{
        readonly [K in SelectedKeys<TSelect> | SelectedKeys<TGroupBy>]?: 'asc' | 'desc'
    }>
    /** The Metrics to return, as `{ metric: true }`. One adapter must serve all of them. */
    readonly select: SelectMap<TMetrics>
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

/** Whether the query may set `time.grain`; `grain: undefined` sets none, as at runtime. */
type GrainOf<TQuery> = TQuery extends { readonly time: infer TTime }
    ? 'grain' extends keyof TTime
        ? TTime['grain']
        : never
    : never
type HasGrain<TQuery> = [Exclude<GrainOf<TQuery>, undefined>] extends [never] ? false : true
type CertainGrain<TQuery> = [TQuery] extends [{ readonly time: { readonly grain: infer TGrain } }]
    ? [undefined] extends [TGrain]
        ? false
        : [TGrain] extends [never]
          ? false
          : true
    : false
type CompareOf<TQuery> = 'compare' extends keyof TQuery ? TQuery['compare'] : never
type HasCompare<TQuery> = [Exclude<CompareOf<TQuery>, undefined>] extends [never] ? false : true
type CertainCompare<TQuery> = [TQuery] extends [{ readonly compare: infer TCompare }]
    ? [undefined] extends [TCompare]
        ? false
        : [TCompare] extends [never]
          ? false
          : true
    : false
type HasGroups<TQuery> = [KeysOf<TQuery, 'groupBy'>] extends [never] ? false : true
type CertainGroups<TQuery> = [CertainKeysOf<TQuery, 'groupBy'>] extends [never] ? false : true

/** The adapter that serves every selected Metric, or `never` when none does. */
type OwnerOf<TAdapters, TMetric extends string> = [TMetric] extends [never]
    ? never
    : TAdapters extends unknown
      ? [TMetric] extends [keyof MetricsOf<TAdapters>]
          ? TAdapters
          : never
      : never

type ScopeMetricKeys<TAdapters> = TAdapters extends unknown ? keyof MetricsOf<TAdapters> : never

/**
 * A compile-time query error. Its message appears in the editor where the value is wrong. It is an
 * object type because a literal intersected with another literal reduces the whole query to `never`.
 */
export interface QueryTypeError<TMessage extends string> {
    readonly '~insight-error': TMessage
}

/**
 * A timestamp literal must carry an offset, which a template literal type cannot require of a
 * `string`. A computed `string`, such as `toISOString()` returns, is validated when the query runs.
 */
type TimestampCheck<TValue> = string extends TValue
    ? string
    : TValue extends Rfc3339Timestamp
      ? TValue
      : QueryTypeError<'INSIGHT_Q2001: timestamps need an explicit offset, such as Z or +09:00'>

type RangeCheck<TRange> = TRange extends { readonly from: infer TFrom; readonly to: infer TTo }
    ? { readonly from: TimestampCheck<TFrom>; readonly to: TimestampCheck<TTo> }
    : unknown

/** What the query's own values add to its adapter's query type. */
type ValueChecks<TQuery> = {
    readonly [K in Extract<keyof TQuery, 'compare' | 'time'>]?: RangeCheck<
        Exclude<TQuery[K], undefined>
    >
} & (TQuery extends { readonly fillMissing: 0 | null }
    ? HasGrain<TQuery> extends false
        ? { readonly fillMissing: QueryTypeError<'INSIGHT_Q2006: fillMissing requires time.grain'> }
        : HasGroups<TQuery> extends true
          ? {
                readonly fillMissing: QueryTypeError<'INSIGHT_Q2001: fillMissing cannot be combined with groupBy'>
            }
          : unknown
    : unknown)

/** The query type of the adapter that serves the query, with `orderBy` limited to its selection. */
type AdapterQuery<TAdapter, TQuery> = TAdapter extends unknown
    ? SingleAdapterQuery<
          MetricsOf<TAdapter>,
          DimensionsOf<TAdapter>,
          { readonly [K in KeysOf<TQuery, 'select'>]: true },
          { readonly [K in KeysOf<TQuery, 'groupBy'>]: true }
      > &
          ValueChecks<TQuery>
    : never

/**
 * The loosest query shape. Inference accepts it so that `CheckedQuery` reports each mistake on the
 * field that has it; the Scope's query union still drives editor completions.
 */
type QueryShape = { readonly select: object; readonly time: object }

/** What a Scope's `query` and `defineQuery` infer a query against. */
export type QueryConstraint<TAdapters> = ScopeQuery<TAdapters> | QueryShape

/**
 * Checks a query against the one adapter that serves its selected Metrics, or reports the Metrics
 * no single adapter serves. The `TQuery` branch is where TypeScript infers the query from.
 */
export type CheckedQuery<TAdapters, TQuery> = [
    OwnerOf<TAdapters, KeysOf<TQuery, 'select'>>,
] extends [never]
    ? TQuery & {
          readonly select: [KeysOf<TQuery, 'select'>] extends [never]
              ? QueryTypeError<'INSIGHT_Q2001: select must include at least one Metric'>
              : {
                    readonly [K in KeysOf<TQuery, 'select'>]: K extends ScopeMetricKeys<TAdapters>
                        ? QueryTypeError<'INSIGHT_Q2005: select Metrics that one adapter serves; query other adapters separately'>
                        : QueryTypeError<'INSIGHT_Q2002: unsupported Metric'>
                }
      } & ValueChecks<TQuery>
    : AdapterQuery<OwnerOf<TAdapters, KeysOf<TQuery, 'select'>>, TQuery>

/** The default parts: `aggregate`, plus `rows` with `groupBy` keys `TGroups` or a grain. */
type DefaultParts<TGroups, TGrain extends boolean> =
    | 'aggregate'
    | ([TGroups] extends [never] ? (TGrain extends true ? 'rows' : never) : 'rows')

/** The result parts a query may return. */
type IncludedParts<TQuery> = [KeysOf<TQuery, 'include'>] extends [never]
    ? DefaultParts<KeysOf<TQuery, 'groupBy'>, HasGrain<TQuery>>
    : KeysOf<TQuery, 'include'>

/** The result parts a query always returns. */
type CertainParts<TQuery> = [KeysOf<TQuery, 'include'>] extends [never]
    ? DefaultParts<CertainKeysOf<TQuery, 'groupBy'>, CertainGrain<TQuery>>
    : CertainKeysOf<TQuery, 'include'>

/** A result part: required when certain, optional when the query may omit it. */
type Part<TName extends string, TQuery, TValue> =
    TName extends CertainParts<TQuery>
        ? TValue
        : TName extends IncludedParts<TQuery>
          ? Partial<TValue>
          : {}

/** Selected Metrics, required when always selected and optional when maybe selected. */
type MetricValuesOf<TMetrics, TQuery> = {
    readonly [K in keyof Pick<TMetrics, CertainKeysOf<TQuery, 'select'> & keyof TMetrics>]:
        | number
        | null
} & {
    readonly [
        K in keyof Pick<
            TMetrics,
            Exclude<KeysOf<TQuery, 'select'>, CertainKeysOf<TQuery, 'select'>> & keyof TMetrics
        >
    ]?: number | null
}

/** Grouped dimensions, required when always grouped and optional when maybe grouped. */
type DimensionValuesOf<TDimensions, TQuery> = {
    readonly [
        K in keyof Pick<TDimensions, CertainKeysOf<TQuery, 'groupBy'> & keyof TDimensions>
    ]: DimensionValueOf<TDimensions[K]>
} & {
    readonly [
        K in keyof Pick<
            TDimensions,
            Exclude<KeysOf<TQuery, 'groupBy'>, CertainKeysOf<TQuery, 'groupBy'>> & keyof TDimensions
        >
    ]?: DimensionValueOf<TDimensions[K]>
}

type RowOf<TAdapter, TQuery> = Prettify<
    {
        readonly metrics: Prettify<MetricValuesOf<MetricsOf<TAdapter>, TQuery>>
    } & (CertainGroups<TQuery> extends true
        ? {
              readonly dimensions: Prettify<DimensionValuesOf<DimensionsOf<TAdapter>, TQuery>>
          }
        : HasGroups<TQuery> extends true
          ? {
                readonly dimensions?: Prettify<DimensionValuesOf<DimensionsOf<TAdapter>, TQuery>>
            }
          : {}) &
        (CertainGrain<TQuery> extends true
            ? {
                  /** The bucket start as a UTC RFC 3339 timestamp. */
                  readonly time: string
              }
            : HasGrain<TQuery> extends true
              ? {
                    /** The bucket start as a UTC RFC 3339 timestamp. */
                    readonly time?: string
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

type ResultOfAdapter<
    TAdapter,
    TQuery,
    TValues = Prettify<MetricValuesOf<MetricsOf<TAdapter>, TQuery>>,
> = Prettify<
    Part<'aggregate', TQuery, { readonly aggregate: TValues }> &
        Part<'rows', TQuery, { readonly rows: readonly RowOf<TAdapter, TQuery>[] }> &
        (CertainCompare<TQuery> extends true
            ? { readonly comparison: Comparison<TValues> }
            : HasCompare<TQuery> extends true
              ? { readonly comparison?: Comparison<TValues> }
              : {}) & {
            readonly meta: QueryMeta
        }
>

/** The result of `query` for a query against a set of adapters. */
export type QueryResult<TAdapters, TQuery> = ResultOfAdapter<
    OwnerOf<TAdapters, KeysOf<TQuery, 'select'>>,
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

/** `throw: false` resolves an outcome; `true`, `undefined`, or no option resolves the result. */
type Resolved<TResult extends { readonly meta: QueryMeta }, TOptions> = TOptions extends unknown
    ? 'throw' extends keyof TOptions
        ? [TOptions['throw']] extends [false]
            ? QueryOutcome<TResult>
            : false extends TOptions['throw']
              ? QueryOutcome<TResult> | TResult
              : TResult
        : TResult
    : never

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
    /**
     * The validated query the execution answers, as `beforeQuery` saw it, when the execution
     * answers part of one, such as the comparison period of a query with `compare`.
     */
    readonly parentQuery?: NormalizedMetricQuery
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
 * Observers of queries and Provider executions. Hooks run synchronously and their return values
 * are ignored. An exception `beforeQuery` or `beforeAdapter` throws fails the query; one thrown by
 * a hook that observes a settled outcome (`afterAdapter`, `onWarning`, `afterQuery`, `onError`)
 * never changes that outcome and is reported with `reportError`. A query with `compare` is one
 * query.
 */
export interface InsightHooks {
    /** After a Provider execution settles, including one that `beforeAdapter` failed. */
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
export interface PluginSetup<TController = undefined> {
    /** Exposed as `insight.<plugin name>`. */
    readonly controller?: TController
    /** Pure JSON that `insight.describe()` shows under `plugins.<plugin name>`. */
    describe?(): unknown
    readonly hooks?: InsightHooks
}

/** A plugin for `createInsight({ plugins })`. Its controller is `insight.<name>`. */
export interface InsightPlugin<TName extends string = string, TController = undefined> {
    /** A lower-camel-case name, unique among the client's plugins. */
    readonly name: TName
    setup(context: PluginContext): PluginSetup<TController>
}

/** Any plugin, whatever its controller. */
type AnyPlugin = InsightPlugin<string, unknown>

/** The options every client takes beside its Providers or Scopes. */
interface CreateInsightBaseOptions<TPlugins extends readonly AnyPlugin[]> {
    /** Observers of every query. They run after the plugins' hooks. */
    readonly hooks?: InsightHooks
    /** The client clock. Every relative time and `queriedAt` reads it. */
    readonly now?: () => Date
    /** Plugins such as `historyPlugin`, `eventsPlugin`, and `otelPlugin`, set up in order. */
    readonly plugins?: TPlugins
}

/**
 * The options of `createInsight`: `providers` for a client with one Scope, or named `scopes`, plus
 * plugins, hooks, and the clock.
 */
export type CreateInsightOptions<
    TProviders extends readonly ProviderDefinition[] = readonly ProviderDefinition[],
    TScopes extends ScopeDefinitions = ScopeDefinitions,
    TPlugins extends readonly AnyPlugin[] = readonly AnyPlugin[],
> = CreateInsightBaseOptions<TPlugins> &
    (
        | {
              /** The Providers of a client with one Scope, queried as `insight.query`. */
              readonly providers: TProviders
              readonly scopes?: never
          }
        | {
              readonly providers?: never
              /** Named Scopes, queried as `insight.scopes.<name>.query`. One Provider needs no array. */
              readonly scopes: TScopes
          }
    )

/** Metric and dimension metadata of one adapter, from `insight.describe()`. */
export interface AdapterDescription {
    readonly dimensions: Readonly<
        Record<
            string,
            Readonly<
                Pick<DimensionDefinition, 'description'> &
                    Required<Pick<DimensionDefinition, 'nullable' | 'operators' | 'type'>>
            >
        >
    >
    /** What History can capture for the adapter. */
    readonly history?: HistoryCapability
    readonly metrics: Readonly<Record<string, Readonly<MetricDefinition>>>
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
