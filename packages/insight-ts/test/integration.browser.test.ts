import * as v from 'valibot'
import { describe, expect, it, vi } from 'vitest'

import { createInsight } from '../src/core/index.ts'
import { insightDiagnostics } from '../src/diagnostics/index.ts'
import {
    eventsPlugin,
    relayEvents,
    type EventDestination,
    type EventInputs,
} from '../src/events/index.ts'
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
        try {
            const send = vi
                .fn<typeof fetch>()
                .mockResolvedValue(new Response(null, { status: 204 }))
            const insight = createBrowserInsight<Events>({ fetch: send, flushIntervalMs: 25 })

            insight.track('setupCreated')
            await vi.advanceTimersByTimeAsync(24)
            expect(send).not.toHaveBeenCalled()
            await vi.advanceTimersByTimeAsync(1)
            await insight.flush()

            expect(JSON.parse(requestBody(send, 0))).toEqual({
                events: [{ name: 'setupCreated' }],
            })
            // Ordinary sends leave the keepalive budget to the page's exit.
            expect(send.mock.calls[0]?.[1]?.keepalive).toBe(false)
        } finally {
            vi.useRealTimers()
        }
    })

    it('schedules events tracked while a flush settles and stops on dispose', async () => {
        vi.useFakeTimers()
        try {
            let respond!: (response: Response) => void
            const send = vi
                .fn<typeof fetch>()
                .mockImplementationOnce(
                    () =>
                        new Promise((resolve) => {
                            respond = resolve
                        }),
                )
                .mockResolvedValue(new Response(null, { status: 204 }))
            const insight = createBrowserInsight<Events>({ fetch: send, flushIntervalMs: 25 })

            insight.track('setupCreated')
            const first = insight.flush()
            respond(new Response(null, { status: 204 }))
            // Tracked after the batch was delivered but before the flush promise settled.
            await Promise.resolve()
            insight.track('signup', { plan: 'pro' })
            await first
            await vi.advanceTimersByTimeAsync(25)
            expect(send).toHaveBeenCalledTimes(2)

            insight.track('setupCreated')
            insight.dispose()
            await vi.advanceTimersByTimeAsync(1000)
            expect(send).toHaveBeenCalledTimes(2)
            await insight.flush()
            expect(send).toHaveBeenCalledTimes(3)
        } finally {
            vi.useRealTimers()
        }
    })

    it('reports properties that are not JSON instead of throwing', () => {
        const send = vi.fn<typeof fetch>()
        const onError = vi.fn<(error: unknown, context: BrowserInsightErrorContext) => void>()
        const insight = createBrowserInsight({ fetch: send, onError })
        const cyclic: Record<string, unknown> = {}
        cyclic.self = cyclic

        expect(() => insight.track('cyclic', cyclic)).not.toThrow()
        expect(() => insight.track('big', { value: 1n })).not.toThrow()

        expect(onError).toHaveBeenCalledTimes(2)
        expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'INSIGHT_E3001' }), {
            dropped: 1,
            reason: 'invalid-event',
            retries: 0,
        })
        insight.dispose()
        expect(send).not.toHaveBeenCalled()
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
        expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'INSIGHT_E3001' }), {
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

    it('reports oversized events and sends every batch with keepalive when the page leaves', async () => {
        const addEventListener = vi.fn<(name: string, listener: () => void) => void>()
        const removeEventListener = vi.fn<(name: string, listener: () => void) => void>()
        vi.stubGlobal('addEventListener', addEventListener)
        vi.stubGlobal('removeEventListener', removeEventListener)
        const visibility = { visibilityState: 'visible' }
        vi.stubGlobal('document', visibility)
        try {
            const send = vi
                .fn<typeof fetch>()
                .mockResolvedValue(new Response(null, { status: 204 }))
            const onError = vi.fn<(error: unknown, context: BrowserInsightErrorContext) => void>()
            const insight = createBrowserInsight<Events>({
                fetch: send,
                flushIntervalMs: 10_000,
                maxBatchBytes: 60,
                maxBatchSize: 1,
                onError,
            })
            const listener = (name: string) => {
                // The latest client's listener.
                const found = addEventListener.mock.calls.findLast(([event]) => event === name)?.[1]
                if (!found) throw new TypeError(`Missing ${name} listener`)
                return found
            }

            insight.track('signup', { plan: 'x'.repeat(100) })
            expect(onError).toHaveBeenCalledWith(
                expect.objectContaining({ code: 'INSIGHT_E3001' }),
                { dropped: 1, reason: 'event-too-large', retries: 0 },
            )
            insight.dispose()
            send.mockClear()
            let respond!: (response: Response) => void
            send.mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        respond = resolve
                    }),
            )
            const fresh = createBrowserInsight<Events>({
                fetch: send,
                flushIntervalMs: 10_000,
                maxBatchSize: 20,
            })
            fresh.track('setupCreated')
            const pending = fresh.flush()
            // Queued behind the request in flight: two batches.
            for (let index = 0; index < 25; index += 1) fresh.track('setupCreated')
            visibility.visibilityState = 'hidden'
            listener('visibilitychange')()
            // Both leave at once with keepalive, without waiting for the request in flight.
            expect(send).toHaveBeenCalledTimes(3)
            expect(send.mock.calls.slice(1).map(([, init]) => init?.keepalive)).toEqual([
                true,
                true,
            ])
            respond(new Response(null, { status: 204 }))
            await pending

            fresh.track('setupCreated')
            listener('pagehide')()
            expect(send).toHaveBeenCalledTimes(4)
            expect(removeEventListener).toHaveBeenCalledWith('pagehide', expect.any(Function))
            expect(removeEventListener).toHaveBeenCalledWith(
                'visibilitychange',
                expect.any(Function),
            )
            fresh.dispose()
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('rejects invalid limits, an invalid endpoint, and a cross-origin relay', () => {
        expect(() => createBrowserInsight({ maxBatchSize: 101 })).toThrow(
            expect.objectContaining({ code: 'INSIGHT_C1002' }),
        )
        // Browsers let a closing page send at most 64 KiB.
        expect(() => createBrowserInsight({ maxBatchBytes: 64 * 1024 + 1 })).toThrow(
            expect.objectContaining({ code: 'INSIGHT_C1002' }),
        )
        vi.stubGlobal('location', new URL('https://app.example/'))
        try {
            expect(() =>
                createBrowserInsight({ endpoint: 'https://other.example/events' }),
            ).toThrow(expect.objectContaining({ code: 'INSIGHT_C1002' }))
            expect(() => createBrowserInsight({ endpoint: 'http://[invalid' })).toThrow(
                expect.objectContaining({ code: 'INSIGHT_C1002' }),
            )
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('counts multibyte and surrogate-pair UTF-8 bytes accurately against maxBatchBytes', async () => {
        const sent: string[] = []
        const errors: unknown[] = []
        const client = createBrowserInsight({
            endpoint: 'https://example.test/api/_insight/events',
            fetch: (_input, init) => {
                if (typeof init?.body === 'string') sent.push(init.body)
                return Promise.resolve(new Response(null, { status: 204 }))
            },
            maxBatchBytes: 64,
            onError: (error) => errors.push(error),
        })
        // Each emoji is 4 UTF-8 bytes (2 UTF-16 code units); 10 emojis = 40 bytes + JSON wrapper > 64.
        client.track('emoji', { text: '😀'.repeat(10) })
        await client.flush()
        client.dispose()
        expect(sent).toHaveLength(0)
        expect(errors).toHaveLength(1)
    })
})

describe('relayEvents', () => {
    const events = { signup: v.strictObject({ plan: v.picklist(['free', 'pro']) }) }
    const setup = () => {
        const delivered = vi.fn<EventDestination['track']>()
        const insight = createInsight({
            plugins: [eventsPlugin({ destinations: [{ track: delivered }], events })],
            providers: [],
        })
        const relay = (request: Request) => relayEvents(request, insight.events)
        return { delivered, relay }
    }

    it('delivers a browser batch through server validation to the destinations', async () => {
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

    it('reports destination failure as 503 and rejects anything but insight.events', async () => {
        const insight = createInsight({
            plugins: [
                eventsPlugin({
                    destinations: [{ track: () => Promise.reject(new Error('down')) }],
                    events,
                }),
            ],
            providers: [],
        })
        const body = JSON.stringify({ events: [{ name: 'signup', properties: { plan: 'free' } }] })

        const onError = vi.fn<(error: unknown) => void>()
        await expect(relayEvents(post(body), insight.events, { onError })).resolves.toMatchObject({
            status: 503,
        })
        expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'down' }))
        await expect(relayEvents(post(body), { track: async () => {} })).rejects.toMatchObject({
            code: 'INSIGHT_C1002',
        })
    })

    it('delivers batches through trackBatch, answering 400 only when every failure is invalid', async () => {
        const trackBatch = vi.fn<NonNullable<EventDestination['trackBatch']>>()
        const track = vi.fn<EventDestination['track']>()
        const rejecting = vi.fn<EventDestination['track']>(async (event) => {
            if (event.properties.plan === 'pro') throw new Error('down')
        })
        const insight = createInsight({
            plugins: [
                eventsPlugin({
                    destinations: [{ track, trackBatch }, { track: rejecting }],
                    events,
                }),
            ],
            providers: [],
        })
        const onError = vi.fn<(error: unknown) => void>()
        const body = batch(
            { name: 'signup', properties: { plan: 'free' } },
            { name: 'signup', properties: { plan: 'pro' } },
        )

        await expect(relayEvents(post(body), insight.events, { onError })).resolves.toMatchObject({
            status: 503,
        })
        expect(trackBatch).toHaveBeenCalledOnce()
        expect(trackBatch.mock.calls[0]?.[0]).toHaveLength(2)
        expect(track).not.toHaveBeenCalled()
        // The other destination still received both events.
        expect(rejecting).toHaveBeenCalledTimes(2)
        expect(onError).toHaveBeenCalledOnce()

        const invalid = createInsight({
            plugins: [
                eventsPlugin({
                    destinations: [
                        {
                            track: () => {
                                throw insightDiagnostics.INSIGHT_E3001({ message: 'Too large' })
                            },
                        },
                    ],
                    events,
                }),
            ],
            providers: [],
        })
        await expect(
            relayEvents(post(body), invalid.events, { onError: () => {} }),
        ).resolves.toMatchObject({ status: 400 })
    })

    it('finds a controller another copy of the SDK registered and keeps server faults as errors', async () => {
        const { delivered, relay } = setup()
        const pipeline = {
            deliver: vi.fn<() => Promise<void>>(async () => {}),
            prepare: vi.fn<() => Promise<never>>(async () => {
                throw new TypeError('storage unavailable')
            }),
        }
        const foreign = Object.freeze(
            Object.defineProperty({}, Symbol.for('insight-ts.events.pipeline'), {
                value: pipeline,
            }),
        )
        const valid = batch({ name: 'signup', properties: { plan: 'free' } })

        // A server fault is not the client's: it propagates for the host to answer 500.
        await expect(relayEvents(post(valid), foreign)).rejects.toThrow('storage unavailable')
        expect(pipeline.prepare).toHaveBeenCalledOnce()
        await expect(
            relay(
                new Request('https://app.example/api/_insight/events', {
                    body: new Uint8Array([0x7b, 0xff, 0x7d]),
                    headers: { 'content-type': 'application/json' },
                    method: 'POST',
                }),
            ),
        ).resolves.toMatchObject({ status: 400 })
        expect(delivered).not.toHaveBeenCalled()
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
