import * as v from 'valibot'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'

import { createInsight, ProviderError } from '../src/core/index.ts'
import {
    eventsPlugin,
    type EventDestination,
    type EventInputs,
    type StandardSchemaV1,
} from '../src/events/index.ts'

const destinationOf = (track: EventDestination['track']): EventDestination => ({ track })

describe('events plugin', () => {
    it('validates properties with a Standard Schema and rejects invalid events', async () => {
        const destination = vi.fn<EventDestination['track']>()
        const events = {
            search: v.strictObject({ count: v.number(), kind: v.picklist(['docs', 'api']) }),
        }
        const insight = createInsight({
            plugins: [eventsPlugin({ destinations: [destinationOf(destination)], events })],
            providers: [],
        })
        expectTypeOf<EventInputs<typeof events>['search']>().toEqualTypeOf<{
            count: number
            kind: 'docs' | 'api'
        }>()

        await expect(
            // @ts-expect-error runtime contract rejects invalid JavaScript callers
            insight.events.track('unknown'),
        ).rejects.toMatchObject({ code: 'INSIGHT_E3001' })
        await Promise.all(
            [
                { count: 1 },
                { count: 1, extra: true, kind: 'docs' },
                { count: Number.NaN, kind: 'docs' },
                { count: 1, kind: 'other' },
            ].map((properties) =>
                expect(
                    // @ts-expect-error invalid properties are deliberately supplied
                    insight.events.track('search', properties),
                ).rejects.toMatchObject({ code: 'INSIGHT_E3001' }),
            ),
        )
        expect(destination).not.toHaveBeenCalled()
    })

    it('rejects schemas whose output is not flat scalar properties', async () => {
        const destination = vi.fn<EventDestination['track']>()
        const nested: StandardSchemaV1<{ tags: string[] }, unknown> = {
            '~standard': {
                validate: (value) => ({ value }),
                vendor: 'test',
                version: 1,
            },
        }
        const insight = createInsight({
            plugins: [
                eventsPlugin({
                    destinations: [destinationOf(destination)],
                    events: { tagged: nested },
                }),
            ],
            providers: [],
        })

        await expect(insight.events.track('tagged', { tags: ['a'] })).rejects.toMatchObject({
            code: 'INSIGHT_E3001',
        })
        expect(destination).not.toHaveBeenCalled()
    })

    it('rejects invalid plugin options when the client is created', () => {
        const destination = destinationOf(vi.fn<EventDestination['track']>())
        const invalid: unknown[] = [
            {
                destinations: [destination],
                events: { legacy: { properties: { count: 'number' } } },
            },
            { destinations: [], events: { ping: true } },
            { destinations: [{}], events: { ping: true } },
            { destinations: [destination], events: { ping: true }, traceContext: 'active' },
        ]
        for (const options of invalid) {
            expect(() =>
                createInsight({
                    // Each option set is invalid for JavaScript callers the types would reject.
                    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
                    plugins: [eventsPlugin(options as never)],
                    providers: [],
                }),
            ).toThrow(expect.objectContaining({ code: 'INSIGHT_C1002' }))
        }
    })

    it('delivers one server event to every destination with the client clock and trace', async () => {
        const first = vi.fn<EventDestination['track']>()
        const second = vi.fn<EventDestination['track']>()
        const insight = createInsight({
            now: () => new Date('2026-08-01T00:00:00.000Z'),
            plugins: [
                eventsPlugin({
                    destinations: [destinationOf(first), destinationOf(second)],
                    events: { deploy: v.object({ version: v.string() }) },
                    traceContext: () => ({ spanId: 'b'.repeat(16), traceId: 'a'.repeat(32) }),
                }),
            ],
            providers: [],
        })

        await insight.events.track('deploy', { version: '1.0.0' })

        expect(first).toHaveBeenCalledOnce()
        expect(second).toHaveBeenCalledOnce()
        expect(first.mock.calls[0]?.[0]).toBe(second.mock.calls[0]?.[0])
        expect(first.mock.calls[0]?.[0]).toEqual({
            context: { spanId: 'b'.repeat(16), traceId: 'a'.repeat(32) },
            id: expect.any(String),
            name: 'deploy',
            origin: 'server',
            properties: { version: '1.0.0' },
            timestamp: '2026-08-01T00:00:00.000Z',
        })
        expect(insight.describe().plugins).toEqual({
            events: { destinations: 2, events: ['deploy'] },
        })
    })

    it('reports destination failure after attempting every destination', async () => {
        const failure = new Error('destination unavailable')
        const failed = vi.fn<EventDestination['track']>(async () => Promise.reject(failure))
        const delivered = vi.fn<EventDestination['track']>()
        const insight = createInsight({
            plugins: [
                eventsPlugin({
                    destinations: [destinationOf(failed), destinationOf(delivered)],
                    events: { ping: true },
                }),
            ],
            providers: [],
        })

        await expect(insight.events.track('ping')).rejects.toBe(failure)
        expect(failed).toHaveBeenCalledOnce()
        expect(delivered).toHaveBeenCalledOnce()
    })

    it('retries only a retryable destination with the same event', async () => {
        const transient = new ProviderError('transient', 'destination unavailable', {
            retryable: true,
        })
        const retried = vi
            .fn<EventDestination['track']>()
            .mockRejectedValueOnce(transient)
            .mockResolvedValueOnce()
        const delivered = vi.fn<EventDestination['track']>()
        const insight = createInsight({
            plugins: [
                eventsPlugin({
                    destinations: [destinationOf(retried), destinationOf(delivered)],
                    events: { ping: true },
                }),
            ],
            providers: [],
        })

        await insight.events.track('ping')

        expect(retried).toHaveBeenCalledTimes(2)
        expect(delivered).toHaveBeenCalledOnce()
        expect(retried.mock.calls[0]?.[0]).toBe(retried.mock.calls[1]?.[0])
        expect(retried.mock.calls[0]?.[0]).toBe(delivered.mock.calls[0]?.[0])
    })

    it('exposes events only on clients configured with the plugin', () => {
        const insight = createInsight({ providers: [] })

        // @ts-expect-error events requires eventsPlugin
        expect(insight.events).toBeUndefined()
    })
})
