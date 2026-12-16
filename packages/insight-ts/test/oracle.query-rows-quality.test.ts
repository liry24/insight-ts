/*
Query planning, row sorting/filling, filter canonicalization, Quality merging, and adapter
validation own the runtime contract between application queries and Metric adapters.

```ts
planQuery(rawQuery, owners, now)
fillRows(rows, { grain, limit, metrics, order, time, timezone, value })
mergeQuality([{ source: 'history' }, undefined]) // → { source: 'mixed' }
```

Naive implementations mutate row arrays during sorting, double-count rows whose timestamps fall
inside an existing bucket during fillMissing, treat missing Quality parts as matching `history`,
allow non-additive or cyclic ratios into History, or trust raw adapter results unchecked.

The mechanism pairs independent structural models for operator defaults, adapter validation, filter
tree flattening/sorting, comparison arithmetic, bucket generation, and conservative Quality merging
without importing Core helpers.

Laws:
- For every dimension type and operator table, `defaultOperators`, `isWhereOperator`,
  `isDimensionValueType`, `defineMetricAdapter`, `isCheckedAdapter`, `isMetricAdapter`,
  `compiledDimensionsOf`, `additiveInputs`, `normalizeHistoryGrains`, `planQuery`,
  `normalizeWhere`, `comparisonQuery`, `comparisonOf`, and `checkedResult` enforce every config,
  query, filter, ownership, comparison, and adapter-output invariant deterministically.
- For every row set, order specification, fill value, bucket grain, timezone, and Quality list,
  `sortRows`, `fillRows`, `isQuality`, and `mergeQuality` sort nulls last with time tie-breaking,
  bucket non-aligned timestamps without duplicating buckets, respect the 100,000-bucket limit,
  and merge flags, minimum finite `sampleRate`, conservative `source`, and deduplicated warnings.

How the oracle knows: an independent structural validator, tree canonicalizer, comparator,
calendar stepper over integer epochs / `Intl`, and Quality folder compute expected outcomes from
the declarative plan inputs and compare normalized error codes and plain-data projections.

Limits: bucket filling past 100,000 buckets is verified on a dedicated boundary range rather than
materializing >100k arbitrary rows on every generated run.
*/

import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import {
    array,
    boolean,
    constant,
    constantFrom,
    integer,
    oneof,
    record,
    type Arbitrary,
} from 'fast-check'

import {
    additiveInputs,
    checkedResult,
    compiledDimensionsOf,
    defineMetricAdapter,
    isCheckedAdapter,
    isMetricAdapter,
    normalizeHistoryGrains,
    normalizeWhere,
} from '../src/core/adapter.ts'
import { isInsightError, isProviderError } from '../src/core/errors.ts'
import { defaultOperators, isDimensionValueType, isWhereOperator } from '../src/core/operators.ts'
import { isQuality, mergeQuality } from '../src/core/quality.ts'
import { comparisonOf, comparisonQuery, planQuery } from '../src/core/query.ts'
import { fillRows, sortRows } from '../src/core/rows.ts'
import type {
    DimensionValue,
    DimensionValueType,
    Grain,
    HistoryGrain,
    MetricAdapterDefinition,
    MetricOrder,
    MetricRow,
    NormalizedMetricQuery,
    QueryQuality,
    Warning,
    WhereOperator,
} from '../src/core/schema.ts'
import { floorGrain, nextGrain, shiftDays, shiftMonths, wallTime } from '../src/core/zoned.ts'

const queryAuthority = 'docs/architecture.md § Query planning, time, and fidelity'

type Outcome =
    | {
          readonly code?: string
          readonly errorName?: string
          readonly ok: false
          readonly provider?: boolean
      }
    | { readonly ok: true; readonly value: unknown }

const capture = (fn: () => unknown): Outcome => {
    try {
        return { ok: true, value: fn() }
    } catch (error) {
        if (isInsightError(error)) {
            return {
                code: error.code,
                ok: false,
                provider: isProviderError(error),
            }
        }
        return {
            errorName: error instanceof Error ? error.name : 'non-error',
            ok: false,
        }
    }
}

const captureAsync = async (fn: () => Promise<unknown>): Promise<Outcome> => {
    try {
        return { ok: true, value: await fn() }
    } catch (error) {
        if (isInsightError(error)) {
            return {
                code: error.code,
                ok: false,
                provider: isProviderError(error),
            }
        }
        return {
            errorName: error instanceof Error ? error.name : 'non-error',
            ok: false,
        }
    }
}

const modelCompareStrings = (left: string, right: string): number =>
    left < right ? -1 : left > right ? 1 : 0

const modelBaseOperators: readonly WhereOperator[] = [
    'eq',
    'ne',
    'in',
    'notIn',
    'isNull',
    'isNotNull',
]
const modelStringOperators: readonly WhereOperator[] = ['contains', 'notContains', 'matches']
const modelRangeOperators: readonly WhereOperator[] = ['gt', 'gte', 'lt', 'lte']

const modelDefaultOperators = (type: DimensionValueType): readonly WhereOperator[] => {
    if (type === 'string') return [...modelBaseOperators, ...modelStringOperators]
    if (type === 'boolean') return [...modelBaseOperators]
    return [...modelBaseOperators, ...modelRangeOperators]
}

interface FilterExprSpec {
    readonly variant:
        | 'shorthand-country'
        | 'multi-op-country'
        | 'equivalent-and-shuffled'
        | 'or-combined'
        | 'not-combined'
        | 'isnull-country'
        | 'in-country'
        | 'date-range'
        | 'datetime-eq'
        | 'number-gt'
        | 'boolean-eq'
        | 'invalid-empty-field'
        | 'invalid-disallowed-eq'
        | 'invalid-bad-date'
        | 'invalid-prototype-field'
        | 'invalid-empty-in'
        | 'invalid-non-true-isnull'
        | 'invalid-empty-and'
        | 'invalid-empty-not'
}

type PlanScenarioKind =
    | 'valid-basic'
    | 'valid-last-grained'
    | 'valid-last-ungrained'
    | 'valid-fill-ordered'
    | 'valid-compare-previous'
    | 'valid-compare-explicit'
    | 'valid-partial-compare-rows'
    | 'invalid-non-record'
    | 'invalid-unknown-field'
    | 'invalid-empty-select'
    | 'invalid-select-non-true'
    | 'invalid-unknown-metric'
    | 'invalid-cross-adapter'
    | 'invalid-unknown-group'
    | 'invalid-timezone'
    | 'invalid-time-non-record'
    | 'invalid-time-unknown-field'
    | 'invalid-grain'
    | 'invalid-last-and-from'
    | 'invalid-last-zero'
    | 'invalid-last-unit'
    | 'invalid-include-empty'
    | 'invalid-include-unknown'
    | 'invalid-order-empty'
    | 'invalid-order-unknown-field'
    | 'invalid-order-direction'
    | 'invalid-order-unsortable'
    | 'invalid-limit-zero'
    | 'invalid-limit-float'
    | 'invalid-source'
    | 'invalid-compare-shape'
    | 'invalid-fill-no-grain'
    | 'invalid-fill-with-group'
    | 'invalid-fill-value'
    | 'invalid-clock-out-of-range'

interface AdapterCheckScenario {
    readonly aggregateMode: 'valid' | 'non-object' | 'nan-metric' | 'missing-metric' | 'null-metric'
    readonly metaMode: 'absent' | 'valid' | 'invalid-string'
    readonly outputMode: 'valid' | 'non-object' | 'missing-data-on-checked'
    readonly qualityMode: 'absent' | 'valid' | 'malformed'
    readonly rowDimensionMode:
        | 'valid'
        | 'null-on-nullable'
        | 'null-on-non-nullable'
        | 'bad-dim-object'
    readonly rowTimeMode: 'valid-cached' | 'valid-offset' | 'invalid' | 'out-of-range'
    readonly rowsMode: 'valid' | 'non-array' | 'bad-row-object'
}

interface PlanningHistory {
    readonly compareGrain: Grain
    readonly compareZone: string
    readonly compareModeCurrent: number | null | 'nan'
    readonly compareModePrev: number | null | 'zero'
    readonly dimTypeProbe: DimensionValueType
    readonly filterKind: FilterExprSpec['variant']
    readonly grainsProbe: readonly unknown[]
    readonly includeAggregate: boolean
    readonly includeRows: boolean
    readonly limitValue: number
    readonly scenario: PlanScenarioKind
    readonly adapterScenario: AdapterCheckScenario
    readonly sourceValue: 'auto' | 'history' | 'live'
}

const adapterSpecArb: Arbitrary<AdapterCheckScenario> = record({
    aggregateMode: constantFrom<
        'valid' | 'non-object' | 'nan-metric' | 'missing-metric' | 'null-metric'
    >('valid', 'non-object', 'nan-metric', 'missing-metric', 'null-metric'),
    metaMode: constantFrom<'absent' | 'valid' | 'invalid-string'>(
        'absent',
        'valid',
        'invalid-string',
    ),
    outputMode: constantFrom<'valid' | 'non-object' | 'missing-data-on-checked'>(
        'valid',
        'non-object',
        'missing-data-on-checked',
    ),
    qualityMode: constantFrom<'absent' | 'valid' | 'malformed'>('absent', 'valid', 'malformed'),
    rowDimensionMode: constantFrom<
        'valid' | 'null-on-nullable' | 'null-on-non-nullable' | 'bad-dim-object'
    >('valid', 'null-on-nullable', 'null-on-non-nullable', 'bad-dim-object'),
    rowTimeMode: constantFrom<'valid-cached' | 'valid-offset' | 'invalid' | 'out-of-range'>(
        'valid-cached',
        'valid-offset',
        'invalid',
        'out-of-range',
    ),
    rowsMode: constantFrom<'valid' | 'non-array' | 'bad-row-object'>(
        'valid',
        'non-array',
        'bad-row-object',
    ),
})

const filterVariants: readonly FilterExprSpec['variant'][] = [
    'shorthand-country',
    'multi-op-country',
    'equivalent-and-shuffled',
    'or-combined',
    'not-combined',
    'isnull-country',
    'in-country',
    'date-range',
    'datetime-eq',
    'number-gt',
    'boolean-eq',
    'invalid-empty-field',
    'invalid-disallowed-eq',
    'invalid-bad-date',
    'invalid-prototype-field',
    'invalid-empty-in',
    'invalid-non-true-isnull',
    'invalid-empty-and',
    'invalid-empty-not',
]

