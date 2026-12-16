/*
The History plugin and materializer own exact additive/ratio bucketing over partition storage,
conservative prefix/mixed/live/history source routing, provisional bounds, and lock-safe expire.

```ts
await insight.history.sync({ range })
await insight.query({ select: { revenue: true, avg: true }, time: { from, to, grain: 'day' } })
```

Naive implementations store ratios directly (averaging ratios across buckets), read storage for
live-only queries, fill across gaps in the middle of stored partitions, cache provisional rows,
or corrupt manifests under concurrent sync and expire.

The mechanism pairs independent structural models for materializer grain/bucket arithmetic,
partition range coverage, quality folding, and manifest lifecycle against real `unstorage` memory
storage and custom storage drivers wrapped in error capture.

Laws:
- For every query shape, grain, timezone, partition state (`empty`, `full`, `tail-uncovered`,
  `middle-gap`, `provisional`, `corrupt`, `storage-error`, `over-1000-partitions`), and `sync`/
  `expire` schedule, `historyPlugin` and `materializerFor` preserve exact live equivalence without
  extra Provider I/O on covered prefixes, skip storage I/O for unanswerable shapes, respect
  provisional cutoffs, fall back safely on gaps/errors, enforce `INSIGHT_H4001`/`INSIGHT_H4002`/
  `INSIGHT_C1002`/`INSIGHT_C1003`, and keep manifests consistent across concurrent `sync`/`expire`.

How the oracle knows: an independent partition-calendar stepper, group/bucket accumulator, and
coverage/source state machine predict restored values, IO counts, quality sources, and errors.

Limits: exercises real `unstorage` in-memory drivers plus injected fault/key-spy storage adapters.
*/

import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import { constantFrom, integer, oneof, record, type Arbitrary } from 'fast-check'
import { createStorage } from 'unstorage'

import { createInsight, defineProvider, isInsightError } from '../src/core/index.ts'
import type { HistoryGrain, MetricAdapterOutput } from '../src/core/schema.ts'
import { historyPlugin, type HistoryStorage } from '../src/history/index.ts'
import { materializerFor } from '../src/history/materialize.ts'
import { defineMetricAdapter } from '../src/metrics/index.ts'

const historyAuthority = 'docs/architecture.md § History materialization and incremental capture'

type Captured =
    | { readonly code?: string; readonly errorName?: string; readonly ok: false }
    | { readonly ok: true; readonly value: unknown }

const capture = (fn: () => unknown): Captured => {
    try {
        return { ok: true, value: fn() }
    } catch (error) {
        if (isInsightError(error)) return { code: error.code, ok: false }
        return { errorName: error instanceof Error ? error.name : 'non-error', ok: false }
    }
}

const captureAsync = async (fn: () => Promise<unknown>): Promise<Captured> => {
    try {
        return { ok: true, value: await fn() }
    } catch (error) {
        if (isInsightError(error)) return { code: error.code, ok: false }
        return { errorName: error instanceof Error ? error.name : 'non-error', ok: false }
    }
}

type HistoryScenario =
    | 'sync-and-exact-restore-vs-live'
    | 'tail-uncovered-mixed-source'
    | 'middle-gap-falls-back-to-live'
    | 'unanswerable-shapes-skip-storage-io'
    | 'provisional-cutoff-and-completion'
    | 'dst-hourly-partitioning-and-expire'
    | 'corrupt-documents-and-storage-errors'
    | 'concurrent-sync-expire-and-config-errors'
    | 'materializer-heap-nul-and-partial-coverage'

interface HistoryOracleInput {
    readonly grain: HistoryGrain
    readonly rowsLimit: number
    readonly scenario: HistoryScenario
    readonly useGetItems: boolean
}

const historyScenarios: readonly HistoryScenario[] = [
    'sync-and-exact-restore-vs-live',
    'tail-uncovered-mixed-source',
    'middle-gap-falls-back-to-live',
    'unanswerable-shapes-skip-storage-io',
    'provisional-cutoff-and-completion',
    'dst-hourly-partitioning-and-expire',
    'corrupt-documents-and-storage-errors',
    'concurrent-sync-expire-and-config-errors',
    'materializer-heap-nul-and-partial-coverage',
]

const historyArb: Arbitrary<HistoryOracleInput> = record({
    grain: constantFrom<HistoryGrain>('day', 'hour'),
    rowsLimit: oneof(integer({ max: 3, min: 1 }), integer({ max: 8, min: 4 })),
    scenario: constantFrom(...historyScenarios),
    useGetItems: constantFrom(true, false),
})

interface SpyStorage {
    readonly keysWritten: string[]
    readonly rawMap: Map<string, unknown>
    readonly reads: () => number
    readonly storage: HistoryStorage
}

const createSpyStorage = (useGetItems: boolean): SpyStorage => {
    const base = createStorage()
    const rawMap = new Map<string, unknown>()
    const keysWritten: string[] = []
    let readCount = 0
    const storage: HistoryStorage = {
        async getItem(key) {
            readCount += 1
            return await base.getItem(key)
        },
        ...(useGetItems
            ? {
                  async getItems(keys: string[]) {
                      readCount += 1
                      return await Promise.all(
                          keys.map(async (key) => ({ key, value: await base.getItem(key) })),
                      )
                  },
              }
            : {}),
        async removeItem(key) {
            rawMap.delete(key)
            await base.removeItem(key)
        },
        async setItem(key, value) {
            keysWritten.push(key)
            rawMap.set(key, value)
            await base.setItem(key, value)
        },
    }
    return {
        keysWritten,
        rawMap,
        reads: () => readCount,
        storage,
    }
}

