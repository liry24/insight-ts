/*
Time parsing and zoned calendar arithmetic own RFC 3339 validation and wall-clock bucket math.
Every public timestamp keeps explicit offsets, years 0..99 avoid 1900 rollover, and zoned
buckets follow the IANA wall clock across DST transitions and month-end clamps.

```ts
normalizeTimestamp('0050-06-15T00:00:00+01:00', 'from') // → '0050-06-14T23:00:00.000Z'
normalizeTimestamp('2025-02-29T00:00:00Z', 'from') // → throws INSIGHT_Q2001
floorZoned(Date.parse('2024-03-31T09:00:00Z'), 'day', 'Asia/Beirut') // → 2024-03-30T22:00:00.000Z (23h day)
shiftMonths(Date.parse('2026-05-31T00:00:00Z'), -3, 'UTC') // → 2026-02-28T00:00:00.000Z
```

A naive implementation uses `Date.UTC` (which maps year 50 to 1950), rolls invalid calendar
dates like `2025-02-29` into March, or steps zoned days by fixed 86,400,000 ms increments.

The mechanism pairs a civil-day Gregorian epoch calculator (`time`) with an independent
`Intl.DateTimeFormat` part inspector and compatible-disambiguation resolver (`zoned`).

Laws:
- For every timestamp or range input, `parseTimestamp`, `normalizeTimestamp`, `normalizeTimeRange`,
  `isNormalizedUtcIso`, `isValidCalendarDate`, `isRepresentableTime`, and `utcFullYear` match
  strict Gregorian civil arithmetic in `0000..9999`, reject non-existent dates or missing offsets
  with `INSIGHT_Q2001`, and never roll years 0..99 into 1900..1999.
- For every IANA zone, grain, instant, and shift, `normalizeTimeZone`, `wallTime`,
  `formatZonedDate`, `zonedTime`, `floorZoned`, `nextZoned`, `floorGrain`, `nextGrain`,
  `isZonedBoundary`, `shiftDays`, and `shiftMonths` follow exact wall-clock boundaries, keep both
  repeated fall-back hours, skip spring-forward gaps compatibly, start weeks on Monday, and clamp
  missing month-end days.

How the oracle knows: civil days from epoch use Howard Hinnant's integer algorithm instead of
`Date.UTC`; zoned expectations inspect wall parts via `en-US` `formatToParts` and binary/local
minute probing without sharing `sv-SE` memoization or `sv-SE` string parsing.

Limits: IANA transitions reflect the host ICU database; proleptic years before 1900 use ICU
local mean time offsets when querying non-UTC zones.
*/

import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import { type Arbitrary, boolean, constantFrom, integer, oneof, record, string } from 'fast-check'

import { isInsightError } from '../src/core/errors.ts'
import type { Grain } from '../src/core/schema.ts'
import {
    dayMs,
    grainOrder,
    hourMs,
    isNormalizedUtcIso,
    isRepresentableTime,
    isValidCalendarDate,
    maximumTime,
    minimumTime,
    minuteMs,
    normalizeTimeRange,
    normalizeTimestamp,
    parseTimestamp,
    utcFullYear,
    weekMs,
} from '../src/core/time.ts'
import {
    floorGrain,
    floorZoned,
    formatZonedDate,
    isTimeZone,
    isZonedBoundary,
    nextGrain,
    nextZoned,
    normalizeTimeZone,
    shiftDays,
    shiftMonths,
    wallTime,
    zonedTime,
    type CalendarUnit,
    type WallTime,
} from '../src/core/zoned.ts'

const timeAuthority = 'docs/architecture.md § Query planning, time, and fidelity'

const errorCodeOf = (error: unknown): string | undefined =>
    isInsightError(error) ? error.code : undefined

const captureError = (
    fn: () => unknown,
): { code?: string; errorName?: string; ok: boolean; value?: unknown } => {
    try {
        return { ok: true, value: fn() }
    } catch (error) {
        const code = errorCodeOf(error)
        if (code !== undefined) return { code, ok: false }
        return { errorName: error instanceof Error ? error.name : 'non-error', ok: false }
    }
}

/** Independent civil-to-days count (Howard Hinnant), supporting negative/proleptic years cleanly. */
const daysFromCivil = (year: number, month: number, day: number): number => {
    const adjustedYear = year - (month <= 2 ? 1 : 0)
    const era = Math.floor(adjustedYear / 400)
    const yearOfEra = adjustedYear - era * 400
    const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1
    const dayOfEra =
        yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear
    return era * 146_097 + dayOfEra - 719_468
}

const modelIsLeapYear = (year: number): boolean =>
    year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)

const modelMonthLength = (year: number, month: number): number => {
    if (month === 2) return modelIsLeapYear(year) ? 29 : 28
    return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31
}

const modelIsValidCalendarDate = (year: unknown, month: unknown, day: unknown): boolean =>
    typeof year === 'number' &&
    typeof month === 'number' &&
    typeof day === 'number' &&
    Number.isInteger(year) &&
    Number.isInteger(month) &&
    Number.isInteger(day) &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= modelMonthLength(year, month)

const modelUtcEpoch = (
    year: number,
    monthIndex: number,
    day: number,
    hour = 0,
    minute = 0,
    second = 0,
    millisecond = 0,
): number => {
    // Convert overflowing monthIndex using exact floor division, then civil day count.
    const totalMonths = year * 12 + monthIndex
    const normalizedYear = Math.floor(totalMonths / 12)
    const normalizedMonth = totalMonths - normalizedYear * 12 + 1
    const baseDays = daysFromCivil(normalizedYear, normalizedMonth, 1) + (day - 1)
    return baseDays * dayMs + hour * hourMs + minute * minuteMs + second * 1000 + millisecond
}

const pad = (value: number, width: number): string => String(value).padStart(width, '0')