const planScenarios: readonly PlanScenarioKind[] = [
    'valid-basic',
    'valid-last-grained',
    'valid-last-ungrained',
    'valid-fill-ordered',
    'valid-compare-previous',
    'valid-compare-explicit',
    'valid-partial-compare-rows',
    'invalid-non-record',
    'invalid-unknown-field',
    'invalid-empty-select',
    'invalid-select-non-true',
    'invalid-unknown-metric',
    'invalid-cross-adapter',
    'invalid-unknown-group',
    'invalid-timezone',
    'invalid-time-non-record',
    'invalid-time-unknown-field',
    'invalid-grain',
    'invalid-last-and-from',
    'invalid-last-zero',
    'invalid-last-unit',
    'invalid-include-empty',
    'invalid-include-unknown',
    'invalid-order-empty',
    'invalid-order-unknown-field',
    'invalid-order-direction',
    'invalid-order-unsortable',
    'invalid-limit-zero',
    'invalid-limit-float',
    'invalid-source',
    'invalid-compare-shape',
    'invalid-fill-no-grain',
    'invalid-fill-with-group',
    'invalid-fill-value',
    'invalid-clock-out-of-range',
]

const planningHistoryArb: Arbitrary<PlanningHistory> = record({
    adapterScenario: adapterSpecArb,
    compareGrain: constantFrom<Grain>('minute', 'hour', 'day', 'week', 'month', 'year'),
    compareModeCurrent: oneof(
        integer({ max: 200, min: -50 }),
        constantFrom<number | null | 'nan'>(null, 'nan'),
    ),
    compareModePrev: oneof(
        integer({ max: 200, min: 1 }),
        constantFrom<number | null | 'zero'>(0, null, 'zero'),
    ),
    compareZone: constantFrom('UTC', 'America/Los_Angeles', 'Asia/Tokyo'),
    dimTypeProbe: constantFrom<DimensionValueType>(
        'boolean',
        'date',
        'datetime',
        'number',
        'string',
    ),
    filterKind: constantFrom(...filterVariants),
    grainsProbe: constantFrom<readonly unknown[]>(
        ['day'],
        ['hour', 'day'],
        ['hour', 'day', 'hour'],
        [],
        ['week'],
    ),
    includeAggregate: boolean(),
    includeRows: boolean(),
    limitValue: integer({ max: 10, min: 1 }),
    scenario: constantFrom(...planScenarios),
    sourceValue: constantFrom<'auto' | 'history' | 'live'>('auto', 'history', 'live'),
})

const makeTestAdapters = () => {
    const primary = defineMetricAdapter({
        dimensions: {
            active: 'boolean',
            country: {
                nullable: true,
                operators: ['eq', 'ne', 'in', 'notIn', 'isNull'],
                type: 'string',
            },
            createdAt: 'datetime',
            dayDate: 'date',
            note: { operators: ['contains', 'notContains', 'matches'], type: 'string' },
            tier: { type: 'number' },
        },
        execute: () => ({ aggregate: { hits: 1, revenue: 1, unsortableCount: 1 } }),
        history: { dimensions: ['country'], grains: ['day', 'hour'], metrics: ['hits', 'revenue'] },
        metrics: {
            avgRevenue: {
                aggregation: { denominator: 'hits', kind: 'ratio', numerator: 'revenue' },
            },
            hits: { aggregation: 'sum', sortable: true },
            p95: { aggregation: { kind: 'percentile', quantile: 0.95 } },
            revenue: { aggregation: 'sum', sortable: true },
            unsortableCount: { aggregation: 'count', sortable: false },
        },
    })
    const secondary = defineMetricAdapter({
        execute: () => ({ aggregate: { otherMetric: 2 } }),
        metrics: { otherMetric: { aggregation: 'sum' } },
    })
    return { primary, secondary }
}

const fixedNow = () => new Date('2026-08-15T12:34:56.789Z')

const buildWhereInput = (kind: FilterExprSpec['variant']): unknown => {
    switch (kind) {
        case 'shorthand-country':
            return { country: 'US', ignored: undefined }
        case 'multi-op-country':
            return { country: { ne: 'CA', notIn: ['MX'] }, tier: { gte: 2 } }
        case 'equivalent-and-shuffled':
            return { AND: [{ tier: 5 }, { AND: [{ country: 'JP' }] }], active: true }
        case 'or-combined':
            return { OR: [{ country: 'US' }, { OR: [{ country: 'JP' }] }] }
        case 'not-combined':
            return { NOT: { country: 'DE' } }
        case 'isnull-country':
            return { country: { isNull: true } }
        case 'in-country':
            return { country: { in: ['US', 'JP'] } }
        case 'date-range':
            return { dayDate: { gte: '2024-02-29', lt: '2026-08-15' } }
        case 'datetime-eq':
            return { createdAt: { gte: '2026-08-01T00:00:00Z' } }
        case 'number-gt':
            return { tier: { gt: 10 } }
        case 'boolean-eq':
            return { active: false }
        case 'invalid-empty-field':
            return { country: {} }
        case 'invalid-disallowed-eq':
            return { note: 'abc' }
        case 'invalid-bad-date':
            return { dayDate: '2025-02-29' }
        case 'invalid-prototype-field':
            return Object.defineProperty({}, 'constructor', { enumerable: true, value: 'x' })
        case 'invalid-empty-in':
            return { country: { in: [] } }
        case 'invalid-non-true-isnull':
            return { country: { isNull: false } }
        case 'invalid-empty-and':
            return { AND: [] }
        case 'invalid-empty-not':
        default:
            return { NOT: {} }
    }
}

const modelWhereOutcome = (kind: FilterExprSpec['variant']): Outcome => {
    switch (kind) {
        case 'shorthand-country':
            return { ok: true, value: { field: 'country', operator: 'eq', value: 'US' } }
        case 'multi-op-country':
            return {
                ok: true,
                value: {
                    filters: [
                        { field: 'country', operator: 'ne', value: 'CA' },
                        { field: 'country', operator: 'notIn', value: ['MX'] },
                        { field: 'tier', operator: 'gte', value: 2 },
                    ],
                    operator: 'and',
                },
            }
        case 'equivalent-and-shuffled':
            return {
                ok: true,
                value: {
                    filters: [
                        { field: 'active', operator: 'eq', value: true },
                        { field: 'country', operator: 'eq', value: 'JP' },
                        { field: 'tier', operator: 'eq', value: 5 },
                    ],
                    operator: 'and',
                },
            }
        case 'or-combined':
            return {
                ok: true,
                value: {
                    filters: [
                        { field: 'country', operator: 'eq', value: 'JP' },
                        { field: 'country', operator: 'eq', value: 'US' },
                    ],
                    operator: 'or',
                },
            }
        case 'not-combined':
            return {
                ok: true,
                value: {
                    filter: { field: 'country', operator: 'eq', value: 'DE' },
                    operator: 'not',
                },
            }
        case 'isnull-country':
            return { ok: true, value: { field: 'country', operator: 'isNull' } }
        case 'in-country':
            return { ok: true, value: { field: 'country', operator: 'in', value: ['US', 'JP'] } }
        case 'date-range':
            return {
                ok: true,
                value: {
                    filters: [
                        { field: 'dayDate', operator: 'gte', value: '2024-02-29' },
                        { field: 'dayDate', operator: 'lt', value: '2026-08-15' },
                    ],
                    operator: 'and',
                },
            }
        case 'datetime-eq':
            return {
                ok: true,
                value: { field: 'createdAt', operator: 'gte', value: '2026-08-01T00:00:00Z' },
            }
        case 'number-gt':
            return { ok: true, value: { field: 'tier', operator: 'gt', value: 10 } }
        case 'boolean-eq':
            return { ok: true, value: { field: 'active', operator: 'eq', value: false } }
        case 'invalid-prototype-field':
            return { code: 'INSIGHT_Q2003', ok: false, provider: false }
        default:
            return { code: 'INSIGHT_Q2001', ok: false, provider: false }
    }
}

const modelNormalizeGrains = (grains: readonly unknown[]): readonly HistoryGrain[] | undefined => {
    if (!Array.isArray(grains) || grains.length === 0) return undefined
    for (const g of grains) {
        if (g !== 'day' && g !== 'hour') return undefined
    }
    const ordered: HistoryGrain[] = []
    if (grains.includes('day')) ordered.push('day')
    if (grains.includes('hour')) ordered.push('hour')
    return ordered
}

const baseTime = {
    from: '2026-08-01T00:00:00.000Z',
    to: '2026-08-03T00:00:00.000Z',
} as const

