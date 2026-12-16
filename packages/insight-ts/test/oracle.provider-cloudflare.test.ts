/*
Cloudflare Analytics Engine, Web Analytics, Workers Observability, and shared transport/batching
utilities translate Insight queries and event tracking into Cloudflare GraphQL, Telemetry JSON,
ClickHouse-style SQL, and Workers Analytics Engine `writeDataPoint` bindings.

```ts
const web = cloudflareWebAnalytics({ accountId, apiToken, siteTag })
const workers = cloudflareWorkersObservability({ accountId, apiToken })
const engine = cloudflareAnalyticsEngine({ accountId, apiToken, dataset: 'events' })
const dest = cloudflareAnalyticsEngineEvents({ binding: env.EVENTS })
```

Naive implementations coalesce incompatible aggregate/row requests or abort an entire batch when
one caller cancels, lose empty-string `referer: ''` values, fail to sum rolled-up week/month/year
buckets, exceed Analytics Engine's 3-month month-end-clamped retention or 96/16384-byte binding
limits, or fail to escape backslashes/quotes/NUL bytes in SQL predicates.

The mechanism pairs independent structural models for Cloudflare credentials, microtask batching,
Web Analytics GraphQL/rollups, Workers telemetry bucketing, Analytics Engine SQL formatting, and
Analytics Engine event binding byte caps with fake HTTP transports and spy bindings.

Laws:
- For every credential pair, error payload, number/string/UTC timestamp, sampling interval, and
  concurrent batch queue, `cloudflare/shared` enforces `INSIGHT_C1001`/`INSIGHT_C1002` without I/O,
  hashes distinct tokens without leaking secrets, parses Cloudflare time formats, prepends
  `INSIGHT_W6001` when `sampleInterval > 1`, splits batches at 8 items, and aborts transport only
  when every active caller cancels.
- For every Web Analytics filter, grain/rollup, native order, GraphQL alias error, sampling interval,
  and row cap, `cloudflareWebAnalytics` enforces UTC, translates `AND`/`OR`/empty `referer`,
  coalesces compatible calls, isolates alias errors, aborts cleanly, rolls up `week`/`month`/`year`
  in memory, and marks 10,000-row caps with `INSIGHT_W6002`.
- For every Workers telemetry query, dataset, grain/bucket count, and partial calculation response,
  `cloudflareWorkersObservability` rejects unsupported grains or `>1000` buckets, shares
  compatible queries, null-fills missing series calculations, propagates `abr_level`/status
  quality, and sorts/limits in memory.
- For every Analytics Engine dataset, SQL timestamp/filter/ordering query, and tracked event,
  `cloudflareAnalyticsEngine` and `cloudflareAnalyticsEngineEvents` validate datasets/bindings,
  clamp 3-month retention to month-end, emit `toDateTime`/`toDateTime64` and ClickHouse-escaped
  literals, emit 1 vs 2 SQL statements cleanly, cap at 10,000 rows with `INSIGHT_W6002`, and
  enforce UTF-8 96-byte index and 16 KiB blob binding limits.

How the oracle knows: models compute expected requests, SQL statements, GraphQL fragments, quality
warnings, row rollups, batching partitions, byte limits, and diagnostic codes from declarative
plans without calling Cloudflare helpers.

Limits: Analytics Engine 10,001-row truncation uses in-memory arrays; live Cloudflare endpoints are
covered explicitly in `live.providers.test.ts`.
*/

import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import { boolean, constantFrom, record, type Arbitrary } from 'fast-check'

import { createInsight, isInsightError, isProviderError } from '../src/core/index.ts'
import type { NormalizedMetricQuery } from '../src/metrics/index.ts'
import {
    cloudflareAnalyticsEngine,
    cloudflareAnalyticsEngineEvents,
    cloudflareWebAnalytics,
    cloudflareWorkersObservability,
} from '../src/providers/cloudflare/index.ts'
import {
    accountEndpoint,
    apiError,
    captureResult,
    createBatcher,
    credentialDiagnostics,
    graphqlErrors,
    number as cfNumber,
    partialError,
    reportMeta,
    requireCredentials,
    requireUtc,
    rowDimensions,
    text as cfText,
    utcTimestamp,
    withSampling,
} from '../src/providers/cloudflare/shared.ts'

const cfAuthority = 'docs/architecture.md § Provider contracts and error handling'

type TestFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

const baseRange = {
    from: '2026-08-01T00:00:00.000Z',
    to: '2026-08-02T00:00:00.000Z',
} as const
const baseTime = { ...baseRange, grain: 'hour' } as const
const fixedNow = () => new Date('2026-08-02T00:00:00.000Z')
const makeContext = (provider: string, adapter: string) => ({
    adapter: `${provider}.${adapter}`,
    now: fixedNow,
    provider,
    scope: 'default',
})

const normalizedCf = (query: Partial<NormalizedMetricQuery>): NormalizedMetricQuery => ({
    dimensions: [],
    include: { aggregate: true, rows: false },
    metrics: [],
    time: baseRange,
    timezone: 'UTC',
    ...query,
})

const parseJsonBody = (value: BodyInit | null | undefined): Record<string, unknown> => {
    if (typeof value !== 'string') return {}
    const parsed: unknown = JSON.parse(value)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    return Object.fromEntries(Object.entries(parsed))
}

const graphqlOk = (account: Record<string, unknown>) =>
    Response.json({ data: { viewer: { accounts: [account] } } })

const makeWebInsight = (fetcher: TestFetch, host?: string) =>
    createInsight({
        now: fixedNow,
        providers: [
            cloudflareWebAnalytics({
                accountId: 'account',
                apiToken: 'token',
                fetch: fetcher,
                ...(host ? { host } : {}),
                siteTag: 'site',
            }),
        ],
    })

const runWorkersPayload = async (payload: unknown, status = 200) =>
    createInsight({
        now: fixedNow,
        providers: [
            cloudflareWorkersObservability({
                accountId: 'acc',
                apiToken: 'tok',
                fetch: async () =>
                    new Response(JSON.stringify(payload), {
                        headers: {
                            'content-type': 'application/json',
                            ...(status >= 500 ? { 'retry-after': '3600' } : {}),
                        },
                        status,
                    }),
            }),
        ],
    }).query({ select: { workerInvocations: true }, time: baseTime })

const deferredResponse = () => {
    let resolve!: (response: Response) => void
    const promise = new Promise<Response>((res) => {
        resolve = res
    })
    return { promise, resolve }
}

type SharedScenario =
    | 'valid-creds-and-timestamps'
    | 'missing-creds'
    | 'unsafe-token'
    | 'api-error-formats-and-sampling'
    | 'batcher-9-items-splits-8-plus-1'
    | 'batcher-partial-abort-keeps-group-alive'
    | 'batcher-all-abort-cancels-group'
    | 'batcher-preaborted-and-throw-isolation'
    | 'invalid-time-and-non-utc'

const sharedScenarios: readonly SharedScenario[] = [
    'valid-creds-and-timestamps',
    'missing-creds',
    'unsafe-token',
    'api-error-formats-and-sampling',
    'batcher-9-items-splits-8-plus-1',
    'batcher-partial-abort-keeps-group-alive',
    'batcher-all-abort-cancels-group',
    'batcher-preaborted-and-throw-isolation',
    'invalid-time-and-non-utc',
]

const sharedLaw =
    'For every credential set, error payload, number/text/UTC value, sampling quality, and concurrent batcher caller schedule, cloudflare/shared validates safely, formats UTC and warnings consistently, chunks batches at 8, and cancels group signals only when all callers abort.'

