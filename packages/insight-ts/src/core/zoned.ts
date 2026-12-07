/** Calendar arithmetic in an IANA time zone with `Intl`, for bucket and partition boundaries. */

import type { Grain } from './schema.ts'
import { dayMs, hourMs, minuteMs, utcFullYear } from './time.ts'

export type CalendarUnit = 'day' | 'hour' | 'month'

export interface WallTime {
    readonly day: number
    readonly hour: number
    readonly minute: number
    readonly month: number
    readonly second: number
    readonly year: number
}

interface ZoneFormatter {
    readonly format: (time: number) => string
    /** The canonical zone name the formatter resolved. */
    readonly zone: string
}

/** Formatters by the zone name callers passed, bounded so arbitrary names cannot grow it. */
const formatters = new Map<string, ZoneFormatter>()
const maximumFormatters = 256

const formatter = (timeZone: string): ZoneFormatter => {
    let value = formatters.get(timeZone)
    if (value) return value
    const created = new Intl.DateTimeFormat('sv-SE', {
        day: '2-digit',
        hour: '2-digit',
        hourCycle: 'h23',
        minute: '2-digit',
        month: '2-digit',
        second: '2-digit',
        timeZone,
        year: 'numeric',
    })
    const zone = created.resolvedOptions().timeZone
    // Aliases and spellings of one zone share its formatter.
    value = formatters.get(zone) ?? { format: (time) => created.format(time), zone }
    while (formatters.size >= maximumFormatters - 1) {
        formatters.delete(formatters.keys().next().value!)
    }
    formatters.set(zone, value)
    formatters.set(timeZone, value)
    return value
}

const utcAliases = /^(?:(?:etc\/)?(?:utc|uct|gmt|universal|zulu|greenwich)(?:[+-]?0)?|[+-]00:00)$/i

/**
 * The canonical name of an IANA time zone, or `undefined` when the runtime does not know it. Every
 * name of Coordinated Universal Time, such as `Etc/UTC` or `utc`, becomes `UTC`.
 */
export const normalizeTimeZone = (timeZone: string): string | undefined => {
    if (typeof timeZone !== 'string' || timeZone.length === 0) return undefined
    if (timeZone === 'UTC') return 'UTC'
    let zone: string
    try {
        zone = formatter(timeZone).zone
    } catch {
        return undefined
    }
    return utcAliases.test(zone) ? 'UTC' : zone
}

export const isTimeZone = (timeZone: string): boolean => normalizeTimeZone(timeZone) !== undefined

const remainder = (value: number, divisor: number): number =>
    ((value % divisor) + divisor) % divisor

const twoDigits = (text: string, index: number): number =>
    (text.charCodeAt(index) - 48) * 10 + text.charCodeAt(index + 1) - 48

let memoTime = Number.NaN
let memoZone = ''
let memoWall: WallTime | undefined

/** The wall-clock time of `time` in `timeZone`, to the second. */
export const wallTime = (time: number, timeZone: string): WallTime => {
    if (time === memoTime && timeZone === memoZone) return memoWall!
    const text = formatter(timeZone).format(time)
    let wall: WallTime
    if (text.length === 19) {
        // `YYYY-MM-DD HH:MM:SS`, read without allocating substrings.
        wall = {
            day: twoDigits(text, 8),
            hour: twoDigits(text, 11),
            minute: twoDigits(text, 14),
            month: twoDigits(text, 5),
            second: twoDigits(text, 17),
            year: twoDigits(text, 0) * 100 + twoDigits(text, 2),
        }
    } else {
        const [year, month, day, hour, minute, second] = text.split(/[-: ]/).map(Number)
        wall = {
            day: day ?? 1,
            hour: hour ?? 0,
            minute: minute ?? 0,
            month: month ?? 1,
            second: second ?? 0,
            year: year ?? 1970,
        }
    }
    memoTime = time
    memoZone = timeZone
    memoWall = wall
    return wall
}

