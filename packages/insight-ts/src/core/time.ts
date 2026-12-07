import { invalidQuery } from './errors.ts'
import type { Grain } from './schema.ts'

/** A half-open absolute range. Both ends are RFC 3339 timestamps with an explicit offset. */
export interface TimeRange {
    from: string
    to: string
}

/** Every grain, from the finest to the coarsest. */
export const grainOrder: readonly Grain[] = ['minute', 'hour', 'day', 'week', 'month', 'year']

const timestampPattern =
    /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i

const normalizedUtcPattern =
    /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/

const monthDays = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

const isNormalizedUtcIso = (value: string): boolean => {
    if (!normalizedUtcPattern.test(value)) return false
    const day = (value.charCodeAt(8) - 48) * 10 + (value.charCodeAt(9) - 48)
    if (day <= 28) return true
    const month = (value.charCodeAt(5) - 48) * 10 + (value.charCodeAt(6) - 48)
    const year = Number(value.slice(0, 4))
    const maxDay =
        month === 2 && ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0)
            ? 29
            : monthDays[month]!
    return day <= maxDay
}

/** Parse an RFC 3339 timestamp with an explicit offset to epoch milliseconds. */
export const parseTimestamp = (value: unknown): number | undefined => {
    if (typeof value !== 'string' || !timestampPattern.test(value)) return undefined
    const time = Date.parse(value)
    return Number.isFinite(time) ? time : undefined
}

export const normalizeTimestamp = (value: unknown, name: string): string => {
    if (typeof value === 'string' && isNormalizedUtcIso(value)) return value
    const time = parseTimestamp(value)
    if (time === undefined) {
        throw invalidQuery(`${name} must be an RFC 3339 timestamp with an offset`)
    }
    return new Date(time).toISOString()
}

export const normalizeTimeRange = (range: TimeRange): TimeRange => {
    const value: unknown = range
    const from =
        typeof value === 'object' && value !== null ? parseTimestamp(range.from) : undefined
    const to = from === undefined ? undefined : parseTimestamp(range.to)
    if (from === undefined || to === undefined || from >= to) {
        throw invalidQuery(
            'Time must contain RFC 3339 from and to timestamps with offsets and from before to',
        )
    }
    return { from: new Date(from).toISOString(), to: new Date(to).toISOString() }
}

export const utcBucketStart = (epochMs: number, grain: Grain): string => {
    if (grain === 'minute') return new Date(Math.floor(epochMs / 60_000) * 60_000).toISOString()
    if (grain === 'hour') return new Date(Math.floor(epochMs / 3_600_000) * 3_600_000).toISOString()
    if (grain === 'day')
        return new Date(Math.floor(epochMs / 86_400_000) * 86_400_000).toISOString()
    const date = new Date(Math.floor(epochMs / 86_400_000) * 86_400_000)
    if (grain === 'week') {
        date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7))
        return date.toISOString()
    }
    return new Date(
        Date.UTC(date.getUTCFullYear(), grain === 'month' ? date.getUTCMonth() : 0, 1),
    ).toISOString()
}