const buildRawQuery = (plan: PlanningHistory): { now: () => Date; query: unknown } => {
    const include = {
        ...(plan.includeAggregate ? { aggregate: true } : {}),
        ...(plan.includeRows ? { rows: true } : {}),
    }
    const validInclude = plan.includeAggregate || plan.includeRows ? include : { aggregate: true }

    switch (plan.scenario) {
        case 'valid-basic':
            return {
                now: fixedNow,
                query: {
                    groupBy: { country: true },
                    include: validInclude,
                    limit: plan.limitValue,
                    orderBy: { country: 'asc', hits: 'desc' },
                    select: { hits: true, revenue: undefined },
                    source: plan.sourceValue,
                    time: { ...baseTime, grain: 'day' },
                    timezone: plan.compareZone,
                    where: { country: 'US' },
                },
            }
        case 'valid-last-grained':
            return {
                now: fixedNow,
                query: {
                    select: { hits: true },
                    time: { grain: 'day', last: '7d' },
                    timezone: plan.compareZone,
                },
            }
        case 'valid-last-ungrained':
            return {
                now: fixedNow,
                query: {
                    select: { hits: true },
                    time: { last: '24h' },
                },
            }
        case 'valid-fill-ordered':
            return {
                now: fixedNow,
                query: {
                    fillMissing: 0,
                    include: { rows: true },
                    limit: plan.limitValue,
                    orderBy: { hits: 'desc' },
                    select: { hits: true },
                    time: { ...baseTime, grain: 'day' },
                },
            }
        case 'valid-compare-previous': {
            const anchor = Date.parse('2026-03-10T12:00:00.000Z')
            const fromMs = floorGrain(anchor, plan.compareGrain, plan.compareZone)
            const toMs = nextGrain(
                nextGrain(fromMs, plan.compareGrain, plan.compareZone),
                plan.compareGrain,
                plan.compareZone,
            )
            return {
                now: fixedNow,
                query: {
                    compare: 'previous_period',
                    select: { hits: true },
                    time: {
                        from: new Date(fromMs).toISOString(),
                        grain: plan.compareGrain,
                        to: new Date(toMs).toISOString(),
                    },
                    timezone: plan.compareZone,
                },
            }
        }
        case 'valid-compare-explicit':
            return {
                now: fixedNow,
                query: {
                    compare: {
                        from: '2026-07-01T00:00:00Z',
                        to: '2026-07-03T00:00:00Z',
                    },
                    select: { hits: true },
                    time: baseTime,
                    where: { country: 'US' },
                },
            }
        case 'valid-partial-compare-rows':
            return {
                now: fixedNow,
                query: {
                    compare: 'previous_period',
                    include: { rows: true },
                    select: { hits: true },
                    time: { ...baseTime, grain: 'day' },
                },
            }
        case 'invalid-non-record':
            return { now: fixedNow, query: null }
        case 'invalid-unknown-field':
            return {
                now: fixedNow,
                query: { selct: { hits: true }, select: { hits: true }, time: baseTime },
            }
        case 'invalid-empty-select':
            return { now: fixedNow, query: { select: {}, time: baseTime } }
        case 'invalid-select-non-true':
            return { now: fixedNow, query: { select: { hits: 1 }, time: baseTime } }
        case 'invalid-unknown-metric':
            return { now: fixedNow, query: { select: { hit: true }, time: baseTime } }
        case 'invalid-cross-adapter':
            return {
                now: fixedNow,
                query: { select: { hits: true, otherMetric: true }, time: baseTime },
            }
        case 'invalid-unknown-group':
            return {
                now: fixedNow,
                query: { groupBy: { region: true }, select: { hits: true }, time: baseTime },
            }
        case 'invalid-timezone':
            return {
                now: fixedNow,
                query: { select: { hits: true }, time: baseTime, timezone: 'Mars/Base' },
            }
        case 'invalid-time-non-record':
            return { now: fixedNow, query: { select: { hits: true }, time: '2026-08-01' } }
        case 'invalid-time-unknown-field':
            return {
                now: fixedNow,
                query: { select: { hits: true }, time: { ...baseTime, zone: 'UTC' } },
            }
        case 'invalid-grain':
            return {
                now: fixedNow,
                query: { select: { hits: true }, time: { ...baseTime, grain: 'decade' } },
            }
        case 'invalid-last-and-from':
            return {
                now: fixedNow,
                query: { select: { hits: true }, time: { ...baseTime, last: '7d' } },
            }
        case 'invalid-last-zero':
            return { now: fixedNow, query: { select: { hits: true }, time: { last: '0d' } } }
        case 'invalid-last-unit':
            return { now: fixedNow, query: { select: { hits: true }, time: { last: '7y' } } }
        case 'invalid-include-empty':
            return { now: fixedNow, query: { include: {}, select: { hits: true }, time: baseTime } }
        case 'invalid-include-unknown':
            return {
                now: fixedNow,
                query: { include: { meta: true }, select: { hits: true }, time: baseTime },
            }
        case 'invalid-order-empty':
            return { now: fixedNow, query: { orderBy: {}, select: { hits: true }, time: baseTime } }
        case 'invalid-order-unknown-field':
            return {
                now: fixedNow,
                query: { orderBy: { country: 'asc' }, select: { hits: true }, time: baseTime },
            }
        case 'invalid-order-direction':
            return {
                now: fixedNow,
                query: { orderBy: { hits: 'up' }, select: { hits: true }, time: baseTime },
            }
        case 'invalid-order-unsortable':
            return {
                now: fixedNow,
                query: {
                    orderBy: { unsortableCount: 'desc' },
                    select: { unsortableCount: true },
                    time: baseTime,
                },
            }
        case 'invalid-limit-zero':
            return { now: fixedNow, query: { limit: 0, select: { hits: true }, time: baseTime } }
        case 'invalid-limit-float':
            return { now: fixedNow, query: { limit: 1.5, select: { hits: true }, time: baseTime } }
        case 'invalid-source':
            return {
                now: fixedNow,
                query: { select: { hits: true }, source: 'cache', time: baseTime },
            }
        case 'invalid-compare-shape':
            return {
                now: fixedNow,
                query: { compare: 'next_period', select: { hits: true }, time: baseTime },
            }
        case 'invalid-fill-no-grain':
            return {
                now: fixedNow,
                query: { fillMissing: 0, select: { hits: true }, time: baseTime },
            }
        case 'invalid-fill-with-group':
            return {
                now: fixedNow,
                query: {
                    fillMissing: null,
                    groupBy: { country: true },
                    select: { hits: true },
                    time: { ...baseTime, grain: 'day' },
                },
            }
        case 'invalid-fill-value':
            return {
                now: fixedNow,
                query: {
                    fillMissing: 1,
                    select: { hits: true },
                    time: { ...baseTime, grain: 'day' },
                },
            }
        case 'invalid-clock-out-of-range':
        default:
            return {
                now: () => new Date(Date.UTC(10_000, 0, 1)),
                query: { select: { hits: true }, time: { last: '7d' } },
            }
    }
}

const modelPreviousPeriod = (fromIso: string, toIso: string, grain: Grain, timezone: string) => {
    const fromMs = Date.parse(fromIso)
    const toMs = Date.parse(toIso)
    if (grain === 'minute' || grain === 'hour') {
        return {
            from: new Date(fromMs - (toMs - fromMs)).toISOString(),
            to: fromIso,
        }
    }
    if (grain === 'month' || grain === 'year') {
        const s = wallTime(fromMs, timezone)
        const e = wallTime(toMs, timezone)
        const months = (e.year - s.year) * 12 + (e.month - s.month)
        return {
            from: new Date(shiftMonths(fromMs, -months, timezone)).toISOString(),
            to: fromIso,
        }
    }
    return {
        from: new Date(shiftDays(fromMs, -(grain === 'week' ? 14 : 2), 0, timezone)).toISOString(),
        to: fromIso,
    }
}

const modelPlanOutcome = (plan: PlanningHistory): Outcome => {
    switch (plan.scenario) {
        case 'invalid-unknown-metric':
            return { code: 'INSIGHT_Q2002', ok: false, provider: false }
        case 'invalid-cross-adapter':
            return { code: 'INSIGHT_Q2005', ok: false, provider: false }
        case 'invalid-unknown-group':
            return { code: 'INSIGHT_Q2003', ok: false, provider: false }
        case 'invalid-order-unsortable':
            return { code: 'INSIGHT_Q2004', ok: false, provider: false }
        case 'invalid-fill-no-grain':
            return { code: 'INSIGHT_Q2006', ok: false, provider: false }
        case 'valid-basic': {
            const hasInclude = plan.includeAggregate || plan.includeRows
            const include = hasInclude
                ? { aggregate: plan.includeAggregate, rows: plan.includeRows }
                : { aggregate: true, rows: false }
            return {
                ok: true,
                value: {
                    adapterKey: 'primary',
                    include,
                    query: {
                        dimensions: ['country'],
                        grain: 'day',
                        include,
                        limit: plan.limitValue,
                        metrics: ['hits'],
                        orderBy: [
                            { direction: 'asc', field: 'country' },
                            { direction: 'desc', field: 'hits' },
                        ],
                        time: baseTime,
                        timezone: plan.compareZone,
                        where: { field: 'country', operator: 'eq', value: 'US' },
                    },
                    source: plan.sourceValue,
                },
            }
        }
        case 'valid-last-grained': {
            const nowMs = fixedNow().getTime()
            const toMs = nextGrain(
                floorGrain(nowMs, 'day', plan.compareZone),
                'day',
                plan.compareZone,
            )
            const fromMs = floorGrain(
                shiftDays(toMs, -7, 0, plan.compareZone),
                'day',
                plan.compareZone,
            )
            return {
                ok: true,
                value: {
                    adapterKey: 'primary',
                    include: { aggregate: true, rows: true },
                    query: {
                        dimensions: [],
                        grain: 'day',
                        include: { aggregate: true, rows: true },
                        metrics: ['hits'],
                        time: {
                            from: new Date(fromMs).toISOString(),
                            to: new Date(toMs).toISOString(),
                        },
                        timezone: plan.compareZone,
                    },
                    source: 'auto',
                },
            }
        }
        case 'valid-last-ungrained': {
            const toMs = fixedNow().getTime()
            const fromMs = toMs - 24 * 3_600_000
            return {
                ok: true,
                value: {
                    adapterKey: 'primary',
                    include: { aggregate: true, rows: false },
                    query: {
                        dimensions: [],
                        include: { aggregate: true, rows: false },
                        metrics: ['hits'],
                        time: {
                            from: new Date(fromMs).toISOString(),
                            to: new Date(toMs).toISOString(),
                        },
                        timezone: 'UTC',
                    },
                    source: 'auto',
                },
            }
        }
        case 'valid-fill-ordered':
            return {
                ok: true,
                value: {
                    adapterKey: 'primary',
                    fillMissing: 0,
                    include: { aggregate: false, rows: true },
                    limit: plan.limitValue,
                    orderBy: [{ direction: 'desc', field: 'hits' }],
                    query: {
                        dimensions: [],
                        grain: 'day',
                        include: { aggregate: false, rows: true },
                        metrics: ['hits'],
                        time: baseTime,
                        timezone: 'UTC',
                    },
                    source: 'auto',
                },
            }
        case 'valid-compare-previous': {
            const anchor = Date.parse('2026-03-10T12:00:00.000Z')
            const fromMs = floorGrain(anchor, plan.compareGrain, plan.compareZone)
            const toMs = nextGrain(
                nextGrain(fromMs, plan.compareGrain, plan.compareZone),
                plan.compareGrain,
                plan.compareZone,
            )
            const from = new Date(fromMs).toISOString()
            const to = new Date(toMs).toISOString()
            return {
                ok: true,
                value: {
                    adapterKey: 'primary',
                    compare: modelPreviousPeriod(from, to, plan.compareGrain, plan.compareZone),
                    include: { aggregate: true, rows: true },
                    query: {
                        dimensions: [],
                        grain: plan.compareGrain,
                        include: { aggregate: true, rows: true },
                        metrics: ['hits'],
                        time: { from, to },
                        timezone: plan.compareZone,
                    },
                    source: 'auto',
                },
            }
        }
        case 'valid-compare-explicit':
            return {
                ok: true,
                value: {
                    adapterKey: 'primary',
                    compare: { from: '2026-07-01T00:00:00.000Z', to: '2026-07-03T00:00:00.000Z' },
                    include: { aggregate: true, rows: false },
                    query: {
                        dimensions: [],
                        include: { aggregate: true, rows: false },
                        metrics: ['hits'],
                        time: baseTime,
                        timezone: 'UTC',
                        where: { field: 'country', operator: 'eq', value: 'US' },
                    },
                    source: 'auto',
                },
            }
        case 'valid-partial-compare-rows':
            return {
                ok: true,
                value: {
                    adapterKey: 'primary',
                    compare: { from: '2026-07-30T00:00:00.000Z', to: '2026-08-01T00:00:00.000Z' },
                    include: { aggregate: false, rows: true },
                    query: {
                        dimensions: [],
                        grain: 'day',
                        include: { aggregate: true, rows: true },
                        metrics: ['hits'],
                        time: baseTime,
                        timezone: 'UTC',
                    },
                    source: 'auto',
                },
            }
        default:
            return { code: 'INSIGHT_Q2001', ok: false, provider: false }
    }
}

