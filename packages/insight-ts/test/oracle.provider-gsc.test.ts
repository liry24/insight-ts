/*
Google Search Console adapter (`googleSearchConsole`) and ISO country mappings (`alpha2Country`,
`alpha3Country`) translate Insight queries into Search Analytics POST calls, Pacific-day/hour
boundaries, AND filters, concurrent token refreshes, bounded pagination, and completeness warnings.

```ts
const provider = googleSearchConsole({ auth: { getAccessToken }, property: 'sc-domain:example.com' })
const result = await insight.query({ select: { clicks: true, ctr: true }, time })
```

Naive implementations invoke `getAccessToken` twice for concurrent aggregate+row calls or retry 401
forever, leak tokens in config errors, run network I/O before rejecting invalid grains/filters,
treat Tokyo midnight as aligned with Pacific days, keep pre-fetched pages alive past a short page,
or emit NaN for `ctr`/`averagePosition` when `impressions === 0`.

The mechanism pairs an independent country-code lookup table, declarative config/auth oracle,
capability/filter/temporal/freshness oracle, and multi-page concurrency oracle with fake fetchers and
deterministic clocks.

Laws:
- For every ISO alpha-3 or alpha-2 string passed to `alpha2Country`/`alpha3Country`, known codes map
  case-insensitively (`'zzz'` to `null`), unmapped alpha-3 uppercases cleanly, and unmapped alpha-2
  returns `undefined`.
- For every configuration and access-token lifecycle scenario, `googleSearchConsole` rejects invalid
  configs and unsafe tokens without leaking secrets, coalesces concurrent token reads, refreshes on
  401 once, and classifies API/non-JSON errors with bounded messages.
- For every query capability, filter expression, inclusion shape, grain, timezone, dataState,
  metadata boundary, zero-impression ratio, ordering, malformed row/metadata, and pagination shape,
  `googleSearchConsole` validates offline first, computes exact requests, filter groups, Pacific
  widening/truncation, warnings (`W6002`–`W6006`), null ratios, and prefetched page cancellation.

How the oracle knows: models compute expected requests, dimensions, filter groups, Pacific ISO
timestamps, warnings, freshness, row ordering, and error codes from the declarative query spec and
constant lookup tables without calling any Search Console helper.

Limits: pagination stress cases fix `pageSize = 25_000` (matching the Search Console API constant)
over an enumerated mode matrix so page-boundary prefetching and cancellation finish in milliseconds.
*/

import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import { boolean, constantFrom, record, type Arbitrary } from 'fast-check'

import { createInsight, isInsightError, isProviderError } from '../src/core/index.ts'
import type { NormalizedMetricQuery } from '../src/metrics/index.ts'
import { alpha2Country, alpha3Country } from '../src/providers/google-search-console/countries.ts'
import { googleSearchConsole } from '../src/providers/google-search-console/index.ts'

const gscAuthority = 'docs/architecture.md § Provider contracts and error handling'

type TestFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

const pacificNow = () => new Date('2026-08-03T00:00:00.000Z')
const baseRange = {
    from: '2026-08-01T07:00:00.000Z',
    to: '2026-08-02T07:00:00.000Z',
} as const
const baseContext = {
    adapter: 'google-search-console.searchAnalytics',
    now: pacificNow,
    provider: 'google-search-console',
    scope: 'default',
}

const parseBody = (value: BodyInit | null | undefined): Record<string, unknown> => {
    if (typeof value !== 'string') return {}
    const parsed: unknown = JSON.parse(value)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    return Object.fromEntries(Object.entries(parsed))
}

const gscNormalized = (query: Partial<NormalizedMetricQuery>): NormalizedMetricQuery => ({
    dimensions: [],
    include: { aggregate: true, rows: false },
    metrics: ['clicks'],
    time: baseRange,
    timezone: 'UTC',
    ...query,
})

const knownCountries: Readonly<Record<string, string>> = {
    and: 'AD',
    aus: 'AU',
    can: 'CA',
    deu: 'DE',
    fra: 'FR',
    gbr: 'GB',
    jpn: 'JP',
    usa: 'US',
    xkk: 'XK',
    zwe: 'ZW',
}

type CountryProbe =
    | { readonly fn: 'alpha2'; readonly input: string }
    | { readonly fn: 'alpha3'; readonly input: string }

const countryProbes: readonly CountryProbe[] = [
    { fn: 'alpha2', input: 'zzz' },
    { fn: 'alpha2', input: 'ZZZ' },
    { fn: 'alpha2', input: 'and' },
    { fn: 'alpha2', input: 'jpn' },
    { fn: 'alpha2', input: 'JPN' },
    { fn: 'alpha2', input: 'xkk' },
    { fn: 'alpha2', input: 'Usa' },
    { fn: 'alpha2', input: 'deu' },
    { fn: 'alpha2', input: 'zwe' },
    { fn: 'alpha2', input: 'qqq' },
    { fn: 'alpha3', input: 'AD' },
    { fn: 'alpha3', input: 'JP' },
    { fn: 'alpha3', input: 'jp' },
    { fn: 'alpha3', input: 'XK' },
    { fn: 'alpha3', input: 'US' },
    { fn: 'alpha3', input: 'ZW' },
    { fn: 'alpha3', input: 'ZZ' },
    { fn: 'alpha3', input: 'JPN' },
]

const countryLaw =
    'For every ISO country string, alpha2Country and alpha3Country convert case-insensitively with zzz -> null, unmapped alpha-3 uppercased, and unmapped alpha-2 returning undefined.'

oracleProperty({
    owns: ['src/providers/google-search-console/countries.ts'],
    id: 'gsc-country-codes',
    work: { ratio: 1 },
    law: {
        statement: countryLaw,
        authority: gscAuthority,
        limits: 'Enumerates representative codes across start, middle, Kosovo XK/XKK, end of table, zzz, and unmapped strings.',
    },
    histories: {
        enumerated: countryProbes,
        states: ['unknown-zzz', 'mapped', 'unmapped'],
    },
    model: (probe) => {
        const lower = probe.input.toLowerCase()
        if (probe.fn === 'alpha2') {
            if (lower === 'zzz') return { result: null }
            return { result: knownCountries[lower] ?? probe.input.toUpperCase() }
        }
        const upper = probe.input.toUpperCase()
        const matched = Object.entries(knownCountries).find(([, a2]) => a2 === upper)
        return { result: matched?.[0] }
    },
    driver: (probe, observe) => {
        try {
            observe('outcome', {
                result:
                    probe.fn === 'alpha2' ? alpha2Country(probe.input) : alpha3Country(probe.input),
            })
        } catch (error) {
            observe('outcome', {
                crashed: true,
                errorName: error instanceof Error ? error.name : 'non-error',
            })
        }
    },
    reached: (probe) => {
        const lower = probe.input.toLowerCase()
        if (probe.fn === 'alpha2' && lower === 'zzz') return ['unknown-zzz']
        if (probe.fn === 'alpha2') return [knownCountries[lower] ? 'mapped' : 'unmapped']
        const upper = probe.input.toUpperCase()
        return [Object.values(knownCountries).includes(upper) ? 'mapped' : 'unmapped']
    },
    check: (_probe, observations: ReadonlyArray<Observation>, expected) => {
        const actual = observations.find((o) => o.checkpoint === 'outcome')?.value
        return differs('outcome', countryLaw, actual, expected) ?? pass
    },
    calibrations: [
        {
            name: 'rejects returning zzz literal instead of null',
            law: countryLaw,
            history: { enumerated: 0 },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' ? { ...obs, value: { result: 'ZZZ' } } : obs,
                ),
        },
        {
            name: 'rejects wrong alpha3 mapping for JP',
            law: countryLaw,
            history: { enumerated: 11 },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' ? { ...obs, value: { result: 'USA' } } : obs,
                ),
        },
    ],
})