oracleProperty({
    owns: ['src/providers/cloudflare/shared.ts'],
    id: 'cloudflare-shared-helpers-and-batcher',
    work: { ratio: 1 },
    law: {
        statement: sharedLaw,
        authority: cfAuthority,
        limits: 'Uses deterministic queueMicrotask flushing and AbortController signals for createBatcher.',
    },
    histories: {
        enumerated: sharedScenarios,
        states: ['valid', 'rejected', 'batched'],
    },
    model: (scenario) => {
        switch (scenario) {
            case 'valid-creds-and-timestamps':
                return {
                    dateIso: '2026-08-01T00:00:00.000Z',
                    distinctKeys: true,
                    endpointOk: true,
                    keyHasRawSecret: false,
                    metaHasQualityWhenEmpty: false,
                    numValid: 42.5,
                    numWhitespace: null,
                    ok: true,
                    rowDimsTimed: ['time', 'country'],
                    rowDimsUntimed: ['country'],
                    spaceDateIso: '2026-08-01T12:30:45.000Z',
                    textBool: 'true',
                    textObj: '',
                    zIso: '2026-08-01T12:30:45.000Z',
                }
            case 'missing-creds':
                return { code: 'INSIGHT_C1001', diagCount: 1, ok: false }
            case 'unsafe-token':
                return { code: 'INSIGHT_C1002', leakedSecret: false, ok: false }
            case 'api-error-formats-and-sampling':
                return {
                    errFromExplicitCode: 'INSIGHT_P5002',
                    errFromFallbackCode: 'INSIGHT_P5001',
                    explicitProviderCode: 'RATE_LIMITED',
                    fallbackContainsStatus: true,
                    gqlErrorsCount: 3,
                    gqlFirstCode: 'EXT_ERR',
                    gqlSecondCode: 42,
                    partialWarnWithCode: 'INSIGHT_W6007',
                    partialWarnWithoutMsg: 'Cloudflare telemetry error: no message',
                    sampledCodes: ['INSIGHT_W6001', 'INSIGHT_W6007'],
                    sampledRate: 0.25,
                    unsampledUnchanged: true,
                }
            case 'batcher-9-items-splits-8-plus-1':
                return { batchSizes: [8, 1], resultsCount: 9 }
            case 'batcher-partial-abort-keeps-group-alive':
                return {
                    firstRejected: true,
                    secondValue: 'ok:b',
                    transportAborted: false,
                }
            case 'batcher-all-abort-cancels-group':
                return { bothRejected: true, transportAborted: true }
            case 'batcher-preaborted-and-throw-isolation':
                return {
                    capturedError: 'rejected',
                    capturedOk: 'fulfilled',
                    executeCallsOnPreAborted: 0,
                    preAbortedRejected: true,
                    throwPropagatedCount: 2,
                }
            case 'invalid-time-and-non-utc':
                return { invalidTimeCode: 'INSIGHT_P5002', nonUtcCode: 'INSIGHT_Q2004' }
            default:
                return {}
        }
    },
    driver: async (scenario, observe) => {
        try {
            if (scenario === 'valid-creds-and-timestamps') {
                const credsA = requireCredentials(
                    { accountId: 'acc', apiToken: 'secret-tok-a' },
                    'Web Analytics',
                )
                const credsB = requireCredentials(
                    { accountId: 'acc', apiToken: 'secret-tok-b' },
                    'Web Analytics',
                )
                const timedMeta = reportMeta(
                    normalizedCf({
                        grain: 'hour',
                        include: { aggregate: false, rows: true },
                    }),
                    {},
                )
                observe('outcome', {
                    dateIso: utcTimestamp('2026-08-01'),
                    distinctKeys: credsA.key !== credsB.key,
                    endpointOk:
                        accountEndpoint('acc', 'x/y') ===
                        'https://api.cloudflare.com/client/v4/accounts/acc/x/y',
                    keyHasRawSecret: credsA.key.includes('secret-tok-a'),
                    metaHasQualityWhenEmpty: 'quality' in timedMeta,
                    numValid: cfNumber(' 42.5 '),
                    numWhitespace: cfNumber('   '),
                    ok: true,
                    rowDimsTimed: rowDimensions(
                        normalizedCf({
                            dimensions: ['country'],
                            grain: 'hour',
                            include: { aggregate: false, rows: true },
                        }),
                    ),
                    rowDimsUntimed: rowDimensions(
                        normalizedCf({
                            dimensions: ['country'],
                            include: { aggregate: false, rows: true },
                        }),
                    ),
                    spaceDateIso: utcTimestamp('2026-08-01 12:30:45'),
                    textBool: cfText(true),
                    textObj: cfText({}),
                    zIso: utcTimestamp('2026-08-01T12:30:45Z'),
                })
                return
            }

            if (scenario === 'missing-creds') {
                const diags = credentialDiagnostics(
                    { accountId: '', apiToken: '' },
                    'Web Analytics',
                )
                try {
                    requireCredentials({ accountId: '', apiToken: 'tok' }, 'Web Analytics')
                } catch (error) {
                    observe('outcome', {
                        code: isInsightError(error) ? error.code : undefined,
                        diagCount: diags.length,
                        ok: false,
                    })
                }
                return
            }

            if (scenario === 'unsafe-token') {
                try {
                    requireCredentials(
                        { accountId: 'acc', apiToken: 'secret\r\nheader' },
                        'Web Analytics',
                    )
                } catch (error) {
                    observe('outcome', {
                        code: isInsightError(error) ? error.code : undefined,
                        leakedSecret: String(error).includes('secret'),
                        ok: false,
                    })
                }
                return
            }

            if (scenario === 'api-error-formats-and-sampling') {
                const gql = graphqlErrors({
                    errors: [
                        { extensions: { code: 'EXT_ERR' }, message: 'bad field', path: ['a', 0] },
                        { code: 42, message: 'fallback code', path: ['b'] },
                        'non-record-error',
                    ],
                })
                const errExplicit = apiError(
                    { errors: [{ code: 'RATE_LIMITED', message: 'slow down' }] },
                    503,
                    'Req failed',
                    [{ code: 'RATE_LIMITED', message: 'explicit msg' }],
                )
                const errFallback = apiError('raw html', 400, 'Req failed')
                const w1 = partialError('telemetry', { code: 'EXT', message: 'warn' })
                const w2 = partialError('telemetry', {})
                const unsampled = withSampling(1, { partial: true })
                const sampled = withSampling(4, { partial: true, warnings: [w1] })
                observe('outcome', {
                    errFromExplicitCode: errExplicit.code,
                    errFromFallbackCode: errFallback.code,
                    explicitProviderCode: errExplicit.providerCode,
                    fallbackContainsStatus: errFallback.message.includes('400'),
                    gqlErrorsCount: gql.length,
                    gqlFirstCode: gql[0]?.code,
                    gqlSecondCode: gql[1]?.code,
                    partialWarnWithCode: w1.code,
                    partialWarnWithoutMsg: w2.message,
                    sampledCodes: sampled.warnings?.map((w) => w.code),
                    sampledRate: sampled.sampleRate,
                    unsampledUnchanged:
                        unsampled.warnings === undefined && unsampled.partial === true,
                })
                return
            }

            if (scenario === 'batcher-9-items-splits-8-plus-1') {
                const batchSizes: number[] = []
                const run = createBatcher<{ batchKey: string; id: number }, number>(
                    async (inputs) => {
                        batchSizes.push(inputs.length)
                        return inputs.map((item) => ({ status: 'fulfilled', value: item.id * 2 }))
                    },
                )
                const out = await Promise.all(
                    Array.from({ length: 9 }, (_, id) => run({ batchKey: 'same', id })),
                )
                observe('outcome', { batchSizes, resultsCount: out.length })
                return
            }

            if (scenario === 'batcher-partial-abort-keeps-group-alive') {
                const gate = deferredResponse()
                let transportSignal: AbortSignal | undefined
                const run = createBatcher<{ batchKey: string; name: string }, string>(
                    async (inputs, signal) => {
                        transportSignal = signal
                        await gate.promise
                        return inputs.map((x) => ({ status: 'fulfilled', value: `ok:${x.name}` }))
                    },
                )
                const c1 = new AbortController()
                const c2 = new AbortController()
                const p1 = run({ batchKey: 'k', name: 'a' }, c1.signal)
                const p2 = run({ batchKey: 'k', name: 'b' }, c2.signal)
                await Promise.resolve()
                c1.abort(new Error('drop first'))
                const r1 = await p1.then(
                    () => false,
                    () => true,
                )
                const transportAborted = transportSignal?.aborted === true
                gate.resolve(new Response('ok'))
                const secondValue = await p2
                observe('outcome', { firstRejected: r1, secondValue, transportAborted })
                return
            }

            if (scenario === 'batcher-all-abort-cancels-group') {
                const gate = deferredResponse()
                let transportSignal: AbortSignal | undefined
                const run = createBatcher<{ batchKey: string; name: string }, string>(
                    async (_inputs, signal) => {
                        transportSignal = signal
                        await gate.promise
                        return [{ status: 'fulfilled', value: 'never' }]
                    },
                )
                const c1 = new AbortController()
                const c2 = new AbortController()
                const p1 = run({ batchKey: 'k', name: 'a' }, c1.signal)
                const p2 = run({ batchKey: 'k', name: 'b' }, c2.signal)
                await Promise.resolve()
                c1.abort(new Error('one'))
                c2.abort(new Error('two'))
                const [s1, s2] = await Promise.allSettled([p1, p2])
                observe('outcome', {
                    bothRejected: s1.status === 'rejected' && s2.status === 'rejected',
                    transportAborted: transportSignal?.aborted === true,
                })
                return
            }

            if (scenario === 'batcher-preaborted-and-throw-isolation') {
                let executeCallsOnPreAborted = 0
                const pre = new AbortController()
                pre.abort(new Error('pre-aborted'))
                const batchFail = createBatcher<{ batchKey: string }, string>(async () => {
                    executeCallsOnPreAborted += 1
                    throw new Error('boom')
                })
                const preRes = await batchFail({ batchKey: 'p' }, pre.signal).then(
                    () => false,
                    () => true,
                )
                const batchThrow = createBatcher<{ batchKey: string }, string>(async () => {
                    throw new Error('transport boom')
                })
                const settled = await Promise.allSettled([
                    batchThrow({ batchKey: 't' }),
                    batchThrow({ batchKey: 't' }),
                ])
                observe('outcome', {
                    capturedError: captureResult(() => {
                        throw new Error('x')
                    }).status,
                    capturedOk: captureResult(() => 1).status,
                    executeCallsOnPreAborted,
                    preAbortedRejected: preRes,
                    throwPropagatedCount: settled.filter((x) => x.status === 'rejected').length,
                })
                return
            }

            let invalidTimeCode: string | undefined
            let nonUtcCode: string | undefined
            try {
                utcTimestamp('not-a-timestamp')
            } catch (error) {
                invalidTimeCode = isInsightError(error) ? error.code : undefined
            }
            try {
                requireUtc(normalizedCf({ timezone: 'Asia/Tokyo' }), 'Web Analytics')
            } catch (error) {
                nonUtcCode = isInsightError(error) ? error.code : undefined
            }
            observe('outcome', { invalidTimeCode, nonUtcCode })
        } catch (error) {
            observe('outcome', {
                crashed: true,
                errorName: error instanceof Error ? error.name : 'non-error',
            })
        }
    },
    reached: (scenario) => {
        if (
            scenario === 'missing-creds' ||
            scenario === 'unsafe-token' ||
            scenario === 'invalid-time-and-non-utc'
        ) {
            return ['rejected']
        }
        if (scenario.startsWith('batcher-')) return ['batched']
        return ['valid']
    },
    check: (_scenario, observations: ReadonlyArray<Observation>, expected) => {
        const actual = observations.find((o) => o.checkpoint === 'outcome')?.value
        return differs('outcome', sharedLaw, actual, expected) ?? pass
    },
    calibrations: [
        {
            name: 'rejects leaking raw token inside credential hash key',
            law: sharedLaw,
            history: { enumerated: 0 },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, keyHasRawSecret: true } }
                        : obs,
                ),
        },
        {
            name: 'rejects aborting multi-caller batch when only one caller cancels',
            law: sharedLaw,
            history: { enumerated: 5 },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, transportAborted: true } }
                        : obs,
                ),
        },
    ],
})