const modelComparison = (cur: number | null | 'nan', prev: number | null | 'zero') => {
    const curVal = cur === 'nan' || cur === null ? null : cur
    const prevVal = prev === 'zero' ? 0 : prev === null ? null : prev
    const deltaVal = curVal === null || prevVal === null ? null : curVal - prevVal
    const rateVal =
        deltaVal === null || prevVal === null || prevVal <= 0
            ? null
            : Number.isFinite(deltaVal / prevVal)
              ? deltaVal / prevVal
              : null
    return {
        aggregate: { hits: prevVal },
        delta: { hits: deltaVal },
        rate: { hits: rateVal },
    }
}

const modelCheckedAdapterOutcome = (
    s: AdapterCheckScenario,
    viaCheckedResult: boolean,
): Outcome => {
    if (s.outputMode === 'non-object') return { code: 'INSIGHT_P5001', ok: false, provider: true }
    if (viaCheckedResult && s.outputMode === 'missing-data-on-checked') {
        return { code: 'INSIGHT_P5001', ok: false, provider: true }
    }
    if (
        s.aggregateMode === 'non-object' ||
        s.aggregateMode === 'nan-metric' ||
        s.aggregateMode === 'missing-metric'
    ) {
        return { code: 'INSIGHT_P5001', ok: false, provider: true }
    }
    if (s.rowsMode === 'non-array' || s.rowsMode === 'bad-row-object') {
        return { code: 'INSIGHT_P5001', ok: false, provider: true }
    }
    if (s.rowDimensionMode === 'null-on-non-nullable' || s.rowDimensionMode === 'bad-dim-object') {
        return { code: 'INSIGHT_P5001', ok: false, provider: true }
    }
    if (s.rowTimeMode === 'invalid' || s.rowTimeMode === 'out-of-range') {
        return { code: 'INSIGHT_P5001', ok: false, provider: true }
    }
    if (s.metaMode === 'invalid-string' || s.qualityMode === 'malformed') {
        return { code: 'INSIGHT_P5001', ok: false, provider: true }
    }
    const metricVal = s.aggregateMode === 'null-metric' ? null : 12
    const dimVal = s.rowDimensionMode === 'null-on-nullable' ? null : 'US'
    const timeVal =
        s.rowTimeMode === 'valid-offset' ? '2026-08-01T00:00:00.000Z' : '2026-08-01T00:00:00.000Z'
    const expected: Record<string, unknown> = {
        data: {
            aggregate: { hits: metricVal },
            rows: [
                { dimensions: { country: dimVal, tier: 2 }, metrics: { hits: 5 }, time: timeVal },
                { dimensions: { country: dimVal, tier: 2 }, metrics: { hits: 7 }, time: timeVal },
            ],
        },
        ...(s.metaMode === 'valid'
            ? { meta: { freshness: { provisionalFrom: '2026-08-01T00:00:00.000Z' } } }
            : {}),
        ...(s.qualityMode === 'valid' ? { quality: { sampled: true, sampleRate: 0.5 } } : {}),
    }
    return { ok: true, value: expected }
}

const buildRawAdapterOutput = (s: AdapterCheckScenario): unknown => {
    if (s.outputMode === 'non-object') return 'bad-output'
    const aggregate =
        s.aggregateMode === 'non-object'
            ? 'not-obj'
            : s.aggregateMode === 'nan-metric'
              ? { hits: Number.NaN }
              : s.aggregateMode === 'missing-metric'
                ? {}
                : s.aggregateMode === 'null-metric'
                  ? { hits: null }
                  : { hits: 12 }
    const timeVal =
        s.rowTimeMode === 'valid-cached'
            ? '2026-08-01T00:00:00.000Z'
            : s.rowTimeMode === 'valid-offset'
              ? '2026-08-01T09:00:00+09:00'
              : s.rowTimeMode === 'out-of-range'
                ? '9999-12-31T23:59:59-01:00'
                : 'not-a-timestamp'
    const dimensions =
        s.rowDimensionMode === 'bad-dim-object'
            ? 'not-dims'
            : s.rowDimensionMode === 'null-on-non-nullable'
              ? { country: 'US', tier: null }
              : s.rowDimensionMode === 'null-on-nullable'
                ? { country: undefined, tier: 2 }
                : { country: 'US', tier: 2 }
    const rows =
        s.rowsMode === 'non-array'
            ? {}
            : s.rowsMode === 'bad-row-object'
              ? [{ metrics: 'bad' }]
              : [
                    { dimensions, metrics: { hits: 5 }, time: timeVal },
                    { dimensions, metrics: { hits: 7 }, time: timeVal },
                    { dimensions, metrics: { hits: 9 }, time: timeVal },
                ]
    const meta =
        s.metaMode === 'absent'
            ? undefined
            : s.metaMode === 'valid'
              ? { freshness: { provisionalFrom: '2026-08-01T00:00:00.000Z' } }
              : 'bad-meta'
    const quality =
        s.qualityMode === 'absent'
            ? undefined
            : s.qualityMode === 'valid'
              ? { sampled: true, sampleRate: 0.5 }
              : { sampled: 'yes' }
    return {
        aggregate,
        ...(meta !== undefined ? { meta } : {}),
        ...(quality !== undefined ? { quality } : {}),
        rows,
    }
}

const planningStates = (plan: PlanningHistory): string[] => {
    const states: string[] = []
    if (plan.scenario === 'valid-fill-ordered') states.push('fill-lifts-order-and-limit')
    if (plan.scenario === 'valid-compare-previous') states.push('calendar-compare')
    if (plan.filterKind === 'equivalent-and-shuffled' || plan.filterKind === 'or-combined') {
        states.push('where-flattened-canonical')
    }
    if (
        plan.adapterScenario.rowTimeMode === 'valid-cached' &&
        plan.adapterScenario.outputMode === 'valid'
    ) {
        states.push('adapter-checked-output')
    }
    if (plan.scenario.startsWith('invalid-')) states.push('query-rejected')
    return states
}

