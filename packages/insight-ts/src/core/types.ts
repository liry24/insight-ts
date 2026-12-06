import type { TimeRange } from './time.ts'

export type Awaitable<T> = Promise<T> | T

export interface Warning {
    code: string
    message: string
}

export interface QueryQuality {
    approximate?: boolean
    partial?: boolean
    sampled?: boolean
    sampleRate?: number
    /** Where the data came from when History took part in the query. */
    source?: 'history' | 'live' | 'mixed'
    thresholded?: boolean
    warnings?: readonly Warning[]
}

declare const cursorBrand: unique symbol
export type InsightCursor = string & { readonly [cursorBrand]?: never }

export interface QueryPagination {
    next: InsightCursor
}

export type QueryResult<TData extends object, TMeta extends object = Record<never, never>> = Omit<
    TData,
    'meta'
> & {
    meta: {
        pagination?: QueryPagination
        quality?: QueryQuality
        queriedAt: string
    } & TMeta
}

export interface AdapterExecutionResult<TData, TMeta extends object = Record<never, never>> {
    data: TData
    meta?: TMeta
    nativeCursor?: string
    quality?: QueryQuality
}

export interface AdapterExecutionContext {
    adapter: string
    /** The client clock from `createInsight({ now })`. */
    now(): Date
    provider: string
    scope: string
    signal?: AbortSignal
}

declare const adapterDefinitionType: unique symbol

export interface CapabilitySchema<
    TQuery extends object = Record<string, unknown>,
    TData extends object = Record<string, unknown>,
    TMeta extends object = Record<never, never>,
    TParameters extends Readonly<Record<string, string>> = Record<never, never>,
    TRequiredParameter extends keyof TParameters = never,
> {
    readonly data: TData
    readonly meta: TMeta
    readonly parameters: TParameters
    readonly query: TQuery
    readonly requiredParameters: TRequiredParameter
}

interface CapabilitySchemaShape {
    readonly data: object
    readonly meta: object
    readonly parameters: Readonly<Record<string, string>>
    readonly query: object
    readonly requiredParameters: PropertyKey
}

export interface CapabilityContribution {
    adapter: RuntimeAdapter
    plan: unknown
    result: AdapterExecutionResult<unknown, object>
}

export interface CapabilityExecutionResult<
    TData = unknown,
    TMeta extends object = object,
> extends AdapterExecutionResult<TData, TMeta> {
    contributions?: readonly { quality?: QueryQuality }[]
}

export interface CapabilityContract<TName extends string = string, TNormalized = unknown> {
    readonly name: TName
    continue?(query: TNormalized, nativeCursor: string): TNormalized
    key(query: TNormalized): string
    merge(
        query: TNormalized,
        contributions: readonly CapabilityContribution[],
    ): CapabilityExecutionResult
    normalize(query: unknown, adapters: readonly object[]): TNormalized
    plan(query: TNormalized, adapter: object): TNormalized | undefined
    validate?(adapters: readonly object[]): void
}

export interface CapabilityAdapterDefinition<
    TName extends string = string,
    TSchema extends CapabilitySchemaShape = CapabilitySchemaShape,
    TNormalized = unknown,
    TData = unknown,
    TMeta extends object = Record<never, never>,
> {
    readonly [adapterDefinitionType]?: TSchema
    readonly contract: CapabilityContract<TName, TNormalized>
    execute(
        query: TNormalized,
        context: AdapterExecutionContext,
    ): Awaitable<AdapterExecutionResult<TData, TMeta>>
    materialize?: HistoryMaterializer<TNormalized, TData, TMeta>
}

/** Time buckets History stores. Partitions span one day of hours or one month of days. */
export type HistoryGrain = 'day' | 'hour'

/** One time slice of History input: a stored partition or a live result for an uncovered range. */
export interface HistoryPart<TMeta extends object = object> {
    meta?: TMeta
    payload: unknown
    quality?: QueryQuality
    /** The range this part answers. Restoration keeps only the payload inside it. */
    range: TimeRange
}

/**
 * How a capability stores and restores History. A materializer captures time-bucketed data in one
 * fixed shape; `signature` identifies that shape, so a changed shape starts new History.
 */
export interface HistoryMaterializer<
    TQuery = unknown,
    TData = unknown,
    TMeta extends object = object,
> {
    capture(range: TimeRange): TQuery
    readonly grain: HistoryGrain
    /** The range History can answer for `query`, or `undefined` when only the live Provider can. */
    range(query: TQuery): TimeRange | undefined
    restore(
        query: TQuery,
        parts: readonly HistoryPart<TMeta>[],
    ): AdapterExecutionResult<TData, TMeta>
    readonly signature: string
    /** Convert a captured result to a JSON payload. */
    store(result: AdapterExecutionResult<TData, TMeta>): unknown
    readonly timezone: string
}

export type CapabilityAdapters = Readonly<Record<string, unknown>>