export const formatZonedDate = (time: number, timeZone: string): string => {
    if (timeZone === 'UTC') return new Date(time).toISOString().slice(0, 10)
    const wall = wallTime(time, timeZone)
    return `${String(wall.year).padStart(4, '0')}-${String(wall.month).padStart(2, '0')}-${String(wall.day).padStart(2, '0')}`
}

const utc = (wall: WallTime): number =>
    utcFullYear(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second)

/** The offset of `timeZone` from UTC at `instant`, in milliseconds. */
const offsetAt = (instant: number, timeZone: string): number => {
    const second = instant - remainder(instant, 1000)
    return utc(wallTime(second, timeZone)) - second
}

/** Longer than any offset change, so an earlier occurrence of a repeated wall time is in range. */
const maximumShift = 3 * hourMs

/**
 * The instant of a wall-clock time, resolved like Temporal's `compatible` disambiguation: a time
 * that repeats after a backward transition resolves to its earlier instant, and a time skipped by a
 * forward transition resolves forward, to the instant the same distance after the transition. A
 * day that starts in a transition, such as a midnight spring-forward, starts at the first valid
 * wall time. `hint`, an instant near the result, saves an `Intl` call when the offset there holds.
 */
export const zonedTime = (wall: WallTime, timeZone: string, hint?: number): number => {
    const desired = utc(wall)
    if (timeZone === 'UTC') return desired
    const guess = offsetAt(hint ?? desired, timeZone)
    let instant = desired - guess
    let offset = offsetAt(instant, timeZone)
    if (offset !== guess) {
        const retry = desired - offset
        const retryOffset = offsetAt(retry, timeZone)
        if (retryOffset !== offset) {
            // Skipped by a forward transition: the offset before the transition places the time
            // after it.
            return desired - Math.min(offset, retryOffset)
        }
        instant = retry
    }
    const earlierOffset = offsetAt(instant - maximumShift, timeZone)
    if (earlierOffset > offset) {
        const earlier = desired - earlierOffset
        if (earlier < instant && offsetAt(earlier, timeZone) === earlierOffset) return earlier
    }
    return instant
}

/**
 * The start of the calendar unit that contains `time`; never after `time`. An hour starts where
 * the wall clock shows a whole hour, so a repeated hour forms two buckets and a 30-minute
 * transition lengthens one.
 */
export const floorZoned = (time: number, unit: CalendarUnit, timeZone: string): number => {
    if (timeZone === 'UTC') {
        if (unit === 'hour') return time - remainder(time, hourMs)
        if (unit === 'day') return time - remainder(time, dayMs)
        const date = new Date(time)
        return utcFullYear(date.getUTCFullYear(), date.getUTCMonth(), 1)
    }
    const wall = wallTime(time, timeZone)
    if (unit === 'hour') {
        let start = time - (wall.minute * minuteMs + wall.second * 1000 + remainder(time, 1000))
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const startWall = wallTime(start, timeZone)
            if (startWall.minute === 0 && startWall.second === 0) break
            // A transition between the hour and `time` shifted the wall clock.
            start -= startWall.minute * minuteMs + startWall.second * 1000
        }
        return start
    }
    return zonedTime(
        {
            day: unit === 'month' ? 1 : wall.day,
            hour: 0,
            minute: 0,
            month: wall.month,
            second: 0,
            year: wall.year,
        },
        timeZone,
        time,
    )
}

/** The start of the calendar unit after the one that starts at `start`. */
export const nextZoned = (start: number, unit: CalendarUnit, timeZone: string): number => {
    if (timeZone === 'UTC') {
        if (unit === 'hour') return start + hourMs
        if (unit === 'day') return start + dayMs
        const date = new Date(start)
        return utcFullYear(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)
    }
    if (unit === 'hour') {
        const next = start + hourMs
        const wall = wallTime(next, timeZone)
        if (wall.minute === 0 && wall.second === 0) return next
        // A sub-hour forward shift may pass a whole hour inside `start + 1h`; land on it if so.
        const floored = floorZoned(next, 'hour', timeZone)
        if (floored > start) return floored
        return next + (60 - wall.minute) * minuteMs - wall.second * 1000
    }
    const wall = wallTime(start, timeZone)
    return zonedTime(
        {
            day: unit === 'day' ? wall.day + 1 : 1,
            hour: 0,
            minute: 0,
            month: unit === 'month' ? wall.month + 1 : wall.month,
            second: 0,
            year: wall.year,
        },
        timeZone,
        start + (unit === 'day' ? dayMs : 31 * dayMs),
    )
}