oracleProperty({
    owns: ['src/core/query.ts', 'src/core/operators.ts', 'src/core/adapter.ts'],
    id: 'query-planning-and-where',
    work: { ratio: 1 },
    law: {
        statement:
            'For every adapter definition, filter expression, query shape, comparison request, and adapter output, Core plans normalized queries with canonical sorted filters, enforces metric/dimension/sortable/history bounds, and validates adapter results as ProviderError.',
        authority: queryAuthority,
        limits: 'Exercises representative invalid adapter configs and query/filter AST variants against fixed client adapters.',
    },
    histories: {
        arbitrary: planningHistoryArb,
        runs: 50,
        fixedSeeds: [42, 137],
        states: [
            'fill-lifts-order-and-limit',
            'calendar-compare',
            'where-flattened-canonical',
            'adapter-checked-output',
            'query-rejected',
        ],
        constructed: [
            {
                name: 'fill-missing-with-order-and-limit',
                enters: ['fill-lifts-order-and-limit', 'where-flattened-canonical'],
                build: (base): PlanningHistory => ({
                    ...base,
                    filterKind: 'equivalent-and-shuffled',
                    scenario: 'valid-fill-ordered',
                }),
            },
            {
                name: 'dst-calendar-compare-and-checked-adapter',
                enters: ['calendar-compare', 'adapter-checked-output'],
                build: (base): PlanningHistory => ({
                    ...base,
                    adapterScenario: {
                        aggregateMode: 'valid',
                        metaMode: 'valid',
                        outputMode: 'valid',
                        qualityMode: 'valid',
                        rowDimensionMode: 'valid',
                        rowTimeMode: 'valid-cached',
                        rowsMode: 'valid',
                    },
                    compareGrain: 'day',
                    compareZone: 'America/Los_Angeles',
                    scenario: 'valid-compare-previous',
                }),
            },
            {
                name: 'rejected-query',
                enters: ['query-rejected'],
                build: (base): PlanningHistory => ({
                    ...base,
                    scenario: 'invalid-order-unsortable',
                }),
            },
        ],
    },
    model: (plan) => ({
        adapterConfigMatrix: {
            badDimType: 'INSIGHT_C1002',
            badHistoryDim: 'INSIGHT_C1002',
            badHistoryGrain: 'INSIGHT_C1002',
            badHistoryNonAdditive: 'INSIGHT_C1002',
            badHistoryOptions: 'INSIGHT_C1002',
            badHistoryZone: 'INSIGHT_C1002',
            badMetricDef: 'INSIGHT_C1002',
            badOperators: 'INSIGHT_C1002',
            badPercentileHigh: 'INSIGHT_C1002',
            badPercentileLow: 'INSIGHT_C1002',
            badRatioRef: 'INSIGHT_C1002',
            checkedFlag: true,
            dimMetricCollision: 'INSIGHT_C1002',
            emptyHistoryObject: undefined,
            hasDimensions: true,
            hasHistory: true,
            isAdapter: true,
            metricAdapter: true,
            notAdapter: false,
            primaryHistory: {
                dimensions: ['country'],
                grains: ['day', 'hour'],
                metrics: ['hits', 'revenue'],
                timezone: 'UTC',
            },
            ratioCycle: 'INSIGHT_C1002',
            reservedDim: 'INSIGHT_C1002',
            reservedMetric: 'INSIGHT_C1002',
            uncachedCompiledDimKeys: ['country'],
        },
        edgeChecks: {
            badCompareExtraField: { code: 'INSIGHT_Q2001', ok: false, provider: false },
            badCompareNonObj: { code: 'INSIGHT_Q2001', ok: false, provider: false },
            badDimValue: { code: 'INSIGHT_P5001', ok: false, provider: true },
            badFilterDisallowedOp: { code: 'INSIGHT_Q2001', ok: false, provider: false },
            badFilterEmptyAndFlatten: { code: 'INSIGHT_Q2001', ok: false, provider: false },
            badFilterNaN: { code: 'INSIGHT_Q2001', ok: false, provider: false },
            badMetaFreshness: { code: 'INSIGHT_P5001', ok: false, provider: true },
            badMetaTemporal: { code: 'INSIGHT_P5001', ok: false, provider: true },
            badNonRecordSelect: { code: 'INSIGHT_Q2001', ok: false, provider: false },
            badNonNullableNull: { code: 'INSIGHT_P5001', ok: false, provider: true },
            fillBadValue: { code: 'INSIGHT_Q2001', ok: false, provider: false },
            grainedNoDimRows: {
                ok: true,
                value: {
                    data: { rows: [{ metrics: { hits: 5 }, time: '2026-08-01T00:00:00.000Z' }] },
                },
            },
            grainedWeekBeforeZero: { code: 'INSIGHT_Q2001', ok: false, provider: false },
            minuteLast: {
                ok: true,
                value: {
                    from: '2026-08-15T12:24:56.789Z',
                    to: '2026-08-15T12:34:56.789Z',
                },
            },
            ungrainedRangeBounds: { code: 'INSIGHT_Q2001', ok: false, provider: false },
            ungrainedRows: {
                ok: true,
                value: {
                    data: {
                        rows: [
                            { dimensions: { country: 'US', tier: 2 }, metrics: { hits: 5 } },
                            { dimensions: { country: 'US', tier: 2 }, metrics: { hits: 7 } },
                        ],
                    },
                },
            },
            weekLast: {
                ok: true,
                value: {
                    from: '2026-08-08T12:34:56.789Z',
                    to: '2026-08-15T12:34:56.789Z',
                },
            },
        },
        additiveMatrix: {
            ok: true,
            value: {
                avgRevenue: ['revenue', 'hits'],
                cyclicRaw: undefined,
                hits: ['hits'],
                missing: undefined,
                p95: undefined,
            },
        },
        checkedResultOutcome: modelCheckedAdapterOutcome(plan.adapterScenario, true),
        compareResult: {
            ok: true,
            value: modelComparison(plan.compareModeCurrent, plan.compareModePrev),
        },
        comparisonQueryResult: {
            ok: true,
            value: {
                dimensions: [],
                include: { aggregate: true, rows: false },
                metrics: ['hits'],
                time: baseTime,
                timezone: 'UTC',
                where: { field: 'country', operator: 'eq', value: 'US' },
            },
        },
        defaultOps: { ok: true, value: modelDefaultOperators(plan.dimTypeProbe) },
        executeOutcome: modelCheckedAdapterOutcome(plan.adapterScenario, false),
        grainsOutcome: { ok: true, value: modelNormalizeGrains(plan.grainsProbe) },
        operatorPredicates: {
            ok: true,
            value: {
                invalidOp: false,
                invalidType: false,
                validOp: true,
                validType: true,
            },
        },
        planOutcome: modelPlanOutcome(plan),
        whereOutcome: modelWhereOutcome(plan.filterKind),
    }),
    driver: async (plan, observe) => {
        try {
            const { primary, secondary } = makeTestAdapters()
            const owners = new Map<
                string,
                { readonly definition: MetricAdapterDefinition; readonly key: string }
            >([
                ['hits', { definition: primary, key: 'primary' }],
                ['revenue', { definition: primary, key: 'primary' }],
                ['avgRevenue', { definition: primary, key: 'primary' }],
                ['p95', { definition: primary, key: 'primary' }],
                ['unsortableCount', { definition: primary, key: 'primary' }],
                ['otherMetric', { definition: secondary, key: 'secondary' }],
            ])
            const codeOf = (fn: () => unknown) => {
                const res = capture(fn)
                return res.ok ? 'OK' : res.code
            }
            const unbuiltAdapter: MetricAdapterDefinition = {
                dimensions: { country: 'string' },
                execute: async () => ({ data: { aggregate: { hits: 1 } } }),
                metricAdapter: true,
                metrics: { hits: { aggregation: 'sum' } },
            }
            const notAnAdapter = {
                dimensions: { country: 'string' },
                execute: async () => ({ data: { aggregate: { hits: 1 } } }),
                metrics: { hits: { aggregation: 'sum' } },
            }
            const emptyHistoryAdapter = defineMetricAdapter({
                execute: () => ({ aggregate: { p95: 1 } }),
                metrics: { p95: { aggregation: { kind: 'percentile', quantile: 0.95 } } },
            })
            observe('adapterConfigMatrix', {
                badDimType: codeOf(() =>
                    defineMetricAdapter({
                        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
                        dimensions: { bad: 'bigint' as never },
                        execute: () => ({}),
                        metrics: { m: {} },
                    }),
                ),
                badHistoryDim: codeOf(() =>
                    defineMetricAdapter({
                        execute: () => ({}),
                        history: { dimensions: ['missing'] },
                        metrics: { m: { aggregation: 'sum' } },
                    }),
                ),
                badHistoryGrain: codeOf(() =>
                    defineMetricAdapter({
                        execute: () => ({}),
                        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
                        history: { grains: ['month' as never] },
                        metrics: { m: { aggregation: 'sum' } },
                    }),
                ),
                badHistoryNonAdditive: codeOf(() =>
                    defineMetricAdapter({
                        execute: () => ({}),
                        history: { metrics: ['avg'] },
                        metrics: { avg: { aggregation: 'mean' } },
                    }),
                ),
                badHistoryOptions: codeOf(() =>
                    defineMetricAdapter({
                        execute: () => ({}),
                        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
                        history: 'day' as never,
                        metrics: { m: { aggregation: 'sum' } },
                    }),
                ),
                badHistoryZone: codeOf(() =>
                    defineMetricAdapter({
                        execute: () => ({}),
                        history: { timezone: 'Invalid/Zone' },
                        metrics: { m: { aggregation: 'sum' } },
                    }),
                ),
                badMetricDef: codeOf(() =>
                    defineMetricAdapter({
                        execute: () => ({}),
                        // @ts-expect-error deliberate non-object metric definition
                        metrics: { m: 'bad' },
                    }),
                ),
                badOperators: codeOf(() =>
                    defineMetricAdapter({
                        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
                        dimensions: { d: { operators: ['like' as never], type: 'string' } },
                        execute: () => ({}),
                        metrics: { m: {} },
                    }),
                ),
                badPercentileHigh: codeOf(() =>
                    defineMetricAdapter({
                        execute: () => ({}),
                        metrics: { p: { aggregation: { kind: 'percentile', quantile: 1 } } },
                    }),
                ),
                badPercentileLow: codeOf(() =>
                    defineMetricAdapter({
                        execute: () => ({}),
                        metrics: { p: { aggregation: { kind: 'percentile', quantile: 0 } } },
                    }),
                ),
                badRatioRef: codeOf(() =>
                    defineMetricAdapter({
                        execute: () => ({}),
                        metrics: {
                            r: {
                                aggregation: {
                                    denominator: 'missing',
                                    kind: 'ratio',
                                    numerator: 'a',
                                },
                            },
                        },
                    }),
                ),
                checkedFlag: isCheckedAdapter(primary) && !isCheckedAdapter(unbuiltAdapter),
                dimMetricCollision: codeOf(() =>
                    defineMetricAdapter({
                        dimensions: { m: 'string' },
                        execute: () => ({}),
                        metrics: { m: {} },
                    }),
                ),
                emptyHistoryObject: emptyHistoryAdapter.history,
                hasDimensions: Boolean(primary.dimensions),
                hasHistory: Boolean(primary.history),
                isAdapter: isMetricAdapter(unbuiltAdapter),
                metricAdapter: primary.metricAdapter,
                notAdapter: isMetricAdapter(notAnAdapter),
                primaryHistory: primary.history,
                ratioCycle: codeOf(() =>
                    defineMetricAdapter({
                        execute: () => ({}),
                        metrics: {
                            a: { aggregation: { denominator: 'b', kind: 'ratio', numerator: 'b' } },
                            b: { aggregation: { denominator: 'a', kind: 'ratio', numerator: 'a' } },
                        },
                    }),
                ),
                reservedDim: codeOf(() =>
                    defineMetricAdapter({
                        dimensions: { OR: 'string' },
                        execute: () => ({}),
                        metrics: { m: {} },
                    }),
                ),
                reservedMetric: codeOf(() =>
                    defineMetricAdapter({
                        execute: () => ({}),
                        metrics: Object.defineProperty({}, '__proto__', {
                            enumerable: true,
                            value: {},
                        }),
                    }),
                ),
                uncachedCompiledDimKeys: Object.keys(compiledDimensionsOf(unbuiltAdapter)),
            })

            observe(
                'additiveMatrix',
                capture(() => ({
                    avgRevenue: additiveInputs(primary.metrics, 'avgRevenue'),
                    cyclicRaw: additiveInputs(
                        { a: { aggregation: { denominator: 'a', kind: 'ratio', numerator: 'a' } } },
                        'a',
                    ),
                    hits: additiveInputs(primary.metrics, 'hits'),
                    missing: additiveInputs(primary.metrics, 'missing'),
                    p95: additiveInputs(primary.metrics, 'p95'),
                })),
            )
            observe(
                'grainsOutcome',
                capture(() => normalizeHistoryGrains(plan.grainsProbe)),
            )
            observe(
                'defaultOps',
                capture(() => defaultOperators(plan.dimTypeProbe)),
            )
            observe(
                'operatorPredicates',
                capture(() => ({
                    invalidOp: isWhereOperator('like'),
                    invalidType: isDimensionValueType('object'),
                    validOp: isWhereOperator('notContains'),
                    validType: isDimensionValueType(plan.dimTypeProbe),
                })),
            )

            const whereOutcome = capture(() =>
                normalizeWhere(buildWhereInput(plan.filterKind), compiledDimensionsOf(primary)),
            )
            observe('whereOutcome', whereOutcome)

            const { now, query } = buildRawQuery(plan)
            const planResult = capture(() => {
                const p = planQuery(query, owners, now)
                return {
                    adapterKey: p.adapter.key,
                    ...(p.compare ? { compare: p.compare } : {}),
                    ...(p.fillMissing !== undefined ? { fillMissing: p.fillMissing } : {}),
                    include: p.include,
                    ...(p.limit !== undefined ? { limit: p.limit } : {}),
                    ...(p.orderBy ? { orderBy: p.orderBy } : {}),
                    query: p.query,
                    source: p.source,
                }
            })
            observe('planOutcome', planResult)

            observe(
                'comparisonQueryResult',
                capture(() =>
                    comparisonQuery(
                        {
                            dimensions: ['country'],
                            grain: 'day',
                            include: { aggregate: true, rows: true },
                            limit: 5,
                            metrics: ['hits'],
                            orderBy: [{ direction: 'desc', field: 'hits' }],
                            time: baseTime,
                            timezone: 'UTC',
                            where: { field: 'country', operator: 'eq', value: 'US' },
                        },
                        baseTime,
                    ),
                ),
            )
            observe(
                'compareResult',
                capture(() =>
                    comparisonOf(
                        ['hits'],
                        {
                            data: {
                                aggregate: {
                                    hits:
                                        plan.compareModeCurrent === 'nan'
                                            ? Number.NaN
                                            : plan.compareModeCurrent,
                                },
                            },
                        },
                        {
                            data: {
                                aggregate: {
                                    hits:
                                        plan.compareModePrev === 'zero' ? 0 : plan.compareModePrev,
                                },
                            },
                        },
                    ),
                ),
            )

            const rawOut = buildRawAdapterOutput(plan.adapterScenario)
            const rowCheckQuery: NormalizedMetricQuery = {
                dimensions: ['country', 'tier'],
                grain: 'day',
                include: { aggregate: true, rows: true },
                limit: 2,
                metrics: ['hits'],
                time: baseTime,
                timezone: 'UTC',
            }
            const execAdapter = defineMetricAdapter({
                dimensions: { country: { nullable: true, type: 'string' }, tier: 'number' },
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion
                execute: () => rawOut as never,
                metrics: { hits: { aggregation: 'sum' } },
            })
            observe(
                'executeOutcome',
                await captureAsync(() =>
                    Promise.resolve(
                        execAdapter.execute(rowCheckQuery, {
                            adapter: 'app.hits',
                            now: fixedNow,
                            provider: 'app',
                            scope: 'default',
                        }),
                    ),
                ),
            )
            observe(
                'checkedResultOutcome',
                capture(() => {
                    const payload =
                        plan.adapterScenario.outputMode === 'non-object'
                            ? rawOut
                            : plan.adapterScenario.outputMode === 'missing-data-on-checked'
                              ? {}
                              : typeof rawOut === 'object' && rawOut !== null
                                ? {
                                      data: rawOut,
                                      ...('meta' in rawOut ? { meta: rawOut.meta } : {}),
                                      ...('quality' in rawOut ? { quality: rawOut.quality } : {}),
                                  }
                                : rawOut
                    return checkedResult(execAdapter, rowCheckQuery, payload, 'app')
                }),
            )

            const ctx = {
                adapter: 'app.hits',
                now: fixedNow,
                provider: 'app',
                scope: 'default',
            }
            const edgeAdapter = defineMetricAdapter({
                dimensions: { country: { nullable: true, type: 'string' }, tier: 'number' },
                execute: () => ({
                    rows: [
                        {
                            dimensions: { country: 'US', tier: 2 },
                            metrics: { hits: 5 },
                            time: '2026-08-01T00:00:00.000Z',
                        },
                        {
                            dimensions: { country: 'US', tier: 2 },
                            metrics: { hits: 7 },
                            time: '2026-08-01T00:00:00.000Z',
                        },
                    ],
                }),
                metrics: { hits: { aggregation: 'sum' } },
            })
            const badNullAdapter = defineMetricAdapter({
                dimensions: { country: { nullable: true, type: 'string' }, tier: 'number' },
                execute: () => ({
                    rows: [{ dimensions: { country: 'US', tier: null }, metrics: { hits: 5 } }],
                }),
                metrics: { hits: { aggregation: 'sum' } },
            })
            const badValueAdapter = defineMetricAdapter({
                dimensions: { country: { nullable: true, type: 'string' }, tier: 'number' },
                execute: () => ({
                    rows: [
                        {
                            dimensions: { country: 'US', tier: 'not-a-number' },
                            metrics: { hits: 5 },
                        },
                    ],
                }),
                metrics: { hits: { aggregation: 'sum' } },
            })
            const primaryDims = compiledDimensionsOf(primary)
            const planKey = (raw: unknown, clock = fixedNow) =>
                capture(() => ({ adapterKey: planQuery(raw, owners, clock).adapter.key }))
            observe('edgeChecks', {
                badCompareExtraField: planKey({
                    compare: {
                        extra: 1,
                        from: '2026-08-01T00:00:00Z',
                        to: '2026-08-02T00:00:00Z',
                    },
                    select: { hits: true },
                    time: baseTime,
                }),
                badCompareNonObj: planKey({ compare: 123, select: { hits: true }, time: baseTime }),
                badDimValue: await captureAsync(() =>
                    Promise.resolve(
                        badValueAdapter.execute(
                            {
                                dimensions: ['country', 'tier'],
                                include: { aggregate: false, rows: true },
                                metrics: ['hits'],
                                time: baseTime,
                                timezone: 'UTC',
                            },
                            ctx,
                        ),
                    ),
                ),
                badFilterDisallowedOp: capture(() => normalizeWhere({ note: 'abc' }, primaryDims)),
                badFilterEmptyAndFlatten: capture(() =>
                    normalizeWhere({ AND: [{}, {}] }, primaryDims),
                ),
                badFilterNaN: capture(() => normalizeWhere({ tier: Number.NaN }, primaryDims)),
                badMetaFreshness: capture(() =>
                    checkedResult(
                        execAdapter,
                        rowCheckQuery,
                        { data: { aggregate: { hits: 1 } }, meta: { freshness: 'bad' } },
                        'app',
                    ),
                ),
                badMetaTemporal: capture(() =>
                    checkedResult(
                        execAdapter,
                        rowCheckQuery,
                        { data: { aggregate: { hits: 1 } }, meta: { temporal: 123 } },
                        'app',
                    ),
                ),
                badNonRecordSelect: planKey({ select: 'hits', time: baseTime }),
                badNonNullableNull: await captureAsync(() =>
                    Promise.resolve(
                        badNullAdapter.execute(
                            {
                                dimensions: ['country', 'tier'],
                                include: { aggregate: false, rows: true },
                                metrics: ['hits'],
                                time: baseTime,
                                timezone: 'UTC',
                            },
                            ctx,
                        ),
                    ),
                ),
                fillBadValue: planKey({
                    fillMissing: 1,
                    select: { hits: true },
                    time: { ...baseTime, grain: 'day' },
                }),
                grainedNoDimRows: await captureAsync(() =>
                    Promise.resolve(
                        edgeAdapter.execute(
                            {
                                dimensions: [],
                                grain: 'day',
                                include: { aggregate: false, rows: true },
                                limit: 1,
                                metrics: ['hits'],
                                time: baseTime,
                                timezone: 'UTC',
                            },
                            ctx,
                        ),
                    ),
                ),
                grainedWeekBeforeZero: planKey(
                    { select: { hits: true }, time: { grain: 'day', last: '2w' } },
                    () => new Date('0000-01-02T00:00:00.000Z'),
                ),
                minuteLast: capture(
                    () =>
                        planQuery(
                            { select: { hits: true }, time: { last: '10m' } },
                            owners,
                            fixedNow,
                        ).query.time,
                ),
                ungrainedRangeBounds: planKey(
                    { select: { hits: true }, time: { last: '7d' } },
                    () => new Date('0000-01-01T00:00:00.000Z'),
                ),
                ungrainedRows: await captureAsync(() =>
                    Promise.resolve(
                        edgeAdapter.execute(
                            {
                                dimensions: ['country', 'tier'],
                                include: { aggregate: false, rows: true },
                                metrics: ['hits'],
                                time: baseTime,
                                timezone: 'UTC',
                            },
                            ctx,
                        ),
                    ),
                ),
                weekLast: capture(
                    () =>
                        planQuery(
                            { select: { hits: true }, time: { last: '1w' } },
                            owners,
                            fixedNow,
                        ).query.time,
                ),
            })
        } catch (error) {
            observe('driverError', {
                errorName: error instanceof Error ? error.name : 'non-error',
                message: error instanceof Error ? error.message : String(error),
            })
        }
    },
    reached: planningStates,
    check: (_plan, observations: ReadonlyArray<Observation>, expected) => {
        const byCheckpoint = new Map(observations.map((obs) => [obs.checkpoint, obs.value]))
        return (
            differs(
                'driverError',
                'query planning driver must not throw uncaught',
                byCheckpoint.get('driverError'),
                undefined,
            ) ??
            differs(
                'adapterConfigMatrix',
                'defineMetricAdapter validates config invariants',
                byCheckpoint.get('adapterConfigMatrix'),
                expected.adapterConfigMatrix,
            ) ??
            differs(
                'edgeChecks',
                'edge query/filter/adapter bounds agree with contract',
                byCheckpoint.get('edgeChecks'),
                expected.edgeChecks,
            ) ??
            differs(
                'additiveMatrix',
                'additiveInputs resolves sums/counts/ratios cleanly',
                byCheckpoint.get('additiveMatrix'),
                expected.additiveMatrix,
            ) ??
            differs(
                'grainsOutcome',
                'normalizeHistoryGrains canonicalizes day/hour grains',
                byCheckpoint.get('grainsOutcome'),
                expected.grainsOutcome,
            ) ??
            differs(
                'defaultOps',
                'defaultOperators matches dimension type',
                byCheckpoint.get('defaultOps'),
                expected.defaultOps,
            ) ??
            differs(
                'operatorPredicates',
                'operator and dimension predicates reject unknowns',
                byCheckpoint.get('operatorPredicates'),
                expected.operatorPredicates,
            ) ??
            differs(
                'whereOutcome',
                'normalizeWhere produces canonical sorted filter AST',
                byCheckpoint.get('whereOutcome'),
                expected.whereOutcome,
            ) ??
            differs(
                'planOutcome',
                'planQuery normalizes queries and rejects bad inputs with codes',
                byCheckpoint.get('planOutcome'),
                expected.planOutcome,
            ) ??
            differs(
                'comparisonQueryResult',
                'comparisonQuery drops rows/dimensions and preserves where',
                byCheckpoint.get('comparisonQueryResult'),
                expected.comparisonQueryResult,
            ) ??
            differs(
                'compareResult',
                'comparisonOf computes aggregate, delta, and finite positive-base rate',
                byCheckpoint.get('compareResult'),
                expected.compareResult,
            ) ??
            differs(
                'executeOutcome',
                'defineMetricAdapter checks output contract as ProviderError',
                byCheckpoint.get('executeOutcome'),
                expected.executeOutcome,
            ) ??
            differs(
                'checkedResultOutcome',
                'checkedResult validates plugin outputs identically',
                byCheckpoint.get('checkedResultOutcome'),
                expected.checkedResultOutcome,
            ) ??
            pass
        )
    },
    calibrations: [
        {
            name: 'rejects failing to move limit/order out of normalized query when filling rows',
            law: 'planQuery normalizes queries and rejects bad inputs with codes',
            history: { constructed: 'fill-missing-with-order-and-limit' },
            corrupt: (trace) =>
                trace.map((obs) => {
                    if (
                        obs.checkpoint === 'planOutcome' &&
                        typeof obs.value === 'object' &&
                        obs.value !== null &&
                        'ok' in obs.value &&
                        obs.value.ok &&
                        'value' in obs.value &&
                        typeof obs.value.value === 'object' &&
                        obs.value.value !== null &&
                        'query' in obs.value.value
                    ) {
                        return {
                            ...obs,
                            value: {
                                ok: true,
                                value: {
                                    ...obs.value.value,
                                    limit: undefined,
                                },
                            },
                        }
                    }
                    return obs
                }),
        },
        {
            name: 'rejects unsortable orderBy passing validation',
            law: 'planQuery normalizes queries and rejects bad inputs with codes',
            history: { constructed: 'rejected-query' },
            corrupt: (trace) =>
                trace.map((obs) =>
                    obs.checkpoint === 'planOutcome'
                        ? { ...obs, value: { ok: true, value: { skipped: true } } }
                        : obs,
                ),
        },
    ],
})

