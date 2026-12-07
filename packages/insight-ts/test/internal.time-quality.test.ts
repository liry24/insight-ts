import { describe, expect, it } from 'vitest'

import { mergeQuality } from '../src/core/quality.ts'
import { fillRows } from '../src/core/rows.ts'
import { normalizeTimestamp, parseTimestamp } from '../src/core/time.ts'
import { floorZoned, nextZoned } from '../src/core/zoned.ts'

const iso = (time: number): string => new Date(time).toISOString()
const at = (value: string): number => Date.parse(value)

describe('zoned calendar arithmetic', () => {
    it.each([
        // Clocks jump from midnight to 01:00, so the day starts at 01:00.
        [
            'Asia/Beirut',
            '2024-03-31T09:00:00Z',
            '2024-03-30T22:00:00.000Z',
            '2024-03-31T21:00:00.000Z',
        ],
        [
            'America/Havana',
            '2024-03-10T12:00:00Z',
            '2024-03-10T05:00:00.000Z',
            '2024-03-11T04:00:00.000Z',
        ],
        // A 25-hour day: 01:00 happens twice.
        [
            'Europe/London',
            '2024-10-27T12:00:00Z',
            '2024-10-26T23:00:00.000Z',
            '2024-10-28T00:00:00.000Z',
        ],
        // A 23.5-hour day: Lord Howe shifts by thirty minutes.
        [
            'Australia/Lord_Howe',
            '2024-10-06T06:00:00Z',
            '2024-10-05T13:30:00.000Z',
            '2024-10-06T13:00:00.000Z',
        ],
    ])('bounds the %s transition day', (zone, inside, start, end) => {
        const day = floorZoned(at(inside), 'day', zone)

        expect(iso(day)).toBe(start)
        expect(iso(nextZoned(day, 'day', zone))).toBe(end)
    })

    it('keeps both instances of a repeated hour as separate buckets', () => {
        const first = floorZoned(at('2024-10-27T00:30:00Z'), 'hour', 'Europe/London')
        const second = floorZoned(at('2024-10-27T01:30:00Z'), 'hour', 'Europe/London')

        expect(iso(first)).toBe('2024-10-27T00:00:00.000Z')
        expect(iso(second)).toBe('2024-10-27T01:00:00.000Z')
        expect(iso(nextZoned(first, 'hour', 'Europe/London'))).toBe(iso(second))
    })
})

describe('timestamps', () => {
    it('rejects dates that would roll over and keeps years before 100', () => {
        expect(parseTimestamp('2025-02-29T00:00:00Z')).toBeUndefined()
        expect(parseTimestamp('2024-02-29T00:00:00Z')).toBe(at('2024-02-29T00:00:00Z'))
        expect(normalizeTimestamp('0050-06-15T00:00:00+01:00', 'from')).toBe(
            '0050-06-14T23:00:00.000Z',
        )
        expect(() => normalizeTimestamp('2025-02-29T00:00:00Z', 'from')).toThrow(
            expect.objectContaining({ code: 'INSIGHT_Q2001' }),
        )
    })
})

describe('quality and filled rows', () => {
    it('reads a part without quality as an unknown source', () => {
        expect(mergeQuality([undefined, { source: 'history' }])).toEqual({ source: 'mixed' })
        expect(mergeQuality([{ source: 'history' }, { source: 'history' }])).toEqual({
            source: 'history',
        })
        expect(mergeQuality([undefined, undefined])).toBeUndefined()
    })

    it('places rows off the bucket start in their bucket and reports a cut limit', () => {
        const time = { from: '2026-08-01T00:00:00.000Z', to: '2026-08-01T04:00:00.000Z' }
        const filled = fillRows([{ metrics: { requests: 5 }, time: '2026-08-01T01:30:00.000Z' }], {
            grain: 'hour',
            metrics: ['requests'],
            order: [],
            time,
            timezone: 'UTC',
            value: 0,
        })
        expect(filled).toEqual({
            rows: [
                { metrics: { requests: 0 }, time: '2026-08-01T00:00:00.000Z' },
                { metrics: { requests: 5 }, time: '2026-08-01T01:30:00.000Z' },
                { metrics: { requests: 0 }, time: '2026-08-01T02:00:00.000Z' },
                { metrics: { requests: 0 }, time: '2026-08-01T03:00:00.000Z' },
            ],
            truncated: false,
        })
        const limited = fillRows([], {
            grain: 'hour',
            limit: 2,
            metrics: ['requests'],
            order: [],
            time,
            timezone: 'UTC',
            value: null,
        })
        expect(limited.rows).toHaveLength(2)
        expect(limited.truncated).toBe(true)
    })
})