/** The start of the query bucket that contains `time`. Weeks start on Monday. */
export const floorGrain = (time: number, grain: Grain, timeZone: string): number => {
    if (grain === 'minute') return time - remainder(time, minuteMs)
    if (grain === 'hour' || grain === 'day' || grain === 'month') {
        return floorZoned(time, grain, timeZone)
    }
    if (timeZone === 'UTC') {
        const date = new Date(time - remainder(time, dayMs))
        if (grain === 'year') return utcFullYear(date.getUTCFullYear(), 0, 1)
        return date.getTime() - ((date.getUTCDay() + 6) % 7) * dayMs
    }
    const wall = wallTime(time, timeZone)
    if (grain === 'year') {
        return zonedTime(
            { day: 1, hour: 0, minute: 0, month: 1, second: 0, year: wall.year },
            timeZone,
            time,
        )
    }
    const weekday = new Date(utcFullYear(wall.year, wall.month - 1, wall.day)).getUTCDay()
    const back = (weekday + 6) % 7
    return zonedTime(
        {
            day: wall.day - back,
            hour: 0,
            minute: 0,
            month: wall.month,
            second: 0,
            year: wall.year,
        },
        timeZone,
        time - back * dayMs,
    )
}

/** The start of the bucket after the one that starts at `start`. */
export const nextGrain = (start: number, grain: Grain, timeZone: string): number => {
    if (grain === 'minute') return start + minuteMs
    if (grain === 'hour' || grain === 'day' || grain === 'month') {
        return nextZoned(start, grain, timeZone)
    }
    if (timeZone === 'UTC' && grain === 'week') return start + 7 * dayMs
    const wall = wallTime(start, timeZone)
    return zonedTime(
        {
            day: grain === 'week' ? wall.day + 7 : 1,
            hour: 0,
            minute: 0,
            month: grain === 'year' ? 1 : wall.month,
            second: 0,
            year: grain === 'year' ? wall.year + 1 : wall.year,
        },
        timeZone,
        start + (grain === 'week' ? 7 * dayMs : 365 * dayMs),
    )
}

/** The same wall-clock time `days` days and `years` years later, in `timeZone`. */
export const shiftDays = (time: number, days: number, years: number, timeZone: string): number => {
    if (timeZone === 'UTC' && years === 0) return time + days * dayMs
    const wall = wallTime(time, timeZone)
    return (
        zonedTime(
            { ...wall, day: wall.day + days, year: wall.year + years },
            timeZone,
            time + days * dayMs + years * 365 * dayMs,
        ) + remainder(time, 1000)
    )
}

/** The same wall-clock time `months` months later, in `timeZone`; a missing day clamps to the month's last. */
export const shiftMonths = (time: number, months: number, timeZone: string): number => {
    const wall = wallTime(time, timeZone)
    const target = wall.month - 1 + months
    const year = wall.year + Math.floor(target / 12)
    const month = remainder(target, 12) + 1
    const lastDay = new Date(utcFullYear(year, month, 0)).getUTCDate()
    return (
        zonedTime(
            { ...wall, day: Math.min(wall.day, lastDay), month, year },
            timeZone,
            time + months * 30 * dayMs,
        ) + remainder(time, 1000)
    )
}

/** Whether `time` starts a calendar unit in `timeZone`. */
export const isZonedBoundary = (time: number, unit: CalendarUnit, timeZone: string): boolean =>
    floorZoned(time, unit, timeZone) === time