type WebScenario =
    | 'missing-creds'
    | 'non-utc'
    | 'not-filter-rejected'
    | 'contains-filter-and-activeUsers-rejected'
    | 'empty-referer-and-filters'
    | 'native-orderings-all-forms'
    | 'include-rows-only-omits-aggregate'
    | 'coalesce-concurrent-diff-sample-rates'
    | 'agg-only-separate-from-rows-large'
    | 'alias-scoped-error-isolates-other-call'
    | 'coalesced-partial-abort-and-single-abort'
    | 'partial-gql-error-with-sampling-prepends-W6001'
    | 'gql-error-empty-data-and-malformed-row'
    | '10000-row-cap-emits-W6002'
    | 'week-and-month-rollup-and-limit'

const webScenarios: readonly WebScenario[] = [
    'missing-creds',
    'non-utc',
    'not-filter-rejected',
    'contains-filter-and-activeUsers-rejected',
    'empty-referer-and-filters',
    'native-orderings-all-forms',
    'include-rows-only-omits-aggregate',
    'coalesce-concurrent-diff-sample-rates',
    'agg-only-separate-from-rows-large',
    'alias-scoped-error-isolates-other-call',
    'coalesced-partial-abort-and-single-abort',
    'partial-gql-error-with-sampling-prepends-W6001',
    'gql-error-empty-data-and-malformed-row',
    '10000-row-cap-emits-W6002',
    'week-and-month-rollup-and-limit',
]

const webLaw =
    'For every Web Analytics credential, filter tree, empty referer, native ordering, batching key, alias error, sampling interval, 10,000-row cap, and week/month/year rollup, cloudflareWebAnalytics enforces UTC, compiles GraphQL variables/orders, demultiplexes concurrent results and alias errors, and computes exact rolled-up totals and warnings.'

