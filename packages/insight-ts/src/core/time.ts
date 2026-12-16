import { invalidQuery } from './errors.ts'
import type { Grain } from './schema.ts'

/** A half-open absolute range. Both ends are RFC 3339 timestamps with an explicit offset. */
export interface TimeRange {
    from: string
    to: string
}

/** Every grain, from the finest to the coarsest. */
export const grainOrder: readonly Grain[] = ['minute', 'hour', 'day', 'week', 'month', 'year']

export const minuteMs = 60_000
export const hourMs = 3_600_000
export const dayMs = 86_400_000
export const weekMs = 604_800_000

/** The earliest instant a timestamp can name: `0001-01-02T00:00:00.000Z`, always CE in every zone. */
export const minimumTime = -62_135_510_400_000
const minimumIso = '0001-01-02T00:00:00.000Z'
/** The latest instant a timestamp can name: `9999-12-31T23:59:59.999Z`. */
export const maximumTime = 253_402_300_799_999

const timestampPattern =
    /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i

const monthDays = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

const isLeapYear = (year: number): boolean =>
    (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0

/** Whether `year-month-day` names a real Gregorian date. `month` is 1 to 12. */
export const isValidCalendarDate = (year: number, month: number, day: number): boolean =>
    Number.isInteger(year) &&
    Number.isInteger(month) &&
    Number.isInteger(day) &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= (month === 2 && isLeapYear(year) ? 29 : monthDays[month]!)

/**
 * `Date.UTC` without its two-digit year rule: years 0 to 99 stay in the first century instead of
 * becoming 1900 to 1999. `monthIndex` is 0 to 11 and, like the other fields, may overflow.
 */
export const utcFullYear = (
    year: number,
    monthIndex: number,
    day: number,
    hour = 0,
    minute = 0,
    second = 0,
    millisecond = 0,
): number => {
    if (year < 0 || year >= 100) {
        return Date.UTC(year, monthIndex, day, hour, minute, second, millisecond)
    }
    const date = new Date(0)
    date.setUTCFullYear(year, monthIndex, day)
    date.setUTCHours(hour, minute, second, millisecond)
    return date.getTime()
}

const digit = (value: string, index: number): number => {
    const code = value.charCodeAt(index) - 48
    return code >= 0 && code <= 9 ? code : -100
}

const twoDigits = (value: string, index: number): number =>
    digit(value, index) * 10 + digit(value, index + 1)

/** Whether `value` is exactly what `toISOString()` returns for a four-digit year. */
export const isNormalizedUtcIso = (value: string): boolean => {
    if (
        value.length !== 24 ||
        value.charCodeAt(4) !== 45 ||
        value.charCodeAt(7) !== 45 ||
        value.charCodeAt(10) !== 84 ||
        value.charCodeAt(13) !== 58 ||
        value.charCodeAt(16) !== 58 ||
        value.charCodeAt(19) !== 46 ||
        value.charCodeAt(23) !== 90 ||
        digit(value, 20) < 0 ||
        digit(value, 21) < 0 ||
        digit(value, 22) < 0
    ) {
        return false
    }
    const century = twoDigits(value, 0)
    const yearOfCentury = twoDigits(value, 2)
    const hour = twoDigits(value, 11)
    const minute = twoDigits(value, 14)
    const second = twoDigits(value, 17)
    return (
        century >= 0 &&
        yearOfCentury >= 0 &&
        hour >= 0 &&
        hour <= 23 &&
        minute >= 0 &&
        minute <= 59 &&
        second >= 0 &&
        second <= 59 &&
        isValidCalendarDate(century * 100 + yearOfCentury, twoDigits(value, 5), twoDigits(value, 8))
    )
}

/**
 * Parse an RFC 3339 timestamp with an explicit offset to epoch milliseconds. A date that does not
 * exist, such as `2025-02-29`, is rejected instead of rolling over to the next month.
 */
export const parseTimestamp = (value: unknown): number | undefined => {
    if (typeof value !== 'string') return undefined
    if (isNormalizedUtcIso(value)) return Date.parse(value)
    const match = timestampPattern.exec(value)
    if (!match || !isValidCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]))) {
        return undefined
    }
    const time = Date.parse(value)
    return Number.isFinite(time) ? time : undefined
}

export const normalizeTimestamp = (value: unknown, name: string): string => {
    if (typeof value === 'string' && isNormalizedUtcIso(value) && value >= minimumIso) return value
    const time = parseTimestamp(value)
    if (time === undefined || time < minimumTime || time > maximumTime) {
        throw invalidQuery(`${name} must be an RFC 3339 timestamp with an offset`)
    }
    return new Date(time).toISOString()
}

/** Whether an instant can be written as a four-digit-year timestamp. */
export const isRepresentableTime = (time: number): boolean =>
    time >= minimumTime && time <= maximumTime

export const normalizeTimeRange = (range: TimeRange): TimeRange => {
    const value: unknown = range
    const from =
        typeof value === 'object' && value !== null ? parseTimestamp(range.from) : undefined
    const to = from === undefined ? undefined : parseTimestamp(range.to)
    if (
        from === undefined ||
        to === undefined ||
        from >= to ||
        !isRepresentableTime(from) ||
        !isRepresentableTime(to)
    ) {
        throw invalidQuery(
            'Time must contain RFC 3339 from and to timestamps with offsets and from before to',
        )
    }
    return { from: new Date(from).toISOString(), to: new Date(to).toISOString() }
}