type AuthValidationScenario =
    | 'missing-auth-fn'
    | 'invalid-maxrows-zero'
    | 'invalid-maxrows-negative'
    | 'invalid-maxrows-float'
    | 'invalid-maxrows-unsafe'
    | 'empty-property-validate'
    | 'empty-property-execute'
    | 'empty-token'
    | 'unsafe-token'
    | 'concurrent-coalesce-ok'
    | 'refresh-401-once-succeeds'
    | 'refresh-401-twice-fails'
    | 'api-error-nested-reason-and-long-message'
    | 'api-error-non-json-fallback'

const authScenarios: readonly AuthValidationScenario[] = [
    'missing-auth-fn',
    'invalid-maxrows-zero',
    'invalid-maxrows-negative',
    'invalid-maxrows-float',
    'invalid-maxrows-unsafe',
    'empty-property-validate',
    'empty-property-execute',
    'empty-token',
    'unsafe-token',
    'concurrent-coalesce-ok',
    'refresh-401-once-succeeds',
    'refresh-401-twice-fails',
    'api-error-nested-reason-and-long-message',
    'api-error-non-json-fallback',
]

const modelAuth = (scenario: AuthValidationScenario) => {
    switch (scenario) {
        case 'missing-auth-fn':
            return {
                code: 'INSIGHT_C1001',
                fetchCount: 0,
                ok: false,
                providerCode: undefined,
                retryable: undefined,
                secretLeaked: false,
                status: undefined,
                tokenCalls: 0,
                truncatedMsgOk: true,
                validateDiagCount: 0,
            }
        case 'invalid-maxrows-zero':
        case 'invalid-maxrows-negative':
        case 'invalid-maxrows-float':
        case 'invalid-maxrows-unsafe':
            return {
                code: 'INSIGHT_C1002',
                fetchCount: 0,
                ok: false,
                providerCode: undefined,
                retryable: undefined,
                secretLeaked: false,
                status: undefined,
                tokenCalls: 0,
                truncatedMsgOk: true,
                validateDiagCount: 0,
            }
        case 'empty-property-validate':
            return {
                code: 'INSIGHT_C1001',
                fetchCount: 0,
                ok: true,
                providerCode: undefined,
                retryable: undefined,
                secretLeaked: false,
                status: undefined,
                tokenCalls: 0,
                truncatedMsgOk: true,
                validateDiagCount: 1,
            }
        case 'empty-property-execute':
        case 'empty-token':
            return {
                code: 'INSIGHT_C1001',
                fetchCount: 0,
                ok: false,
                providerCode: undefined,
                retryable: undefined,
                secretLeaked: false,
                status: undefined,
                tokenCalls: scenario === 'empty-token' ? 1 : 0,
                truncatedMsgOk: true,
                validateDiagCount: 0,
            }
        case 'unsafe-token':
            return {
                code: 'INSIGHT_C1002',
                fetchCount: 0,
                ok: false,
                providerCode: undefined,
                retryable: undefined,
                secretLeaked: false,
                status: undefined,
                tokenCalls: 1,
                truncatedMsgOk: true,
                validateDiagCount: 0,
            }
        case 'concurrent-coalesce-ok':
            return {
                code: undefined,
                fetchCount: 2,
                ok: true,
                providerCode: undefined,
                retryable: undefined,
                secretLeaked: false,
                status: undefined,
                tokenCalls: 1,
                truncatedMsgOk: true,
                validateDiagCount: 0,
            }
        case 'refresh-401-once-succeeds':
            return {
                code: undefined,
                fetchCount: 2,
                ok: true,
                providerCode: undefined,
                retryable: undefined,
                secretLeaked: false,
                status: undefined,
                tokenCalls: 2,
                truncatedMsgOk: true,
                validateDiagCount: 0,
            }
        case 'refresh-401-twice-fails':
            return {
                code: 'INSIGHT_P5001',
                fetchCount: 2,
                ok: false,
                providerCode: 401,
                retryable: false,
                secretLeaked: false,
                status: 401,
                tokenCalls: 2,
                truncatedMsgOk: true,
                validateDiagCount: 0,
            }
        case 'api-error-nested-reason-and-long-message':
            return {
                code: 'INSIGHT_P5001',
                fetchCount: 1,
                ok: false,
                providerCode: 'forbidden',
                retryable: false,
                secretLeaked: false,
                status: 403,
                tokenCalls: 1,
                truncatedMsgOk: true,
                validateDiagCount: 0,
            }
        case 'api-error-non-json-fallback':
            return {
                code: 'INSIGHT_P5001',
                fetchCount: 1,
                ok: false,
                providerCode: undefined,
                retryable: false,
                secretLeaked: false,
                status: 400,
                tokenCalls: 1,
                truncatedMsgOk: true,
                validateDiagCount: 0,
            }
        default:
            return {
                code: undefined,
                fetchCount: 0,
                ok: false,
                providerCode: undefined,
                retryable: undefined,
                secretLeaked: false,
                status: undefined,
                tokenCalls: 0,
                truncatedMsgOk: true,
                validateDiagCount: 0,
            }
    }
}

const gscAuthLaw =
    'For every configuration, access-token lifecycle, and HTTP API error payload, googleSearchConsole enforces config bounds without I/O, coalesces concurrent token reads, refreshes 401 once, and structures bounded API errors without leaking secrets.'