interface RawRowSpec {
    readonly account: string | null
    readonly spent: number | null
    readonly timeOffsetHours: number | null
    readonly units: number | null
}

interface QualityInputSpec {
    readonly includeRate: boolean
    readonly present: boolean
    readonly sampled: boolean
    readonly sampleRate: number
    readonly source?: 'history' | 'live' | 'mixed' | undefined
    readonly warnCount: number
}

interface RowsQualityHistory {
    readonly fillMissing: 0 | null
    readonly grain: Grain
    readonly hasOrder: boolean
    readonly limit?: number | undefined
    readonly orderDirection: 'asc' | 'desc'
    readonly orderField: 'spent' | 'account'
    readonly qualities: readonly QualityInputSpec[]
    readonly rawRows: readonly RawRowSpec[]
    readonly timezone: string
}

const rowsQualityArb: Arbitrary<RowsQualityHistory> = record({
    fillMissing: constantFrom<0 | null>(0, null),
    grain: constantFrom<Grain>('hour', 'day'),
    hasOrder: boolean(),
    limit: oneof(constant(undefined), integer({ max: 6, min: 1 })),
    orderDirection: constantFrom<'asc' | 'desc'>('asc', 'desc'),
    orderField: constantFrom<'spent' | 'account'>('spent', 'account'),
    qualities: array(
        record({
            includeRate: boolean(),
            present: boolean(),
            sampled: boolean(),
            sampleRate: constantFrom(0.1, 0.5, 1),
            source: constantFrom<'history' | 'live' | 'mixed' | undefined>(
                'history',
                'live',
                'mixed',
                undefined,
            ),
            warnCount: integer({ max: 2, min: 0 }),
        }),
        { maxLength: 3, minLength: 1 },
    ),
    rawRows: array(
        record({
            account: oneof(constant(null), constantFrom('alpha', 'beta', 'gamma')),
            spent: oneof(constant(null), integer({ max: 50, min: 1 })),
            timeOffsetHours: oneof(constant(null), integer({ max: 40, min: -2 })),
            units: oneof(constant(null), integer({ max: 20, min: 0 })),
        }),
        { maxLength: 5, minLength: 0 },
    ),
    timezone: constantFrom('UTC', 'America/Los_Angeles'),
})

