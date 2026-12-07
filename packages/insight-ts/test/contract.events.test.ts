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

    it('keeps the schema as this, rejects non-object and reserved properties, and names issue paths', async () => {
        const delivered = vi.fn<EventDestination['track']>()
        // A schema library whose `validate` method reads its own state through `this`.
        class KindSchema {
            readonly allowed = new Set(['docs', 'api'])
            readonly vendor = 'test'
            readonly version = 1
            validate(value: unknown) {
                const kind =
                    typeof value === 'object' && value !== null && 'kind' in value
                        ? value.kind
                        : undefined
                // A loose schema passes other own properties through.
                return typeof value === 'object' &&
                    value !== null &&
                    typeof kind === 'string' &&
                    this.allowed.has(kind)
                    ? { value: { ...value, kind } }
                    : {
                          issues: [
                              { message: 'Unknown kind', path: [{ key: 'kind' }] },
                              { message: 'Second issue', path: ['nested', 0] },
                          ],
                      }
            }
        }
        const schema: StandardSchemaV1<{ kind: string }> = { '~standard': new KindSchema() }
        const insight = createInsight({
            plugins: [
                eventsPlugin({
                    destinations: [destinationOf(delivered)],
                    events: { search: schema },
                }),
            ],
            providers: [],
        })

        await insight.events.track('search', { kind: 'docs' })
        const event = delivered.mock.calls[0]?.[0]
        expect(Object.isFrozen(event)).toBe(true)
        expect(Object.isFrozen(event?.properties)).toBe(true)

        const invalid = await insight.events
            .track('search', { kind: 'secret-value' })
            .catch((error: unknown) => error)
        expect(invalid).toMatchObject({
            code: 'INSIGHT_E3001',
            message: expect.stringContaining('kind: Unknown kind; nested.0: Second issue'),
        })
        expect(String(invalid)).not.toContain('secret-value')
        await Promise.all(
            [null, ['docs'], new Date()].map((properties) =>
                expect(
                    // @ts-expect-error JavaScript callers can pass anything
                    insight.events.track('search', properties),
                ).rejects.toMatchObject({ code: 'INSIGHT_E3001' }),
            ),
        )
        const reserved = Object.defineProperty({ kind: 'docs' }, '__proto__', {
            enumerable: true,
            value: 'x',
        })
        await expect(insight.events.track('search', reserved)).rejects.toMatchObject({
            code: 'INSIGHT_E3001',
        })
        await expect(
            // @ts-expect-error event names are strings
            insight.events.track(42),
        ).rejects.toMatchObject({ code: 'INSIGHT_E3001' })
        const unknown = await insight.events
            // @ts-expect-error unknown events are rejected at runtime
            .track('evil\r\nINJECTED')
            .catch((error: unknown) => error)
        expect(unknown).toMatchObject({ code: 'INSIGHT_E3001' })
        expect(String(unknown)).not.toMatch(/[\r\n]/)
        expect(delivered).toHaveBeenCalledOnce()
    })

    it('throws every destination failure together and survives a failing traceContext', async () => {
        const first = new Error('first down')
        const second = new Error('second down')
        const insight = createInsight({
            plugins: [
                eventsPlugin({
                    destinations: [
                        destinationOf(() => Promise.reject(first)),
                        destinationOf(() => Promise.reject(second)),
                    ],
                    events: { ping: true },
                    traceContext: () => {
                        throw new Error('no tracer')
                    },
                }),
            ],
            providers: [],
        })

        const error = await insight.events.track('ping').catch((caught: unknown) => caught)

        expect(error).toBeInstanceOf(AggregateError)
        expect(error).toMatchObject({ errors: [first, second] })
    })

    it('exposes events only on clients configured with the plugin', () => {
        const insight = createInsight({ providers: [] })

        // @ts-expect-error events requires eventsPlugin
        expect(insight.events).toBeUndefined()
    })

    it('supports thenable Standard Schema results and class-based issues', async () => {
        class CustomIssue {
            constructor(
                readonly message: string,
                readonly path: readonly { key: string }[],
            ) {}
        }
        const thenableSchema = {
            '~standard': {
                validate: (input: unknown) => {
                    const ok =
                        typeof input === 'object' &&
                        input !== null &&
                        'ok' in input &&
                        input.ok === true
                    const outcome:
                        | { readonly value: { readonly ok: boolean } }
                        | { readonly issues: readonly CustomIssue[] } = ok
                        ? { value: { ok: true } }
                        : { issues: [new CustomIssue('must be ok', [{ key: 'ok' }])] }
                    return {
                        // oxlint-disable-next-line unicorn/no-thenable -- testing Standard Schema PromiseLike support
                        then: Promise.resolve(outcome).then.bind(Promise.resolve(outcome)),
                    }
                },
                vendor: 'custom',
                version: 1 as const,
            },
        }
        const delivered: unknown[] = []
        const insight = createInsight({
            plugins: [
                eventsPlugin({
                    destinations: [{ track: (event) => void delivered.push(event) }],
                    events: { check: thenableSchema },
                }),
            ],
            providers: [],
        })
        await insight.events.track('check', { ok: true })
        expect(delivered).toHaveLength(1)
        await expect(insight.events.track('check', { ok: false })).rejects.toMatchObject({
            code: 'INSIGHT_E3001',
            message: expect.stringContaining('ok: must be ok'),
        })
    })
})