oracleProperty({
    owns: ['src/providers/google-search-console/index.ts'],
    id: 'gsc-config-auth-and-api-errors',
    work: { ratio: 1 },
    law: {
        statement: gscAuthLaw,
        authority: gscAuthority,
        limits: 'Uses fake async getAccessToken queues and mock HTTP responses.',
    },
    histories: {
        enumerated: authScenarios,
        states: ['config-error', 'token-rejected', 'coalesced-or-refreshed', 'api-error'],
    },
    model: modelAuth,
    driver: async (scenario, observe) => {
        let fetchCount = 0
        let tokenCalls = 0
        const tokens =
            scenario === 'empty-token'
                ? ['']
                : scenario === 'unsafe-token'
                  ? ['secret-leak\r\nx: 1']
                  : scenario === 'refresh-401-once-succeeds'
                    ? ['expired', 'fresh']
                    : scenario === 'refresh-401-twice-fails'
                      ? ['expired', 'still-bad']
                      : ['tok-good']

        const fetcher: TestFetch = async (_input, init) => {
            fetchCount += 1
            const authHeader = new Headers(init?.headers).get('authorization')
            if (scenario === 'refresh-401-once-succeeds' && authHeader !== 'Bearer fresh') {
                return Response.json(
                    { error: { code: 401, message: 'Invalid Credentials' } },
                    { status: 401 },
                )
            }
            if (scenario === 'refresh-401-twice-fails') {
                return Response.json(
                    { error: { code: 401, message: 'Still invalid' } },
                    { status: 401 },
                )
            }
            if (scenario === 'api-error-nested-reason-and-long-message') {
                return Response.json(
                    {
                        error: {
                            code: 403,
                            errors: [{ reason: 'forbidden' }],
                            message: 'e'.repeat(600),
                        },
                    },
                    { status: 403 },
                )
            }
            if (scenario === 'api-error-non-json-fallback') {
                return new Response('Bad Request', { status: 400 })
            }
            const body = parseBody(init?.body)
            const dims = Array.isArray(body.dimensions) ? body.dimensions : []
            const keys = dims.map((dim) => (dim === 'date' ? '2026-08-01' : 'insight'))
            return Response.json({
                rows: [
                    {
                        clicks: 1,
                        ctr: 1,
                        impressions: 1,
                        ...(keys.length > 0 ? { keys } : {}),
                        position: 1,
                    },
                ],
            })
        }

        try {
            if (scenario === 'missing-auth-fn') {
                googleSearchConsole({
                    // @ts-expect-error runtime JS omits getAccessToken
                    auth: {},
                    property: 'sc-domain:example.com',
                })
            }
            if (
                scenario === 'invalid-maxrows-zero' ||
                scenario === 'invalid-maxrows-negative' ||
                scenario === 'invalid-maxrows-float' ||
                scenario === 'invalid-maxrows-unsafe'
            ) {
                const maxRows =
                    scenario === 'invalid-maxrows-zero'
                        ? 0
                        : scenario === 'invalid-maxrows-negative'
                          ? -1
                          : scenario === 'invalid-maxrows-float'
                            ? 1.5
                            : Number.MAX_SAFE_INTEGER + 1
                googleSearchConsole({
                    advanced: { maxRows },
                    auth: { getAccessToken: () => 'tok' },
                    property: 'sc-domain:example.com',
                })
            }
            if (scenario === 'empty-property-validate') {
                const p = googleSearchConsole({
                    auth: { getAccessToken: () => 'tok' },
                    property: '',
                })
                const diags = p.validate()
                observe('outcome', {
                    code: diags[0]?.code,
                    fetchCount,
                    ok: true,
                    providerCode: undefined,
                    retryable: undefined,
                    secretLeaked: false,
                    status: undefined,
                    tokenCalls,
                    truncatedMsgOk: true,
                    validateDiagCount: diags.length,
                })
                return
            }
            if (scenario === 'empty-property-execute') {
                const p = googleSearchConsole({
                    auth: { getAccessToken: () => 'tok' },
                    property: '',
                })
                await p.adapters.searchAnalytics.execute(gscNormalized({}), baseContext)
            }

            const adapter = googleSearchConsole({
                auth: {
                    getAccessToken: async () => {
                        tokenCalls += 1
                        await Promise.resolve()
                        return tokens.shift() ?? 'fallback'
                    },
                },
                dataState: 'all',
                fetch: fetcher,
                property: 'sc-domain:example.com',
            }).adapters.searchAnalytics

            await adapter.execute(
                gscNormalized({
                    dimensions: scenario === 'concurrent-coalesce-ok' ? ['query'] : [],
                    include:
                        scenario === 'concurrent-coalesce-ok'
                            ? { aggregate: true, rows: true }
                            : { aggregate: true, rows: false },
                }),
                baseContext,
            )

            observe('outcome', {
                code: undefined,
                fetchCount,
                ok: true,
                providerCode: undefined,
                retryable: undefined,
                secretLeaked: false,
                status: undefined,
                tokenCalls,
                truncatedMsgOk: true,
                validateDiagCount: 0,
            })
        } catch (error) {
            observe('outcome', {
                code: isInsightError(error) ? error.code : undefined,
                fetchCount,
                ok: false,
                providerCode: isProviderError(error) ? error.providerCode : undefined,
                retryable: isProviderError(error) ? error.retryable : undefined,
                secretLeaked: String(error).includes('secret-leak'),
                status: isProviderError(error) ? error.status : undefined,
                tokenCalls,
                truncatedMsgOk: error instanceof Error ? error.message.length <= 600 : true,
                validateDiagCount: 0,
            })
        }
    },
    reached: (scenario) => {
        if (
            scenario.startsWith('missing') ||
            scenario.startsWith('invalid-maxrows') ||
            scenario.startsWith('empty-property')
        ) {
            return ['config-error']
        }
        if (scenario === 'empty-token' || scenario === 'unsafe-token') return ['token-rejected']
        if (scenario === 'concurrent-coalesce-ok' || scenario === 'refresh-401-once-succeeds') {
            return ['coalesced-or-refreshed']
        }
        return ['api-error']
    },
    check: (_scenario, observations: ReadonlyArray<Observation>, expected) => {
        const actual = observations.find((o) => o.checkpoint === 'outcome')?.value
        return differs('outcome', gscAuthLaw, actual, expected) ?? pass
    },
    calibrations: [
        {
            name: 'rejects calling getAccessToken twice during concurrent execute',
            law: gscAuthLaw,
            history: { enumerated: 9 },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, tokenCalls: 2 } }
                        : obs,
                ),
        },
        {
            name: 'rejects retrying 401 infinitely past one refresh attempt',
            law: gscAuthLaw,
            history: { enumerated: 11 },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, fetchCount: 3, ok: true } }
                        : obs,
                ),
        },
    ],
})

type CapabilityOrFilterCase =
    | 'valid-all-filters'
    | 'valid-country-is-null'
    | 'valid-country-is-not-null'
    | 'reject-hourly-final'
    | 'reject-week-grain'
    | 'reject-non-clicks-order-limit'
    | 'reject-or-filter'
    | 'reject-over-4096'
    | 'reject-invalid-country'
    | 'reject-invalid-device'
    | 'reject-non-string-filter'
    | 'reject-contains-country'

