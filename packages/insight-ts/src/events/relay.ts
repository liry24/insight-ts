import { invalidConfiguration, invalidEvent, isInsightError } from '../core/errors.ts'
import { isObject, isRecord, reportUncaught, utf8Decoder } from '../core/shared.ts'
import type { Event } from './types.ts'

const bodyLimit = 64 * 1024
const batchLimit = 100
const bodyTooLarge = Symbol('bodyTooLarge')

/** Validates and delivers events; the browser relay uses it in two phases. */
export interface TrackPipeline {
    deliver(events: readonly Event[]): Promise<void>
    prepare(name: string, properties: unknown, origin: Event['origin']): Promise<Event>
}

/** The options of `relayEvents`. */
export interface RelayEventsOptions {
    /**
     * Receives what a 5xx response hides: a destination failure, or an `AggregateError` of
     * several. Defaults to `reportError`, or `console.error` where the runtime has none.
     */
    onError?: (error: unknown) => void
}

const pipelines = new WeakMap<object, TrackPipeline>()
/** Shared by every copy of the SDK, so a controller from one copy relays through another. */
const pipelineKey = Symbol.for('insight-ts.events.pipeline')

export const registerPipeline = (controller: object, pipeline: TrackPipeline): void => {
    pipelines.set(controller, pipeline)
    Object.defineProperty(controller, pipelineKey, { value: pipeline })
}

const pipelineOf = (events: unknown): TrackPipeline | undefined => {
    if (!isObject(events)) return undefined
    // Another copy of the SDK registers its pipeline only under the shared symbol.
    const pipeline: unknown = pipelines.get(events) ?? Reflect.get(events, pipelineKey)
    return isPipeline(pipeline) ? pipeline : undefined
}

const isPipeline = (value: unknown): value is TrackPipeline =>
    isObject(value) && typeof value.deliver === 'function' && typeof value.prepare === 'function'

/**
 * Handle one browser event batch with Web `Request` and `Response` objects, as `insight-ts/browser`
 * sends it. Every event is validated before any is delivered, so an invalid batch delivers nothing.
 * It answers 204 when every destination accepted the batch, 400 for an invalid batch or one every
 * failing destination rejected as invalid, 413 for a body over 64 KiB, and 503 for other delivery
 * failures, which go to `onError`.
 *
 * @example
 * ```ts
 * export default defineHandler((event) => relayEvents(event.req, useInsight().events))
 * ```
 */
export const relayEvents = async (
    request: Request,
    events: object,
    options: RelayEventsOptions = {},
): Promise<Response> => {
    const pipeline = pipelineOf(events)
    if (!pipeline) {
        throw invalidConfiguration('relayEvents requires insight.events from eventsPlugin')
    }
    if (request.method !== 'POST') {
        return new Response('Method not allowed', { headers: { allow: 'POST' }, status: 405 })
    }
    const type = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    if (type !== 'application/json') {
        return new Response('Content-Type must be application/json', { status: 415 })
    }
    let batch: Event[]
    try {
        const parsed = parseBatch(await readBody(request))
        batch = await Promise.all(
            parsed.map(({ name, properties }) => pipeline.prepare(name, properties, 'client')),
        )
    } catch (error) {
        if (error === bodyTooLarge) return new Response('Event batch is too large', { status: 413 })
        if (isInvalidEvent(error)) return new Response('Invalid event batch', { status: 400 })
        // Anything else is a server fault, which the host turns into a 500.
        throw error
    }
    try {
        await pipeline.deliver(batch)
    } catch (error) {
        const failures: readonly unknown[] =
            error instanceof AggregateError ? error.errors : [error]
        if (failures.length > 0 && failures.every(isInvalidEvent)) {
            return new Response('Invalid event batch', { status: 400 })
        }
        report(options.onError, error)
        return new Response('Event delivery failed', { status: 503 })
    }
    return new Response(null, { status: 204 })
}

const isInvalidEvent = (error: unknown): boolean =>
    isInsightError(error) && error.code === 'INSIGHT_E3001'

const report = (onError: RelayEventsOptions['onError'], error: unknown): void => {
    try {
        if (onError) onError(error)
        else reportUncaught(error)
    } catch (reportFailure) {
        reportUncaught(reportFailure)
    }
}

const readBody = async (request: Request): Promise<string> => {
    const declared = request.headers.get('content-length')
    if (declared !== null && Number(declared) > bodyLimit) throw bodyTooLarge
    if (!request.body) return ''
    const reader = request.body.getReader()
    const chunks: Uint8Array[] = []
    let length = 0
    try {
        for (;;) {
            // Request streams are read in order.
            // oxlint-disable-next-line no-await-in-loop
            const { done, value } = await reader.read()
            if (done) break
            length += value.byteLength
            // Checked before keeping the chunk, so an oversized body is never buffered.
            if (length > bodyLimit) throw bodyTooLarge
            chunks.push(value)
        }
    } catch (error) {
        await reader.cancel().catch(() => undefined)
        throw error
    } finally {
        reader.releaseLock()
    }
    let bytes: Uint8Array
    if (chunks.length === 1) bytes = chunks[0]!
    else {
        bytes = new Uint8Array(length)
        let offset = 0
        for (const chunk of chunks) {
            bytes.set(chunk, offset)
            offset += chunk.byteLength
        }
    }
    try {
        return utf8Decoder.decode(bytes)
    } catch (cause) {
        throw invalidEvent('Event batch is not UTF-8', { cause })
    }
}

const parseBatch = (body: string): { name: string; properties: unknown }[] => {
    let value: unknown
    try {
        value = JSON.parse(body)
    } catch (cause) {
        throw invalidEvent('Event batch is not JSON', { cause })
    }
    if (
        !isRecord(value) ||
        Object.keys(value).length !== 1 ||
        !Array.isArray(value.events) ||
        value.events.length === 0 ||
        value.events.length > batchLimit
    ) {
        throw invalidEvent('Invalid event batch')
    }
    return value.events.map((event: unknown) => {
        if (
            !isRecord(event) ||
            typeof event.name !== 'string' ||
            (event.properties !== undefined && !isRecord(event.properties))
        ) {
            throw invalidEvent('Invalid event')
        }
        for (const key in event) {
            if (!Object.hasOwn(event, key)) continue
            if (key !== 'name' && key !== 'properties') throw invalidEvent('Invalid event')
        }
        return { name: event.name, properties: event.properties }
    })
}