oracleProperty({
    owns: ['src/providers/cloudflare/web-analytics.ts'],
    id: 'cloudflare-web-analytics-protocol',
    work: { ratio: 1 },
    law: {
        statement: webLaw,
        authority: cfAuthority,
        limits: 'Uses mock GraphQL HTTP responses over an enumerated protocol state suite.',
    },
    histories: {
        enumerated: webScenarios,
        states: ['rejected-offline', 'queried', 'coalesced-or-rolled-up', 'provider-error'],
    },
    model: (scenario) => {
        switch (scenario) {
            case 'missing-creds':
                return {
                    code: 'INSIGHT_C1001',
                    fetchCount: 0,
                    ok: false,
                    validateCode: 'INSIGHT_C1001',
                }
            case 'non-utc':
            case 'not-filter-rejected':
                return { code: 'INSIGHT_Q2004', fetchCount: 0, ok: false }
            case 'contains-filter-and-activeUsers-rejected':
                return {
                    activeUsersThrown: true,
                    badDimCode: 'INSIGHT_Q2004',
                    badFilterOpCode: 'INSIGHT_Q2004',
                    badMetricCode: 'INSIGHT_Q2004',
                    containsCode: 'INSIGHT_Q2001',
                    fetchCount: 0,
                    ok: false,
                }
            case 'empty-referer-and-filters':
                return {
                    aggregate: { pageViews: 120, visits: 80 },
                    fetchCount: 1,
                    firstRowReferer: '',
                    hasHostFilter: true,
                    ok: true,
                    sampleRate: 0.25,
                    warningCode: 'INSIGHT_W6001',
                }
            case 'native-orderings-all-forms':
                return {
                    fetchCount: 4,
                    ok: true,
                    orderClauses: [
                        'sum_visits_DESC',
                        'requestPath_ASC, sum_visits_DESC',
                        'count_DESC, datetimeHour_ASC',
                        'datetimeMinute_ASC',
                    ],
                }
            case 'include-rows-only-omits-aggregate':
                return { fetchCount: 1, hasAggregateKey: false, ok: true, rowCount: 1 }
            case 'coalesce-concurrent-diff-sample-rates':
                return { fetchCount: 1, rate0: 0.5, rate1: 0.25 }
            case 'agg-only-separate-from-rows-large':
                return { fetchCount: 2, overviewVisits: 2 }
            case 'alias-scoped-error-isolates-other-call':
                return { fetchCount: 1, jpRejected: true, usVisits: 12 }
            case 'coalesced-partial-abort-and-single-abort':
                return {
                    fetchCount: 2,
                    firstCancelled: true,
                    secondPageViews: 7,
                    singleSignalAbortedAfter: true,
                    transportSurvivedFirstAbort: true,
                }
            case 'partial-gql-error-with-sampling-prepends-W6001':
                return { partial: true, warningCodes: ['INSIGHT_W6001', 'INSIGHT_W6007'] }
            case 'gql-error-empty-data-and-malformed-row':
                return {
                    badCountCode: 'INSIGHT_P5002',
                    badSumCode: 'INSIGHT_P5002',
                    emptyDataCode: 'INSIGHT_P5001',
                    http503Code: 'INSIGHT_P5002',
                    malformedCode: 'INSIGHT_P5002',
                }
            case '10000-row-cap-emits-W6002':
                return {
                    cappedPartial: true,
                    cappedW6002: true,
                    explicitTenKW6002: false,
                    limitedW6002: false,
                    rowCount: 10_000,
                }
            case 'week-and-month-rollup-and-limit':
                return {
                    orderedTopViews: 4,
                    weekRows: [
                        { pageViews: 5, time: '2026-08-03T00:00:00.000Z', visits: 3 },
                        { pageViews: 4, time: '2026-08-10T00:00:00.000Z', visits: 3 },
                    ],
                    yearGroupedCount: 1,
                }
            default:
                return {}
        }
    },
    driver: async (scenario, observe) => {
        try {
            let fetchCount = 0
            const makeInsight = makeWebInsight

            if (scenario === 'missing-creds') {
                const p = cloudflareWebAnalytics({
                    accountId: '',
                    apiToken: '',
                    fetch: async () => {
                        fetchCount += 1
                        return graphqlOk({})
                    },
                    siteTag: 'site',
                })
                const diags = p.validate()
                try {
                    await p.adapters.webAnalytics.execute(
                        normalizedCf({ metrics: ['visits'] }),
                        makeContext(p.id, 'webAnalytics'),
                    )
                } catch (error) {
                    observe('outcome', {
                        code: isInsightError(error) ? error.code : undefined,
                        fetchCount,
                        ok: false,
                        validateCode: diags[0]?.code,
                    })
                }
                return
            }

            if (scenario === 'non-utc' || scenario === 'not-filter-rejected') {
                const p = cloudflareWebAnalytics({
                    accountId: 'account',
                    apiToken: 'token',
                    fetch: async () => {
                        fetchCount += 1
                        return graphqlOk({})
                    },
                    siteTag: 'site',
                })
                try {
                    await p.adapters.webAnalytics.execute(
                        scenario === 'non-utc'
                            ? normalizedCf({ metrics: ['visits'], timezone: 'Asia/Tokyo' })
                            : normalizedCf({
                                  metrics: ['visits'],
                                  where: {
                                      filter: { field: 'country', operator: 'eq', value: 'JP' },
                                      operator: 'not',
                                  },
                              }),
                        makeContext(p.id, 'webAnalytics'),
                    )
                } catch (error) {
                    observe('outcome', {
                        code: isInsightError(error) ? error.code : undefined,
                        fetchCount,
                        ok: false,
                    })
                }
                return
            }

            if (scenario === 'contains-filter-and-activeUsers-rejected') {
                const fetcher: TestFetch = async () => {
                    fetchCount += 1
                    return graphqlOk({})
                }
                const insight = makeInsight(fetcher)
                const rawAdapter = cloudflareWebAnalytics({
                    accountId: 'account',
                    apiToken: 'token',
                    fetch: fetcher,
                    siteTag: 'site',
                }).adapters.webAnalytics
                const directCode = async (q: Partial<NormalizedMetricQuery>) => {
                    try {
                        await rawAdapter.execute(
                            normalizedCf(q),
                            makeContext('cloudflare-web-analytics', 'webAnalytics'),
                        )
                        return undefined
                    } catch (error) {
                        return isInsightError(error) ? error.code : undefined
                    }
                }
                let containsCode: string | undefined
                let activeUsersThrown = false
                try {
                    await insight.query({
                        select: { visits: true },
                        time: baseTime,
                        // @ts-expect-error contains not exposed on Web Analytics
                        where: { country: { contains: 'JP' } },
                    })
                } catch (error) {
                    containsCode = isInsightError(error) ? error.code : undefined
                }
                try {
                    await insight.query({
                        // @ts-expect-error activeUsers is not a Cloudflare metric
                        select: { activeUsers: true },
                        time: baseTime,
                    })
                } catch {
                    activeUsersThrown = true
                }
                observe('outcome', {
                    activeUsersThrown,
                    badDimCode: await directCode({
                        dimensions: ['missing'],
                        include: { aggregate: false, rows: true },
                        metrics: ['visits'],
                    }),
                    badFilterOpCode: await directCode({
                        metrics: ['visits'],
                        where: { field: 'country', operator: 'contains', value: 'JP' },
                    }),
                    badMetricCode: await directCode({ metrics: ['unknown'] }),
                    containsCode,
                    fetchCount,
                    ok: false,
                })
                return
            }

            if (scenario === 'empty-referer-and-filters') {
                let hasHostFilter = false
                const insight = makeInsight(async (_input, init) => {
                    fetchCount += 1
                    const body = parseJsonBody(init?.body)
                    const vars =
                        typeof body.variables === 'object' && body.variables !== null
                            ? body.variables
                            : {}
                    const filterStr = JSON.stringify(vars)
                    hasHostFilter = filterStr.includes('"requestHost":"docs.example.com"')
                    return graphqlOk({
                        aggregate: [
                            { avg: { sampleInterval: 2 }, count: 120, sum: { visits: 80 } },
                        ],
                        rows: [
                            {
                                avg: { sampleInterval: 4 },
                                count: 12,
                                dimensions: { referer: '', time: '2026-08-01T10:00:00Z' },
                                sum: { visits: 8 },
                            },
                        ],
                    })
                }, 'docs.example.com')

                const res = await insight.query({
                    groupBy: { referer: true },
                    select: { pageViews: true, visits: true },
                    time: baseTime,
                    where: {
                        country: { eq: 'JP', in: ['JP', 'US'], ne: 'CA', notIn: ['GB'] },
                        OR: [{ referer: '' }, { path: '/docs' }],
                    },
                })
                observe('outcome', {
                    aggregate: res.aggregate,
                    fetchCount,
                    firstRowReferer: res.rows[0]?.dimensions.referer,
                    hasHostFilter,
                    ok: true,
                    sampleRate: res.meta.quality?.sampleRate,
                    warningCode: res.meta.quality?.warnings?.[0]?.code,
                })
                return
            }

            if (scenario === 'native-orderings-all-forms') {
                const orderClauses: string[] = []
                const insight = makeInsight(async (_input, init) => {
                    fetchCount += 1
                    const rawQuery = parseJsonBody(init?.body).query
                    const query = typeof rawQuery === 'string' ? rawQuery : ''
                    const match = /orderBy: \[([^\]]*)\]/.exec(query)
                    if (match?.[1]) orderClauses.push(match[1])
                    return graphqlOk({ rows: [] })
                })
                const rowsBase = { include: { rows: true }, time: baseRange } as const
                await insight.query({
                    ...rowsBase,
                    groupBy: { path: true },
                    select: { visits: true },
                })
                await insight.query({
                    ...rowsBase,
                    groupBy: { path: true },
                    orderBy: { path: 'asc', visits: 'desc' },
                    select: { visits: true },
                })
                await insight.query({
                    ...rowsBase,
                    orderBy: { pageViews: 'desc' },
                    select: { pageViews: true },
                    time: { ...baseRange, grain: 'hour' },
                })
                await insight.query({
                    ...rowsBase,
                    select: { pageViews: true },
                    time: { ...baseRange, grain: 'minute' },
                })
                observe('outcome', { fetchCount, ok: true, orderClauses })
                return
            }

            if (scenario === 'include-rows-only-omits-aggregate') {
                const insight = makeInsight(async () => {
                    fetchCount += 1
                    return graphqlOk({
                        rows: [
                            {
                                avg: { sampleInterval: 1 },
                                count: 4,
                                dimensions: { path: '/docs', time: '2026-08-01T10:00:00Z' },
                            },
                        ],
                    })
                })
                const res = await insight.query({
                    groupBy: { path: true },
                    include: { rows: true },
                    select: { pageViews: true },
                    time: baseTime,
                })
                observe('outcome', {
                    fetchCount,
                    hasAggregateKey: 'aggregate' in res,
                    ok: true,
                    rowCount: res.rows.length,
                })
                return
            }

            if (scenario === 'coalesce-concurrent-diff-sample-rates') {
                const insight = makeInsight(async () => {
                    fetchCount += 1
                    return graphqlOk({
                        q0Rows: [
                            {
                                avg: { sampleInterval: 2 },
                                count: 5,
                                dimensions: { path: '/docs', time: '2026-08-01T00:00:00Z' },
                            },
                        ],
                        q1Rows: [
                            {
                                avg: { sampleInterval: 4 },
                                count: 7,
                                dimensions: { country: 'JP', time: '2026-08-01T00:00:00Z' },
                            },
                        ],
                    })
                })
                const rows = {
                    include: { rows: true },
                    select: { pageViews: true },
                    time: baseTime,
                } as const
                const [r0, r1] = await Promise.all([
                    insight.query({ ...rows, groupBy: { path: true } }),
                    insight.query({ ...rows, groupBy: { country: true } }),
                ])
                observe('outcome', {
                    fetchCount,
                    rate0: r0.meta.quality?.sampleRate,
                    rate1: r1.meta.quality?.sampleRate,
                })
                return
            }

            if (scenario === 'agg-only-separate-from-rows-large') {
                const insight = makeInsight(async () => {
                    fetchCount += 1
                    return graphqlOk({
                        aggregate: [{ avg: { sampleInterval: 1 }, count: 3, sum: { visits: 2 } }],
                        rows: [],
                    })
                })
                const [overview] = await Promise.all([
                    insight.query({ select: { visits: true }, time: baseRange }),
                    insight.query({
                        groupBy: { country: true },
                        include: { rows: true },
                        select: { pageViews: true },
                        time: baseTime,
                    }),
                ])
                observe('outcome', { fetchCount, overviewVisits: overview.aggregate.visits })
                return
            }

            if (scenario === 'alias-scoped-error-isolates-other-call') {
                const insight = makeInsight(async () => {
                    fetchCount += 1
                    return Response.json({
                        data: {
                            viewer: {
                                accounts: [
                                    {
                                        q1Aggregate: [
                                            { avg: { sampleInterval: 1 }, sum: { visits: 12 } },
                                        ],
                                    },
                                ],
                            },
                        },
                        errors: [
                            {
                                message: 'JP query failed',
                                path: ['viewer', 'accounts', 0, 'q0Aggregate'],
                            },
                        ],
                    })
                })
                const [jp, us] = await Promise.allSettled([
                    insight.query({
                        select: { visits: true },
                        time: baseRange,
                        where: { country: 'JP' },
                    }),
                    insight.query({
                        select: { visits: true },
                        time: baseRange,
                        where: { country: 'US' },
                    }),
                ])
                observe('outcome', {
                    fetchCount,
                    jpRejected: jp.status === 'rejected',
                    usVisits: us.status === 'fulfilled' ? us.value.aggregate.visits : undefined,
                })
                return
            }

            if (scenario === 'coalesced-partial-abort-and-single-abort') {
                const gate = deferredResponse()
                let resolveFetchStarted!: () => void
                const fetchStarted = new Promise<void>((res) => {
                    resolveFetchStarted = res
                })
                let transportSignal: AbortSignal | null | undefined
                let singleSignal: AbortSignal | null | undefined
                const p = cloudflareWebAnalytics({
                    accountId: 'account',
                    apiToken: 'token',
                    fetch: async (_input, init) => {
                        fetchCount += 1
                        if (fetchCount === 1) {
                            transportSignal = init?.signal
                            resolveFetchStarted()
                            return gate.promise
                        }
                        singleSignal = init?.signal
                        return graphqlOk({ aggregate: [] })
                    },
                    siteTag: 'site',
                })
                const insight = createInsight({ now: fixedNow, providers: [p] })
                const c1 = new AbortController()
                const c2 = new AbortController()
                const q1 = insight.query(
                    { select: { visits: true }, time: baseRange, where: { country: 'JP' } },
                    { signal: c1.signal },
                )
                const q2 = insight.query(
                    { select: { pageViews: true }, time: baseRange, where: { country: 'US' } },
                    { signal: c2.signal },
                )
                await fetchStarted
                c1.abort(new Error('cancel first'))
                const firstCancelled = await q1.then(
                    () => false,
                    () => true,
                )
                const transportSurvivedFirstAbort = transportSignal?.aborted === false
                gate.resolve(
                    graphqlOk({
                        q0Aggregate: [{ avg: { sampleInterval: 1 }, sum: { visits: 3 } }],
                        q1Aggregate: [{ avg: { sampleInterval: 1 }, count: 7 }],
                    }),
                )
                const res2 = await q2
                const cSingle = new AbortController()
                await p.adapters.webAnalytics.execute(normalizedCf({ metrics: ['visits'] }), {
                    ...makeContext(p.id, 'webAnalytics'),
                    signal: cSingle.signal,
                })
                cSingle.abort()
                observe('outcome', {
                    fetchCount,
                    firstCancelled,
                    secondPageViews: res2.aggregate.pageViews,
                    singleSignalAbortedAfter: singleSignal?.aborted === true,
                    transportSurvivedFirstAbort,
                })
                return
            }

            if (scenario === 'partial-gql-error-with-sampling-prepends-W6001') {
                const insight = makeInsight(async () =>
                    Response.json({
                        data: {
                            viewer: {
                                accounts: [
                                    {
                                        aggregate: [
                                            { avg: { sampleInterval: 4 }, sum: { visits: 10 } },
                                        ],
                                    },
                                ],
                            },
                        },
                        errors: [{ extensions: { code: 'PARTIAL' }, message: 'partial shard' }],
                    }),
                )
                const res = await insight.query({ select: { visits: true }, time: baseRange })
                observe('outcome', {
                    partial: res.meta.quality?.partial === true,
                    warningCodes: res.meta.quality?.warnings?.map((w) => w.code),
                })
                return
            }

            if (scenario === 'gql-error-empty-data-and-malformed-row') {
                const runErr = async (
                    fetcher: TestFetch,
                    metric: 'pageViews' | 'visits' = 'visits',
                ) => {
                    try {
                        await makeInsight(fetcher).query({
                            select: metric === 'pageViews' ? { pageViews: true } : { visits: true },
                            time: baseRange,
                        })
                        return undefined
                    } catch (error) {
                        return isProviderError(error) ? error.code : undefined
                    }
                }
                const emptyDataCode = await runErr(async () =>
                    Response.json({
                        data: { viewer: { accounts: [{ aggregate: [] }] } },
                        errors: [{ message: 'failed' }],
                    }),
                )
                const malformedCode = await runErr(async () =>
                    graphqlOk({ aggregate: [{ count: 1 }] }),
                )
                const badCountCode = await runErr(
                    async () =>
                        graphqlOk({ aggregate: [{ avg: { sampleInterval: 1 }, count: 'bad' }] }),
                    'pageViews',
                )
                const badSumCode = await runErr(
                    async () =>
                        graphqlOk({ aggregate: [{ avg: { sampleInterval: 1 }, sum: 'bad' }] }),
                    'visits',
                )
                const http503Code = await runErr(
                    async () =>
                        new Response('Unavailable', {
                            headers: { 'retry-after': '3600' },
                            status: 503,
                        }),
                )
                observe('outcome', {
                    badCountCode,
                    badSumCode,
                    emptyDataCode,
                    http503Code,
                    malformedCode,
                })
                return
            }

            if (scenario === '10000-row-cap-emits-W6002') {
                const insight = makeInsight(async (_input, init) => {
                    const vars = parseJsonBody(init?.body).variables
                    const lim =
                        typeof vars === 'object' && vars !== null && 'limit' in vars
                            ? Number(vars.limit)
                            : 10_000
                    return graphqlOk({
                        rows: Array.from({ length: lim }, (_, index) => ({
                            avg: { sampleInterval: 1 },
                            dimensions: { path: `/${index}` },
                            sum: { visits: 1 },
                        })),
                    })
                })
                const capped = await insight.query({
                    groupBy: { path: true },
                    include: { rows: true },
                    select: { visits: true },
                    time: baseRange,
                })
                const explicitTenK = await insight.query({
                    groupBy: { path: true },
                    include: { rows: true },
                    limit: 10_000,
                    select: { visits: true },
                    time: baseRange,
                })
                const limited = await insight.query({
                    groupBy: { path: true },
                    include: { rows: true },
                    limit: 3,
                    select: { visits: true },
                    time: baseRange,
                })
                observe('outcome', {
                    cappedPartial: capped.meta.quality?.partial === true,
                    cappedW6002:
                        capped.meta.quality?.warnings?.some((w) => w.code === 'INSIGHT_W6002') ??
                        false,
                    explicitTenKW6002:
                        explicitTenK.meta.quality?.warnings?.some(
                            (w) => w.code === 'INSIGHT_W6002',
                        ) ?? false,
                    limitedW6002:
                        limited.meta.quality?.warnings?.some((w) => w.code === 'INSIGHT_W6002') ??
                        false,
                    rowCount: capped.rows.length,
                })
                return
            }

            const insight = makeInsight(async () =>
                graphqlOk({
                    rows: [
                        {
                            avg: { sampleInterval: 1 },
                            count: 2,
                            dimensions: { country: 'JP', time: '2026-08-03' },
                            sum: { visits: 1 },
                        },
                        {
                            avg: { sampleInterval: 1 },
                            count: 3,
                            dimensions: { country: 'JP', time: '2026-08-09' },
                            sum: { visits: 2 },
                        },
                        {
                            avg: { sampleInterval: 1 },
                            count: 4,
                            dimensions: { country: 'JP', time: '2026-08-10' },
                            sum: { visits: 3 },
                        },
                    ],
                }),
            )
            const weeksQuery = {
                include: { rows: true },
                select: { pageViews: true, visits: true },
                time: { from: '2026-08-03T00:00:00Z', grain: 'week', to: '2026-08-17T00:00:00Z' },
            } as const
            const rolled = await insight.query(weeksQuery)
            const ordered = await insight.query({
                ...weeksQuery,
                limit: 1,
                orderBy: { pageViews: 'asc' },
            })
            const yearGrouped = await insight.query({
                groupBy: { country: true },
                include: { rows: true },
                select: { pageViews: true, visits: true },
                time: { from: '2026-01-01T00:00:00Z', grain: 'year', to: '2027-01-01T00:00:00Z' },
            })
            observe('outcome', {
                orderedTopViews: ordered.rows[0]?.metrics.pageViews,
                weekRows: rolled.rows.map((r) => ({
                    pageViews: r.metrics.pageViews,
                    time: r.time,
                    visits: r.metrics.visits,
                })),
                yearGroupedCount: yearGrouped.rows.length,
            })
        } catch (error) {
            observe('outcome', {
                crashed: true,
                errorName: error instanceof Error ? error.name : 'non-error',
            })
        }
    },
    reached: (scenario) => {
        switch (scenario) {
            case 'missing-creds':
            case 'non-utc':
            case 'not-filter-rejected':
            case 'contains-filter-and-activeUsers-rejected':
                return ['rejected-offline']
            case 'coalesce-concurrent-diff-sample-rates':
            case 'alias-scoped-error-isolates-other-call':
            case 'coalesced-partial-abort-and-single-abort':
            case 'week-and-month-rollup-and-limit':
                return ['coalesced-or-rolled-up']
            case 'gql-error-empty-data-and-malformed-row':
                return ['provider-error']
            default:
                return ['queried']
        }
    },
    check: (_scenario, observations: ReadonlyArray<Observation>, expected) => {
        const actual = observations.find((o) => o.checkpoint === 'outcome')?.value
        return differs('outcome', webLaw, actual, expected) ?? pass
    },
    calibrations: [
        {
            name: 'rejects losing empty-string referer value',
            law: webLaw,
            history: { enumerated: 4 },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, firstRowReferer: null } }
                        : obs,
                ),
        },
        {
            name: 'rejects failing healthy sibling query on alias-scoped GraphQL error',
            law: webLaw,
            history: { enumerated: 9 },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, usVisits: undefined } }
                        : obs,
                ),
        },
    ],
})