const capFilterCases: readonly CapabilityOrFilterCase[] = [
    'valid-all-filters',
    'valid-country-is-null',
    'valid-country-is-not-null',
    'reject-hourly-final',
    'reject-week-grain',
    'reject-non-clicks-order-limit',
    'reject-or-filter',
    'reject-over-4096',
    'reject-invalid-country',
    'reject-invalid-device',
    'reject-non-string-filter',
    'reject-contains-country',
]

const gscFilterCapLaw =
    'For every grain, ordering+limit combination, and filter tree/operator/value, googleSearchConsole validates capabilities and compiles AND dimensionFilterGroups before any token or network call.'

oracleProperty({
    owns: ['src/providers/google-search-console/index.ts'],
    id: 'gsc-capabilities-and-filters',
    work: { ratio: 1 },
    law: {
        statement: gscFilterCapLaw,
        authority: gscAuthority,
        limits: 'Verifies request body dimensionFilterGroups and preflight fetch/token zero-I/O guarantees.',
    },
    histories: {
        enumerated: capFilterCases,
        states: ['compiled', 'rejected-capability', 'rejected-query'],
    },
    model: (scenario) => {
        switch (scenario) {
            case 'valid-all-filters':
                return {
                    code: undefined,
                    filterCount: 7,
                    firstExpression: 'jpn',
                    firstOperator: 'equals',
                    fetchCount: 2,
                    ok: true,
                    tokenCalls: 1,
                }
            case 'valid-country-is-null':
                return {
                    code: undefined,
                    filterCount: 1,
                    firstExpression: 'zzz',
                    firstOperator: 'equals',
                    fetchCount: 1,
                    ok: true,
                    tokenCalls: 1,
                }
            case 'valid-country-is-not-null':
                return {
                    code: undefined,
                    filterCount: 1,
                    firstExpression: 'zzz',
                    firstOperator: 'notEquals',
                    fetchCount: 1,
                    ok: true,
                    tokenCalls: 1,
                }
            case 'reject-hourly-final':
            case 'reject-week-grain':
            case 'reject-non-clicks-order-limit':
            case 'reject-or-filter':
            case 'reject-non-string-filter':
                return {
                    code: 'INSIGHT_Q2004',
                    filterCount: 0,
                    firstExpression: undefined,
                    firstOperator: undefined,
                    fetchCount: 0,
                    ok: false,
                    tokenCalls: 0,
                }
            case 'reject-over-4096':
            case 'reject-invalid-country':
            case 'reject-invalid-device':
            case 'reject-contains-country':
                return {
                    code: 'INSIGHT_Q2001',
                    filterCount: 0,
                    firstExpression: undefined,
                    firstOperator: undefined,
                    fetchCount: 0,
                    ok: false,
                    tokenCalls: 0,
                }
            default:
                return {
                    code: undefined,
                    filterCount: 0,
                    firstExpression: undefined,
                    firstOperator: undefined,
                    fetchCount: 0,
                    ok: false,
                    tokenCalls: 0,
                }
        }
    },
    driver: async (scenario, observe) => {
        let fetchCount = 0
        let tokenCalls = 0
        let filterCount = 0
        let firstExpression: string | undefined
        let firstOperator: string | undefined

        const fetcher: TestFetch = async (_input, init) => {
            fetchCount += 1
            const body = parseBody(init?.body)
            const dims = Array.isArray(body.dimensions) ? body.dimensions : []
            const keys = dims.map((dim) => (dim === 'date' ? '2026-08-01' : 'insight'))
            const groups = Array.isArray(body.dimensionFilterGroups)
                ? body.dimensionFilterGroups
                : []
            const first = groups[0]
            if (typeof first === 'object' && first !== null && 'filters' in first) {
                const filters = first.filters
                if (Array.isArray(filters)) {
                    filterCount = filters.length
                    const entry = filters[0]
                    if (typeof entry === 'object' && entry !== null) {
                        if ('expression' in entry && typeof entry.expression === 'string') {
                            firstExpression = entry.expression
                        }
                        if ('operator' in entry && typeof entry.operator === 'string') {
                            firstOperator = entry.operator
                        }
                    }
                }
            }
            return Response.json({
                rows: [
                    {
                        clicks: 1,
                        ctr: 1,
                        impressions: 1,
                        ...(keys.length > 0 ? { keys } : {}),
                        position: 1,
                    },
                ],
            })
        }

        try {
            const provider = googleSearchConsole({
                auth: {
                    getAccessToken: () => {
                        tokenCalls += 1
                        return 'tok'
                    },
                },
                dataState: 'all',
                fetch: fetcher,
                property: 'sc-domain:example.com',
            })
            const insight = createInsight({ now: pacificNow, providers: [provider] })
            const source = provider.adapters.searchAnalytics
            switch (scenario) {
                case 'valid-all-filters':
                    await insight.query({
                        select: { clicks: true },
                        time: { ...baseRange, grain: 'day' },
                        where: {
                            country: 'JP',
                            device: 'MOBILE',
                            page: { contains: '/docs', eq: '/a', ne: '/b' },
                            query: 'ts',
                            searchAppearance: 'AMP_BLUE_LINK',
                        },
                    })
                    break
                case 'valid-country-is-null':
                    await insight.query({
                        select: { clicks: true },
                        time: baseRange,
                        where: { country: { isNull: true } },
                    })
                    break
                case 'valid-country-is-not-null':
                    await insight.query({
                        select: { clicks: true },
                        time: baseRange,
                        where: { country: { isNotNull: true } },
                    })
                    break
                case 'reject-hourly-final':
                    await source.execute(
                        gscNormalized({ grain: 'hour', include: { aggregate: false, rows: true } }),
                        baseContext,
                    )
                    break
                case 'reject-week-grain':
                    await source.execute(
                        gscNormalized({ grain: 'week', include: { aggregate: false, rows: true } }),
                        baseContext,
                    )
                    break
                case 'reject-non-clicks-order-limit':
                    await source.execute(
                        gscNormalized({
                            include: { aggregate: false, rows: true },
                            limit: 2,
                            orderBy: [{ direction: 'desc', field: 'impressions' }],
                        }),
                        baseContext,
                    )
                    break
                case 'reject-or-filter':
                    await source.execute(
                        gscNormalized({
                            where: {
                                filters: [
                                    { field: 'query', operator: 'eq', value: 'a' },
                                    { field: 'query', operator: 'eq', value: 'b' },
                                ],
                                operator: 'or',
                            },
                        }),
                        baseContext,
                    )
                    break
                case 'reject-over-4096':
                    await source.execute(
                        gscNormalized({
                            where: { field: 'query', operator: 'eq', value: 'x'.repeat(4097) },
                        }),
                        baseContext,
                    )
                    break
                case 'reject-invalid-country':
                    await insight.query({
                        select: { clicks: true },
                        time: baseRange,
                        where: { country: 'jpn' },
                    })
                    break
                case 'reject-invalid-device':
                    await source.execute(
                        gscNormalized({ where: { field: 'device', operator: 'eq', value: 'TV' } }),
                        baseContext,
                    )
                    break
                case 'reject-non-string-filter':
                    await source.execute(
                        gscNormalized({ where: { field: 'query', operator: 'eq', value: 123 } }),
                        baseContext,
                    )
                    break
                case 'reject-contains-country':
                    await insight.query({
                        select: { clicks: true },
                        time: baseRange,
                        // @ts-expect-error country only permits eq/ne/isNull/isNotNull
                        where: { country: { contains: 'jpn' } },
                    })
                    break
                default:
                    break
            }
            observe('outcome', {
                code: undefined,
                fetchCount,
                filterCount,
                firstExpression,
                firstOperator,
                ok: true,
                tokenCalls,
            })
        } catch (error) {
            observe('outcome', {
                code: isInsightError(error) ? error.code : 'UNKNOWN',
                fetchCount,
                filterCount: 0,
                firstExpression: undefined,
                firstOperator: undefined,
                ok: false,
                tokenCalls,
            })
        }
    },
    reached: (scenario) => {
        if (scenario.startsWith('valid-')) return ['compiled']
        if (
            scenario === 'reject-hourly-final' ||
            scenario === 'reject-week-grain' ||
            scenario === 'reject-non-clicks-order-limit' ||
            scenario === 'reject-or-filter' ||
            scenario === 'reject-non-string-filter'
        ) {
            return ['rejected-capability']
        }
        return ['rejected-query']
    },
    check: (_scenario, observations: ReadonlyArray<Observation>, expected) => {
        const actual = observations.find((o) => o.checkpoint === 'outcome')?.value
        return differs('outcome', gscFilterCapLaw, actual, expected) ?? pass
    },
    calibrations: [
        {
            name: 'rejects invoking getAccessToken before invalid country filter fails',
            law: gscFilterCapLaw,
            history: { enumerated: 8 },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, tokenCalls: 1 } }
                        : obs,
                ),
        },
        {
            name: 'rejects wrong expression for isNull country filter',
            law: gscFilterCapLaw,
            history: { enumerated: 1 },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, firstExpression: 'null' } }
                        : obs,
                ),
        },
    ],
})

