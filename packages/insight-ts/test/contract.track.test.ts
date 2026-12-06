import * as v from 'valibot'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'

import {
    createInsight,
    defineProvider,
    type EventDestination,
    type EventInputs,
    ProviderError,
    type StandardSchemaV1,
} from '../src/core/index.ts'

describe('Track contract', () => {
    it('validates properties with a Standard Schema and rejects invalid events', async () => {
        const destination = vi.fn<EventDestination['track']>()
        const events = {
            search: v.strictObject({ count: v.number(), kind: v.picklist(['docs', 'api']) }),
        }
        const insight = createInsight({
            events,
            providers: [defineProvider({ events: { track: destination }, id: 'events' })],
        })
        expectTypeOf<EventInputs<typeof events>['search']>().toEqualTypeOf<{
            count: number
            kind: 'docs' | 'api'
        }>()

        await expect(
            // @ts-expect-error runtime contract rejects invalid JavaScript callers
            insight.track('unknown'),
        ).rejects.toMatchObject({ code: 'INVALID_EVENT' })
        await Promise.all(
            [
                { count: 1 },
                { count: 1, extra: true, kind: 'docs' },
                { count: Number.NaN, kind: 'docs' },
                { count: 1, kind: 'other' },
            ].map((properties) =>
                expect(
                    // @ts-expect-error invalid properties are deliberately supplied
                    insight.track('search', properties),
                ).rejects.toMatchObject({ code: 'INVALID_EVENT' }),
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
            events: { tagged: nested },
            providers: [defineProvider({ events: { track: destination }, id: 'events' })],
        })

        await expect(insight.track('tagged', { tags: ['a'] })).rejects.toMatchObject({
            code: 'INVALID_EVENT',
        })
        expect(() =>
            createInsight({
                // @ts-expect-error event definitions must be a Standard Schema or true
                events: { legacy: { properties: { count: 'number' } } },
                providers: [defineProvider({ events: { track: destination }, id: 'events' })],
            }),
        ).toThrow(expect.objectContaining({ code: 'CONFIGURATION_INVALID' }))
        expect(destination).not.toHaveBeenCalled()
    })

    it('routes one server-owned event to every destination in the selected Scope', async () => {
        const first = vi.fn<EventDestination['track']>()
        const second = vi.fn<EventDestination['track']>()
        const staging = vi.fn<EventDestination['track']>()
        const insight = createInsight({
            events: { deploy: v.object({ version: v.string() }) },
            now: () => new Date('2026-08-01T00:00:00.000Z'),
            scopes: {
                production: [
                    defineProvider({ events: { track: first }, id: 'first' }),
                    defineProvider({ events: { track: second }, id: 'second' }),
                ],
                staging: [defineProvider({ events: { track: staging }, id: 'staging' })],
            },
        })

        await insight.scope('production').track('deploy', { version: '1.0.0' })

        expect(first).toHaveBeenCalledOnce()
        expect(second).toHaveBeenCalledOnce()
        expect(staging).not.toHaveBeenCalled()
        expect(first.mock.calls[0]?.[0]).toBe(second.mock.calls[0]?.[0])
        expect(first.mock.calls[0]?.[0]).toMatchObject({
            id: expect.any(String),
            name: 'deploy',
            origin: 'server',
            properties: { version: '1.0.0' },
            timestamp: '2026-08-01T00:00:00.000Z',
        })
    })

    it('reports destination failure after attempting every configured destination', async () => {
        const failure = new Error('destination unavailable')
        const failed = vi.fn<EventDestination['track']>(async () => Promise.reject(failure))
        const delivered = vi.fn<EventDestination['track']>()
        const insight = createInsight({
            events: { ping: true },
            providers: [
                defineProvider({ events: { track: failed }, id: 'failed' }),
                defineProvider({ events: { track: delivered }, id: 'delivered' }),
            ],
        })

        await expect(insight.track('ping')).rejects.toBe(failure)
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
            events: { ping: true },
            providers: [
                defineProvider({ events: { track: retried }, id: 'retried' }),
                defineProvider({ events: { track: delivered }, id: 'delivered' }),
            ],
        })

        await insight.track('ping')

        expect(retried).toHaveBeenCalledTimes(2)
        expect(delivered).toHaveBeenCalledOnce()
        expect(retried.mock.calls[0]?.[0]).toBe(retried.mock.calls[1]?.[0])
        expect(retried.mock.calls[0]?.[0]).toBe(delivered.mock.calls[0]?.[0])
    })

    it('fails with CAPABILITY_UNAVAILABLE when the Scope has no event destination', async () => {
        const insight = createInsight({ events: { ping: true }, providers: [] })

        await expect(insight.track('ping')).rejects.toMatchObject({
            code: 'CAPABILITY_UNAVAILABLE',
        })
    })
})
