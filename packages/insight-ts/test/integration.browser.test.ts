import * as v from 'valibot'
import { describe, expect, it, vi } from 'vitest'

import {
    createInsight,
    defineProvider,
    type EventDestination,
    type EventInputs,
    relayEvents,
} from '../src/core/index.ts'
import {
    createBrowserInsight,
    type BrowserInsightErrorContext,
} from '../src/integrations/browser/index.ts'

interface Events {
    setupCreated: Record<never, never>
    signup: { plan: string }
}

describe('createBrowserInsight', () => {
    it('sends bounded batches to the relay', async () => {
        const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }))
        const insight = createBrowserInsight<Events>({
            endpoint: '/events',
            fetch: send,
            maxBatchSize: 2,
        })

        insight.track('signup', { plan: 'free' })
        insight.track('signup', { plan: 'pro' })
        insight.track('signup', { plan: 'team' })
        await insight.flush()

        expect(send).toHaveBeenCalledTimes(2)
        expect(JSON.parse(requestBody(send, 0))).toEqual({
            events: [
                { name: 'signup', properties: { plan: 'free' } },
                { name: 'signup', properties: { plan: 'pro' } },
            ],
        })
    })

    it('retries transient failures without changing batch order', async () => {
        const send = vi
            .fn<typeof fetch>()
            .mockResolvedValueOnce(new Response(null, { status: 503 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
        const insight = createBrowserInsight<Events>({ fetch: send, retryDelayMs: 0 })

        insight.track('signup', { plan: 'free' })
        await insight.flush()

        expect(send).toHaveBeenCalledTimes(2)
        expect(send.mock.calls[0]?.[1]?.body).toBe(send.mock.calls[1]?.[1]?.body)
    })

    it('flushes on the configured timer and allows events without properties', async () => {
        vi.useFakeTimers()
        const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }))
        const insight = createBrowserInsight<Events>({ fetch: send, flushIntervalMs: 25 })

        insight.track('setupCreated')
        await vi.advanceTimersByTimeAsync(24)
        expect(send).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        await insight.flush()

        expect(JSON.parse(requestBody(send, 0))).toEqual({
            events: [{ name: 'setupCreated', properties: {} }],
        })
        vi.useRealTimers()
    })

    it('flushes immediately at byte limits and bounds queue overflow', async () => {
        const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }))
        const onError = vi.fn<(error: unknown, context: BrowserInsightErrorContext) => void>()
        const event = { name: 'signup', properties: { plan: 'free' } }
        const twoEventBytes = new TextEncoder().encode(
            JSON.stringify({ events: [event, event] }),
        ).byteLength
        const insight = createBrowserInsight<Events>({
            fetch: send,
            flushIntervalMs: 10_000,
            maxBatchBytes: twoEventBytes,
            maxQueueSize: 2,
            onError,
        })

        insight.track('signup', { plan: 'free' })
        insight.track('signup', { plan: 'free' })
        insight.track('signup', { plan: 'dropped' })
        await insight.flush()

        expect(send).toHaveBeenCalledOnce()
        expect(JSON.parse(requestBody(send, 0)).events).toHaveLength(2)
        expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'INVALID_EVENT' }), {
            dropped: 1,
            reason: 'queue-overflow',
            retries: 0,
        })
    })

    it('drops exhausted batches observably and continues in order', async () => {
        const send = vi
            .fn<typeof fetch>()
            .mockResolvedValueOnce(new Response(null, { status: 503 }))
            .mockResolvedValueOnce(new Response(null, { status: 503 }))
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
        const onError = vi.fn<(error: unknown, context: BrowserInsightErrorContext) => void>()
        const insight = createBrowserInsight<Events>({
            fetch: send,
            maxBatchSize: 1,
            maxRetries: 1,
            onError,
            retryDelayMs: 0,
        })

        insight.track('signup', { plan: 'first' })
        insight.track('signup', { plan: 'second' })
        await expect(insight.flush()).rejects.toThrow('503')

        expect(requestBody(send, 0)).toBe(requestBody(send, 1))
        expect(JSON.parse(requestBody(send, 2)).events[0].properties.plan).toBe('second')
        expect(onError).toHaveBeenCalledWith(expect.any(Error), {
            dropped: 1,
            reason: 'send',
            retries: 1,
        })
    })

    it('reports oversized events and flushes on pagehide with keepalive', async () => {
        const addEventListener = vi.fn<(name: string, listener: () => void) => void>()
        vi.stubGlobal('addEventListener', addEventListener)
        const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }))
        const onError = vi.fn<(error: unknown, context: BrowserInsightErrorContext) => void>()
        const insight = createBrowserInsight<Events>({
            fetch: send,
            flushIntervalMs: 10_000,
            maxBatchBytes: 60,
            onError,
        })

        insight.track('signup', { plan: 'x'.repeat(100) })
        expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'INVALID_EVENT' }), {
            dropped: 1,
            reason: 'event-too-large',
            retries: 0,
        })
        insight.track('setupCreated')
        const pagehide = addEventListener.mock.calls.find(([name]) => name === 'pagehide')?.[1]
        if (!pagehide) throw new TypeError('Missing pagehide listener')
        pagehide()
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
        expect(send.mock.calls[0]?.[1]?.keepalive).toBe(true)
        vi.unstubAllGlobals()
    })

    it('rejects an invalid batch limit and a cross-origin relay', () => {
        expect(() => createBrowserInsight({ maxBatchSize: 101 })).toThrow(
            expect.objectContaining({ code: 'CONFIGURATION_INVALID' }),
        )
        vi.stubGlobal('location', new URL('https://app.example/'))
        expect(() => createBrowserInsight({ endpoint: 'https://other.example/events' })).toThrow(
            expect.objectContaining({ code: 'CONFIGURATION_INVALID' }),
        )
        vi.unstubAllGlobals()
    })
})