type WorkersScenario =
    | 'missing-creds-and-validate'
    | 'non-utc'
    | 'reject-missing-grain-month-year-and-over-1000-buckets'
    | 'coalesce-invocations-and-duration-diff-sample-rates'
    | 'all-bucket-grains-and-aggregate-shape'
    | 'null-fill-missing-series-bucket-order-and-limit'
    | 'non-completed-run-gql-warning-and-malformed-errors'

const workersScenarios: readonly WorkersScenario[] = [
    'missing-creds-and-validate',
    'non-utc',
    'reject-missing-grain-month-year-and-over-1000-buckets',
    'coalesce-invocations-and-duration-diff-sample-rates',
    'all-bucket-grains-and-aggregate-shape',
    'null-fill-missing-series-bucket-order-and-limit',
    'non-completed-run-gql-warning-and-malformed-errors',
]

const workersLaw =
    'For every Workers Observability configuration, grain/bucket bound, calculation batch, series overlap, and run status, cloudflareWorkersObservability enforces UTC and 1,000-bucket caps, coalesces compatible queries, null-fills missing bucket calculations, tracks sampling, and orders/limits series in memory.'

oracleProperty({
    owns: ['src/providers/cloudflare/workers-observability.ts'],
    id: 'cloudflare-workers-observability-protocol',
    work: { ratio: 1 },
    law: {
        statement: workersLaw,
        authority: cfAuthority,
        limits: 'Uses mock telemetry responses across an enumerated protocol suite.',
    },
    histories: {
        enumerated: workersScenarios,
        states: ['rejected', 'coalesced', 'queried', 'malformed-or-partial'],
    },
    model: (scenario) => {
        switch (scenario) {
            case 'missing-creds-and-validate':
                return { execCode: 'INSIGHT_C1001', fetchCount: 0, validateCode: 'INSIGHT_C1001' }
            case 'non-utc':
                return { code: 'INSIGHT_Q2004', fetchCount: 0 }
            case 'reject-missing-grain-month-year-and-over-1000-buckets':
                return {
                    fetchCount: 0,
                    missingGrainCode: 'INSIGHT_Q2004',
                    monthCode: 'INSIGHT_Q2004',
                    over1000Code: 'INSIGHT_Q2004',
                    yearCode: 'INSIGHT_Q2004',
                }
            case 'coalesce-invocations-and-duration-diff-sample-rates':
                return {
                    aggPlusSeriesFetchCount: 1,
                    datasetsForwarded: ['prod-workers'],
                    durationAgg: 120,
                    durationRate: 0.25,
                    fetchCount: 1,
                    invocationsAgg: 50,
                    invocationsRate: 0.5,
                }
            case 'all-bucket-grains-and-aggregate-shape':
                return {
                    aggregateBodyOk: true,
                    fetchCount: 5,
                    granularities: [360, 24, 1, 2],
                }
            case 'null-fill-missing-series-bucket-order-and-limit':
                return {
                    chronological: [9, 1, 5],
                    limitedDesc: [9, 5],
                    missingBucketDuration: null,
                }
            case 'non-completed-run-gql-warning-and-malformed-errors':
                return {
                    abrRate: 0.5,
                    badCalcCode: 'INSIGHT_P5002',
                    badSeriesCode: 'INSIGHT_P5002',
                    calcFallbackAgg: 3,
                    missingResultCode: 'INSIGHT_P5002',
                    runningPartial: true,
                    runningWarnCode: 'INSIGHT_W6007',
                }
            default:
                return {}
        }
    },
    driver: async (scenario, observe) => {
        try {
            let fetchCount = 0
            if (scenario === 'missing-creds-and-validate') {
                const p = cloudflareWorkersObservability({
                    accountId: '',
                    apiToken: '',
                    fetch: async () => {
                        fetchCount += 1
                        return Response.json({})
                    },
                })
                const diags = p.validate()
                try {
                    await p.adapters.workersMetrics.execute(
                        normalizedCf({ metrics: ['workerInvocations'] }),
                        makeContext(p.id, 'workersMetrics'),
                    )
                } catch (error) {
                    observe('outcome', {
                        execCode: isInsightError(error) ? error.code : undefined,
                        fetchCount,
                        validateCode: diags[0]?.code,
                    })
                }
                return
            }

            if (scenario === 'non-utc') {
                const p = cloudflareWorkersObservability({
                    accountId: 'acc',
                    apiToken: 'tok',
                    fetch: async () => {
                        fetchCount += 1
                        return Response.json({})
                    },
                })
                try {
                    await p.adapters.workersMetrics.execute(
                        normalizedCf({ metrics: ['workerInvocations'], timezone: 'UTC+9' }),
                        makeContext(p.id, 'workersMetrics'),
                    )
                } catch (error) {
                    observe('outcome', {
                        code: isInsightError(error) ? error.code : undefined,
                        fetchCount,
                    })
                }
                return
            }

            if (scenario === 'reject-missing-grain-month-year-and-over-1000-buckets') {
                const p = cloudflareWorkersObservability({
                    accountId: 'acc',
                    apiToken: 'tok',
                    fetch: async () => {
                        fetchCount += 1
                        return Response.json({})
                    },
                })
                const runCode = async (q: Partial<NormalizedMetricQuery>) => {
                    try {
                        await p.adapters.workersMetrics.execute(
                            normalizedCf({
                                include: { aggregate: false, rows: true },
                                metrics: ['workerInvocations'],
                                ...q,
                            }),
                            makeContext(p.id, 'workersMetrics'),
                        )
                        return undefined
                    } catch (error) {
                        return isInsightError(error) ? error.code : undefined
                    }
                }
                observe('outcome', {
                    fetchCount,
                    missingGrainCode: await runCode({}),
                    monthCode: await runCode({ grain: 'month' }),
                    over1000Code: await runCode({ grain: 'minute' }),
                    yearCode: await runCode({ grain: 'year' }),
                })
                return
            }

            if (scenario === 'coalesce-invocations-and-duration-diff-sample-rates') {
                let datasetsForwarded: unknown
                const insight = createInsight({
                    now: fixedNow,
                    providers: [
                        cloudflareWorkersObservability({
                            accountId: 'acc',
                            apiToken: 'tok',
                            datasets: ['prod-workers'],
                            fetch: async (_input, init) => {
                                fetchCount += 1
                                const body = parseJsonBody(init?.body)
                                const params =
                                    typeof body.parameters === 'object' && body.parameters !== null
                                        ? body.parameters
                                        : {}
                                datasetsForwarded =
                                    'datasets' in params ? params.datasets : undefined
                                return Response.json({
                                    result: {
                                        calculations: [
                                            {
                                                aggregates: [{ sampleInterval: 2, value: 50 }],
                                                alias: 'workerInvocations',
                                            },
                                            {
                                                aggregates: [{ sampleInterval: 4, value: 120 }],
                                                alias: 'workerDurationP95',
                                            },
                                        ],
                                        run: { status: 'COMPLETED' },
                                    },
                                })
                            },
                        }),
                    ],
                })
                const [inv, dur] = await Promise.all([
                    insight.query({ select: { workerInvocations: true }, time: baseRange }),
                    insight.query({ select: { workerDurationP95: true }, time: baseRange }),
                ])
                // Coalesces aggregate-only and timeseries queries into one HTTP request (#103).
                let aggPlusSeriesFetches = 0
                const mixedInsight = createInsight({
                    now: fixedNow,
                    providers: [
                        cloudflareWorkersObservability({
                            accountId: 'acc',
                            apiToken: 'tok',
                            fetch: async () => {
                                aggPlusSeriesFetches += 1
                                return Response.json({
                                    result: {
                                        calculations: [
                                            {
                                                alias: 'workerInvocations',
                                                series: [
                                                    {
                                                        data: [{ sampleInterval: 1, value: 8 }],
                                                        time: '2026-08-01T00:00:00Z',
                                                    },
                                                ],
                                            },
                                        ],
                                        run: { status: 'COMPLETED' },
                                    },
                                })
                            },
                        }),
                    ],
                })
                await Promise.all([
                    mixedInsight.query({
                        include: { aggregate: true },
                        select: { workerInvocations: true },
                        time: baseRange,
                    }),
                    mixedInsight.query({
                        include: { rows: true },
                        select: { workerInvocations: true },
                        time: { ...baseRange, grain: 'hour' },
                    }),
                ])
                observe('outcome', {
                    aggPlusSeriesFetchCount: aggPlusSeriesFetches,
                    datasetsForwarded,
                    durationAgg: dur.aggregate.workerDurationP95,
                    durationRate: dur.meta.quality?.sampleRate,
                    fetchCount,
                    invocationsAgg: inv.aggregate.workerInvocations,
                    invocationsRate: inv.meta.quality?.sampleRate,
                })
                return
            }

            if (scenario === 'all-bucket-grains-and-aggregate-shape') {
                const bodies: Record<string, unknown>[] = []
                const src = cloudflareWorkersObservability({
                    accountId: 'acc',
                    apiToken: 'tok',
                    fetch: async (_input, init) => {
                        fetchCount += 1
                        bodies.push(parseJsonBody(init?.body))
                        return Response.json({
                            result: {
                                calculations: [{ alias: 'workerInvocations', series: [] }],
                                run: { status: 'COMPLETED' },
                            },
                        })
                    },
                }).adapters.workersMetrics
                const ctx = makeContext('cloudflare-workers-observability', 'workersMetrics')
                const cases = [
                    ['minute', '2026-08-01T06:00:00.000Z'],
                    ['hour', '2026-08-02T00:00:00.000Z'],
                    ['day', '2026-08-02T00:00:00.000Z'],
                    ['week', '2026-08-15T00:00:00.000Z'],
                ] as const
                await Promise.all(
                    cases.map(async ([grain, to]) =>
                        src.execute(
                            normalizedCf({
                                grain,
                                include: { aggregate: false, rows: true },
                                metrics: ['workerInvocations'],
                                time: { from: baseRange.from, to },
                            }),
                            ctx,
                        ),
                    ),
                )
                await src.execute(normalizedCf({ metrics: ['workerInvocations'] }), ctx)
                const last = bodies.at(-1)
                observe('outcome', {
                    aggregateBodyOk:
                        last?.chart === false &&
                        last?.chartType === 'aggregate' &&
                        last?.ignoreSeries === true,
                    fetchCount,
                    granularities: bodies.slice(0, 4).map((b) => b.granularity),
                })
                return
            }

            if (scenario === 'null-fill-missing-series-bucket-order-and-limit') {
                const insight = createInsight({
                    now: fixedNow,
                    providers: [
                        cloudflareWorkersObservability({
                            accountId: 'acc',
                            apiToken: 'tok',
                            fetch: async () =>
                                Response.json({
                                    result: {
                                        calculations: [
                                            {
                                                alias: 'workerInvocations',
                                                series: [
                                                    {
                                                        data: [{ sampleInterval: 1, value: 5 }],
                                                        time: '2026-08-01T02:00:00Z',
                                                    },
                                                    {
                                                        data: [{ sampleInterval: 1, value: 9 }],
                                                        time: '2026-08-01T00:00:00Z',
                                                    },
                                                    {
                                                        data: [{ sampleInterval: 1, value: 1 }],
                                                        time: '2026-08-01T01:00:00Z',
                                                    },
                                                ],
                                            },
                                            {
                                                alias: 'workerDurationP95',
                                                series: [
                                                    {
                                                        data: [{ sampleInterval: 1, value: 120 }],
                                                        time: '2026-08-01T01:00:00Z',
                                                    },
                                                ],
                                            },
                                        ],
                                        run: { status: 'COMPLETED' },
                                    },
                                }),
                        }),
                    ],
                })
                const series = {
                    include: { rows: true },
                    select: { workerDurationP95: true, workerInvocations: true },
                    time: baseTime,
                } as const
                const chron = await insight.query(series)
                const desc = await insight.query({
                    ...series,
                    limit: 2,
                    orderBy: { workerInvocations: 'desc' },
                })
                observe('outcome', {
                    chronological: chron.rows.map((r) => r.metrics.workerInvocations),
                    limitedDesc: desc.rows.map((r) => r.metrics.workerInvocations),
                    missingBucketDuration: chron.rows[0]?.metrics.workerDurationP95,
                })
                return
            }

            const runOne = runWorkersPayload

            const partialRes = await runOne({
                errors: [{ message: 'partial trace error' }],
                result: {
                    calculations: [{ alias: 'workerInvocations', series: [] }],
                    run: { status: 'RUNNING' },
                    statistics: { abr_level: 2 },
                },
            })
            const calcFallbackRes = await runOne({
                result: {
                    calculations: [
                        {
                            aggregates: [{ sampleInterval: 1, value: 3 }],
                            calculation: 'workerInvocations',
                        },
                    ],
                    run: { status: 'COMPLETED' },
                },
            })
            const tryCode = async (payload: unknown, status = 200) => {
                try {
                    await runOne(payload, status)
                    return undefined
                } catch (error) {
                    return isProviderError(error) ? error.code : undefined
                }
            }
            observe('outcome', {
                abrRate: partialRes.meta.quality?.sampleRate,
                badCalcCode: await tryCode({ result: { calculations: 'bad' } }),
                badSeriesCode: await tryCode({
                    result: { calculations: [{ alias: 'workerInvocations', series: ['bad'] }] },
                }),
                calcFallbackAgg: calcFallbackRes.aggregate.workerInvocations,
                missingResultCode: await tryCode({}, 502),
                runningPartial: partialRes.meta.quality?.partial === true,
                runningWarnCode: partialRes.meta.quality?.warnings?.find(
                    (w) => w.code === 'INSIGHT_W6007',
                )?.code,
            })
        } catch (error) {
            observe('outcome', {
                crashed: true,
                errorName: error instanceof Error ? error.name : 'non-error',
            })
        }
    },
    reached: (scenario) => {
        if (
            scenario === 'missing-creds-and-validate' ||
            scenario === 'non-utc' ||
            scenario === 'reject-missing-grain-month-year-and-over-1000-buckets'
        ) {
            return ['rejected']
        }
        if (scenario === 'coalesce-invocations-and-duration-diff-sample-rates') return ['coalesced']
        if (scenario === 'non-completed-run-gql-warning-and-malformed-errors') {
            return ['malformed-or-partial']
        }
        return ['queried']
    },
    check: (_scenario, observations: ReadonlyArray<Observation>, expected) => {
        const actual = observations.find((o) => o.checkpoint === 'outcome')?.value
        return differs('outcome', workersLaw, actual, expected) ?? pass
    },
    calibrations: [
        {
            name: 'rejects charging 2 requests when compatible Workers queries coalesce',
            law: workersLaw,
            history: { enumerated: 3 },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, fetchCount: 2 } }
                        : obs,
                ),
        },
        {
            name: 'rejects returning zero instead of null for missing calculation bucket',
            law: workersLaw,
            history: { enumerated: 5 },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, missingBucketDuration: 0 } }
                        : obs,
                ),
        },
    ],
})