export interface InstrumentationSpan {
    recordException(error: unknown): void
    setAttribute(name: string, value: boolean | number | string): void
}

export interface Instrumentation {
    activeTraceContext?(): { spanId: string; traceId: string } | undefined
    run<T>(
        name: string,
        attributes: Readonly<Record<string, boolean | number | string>>,
        operation: (span: InstrumentationSpan) => Awaitable<T>,
    ): Awaitable<T>
}

export type EventValue = boolean | number | string | null

export interface Event {
    context?: { spanId?: string; traceId?: string }
    id: string
    name: string
    origin: 'client' | 'server'
    properties: Readonly<Record<string, EventValue>>
    timestamp: string
}

export interface EventDestination {
    track: (event: Event) => Awaitable<void>
}

export interface ProviderDefinition<
    TId extends string = string,
    TAdapters extends CapabilityAdapters = CapabilityAdapters,
> {
    adapters?: TAdapters
    events?: EventDestination
    id: TId
}

/**
 * The Standard Schema v1 interface (https://standardschema.dev). Valibot, Zod, ArkType, and other
 * libraries implement it, so their schemas define event properties directly.
 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
    readonly '~standard': {
        readonly types?: { readonly input: Input; readonly output: Output } | undefined
        readonly validate: (
            value: unknown,
        ) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>
        readonly vendor: string
        readonly version: 1
    }
}

export type StandardSchemaResult<Output> =
    | { readonly issues?: undefined; readonly value: Output }
    | {
          readonly issues: readonly {
              readonly message: string
              readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[] | undefined
          }[]
      }

/** A Standard Schema for the event properties, or `true` for an event without properties. */
export type EventDefinition = StandardSchemaV1 | true

export type EventDefinitions = Readonly<Record<string, EventDefinition>>

export interface InsightSchema<TEvents extends EventDefinitions = EventDefinitions> {
    events?: TEvents
}

export type EventName<TSchema extends InsightSchema> = Extract<
    keyof NonNullable<TSchema['events']>,
    string
>

/** The properties an application passes for one event definition. */
export type EventInput<TDefinition> = TDefinition extends StandardSchemaV1
    ? NonNullable<TDefinition['~standard']['types']>['input']
    : Record<never, never>

/** Event names mapped to their input properties, as the browser client accepts them. */
export type EventInputs<TEvents extends EventDefinitions | undefined> = {
    readonly [TName in keyof NonNullable<TEvents>]: EventInput<NonNullable<TEvents>[TName]>
}

export type EventProperties<
    TSchema extends InsightSchema,
    TName extends EventName<TSchema>,
> = EventInput<NonNullable<TSchema['events']>[TName]>

export interface RuntimeAdapter {
    definition: CapabilityAdapterDefinition
    id: string
    key: string
    provider: ProviderDefinition
    scope: string
}

export type AdapterExecute = (
    query: unknown,
    context: AdapterExecutionContext,
) => Promise<AdapterExecutionResult<unknown, object>>

export interface AdapterRequest {
    query: unknown
    source: RuntimeAdapter
}

export interface QueryExecutionOptions {
    signal?: AbortSignal
}

export interface HistoryRuntimeContext {
    adapters: readonly RuntimeAdapter[]
    /** Execute live adapter requests through the client scheduler. */
    execute(
        requests: readonly AdapterRequest[],
        options?: QueryExecutionOptions,
    ): Promise<readonly AdapterExecutionResult<unknown, object>[]>
    instrumentation?: Instrumentation
    now(): Date
}

export interface HistoryRuntime<TController extends object = object> {
    controller: TController
    /** Return an execute function that serves `adapter` from History, or `undefined` to leave it live. */
    wrap(adapter: RuntimeAdapter): AdapterExecute | undefined
}

export interface HistoryExtension<TController extends object = object> {
    attach(context: HistoryRuntimeContext): HistoryRuntime<TController>
}

export type ScopeDefinitions = Readonly<Record<string, readonly ProviderDefinition[]>>

export interface CreateInsightOptions<
    TEvents extends EventDefinitions = EventDefinitions,
    TProviders extends readonly ProviderDefinition[] = readonly ProviderDefinition[],
    TScopes extends ScopeDefinitions = ScopeDefinitions,
> extends InsightSchema<TEvents> {
    history?: HistoryExtension
    instrumentation?: Instrumentation
    now?: () => Date
    providers?: TProviders
    scopes?: TScopes
}

type AdapterUnion<TProviders extends readonly ProviderDefinition[]> =
    TProviders[number] extends infer TProvider
        ? TProvider extends { adapters?: infer TAdapters extends CapabilityAdapters }
            ? TAdapters[Extract<keyof TAdapters, string>]
            : never
        : never

type SchemaOf<TAdapter> =
    TAdapter extends CapabilityAdapterDefinition<
        infer _TName,
        infer TSchema,
        infer _TNormalized,
        infer _TData,
        infer _TMeta
    >
        ? TSchema
        : never