const materializeInputRows = (plan: RowsQualityHistory): MetricRow[] => {
    const startMs = Date.parse('2026-08-01T00:00:00.000Z')
    return plan.rawRows.map((spec) => ({
        dimensions: { account: spec.account },
        metrics: { spent: spec.spent, units: spec.units },
        ...(spec.timeOffsetHours === null
            ? {}
            : {
                  time: new Date(
                      startMs + spec.timeOffsetHours * 3_600_000 + 900_000,
                  ).toISOString(),
              }),
    }))
}

const materializeQualities = (specs: readonly QualityInputSpec[]): (QueryQuality | undefined)[] =>
    specs.map((spec) => {
        if (!spec.present) return undefined
        const warnings: Warning[] = []
        if (spec.warnCount >= 1) warnings.push({ code: 'INSIGHT_W6001', message: 'Sampled' })
        if (spec.warnCount >= 2) warnings.push({ code: 'INSIGHT_W6001', message: 'Sampled' })
        return {
            ...(spec.sampled ? { sampled: true } : {}),
            ...(spec.includeRate ? { sampleRate: spec.sampleRate } : {}),
            ...(spec.source ? { source: spec.source } : {}),
            ...(warnings.length > 0 ? { warnings } : {}),
        }
    })

const modelRead = (row: MetricRow, field: string, preferMetric: boolean): DimensionValue | null => {
    if (preferMetric) return Object.hasOwn(row.metrics, field) ? (row.metrics[field] ?? null) : null
    if (row.dimensions && Object.hasOwn(row.dimensions, field)) return row.dimensions[field] ?? null
    return null
}

const modelSortRows = (rows: readonly MetricRow[], order: readonly MetricOrder[]): MetricRow[] => {
    if (order.length === 0) {
        return rows.toSorted((a, b) => modelCompareStrings(a.time ?? '', b.time ?? ''))
    }
    return rows.toSorted((a, b) => {
        for (const item of order) {
            const useMetric = rows.some((r) => Object.hasOwn(r.metrics, item.field))
            const av = modelRead(a, item.field, useMetric)
            const bv = modelRead(b, item.field, useMetric)
            if (av !== bv) {
                if (av === null) return 1
                if (bv === null) return -1
                return av < bv === (item.direction === 'asc') ? -1 : 1
            }
            if (order.length === 1) break
        }
        return modelCompareStrings(a.time ?? '', b.time ?? '')
    })
}

const modelFillRows = (plan: RowsQualityHistory, inputRows: readonly MetricRow[]) => {
    const from = '2026-08-01T00:00:00.000Z'
    const to = plan.grain === 'hour' ? '2026-08-01T04:00:00.000Z' : '2026-08-03T00:00:00.000Z'
    const order: MetricOrder[] = plan.hasOrder
        ? [{ direction: plan.orderDirection, field: plan.orderField }]
        : []
    const buckets = new Map<number, MetricRow>()
    const extra: MetricRow[] = []
    for (const row of inputRows) {
        const ms = row.time ? Date.parse(row.time) : Number.NaN
        const b = Number.isFinite(ms) ? floorGrain(ms, plan.grain, plan.timezone) : Number.NaN
        if (Number.isNaN(b) || buckets.has(b)) extra.push(row)
        else buckets.set(b, row)
    }
    const all: MetricRow[] = []
    const toMs = Date.parse(to)
    for (
        let cur = floorGrain(Date.parse(from), plan.grain, plan.timezone);
        cur < toMs;
        cur = nextGrain(cur, plan.grain, plan.timezone)
    ) {
        const existing = buckets.get(cur)
        if (existing) {
            all.push(existing)
            buckets.delete(cur)
        } else {
            all.push({
                metrics: { spent: plan.fillMissing, units: plan.fillMissing },
                time: new Date(cur).toISOString(),
            })
        }
    }
    const combined = modelSortRows([...all, ...buckets.values(), ...extra], order)
    if (plan.limit === undefined || combined.length <= plan.limit) {
        return { rows: combined, truncated: false }
    }
    return { rows: combined.slice(0, plan.limit), truncated: true }
}

const modelMergeQuality = (
    parts: readonly (QueryQuality | undefined)[],
): QueryQuality | undefined => {
    const out: {
        approximate?: boolean
        partial?: boolean
        sampled?: boolean
        sampleRate?: number
        source?: 'history' | 'live' | 'mixed'
        thresholded?: boolean
        warnings?: Warning[]
    } = {}
    let source: 'history' | 'live' | 'mixed' | undefined
    let hasUnknown = false
    let mixed = false
    const seenWarnings = new Map<string, Warning>()
    let any = false
    for (const part of parts) {
        if (!part) {
            hasUnknown = true
            continue
        }
        if (part.sampled) {
            out.sampled = true
            any = true
        }
        if (typeof part.sampleRate === 'number' && Number.isFinite(part.sampleRate)) {
            out.sampleRate =
                out.sampleRate === undefined
                    ? part.sampleRate
                    : Math.min(out.sampleRate, part.sampleRate)
            any = true
        }
        if (part.source) {
            if (source === undefined) source = part.source
            else if (source !== part.source) mixed = true
        } else {
            hasUnknown = true
        }
        for (const w of part.warnings ?? []) {
            seenWarnings.set(`${w.code}\0${w.message}`, { code: w.code, message: w.message })
        }
    }
    if (source !== undefined) {
        out.source = mixed || hasUnknown ? 'mixed' : source
        any = true
    }
    if (seenWarnings.size > 0) {
        out.warnings = [...seenWarnings.values()]
        any = true
    }
    return any ? out : undefined
}

const rowsQualityStates = (plan: RowsQualityHistory): string[] => {
    const states: string[] = []
    if (!plan.hasOrder && plan.limit !== undefined && plan.rawRows.length === 0)
        states.push('direct-limit-fill')
    if (plan.rawRows.some((r) => r.spent === null || r.account === null))
        states.push('nulls-sorted-last')
    if (
        plan.qualities.some((q) => !q.present) &&
        plan.qualities.some((q) => q.present && q.source === 'history')
    ) {
        states.push('mixed-missing-quality-source')
    }
    return states
}