type IncludeShape = 'agg-only' | 'rows-only' | 'both-no-dims' | 'both-with-dims'
type GscRangeKind = 'pacific-aligned' | 'mid-day-utc' | 'tokyo-day'
type MetadataKind =
    | 'none'
    | 'incomplete-in-range'
    | 'incomplete-past-range'
    | 'incomplete-hour'
    | 'malformed-row'
    | 'invalid-date'
    | 'invalid-row-time'

interface GscQueryPlan {
    readonly dataState: 'final' | 'all' | 'hourly_all'
    readonly grain: 'day' | 'hour' | undefined
    readonly include: IncludeShape
    readonly impressionsZero: boolean
    readonly metadataKind: MetadataKind
    readonly nativeClicksSort: boolean
    readonly rangeKind: GscRangeKind
    readonly settledClock: boolean
    readonly timezone: 'America/Los_Angeles' | 'Asia/Tokyo'
}

const modelGscQuery = (plan: GscQueryPlan) => {
    const wantsRows = plan.include !== 'agg-only'
    if (wantsRows && plan.grain === 'hour' && plan.dataState !== 'hourly_all') {
        return {
            approximate: false,
            code: 'INSIGHT_Q2004',
            countryIsNull: false,
            firstRowTime: undefined,
            hasAggregate: false,
            hasRows: false,
            nullMetrics: false,
            ok: false,
            partial: false,
            provisionalFrom: undefined,
            requestCount: 0,
            rowLimits: [],
            signalAbortedAfter: false,
            warningCodes: [],
        }
    }

    const willFailMalformed =
        plan.metadataKind === 'malformed-row' ||
        plan.metadataKind === 'invalid-date' ||
        (wantsRows && plan.grain !== undefined && plan.metadataKind === 'invalid-row-time')

    if (willFailMalformed) {
        return {
            approximate: false,
            code: 'INSIGHT_P5002',
            countryIsNull: false,
            firstRowTime: undefined,
            hasAggregate: false,
            hasRows: false,
            nullMetrics: false,
            ok: false,
            partial: false,
            provisionalFrom: undefined,
            requestCount:
                plan.include === 'both-with-dims' ||
                (plan.include === 'both-no-dims' && plan.grain !== undefined)
                    ? 2
                    : 1,
            rowLimits: [],
            signalAbortedAfter: true,
            warningCodes: [],
        }
    }

    const requestCount =
        plan.include === 'both-with-dims' ||
        (plan.include === 'both-no-dims' && plan.grain !== undefined)
            ? 2
            : 1

    const hourlyRowsOnly = plan.include === 'rows-only' && plan.grain === 'hour'
    const exact = hourlyRowsOnly ? true : plan.rangeKind === 'pacific-aligned'
    const lagging = plan.dataState === 'final' && !plan.settledClock

    let provisionalFrom: string | undefined
    if (lagging) {
        provisionalFrom = '2026-07-30T07:00:00.000Z'
    } else if (plan.metadataKind === 'incomplete-in-range') {
        provisionalFrom = '2026-08-01T07:00:00.000Z'
    } else if (plan.metadataKind === 'incomplete-hour') {
        provisionalFrom =
            plan.rangeKind === 'tokyo-day' ? '2026-08-01T10:00:00.000Z' : '2026-08-01T10:00:00.000Z'
    } else if (plan.metadataKind === 'incomplete-past-range') {
        provisionalFrom = undefined
    }

    const warnings: string[] = []
    if (wantsRows) warnings.push('INSIGHT_W6004')
    if (provisionalFrom !== undefined) warnings.push('INSIGHT_W6003')
    if (plan.timezone !== 'America/Los_Angeles') warnings.push('INSIGHT_W6005')
    if (!exact) warnings.push('INSIGHT_W6006')

    const firstRowTime =
        !wantsRows || plan.grain === undefined
            ? undefined
            : plan.grain === 'hour'
              ? '2026-08-01T12:00:00.000Z'
              : '2026-08-01T07:00:00.000Z'

    return {
        approximate: !exact,
        code: undefined,
        countryIsNull: wantsRows && plan.include === 'both-with-dims',
        firstRowTime,
        hasAggregate: plan.include !== 'rows-only',
        hasRows: wantsRows,
        nullMetrics: plan.impressionsZero,
        ok: true,
        partial: wantsRows || provisionalFrom !== undefined,
        provisionalFrom,
        requestCount,
        rowLimits: !wantsRows
            ? [1]
            : requestCount === 2
              ? [1, 25_000]
              : plan.include === 'both-no-dims' && plan.grain === undefined
                ? [1]
                : [25_000],
        signalAbortedAfter: true,
        warningCodes: warnings,
    }
}

