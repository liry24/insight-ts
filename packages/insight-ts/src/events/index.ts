/**
 * Event collection, separate from queries: `eventsPlugin` validates events with Standard Schemas
 * and delivers them to destinations; `relayEvents` accepts batches from `insight-ts/browser`.
 */
import { invalidConfiguration, invalidEvent } from '../core/errors.ts'
import { isObject, isRecord } from '../core/shared.ts'
import type { InsightPlugin } from '../core/types.ts'
import { registerPipeline, type TrackPipeline } from './relay.ts'
import type { Event, EventDefinitions, EventDestination, EventsController } from './types.ts'
import { compileEvents, deliverEvents } from './validate.ts'

export { relayEvents, type RelayEventsOptions } from './relay.ts'
export type {
    Event,
    EventDefinition,
    EventDefinitions,
    EventDestination,
    EventInput,
    EventInputs,
    EventsController,
    EventValue,
    StandardSchemaResult,
    StandardSchemaV1,
    TrackArguments,
} from './types.ts'

/** The options of `eventsPlugin`. */
export interface EventsPluginOptions<TEvents extends EventDefinitions> {
    /** Where events go. Each event reaches every destination. */
    destinations: readonly EventDestination[]
    /** Standard Schemas of event properties by name, or `true` for an event without properties. */
    events: TEvents
    /**
     * The trace to attach to server events, such as `activeTraceContext` from
     * `insight-ts/opentelemetry`. An exception it throws leaves the event without a trace.
     */
    traceContext?: () => { spanId: string; traceId: string } | undefined
}

/** How much of an unknown event name an error repeats. */
const maximumNameInError = 100

/**
 * Track events through `insight.events`. Properties are validated before any destination sees
 * them, and a destination that fails with a retryable `ProviderError` is retried once.
 *
 * @example
 * ```ts
 * const insight = createInsight({
 *   providers: [],
 *   plugins: [eventsPlugin({ destinations: [destination], events: { signup: v.object({ plan: v.string() }) } })],
 * })
 * await insight.events.track('signup', { plan: 'pro' })
 * ```
 */
export const eventsPlugin = <const TEvents extends EventDefinitions>(
    options: EventsPluginOptions<TEvents>,
): InsightPlugin<'events', EventsController<TEvents>> => ({
    name: 'events',
    setup(context) {
        if (!isRecord(options)) throw invalidConfiguration('eventsPlugin requires options')
        const validators = compileEvents(options.events)
        const destinations: unknown = options.destinations
        if (
            !Array.isArray(destinations) ||
            destinations.length === 0 ||
            !destinations.every(
                (destination) => isObject(destination) && typeof destination.track === 'function',
            )
        ) {
            throw invalidConfiguration('eventsPlugin needs at least one destination with track()')
        }
        const targets: readonly EventDestination[] = [...options.destinations]
        const traceContext = options.traceContext
        if (traceContext !== undefined && typeof traceContext !== 'function') {
            throw invalidConfiguration('eventsPlugin traceContext must be a function')
        }
        const pipeline: TrackPipeline = {
            deliver: (events) => deliverEvents(targets, events),
            async prepare(name, properties, origin) {
                if (typeof name !== 'string') throw invalidEvent('Event names must be strings')
                const validator = validators.get(name)
                if (!validator) throw invalidEvent(`Unknown event: ${printable(name)}`)
                // Events belong to the caller's trace, read before validation awaits.
                const trace = origin === 'server' ? currentTrace(traceContext) : undefined
                const event: { -readonly [K in keyof Event]: Event[K] } = {
                    id: crypto.randomUUID(),
                    name,
                    origin,
                    properties: await validator(properties),
                    timestamp: context.now().toISOString(),
                }
                if (trace) event.context = trace
                return Object.freeze(event)
            },
        }
        const controller: EventsController<TEvents> = {
            async track(name: string, properties?: unknown) {
                await pipeline.deliver([await pipeline.prepare(name, properties, 'server')])
            },
        }
        // Registered before freezing: another copy of the SDK finds it through a global symbol.
        registerPipeline(controller, pipeline)
        return {
            controller: Object.freeze(controller),
            describe: () => ({ destinations: targets.length, events: [...validators.keys()] }),
        }
    },
})

/** The host's trace, if it has one; a failing `traceContext` never fails the event. */
const currentTrace = (
    traceContext: EventsPluginOptions<EventDefinitions>['traceContext'],
): Event['context'] => {
    let trace: unknown
    try {
        trace = traceContext?.()
    } catch {
        return undefined
    }
    return isObject(trace) && typeof trace.spanId === 'string' && typeof trace.traceId === 'string'
        ? Object.freeze({ spanId: trace.spanId, traceId: trace.traceId })
        : undefined
}

/** A name safe to repeat in an error: no control characters, bounded length. */
const printable = (name: string): string => {
    // oxlint-disable-next-line no-control-regex -- control characters are what this removes
    const cleaned = name.replaceAll(/[\u0000-\u001F\u007F-\u009F]/g, '')
    return JSON.stringify(
        cleaned.length > maximumNameInError ? `${cleaned.slice(0, maximumNameInError)}…` : cleaned,
    )
}