type CapabilityName<TAdapters> =
    TAdapters extends CapabilityAdapterDefinition<infer TName> ? TName : never

type AdaptersFor<TAdapters, TName extends string> =
    TAdapters extends CapabilityAdapterDefinition<infer TAdapterName>
        ? TAdapterName extends TName
            ? TAdapters
            : never
        : never

type QueryBase<TSchema> = TSchema extends { query: infer TQuery extends object } ? TQuery : never
type DataForSchema<TSchema> = TSchema extends { data: infer TData extends object } ? TData : never
type MetaForSchema<TSchema> = TSchema extends { meta: infer TMeta extends object } ? TMeta : never
type ParametersOf<TSchema> = TSchema extends {
    parameters: infer TParameters extends Readonly<Record<string, string>>
}
    ? TParameters
    : never
type ParameterKeys<TSchema> = TSchema extends TSchema ? keyof ParametersOf<TSchema> : never
type ParameterValue<TSchema, TKey extends PropertyKey> = TSchema extends TSchema
    ? TKey extends keyof ParametersOf<TSchema>
        ? ParametersOf<TSchema>[TKey]
        : never
    : never
type RequiredParameters<TSchema> = TSchema extends {
    requiredParameters: infer TRequired extends PropertyKey
}
    ? TRequired
    : never
type QueryForSchema<TSchema> = QueryBase<TSchema> & {
    readonly [TKey in Extract<RequiredParameters<TSchema>, string>]: readonly Extract<
        ParameterValue<TSchema, TKey>,
        string
    >[]
} & {
    readonly [
        TKey in Exclude<
            Extract<ParameterKeys<TSchema>, string>,
            Extract<RequiredParameters<TSchema>, string>
        >
    ]?: readonly Extract<ParameterValue<TSchema, TKey>, string>[]
}
type SchemaFor<TAdapters, TName extends string> = SchemaOf<AdaptersFor<TAdapters, TName>>

type MetricDataForProjection<TData, TProjection> = TData extends {
    readonly aggregate: infer TAggregate
    readonly rows?: infer TRows
}
    ? TProjection extends 'aggregate'
        ? { readonly aggregate: TAggregate }
        : TProjection extends 'rows'
          ? { readonly rows: NonNullable<TRows> }
          : TProjection extends 'both'
            ? { readonly aggregate: TAggregate; readonly rows: NonNullable<TRows> }
            : TData
    : TData

type DataForQuery<TSchema, TName extends string, TQuery> = TName extends 'metrics'
    ? 'projection' extends keyof TQuery
        ? TQuery extends { readonly projection?: infer TProjection }
            ? MetricDataForProjection<DataForSchema<TSchema>, TProjection>
            : DataForSchema<TSchema>
        : DataForSchema<TSchema>
    : DataForSchema<TSchema>

type TrackArguments<TSchema extends InsightSchema, TName extends EventName<TSchema>> = NonNullable<
    TSchema['events']
>[TName] extends true
    ? []
    : Record<never, never> extends EventProperties<TSchema, TName>
      ? [properties?: EventProperties<TSchema, TName>]
      : [properties: EventProperties<TSchema, TName>]

type CapabilityMethod<TAdapters, TName extends string> = <
    const TQuery extends QueryForSchema<SchemaFor<TAdapters, TName>>,
>(
    query: TQuery &
        Record<Exclude<keyof TQuery, keyof QueryForSchema<SchemaFor<TAdapters, TName>>>, never>,
    options?: QueryExecutionOptions,
) => Promise<
    QueryResult<
        DataForQuery<SchemaFor<TAdapters, TName>, TName, TQuery>,
        MetaForSchema<SchemaFor<TAdapters, TName>>
    >
>

type CapabilityMethods<TProviders extends readonly ProviderDefinition[]> = {
    readonly [TName in CapabilityName<AdapterUnion<TProviders>>]: CapabilityMethod<
        AdapterUnion<TProviders>,
        TName
    >
}

export type ScopedInsightClient<
    TOptions extends CreateInsightOptions,
    TProviders extends readonly ProviderDefinition[],
> = CapabilityMethods<TProviders> & {
    track<TName extends EventName<TOptions>>(
        name: TName,
        ...arguments_: TrackArguments<TOptions, TName>
    ): Promise<void>
}

type ClientForConfiguration<TOptions extends CreateInsightOptions> = TOptions extends {
    scopes: infer TScopes extends ScopeDefinitions
}
    ? {
          scope<TName extends Extract<keyof TScopes, string>>(
              name: TName,
          ): ScopedInsightClient<TOptions, TScopes[TName]>
      }
    : TOptions extends { providers: infer TProviders extends readonly ProviderDefinition[] }
      ? ScopedInsightClient<TOptions, TProviders>
      : never

export type InsightClient<TOptions extends CreateInsightOptions> =
    ClientForConfiguration<TOptions> &
        (TOptions extends { history: HistoryExtension<infer TController> }
            ? { history: TController }
            : {})