const modelFormatIso = (epochMs: number): string => {
    // Civil-from-days inverse of daysFromCivil.
    const days = Math.floor(epochMs / dayMs)
    const remMs = epochMs - days * dayMs
    const z = days + 719_468
    const era = Math.floor(z / 146_097)
    const doe = z - era * 146_097
    const yoe = Math.floor(
        (doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
    )
    const y = yoe + era * 400
    const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100))
    const mp = Math.floor((5 * doy + 2) / 153)
    const day = doy - Math.floor((153 * mp + 2) / 5) + 1
    const month = mp + (mp < 10 ? 3 : -9)
    const year = y + (month <= 2 ? 1 : 0)
    const hour = Math.floor(remMs / hourMs)
    const minute = Math.floor((remMs - hour * hourMs) / minuteMs)
    const second = Math.floor((remMs - hour * hourMs - minute * minuteMs) / 1000)
    const ms = remMs % 1000
    return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}T${pad(hour, 2)}:${pad(minute, 2)}:${pad(second, 2)}.${pad(ms, 3)}Z`
}

const modelParseTimestamp = (input: unknown): number | undefined => {
    if (typeof input !== 'string') return undefined
    const match =
        /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|z|([+-])(\d{2}):(\d{2}))$/.exec(
            input,
        )
    if (!match) return undefined
    const year = Number(match[1])
    const month = Number(match[2])
    const day = Number(match[3])
    const hour = Number(match[4])
    const minute = Number(match[5])
    const second = Number(match[6])
    if (!modelIsValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
        return undefined
    }
    const frac = match[7] ?? ''
    const ms = frac.length === 0 ? 0 : Number(frac.slice(0, 3).padEnd(3, '0'))
    let offsetMs = 0
    if (match[8] !== 'Z' && match[8] !== 'z') {
        const offsetHours = Number(match[10])
        const offsetMinutes = Number(match[11])
        if (offsetHours > 23 || offsetMinutes > 59) return undefined
        const sign = match[9] === '+' ? 1 : -1
        offsetMs = sign * (offsetHours * hourMs + offsetMinutes * minuteMs)
    }
    return modelUtcEpoch(year, month - 1, day, hour, minute, second, ms) - offsetMs
}

const modelIsNormalizedUtcIso = (input: string): boolean => {
    if (input.length !== 24 || !input.endsWith('Z') || input[10] !== 'T' || input[19] !== '.') {
        return false
    }
    const parsed = modelParseTimestamp(input)
    return parsed !== undefined && modelFormatIso(parsed) === input
}

const modelMinTime = modelUtcEpoch(1, 0, 2, 0, 0, 0, 0)
const modelMaxTime = modelUtcEpoch(9999, 11, 31, 23, 59, 59, 999)

const modelRepresentable = (ms: number): boolean => ms >= modelMinTime && ms <= modelMaxTime

const modelNormalizeTimestamp = (
    input: unknown,
): { code?: string; ok: boolean; value?: string } => {
    const parsed = modelParseTimestamp(input)
    if (parsed === undefined || !modelRepresentable(parsed)) {
        return { code: 'INSIGHT_Q2001', ok: false }
    }
    return { ok: true, value: modelFormatIso(parsed) }
}

const modelNormalizeRange = (
    fromInput: unknown,
    toInput: unknown,
    asObject: boolean,
): { code?: string; ok: boolean; value?: { from: string; to: string } } => {
    if (!asObject) return { code: 'INSIGHT_Q2001', ok: false }
    const from = modelParseTimestamp(fromInput)
    const to = modelParseTimestamp(toInput)
    if (
        from === undefined ||
        to === undefined ||
        from >= to ||
        !modelRepresentable(from) ||
        !modelRepresentable(to)
    ) {
        return { code: 'INSIGHT_Q2001', ok: false }
    }
    return { ok: true, value: { from: modelFormatIso(from), to: modelFormatIso(to) } }
}

type TimestampHistory = {
    readonly asObject: boolean
    readonly day: number
    readonly from: unknown
    readonly fracDigits: string
    readonly hour: number
    readonly minute: number
    readonly month: number
    readonly offsetSign: 'none' | 'Z' | 'z' | '+' | '-'
    readonly offsetHours: number
    readonly offsetMinutes: number
    readonly second: number
    readonly to: unknown
    readonly year: number
}

const tsYearArb = oneof(
    integer({ max: 100, min: 0 }),
    constantFrom(100, 1900, 2000, 2024, 2025, 2026, 9999),
)

const tsStringCandidateArb: Arbitrary<unknown> = oneof(
    constantFrom(
        '2025-02-29T00:00:00Z',
        '2024-02-29T00:00:00Z',
        '1900-02-29T00:00:00Z',
        '2000-02-29T00:00:00Z',
        '0050-06-15T00:00:00+01:00',
        '0001-01-02T00:00:00Z',
        '0001-01-02T00:00:00.000Z',
        '0001-01-02T00:59:59+01:00',
        '0001-01-01T23:59:59.999Z',
        '0000-01-01T00:00:00+01:00',
        '0000-01-01T00:00:00Z',
        '0000-01-01T00:00:00.000Z',
        '9999-12-31T23:59:59-01:00',
        '9999-12-31T23:59:59.999+00:00',
        '2026-08-01',
        '2026-08-01T00:00:00',
        '2026-08-01T24:00:00Z',
        '2026-08-01T00:60:00Z',
        '2026-08-01T00:00:60Z',
        '2026-08-01T23:59:59.999Z',
        '2026-08-01T00:00:00.123456789z',
        '2026-08-01T00:00:00./00Z',
        '2026-08-01T00:00:00.a00Z',
        '2026-08-01T00:00:00.0a0Z',
        '2026-08-01T00:00:00.00aZ',
        'a026-08-01T00:00:00.000Z',
        '20a6-08-01T00:00:00.000Z',
        '2026-08-01T00:00:00+25:00',
        '2026-08-01T00:00:00.000Z',
        'not-a-date',
    ),
    constantFrom<unknown>(12345, null),
    string({ maxLength: 30, unit: 'binary' }),
)

const timestampHistoryArb: Arbitrary<TimestampHistory> = record({
    asObject: boolean(),
    day: integer({ max: 32, min: 0 }),
    from: tsStringCandidateArb,
    fracDigits: constantFrom('', '5', '000', '123', '999', '123456'),
    hour: integer({ max: 24, min: 0 }),
    minute: integer({ max: 60, min: 0 }),
    month: integer({ max: 13, min: 0 }),
    offsetHours: integer({ max: 24, min: 0 }),
    offsetMinutes: integer({ max: 60, min: 0 }),
    offsetSign: constantFrom<'none' | 'Z' | 'z' | '+' | '-'>('none', 'Z', 'z', '+', '-'),
    second: integer({ max: 60, min: 0 }),
    to: tsStringCandidateArb,
    year: tsYearArb,
})

const buildStructuredCandidate = (h: TimestampHistory): string => {
    const suffix =
        h.offsetSign === 'none'
            ? ''
            : h.offsetSign === 'Z' || h.offsetSign === 'z'
              ? h.offsetSign
              : `${h.offsetSign}${pad(h.offsetHours, 2)}:${pad(h.offsetMinutes, 2)}`
    const frac = h.fracDigits === '' ? '' : `.${h.fracDigits}`
    return `${pad(h.year, 4)}-${pad(h.month, 2)}-${pad(h.day, 2)}T${pad(h.hour, 2)}:${pad(h.minute, 2)}:${pad(h.second, 2)}${frac}${suffix}`
}

const timestampStates = (plan: TimestampHistory): string[] => {
    const reached: string[] = []
    if (plan.year >= 0 && plan.year <= 99) reached.push('first-century')
    const structured = buildStructuredCandidate(plan)
    if (plan.month === 2 && plan.day === 29) {
        reached.push(modelIsLeapYear(plan.year) ? 'leap-feb-29' : 'non-leap-feb-29')
    }
    if (plan.offsetSign === 'none') reached.push('missing-offset')
    const parsedFrom = modelParseTimestamp(plan.from)
    const parsedTo = modelParseTimestamp(plan.to)
    if (parsedFrom !== undefined && !modelRepresentable(parsedFrom)) {
        reached.push('out-of-range-year')
    }
    if (!plan.asObject) {
        reached.push('non-object-range')
    } else if (parsedFrom !== undefined && parsedTo !== undefined) {
        reached.push(parsedFrom < parsedTo ? 'valid-range' : 'inverted-or-empty-range')
    }
    if (modelIsNormalizedUtcIso(structured)) reached.push('normalized-iso')
    return reached
}

oracleProperty({
    owns: ['src/core/time.ts'],
    id: 'rfc3339-timestamps',
    work: { ratio: 1 },
    law: {
        statement:
            'For every timestamp and range candidate, parsing and normalization preserve years 0..99, reject invalid calendar dates, missing offsets, inverted ranges, and out-of-range years with INSIGHT_Q2001, and agree with civil Gregorian epoch arithmetic.',
        authority: timeAuthority,
        limits: 'Evaluates formatted four-digit-year RFC 3339 candidates and non-string/non-object scalars.',
    },
    histories: {
        arbitrary: timestampHistoryArb,
        runs: 100,
        fixedSeeds: [42, 137],
        states: [
            'first-century',
            'leap-feb-29',
            'non-leap-feb-29',
            'missing-offset',
            'out-of-range-year',
            'non-object-range',
            'valid-range',
            'inverted-or-empty-range',
            'normalized-iso',
        ],
        fixed: [
            {
                name: 'century-boundary-and-exact-bounds',
                history: {
                    asObject: true,
                    day: 31,
                    fracDigits: '999',
                    from: '0000-01-01T00:00:00Z',
                    hour: 23,
                    minute: 59,
                    month: 12,
                    offsetHours: 0,
                    offsetMinutes: 0,
                    offsetSign: 'Z',
                    second: 59,
                    to: '9999-12-31T23:59:59.999+00:00',
                    year: 100,
                },
            },
            {
                name: 'equal-range-endpoints-and-malformed-iso-chars',
                history: {
                    asObject: true,
                    day: 1,
                    fracDigits: '',
                    from: '2026-08-01T00:00:00.a00Z',
                    hour: 0,
                    minute: 0,
                    month: 8,
                    offsetHours: 0,
                    offsetMinutes: 0,
                    offsetSign: 'Z',
                    second: 0,
                    to: '2026-08-01T00:00:00Z',
                    year: 2026,
                },
            },
        ],
        constructed: [
            {
                name: 'first-century-with-offset',
                enters: ['first-century'],
                build: (base): TimestampHistory => ({
                    ...base,
                    day: 15,
                    from: '0050-06-15T00:00:00+01:00',
                    month: 6,
                    offsetSign: '+',
                    offsetHours: 1,
                    offsetMinutes: 0,
                    year: 50,
                }),
            },
            {
                name: 'leap-feb-29',
                enters: ['leap-feb-29', 'normalized-iso'],
                build: (base): TimestampHistory => ({
                    ...base,
                    day: 29,
                    fracDigits: '000',
                    hour: 0,
                    minute: 0,
                    month: 2,
                    offsetSign: 'Z',
                    second: 0,
                    year: 2024,
                }),
            },
            {
                name: 'non-leap-feb-29-rollover',
                enters: ['non-leap-feb-29'],
                build: (base): TimestampHistory => ({
                    ...base,
                    day: 29,
                    month: 2,
                    offsetSign: 'Z',
                    year: 2025,
                }),
            },
            {
                name: 'missing-offset-and-invalid-range',
                enters: ['missing-offset', 'non-object-range'],
                build: (base): TimestampHistory => ({
                    ...base,
                    asObject: false,
                    offsetSign: 'none',
                }),
            },
            {
                name: 'boundary-overflow',
                enters: ['out-of-range-year'],
                build: (base): TimestampHistory => ({
                    ...base,
                    asObject: true,
                    from: '9999-12-31T23:59:59-01:00',
                    to: '2026-08-02T00:00:00Z',
                }),
            },
            {
                name: 'valid-range',
                enters: ['valid-range'],
                build: (base): TimestampHistory => ({
                    ...base,
                    asObject: true,
                    from: '2026-08-01T00:00:00.123456789z',
                    to: '2026-08-02T00:00:00.000Z',
                }),
            },
            {
                name: 'inverted-range',
                enters: ['inverted-or-empty-range'],
                build: (base): TimestampHistory => ({
                    ...base,
                    asObject: true,
                    from: '2026-08-02T00:00:00Z',
                    to: '2026-08-01T00:00:00Z',
                }),
            },
        ],
    },
    model: (plan) => {
        const structured = buildStructuredCandidate(plan)
        return {
            calendarEdgeCases: {
                floatDay: false,
                floatMonth: false,
                floatYear: false,
                monthHigh: false,
                monthLow: false,
            },
            constants: {
                dayMs: 86_400_000,
                grainOrder: ['minute', 'hour', 'day', 'week', 'month', 'year'],
                hourMs: 3_600_000,
                max: modelMaxTime,
                min: modelMinTime,
                minuteMs: 60_000,
                weekMs: 604_800_000,
            },
            fromNorm: modelNormalizeTimestamp(plan.from),
            fromParsed: { ok: true, value: modelParseTimestamp(plan.from) },
            isoEdgeStrings: {
                badCenturyChar: false,
                badFractionDigit0: false,
                badFractionDigit1: false,
                badFractionDigit2: false,
                badFractionSlash: false,
                badYearChar: false,
                exactMaxDay: true,
                exactMinYear: true,
            },
            isoStructured: { ok: true, value: modelIsNormalizedUtcIso(structured) },
            maxBoundaryNorm: modelNormalizeTimestamp('9999-12-31T23:59:59.999+00:00'),
            minBoundaryNorm: modelNormalizeTimestamp('0001-01-02T00:00:00Z'),
            rangeEqualNorm: modelNormalizeRange(
                '2026-08-01T00:00:00Z',
                '2026-08-01T00:00:00Z',
                true,
            ),
            rangeNorm: modelNormalizeRange(plan.from, plan.to, plan.asObject),
            representable: {
                afterMax: false,
                beforeMin: false,
                max: true,
                min: true,
            },
            structuredNorm: modelNormalizeTimestamp(structured),
            structuredParsed: { ok: true, value: modelParseTimestamp(structured) },
            utcYear100: modelUtcEpoch(100, 0, 1, 0, 0, 0, 0),
            utcYearPreserved: {
                ok: true,
                value: modelUtcEpoch(
                    plan.year,
                    plan.month - 1,
                    plan.day,
                    plan.hour,
                    plan.minute,
                    plan.second,
                    Number((plan.fracDigits || '0').slice(0, 3).padEnd(3, '0')),
                ),
            },
            validCalendar: {
                ok: true,
                value: modelIsValidCalendarDate(plan.year, plan.month, plan.day),
            },
        }
    },
    driver: (plan, observe) => {
        const structured = buildStructuredCandidate(plan)
        observe('constants', {
            dayMs,
            grainOrder: [...grainOrder],
            hourMs,
            max: maximumTime,
            min: minimumTime,
            minuteMs,
            weekMs,
        })
        observe('calendarEdgeCases', {
            floatDay: isValidCalendarDate(2024, 2, 1.5),
            floatMonth: isValidCalendarDate(2024, 2.5, 1),
            floatYear: isValidCalendarDate(2024.5, 2, 1),
            monthHigh: isValidCalendarDate(2024, 13, 15),
            monthLow: isValidCalendarDate(2024, 0, 15),
        })
        observe(
            'validCalendar',
            captureError(() => isValidCalendarDate(plan.year, plan.month, plan.day)),
        )
        observe('utcYear100', utcFullYear(100, 0, 1, 0, 0, 0, 0))
        observe(
            'utcYearPreserved',
            captureError(() =>
                utcFullYear(
                    plan.year,
                    plan.month - 1,
                    plan.day,
                    plan.hour,
                    plan.minute,
                    plan.second,
                    Number((plan.fracDigits || '0').slice(0, 3).padEnd(3, '0')),
                ),
            ),
        )
        observe(
            'isoStructured',
            captureError(() => isNormalizedUtcIso(structured)),
        )
        observe('isoEdgeStrings', {
            badCenturyChar: isNormalizedUtcIso('a026-08-01T00:00:00.000Z'),
            badFractionDigit0: isNormalizedUtcIso('2026-08-01T00:00:00.a00Z'),
            badFractionDigit1: isNormalizedUtcIso('2026-08-01T00:00:00.0a0Z'),
            badFractionDigit2: isNormalizedUtcIso('2026-08-01T00:00:00.00aZ'),
            badFractionSlash: isNormalizedUtcIso('2026-08-01T00:00:00./00Z'),
            badYearChar: isNormalizedUtcIso('20a6-08-01T00:00:00.000Z'),
            exactMaxDay: isNormalizedUtcIso('2026-08-01T23:59:59.999Z'),
            exactMinYear: isNormalizedUtcIso('0000-01-01T00:00:00.000Z'),
        })
        observe(
            'structuredParsed',
            captureError(() => parseTimestamp(structured)),
        )
        observe(
            'fromParsed',
            captureError(() => parseTimestamp(plan.from)),
        )
        observe(
            'structuredNorm',
            captureError(() => normalizeTimestamp(structured, 'structured')),
        )
        observe(
            'fromNorm',
            captureError(() => normalizeTimestamp(plan.from, 'from')),
        )
        observe(
            'minBoundaryNorm',
            captureError(() => normalizeTimestamp('0001-01-02T00:00:00Z', 'min')),
        )
        observe(
            'maxBoundaryNorm',
            captureError(() => normalizeTimestamp('9999-12-31T23:59:59.999+00:00', 'max')),
        )
        observe('representable', {
            afterMax: isRepresentableTime(maximumTime + 1),
            beforeMin: isRepresentableTime(minimumTime - 1),
            max: isRepresentableTime(maximumTime),
            min: isRepresentableTime(minimumTime),
        })
        observe(
            'rangeEqualNorm',
            captureError(() =>
                normalizeTimeRange({ from: '2026-08-01T00:00:00Z', to: '2026-08-01T00:00:00Z' }),
            ),
        )
        observe(
            'rangeNorm',
            captureError(() =>
                normalizeTimeRange(
                    plan.asObject
                        ? // Runtime contract validates malformed range inputs passed as JS objects.
                          // oxlint-disable-next-line typescript/no-unsafe-type-assertion
                          ({ from: plan.from, to: plan.to } as { from: string; to: string })
                        : // oxlint-disable-next-line typescript/no-unsafe-type-assertion
                          ('not-an-object' as unknown as { from: string; to: string }),
                ),
            ),
        )
    },
    reached: (plan) => timestampStates(plan),
    check: (plan, observations: ReadonlyArray<Observation>, expected) => {
        const byCheckpoint = new Map(observations.map((obs) => [obs.checkpoint, obs.value]))
        return (
            differs(
                'constants',
                'time constants match spec',
                byCheckpoint.get('constants'),
                expected.constants,
            ) ??
            differs(
                'calendarEdgeCases',
                'Gregorian date validity matches leap rules',
                byCheckpoint.get('calendarEdgeCases'),
                expected.calendarEdgeCases,
            ) ??
            differs(
                'validCalendar',
                'Gregorian date validity matches leap rules',
                byCheckpoint.get('validCalendar'),
                expected.validCalendar,
            ) ??
            differs(
                'utcYear100',
                'utcFullYear preserves years 0..99',
                byCheckpoint.get('utcYear100'),
                expected.utcYear100,
            ) ??
            differs(
                'utcYearPreserved',
                'utcFullYear preserves years 0..99',
                byCheckpoint.get('utcYearPreserved'),
                expected.utcYearPreserved,
            ) ??
            differs(
                'isoStructured',
                'isNormalizedUtcIso matches canonical 24-char UTC ISO',
                byCheckpoint.get('isoStructured'),
                expected.isoStructured,
            ) ??
            differs(
                'isoEdgeStrings',
                'isNormalizedUtcIso matches canonical 24-char UTC ISO',
                byCheckpoint.get('isoEdgeStrings'),
                expected.isoEdgeStrings,
            ) ??
            differs(
                'structuredParsed',
                'parseTimestamp handles generated candidate cleanly',
                byCheckpoint.get('structuredParsed'),
                expected.structuredParsed,
            ) ??
            differs(
                'fromParsed',
                'parseTimestamp handles edge/arbitrary strings cleanly',
                byCheckpoint.get('fromParsed'),
                expected.fromParsed,
            ) ??
            differs(
                'structuredNorm',
                'normalizeTimestamp rejects invalid or out-of-range candidates',
                byCheckpoint.get('structuredNorm'),
                expected.structuredNorm,
            ) ??
            differs(
                'fromNorm',
                'normalizeTimestamp handles arbitrary inputs',
                byCheckpoint.get('fromNorm'),
                expected.fromNorm,
            ) ??
            differs(
                'minBoundaryNorm',
                'normalizeTimestamp accepts exact minimum boundary',
                byCheckpoint.get('minBoundaryNorm'),
                expected.minBoundaryNorm,
            ) ??
            differs(
                'maxBoundaryNorm',
                'normalizeTimestamp accepts exact maximum boundary',
                byCheckpoint.get('maxBoundaryNorm'),
                expected.maxBoundaryNorm,
            ) ??
            differs(
                'representable',
                'isRepresentableTime bounds 0001-01-02..9999',
                byCheckpoint.get('representable'),
                expected.representable,
            ) ??
            differs(
                'rangeEqualNorm',
                'normalizeTimeRange rejects equal endpoints',
                byCheckpoint.get('rangeEqualNorm'),
                expected.rangeEqualNorm,
            ) ??
            differs(
                'rangeNorm',
                `normalizeTimeRange validates [from, to) ordering (asObject=${String(plan.asObject)})`,
                byCheckpoint.get('rangeNorm'),
                expected.rangeNorm,
            ) ??
            pass
        )
    },
    calibrations: [
        {
            name: 'rejects two-digit year rollover to 1950',
            law: 'utcFullYear preserves years 0..99',
            history: { constructed: 'first-century-with-offset' },
            corrupt: (trace) =>
                trace.map((obs) => {
                    if (
                        obs.checkpoint === 'utcYearPreserved' &&
                        typeof obs.value === 'object' &&
                        obs.value !== null &&
                        'value' in obs.value &&
                        typeof obs.value.value === 'number'
                    ) {
                        return {
                            ...obs,
                            value: { ok: true, value: obs.value.value + 1900 * 365 * dayMs },
                        }
                    }
                    return obs
                }),
        },
        {
            name: 'rejects accepting 2025-02-29 rollover',
            law: 'Gregorian date validity matches leap rules',
            history: { constructed: 'non-leap-feb-29-rollover' },
            corrupt: (trace) =>
                trace.map((obs) =>
                    obs.checkpoint === 'validCalendar'
                        ? { ...obs, value: { ok: true, value: true } }
                        : obs,
                ),
        },
    ],
})

const modelUtcAliases =
    /^(?:(?:etc\/)?(?:utc|uct|gmt|universal|zulu|greenwich)(?:[+-]?0)?|[+-]00:00)$/i

const modelFormatterCache = new Map<string, Intl.DateTimeFormat>()

const modelFormatter = (zone: string): Intl.DateTimeFormat => {
    let fmt = modelFormatterCache.get(zone)
    if (!fmt) {
        fmt = new Intl.DateTimeFormat('en-US', {
            day: 'numeric',
            hour: '2-digit',
            hourCycle: 'h23',
            minute: '2-digit',
            month: 'numeric',
            second: '2-digit',
            timeZone: zone,
            year: 'numeric',
        })
        modelFormatterCache.set(zone, fmt)
    }
    return fmt
}

const modelNormalizeZone = (zone: string): string | undefined => {
    try {
        const resolved = modelFormatter(zone).resolvedOptions().timeZone
        return modelUtcAliases.test(resolved) ? 'UTC' : resolved
    } catch {
        return undefined
    }
}

/** Independent wall-clock extractor via `en-US` Intl parts. */
const modelWallTime = (instantMs: number, zone: string): WallTime => {
    const resolved = modelNormalizeZone(zone) ?? 'UTC'
    if (resolved === 'UTC') {
        const d = new Date(instantMs)
        return {
            day: d.getUTCDate(),
            hour: d.getUTCHours(),
            minute: d.getUTCMinutes(),
            month: d.getUTCMonth() + 1,
            second: d.getUTCSeconds(),
            year: d.getUTCFullYear(),
        }
    }
    const parts = modelFormatter(resolved).formatToParts(instantMs)
    const get = (type: Intl.DateTimeFormatPartTypes) =>
        Number(parts.find((part) => part.type === type)?.value ?? 0)
    return {
        day: get('day'),
        hour: get('hour'),
        minute: get('minute'),
        month: get('month'),
        second: get('second'),
        year: get('year'),
    }
}

const modelFormatZonedDate = (instantMs: number, zone: string): string => {
    const w = modelWallTime(instantMs, zone)
    return `${pad(w.year, 4)}-${pad(w.month, 2)}-${pad(w.day, 2)}`
}

const modelWeekday = (year: number, month: number, day: number): number => {
    // 1970-01-01 was Thursday (4); Sunday = 0 .. Saturday = 6.
    const days = daysFromCivil(year, month, day)
    return (((days + 4) % 7) + 7) % 7
}

const sameWall = (a: WallTime, b: WallTime): boolean =>
    a.year === b.year &&
    a.month === b.month &&
    a.day === b.day &&
    a.hour === b.hour &&
    a.minute === b.minute &&
    a.second === b.second

/** Independent compatible disambiguation by probing candidate offsets around UTC wall time. */
const modelZonedTime = (wall: WallTime, zone: string): number => {
    const resolved = modelNormalizeZone(zone) ?? 'UTC'
    const desired = modelUtcEpoch(
        wall.year,
        wall.month - 1,
        wall.day,
        wall.hour,
        wall.minute,
        wall.second,
    )
    if (resolved === 'UTC') return desired
    // Check offsets from +15h down to -14h (descending offset => ascending UTC instant = earliest match first).
    for (let offsetMin = 15 * 60; offsetMin >= -14 * 60; offsetMin -= 15) {
        const candidate = desired - offsetMin * minuteMs
        if (sameWall(modelWallTime(candidate, resolved), wall)) {
            return candidate
        }
    }
    // Also probe exact-second offset around local mean time / odd transitions (e.g. historical seconds).
    const probeSecondOffset = (guessMs: number): number => {
        const secMs = Math.floor(guessMs / 1000) * 1000
        const w = modelWallTime(secMs, resolved)
        return modelUtcEpoch(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - secMs
    }
    const off1 = probeSecondOffset(desired)
    const cand1 = desired - off1
    if (sameWall(modelWallTime(cand1, resolved), wall)) return cand1
    const off2 = probeSecondOffset(cand1)
    const cand2 = desired - off2
    if (sameWall(modelWallTime(cand2, resolved), wall)) return cand2
    // Nonexistent time skipped forward: choose the instant past the gap matching off2/off1.
    const afterOffset = probeSecondOffset(cand2)
    return desired - Math.min(off2, afterOffset)
}

const modelFloorZoned = (instantMs: number, unit: CalendarUnit, zone: string): number => {
    const w = modelWallTime(instantMs, zone)
    if (unit === 'hour') {
        const remMs = ((instantMs % 1000) + 1000) % 1000
        // Step back from second-truncated instant by local minutes and seconds, guarding transitions.
        let cursor = instantMs - remMs
        for (let step = 0; step < 3; step += 1) {
            const cw = modelWallTime(cursor, zone)
            if (cw.minute === 0 && cw.second === 0) break
            cursor -= cw.minute * minuteMs + cw.second * 1000
        }
        return cursor
    }
    return modelZonedTime(
        {
            day: unit === 'month' ? 1 : w.day,
            hour: 0,
            minute: 0,
            month: w.month,
            second: 0,
            year: w.year,
        },
        zone,
    )
}

const modelNextZoned = (startMs: number, unit: CalendarUnit, zone: string): number => {
    if (unit === 'hour') {
        const candidate = startMs + hourMs
        const w = modelWallTime(candidate, zone)
        if (w.minute === 0 && w.second === 0) return candidate
        return candidate + (60 - w.minute) * minuteMs - w.second * 1000
    }
    const w = modelWallTime(startMs, zone)
    if (unit === 'day') {
        const nextMonthLen = modelMonthLength(w.year, w.month)
        const nextDay = w.day + 1 <= nextMonthLen ? w.day + 1 : 1
        const nextMonth = w.day + 1 <= nextMonthLen ? w.month : w.month === 12 ? 1 : w.month + 1
        const nextYear = w.day + 1 <= nextMonthLen ? w.year : w.month === 12 ? w.year + 1 : w.year
        return modelZonedTime(
            { day: nextDay, hour: 0, minute: 0, month: nextMonth, second: 0, year: nextYear },
            zone,
        )
    }
    const nextMonth = w.month === 12 ? 1 : w.month + 1
    const nextYear = w.month === 12 ? w.year + 1 : w.year
    return modelZonedTime(
        { day: 1, hour: 0, minute: 0, month: nextMonth, second: 0, year: nextYear },
        zone,
    )
}

const modelShiftDays = (instantMs: number, days: number, years: number, zone: string): number => {
    const w = modelWallTime(instantMs, zone)
    const remMs = ((instantMs % 1000) + 1000) % 1000
    const baseMs = daysFromCivil(w.year + years, w.month, w.day) + days
    // Compute civil date from shifted days:
    const z = baseMs + 719_468
    const era = Math.floor(z / 146_097)
    const doe = z - era * 146_097
    const yoe = Math.floor(
        (doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
    )
    const y = yoe + era * 400
    const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100))
    const mp = Math.floor((5 * doy + 2) / 153)
    const day = doy - Math.floor((153 * mp + 2) / 5) + 1
    const month = mp + (mp < 10 ? 3 : -9)
    const year = y + (month <= 2 ? 1 : 0)
    return (
        modelZonedTime(
            { day, hour: w.hour, minute: w.minute, month, second: w.second, year },
            zone,
        ) + remMs
    )
}

const modelShiftMonths = (instantMs: number, months: number, zone: string): number => {
    const w = modelWallTime(instantMs, zone)
    const remMs = ((instantMs % 1000) + 1000) % 1000
    const total = w.year * 12 + (w.month - 1) + months
    const year = Math.floor(total / 12)
    const month = total - year * 12 + 1
    const day = Math.min(w.day, modelMonthLength(year, month))
    return (
        modelZonedTime(
            { day, hour: w.hour, minute: w.minute, month, second: w.second, year },
            zone,
        ) + remMs
    )
}

const modelFloorGrain = (instantMs: number, grain: Grain, zone: string): number => {
    if (grain === 'minute') return instantMs - (((instantMs % minuteMs) + minuteMs) % minuteMs)
    if (grain === 'hour' || grain === 'day' || grain === 'month') {
        return modelFloorZoned(instantMs, grain, zone)
    }
    const w = modelWallTime(instantMs, zone)
    if (grain === 'year') {
        return modelZonedTime(
            { day: 1, hour: 0, minute: 0, month: 1, second: 0, year: w.year },
            zone,
        )
    }
    const back = (modelWeekday(w.year, w.month, w.day) + 6) % 7
    const mondayDays = daysFromCivil(w.year, w.month, w.day) - back
    const z = mondayDays + 719_468
    const era = Math.floor(z / 146_097)
    const doe = z - era * 146_097
    const yoe = Math.floor(
        (doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
    )
    const y = yoe + era * 400
    const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100))
    const mp = Math.floor((5 * doy + 2) / 153)
    const day = doy - Math.floor((153 * mp + 2) / 5) + 1
    const month = mp + (mp < 10 ? 3 : -9)
    const year = y + (month <= 2 ? 1 : 0)
    return modelZonedTime({ day, hour: 0, minute: 0, month, second: 0, year }, zone)
}

const modelNextGrain = (startMs: number, grain: Grain, zone: string): number => {
    if (grain === 'minute') return startMs + minuteMs
    if (grain === 'hour' || grain === 'day' || grain === 'month') {
        return modelNextZoned(startMs, grain, zone)
    }
    const resolved = modelNormalizeZone(zone) ?? 'UTC'
    if (resolved === 'UTC' && grain === 'week') return startMs + 7 * dayMs
    const w = modelWallTime(startMs, resolved)
    return modelZonedTime(
        {
            day: grain === 'week' ? w.day + 7 : 1,
            hour: 0,
            minute: 0,
            month: grain === 'year' ? 1 : w.month,
            second: 0,
            year: grain === 'year' ? w.year + 1 : w.year,
        },
        resolved,
    )
}

type ZonedHistory = {
    readonly daysShift: number
    readonly exerciseCacheEviction: boolean
    readonly grain: Grain
    readonly instantMs: number
    readonly monthsShift: number
    readonly unit: CalendarUnit
    readonly yearsShift: number
    readonly zone: string
}

const dstAnchors = [
    Date.parse('0500-06-15T12:00:00Z'), // 3-digit year (wallTime non-19-char fallback)
    Date.parse('2024-03-31T09:00:00Z'), // Asia/Beirut 23h midnight spring-forward
    Date.parse('2024-03-10T12:00:00Z'), // America/Havana 23h midnight spring-forward
    Date.parse('2024-10-27T00:30:00Z'), // Europe/London repeated 01:00 first occurrence
    Date.parse('2024-10-27T01:30:00Z'), // Europe/London repeated 01:00 second occurrence
    Date.parse('2024-10-27T12:00:00Z'), // Europe/London 25h fall-back day
    Date.parse('2024-04-06T15:15:00Z'), // Australia/Lord_Howe 30m fall-back hour boundary
    Date.parse('2024-10-05T15:15:00Z'), // Australia/Lord_Howe 30m spring-forward hour boundary
    Date.parse('2024-10-06T06:00:00Z'), // Australia/Lord_Howe 23.5h day
    Date.parse('2026-05-31T15:23:45.678Z'), // month-end clamp + sub-second remainder
    Date.parse('2024-02-29T12:00:00Z'), // leap day
    Date.parse('2026-08-03T10:30:00Z'), // ordinary weekday
] as const

const canonicalNonUtcZones = Intl.supportedValuesOf('timeZone').filter((zone) => {
    if (modelUtcAliases.test(zone)) return false
    return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone === zone
})

const countDateTimeFormatConstructions = (run: () => void): number => {
    const Original = Intl.DateTimeFormat
    let constructions = 0
    const Spy = new Proxy(Original, {
        apply(target, thisArg, argArray: Parameters<typeof Intl.DateTimeFormat>) {
            constructions += 1
            return Reflect.apply(target, thisArg, argArray)
        },
        construct(target, argArray: ConstructorParameters<typeof Intl.DateTimeFormat>, newTarget) {
            constructions += 1
            return Reflect.construct(target, argArray, newTarget)
        },
    })
    Intl.DateTimeFormat = Spy
    try {
        run()
    } finally {
        Intl.DateTimeFormat = Original
    }
    return constructions
}

const zoneArb = constantFrom(
    'UTC',
    'Etc/UTC',
    'Zulu',
    '+00:00',
    '-00:00',
    'Asia/Tokyo',
    'Asia/Beirut',
    'America/Havana',
    'Europe/London',
    'Australia/Lord_Howe',
    'America/Los_Angeles',
    'Asia/Calcutta',
    'Mars/Base',
    '',
)

const zonedHistoryArb: Arbitrary<ZonedHistory> = record({
    daysShift: integer({ max: 14, min: -14 }),
    exerciseCacheEviction: boolean(),
    grain: constantFrom<Grain>('minute', 'hour', 'day', 'week', 'month', 'year'),
    instantMs: oneof(
        constantFrom(...dstAnchors),
        integer({
            max: Date.parse('2030-01-01T00:00:00Z'),
            min: Date.parse('2020-01-01T00:00:00Z'),
        }),
    ),
    monthsShift: integer({ max: 14, min: -14 }),
    unit: constantFrom<CalendarUnit>('day', 'hour', 'month'),
    yearsShift: integer({ max: 2, min: -2 }),
    zone: zoneArb,
})

const zonedStates = (plan: ZonedHistory): string[] => {
    const reached: string[] = []
    if (modelNormalizeZone(plan.zone) === undefined) {
        reached.push('invalid-zone')
        return reached
    }
    if (plan.zone === 'Etc/UTC' || plan.zone === 'Zulu') reached.push('utc-alias')
    if (plan.exerciseCacheEviction) reached.push('formatter-eviction')
    if (plan.instantMs === Date.parse('2024-10-27T01:30:00Z') && plan.zone === 'Europe/London') {
        reached.push('repeated-hour')
    }
    if (
        plan.zone === 'Australia/Lord_Howe' &&
        plan.instantMs === Date.parse('2024-10-06T06:00:00Z')
    ) {
        reached.push('half-hour-dst')
    }
    if (plan.zone === 'Asia/Beirut' && plan.instantMs === Date.parse('2024-03-31T09:00:00Z')) {
        reached.push('midnight-spring-forward')
    }
    if (plan.instantMs === Date.parse('2026-05-31T15:23:45.678Z') && plan.monthsShift === -3) {
        reached.push('month-end-clamp')
    }
    if (plan.grain === 'week' && plan.zone !== 'UTC') reached.push('zoned-week')
    if (plan.grain === 'year' && plan.zone !== 'UTC') reached.push('zoned-year')
    return reached
}

const allIntlZones = canonicalNonUtcZones.slice(0, 256)

oracleProperty({
    owns: ['src/core/zoned.ts'],
    id: 'zoned-calendar-arithmetic',
    work: { ratio: 1 },
    law: {
        statement:
            'For every IANA time zone, instant, calendar unit, grain, and shift, zoned boundaries, UTC alias normalization, Monday-start weeks, repeated/skipped DST hours, and month-end clamps match exact wall-clock arithmetic.',
        authority: timeAuthority,
        limits: 'Generated instants span 2020..2030 plus DST/leap/historical anchors where ICU wall clocks match transitions.',
    },
    histories: {
        arbitrary: zonedHistoryArb,
        runs: 100,
        fixedSeeds: [42, 137],
        states: [
            'invalid-zone',
            'utc-alias',
            'formatter-eviction',
            'repeated-hour',
            'half-hour-dst',
            'midnight-spring-forward',
            'month-end-clamp',
            'zoned-week',
            'zoned-year',
        ],
        fixed: [
            {
                name: 'lord-howe-fallback-hour-and-3-digit-year',
                history: {
                    daysShift: 1,
                    exerciseCacheEviction: false,
                    grain: 'hour',
                    instantMs: Date.parse('2024-04-06T15:15:00Z'),
                    monthsShift: 0,
                    unit: 'hour',
                    yearsShift: 0,
                    zone: 'Australia/Lord_Howe',
                },
            },
            {
                name: 'lord-howe-spring-forward-hour',
                history: {
                    daysShift: 0,
                    exerciseCacheEviction: false,
                    grain: 'hour',
                    instantMs: Date.parse('2024-10-05T15:15:00Z'),
                    monthsShift: 0,
                    unit: 'hour',
                    yearsShift: 0,
                    zone: 'Australia/Lord_Howe',
                },
            },
            {
                name: 'tokyo-year-500-fallback-parse',
                history: {
                    daysShift: 0,
                    exerciseCacheEviction: false,
                    grain: 'day',
                    instantMs: Date.parse('0500-06-15T12:00:00Z'),
                    monthsShift: 0,
                    unit: 'day',
                    yearsShift: 0,
                    zone: 'Asia/Tokyo',
                },
            },
        ],
        constructed: [
            {
                name: 'invalid-zone-and-eviction',
                enters: ['invalid-zone'],
                build: (base): ZonedHistory => ({
                    ...base,
                    exerciseCacheEviction: false,
                    zone: 'Mars/Base',
                }),
            },
            {
                name: 'utc-alias-with-cache-eviction',
                enters: ['utc-alias', 'formatter-eviction'],
                build: (base): ZonedHistory => ({
                    ...base,
                    exerciseCacheEviction: true,
                    zone: 'Etc/UTC',
                }),
            },
            {
                name: 'london-repeated-hour',
                enters: ['repeated-hour'],
                build: (base): ZonedHistory => ({
                    ...base,
                    exerciseCacheEviction: false,
                    instantMs: Date.parse('2024-10-27T01:30:00Z'),
                    unit: 'hour',
                    zone: 'Europe/London',
                }),
            },
            {
                name: 'lord-howe-half-hour-day',
                enters: ['half-hour-dst'],
                build: (base): ZonedHistory => ({
                    ...base,
                    exerciseCacheEviction: false,
                    instantMs: Date.parse('2024-10-06T06:00:00Z'),
                    unit: 'day',
                    zone: 'Australia/Lord_Howe',
                }),
            },
            {
                name: 'beirut-midnight-spring-forward',
                enters: ['midnight-spring-forward', 'zoned-week'],
                build: (base): ZonedHistory => ({
                    ...base,
                    exerciseCacheEviction: false,
                    grain: 'week',
                    instantMs: Date.parse('2024-03-31T09:00:00Z'),
                    unit: 'day',
                    zone: 'Asia/Beirut',
                }),
            },
            {
                name: 'may-31-minus-3-months-year-grain',
                enters: ['month-end-clamp', 'zoned-year'],
                build: (base): ZonedHistory => ({
                    ...base,
                    exerciseCacheEviction: false,
                    grain: 'year',
                    instantMs: Date.parse('2026-05-31T15:23:45.678Z'),
                    monthsShift: -3,
                    zone: 'Asia/Tokyo',
                }),
            },
        ],
    },
    model: (plan) => {
        const normalizedZone = modelNormalizeZone(plan.zone)
        if (normalizedZone === undefined) {
            return {
                isZone: { ok: true, value: false },
                normalizedZone: { ok: true, value: undefined },
            }
        }
        const wall = modelWallTime(plan.instantMs, normalizedZone)
        const floorUnit = modelFloorZoned(plan.instantMs, plan.unit, normalizedZone)
        const nextUnit = modelNextZoned(floorUnit, plan.unit, normalizedZone)
        const grainStart = modelFloorGrain(plan.instantMs, plan.grain, normalizedZone)
        const grainNext = modelNextGrain(grainStart, plan.grain, normalizedZone)
        return {
            berlinRepeatedWithHistoricalHint: {
                ok: true,
                value: modelZonedTime(
                    { day: 27, hour: 2, minute: 30, month: 10, second: 0, year: 2024 },
                    'Europe/Berlin',
                ),
            },
            boundaryAfterNext: { ok: true, value: true },
            boundaryAtFloor: { ok: true, value: true },
            cacheCapacityBounds: plan.exerciseCacheEviction
                ? { misses255: false, misses256: true }
                : undefined,
            dateText: { ok: true, value: modelFormatZonedDate(plan.instantMs, normalizedZone) },
            floorUnit: { ok: true, value: floorUnit },
            grainNext: { ok: true, value: grainNext },
            grainStart: { ok: true, value: grainStart },
            isZone: { ok: true, value: true },
            nextUnit: { ok: true, value: nextUnit },
            normalizedZone: { ok: true, value: normalizedZone },
            roundTripCompatible: { ok: true, value: modelZonedTime(wall, normalizedZone) },
            shiftedDays: {
                ok: true,
                value: modelShiftDays(
                    plan.instantMs,
                    plan.daysShift,
                    plan.yearsShift,
                    normalizedZone,
                ),
            },
            shiftedMonths: {
                ok: true,
                value: modelShiftMonths(plan.instantMs, plan.monthsShift, normalizedZone),
            },
            wall: { ok: true, value: wall },
        }
    },
    driver: (plan, observe) => {
        if (plan.exerciseCacheEviction) {
            const zones255 = allIntlZones.slice(0, 255)
            for (const z of zones255) normalizeTimeZone(z)
            const misses255 = countDateTimeFormatConstructions(() => {
                for (const z of zones255) normalizeTimeZone(z)
            })
            for (const z of allIntlZones) normalizeTimeZone(z)
            const misses256 = countDateTimeFormatConstructions(() => {
                for (const z of allIntlZones) normalizeTimeZone(z)
            })
            observe('cacheCapacityBounds', {
                misses255: misses255 > 0,
                misses256: misses256 > 0,
            })
        }
        const normOutcome = captureError(() => normalizeTimeZone(plan.zone))
        observe(
            'isZone',
            captureError(() => isTimeZone(plan.zone)),
        )
        observe('normalizedZone', normOutcome)
        const normalizedZone =
            normOutcome.ok && typeof normOutcome.value === 'string' ? normOutcome.value : undefined
        if (normalizedZone === undefined) return

        const wallOutcome = captureError(() => wallTime(plan.instantMs, normalizedZone))
        const floorOutcome = captureError(() =>
            floorZoned(plan.instantMs, plan.unit, normalizedZone),
        )
        const floorVal =
            floorOutcome.ok && typeof floorOutcome.value === 'number'
                ? floorOutcome.value
                : plan.instantMs
        const nextOutcome = captureError(() => nextZoned(floorVal, plan.unit, normalizedZone))
        const nextVal =
            nextOutcome.ok && typeof nextOutcome.value === 'number' ? nextOutcome.value : floorVal
        const grainStartOutcome = captureError(() =>
            floorGrain(plan.instantMs, plan.grain, normalizedZone),
        )
        const grainStartVal =
            grainStartOutcome.ok && typeof grainStartOutcome.value === 'number'
                ? grainStartOutcome.value
                : plan.instantMs
        const grainNextOutcome = captureError(() =>
            nextGrain(grainStartVal, plan.grain, normalizedZone),
        )
        const wallVal =
            wallOutcome.ok && typeof wallOutcome.value === 'object' && wallOutcome.value !== null
                ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion
                  (wallOutcome.value as WallTime)
                : { day: 1, hour: 0, minute: 0, month: 1, second: 0, year: 1970 }

        observe('wall', wallOutcome)
        observe(
            'dateText',
            captureError(() => formatZonedDate(plan.instantMs, normalizedZone)),
        )
        observe('floorUnit', floorOutcome)
        observe('nextUnit', nextOutcome)
        observe(
            'boundaryAtFloor',
            captureError(() => isZonedBoundary(floorVal, plan.unit, normalizedZone)),
        )
        observe(
            'boundaryAfterNext',
            captureError(() => isZonedBoundary(nextVal, plan.unit, normalizedZone)),
        )
        observe('grainStart', grainStartOutcome)
        observe('grainNext', grainNextOutcome)
        observe(
            'roundTripCompatible',
            captureError(() => zonedTime(wallVal, normalizedZone)),
        )
        observe(
            'berlinRepeatedWithHistoricalHint',
            captureError(() =>
                zonedTime(
                    { day: 27, hour: 2, minute: 30, month: 10, second: 0, year: 2024 },
                    'Europe/Berlin',
                    Date.parse('1880-01-01T00:00:00Z'),
                ),
            ),
        )
        observe(
            'shiftedDays',
            captureError(() =>
                shiftDays(plan.instantMs, plan.daysShift, plan.yearsShift, normalizedZone),
            ),
        )
        observe(
            'shiftedMonths',
            captureError(() => shiftMonths(plan.instantMs, plan.monthsShift, normalizedZone)),
        )
    },
    reached: (plan) => zonedStates(plan),
    check: (plan, observations: ReadonlyArray<Observation>, expected) => {
        const byCheckpoint = new Map(observations.map((obs) => [obs.checkpoint, obs.value]))
        const zoneCheck =
            differs(
                'isZone',
                'isTimeZone matches Intl',
                byCheckpoint.get('isZone'),
                expected.isZone,
            ) ??
            differs(
                'normalizedZone',
                'normalizeTimeZone resolves canonical or UTC alias',
                byCheckpoint.get('normalizedZone'),
                expected.normalizedZone,
            )
        if (zoneCheck) return zoneCheck
        const isZoneOk =
            typeof expected.isZone === 'object' &&
            expected.isZone !== null &&
            'value' in expected.isZone &&
            expected.isZone.value
        if (!isZoneOk) return pass
        return (
            (plan.exerciseCacheEviction
                ? differs(
                      'cacheCapacityBounds',
                      'formatter cache holds at most 255 entries before eviction',
                      byCheckpoint.get('cacheCapacityBounds'),
                      expected.cacheCapacityBounds,
                  )
                : undefined) ??
            differs(
                'wall',
                'wallTime matches Intl parts',
                byCheckpoint.get('wall'),
                expected.wall,
            ) ??
            differs(
                'dateText',
                'formatZonedDate formats YYYY-MM-DD',
                byCheckpoint.get('dateText'),
                expected.dateText,
            ) ??
            differs(
                'floorUnit',
                `floorZoned(${plan.unit}) starts at exact wall boundary`,
                byCheckpoint.get('floorUnit'),
                expected.floorUnit,
            ) ??
            differs(
                'nextUnit',
                `nextZoned(${plan.unit}) advances one calendar unit`,
                byCheckpoint.get('nextUnit'),
                expected.nextUnit,
            ) ??
            differs(
                'boundaryAtFloor',
                'floorZoned result is a zoned boundary',
                byCheckpoint.get('boundaryAtFloor'),
                expected.boundaryAtFloor,
            ) ??
            differs(
                'boundaryAfterNext',
                'nextZoned result is a zoned boundary',
                byCheckpoint.get('boundaryAfterNext'),
                expected.boundaryAfterNext,
            ) ??
            differs(
                'grainStart',
                `floorGrain(${plan.grain}) aligns to wall clock`,
                byCheckpoint.get('grainStart'),
                expected.grainStart,
            ) ??
            differs(
                'grainNext',
                `nextGrain(${plan.grain}) advances one bucket`,
                byCheckpoint.get('grainNext'),
                expected.grainNext,
            ) ??
            differs(
                'roundTripCompatible',
                'zonedTime uses compatible disambiguation (earlier repeated instant)',
                byCheckpoint.get('roundTripCompatible'),
                expected.roundTripCompatible,
            ) ??
            differs(
                'berlinRepeatedWithHistoricalHint',
                'zonedTime resolves earlier occurrence even when hint offset differs',
                byCheckpoint.get('berlinRepeatedWithHistoricalHint'),
                expected.berlinRepeatedWithHistoricalHint,
            ) ??
            differs(
                'shiftedDays',
                'shiftDays preserves wall clock and sub-second remainder',
                byCheckpoint.get('shiftedDays'),
                expected.shiftedDays,
            ) ??
            differs(
                'shiftedMonths',
                'shiftMonths clamps month-end days and keeps remainder',
                byCheckpoint.get('shiftedMonths'),
                expected.shiftedMonths,
            ) ??
            pass
        )
    },
    calibrations: [
        {
            name: 'rejects second instance for compatible repeated hour',
            law: 'zonedTime uses compatible disambiguation (earlier repeated instant)',
            history: { constructed: 'london-repeated-hour' },
            corrupt: (trace) =>
                trace.map((obs) => {
                    if (
                        obs.checkpoint === 'roundTripCompatible' &&
                        typeof obs.value === 'object' &&
                        obs.value !== null &&
                        'value' in obs.value &&
                        typeof obs.value.value === 'number'
                    ) {
                        return { ...obs, value: { ok: true, value: obs.value.value + hourMs } }
                    }
                    return obs
                }),
        },
        {
            name: 'rejects fixed 24h day step across half-hour DST transition',
            law: 'nextZoned(day) advances one calendar unit',
            history: { constructed: 'lord-howe-half-hour-day' },
            corrupt: (trace) => {
                const floorObs = trace.find((obs) => obs.checkpoint === 'floorUnit')
                const floorVal =
                    typeof floorObs?.value === 'object' &&
                    floorObs.value !== null &&
                    'value' in floorObs.value &&
                    typeof floorObs.value.value === 'number'
                        ? floorObs.value.value
                        : undefined
                return trace.map((obs) =>
                    obs.checkpoint === 'nextUnit' && floorVal !== undefined
                        ? { ...obs, value: { ok: true, value: floorVal + dayMs } }
                        : obs,
                )
            },
        },
    ],
})