describe('relayEvents', () => {
    const events = { signup: v.strictObject({ plan: v.picklist(['free', 'pro']) }) }
    const setup = () => {
        const delivered = vi.fn<EventDestination['track']>()
        const insight = createInsight({
            events,
            scopes: {
                production: [defineProvider({ events: { track: delivered }, id: 'production' })],
                staging: [
                    defineProvider({
                        events: { track: vi.fn<EventDestination['track']>() },
                        id: 'staging',
                    }),
                ],
            },
        })
        const relay = (request: Request) => relayEvents(request, insight.scope('production'))
        return { delivered, relay }
    }

    it('delivers a browser batch through server validation to the selected Scope', async () => {
        const { delivered, relay } = setup()
        const send = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
            (input, init) =>
                relay(
                    new Request(
                        new URL(
                            input instanceof Request ? input.url : input,
                            'https://app.example',
                        ),
                        init,
                    ),
                ),
        )
        const browser = createBrowserInsight<EventInputs<typeof events>>({
            fetch: send,
            flushIntervalMs: 10_000,
        })

        browser.track('signup', { plan: 'pro' })
        await browser.flush()

        expect(send).toHaveBeenCalledOnce()
        expect(delivered).toHaveBeenCalledOnce()
        expect(delivered).toHaveBeenCalledWith(
            expect.objectContaining({
                id: expect.any(String),
                name: 'signup',
                origin: 'client',
                properties: { plan: 'pro' },
                timestamp: expect.any(String),
            }),
        )
    })

    it('rejects the whole batch before delivery when any event is invalid', async () => {
        const { delivered, relay } = setup()
        const valid = { name: 'signup', properties: { plan: 'free' } }

        const bodies = [
            batch(valid, { name: 'signup', properties: { plan: 'team' } }),
            batch(valid, { id: 'client-chosen', ...valid }),
            batch(valid, { name: 'unknown' }),
            batch(),
            batch(...Array.from({ length: 101 }, () => valid)),
            JSON.stringify({ events: [valid], extra: true }),
            '{',
        ]
        const responses = await Promise.all(bodies.map((body) => relay(post(body))))
        expect(responses.map(({ status }) => status)).toEqual(bodies.map(() => 400))
        expect(delivered).not.toHaveBeenCalled()
    })

    it('bounds the body before parsing and enforces the HTTP contract', async () => {
        const { delivered, relay } = setup()
        const oversized = JSON.stringify({
            events: [{ name: 'signup', properties: { plan: 'x'.repeat(64 * 1024) } }],
        })
        const valid = JSON.stringify({ events: [{ name: 'signup', properties: { plan: 'free' } }] })

        await expect(relay(post(oversized))).resolves.toMatchObject({ status: 413 })
        await expect(
            relay(post(valid, { 'content-length': String(64 * 1024 + 1) })),
        ).resolves.toMatchObject({ status: 413 })
        await expect(
            relay(new Request('https://app.example/api/_insight/events')),
        ).resolves.toMatchObject({ status: 405 })
        await expect(relay(post(valid, { 'content-type': 'text/plain' }))).resolves.toMatchObject({
            status: 415,
        })
        expect(delivered).not.toHaveBeenCalled()
        await expect(relay(post(valid))).resolves.toMatchObject({ status: 204 })
        expect(delivered).toHaveBeenCalledOnce()
    })

    it('reports destination failure as 503 and rejects non-Insight clients', async () => {
        const insight = createInsight({
            events,
            providers: [
                defineProvider({
                    events: { track: () => Promise.reject(new Error('down')) },
                    id: 'events',
                }),
            ],
        })
        const body = JSON.stringify({ events: [{ name: 'signup', properties: { plan: 'free' } }] })

        await expect(relayEvents(post(body), insight)).resolves.toMatchObject({ status: 503 })
        await expect(relayEvents(post(body), { track: async () => {} })).rejects.toMatchObject({
            code: 'CONFIGURATION_INVALID',
        })
    })
})

function requestBody(send: ReturnType<typeof vi.fn<typeof fetch>>, index: number): string {
    const body = send.mock.calls[index]?.[1]?.body
    if (typeof body !== 'string') throw new TypeError('Expected a string request body')
    return body
}

const post = (body: string, headers: Record<string, string> = {}) =>
    new Request('https://app.example/api/_insight/events', {
        body,
        headers: { 'content-type': 'application/json', ...headers },
        method: 'POST',
    })

const batch = (...items: unknown[]) => JSON.stringify({ events: items })
