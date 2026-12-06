import { InsightError, invalidConfiguration } from './errors.ts'
import { trackPipeline } from './insight.ts'
import { isRecord, utf8Decoder } from './shared.ts'
import type { Event } from './types.ts'

const bodyLimit = 64 * 1024
const batchLimit = 100
const bodyTooLarge = Symbol('bodyTooLarge')

/** Any Scope client with `track()`, such as `insight` or `insight.scope('web')`. */
export interface EventRelayClient {
    readonly track: (...arguments_: never[]) => Promise<void>
}

/**
 * Handle one browser event batch with Web `Request` and `Response` objects. Every event is
 * validated before any is delivered, so an invalid batch delivers nothing.
 */
export const relayEvents = async (
    request: Request,
    client: EventRelayClient,
): Promise<Response> => {
    const pipeline = trackPipeline(client)
    if (!pipeline) throw invalidConfiguration('relayEvents requires an Insight Scope client')
    if (request.method !== 'POST') {
        return new Response('Method not allowed', { headers: { allow: 'POST' }, status: 405 })
    }
    const type = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    if (type !== 'application/json') {
        return new Response('Content-Type must be application/json', { status: 415 })
    }
    let events: Event[]
    try {
        const batch = parseBatch(await readBody(request))
        events = await Promise.all(
            batch.map(({ name, properties }) => pipeline.prepare(name, properties, 'client')),
        )
    } catch (error) {
        if (error === bodyTooLarge) return new Response('Event batch is too large', { status: 413 })
        if (error instanceof InsightError && error.code !== 'INVALID_EVENT') throw error
        return new Response('Invalid event batch', { status: 400 })
    }
    try {
        await Promise.all(events.map((event) => pipeline.deliver(event)))
    } catch {
        return new Response('Event delivery failed', { status: 503 })
    }
    return new Response(null, { status: 204 })
}

const readBody = async (request: Request): Promise<string> => {
    const declared = request.headers.get('content-length')
    if (declared !== null && Number(declared) > bodyLimit) throw bodyTooLarge
    if (!request.body) return ''
    const reader = request.body.getReader()
    const chunks: Uint8Array[] = []
    let length = 0
    try {
        while (length <= bodyLimit) {
            // Request streams are read in order.
            // oxlint-disable-next-line no-await-in-loop
            const { done, value } = await reader.read()
            if (done) break
            length += value.byteLength
            chunks.push(value)
        }
        if (length > bodyLimit) {
            await reader.cancel().catch(() => undefined)
            throw bodyTooLarge
        }
    } finally {
        reader.releaseLock()
    }
    const bytes = new Uint8Array(length)
    let offset = 0
    for (const chunk of chunks) {
        bytes.set(chunk, offset)
        offset += chunk.byteLength
    }
    return utf8Decoder.decode(bytes)
}

const parseBatch = (body: string): { name: string; properties: unknown }[] => {
    const value: unknown = JSON.parse(body)
    if (
        !isRecord(value) ||
        Object.keys(value).length !== 1 ||
        !Array.isArray(value.events) ||
        value.events.length === 0 ||
        value.events.length > batchLimit
    ) {
        throw new InsightError('INVALID_EVENT', 'Invalid event batch')
    }
    return value.events.map((event: unknown) => {
        if (
            !isRecord(event) ||
            Object.keys(event).some((key) => key !== 'name' && key !== 'properties') ||
            typeof event.name !== 'string' ||
            (event.properties !== undefined && !isRecord(event.properties))
        ) {
            throw new InsightError('INVALID_EVENT', 'Invalid event')
        }
        return { name: event.name, properties: event.properties }
    })
}