const gscQueryStates = [
    'ok-complete',
    'ok-provisional-or-widened',
    'rejected-capability',
    'rejected-malformed',
] as const

const gscQueryPlanArb: Arbitrary<GscQueryPlan> = record({
    dataState: constantFrom<'final' | 'all' | 'hourly_all'>('final', 'all', 'hourly_all'),
    grain: constantFrom<'day' | 'hour' | undefined>('day', 'hour', undefined),
    impressionsZero: boolean(),
    include: constantFrom<IncludeShape>('agg-only', 'rows-only', 'both-no-dims', 'both-with-dims'),
    metadataKind: constantFrom<MetadataKind>(
        'none',
        'incomplete-in-range',
        'incomplete-past-range',
        'incomplete-hour',
        'malformed-row',
        'invalid-date',
        'invalid-row-time',
    ),
    nativeClicksSort: boolean(),
    rangeKind: constantFrom<GscRangeKind>('pacific-aligned', 'mid-day-utc', 'tokyo-day'),
    settledClock: boolean(),
    timezone: constantFrom<'America/Los_Angeles' | 'Asia/Tokyo'>(
        'America/Los_Angeles',
        'Asia/Tokyo',
    ),
})

const gscQueryLaw =
    'For every inclusion shape, grain, timezone, dataState, metadata boundary, zero-impression ratio, ordering, and malformed response, googleSearchConsole computes exact request counts, Pacific day/hour alignment, warnings W6003-W6006, null ctr/averagePosition when impressions===0, and INSIGHT_P5002 on malformed rows or timestamps.'