interface EnginePlan {
    readonly grain: 'minute' | 'hour' | 'day' | 'week' | 'month' | 'year' | undefined
    readonly groupByName: boolean
    readonly includeShape: 'agg-only' | 'rows-only' | 'both'
    readonly limit: 2 | undefined
    readonly orderByNameAsc: boolean
    readonly subSecond: boolean
    readonly whereNameKind: 'none' | 'escaped' | 'nul' | 'ne-invalid'
}

const modelEngine = (plan: EnginePlan) => {
    const includeAggregate = plan.includeShape !== 'rows-only'
    const includeRows = plan.includeShape !== 'agg-only'
    if (includeRows && plan.grain !== undefined && plan.groupByName) {
        return { code: 'INSIGHT_Q2004', fetchCount: 0, ok: false }
    }
    if (plan.whereNameKind === 'ne-invalid') {
        return { code: 'INSIGHT_Q2004', fetchCount: 0, ok: false }
    }
    if (plan.whereNameKind === 'nul') {
        return { code: 'INSIGHT_Q2001', fetchCount: 0, ok: false }
    }
    const separateAgg = includeAggregate && (!includeRows || plan.limit !== undefined)
    const fetchCount = (includeRows ? 1 : 0) + (separateAgg ? 1 : 0)
    const usesMs = plan.subSecond
    return {
        code: undefined,
        fetchCount,
        hasAggregate: includeAggregate,
        hasEscapedSql: plan.whereNameKind === 'escaped',
        hasLimit10001: includeRows && plan.limit === undefined,
        hasRows: includeRows,
        hasSubSecondRoundedSql: usesMs,
        hasWeekStartMonday: includeRows && plan.grain === 'week',
        ok: true,
    }
}

