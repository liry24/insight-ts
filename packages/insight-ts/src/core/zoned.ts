/** Calendar arithmetic in an IANA time zone with `Intl`, for bucket and partition boundaries. */

import type { Grain } from './schema.ts'

export type CalendarUnit = 'day' | 'hour' | 'month'

interface WallTime {
    day: number
    hour: number
    minute: number
    month: number
    second: number
    year: number
}

const formatters = new Map<string, Intl.DateTimeFormat>()

const formatter = (timeZone: string): Intl.DateTimeFormat => {
    let value = formatters.get(timeZone)
    if (!value) {
        value = new Intl.DateTimeFormat('sv-SE', {
            day: '2-digit',
            hour: '2-digit',
            hourCycle: 'h23',
            minute: '2-digit',
            month: '2-digit',
            second: '2-digit',
            timeZone,
            year: 'numeric',
        })
        formatters.set(timeZone, value)
    }
    return value
}

export const isTimeZone = (timeZone: string): boolean => {
    if (timeZone === 'UTC') return true
    try {
        formatter(timeZone)
        return true
    } catch {
        return false
    }
}

export const formatZonedDate = (time: number, timeZone: string): string => {
    if (timeZone === 'UTC') return new Date(time).toISOString().slice(0, 10)
    const text = formatter(timeZone).format(time)
    if (text.length === 19) return text.slice(0, 10)
    const space = text.indexOf(' ')
    return (space === -1 ? text : text.slice(0, space)).padStart(10, '0')
}

export const wallTime = (time: number, timeZone: string): WallTime => {
    const text = formatter(timeZone).format(time)
    if (text.length === 19) {
        return {
            day: Number(text.slice(8, 10)),
            hour: Number(text.slice(11, 13)),
            minute: Number(text.slice(14, 16)),
            month: Number(text.slice(5, 7)),
            second: Number(text.slice(17, 19)),
            year: Number(text.slice(0, 4)),
        }
    }
    const [year, month, day, hour, minute, second] = text.split(/[-: ]/).map(Number)
    return {
        day: day ?? 1,
        hour: hour ?? 0,
        minute: minute ?? 0,
        month: month ?? 1,
        second: second ?? 0,
        year: year ?? 1970,
    }
}

const utc = (wall: WallTime): number =>
    Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second)

/** The instant of a wall-clock time. Nonexistent local times resolve to a nearby instant. */
export const zonedTime = (wall: WallTime, timeZone: string): number => {
    const desired = utc(wall)
    if (timeZone === 'UTC') return desired
    let instant = desired
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const adjustment = desired - utc(wallTime(instant, timeZone))
        if (adjustment === 0) break
        instant += adjustment
    }
    return instant
}

/** The start of the calendar unit that contains `time`. */
export const floorZoned = (time: number, unit: CalendarUnit, timeZone: string): number => {
    if (timeZone === 'UTC') {
        if (unit === 'hour') return Math.floor(time / 3_600_000) * 3_600_000
        if (unit === 'day') return Math.floor(time / 86_400_000) * 86_400_000
        const date = new Date(time)
        return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)
    }
    const wall = wallTime(time, timeZone)
    return zonedTime(
        {
            day: unit === 'month' ? 1 : wall.day,
            hour: unit === 'hour' ? wall.hour : 0,
            minute: 0,
            month: wall.month,
            second: 0,
            year: wall.year,
        },
        timeZone,
    )
}

/** The start of the calendar unit after the one that starts at `start`. */
export const nextZoned = (start: number, unit: CalendarUnit, timeZone: string): number => {
    if (unit === 'hour') return start + 3_600_000
    if (timeZone === 'UTC') {
        if (unit === 'day') return start + 86_400_000
        const date = new Date(start)
        return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)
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
    )
}

/** The start of the query bucket that contains `time`. Weeks start on Monday. */
export const floorGrain = (time: number, grain: Grain, timeZone: string): number => {
    if (grain === 'minute') return Math.floor(time / 60_000) * 60_000
    if (grain === 'hour' || grain === 'day' || grain === 'month') {
        return floorZoned(time, grain, timeZone)
    }
    const wall = wallTime(time, timeZone)
    if (grain === 'year') {
        return zonedTime(
            { day: 1, hour: 0, minute: 0, month: 1, second: 0, year: wall.year },
            timeZone,
        )
    }
    const weekday = new Date(Date.UTC(wall.year, wall.month - 1, wall.day)).getUTCDay()
    return zonedTime(
        {
            day: wall.day - ((weekday + 6) % 7),
            hour: 0,
            minute: 0,
            month: wall.month,
            second: 0,
            year: wall.year,
        },
        timeZone,
    )
}

/** The start of the bucket after the one that starts at `start`. */
export const nextGrain = (start: number, grain: Grain, timeZone: string): number => {
    if (grain === 'minute') return start + 60_000
    if (grain === 'hour' || grain === 'day' || grain === 'month') {
        return nextZoned(start, grain, timeZone)
    }
    return shiftDays(start, grain === 'week' ? 7 : 0, grain === 'year' ? 1 : 0, timeZone)
}

/** The same wall-clock time `days` days and `years` years later, in `timeZone`. */
export const shiftDays = (time: number, days: number, years: number, timeZone: string): number => {
    const wall = wallTime(time, timeZone)
    return zonedTime({ ...wall, day: wall.day + days, year: wall.year + years }, timeZone)
}

export const isZonedBoundary = (time: number, unit: CalendarUnit, timeZone: string): boolean => {
    if (timeZone === 'UTC') {
        if (unit === 'hour') return time % 3_600_000 === 0
        if (unit === 'day') return time % 86_400_000 === 0
        return time % 86_400_000 === 0 && new Date(time).getUTCDate() === 1
    }
    if (time % 1000 !== 0) return false
    const wall = wallTime(time, timeZone)
    if (
        wall.second !== 0 ||
        wall.minute !== 0 ||
        (unit !== 'hour' && (wall.hour !== 0 || (unit === 'month' && wall.day !== 1)))
    ) {
        return false
    }
    return floorZoned(time, unit, timeZone) === time
}