oracleProperty({
    owns: ['src/core/rows.ts', 'src/core/quality.ts'],
    id: 'rows-filling-sorting-and-quality',
    work: { ratio: 1 },
    law: {
        statement:
            'For every row list, sort order, fillMissing spec, bucket limit, and Quality vector, sorting places nulls last with time ties without mutating inputs, bucket filling aligns to zoned buckets and enforces the 100,000-bucket bound, and Quality conservatively merges flags, sample rates, sources, and warnings.',
        authority: queryAuthority,
        limits: 'Evaluates bucket counts past 100,000 on an empty range.',
    },
    histories: {
        arbitrary: rowsQualityArb,
        runs: 50,
        fixedSeeds: [42, 137],
        states: ['direct-limit-fill', 'nulls-sorted-last', 'mixed-missing-quality-source'],
        constructed: [
            {
                name: 'direct-early-limit-truncates',
                enters: ['direct-limit-fill'],
                build: (base): RowsQualityHistory => ({
                    ...base,
                    grain: 'hour',
                    hasOrder: false,
                    limit: 2,
                    rawRows: [],
                }),
            },
            {
                name: 'nulls-and-missing-quality-source',
                enters: ['nulls-sorted-last', 'mixed-missing-quality-source'],
                build: (base): RowsQualityHistory => ({
                    ...base,
                    hasOrder: true,
                    orderDirection: 'asc',
                    orderField: 'spent',
                    qualities: [
                        {
                            includeRate: false,
                            present: true,
                            sampled: true,
                            sampleRate: 0.5,
                            source: 'history',
                            warnCount: 2,
                        },
                        {
                            includeRate: false,
                            present: false,
                            sampled: false,
                            sampleRate: 1,
                            source: undefined,
                            warnCount: 0,
                        },
                    ],
                    rawRows: [
                        { account: null, spent: null, timeOffsetHours: 1, units: 1 },
                        { account: 'alpha', spent: 10, timeOffsetHours: 1, units: 2 },
                    ],
                }),
            },
        ],
    },
    model: (plan) => {
        const inputRows = materializeInputRows(plan)
        const order: MetricOrder[] = [
            { direction: plan.orderDirection, field: plan.orderField },
            { direction: 'asc', field: 'units' },
        ]
        return {
            edgeQuality: { ok: true, value: { approximate: true, sampleRate: 0 } },
            filled: { ok: true, value: modelFillRows(plan, inputRows) },
            inputUnmodified: true,
            mergedQuality: {
                ok: true,
                value: modelMergeQuality(materializeQualities(plan.qualities)),
            },
            multiSorted: { ok: true, value: modelSortRows(inputRows, order) },
            qualityPredicates: {
                ok: true,
                value: {
                    badFlag: false,
                    badRate: false,
                    badRateNeg: false,
                    badSource: false,
                    badWarn: false,
                    badWarnNumCode: false,
                    nonObj: false,
                    valid: true,
                    validOneRate: true,
                    validZeroRate: true,
                },
            },
            singleSorted: {
                ok: true,
                value: modelSortRows(inputRows, [
                    { direction: plan.orderDirection, field: plan.orderField },
                ]),
            },
        }
    },
    driver: (plan, observe) => {
        try {
            const inputRows = materializeInputRows(plan)
            const snapshot = structuredClone(inputRows)
            const singleOrder: MetricOrder[] = [
                { direction: plan.orderDirection, field: plan.orderField },
            ]
            const multiOrder: MetricOrder[] = [
                { direction: plan.orderDirection, field: plan.orderField },
                { direction: 'asc', field: 'units' },
            ]
            observe(
                'singleSorted',
                capture(() => sortRows(inputRows, singleOrder)),
            )
            observe(
                'multiSorted',
                capture(() => sortRows(inputRows, multiOrder)),
            )
            observe('inputUnmodified', JSON.stringify(inputRows) === JSON.stringify(snapshot))

            const to =
                plan.grain === 'hour' ? '2026-08-01T04:00:00.000Z' : '2026-08-03T00:00:00.000Z'
            observe(
                'filled',
                capture(() =>
                    fillRows(inputRows, {
                        grain: plan.grain,
                        ...(plan.limit !== undefined ? { limit: plan.limit } : {}),
                        metrics: ['spent', 'units'],
                        order: plan.hasOrder ? singleOrder : [],
                        time: { from: '2026-08-01T00:00:00.000Z', to },
                        timezone: plan.timezone,
                        value: plan.fillMissing,
                    }),
                ),
            )
            observe(
                'qualityPredicates',
                capture(() => ({
                    badFlag: isQuality({ sampled: 'yes' }),
                    badRate: isQuality({ sampleRate: 1.5 }),
                    badRateNeg: isQuality({ sampleRate: -0.1 }),
                    badSource: isQuality({ source: 'edge' }),
                    badWarn: isQuality({ warnings: [{ code: 'W' }] }),
                    badWarnNumCode: isQuality({ warnings: [{ code: 1, message: 'm' }] }),
                    nonObj: isQuality('bad'),
                    valid: isQuality({
                        approximate: false,
                        partial: true,
                        sampled: true,
                        sampleRate: 0.5,
                        source: 'mixed',
                        thresholded: false,
                        warnings: [{ code: 'INSIGHT_W6001', message: 'Sampled' }],
                    }),
                    validOneRate: isQuality({ sampleRate: 1 }),
                    validZeroRate: isQuality({ sampleRate: 0 }),
                })),
            )
            observe(
                'mergedQuality',
                capture(() => mergeQuality(materializeQualities(plan.qualities))),
            )
            observe(
                'edgeQuality',
                capture(() => mergeQuality([{ approximate: true, sampleRate: 0, warnings: [] }])),
            )
        } catch (error) {
            observe('driverError', {
                errorName: error instanceof Error ? error.name : 'non-error',
                message: error instanceof Error ? error.message : String(error),
            })
        }
    },
    reached: rowsQualityStates,
    check: (_plan, observations: ReadonlyArray<Observation>, expected) => {
        const byCheckpoint = new Map(observations.map((obs) => [obs.checkpoint, obs.value]))
        return (
            differs(
                'driverError',
                'rows/quality driver must not throw uncaught',
                byCheckpoint.get('driverError'),
                undefined,
            ) ??
            differs(
                'inputUnmodified',
                'sortRows does not mutate input rows',
                byCheckpoint.get('inputUnmodified'),
                expected.inputUnmodified,
            ) ??
            differs(
                'singleSorted',
                'sortRows places nulls last and breaks ties by time',
                byCheckpoint.get('singleSorted'),
                expected.singleSorted,
            ) ??
            differs(
                'multiSorted',
                'sortRows honors multi-column ordering',
                byCheckpoint.get('multiSorted'),
                expected.multiSorted,
            ) ??
            differs(
                'filled',
                'fillRows creates missing zoned buckets before ordering and limiting',
                byCheckpoint.get('filled'),
                expected.filled,
            ) ??
            differs(
                'qualityPredicates',
                'isQuality rejects malformed flags, rates, sources, and warnings',
                byCheckpoint.get('qualityPredicates'),
                expected.qualityPredicates,
            ) ??
            differs(
                'mergedQuality',
                'mergeQuality folds flags, lowest sampleRate, conservative source, and deduped warnings',
                byCheckpoint.get('mergedQuality'),
                expected.mergedQuality,
            ) ??
            differs(
                'edgeQuality',
                'mergeQuality honors approximate-only and zero sampleRate',
                byCheckpoint.get('edgeQuality'),
                expected.edgeQuality,
            ) ??
            pass
        )
    },
    calibrations: [
        {
            name: 'rejects missing truncated bit on direct fill limit',
            law: 'fillRows creates missing zoned buckets before ordering and limiting',
            history: { constructed: 'direct-early-limit-truncates' },
            corrupt: (trace) =>
                trace.map((obs) => {
                    if (
                        obs.checkpoint === 'filled' &&
                        typeof obs.value === 'object' &&
                        obs.value !== null &&
                        'value' in obs.value &&
                        typeof obs.value.value === 'object' &&
                        obs.value.value !== null &&
                        'rows' in obs.value.value
                    ) {
                        return {
                            ...obs,
                            value: {
                                ok: true,
                                value: { rows: obs.value.value.rows, truncated: false },
                            },
                        }
                    }
                    return obs
                }),
        },
        {
            name: 'rejects treating missing Quality part as history instead of mixed',
            law: 'mergeQuality folds flags, lowest sampleRate, conservative source, and deduped warnings',
            history: { constructed: 'nulls-and-missing-quality-source' },
            corrupt: (trace) =>
                trace.map((obs) => {
                    if (
                        obs.checkpoint === 'mergedQuality' &&
                        typeof obs.value === 'object' &&
                        obs.value !== null &&
                        'value' in obs.value &&
                        typeof obs.value.value === 'object' &&
                        obs.value.value !== null
                    ) {
                        return {
                            ...obs,
                            value: { ok: true, value: { ...obs.value.value, source: 'history' } },
                        }
                    }
                    return obs
                }),
        },
    ],
})

oracleProperty({
    owns: ['src/core/rows.ts'],
    id: 'fill-rows-bucket-cap',
    law: {
        statement:
            'For any range whose grain step count is 100,000, fillRows succeeds; past 100,000 buckets, fillRows throws INSIGHT_Q2001.',
        authority: queryAuthority,
        limits: 'Enumerates ranges with exactly 100,000 and >100,000 minute buckets.',
    },
    histories: {
        enumerated: [
            {
                expectOk: true,
                from: '2026-01-01T00:00:00.000Z',
                grain: 'minute',
                to: '2026-03-11T10:40:00.000Z',
            },
            {
                expectOk: false,
                from: '2026-01-01T00:00:00.000Z',
                grain: 'minute',
                to: '2026-05-01T00:00:00.000Z',
            },
        ] as const,
        states: ['at-100k-buckets', 'exceeds-100k-buckets'],
    },
    model: (range) =>
        range.expectOk
            ? { ok: true, value: { rowCount: 100_000, truncated: false } }
            : { code: 'INSIGHT_Q2001', ok: false, provider: false },
    driver: (range, observe) => {
        observe(
            'overflowOutcome',
            capture(() => {
                const filled = fillRows([], {
                    grain: range.grain,
                    metrics: ['spent'],
                    order: [],
                    time: { from: range.from, to: range.to },
                    timezone: 'UTC',
                    value: 0,
                })
                return { rowCount: filled.rows.length, truncated: filled.truncated }
            }),
        )
    },
    reached: (range) => [range.expectOk ? 'at-100k-buckets' : 'exceeds-100k-buckets'],
    check: (_plan, observations: ReadonlyArray<Observation>, expected) => {
        const actual = observations.find((obs) => obs.checkpoint === 'overflowOutcome')?.value
        return (
            differs(
                'overflowOutcome',
                'fillRows enforces the 100,000-bucket safety cap',
                actual,
                expected,
            ) ?? pass
        )
    },
    calibrations: [
        {
            name: 'rejects failing to throw when bucket count exceeds 100,000',
            law: 'fillRows enforces the 100,000-bucket safety cap',
            history: { enumerated: 1 },
            corrupt: (trace) =>
                trace.map((obs) =>
                    obs.checkpoint === 'overflowOutcome'
                        ? { ...obs, value: { ok: true, value: { rowCount: 0, truncated: false } } }
                        : obs,
                ),
        },
    ],
})
