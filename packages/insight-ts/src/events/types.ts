import type { Awaitable } from '../core/schema.ts'

/** A flat property value. Nested objects and arrays are rejected so destinations can index them. */
export type EventValue = boolean | number | string | null

/** A validated event, as destinations receive it. Events and their properties are frozen. */
export interface Event {
    /** The trace that tracked the event, when `traceContext` found one. */
    readonly context?: { readonly spanId: string; readonly traceId: string }
    /** A random UUID. */
    readonly id: string
    readonly name: string
    /** `client` for events relayed from the browser, `server` for `insight.events.track`. */
    readonly origin: 'client' | 'server'
    readonly properties: Readonly<Record<string, EventValue>>
    /**
     * When the server accepted the event, from `createInsight({ now })`. Relayed browser events
     * carry the time the relay received them, not the browser's clock.
     */
    readonly timestamp: string
}

/** Where `eventsPlugin` delivers events, such as `cloudflareAnalyticsEngineEvents({ binding })`. */
export interface EventDestination {
    /** Deliver one event. Throw a retryable `ProviderError` to have it retried once. */
    readonly track: (event: Event) => Awaitable<void>
    /**
     * Deliver a relayed browser batch in one call. Without it, each event goes to `track`. Throw a
     * retryable `ProviderError` to have the whole batch retried once.
     */
    readonly trackBatch?: (events: readonly Event[]) => Awaitable<void>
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
        ) => StandardSchemaResult<Output> | PromiseLike<StandardSchemaResult<Output>>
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

/** The properties an application passes for one event definition. */
export type EventInput<TDefinition> = TDefinition extends StandardSchemaV1
    ? NonNullable<TDefinition['~standard']['types']>['input']
    : Record<never, never>

/** Event names mapped to their input properties, as the browser client accepts them. */
export type EventInputs<TEvents extends EventDefinitions | undefined> = {
    readonly [TName in keyof NonNullable<TEvents>]: EventInput<NonNullable<TEvents>[TName]>
}

export type TrackArguments<
    TEvents extends EventDefinitions,
    TName extends keyof TEvents,
> = TEvents[TName] extends true
    ? []
    : Record<never, never> extends EventInput<TEvents[TName]>
      ? [properties?: EventInput<TEvents[TName]>]
      : [properties: EventInput<TEvents[TName]>]

/** `insight.events`: track server events. */
export interface EventsController<TEvents extends EventDefinitions = EventDefinitions> {
    /**
     * Validate an event and deliver it to every destination. It rejects with `INSIGHT_E3001` when
     * the event is unknown or its properties are invalid, and with the destination failure (or an AggregateError when multiple destinations fail).
     */
    track<TName extends Extract<keyof TEvents, string>>(
        name: TName,
        ...properties: TrackArguments<TEvents, TName>
    ): Promise<void>
}