const engineStates = ['rejected-before-sql', 'single-sql', 'two-sqls'] as const

const enginePlanArb: Arbitrary<EnginePlan> = record({
    grain: constantFrom<'minute' | 'hour' | 'day' | 'week' | 'month' | 'year' | undefined>(
        'minute',
        'hour',
        'day',
        'week',
        'month',
        'year',
        undefined,
    ),
    groupByName: boolean(),
    includeShape: constantFrom<'agg-only' | 'rows-only' | 'both'>('agg-only', 'rows-only', 'both'),
    limit: constantFrom<2 | undefined>(2, undefined),
    orderByNameAsc: boolean(),
    subSecond: boolean(),
    whereNameKind: constantFrom<'none' | 'escaped' | 'nul' | 'ne-invalid'>(
        'none',
        'escaped',
        'nul',
        'ne-invalid',
    ),
})

const engineLaw =
    'For every Analytics Engine SQL query, dataset/binding setup, month-end retention clamp, SQL literal escape, 10,000-row truncation, sampling interval, and tracked event UTF-8 byte boundary, cloudflareAnalyticsEngine and cloudflareAnalyticsEngineEvents validate offline, emit exact SQL/warnings, and enforce 96-byte index and 16 KiB blob binding limits.'

oracleProperty({
    owns: [
        'src/providers/cloudflare/analytics-engine.ts',
        'src/providers/cloudflare/analytics-engine-events.ts',
    ],
    id: 'cloudflare-analytics-engine-sql-and-events',
    law: {
        statement: engineLaw,
        authority: cfAuthority,
        limits: 'Generated SQL queries plus constructed boundary checks for dataset/binding validation, 3-month month-end retention clamping, 10,001-row truncation, and 96B/16KiB event payload limits.',
    },
    histories: {
        arbitrary: enginePlanArb,
        runs: 35,
        fixedSeeds: [42, 137],
        states: [...engineStates],
        constructed: [
            {
                name: 'unbounded-weekly-escaped-single-sql',
                enters: ['single-sql'],
                build: (base): EnginePlan => ({
                    ...base,
                    grain: 'week',
                    groupByName: false,
                    includeShape: 'both',
                    limit: undefined,
                    orderByNameAsc: false,
                    subSecond: true,
                    whereNameKind: 'escaped',
                }),
            },
            {
                name: 'limited-rows-and-aggregate-two-sqls',
                enters: ['two-sqls'],
                build: (base): EnginePlan => ({
                    ...base,
                    grain: undefined,
                    groupByName: true,
                    includeShape: 'both',
                    limit: 2,
                    orderByNameAsc: true,
                    subSecond: false,
                    whereNameKind: 'none',
                }),
            },
            {
                name: 'nul-filter-rejected-before-sql',
                enters: ['rejected-before-sql'],
                build: (base): EnginePlan => ({
                    ...base,
                    grain: 'day',
                    groupByName: false,
                    includeShape: 'agg-only',
                    limit: undefined,
                    orderByNameAsc: false,
                    subSecond: false,
                    whereNameKind: 'nul',
                }),
            },
        ],
    },
    model: modelEngine,
    driver: async (plan, observe) => {
        try {
            const includeAggregate = plan.includeShape !== 'rows-only'
            const includeRows = plan.includeShape !== 'agg-only'
            const statements: string[] = []
            const fetcher: TestFetch = async (_input, init) => {
                const stmt = typeof init?.body === 'string' ? init.body : ''
                statements.push(stmt)
                if (stmt.includes('GROUP BY blob1')) {
                    return Response.json({
                        data: [{ events: 4, name: 'deploy', sampleInterval: 1 }],
                    })
                }
                if (stmt.includes('GROUP BY time')) {
                    return Response.json({
                        data: [{ events: 3, sampleInterval: 2, time: '2026-08-01 00:00:00' }],
                    })
                }
                return Response.json({ data: [{ events: 10, sampleInterval: 1 }] })
            }

            const provider = cloudflareAnalyticsEngine({
                accountId: 'acc',
                apiToken: 'tok',
                dataset: 'events',
                fetch: fetcher,
            })

            const time = plan.subSecond
                ? {
                      from: '2026-08-01T00:00:00.250Z',
                      ...(plan.grain ? { grain: plan.grain } : {}),
                      to: '2026-08-08T00:00:00.500Z',
                  }
                : {
                      from: '2026-08-01T00:00:00.000Z',
                      ...(plan.grain ? { grain: plan.grain } : {}),
                      to: '2026-08-08T00:00:00.000Z',
                  }

            const query = normalizedCf({
                dimensions: plan.groupByName ? ['name'] : [],
                ...(plan.grain ? { grain: plan.grain } : {}),
                include: { aggregate: includeAggregate, rows: includeRows },
                ...(plan.limit !== undefined ? { limit: plan.limit } : {}),
                metrics: ['events'],
                ...(plan.orderByNameAsc && plan.groupByName && includeRows
                    ? { orderBy: [{ direction: 'asc', field: 'name' }] }
                    : {}),
                time,
                ...(plan.whereNameKind === 'escaped'
                    ? { where: { field: 'name', operator: 'eq', value: "a\\b'" } }
                    : plan.whereNameKind === 'nul'
                      ? { where: { field: 'name', operator: 'eq', value: 'a\0b' } }
                      : plan.whereNameKind === 'ne-invalid'
                        ? { where: { field: 'name', operator: 'ne', value: 'x' } }
                        : {}),
            })

            let outcome: Record<string, unknown>
            try {
                const res = await provider.adapters.analyticsEngine.execute(
                    query,
                    makeContext(provider.id, 'analyticsEngine'),
                )
                outcome = {
                    code: undefined,
                    fetchCount: statements.length,
                    hasAggregate: res.data.aggregate !== undefined,
                    hasEscapedSql: statements.some((s) => s.includes("blob1 = 'a\\\\b'''")),
                    hasLimit10001: statements.some((s) => s.includes('LIMIT 10001')),
                    hasRows: res.data.rows !== undefined,
                    hasSubSecondRoundedSql: statements.some((s) =>
                        s.includes("toDateTime('2026-08-01 00:00:01')"),
                    ),
                    hasWeekStartMonday: statements.some(
                        (s) =>
                            s.includes('toStartOfWeek(timestamp)') &&
                            !s.includes('toStartOfWeek(timestamp, 1)'),
                    ),
                    ok: true,
                }
            } catch (error) {
                outcome = {
                    code: isInsightError(error) ? error.code : undefined,
                    fetchCount: statements.length,
                    ok: false,
                }
            }

            // Verify boundary contracts once per constructed history to keep properties focused and fast:
            if (plan.whereNameKind === 'escaped' && plan.grain === 'week' && plan.subSecond) {
                // 1) Dataset & binding config errors + validate() + API/row/order/time error guards + retention clamp + 10,001 truncation
                let badDatasetCode: string | undefined
                try {
                    cloudflareAnalyticsEngine({ dataset: '1-bad' })
                } catch (error) {
                    badDatasetCode = isInsightError(error) ? error.code : undefined
                }
                let badBindingCode: string | undefined
                try {
                    // @ts-expect-error binding required
                    cloudflareAnalyticsEngineEvents({})
                } catch (error) {
                    badBindingCode = isInsightError(error) ? error.code : undefined
                }
                const validateMissingDiags = cloudflareAnalyticsEngine({
                    dataset: 'events',
                }).validate()
                const directExec = async (
                    payload: unknown,
                    status = 200,
                    qOverride?: Partial<NormalizedMetricQuery>,
                ) => {
                    const ad = cloudflareAnalyticsEngine({
                        accountId: 'acc',
                        apiToken: 'tok',
                        dataset: 'events',
                        fetch: async () => Response.json(payload, { status }),
                    }).adapters.analyticsEngine
                    try {
                        await ad.execute(
                            normalizedCf(qOverride ?? { metrics: ['events'] }),
                            makeContext(provider.id, 'analyticsEngine'),
                        )
                        return undefined
                    } catch (error) {
                        return isInsightError(error) ? error.code : undefined
                    }
                }
                const apiErr400Code = await directExec({ message: 'sql err' }, 400)
                const badRowsArrayCode = await directExec({ data: 'bad' })
                const badRowNumCode = await directExec({
                    data: [{ events: 'bad', sampleInterval: 1 }],
                })
                const badGroupedRowCode = await directExec(
                    { data: [{ events: 1, sampleInterval: 1 }] },
                    200,
                    {
                        dimensions: ['name'],
                        include: { aggregate: false, rows: true },
                        metrics: ['events'],
                    },
                )
                const badTimedRowCode = await directExec(
                    { data: [{ events: 1, sampleInterval: 1 }] },
                    200,
                    {
                        grain: 'day',
                        include: { aggregate: false, rows: true },
                        metrics: ['events'],
                    },
                )
                const badOrderCode = await directExec({ data: [] }, 200, {
                    include: { aggregate: false, rows: true },
                    metrics: ['events'],
                    orderBy: [{ direction: 'asc', field: 'unknown' }],
                })
                const badTimeIsoCode = await directExec({ data: [] }, 200, {
                    metrics: ['events'],
                    time: { from: '2026-08-01', to: '2026-08-02' },
                })
                // Retention clamp on May 31 -> Feb 28: March 1 passes, Feb 27 throws INSIGHT_Q2004
                const mayClient = createInsight({
                    now: () => new Date('2026-05-31T00:00:00.000Z'),
                    providers: [
                        cloudflareAnalyticsEngine({
                            accountId: 'acc',
                            apiToken: 'tok',
                            dataset: 'events',
                            fetch: async () =>
                                Response.json({ data: [{ events: 1, sampleInterval: 1 }] }),
                        }),
                    ],
                })
                await mayClient.query({
                    select: { events: true },
                    time: { from: '2026-03-01T00:00:00Z', to: '2026-03-02T00:00:00Z' },
                })
                let beyondRetentionCode: string | undefined
                try {
                    await mayClient.query({
                        select: { events: true },
                        time: { from: '2026-02-27T00:00:00Z', to: '2026-02-28T00:00:00Z' },
                    })
                } catch (error) {
                    beyondRetentionCode = isInsightError(error) ? error.code : undefined
                }

                // Truncation past 10,000 rows emits W6002 + fetches exact aggregate
                let truncFetches = 0
                const truncInsight = createInsight({
                    now: fixedNow,
                    providers: [
                        cloudflareAnalyticsEngine({
                            accountId: 'acc',
                            apiToken: 'tok',
                            dataset: 'events',
                            fetch: async (_in, init) => {
                                truncFetches += 1
                                const body = typeof init?.body === 'string' ? init.body : ''
                                return body.includes('GROUP BY blob1')
                                    ? Response.json({
                                          data: Array.from(
                                              {
                                                  length: body.includes('LIMIT 10001')
                                                      ? 10_001
                                                      : 10_000,
                                              },
                                              (_, idx) => ({
                                                  events: 1,
                                                  name: `e-${idx}`,
                                                  sampleInterval: 1,
                                              }),
                                          ),
                                      })
                                    : Response.json({
                                          data: [{ events: 12_345, sampleInterval: 1 }],
                                      })
                            },
                        }),
                    ],
                })
                const truncRes = await truncInsight.query({
                    groupBy: { name: true },
                    include: { aggregate: true, rows: true },
                    select: { events: true },
                    time: baseRange,
                })
                const explicitLimit10kRes = await truncInsight.query({
                    groupBy: { name: true },
                    include: { rows: true },
                    limit: 10_000,
                    select: { events: true },
                    time: baseRange,
                })

                // Events destination UTF-8 byte boundary checks
                const points: { blobs?: string[]; indexes?: string[] }[] = []
                const dest = cloudflareAnalyticsEngineEvents({
                    binding: {
                        writeDataPoint(point) {
                            points.push(point)
                        },
                    },
                })
                const evBase = {
                    id: 'id',
                    name: 'x'.repeat(91),
                    origin: 'server' as const,
                    properties: { v: 'ok' },
                    timestamp: '2026-08-01T00:00:00.000Z',
                }
                await dest.track(evBase)
                let tooLongNameCode: string | undefined
                try {
                    await dest.track({ ...evBase, name: 'é'.repeat(46) })
                } catch (error) {
                    tooLongNameCode = isInsightError(error) ? error.code : undefined
                }
                let tooLargeBlobCode: string | undefined
                try {
                    await dest.track({ ...evBase, properties: { v: 'x'.repeat(17 * 1024) } })
                } catch (error) {
                    tooLargeBlobCode = isInsightError(error) ? error.code : undefined
                }

                const boundariesOk =
                    badDatasetCode === 'INSIGHT_C1002' &&
                    badBindingCode === 'INSIGHT_C1002' &&
                    validateMissingDiags[0]?.code === 'INSIGHT_C1001' &&
                    apiErr400Code === 'INSIGHT_P5001' &&
                    badRowsArrayCode === 'INSIGHT_P5002' &&
                    badRowNumCode === 'INSIGHT_P5002' &&
                    badGroupedRowCode === 'INSIGHT_P5002' &&
                    badTimedRowCode === 'INSIGHT_P5002' &&
                    badOrderCode === 'INSIGHT_Q2004' &&
                    badTimeIsoCode === 'INSIGHT_Q2001' &&
                    beyondRetentionCode === 'INSIGHT_Q2004' &&
                    truncFetches === 3 &&
                    truncRes.rows.length === 10_000 &&
                    truncRes.aggregate.events === 12_345 &&
                    truncRes.meta.quality?.warnings?.some((w) => w.code === 'INSIGHT_W6002') ===
                        true &&
                    explicitLimit10kRes.rows.length === 10_000 &&
                    explicitLimit10kRes.meta.quality?.warnings?.some(
                        (w) => w.code === 'INSIGHT_W6002',
                    ) !== true &&
                    points.length === 1 &&
                    points[0]?.indexes?.[0] === `name:${'x'.repeat(91)}` &&
                    tooLongNameCode === 'INSIGHT_E3001' &&
                    tooLargeBlobCode === 'INSIGHT_E3001'
                if (!boundariesOk) {
                    outcome = { ...outcome, boundariesFailed: true }
                }
            }

            observe('outcome', outcome)
        } catch (error) {
            observe('outcome', {
                crashed: true,
                errorName: error instanceof Error ? error.name : 'non-error',
            })
        }
    },
    reached: (plan) => {
        const expected = modelEngine(plan)
        if (!expected.ok) return ['rejected-before-sql']
        return expected.fetchCount <= 1 ? ['single-sql'] : ['two-sqls']
    },
    check: (_plan, observations: ReadonlyArray<Observation>, expected) => {
        const actual = observations.find((o) => o.checkpoint === 'outcome')?.value
        return differs('outcome', engineLaw, actual, expected) ?? pass
    },
    calibrations: [
        {
            name: 'rejects unescaped SQL string or missing sub-second toDateTime ceiling',
            law: engineLaw,
            history: { constructed: 'unbounded-weekly-escaped-single-sql' },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, hasEscapedSql: false } }
                        : obs,
                ),
        },
        {
            name: 'rejects allowing NUL byte SQL filter to query network',
            law: engineLaw,
            history: { constructed: 'nul-filter-rejected-before-sql' },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, fetchCount: 1, ok: true } }
                        : obs,
                ),
        },
    ],
})