oracleProperty({
    owns: ['src/providers/google-search-console/index.ts'],
    id: 'gsc-temporal-freshness-warnings-and-metrics',
    law: {
        statement: gscQueryLaw,
        authority: gscAuthority,
        limits: 'Deterministic clocks and single-page mock responses; multi-page prefetching is verified in gsc-pagination-prefetch-and-max-rows.',
    },
    histories: {
        arbitrary: gscQueryPlanArb,
        runs: 40,
        fixedSeeds: [42, 137],
        states: [...gscQueryStates],
        constructed: [
            {
                name: 'agg-complete-settled-pacific',
                enters: ['ok-complete'],
                build: (base): GscQueryPlan => ({
                    ...base,
                    dataState: 'all',
                    grain: 'day',
                    impressionsZero: false,
                    include: 'agg-only',
                    metadataKind: 'none',
                    nativeClicksSort: true,
                    rangeKind: 'pacific-aligned',
                    settledClock: true,
                    timezone: 'America/Los_Angeles',
                }),
            },
            {
                name: 'hourly-aligned-LA-no-W6006',
                enters: ['ok-provisional-or-widened'],
                build: (base): GscQueryPlan => ({
                    ...base,
                    dataState: 'hourly_all',
                    grain: 'hour',
                    impressionsZero: false,
                    include: 'rows-only',
                    metadataKind: 'none',
                    nativeClicksSort: true,
                    rangeKind: 'pacific-aligned',
                    settledClock: true,
                    timezone: 'America/Los_Angeles',
                }),
            },
            {
                name: 'zero-impressions-midday-widened',
                enters: ['ok-provisional-or-widened'],
                build: (base): GscQueryPlan => ({
                    ...base,
                    dataState: 'all',
                    grain: 'day',
                    impressionsZero: true,
                    include: 'both-no-dims',
                    metadataKind: 'none',
                    nativeClicksSort: true,
                    rangeKind: 'mid-day-utc',
                    settledClock: true,
                    timezone: 'America/Los_Angeles',
                }),
            },
            {
                name: 'hourly-incomplete-hour-metadata',
                enters: ['ok-provisional-or-widened'],
                build: (base): GscQueryPlan => ({
                    ...base,
                    dataState: 'hourly_all',
                    grain: 'hour',
                    impressionsZero: false,
                    include: 'rows-only',
                    metadataKind: 'incomplete-hour',
                    nativeClicksSort: false,
                    rangeKind: 'tokyo-day',
                    settledClock: true,
                    timezone: 'Asia/Tokyo',
                }),
            },
            {
                name: 'invalid-row-timestamp-raises-P5002',
                enters: ['rejected-malformed'],
                build: (base): GscQueryPlan => ({
                    ...base,
                    dataState: 'all',
                    grain: 'day',
                    impressionsZero: false,
                    include: 'rows-only',
                    metadataKind: 'invalid-row-time',
                    nativeClicksSort: true,
                    rangeKind: 'pacific-aligned',
                    settledClock: true,
                    timezone: 'America/Los_Angeles',
                }),
            },
            {
                name: 'hourly-rows-on-final-rejects-capability',
                enters: ['rejected-capability'],
                build: (base): GscQueryPlan => ({
                    ...base,
                    dataState: 'final',
                    grain: 'hour',
                    impressionsZero: false,
                    include: 'rows-only',
                    metadataKind: 'none',
                    nativeClicksSort: true,
                    rangeKind: 'pacific-aligned',
                    settledClock: true,
                    timezone: 'America/Los_Angeles',
                }),
            },
        ],
    },
    model: modelGscQuery,
    driver: async (plan, observe) => {
        let requestCount = 0
        const rowLimits: number[] = []
        const controller = new AbortController()
        let receivedSignal: AbortSignal | null | undefined

        const range =
            plan.rangeKind === 'pacific-aligned'
                ? baseRange
                : plan.rangeKind === 'mid-day-utc'
                  ? { from: '2026-08-01T12:00:00.000Z', to: '2026-08-02T07:00:00.000Z' }
                  : { from: '2026-07-31T15:00:00.000Z', to: '2026-08-01T15:00:00.000Z' }

        const fetcher: TestFetch = async (_input, init) => {
            requestCount += 1
            receivedSignal = init?.signal
            const body = parseBody(init?.body)
            const dims = Array.isArray(body.dimensions) ? body.dimensions : []
            if (typeof body.rowLimit === 'number') {
                rowLimits.push(body.rowLimit)
            }
            if (plan.metadataKind === 'malformed-row') {
                return Response.json(
                    plan.include === 'agg-only'
                        ? {
                              rows: [
                                  {
                                      clicks: 1,
                                      ctr: 0,
                                      impressions: 1,
                                      keys: ['extra'],
                                      position: 1,
                                  },
                              ],
                          }
                        : { rows: [{ clicks: 'bad', ctr: 0, impressions: 1, position: 1 }] },
                )
            }
            const metadata =
                plan.metadataKind === 'incomplete-in-range'
                    ? { first_incomplete_date: '2026-08-01' }
                    : plan.metadataKind === 'incomplete-past-range'
                      ? { first_incomplete_date: '2026-08-02' }
                      : plan.metadataKind === 'incomplete-hour'
                        ? { first_incomplete_hour: '2026-08-01T03:00:00-07:00' }
                        : plan.metadataKind === 'invalid-date'
                          ? plan.dataState === 'hourly_all'
                              ? { first_incomplete_hour: 'bad-hour' }
                              : { first_incomplete_date: 'bad-date' }
                          : undefined

            const keys = dims.map((dim) =>
                dim === 'date'
                    ? plan.metadataKind === 'invalid-row-time'
                        ? 'not-a-day'
                        : '2026-08-01'
                    : dim === 'hour'
                      ? plan.metadataKind === 'invalid-row-time'
                          ? 'bad-hour'
                          : '2026-08-01T05:00:00-07:00'
                      : dim === 'country'
                        ? 'zzz'
                        : 'insight',
            )
            const clicks = plan.impressionsZero ? 0 : 4
            const impressions = plan.impressionsZero ? 0 : 8
            const position = plan.impressionsZero ? 0 : 3
            return Response.json({
                ...(metadata ? { metadata } : {}),
                rows: [
                    {
                        clicks,
                        ctr: impressions === 0 ? 0 : clicks / impressions,
                        impressions,
                        ...(keys.length > 0 ? { keys } : { keys: [] }),
                        position,
                    },
                ],
            })
        }

        try {
            const adapter = googleSearchConsole({
                auth: { getAccessToken: () => 'tok' },
                dataState: plan.dataState,
                fetch: fetcher,
                property: 'sc-domain:example.com',
            }).adapters.searchAnalytics

            const query = gscNormalized({
                dimensions: plan.include === 'both-with-dims' ? ['country', 'query'] : [],
                ...(plan.grain !== undefined ? { grain: plan.grain } : {}),
                include: {
                    aggregate: plan.include !== 'rows-only',
                    rows: plan.include !== 'agg-only',
                },
                metrics: ['clicks', 'impressions', 'ctr', 'averagePosition'],
                orderBy: plan.nativeClicksSort
                    ? [{ direction: 'desc', field: 'clicks' }]
                    : [{ direction: 'asc', field: 'query' }],
                time: range,
                timezone: plan.timezone,
            })

            const res = await adapter.execute(query, {
                ...baseContext,
                now: () =>
                    new Date(
                        plan.settledClock ? '2026-08-10T00:00:00.000Z' : '2026-08-03T00:00:00.000Z',
                    ),
                signal: controller.signal,
            })
            controller.abort()
            const sampleMetrics = res.data.aggregate ?? res.data.rows?.[0]?.metrics
            observe('outcome', {
                approximate: res.quality?.approximate === true,
                code: undefined,
                countryIsNull: res.data.rows?.[0]?.dimensions?.country === null,
                firstRowTime: res.data.rows?.[0]?.time,
                hasAggregate: res.data.aggregate !== undefined,
                hasRows: res.data.rows !== undefined,
                nullMetrics: sampleMetrics?.ctr === null && sampleMetrics?.averagePosition === null,
                ok: true,
                partial: res.quality?.partial === true,
                provisionalFrom: res.meta?.freshness?.provisionalFrom,
                requestCount,
                rowLimits: rowLimits.toSorted((left, right) => left - right),
                signalAbortedAfter: receivedSignal?.aborted === true,
                warningCodes: (res.quality?.warnings ?? []).map((w) => w.code),
            })
        } catch (error) {
            controller.abort()
            observe('outcome', {
                approximate: false,
                code: isInsightError(error) ? error.code : 'UNKNOWN',
                countryIsNull: false,
                firstRowTime: undefined,
                hasAggregate: false,
                hasRows: false,
                nullMetrics: false,
                ok: false,
                partial: false,
                provisionalFrom: undefined,
                requestCount,
                rowLimits: [],
                signalAbortedAfter:
                    receivedSignal === undefined ? false : receivedSignal?.aborted === true,
                warningCodes: [],
            })
        }
    },
    reached: (plan) => {
        const expected = modelGscQuery(plan)
        if (!expected.ok) {
            return expected.code === 'INSIGHT_P5002'
                ? ['rejected-malformed']
                : ['rejected-capability']
        }
        return expected.partial || expected.approximate
            ? ['ok-provisional-or-widened']
            : ['ok-complete']
    },
    check: (_plan, observations: ReadonlyArray<Observation>, expected) => {
        const actual = observations.find((o) => o.checkpoint === 'outcome')?.value
        return differs('outcome', gscQueryLaw, actual, expected) ?? pass
    },
    calibrations: [
        {
            name: 'rejects emitting W6006 for hour-aligned hourly-rows query',
            law: gscQueryLaw,
            history: { constructed: 'hourly-aligned-LA-no-W6006' },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? {
                              ...obs,
                              value: {
                                  ...obs.value,
                                  approximate: true,
                                  warningCodes: ['INSIGHT_W6004', 'INSIGHT_W6006'],
                              },
                          }
                        : obs,
                ),
        },
        {
            name: 'rejects NaN instead of null for ctr when impressions is zero',
            law: gscQueryLaw,
            history: { constructed: 'zero-impressions-midday-widened' },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, nullMetrics: false } }
                        : obs,
                ),
        },
    ],
})

type PaginationScenario =
    | 'short-page-cancels-prefetch'
    | 'hourly-skip-full-page'
    | 'max-rows-reached-warns'
    | 'limit-under-max-no-warn'

const paginationCases: readonly PaginationScenario[] = [
    'short-page-cancels-prefetch',
    'hourly-skip-full-page',
    'max-rows-reached-warns',
    'limit-under-max-no-warn',
]

const gscPaginationLaw =
    'For every multi-page response sequence and maxRows/limit combination, googleSearchConsole prefetches two pages ahead, aborts prefetched tail past a short page, reads past out-of-range hourly pages, and emits INSIGHT_W6002 only when maxRows caps the result.'

