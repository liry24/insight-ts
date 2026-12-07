/**
 * Event collection, separate from queries: `eventsPlugin` validates events with Standard Schemas
 * and delivers them to destinations; `relayEvents` accepts batches from `insight-ts/browser`.
 */
import { invalidConfiguration, invalidEvent } from '../core/errors.ts'
import { isRecord } from '../core/shared.ts'
import type { InsightPlugin } from '../core/types.ts'
import { registerPipeline, type TrackPipeline } from './relay.ts'
import type { EventDefinitions, EventDestination, EventsController } from './types.ts'
import { compileEvents, deliverEvent } from './validate.ts'

export { relayEvents } from './relay.ts'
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
     * `insight-ts/opentelemetry`.
     */
    traceContext?: () => { spanId: string; traceId: string } | undefined
}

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
                (destination) => isRecord(destination) && typeof destination.track === 'function',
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
            deliver: (event) => deliverEvent(targets, event),
            async prepare(name, properties, origin) {
                const validator = validators.get(name)
                if (!validator) throw invalidEvent(`Unknown event: ${name}`)
                // Events belong to the caller's trace, read before validation awaits.
                const trace = origin === 'server' ? traceContext?.() : undefined
                return {
                    ...(trace ? { context: trace } : {}),
                    id: crypto.randomUUID(),
                    name,
                    origin,
                    properties: await validator(properties),
                    timestamp: context.now().toISOString(),
                }
            },
        }
        const controller: EventsController<TEvents> = Object.freeze({
            async track(name: string, properties?: unknown) {
                await pipeline.deliver(await pipeline.prepare(name, properties, 'server'))
            },
        })
        registerPipeline(controller, pipeline)
        return {
            controller,
            describe: () => ({
                destinations: targets.length,
                events: Object.keys(options.events),
            }),
        }
    },
})
