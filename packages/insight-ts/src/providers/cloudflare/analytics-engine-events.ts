import { invalidConfiguration, invalidEvent } from '../../core/errors.ts'
import { isRecord, textEncoder } from '../../core/shared.ts'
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

/**
 * An `eventsPlugin` destination that writes each event as one Analytics Engine data point: index
 * `name:<event>`, and blobs for the name, the JSON properties, and the origin.
 * `cloudflareAnalyticsEngine({ dataset })` reads them back.
 */
export const cloudflareAnalyticsEngineEvents = (
    options: CloudflareAnalyticsEngineEventsOptions,
): EventDestination => {
    const binding: unknown = isRecord(options) ? options.binding : undefined
    if (!isRecord(binding) || typeof binding.writeDataPoint !== 'function') {
        throw invalidConfiguration('cloudflareAnalyticsEngineEvents requires a binding')
    }
    const target = options.binding
    return {
        track(event: Event) {
            const index = `name:${event.name}`
            if (event.name.length === 0 || utf8Bytes(index) > maximumIndexBytes) {
                throw invalidEvent(
                    `Analytics Engine event names must be 1 to ${maximumIndexBytes - 5} bytes`,
                )
            }
            const blobs = [event.name, JSON.stringify(event.properties), event.origin]
            if (blobs.reduce((total, blob) => total + utf8Bytes(blob), 0) > maximumBlobBytes) {
                throw invalidEvent(`Analytics Engine event data exceeds ${maximumBlobBytes} bytes`)
            }
            target.writeDataPoint({ blobs, indexes: [index] })
        },
    }
}

const utf8Bytes = (value: string): number => textEncoder.encode(value).byteLength
