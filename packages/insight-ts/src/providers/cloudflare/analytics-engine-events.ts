import { invalidConfiguration, invalidEvent } from '../../core/errors.ts'
import { isObject, utf8Length } from '../../core/shared.ts'
import type { Event, EventDestination } from '../../events/types.ts'

/** The `writeDataPoint` method of a Workers Analytics Engine binding. */
export interface CloudflareAnalyticsEngineBinding {
    writeDataPoint(point: { blobs?: string[]; doubles?: number[]; indexes?: string[] }): void
}

/** The options of `cloudflareAnalyticsEngineEvents`. */
export interface CloudflareAnalyticsEngineEventsOptions {
    /** The dataset binding from the Worker's environment, such as `env.EVENTS`. */
    binding: CloudflareAnalyticsEngineBinding
}

const maximumIndexBytes = 96
const maximumBlobBytes = 16 * 1024
/** `name:` before the event name in the index. */
const indexPrefixBytes = 5
/** `client` and `server` are both six bytes. */
const originBytes = 6

/**
 * An `eventsPlugin` destination that writes each event as one Analytics Engine data point: index
 * `name:<event>`, and blobs for the name, the JSON properties, and the origin.
 * `cloudflareAnalyticsEngine({ dataset })` reads them back.
 */
export const cloudflareAnalyticsEngineEvents = (
    options: CloudflareAnalyticsEngineEventsOptions,
): EventDestination => {
    const binding: unknown = isObject(options) ? options.binding : undefined
    if (!isObject(binding) || typeof binding.writeDataPoint !== 'function') {
        throw invalidConfiguration('cloudflareAnalyticsEngineEvents requires a binding')
    }
    const target = options.binding
    return {
        track(event: Event) {
            const nameBytes = utf8Length(event.name)
            if (nameBytes === 0 || indexPrefixBytes + nameBytes > maximumIndexBytes) {
                throw invalidEvent(
                    `Analytics Engine event names must be 1 to ${maximumIndexBytes - indexPrefixBytes} bytes`,
                )
            }
            const properties = JSON.stringify(event.properties)
            if (nameBytes + utf8Length(properties) + originBytes > maximumBlobBytes) {
                throw invalidEvent(`Analytics Engine event data exceeds ${maximumBlobBytes} bytes`)
            }
            target.writeDataPoint({
                blobs: [event.name, properties, event.origin],
                indexes: [`name:${event.name}`],
            })
        },
    }
}