oracleProperty({
    owns: ['src/providers/google-search-console/index.ts'],
    id: 'gsc-pagination-prefetch-and-max-rows',
    work: { ratio: 1 },
    law: {
        statement: gscPaginationLaw,
        authority: gscAuthority,
        limits: 'Uses real Search Console 25,000-row pages over enumerated pagination boundaries.',
    },
    histories: {
        enumerated: paginationCases,
        states: ['prefetch-cancelled', 'hourly-skipped', 'capped-W6002', 'limited-clean'],
    },
    model: (scenario) => {
        switch (scenario) {
            case 'hourly-skip-full-page':
                return {
                    cancelledPrefetch: false,
                    hasW6002: false,
                    pre401AbortStops: true,
                    rowCount: 2,
                    startRows: [0, 25_000],
                    w6006Hours: true,
                }
            case 'max-rows-reached-warns':
                return {
                    cancelledPrefetch: false,
                    hasW6002: true,
                    pre401AbortStops: true,
                    rowCount: 2,
                    startRows: [0],
                    w6006Hours: false,
                }
            case 'limit-under-max-no-warn':
                return {
                    cancelledPrefetch: false,
                    hasW6002: false,
                    pre401AbortStops: true,
                    rowCount: 1,
                    startRows: [0],
                    w6006Hours: false,
                }
            case 'short-page-cancels-prefetch':
                return {
                    cancelledPrefetch: true,
                    hasW6002: false,
                    pre401AbortStops: true,
                    rowCount: 25_001,
                    startRows: [0, 25_000, 50_000],
                    w6006Hours: false,
                }
            default:
                return {
                    cancelledPrefetch: false,
                    hasW6002: false,
                    rowCount: 0,
                    startRows: [],
                }
        }
    },
    driver: async (scenario, observe) => {
        try {
            let cancelledSignal: AbortSignal | undefined
            const startRows: number[] = []
            const fetcher: TestFetch = async (_input, init) => {
                const body = parseBody(init?.body)
                const startRow = Number(body.startRow ?? 0)
                const rowLimit = Number(body.rowLimit ?? 0)
                startRows.push(startRow)

                if (scenario === 'short-page-cancels-prefetch') {
                    if (startRow === 0) {
                        return Response.json({
                            rows: Array.from({ length: rowLimit }, (_, index) => ({
                                clicks: 1,
                                ctr: 0.5,
                                impressions: 2,
                                keys: [`q${index}`],
                                position: 1,
                            })),
                        })
                    }
                    if (startRow === 25_000) {
                        return Response.json({
                            rows: [
                                {
                                    clicks: 1,
                                    ctr: 0.5,
                                    impressions: 2,
                                    keys: ['last'],
                                    position: 1,
                                },
                            ],
                        })
                    }
                    cancelledSignal = init?.signal ?? undefined
                    return new Promise((_resolve, reject) => {
                        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
                    })
                }

                if (scenario === 'hourly-skip-full-page') {
                    return Response.json({
                        rows:
                            startRow === 0
                                ? Array.from({ length: rowLimit }, () => ({
                                      clicks: 1,
                                      ctr: 0.5,
                                      impressions: 2,
                                      keys: ['2026-08-01T00:00:00-07:00'],
                                      position: 1,
                                  }))
                                : [
                                      {
                                          clicks: 2,
                                          ctr: 0.5,
                                          impressions: 4,
                                          keys: ['2026-08-01T03:00:00-07:00'],
                                          position: 1,
                                      },
                                      {
                                          clicks: 3,
                                          ctr: 0.5,
                                          impressions: 6,
                                          keys: ['2026-08-01T04:00:00-07:00'],
                                          position: 1,
                                      },
                                  ],
                    })
                }

                const items = [
                    { clicks: 1, ctr: 0.5, impressions: 2, keys: ['first'], position: 1 },
                    { clicks: 2, ctr: 0.5, impressions: 4, keys: ['second'], position: 1 },
                ]
                return Response.json({
                    rows: scenario === 'limit-under-max-no-warn' ? items : items.slice(0, rowLimit),
                })
            }

            const maxRows =
                scenario === 'short-page-cancels-prefetch'
                    ? 100_000
                    : scenario === 'hourly-skip-full-page'
                      ? 50_000
                      : scenario === 'limit-under-max-no-warn'
                        ? 5
                        : 2
            const dataState = scenario === 'hourly-skip-full-page' ? 'hourly_all' : 'all'
            const source = googleSearchConsole({
                advanced: { maxRows },
                auth: { getAccessToken: () => 'tok' },
                dataState,
                fetch: fetcher,
                property: 'sc-domain:example.com',
            }).adapters.searchAnalytics

            const query =
                scenario === 'hourly-skip-full-page'
                    ? gscNormalized({
                          grain: 'hour',
                          include: { aggregate: false, rows: true },
                          limit: 2,
                          time: {
                              from: '2026-08-01T10:30:00.000Z',
                              to: '2026-08-01T12:00:00.000Z',
                          },
                      })
                    : gscNormalized({
                          dimensions: ['query'],
                          include: { aggregate: false, rows: true },
                          ...(scenario === 'limit-under-max-no-warn' ? { limit: 1 } : {}),
                      })

            const result = await source.execute(query, baseContext)

            // Aborting during a 401 response stops before requesting a fresh token (#105).
            const abort401Ctrl = new AbortController()
            let fetches401 = 0
            let pre401AbortStops = false
            const abort401Adapter = googleSearchConsole({
                auth: { getAccessToken: () => 'tok' },
                fetch: async () => {
                    fetches401 += 1
                    abort401Ctrl.abort(new Error('abort-before-refresh'))
                    return Response.json({ error: { message: 'expired' } }, { status: 401 })
                },
                property: 'sc-domain:example.com',
            }).adapters.searchAnalytics
            try {
                await abort401Adapter.execute(gscNormalized({}), {
                    ...baseContext,
                    signal: abort401Ctrl.signal,
                })
            } catch (err) {
                pre401AbortStops =
                    fetches401 === 1 &&
                    err instanceof Error &&
                    err.message === 'abort-before-refresh'
            }

            const w6006 = result.quality?.warnings?.find((w) => w.code === 'INSIGHT_W6006')
            observe('outcome', {
                cancelledPrefetch: cancelledSignal?.aborted === true,
                hasW6002:
                    result.quality?.warnings?.some((w) => w.code === 'INSIGHT_W6002') ?? false,
                pre401AbortStops,
                rowCount: result.data.rows?.length ?? 0,
                startRows,
                w6006Hours: w6006?.message.includes('hours') ?? false,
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
            case 'short-page-cancels-prefetch':
                return ['prefetch-cancelled']
            case 'hourly-skip-full-page':
                return ['hourly-skipped']
            case 'max-rows-reached-warns':
                return ['capped-W6002']
            case 'limit-under-max-no-warn':
                return ['limited-clean']
            default:
                return ['limited-clean']
        }
    },
    check: (_scenario, observations: ReadonlyArray<Observation>, expected) => {
        const actual = observations.find((o) => o.checkpoint === 'outcome')?.value
        return differs('outcome', gscPaginationLaw, actual, expected) ?? pass
    },
    calibrations: [
        {
            name: 'rejects leaking uncancelled prefetched page request',
            law: gscPaginationLaw,
            history: { enumerated: 0 },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, cancelledPrefetch: false } }
                        : obs,
                ),
        },
        {
            name: 'rejects omitting W6002 when maxRows caps result',
            law: gscPaginationLaw,
            history: { enumerated: 2 },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, hasW6002: false } }
                        : obs,
                ),
        },
    ],
})