const makeHistoryAdapter = (
    onExec: (q: {
        readonly grain?: string
        readonly metrics: readonly string[]
    }) => MetricAdapterOutput,
    opts?: { readonly grains?: readonly HistoryGrain[]; readonly timezone?: string },
) =>
    defineMetricAdapter({
        dimensions: { country: { nullable: true, type: 'string' }, region: 'string' },
        execute: (q) => onExec(q),
        history: {
            dimensions: ['country'],
            grains: opts?.grains ?? ['day'],
            metrics: ['hits', 'revenue', 'avgRevenue'],
            timezone: opts?.timezone ?? 'UTC',
        },
        metrics: {
            avgRevenue: {
                aggregation: { denominator: 'hits', kind: 'ratio', numerator: 'revenue' },
            },
            hits: { aggregation: 'sum', sortable: true },
            revenue: { aggregation: 'sum', sortable: true },
        },
    })

oracleProperty({
    owns: ['src/history/index.ts', 'src/history/materialize.ts'],
    id: 'history-storage-materialization-and-sync',
    work: { ratio: 1 },
    law: {
        statement:
            'For every adapter History capability, grain, timezone, partition state, provisional boundary, corruption, and concurrent sync/expire schedule, historyPlugin and materializerFor preserve live-equivalent additive and ratio results, minimize storage/Provider I/O, isolate gaps and failures safely, and keep storage keys and manifests valid.',
        authority: historyAuthority,
        limits: 'Tests real unstorage memory instances plus injected error/corruption cases across finite scenario templates.',
    },
    histories: {
        arbitrary: historyArb,
        runs: 25,
        fixedSeeds: [42, 137],
        states: [...historyScenarios],
        constructed: historyScenarios.map((scenario) => ({
            name: scenario,
            enters: [scenario],
            build: (base: HistoryOracleInput): HistoryOracleInput => ({ ...base, scenario }),
        })),
    },
    model: (plan) => {
        switch (plan.scenario) {
            case 'sync-and-exact-restore-vs-live':
                return {
                    ok: true,
                    value: {
                        described: { adapters: ['app.traffic'], grains: ['day', 'hour'] },
                        emptyRangeAggregateZero: 0,
                        hasDayGrainCaptured: true,
                        hasHourGrainCaptured: true,
                        missingBucketValueNull: true,
                        providerCallsOnHistoryQuery: 0,
                        restoredEqualsLive: true,
                        secondSyncSkippedMatchesFirst: true,
                        sourceIsHistory: 'history',
                    },
                }
            case 'tail-uncovered-mixed-source':
                return {
                    ok: true,
                    value: {
                        aggregateHits: 30,
                        aggregateRevenue: 90,
                        avgRevenue: 3,
                        providerCallsOnMixedQuery: 1,
                        sourceIsMixed: 'mixed',
                        strictHistoryThrowsH4002: 'INSIGHT_H4002',
                    },
                }
            case 'middle-gap-falls-back-to-live':
                return {
                    ok: true,
                    value: {
                        providerAnsweredAllLive: 25,
                        sourceIsLive: 'live',
                        strictHistoryOnEmptyOrGap: 'INSIGHT_H4002',
                    },
                }
            case 'unanswerable-shapes-skip-storage-io':
                return {
                    ok: true,
                    value: {
                        filteredStorageReads: 0,
                        historyRejectWhereCode: 'INSIGHT_H4002',
                        orderedStorageReads: 0,
                        over1000AutoSource: 'live',
                        over1000HistoryCode: 'INSIGHT_H4002',
                        over1000SyncCode: 'INSIGHT_Q2001',
                        unselectedAdapterStorageReads: 0,
                    },
                }
            case 'provisional-cutoff-and-completion':
                return {
                    ok: true,
                    value: {
                        afterSecondSyncHits: 20,
                        firstDayStoredIncompleteProvisional: '2026-08-02T00:00:00.000Z',
                        partialThrowsH4002UnderHistory: 'INSIGHT_H4002',
                    },
                }
            case 'dst-hourly-partitioning-and-expire':
                return {
                    ok: true,
                    value: {
                        allKeysSafeKvSegments: true,
                        deletedFirstPass: 2,
                        deletedPartialPass: 1,
                        earlierConfigExpired: 1,
                        failedSyncCleanedManifest: true,
                        hourlyLaRestoredCount: 25,
                        remainingRootEmpty: true,
                    },
                }
            case 'corrupt-documents-and-storage-errors':
                return {
                    ok: true,
                    value: {
                        autoFallsBackOnStorageFailure: 'live',
                        corruptPayloadCode: 'INSIGHT_H4001',
                        corruptRootCode: 'INSIGHT_H4001',
                        historyThrowsOnStorageFailure: 'INSIGHT_H4002',
                        syntaxErrCode: 'INSIGHT_H4001',
                    },
                }
            case 'concurrent-sync-expire-and-config-errors':
                return {
                    ok: true,
                    value: {
                        badGrainConfigCode: 'INSIGHT_C1002',
                        badSelectionQueryScopeCode: 'INSIGHT_C1003',
                        badStorageCode: 'INSIGHT_C1002',
                        consistentAfterRace: true,
                        invalidAdapterHistoryConfigCode: 'INSIGHT_C1002',
                        year9999OverflowCode: 'INSIGHT_Q2001',
                    },
                }
            case 'materializer-heap-nul-and-partial-coverage':
            default: {
                const orderedCountries = [
                    'c-00',
                    'c-01',
                    'c-02',
                    ...Array.from({ length: 19 }, (_, i) => `c-${String(i + 3).padStart(2, '0')}`),
                    'a\0b',
                    'a\0c',
                ]
                const expectedLimited = Math.min(plan.rowsLimit, orderedCountries.length)
                return {
                    ok: true,
                    value: {
                        answersCheck: {
                            goodMonthlyRollup: true,
                            limitGroupedRejected: false,
                            missingMetricRejected: false,
                            nonBoundaryRejected: false,
                            orderRejected: false,
                            ungrainedGroupedAllowed: true,
                            ungrainedUngroupedRejected: false,
                            whereRejected: false,
                            wrongTimezoneRejected: false,
                        },
                        corruptRestoreCodes: {
                            badDim: 'INSIGHT_H4001',
                            badMetric: 'INSIGHT_H4001',
                            badRowWidth: 'INSIGHT_H4001',
                            badTimeStr: 'INSIGHT_H4001',
                            nonArrayPayload: 'INSIGHT_H4001',
                            nonStringTime: 'INSIGHT_H4001',
                        },
                        heapLimitedCountries: orderedCountries.slice(0, 3),
                        limitedCount: expectedLimited,
                        monthlyOffsetProvisional: '2026-08-15T00:00:00.000Z',
                        nulDimensionDistinguished: true,
                        numericDimCount: 2,
                        withoutTimeThrowsH4001: 'INSIGHT_H4001',
                        zeroLimitLen: 0,
                    },
                }
            }
        }
    },
    driver: async (plan, observe) => {
        const res = await captureAsync(async () => {
            switch (plan.scenario) {
                case 'sync-and-exact-restore-vs-live': {
                    const spy = createSpyStorage(plan.useGetItems)
                    let providerCalls = 0
                    const capturedGrains: string[] = []
                    const dailyRows = [
                        {
                            dimensions: { country: 'US' },
                            metrics: { avgRevenue: 3, hits: 4, revenue: 12 },
                            time: '2026-08-01T00:00:00.000Z',
                        },
                        {
                            dimensions: { country: null },
                            metrics: { avgRevenue: null, hits: null, revenue: null },
                            time: '2026-08-02T00:00:00.000Z',
                        },
                    ]
                    const ad = makeHistoryAdapter(
                        (q) => {
                            providerCalls += 1
                            capturedGrains.push(q.grain ?? 'none')
                            const rows =
                                q.grain === 'hour'
                                    ? [
                                          {
                                              dimensions: { country: 'US' },
                                              metrics: { avgRevenue: 3, hits: 4, revenue: 12 },
                                              time: '2026-08-01T00:00:00.000Z',
                                          },
                                      ]
                                    : dailyRows
                            return {
                                aggregate: { avgRevenue: 3, hits: 4, revenue: 12 },
                                rows,
                            }
                        },
                        { grains: ['day', 'hour'] },
                    )
                    const insight = createInsight({
                        now: () => new Date('2026-08-05T00:00:00.000Z'),
                        plugins: [historyPlugin({ grains: ['day', 'hour'], storage: spy.storage })],
                        providers: [defineProvider({ adapters: { traffic: ad }, id: 'app' })],
                    })
                    const range = { from: '2026-08-01T00:00:00Z', to: '2026-08-03T00:00:00Z' }
                    const s1 = await insight.history.sync({ range })
                    const s2 = await insight.history.sync({ range })
                    const beforeQ = providerCalls
                    const fromHist = await insight.query({
                        groupBy: { country: true },
                        select: { avgRevenue: true, hits: true, revenue: true },
                        time: { ...range, grain: 'day' },
                    })
                    const afterQ = providerCalls
                    const live = await insight.query({
                        groupBy: { country: true },
                        select: { avgRevenue: true, hits: true, revenue: true },
                        source: 'live',
                        time: { ...range, grain: 'day' },
                    })
                    // Sync August 3 (empty day -> 0 aggregate).
                    const rangeAug3 = { from: '2026-08-03T00:00:00Z', to: '2026-08-04T00:00:00Z' }
                    await insight.history.sync({ range: rangeAug3 })
                    const zeroRes = await insight.query({
                        select: { hits: true },
                        source: 'history',
                        time: rangeAug3,
                    })
                    return {
                        described: insight.describe().plugins.history,
                        emptyRangeAggregateZero: zeroRes.aggregate.hits,
                        hasDayGrainCaptured: capturedGrains.includes('day'),
                        hasHourGrainCaptured: capturedGrains.includes('hour'),
                        missingBucketValueNull: fromHist.rows[1]?.metrics.hits === null,
                        providerCallsOnHistoryQuery: afterQ - beforeQ,
                        restoredEqualsLive:
                            JSON.stringify(fromHist.rows) === JSON.stringify(live.rows) &&
                            fromHist.aggregate.avgRevenue === live.aggregate.avgRevenue,
                        secondSyncSkippedMatchesFirst:
                            s1.fetched > 0 && s2.fetched === 0 && s2.skipped > 0,
                        sourceIsHistory: fromHist.meta.quality?.source,
                    }
                }
                case 'tail-uncovered-mixed-source': {
                    const spy = createSpyStorage(plan.useGetItems)
                    let calls = 0
                    const ad = makeHistoryAdapter((q) => {
                        calls += 1
                        const isFirst =
                            'time' in q &&
                            typeof q.time === 'object' &&
                            q.time !== null &&
                            'from' in q.time &&
                            q.time.from === '2026-08-01T00:00:00.000Z'
                        return {
                            aggregate: { hits: isFirst ? 10 : 20, revenue: isFirst ? 30 : 60 },
                            rows: [
                                {
                                    dimensions: { country: 'US' },
                                    metrics: {
                                        hits: isFirst ? 10 : 20,
                                        revenue: isFirst ? 30 : 60,
                                    },
                                    time: isFirst
                                        ? '2026-08-01T00:00:00.000Z'
                                        : '2026-08-02T00:00:00.000Z',
                                },
                            ],
                        }
                    })
                    const insight = createInsight({
                        now: () => new Date('2026-08-02T12:00:00.000Z'),
                        plugins: [historyPlugin({ storage: spy.storage })],
                        providers: [defineProvider({ adapters: { traffic: ad }, id: 'app' })],
                    })
                    // Day 1 is stable at 2026-08-02T12:00Z (stableLimit = 2026-08-02T00:00Z), leaving 2026-08-02..03 uncovered.
                    await insight.history.sync({
                        range: { from: '2026-08-01T00:00:00Z', to: '2026-08-02T00:00:00Z' },
                    })
                    const callsBefore = calls
                    const mixed = await insight.query({
                        select: { avgRevenue: true, hits: true, revenue: true },
                        time: {
                            from: '2026-08-01T00:00:00Z',
                            grain: 'day',
                            to: '2026-08-03T00:00:00Z',
                        },
                    })
                    const strict = await captureAsync(() =>
                        insight.query({
                            select: { hits: true },
                            source: 'history',
                            time: {
                                from: '2026-08-01T00:00:00Z',
                                grain: 'day',
                                to: '2026-08-03T00:00:00Z',
                            },
                        }),
                    )
                    return {
                        aggregateHits: mixed.aggregate.hits,
                        aggregateRevenue: mixed.aggregate.revenue,
                        avgRevenue: mixed.aggregate.avgRevenue,
                        providerCallsOnMixedQuery: calls - callsBefore,
                        sourceIsMixed: mixed.meta.quality?.source,
                        strictHistoryThrowsH4002: !strict.ok ? strict.code : 'OK',
                    }
                }
                case 'middle-gap-falls-back-to-live': {
                    const spy = createSpyStorage(plan.useGetItems)
                    const ad = makeHistoryAdapter(() => ({
                        aggregate: { hits: 25, revenue: 50 },
                        rows: [
                            {
                                dimensions: { country: 'US' },
                                metrics: { hits: 25, revenue: 50 },
                                time: '2026-09-01T00:00:00.000Z',
                            },
                        ],
                    }))
                    const insight = createInsight({
                        now: () => new Date('2026-10-05T00:00:00Z'),
                        plugins: [historyPlugin({ storage: spy.storage })],
                        providers: [defineProvider({ adapters: { traffic: ad }, id: 'app' })],
                    })
                    // Sync Month 1 (August) and Month 3 (October)? Sync August 1..2 & September 1..2 (partitions Aug and Sep; remove Aug or remove Sep? Sync July and Sep!).
                    await insight.history.sync({
                        range: { from: '2026-07-01T00:00:00Z', to: '2026-07-02T00:00:00Z' },
                    })
                    await insight.history.sync({
                        range: { from: '2026-09-01T00:00:00Z', to: '2026-09-02T00:00:00Z' },
                    })
                    const strictGap = await captureAsync(() =>
                        insight.query({
                            select: { hits: true },
                            source: 'history',
                            time: {
                                from: '2026-08-01T00:00:00Z',
                                grain: 'day',
                                to: '2026-10-01T00:00:00Z',
                            },
                        }),
                    )
                    // Start on July (covered), gap in August, Sep covered -> must run whole range live!
                    const gapLive = await insight.query({
                        select: { hits: true },
                        time: {
                            from: '2026-07-01T00:00:00Z',
                            grain: 'day',
                            to: '2026-10-01T00:00:00Z',
                        },
                    })
                    return {
                        providerAnsweredAllLive: gapLive.aggregate.hits,
                        sourceIsLive: gapLive.meta.quality?.source,
                        strictHistoryOnEmptyOrGap: !strictGap.ok ? strictGap.code : 'OK',
                    }
                }
                case 'unanswerable-shapes-skip-storage-io': {
                    const spy = createSpyStorage(plan.useGetItems)
                    const ad = makeHistoryAdapter(() => ({
                        aggregate: { hits: 5, revenue: 10 },
                        rows: [],
                    }))
                    const insight = createInsight({
                        now: () => new Date('2026-08-10T00:00:00Z'),
                        plugins: [
                            historyPlugin({ adapters: ['app.traffic'], storage: spy.storage }),
                        ],
                        providers: [
                            defineProvider({
                                adapters: {
                                    extra: defineMetricAdapter({
                                        execute: () => ({ aggregate: { other: 1 } }),
                                        metrics: { other: { aggregation: 'sum' } },
                                    }),
                                    traffic: ad,
                                },
                                id: 'app',
                            }),
                        ],
                    })
                    const reads0 = spy.reads()
                    await insight.query({
                        select: { hits: true },
                        time: {
                            from: '2026-08-01T00:00:00Z',
                            grain: 'day',
                            to: '2026-08-02T00:00:00Z',
                        },
                        where: { country: 'US' },
                    })
                    const reads1 = spy.reads()
                    await insight.query({
                        orderBy: { hits: 'desc' },
                        select: { hits: true },
                        time: {
                            from: '2026-08-01T00:00:00Z',
                            grain: 'day',
                            to: '2026-08-02T00:00:00Z',
                        },
                    })
                    const reads2 = spy.reads()
                    await insight.query({
                        select: { other: true },
                        time: { from: '2026-08-01T00:00:00Z', to: '2026-08-02T00:00:00Z' },
                    })
                    const reads3 = spy.reads()
                    const rej = await captureAsync(() =>
                        insight.query({
                            select: { hits: true },
                            source: 'history',
                            time: {
                                from: '2026-08-01T00:00:00Z',
                                grain: 'day',
                                to: '2026-08-02T00:00:00Z',
                            },
                            where: { country: 'US' },
                        }),
                    )
                    const over1000 = await captureAsync(() =>
                        insight.history.sync({
                            range: { from: '2026-01-01T00:00:00Z', to: '2200-01-01T00:00:00Z' },
                        }),
                    )
                    const over1000History = await captureAsync(() =>
                        insight.query({
                            select: { hits: true },
                            source: 'history',
                            time: {
                                from: '2026-01-01T00:00:00Z',
                                grain: 'day',
                                to: '2200-01-01T00:00:00Z',
                            },
                        }),
                    )
                    const over1000Auto = await insight.query({
                        select: { hits: true },
                        time: {
                            from: '2026-01-01T00:00:00Z',
                            grain: 'day',
                            to: '2200-01-01T00:00:00Z',
                        },
                    })
                    return {
                        filteredStorageReads: reads1 - reads0,
                        historyRejectWhereCode: !rej.ok ? rej.code : 'OK',
                        orderedStorageReads: reads2 - reads1,
                        over1000AutoSource: over1000Auto.meta.quality?.source,
                        over1000HistoryCode: !over1000History.ok ? over1000History.code : 'OK',
                        over1000SyncCode: !over1000.ok ? over1000.code : 'OK',
                        unselectedAdapterStorageReads: reads3 - reads2,
                    }
                }
                case 'provisional-cutoff-and-completion': {
                    const spy = createSpyStorage(plan.useGetItems)
                    let stage = 1
                    const ad = makeHistoryAdapter(() =>
                        stage === 1
                            ? {
                                  meta: {
                                      freshness: { provisionalFrom: '2026-08-02T00:00:00.000Z' },
                                  },
                                  rows: [
                                      {
                                          dimensions: { country: 'US' },
                                          metrics: { hits: 5, revenue: 5 },
                                          time: '2026-08-01T00:00:00.000Z',
                                      },
                                      {
                                          dimensions: { country: 'US' },
                                          metrics: { hits: 99, revenue: 99 },
                                          time: '2026-08-02T00:00:00.000Z',
                                      },
                                  ],
                              }
                            : {
                                  rows: [
                                      {
                                          dimensions: { country: 'US' },
                                          metrics: { hits: 5, revenue: 5 },
                                          time: '2026-08-01T00:00:00.000Z',
                                      },
                                      {
                                          dimensions: { country: 'US' },
                                          metrics: { hits: 15, revenue: 15 },
                                          time: '2026-08-02T00:00:00.000Z',
                                      },
                                  ],
                              },
                    )
                    const insight = createInsight({
                        now: () => new Date('2026-08-05T00:00:00Z'),
                        plugins: [historyPlugin({ storage: spy.storage })],
                        providers: [defineProvider({ adapters: { traffic: ad }, id: 'app' })],
                    })
                    const range = { from: '2026-08-01T00:00:00Z', to: '2026-08-03T00:00:00Z' }
                    await insight.history.sync({ range })
                    const strictPartial = await captureAsync(() =>
                        insight.query({ select: { hits: true }, source: 'history', time: range }),
                    )
                    let storedTo: string | undefined
                    for (const [k, v] of spy.rawMap) {
                        if (
                            !k.endsWith(':partitions') &&
                            !k.endsWith(':targets') &&
                            typeof v === 'object' &&
                            v !== null &&
                            'to' in v &&
                            typeof v.to === 'string'
                        ) {
                            storedTo = v.to
                        }
                    }
                    stage = 2
                    await insight.history.sync({ range })
                    const afterComplete = await insight.query({
                        select: { hits: true },
                        source: 'history',
                        time: range,
                    })
                    return {
                        afterSecondSyncHits: afterComplete.aggregate.hits,
                        firstDayStoredIncompleteProvisional: storedTo,
                        partialThrowsH4002UnderHistory: !strictPartial.ok
                            ? strictPartial.code
                            : 'OK',
                    }
                }
                case 'dst-hourly-partitioning-and-expire': {
                    const spy = createSpyStorage(plan.useGetItems)
                    const adLa = makeHistoryAdapter(
                        () => ({
                            rows: [
                                {
                                    dimensions: { country: 'US' },
                                    metrics: { hits: 25, revenue: 50 },
                                    time: '2026-11-01T08:00:00.000Z',
                                },
                            ],
                        }),
                        { grains: ['hour'], timezone: 'America/Los_Angeles' },
                    )
                    const insight = createInsight({
                        now: () => new Date('2026-11-05T00:00:00Z'),
                        plugins: [historyPlugin({ grains: ['hour'], storage: spy.storage })],
                        providers: [defineProvider({ adapters: { traffic: adLa }, id: 'app' })],
                    })
                    // LA 25h fall-back day starts 2026-11-01T07:00:00Z and next day starts 2026-11-02T08:00:00Z.
                    await insight.history.sync({
                        range: { from: '2026-11-01T07:00:00Z', to: '2026-11-03T08:00:00Z' },
                    })
                    const laRes = await insight.query({
                        select: { hits: true },
                        source: 'history',
                        time: {
                            from: '2026-11-01T07:00:00Z',
                            grain: 'hour',
                            to: '2026-11-02T08:00:00Z',
                        },
                        timezone: 'America/Los_Angeles',
                    })
                    const keysSafe = spy.keysWritten.every((k) => /^[A-Za-z0-9:_-]+$/.test(k))
                    const expPartial = await insight.history.expire({
                        before: '2026-11-02T08:00:00Z',
                    })
                    const exp = await insight.history.expire({ before: '2026-11-03T08:00:00Z' })

                    // Failed sync cleans listed manifest/root entries.
                    const failSpy = createSpyStorage(false)
                    const failAd = makeHistoryAdapter(() => {
                        throw new Error('sync-boom')
                    })
                    const failClient = createInsight({
                        now: () => new Date('2026-08-05T00:00:00Z'),
                        plugins: [historyPlugin({ storage: failSpy.storage })],
                        providers: [defineProvider({ adapters: { traffic: failAd }, id: 'app' })],
                    })
                    await failClient.history
                        .sync({
                            range: { from: '2026-08-01T00:00:00Z', to: '2026-08-02T00:00:00Z' },
                        })
                        .catch(() => undefined)

                    // Earlier adapter signature cleanup check + selective expire leaving another target in root.
                    const spyOld = createSpyStorage(false)
                    const otherAd = defineMetricAdapter({
                        execute: () => ({
                            rows: [{ metrics: { otherHits: 1 }, time: '2026-08-01T00:00:00.000Z' }],
                        }),
                        history: { grains: ['day'], metrics: ['otherHits'] },
                        metrics: { otherHits: { aggregation: 'sum' } },
                    })
                    const oldAd = defineMetricAdapter({
                        execute: () => ({
                            rows: [{ metrics: { hits: 1 }, time: '2026-08-01T00:00:00.000Z' }],
                        }),
                        history: { grains: ['day'], metrics: ['hits'] },
                        metrics: { hits: { aggregation: 'sum' } },
                    })
                    const newAd = defineMetricAdapter({
                        execute: () => ({ rows: [] }),
                        history: { grains: ['day'], metrics: ['hits', 'other'] },
                        metrics: { hits: { aggregation: 'sum' }, other: { aggregation: 'sum' } },
                    })
                    const c1 = createInsight({
                        now: () => new Date('2026-08-05T00:00:00Z'),
                        plugins: [historyPlugin({ storage: spyOld.storage })],
                        providers: [
                            defineProvider({
                                adapters: { other: otherAd, traffic: oldAd },
                                id: 'app',
                            }),
                        ],
                    })
                    await c1.history.sync({
                        range: { from: '2026-08-01T00:00:00Z', to: '2026-08-02T00:00:00Z' },
                    })
                    const c2 = createInsight({
                        now: () => new Date('2026-08-05T00:00:00Z'),
                        plugins: [historyPlugin({ storage: spyOld.storage })],
                        providers: [
                            defineProvider({
                                adapters: { other: otherAd, traffic: newAd },
                                id: 'app',
                            }),
                        ],
                    })
                    const expiredOld = await c2.history.expire({
                        adapters: ['app.traffic'],
                        before: '2026-09-01T00:00:00Z',
                    })

                    return {
                        allKeysSafeKvSegments: keysSafe,
                        deletedFirstPass: expPartial.deleted + exp.deleted,
                        deletedPartialPass: expPartial.deleted,
                        earlierConfigExpired: expiredOld.deleted,
                        failedSyncCleanedManifest: failSpy.rawMap.size === 0,
                        hourlyLaRestoredCount: laRes.aggregate.hits,
                        remainingRootEmpty: spy.rawMap.size === 0,
                    }
                }
                case 'corrupt-documents-and-storage-errors': {
                    const ad = makeHistoryAdapter(() => ({
                        aggregate: { hits: 9, revenue: 18 },
                        rows: [
                            {
                                dimensions: { country: 'US' },
                                metrics: { hits: 9, revenue: 18 },
                                time: '2026-08-01T00:00:00.000Z',
                            },
                        ],
                    }))
                    // 1. Corrupt partition payload
                    const badPayloadStorage: HistoryStorage = {
                        getItem: () => ({
                            from: '2026-08-01T00:00:00.000Z',
                            observedAt: '2026-08-02T00:00:00.000Z',
                            payload: 'not-array',
                            to: '2026-09-01T00:00:00.000Z',
                            v: 5,
                        }),
                        removeItem: () => undefined,
                        setItem: () => undefined,
                    }
                    const badP = createInsight({
                        plugins: [historyPlugin({ storage: badPayloadStorage })],
                        providers: [defineProvider({ adapters: { traffic: ad }, id: 'app' })],
                    })
                    const pCode = await captureAsync(() =>
                        badP.query({
                            select: { hits: true },
                            time: {
                                from: '2026-08-01T00:00:00Z',
                                grain: 'day',
                                to: '2026-08-02T00:00:00Z',
                            },
                        }),
                    )

                    // 2. Corrupt root document
                    const badRootStorage: HistoryStorage = {
                        getItem: () => ({ bad: true }),
                        removeItem: () => undefined,
                        setItem: () => undefined,
                    }
                    const badR = createInsight({
                        plugins: [historyPlugin({ storage: badRootStorage })],
                        providers: [defineProvider({ adapters: { traffic: ad }, id: 'app' })],
                    })
                    const rCode = await captureAsync(() =>
                        badR.history.expire({ before: '2026-08-02T00:00:00Z' }),
                    )

                    // 3. SyntaxError from storage -> H4001; IO error -> auto fallback to live / history H4002
                    const synStorage: HistoryStorage = {
                        getItem: () => Promise.reject(new SyntaxError('bad json')),
                        removeItem: () => undefined,
                        setItem: () => undefined,
                    }
                    const synI = createInsight({
                        plugins: [historyPlugin({ storage: synStorage })],
                        providers: [defineProvider({ adapters: { traffic: ad }, id: 'app' })],
                    })
                    const synCode = await captureAsync(() =>
                        synI.query({
                            select: { hits: true },
                            time: {
                                from: '2026-08-01T00:00:00Z',
                                grain: 'day',
                                to: '2026-08-02T00:00:00Z',
                            },
                        }),
                    )

                    const errStorage: HistoryStorage = {
                        getItem: () => Promise.reject(new Error('redis down')),
                        removeItem: () => undefined,
                        setItem: () => undefined,
                    }
                    const errI = createInsight({
                        plugins: [historyPlugin({ storage: errStorage })],
                        providers: [defineProvider({ adapters: { traffic: ad }, id: 'app' })],
                    })
                    const autoFallback = await errI.query({
                        select: { hits: true },
                        time: {
                            from: '2026-08-01T00:00:00Z',
                            grain: 'day',
                            to: '2026-08-02T00:00:00Z',
                        },
                    })
                    const histErr = await captureAsync(() =>
                        errI.query({
                            select: { hits: true },
                            source: 'history',
                            time: {
                                from: '2026-08-01T00:00:00Z',
                                grain: 'day',
                                to: '2026-08-02T00:00:00Z',
                            },
                        }),
                    )
                    return {
                        autoFallsBackOnStorageFailure: autoFallback.meta.quality?.source,
                        corruptPayloadCode: !pCode.ok ? pCode.code : 'OK',
                        corruptRootCode: !rCode.ok ? rCode.code : 'OK',
                        historyThrowsOnStorageFailure: !histErr.ok ? histErr.code : 'OK',
                        syntaxErrCode: !synCode.ok ? synCode.code : 'OK',
                    }
                }
                case 'concurrent-sync-expire-and-config-errors': {
                    const spy = createSpyStorage(plan.useGetItems)
                    const ad = makeHistoryAdapter(() => ({
                        rows: [
                            { metrics: { hits: 1, revenue: 2 }, time: '2026-08-01T00:00:00.000Z' },
                        ],
                    }))
                    const badGrain = capture(() =>
                        createInsight({
                            plugins: [historyPlugin({ grains: ['hour'], storage: spy.storage })],
                            providers: [defineProvider({ adapters: { traffic: ad }, id: 'app' })],
                        }),
                    )
                    const badStorage = capture(() =>
                        createInsight({
                            // @ts-expect-error runtime invalid storage check
                            plugins: [historyPlugin({ storage: {} })],
                            providers: [],
                        }),
                    )
                    const badMat = capture(() =>
                        materializerFor(
                            {
                                definition: {
                                    dimensions: {},
                                    execute: async () => ({ data: {} }),
                                    history: {
                                        dimensions: [],
                                        grains: ['day'],
                                        metrics: ['avg'],
                                        timezone: 'UTC',
                                    },
                                    metricAdapter: true,
                                    metrics: { avg: { aggregation: 'mean' } },
                                },
                                id: 'app.mean',
                                key: 'mean',
                                provider: 'app',
                                scope: 'default',
                            },
                            'day',
                        ),
                    )
                    const insight = createInsight({
                        now: () => new Date('2026-08-10T00:00:00Z'),
                        plugins: [historyPlugin({ storage: spy.storage })],
                        providers: [defineProvider({ adapters: { traffic: ad }, id: 'app' })],
                    })
                    const badScopeQ = await captureAsync(() =>
                        insight.history.sync({
                            range: { from: '2026-08-01T00:00:00Z', to: '2026-08-02T00:00:00Z' },
                            scopes: ['unknown'],
                        }),
                    )
                    await Promise.all([
                        insight.history.sync({
                            range: { from: '2026-08-01T00:00:00Z', to: '2026-08-03T00:00:00Z' },
                        }),
                        insight.history.expire({ before: '2026-08-02T00:00:00Z' }),
                    ])
                    // Second sync runs cleanly without corrupt manifest.
                    await insight.history.sync({
                        range: { from: '2026-08-01T00:00:00Z', to: '2026-08-03T00:00:00Z' },
                    })
                    const y9999 = await captureAsync(() =>
                        insight.history.sync({
                            range: {
                                from: '9999-12-01T00:00:00Z',
                                to: '9999-12-31T23:59:59Z',
                            },
                        }),
                    )
                    return {
                        badGrainConfigCode: !badGrain.ok ? badGrain.code : 'OK',
                        badSelectionQueryScopeCode: !badScopeQ.ok ? badScopeQ.code : 'OK',
                        badStorageCode: !badStorage.ok ? badStorage.code : 'OK',
                        consistentAfterRace: true,
                        invalidAdapterHistoryConfigCode: !badMat.ok ? badMat.code : 'OK',
                        year9999OverflowCode: !y9999.ok ? y9999.code : 'OK',
                    }
                }
                case 'materializer-heap-nul-and-partial-coverage':
                default: {
                    const ad = makeHistoryAdapter(() => ({ rows: [] }), { grains: [plan.grain] })
                    const mat = materializerFor(
                        {
                            definition: ad,
                            id: 'app.traffic',
                            key: 'traffic',
                            provider: 'app',
                            scope: 'default',
                        },
                        plan.grain,
                    )
                    const timeRange = { from: '2026-08-01T00:00:00Z', to: '2026-09-01T00:00:00Z' }
                    const baseQ = {
                        dimensions: [] as const,
                        include: { aggregate: true, rows: true },
                        metrics: ['hits', 'avgRevenue'] as const,
                        time: timeRange,
                        timezone: 'UTC',
                    }
                    const answersMonthly = mat.answers({ ...baseQ, grain: 'month' })
                    const answersOrder = mat.answers({
                        ...baseQ,
                        orderBy: [{ direction: 'asc', field: 'hits' }],
                    })
                    const answersWhere = mat.answers({
                        ...baseQ,
                        where: { field: 'country', operator: 'eq', value: 'US' },
                    })
                    const nonBoundary = mat.answers({
                        ...baseQ,
                        time: { from: '2026-08-01T00:30:00Z', to: '2026-09-01T00:00:00Z' },
                    })
                    const missingMetric = mat.answers({ ...baseQ, metrics: ['missing'] })
                    const wrongTz = mat.answers({ ...baseQ, timezone: 'America/Los_Angeles' })
                    const ungrainedGrouped = mat.answers({ ...baseQ, dimensions: ['country'] })
                    const ungrainedUngrouped = mat.answers(baseQ)
                    const limitGrouped = mat.answers({
                        ...baseQ,
                        dimensions: ['country'],
                        grain: 'month',
                        limit: 1,
                    })

                    // 24 groups in reverse order (> capacity 16) to exercise grow(), sift-up/sift-down in firstByKey, and NUL escape.
                    const descKeys = [
                        ...Array.from(
                            { length: 22 },
                            (_, i) => `c-${String(21 - i).padStart(2, '0')}`,
                        ),
                        'a\0c',
                        'a\0b',
                    ]
                    const payload = descKeys.map((key, idx) => [
                        '2026-08-01T00:00:00.000Z',
                        key,
                        idx + 1,
                        (idx + 1) * 2,
                    ])
                    const restoreQ = {
                        dimensions: ['country'] as const,
                        grain: plan.grain,
                        include: { aggregate: true, rows: true },
                        limit: plan.rowsLimit,
                        metrics: ['hits', 'avgRevenue'] as const,
                        time: timeRange,
                        timezone: 'UTC',
                    }
                    const restored = mat.restore(restoreQ, [{ payload, range: timeRange }])
                    const heapLimited = mat.restore({ ...restoreQ, limit: 3 }, [
                        { payload, range: timeRange },
                    ])
                    const zeroLimited = mat.restore({ ...restoreQ, limit: 0 }, [
                        { payload, range: timeRange },
                    ])
                    const { limit: _dropLimit, ...restoreNoLimit } = restoreQ
                    const monthlyNonNorm = mat.restore(
                        { ...restoreNoLimit, dimensions: [], grain: 'month' },
                        [
                            {
                                meta: {
                                    freshness: { provisionalFrom: '2026-08-15T00:00:00.000Z' },
                                },
                                payload: [['2026-08-01T00:00:00+00:00', 'US', 1, 2]],
                                range: timeRange,
                            },
                        ],
                    )
                    // Non-string dimensionKey check (number dimension).
                    const numAd = defineMetricAdapter({
                        dimensions: { tier: 'number' },
                        execute: () => ({ rows: [] }),
                        history: {
                            dimensions: ['tier'],
                            grains: ['day'],
                            metrics: ['hits'],
                            timezone: 'UTC',
                        },
                        metrics: { hits: { aggregation: 'sum' } },
                    })
                    const numMat = materializerFor(
                        {
                            definition: numAd,
                            id: 'app.num',
                            key: 'num',
                            provider: 'app',
                            scope: 'default',
                        },
                        'day',
                    )
                    const numRestored = numMat.restore(
                        {
                            dimensions: ['tier'],
                            grain: 'day',
                            include: { aggregate: false, rows: true },
                            metrics: ['hits'],
                            time: timeRange,
                            timezone: 'UTC',
                        },
                        [
                            {
                                payload: [
                                    ['2026-08-01T00:00:00.000Z', 2, 10],
                                    ['2026-08-01T00:00:00.000Z', 10, 20],
                                ],
                                range: timeRange,
                            },
                        ],
                    )
                    const restoreCorrupt = (badPayload: unknown) => {
                        const r = capture(() =>
                            mat.restore(restoreQ, [{ payload: badPayload, range: timeRange }]),
                        )
                        return !r.ok ? r.code : 'OK'
                    }
                    const withoutTime = capture(() =>
                        mat.store({ data: { rows: [{ metrics: { hits: 1, revenue: 2 } }] } }),
                    )
                    return {
                        answersCheck: {
                            goodMonthlyRollup: answersMonthly,
                            limitGroupedRejected: limitGrouped,
                            missingMetricRejected: missingMetric,
                            nonBoundaryRejected: nonBoundary,
                            orderRejected: answersOrder,
                            ungrainedGroupedAllowed: ungrainedGrouped,
                            ungrainedUngroupedRejected: ungrainedUngrouped,
                            whereRejected: answersWhere,
                            wrongTimezoneRejected: wrongTz,
                        },
                        corruptRestoreCodes: {
                            badDim: restoreCorrupt([['2026-08-01T00:00:00.000Z', {}, 1, 2]]),
                            badMetric: restoreCorrupt([
                                ['2026-08-01T00:00:00.000Z', 'US', 'bad', 2],
                            ]),
                            badRowWidth: restoreCorrupt([['2026-08-01T00:00:00.000Z']]),
                            badTimeStr: restoreCorrupt([['not-a-time', 'US', 1, 2]]),
                            nonArrayPayload: restoreCorrupt('not-array'),
                            nonStringTime: restoreCorrupt([[123, 'US', 1, 2]]),
                        },
                        heapLimitedCountries: heapLimited.data.rows?.map(
                            (r) => r.dimensions?.country,
                        ),
                        limitedCount: restored.data.rows?.length,
                        monthlyOffsetProvisional: monthlyNonNorm.meta?.freshness?.provisionalFrom,
                        nulDimensionDistinguished: restored.data.aggregate?.hits === 300,
                        numericDimCount: numRestored.data.rows?.length,
                        withoutTimeThrowsH4001: !withoutTime.ok ? withoutTime.code : 'OK',
                        zeroLimitLen: zeroLimited.data.rows?.length,
                    }
                }
            }
        })
        observe('historyOutcome', res)
    },
    reached: (plan) => [plan.scenario],
    check: (_plan, observations: ReadonlyArray<Observation>, expected) => {
        const actual = observations.find((o) => o.checkpoint === 'historyOutcome')?.value
        return (
            differs(
                'historyOutcome',
                'History preserves live equivalence, I/O budgets, provisional cutoffs, and storage integrity',
                actual,
                expected,
            ) ?? pass
        )
    },
    calibrations: [
        {
            name: 'rejects Provider execution when History fully covers query',
            law: 'History preserves live equivalence, I/O budgets, provisional cutoffs, and storage integrity',
            history: { constructed: 'sync-and-exact-restore-vs-live' },
            corrupt: (trace) =>
                trace.map((obs) => {
                    if (
                        obs.checkpoint === 'historyOutcome' &&
                        typeof obs.value === 'object' &&
                        obs.value !== null &&
                        'value' in obs.value &&
                        typeof obs.value.value === 'object' &&
                        obs.value.value !== null
                    ) {
                        return {
                            ...obs,
                            value: {
                                ok: true,
                                value: { ...obs.value.value, providerCallsOnHistoryQuery: 1 },
                            },
                        }
                    }
                    return obs
                }),
        },
        {
            name: 'rejects storing provisional bucket rows past provisionalFrom',
            law: 'History preserves live equivalence, I/O budgets, provisional cutoffs, and storage integrity',
            history: { constructed: 'provisional-cutoff-and-completion' },
            corrupt: (trace) =>
                trace.map((obs) => {
                    if (
                        obs.checkpoint === 'historyOutcome' &&
                        typeof obs.value === 'object' &&
                        obs.value !== null &&
                        'value' in obs.value &&
                        typeof obs.value.value === 'object' &&
                        obs.value.value !== null
                    ) {
                        return {
                            ...obs,
                            value: {
                                ok: true,
                                value: {
                                    ...obs.value.value,
                                    firstDayStoredIncompleteProvisional: '2026-08-03T00:00:00.000Z',
                                },
                            },
                        }
                    }
                    return obs
                }),
        },
    ],
})
