/*
Core configuration validation, diagnostics, scheduling, deduplication, aborts, scopes, plugins,
and hooks own the runtime guarantees of `createInsight` and its diagnostic surface.

```ts
validateConfig({ scopes: { Bad: [provider] } }) // → { ok: false, diagnostics: [INSIGHT_C1002] }
await Promise.all([insight.query(q), insight.query(q)]) // → 1 adapter execution, 2 isolated copies
```

Naive implementations run unshared duplicate queries concurrently, let one caller's abort cancel
other shared callers, mutate shared result objects across callers, crash on hook callbacks, or
leak configuration errors asymmetrically between `validateConfig` and `createInsight`.

The mechanism pairs independent structural validators, UTF-8 byte counters, edit-distance models,
and deterministic execution state machines with async drivers wrapped in error capture.

Laws:
- For every diagnostic code, `ProviderError` option set, foreign-copy symbol tag, record check,
  suggestion query, and UTF-8 string, `insightDiagnostics`, `ProviderError`, `isInsightError`,
  `isProviderError`, `warningDiagnostic`, `closest`, `isRecord`, `isObject`, `utf8Length`, and
  `toHex` agree with independent diagnostic, edit-distance, and TextEncoder models.
- For every configuration, Scope lookup, concurrency batch, deduplicated query, abort sequence,
  plugin resolver, hook ordering, and `throw: false` call, `validateConfig`, `createInsight`,
  `defineInsightConfig`, `defineProvider`, `definePlugin`, and `describe()` enforce every
  structural code, 8-slot concurrency bound, abort isolation, result cloning, hook isolation, and
  JSON description invariant without unintended I/O.

How the oracle knows: models mirror the diagnostic catalog, `TextEncoder.encode().length`,
edit-distance bounds, configuration rules, concurrency/dedup state transitions, and expected hook
event sequences independently without importing Core helpers.

Limits: queue compaction past 64 settled slots is exercised with a dedicated burst history rather
than launching >70 queries on every generated run.
*/

import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import { boolean, constantFrom, oneof, record, string, type Arbitrary } from 'fast-check'
import { vi } from 'vitest'

import { defineInsightConfig, definePlugin, defineProvider } from '../src/core/config.ts'
import {
    historyCorrupt,
    historyUnavailable,
    invalidConfiguration,
    invalidEvent,
    invalidQuery,
    isInsightError,
    isProviderError,
    missingConfiguration,
    networkError,
    ProviderError,
    requireRecord,
    unknownScope,
    unsupported,
    unsupportedDimension,
} from '../src/core/errors.ts'
import { createInsight } from '../src/core/insight.ts'
import type { NormalizedMetricQuery } from '../src/core/schema.ts'
import {
    closest,
    compareStrings,
    dimensionValue,
    isDimensionValue,
    isObject,
    isRecord,
    prototypeNames,
    reportUncaught,
    toHex,
    utf8Length,
} from '../src/core/shared.ts'
import { validateConfig } from '../src/core/validate.ts'
import {
    diagnosticsDocsBase,
    formatDiagnostic,
    insightDiagnostics,
    warningDiagnostic,
    type InsightDiagnosticCode,
} from '../src/diagnostics/index.ts'
import { defineMetricAdapter, type MetricAdapterOutput } from '../src/metrics/index.ts'

const coreAuthority = 'docs/architecture.md § Architecture boundaries and public contract'

type Captured =
    | {
          readonly code?: string
          readonly errorName?: string
          readonly ok: false
          readonly provider?: boolean
      }
    | { readonly ok: true; readonly value: unknown }

const capture = (fn: () => unknown): Captured => {
    try {
        return { ok: true, value: fn() }
    } catch (error) {
        try {
            if (isInsightError(error)) {
                return { code: error.code, ok: false, provider: isProviderError(error) }
            }
        } catch {
            return { errorName: 'DiagnosticRegistryBroken', ok: false }
        }
        return { errorName: error instanceof Error ? error.name : 'non-error', ok: false }
    }
}

const captureAsync = async (fn: () => Promise<unknown>): Promise<Captured> => {
    try {
        return { ok: true, value: await fn() }
    } catch (error) {
        try {
            if (isInsightError(error)) {
                return { code: error.code, ok: false, provider: isProviderError(error) }
            }
        } catch {
            return { errorName: 'DiagnosticRegistryBroken', ok: false }
        }
        return { errorName: error instanceof Error ? error.name : 'non-error', ok: false }
    }
}

interface DiagnosticsSharedHistory {
    readonly bytes: readonly number[]
    readonly codeSample: InsightDiagnosticCode
    readonly hasReportError: boolean
    readonly providerExplicitRetryable?: boolean | undefined
    readonly providerStatus?: number | undefined
    readonly queryCandidate: string
    readonly utf8Text: string
}

const allDiagnosticCodes: readonly InsightDiagnosticCode[] = [
    'INSIGHT_C1001',
    'INSIGHT_C1002',
    'INSIGHT_C1003',
    'INSIGHT_C1004',
    'INSIGHT_Q2001',
    'INSIGHT_Q2002',
    'INSIGHT_Q2003',
    'INSIGHT_Q2004',
    'INSIGHT_Q2005',
    'INSIGHT_Q2006',
    'INSIGHT_E3001',
    'INSIGHT_H4001',
    'INSIGHT_H4002',
    'INSIGHT_P5001',
    'INSIGHT_P5002',
    'INSIGHT_W6001',
    'INSIGHT_W6002',
    'INSIGHT_W6003',
    'INSIGHT_W6004',
    'INSIGHT_W6005',
    'INSIGHT_W6006',
    'INSIGHT_W6007',
]

const diagArb: Arbitrary<DiagnosticsSharedHistory> = record({
    bytes: constantFrom([0, 15, 16, 255], [0xab, 0x01], []),
    codeSample: constantFrom(...allDiagnosticCodes),
    hasReportError: boolean(),
    providerExplicitRetryable: constantFrom<boolean | undefined>(undefined, true, false),
    providerStatus: constantFrom<number | undefined>(undefined, 400, 429, 500, 502, 503, 504),
    queryCandidate: constantFrom(
        'spen',
        'requests',
        'reqests',
        'completelydifferentname',
        'x'.repeat(130),
    ),
    utf8Text: oneof(
        constantFrom('ascii', 'café', '日本語', '𝄞music', '\ud800', '\udfff', '\ud800a'),
        string({ maxLength: 20 }),
    ),
})

const modelRetryableStatuses = new Set([429, 500, 502, 503, 504])

const modelExpectedDocsUrl = (code: InsightDiagnosticCode): string =>
    `https://insight.liria.me/errors#${code.toLowerCase()}`

const modelEditDistance = (a: string, b: string): number => {
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
    for (let i = 1; i <= a.length; i += 1) {
        const cur = [i]
        for (let j = 1; j <= b.length; j += 1) {
            cur[j] = Math.min(
                prev[j]! + 1,
                cur[j - 1]! + 1,
                prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
            )
        }
        prev = cur
    }
    return prev[b.length]!
}

const modelClosest = (name: string, candidates: readonly string[]): string | undefined => {
    if (name.length > 128) return undefined
    const maxDist = Math.max(2, Math.floor(name.length / 3))
    const lower = name.toLowerCase()
    let best: string | undefined
    let bestDist = maxDist + 1
    for (const candidate of candidates) {
        if (Math.abs(name.length - candidate.length) > maxDist) continue
        const dist = modelEditDistance(lower, candidate.toLowerCase())
        if (dist < bestDist) {
            best = candidate
            bestDist = dist
        }
    }
    return best
}

const diagStates = (plan: DiagnosticsSharedHistory): string[] => {
    const reached: string[] = []
    if (plan.codeSample.startsWith('INSIGHT_W')) reached.push('warning-code')
    if (plan.utf8Text.includes('\ud800') || plan.utf8Text.includes('\udfff')) {
        reached.push('lone-surrogate')
    }
    if (!plan.hasReportError) reached.push('console-fallback')
    if (plan.queryCandidate.length > 128) reached.push('suggestion-capped')
    return reached
}

const buildSampleDiagnostic = (code: InsightDiagnosticCode) => {
    switch (code) {
        case 'INSIGHT_C1003':
            return insightDiagnostics.INSIGHT_C1003({ known: ['prod', 'stage'], scope: 'dev' })
        case 'INSIGHT_C1004':
            return insightDiagnostics.INSIGHT_C1004({ metric: 'hits', scope: 'default' })
        case 'INSIGHT_Q2002':
            return insightDiagnostics.INSIGHT_Q2002({ metric: 'spen', suggestion: 'spent' })
        case 'INSIGHT_Q2003':
            return insightDiagnostics.INSIGHT_Q2003({ dimension: 'cntry', suggestion: undefined })
        case 'INSIGHT_Q2005':
            return insightDiagnostics.INSIGHT_Q2005({ metrics: ['a', 'b'] })
        case 'INSIGHT_Q2006':
            return insightDiagnostics.INSIGHT_Q2006()
        case 'INSIGHT_H4001':
            return insightDiagnostics.INSIGHT_H4001({ location: 'k:1' })
        case 'INSIGHT_P5001':
            return insightDiagnostics.INSIGHT_P5001({
                message: 'denied',
                provider: 'app',
                status: 403,
            })
        case 'INSIGHT_P5002':
            return insightDiagnostics.INSIGHT_P5002({
                message: 'busy',
                provider: 'app',
                status: 429,
            })
        default:
            return insightDiagnostics[code]({ message: 'msg' })
    }
}

oracleProperty({
    owns: [
        'src/diagnostics/index.ts',
        'src/diagnostics/catalog.ts',
        'src/diagnostics/fixes.ts',
        'src/core/errors.ts',
        'src/core/shared.ts',
    ],
    id: 'diagnostics-and-shared-utilities',
    work: { ratio: 1 },
    law: {
        statement:
            'For every diagnostic code, ProviderError option, foreign-copy symbol, object/dimension predicate, suggestion candidate, UTF-8 string, byte buffer, and error sink, diagnostics and shared utilities preserve branding, docs URLs, UTF-8 byte counts, edit-distance bounds, and uncaught-error routing.',
        authority: coreAuthority,
        limits: 'Evaluates all 22 built-in diagnostic codes plus custom foreign errors and warning codes.',
    },
    histories: {
        arbitrary: diagArb,
        runs: 40,
        fixedSeeds: [42, 137],
        states: ['warning-code', 'lone-surrogate', 'console-fallback', 'suggestion-capped'],
        constructed: [
            {
                name: 'warning-and-surrogate-console-fallback',
                enters: ['warning-code', 'lone-surrogate', 'console-fallback', 'suggestion-capped'],
                build: (base): DiagnosticsSharedHistory => ({
                    ...base,
                    codeSample: 'INSIGHT_W6004',
                    hasReportError: false,
                    queryCandidate: 'x'.repeat(130),
                    utf8Text: '\ud800a',
                }),
            },
        ],
    },
    model: (plan) => {
        const expectedRetryable =
            plan.providerExplicitRetryable ??
            (plan.providerStatus !== undefined && modelRetryableStatuses.has(plan.providerStatus))
        const expectedProviderCode = expectedRetryable ? 'INSIGHT_P5002' : 'INSIGHT_P5001'
        const encodedLength = new TextEncoder().encode(plan.utf8Text).byteLength
        return {
            closestMatch: {
                ok: true,
                value: modelClosest(plan.queryCandidate, ['requests', 'spent', 'revenue']),
            },
            compareStr: { ok: true, value: -1 },
            diagnosticMeta: {
                ok: true,
                value: {
                    code: plan.codeSample,
                    docs: modelExpectedDocsUrl(plan.codeSample),
                    hasFix: true,
                    isError: !plan.codeSample.startsWith('INSIGHT_W'),
                    matchesOwn: true,
                    matchesOther: false,
                },
            },
            dimensionsAndRecords: {
                ok: true,
                value: {
                    dateIsObjNotRecord: true,
                    dimBool: true,
                    dimInf: null,
                    dimNan: null,
                    nullProtoIsRecord: true,
                    protoHasToString: true,
                    reqRecordFail: 'INSIGHT_Q2001',
                },
            },
            docsBase: 'https://insight.liria.me/errors',
            factoriesAndForeign: {
                ok: true,
                value: {
                    c1001: 'INSIGHT_C1001',
                    c1002: 'INSIGHT_C1002',
                    c1003HasScope: true,
                    e3001: 'INSIGHT_E3001',
                    foreignInsightErr: true,
                    foreignProviderErr: true,
                    formattedContainsSee: true,
                    h4001: 'INSIGHT_H4001',
                    h4002: 'INSIGHT_H4002',
                    netRetryable: true,
                    plainNotError: false,
                    q2002NoHint: 'Did you mean "spent"?',
                    q2003NoHint:
                        'Use a dimension of the adapter that serves the selected Metrics; describe() lists them.',
                    q2004: 'INSIGHT_Q2004',
                },
            },
            hexOutput: {
                ok: true,
                value: plan.bytes.map((b) => b.toString(16).padStart(2, '0')).join(''),
            },
            providerErr: {
                ok: true,
                value: {
                    code: expectedProviderCode,
                    docs: modelExpectedDocsUrl(expectedProviderCode),
                    isInsight: true,
                    isProvider: true,
                    provider: 'cloudflare',
                    retryable: expectedRetryable,
                },
            },
            uncaughtCalls: { ok: true, value: 1 },
            utf8Bytes: { ok: true, value: encodedLength },
            warningsCheck: {
                ok: true,
                value: {
                    builtInIsCatalog: true,
                    builtInNotThrownError: false,
                    customIsCatalog: false,
                    customMessage: 'Custom',
                },
            },
        }
    },
    driver: (plan, observe) => {
        observe('docsBase', diagnosticsDocsBase)
        observe(
            'diagnosticMeta',
            capture(() => {
                const diag = buildSampleDiagnostic(plan.codeSample)
                const otherCode: InsightDiagnosticCode =
                    plan.codeSample === 'INSIGHT_C1001' ? 'INSIGHT_Q2001' : 'INSIGHT_C1001'
                return {
                    code: diag.code,
                    docs: diag.docs,
                    hasFix: typeof diag.fix === 'string' && diag.fix.length > 0,
                    isError: isInsightError(diag),
                    matchesOwn: insightDiagnostics[plan.codeSample].is(diag),
                    matchesOther: insightDiagnostics[otherCode].is(diag),
                }
            }),
        )
        observe(
            'providerErr',
            capture(() => {
                const err = new ProviderError('cloudflare', 'boom', {
                    providerCode: 'E_RATE',
                    ...(plan.providerExplicitRetryable !== undefined
                        ? { retryable: plan.providerExplicitRetryable }
                        : {}),
                    ...(plan.providerStatus !== undefined ? { status: plan.providerStatus } : {}),
                })
                return {
                    code: err.code,
                    docs: err.docs,
                    isInsight: isInsightError(err),
                    isProvider: isProviderError(err),
                    provider: err.provider,
                    retryable: err.retryable,
                }
            }),
        )
        observe(
            'factoriesAndForeign',
            capture(() => {
                const foreign = Object.defineProperties(new Error('Unavailable'), {
                    code: { value: 'INSIGHT_P5002' },
                    retryable: { value: true },
                    [Symbol.for('insight-ts.ProviderError')]: { value: true },
                })
                const foreignGeneric = Object.defineProperty(
                    new Error('Foreign'),
                    Symbol.for('insight-ts.InsightError'),
                    {
                        value: true,
                    },
                )
                const scopeErr = unknownScope('missing', ['prod'])
                const c1 = missingConfiguration('m')
                const c2 = invalidConfiguration('i')
                const q1 = invalidQuery('q')
                const q3 = unsupportedDimension('foo', [])
                const q4 = unsupported('no')
                const e1 = invalidEvent('ev')
                const h1 = historyCorrupt('loc')
                const h2 = historyUnavailable('unavail')
                const net = networkError('gsc', new Error('reset'))
                const q2 = insightDiagnostics.INSIGHT_Q2002({ metric: 'spen', suggestion: 'spent' })
                return {
                    c1001: c1.code,
                    c1002: c2.code,
                    c1003HasScope: scopeErr.fix?.includes('"prod"') ?? false,
                    e3001: e1.code,
                    foreignInsightErr: isInsightError(foreignGeneric) && isInsightError(foreign),
                    foreignProviderErr: isProviderError(foreign),
                    formattedContainsSee: formatDiagnostic(q1).includes(
                        'see: https://insight.liria.me/errors#insight_q2001',
                    ),
                    h4001: h1.code,
                    h4002: h2.code,
                    netRetryable: net.retryable && net.code === 'INSIGHT_P5002',
                    plainNotError:
                        isInsightError(new Error('INSIGHT_Q2001')) || isProviderError(c1),
                    q2002NoHint: q2.fix,
                    q2003NoHint: q3.fix,
                    q2004: q4.code,
                }
            }),
        )
        observe(
            'warningsCheck',
            capture(() => {
                const builtIn = warningDiagnostic({ code: 'INSIGHT_W6001', message: 'Sampled' })
                const custom = warningDiagnostic({ code: 'APP_W1', message: 'Custom' })
                return {
                    builtInIsCatalog: insightDiagnostics.INSIGHT_W6001.is(builtIn),
                    builtInNotThrownError: isInsightError(builtIn),
                    customIsCatalog: insightDiagnostics.is(custom),
                    customMessage: custom.why,
                }
            }),
        )
        observe(
            'closestMatch',
            capture(() => closest(plan.queryCandidate, ['requests', 'spent', 'revenue'])),
        )
        observe(
            'compareStr',
            capture(() => compareStrings('a', 'b')),
        )
        observe(
            'dimensionsAndRecords',
            capture(() => {
                const nullProto: Record<string, unknown> = Object.assign(Object.create(null), {
                    a: 1,
                })
                const reqFail = capture(() => requireRecord([], 'Query'))
                return {
                    dateIsObjNotRecord: isObject(new Date()) && !isRecord(new Date()),
                    dimBool: isDimensionValue(false) && dimensionValue('hi') === 'hi',
                    dimInf: dimensionValue(Number.POSITIVE_INFINITY),
                    dimNan: dimensionValue(Number.NaN),
                    nullProtoIsRecord: isRecord(nullProto),
                    protoHasToString: prototypeNames.has('toString'),
                    reqRecordFail: !reqFail.ok ? reqFail.code : 'OK',
                }
            }),
        )
        observe(
            'utf8Bytes',
            capture(() => utf8Length(plan.utf8Text)),
        )
        observe(
            'hexOutput',
            capture(() => toHex(new Uint8Array(plan.bytes))),
        )
        observe(
            'uncaughtCalls',
            capture(() => {
                let calls = 0
                const origReport = globalThis.reportError
                const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'reportError')
                const consoleSpy = !plan.hasReportError
                    ? vi.spyOn(console, 'error').mockImplementation(() => {
                          calls += 1
                      })
                    : undefined
                try {
                    if (plan.hasReportError) {
                        globalThis.reportError = () => {
                            calls += 1
                        }
                    } else {
                        Reflect.deleteProperty(globalThis, 'reportError')
                    }
                    reportUncaught(new Error('uncaught'))
                    return calls
                } finally {
                    if (descriptor) Object.defineProperty(globalThis, 'reportError', descriptor)
                    else globalThis.reportError = origReport
                    consoleSpy?.mockRestore()
                }
            }),
        )
    },
    reached: diagStates,
    check: (_plan, observations: ReadonlyArray<Observation>, expected) => {
        const byCheckpoint = new Map(observations.map((obs) => [obs.checkpoint, obs.value]))
        return (
            differs(
                'docsBase',
                'docs base matches insight.liria.me/errors',
                byCheckpoint.get('docsBase'),
                expected.docsBase,
            ) ??
            differs(
                'diagnosticMeta',
                'all built-in diagnostic codes emit valid docs, fix, and .is predicates',
                byCheckpoint.get('diagnosticMeta'),
                expected.diagnosticMeta,
            ) ??
            differs(
                'providerErr',
                'ProviderError derives retryable code and properties',
                byCheckpoint.get('providerErr'),
                expected.providerErr,
            ) ??
            differs(
                'factoriesAndForeign',
                'error factories and cross-copy symbols match catalog codes',
                byCheckpoint.get('factoriesAndForeign'),
                expected.factoriesAndForeign,
            ) ??
            differs(
                'warningsCheck',
                'warnings are not treated as Insight errors',
                byCheckpoint.get('warningsCheck'),
                expected.warningsCheck,
            ) ??
            differs(
                'closestMatch',
                'closest honors typo threshold and 128-char cap',
                byCheckpoint.get('closestMatch'),
                expected.closestMatch,
            ) ??
            differs(
                'compareStr',
                'compareStrings compares lexicographically',
                byCheckpoint.get('compareStr'),
                expected.compareStr,
            ) ??
            differs(
                'dimensionsAndRecords',
                'record, dimension, and prototype guards reject non-plain objects',
                byCheckpoint.get('dimensionsAndRecords'),
                expected.dimensionsAndRecords,
            ) ??
            differs(
                'utf8Bytes',
                'utf8Length matches TextEncoder byte length including surrogates',
                byCheckpoint.get('utf8Bytes'),
                expected.utf8Bytes,
            ) ??
            differs(
                'hexOutput',
                'toHex formats zero-padded lowercase hex bytes',
                byCheckpoint.get('hexOutput'),
                expected.hexOutput,
            ) ??
            differs(
                'uncaughtCalls',
                'reportUncaught uses reportError with console.error fallback',
                byCheckpoint.get('uncaughtCalls'),
                expected.uncaughtCalls,
            ) ??
            pass
        )
    },
    calibrations: [
        {
            name: 'rejects miscounting lone surrogate utf8 byte length',
            law: 'utf8Length matches TextEncoder byte length including surrogates',
            history: { constructed: 'warning-and-surrogate-console-fallback' },
            corrupt: (trace) =>
                trace.map((obs) =>
                    obs.checkpoint === 'utf8Bytes'
                        ? { ...obs, value: { ok: true, value: 99 } }
                        : obs,
                ),
        },
        {
            name: 'rejects treating warnings as thrown Insight errors',
            law: 'warnings are not treated as Insight errors',
            history: { constructed: 'warning-and-surrogate-console-fallback' },
            corrupt: (trace) =>
                trace.map((obs) => {
                    if (
                        obs.checkpoint === 'warningsCheck' &&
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
                                value: { ...obs.value.value, builtInNotThrownError: true },
                            },
                        }
                    }
                    return obs
                }),
        },
    ],
})

type RuntimeScenario =
    | 'dedupe-and-clone-isolation'
    | 'concurrency-and-abort-semantics'
    | 'hooks-ordering-and-isolation'
    | 'plugin-controller-and-sources'
    | 'scopes-and-throw-false'
    | 'validation-matrix-and-io-free-describe'
    | 'queue-compaction-burst'

interface CoreRuntimeHistory {
    readonly configBadHookFn: boolean
    readonly configBadPlugin: boolean
    readonly configBadValidateReturn: boolean
    readonly configCollision: boolean
    readonly scenario: RuntimeScenario
}

const coreRuntimeArb: Arbitrary<CoreRuntimeHistory> = record({
    configBadHookFn: boolean(),
    configBadPlugin: boolean(),
    configBadValidateReturn: boolean(),
    configCollision: boolean(),
    scenario: constantFrom<RuntimeScenario>(
        'dedupe-and-clone-isolation',
        'concurrency-and-abort-semantics',
        'hooks-ordering-and-isolation',
        'plugin-controller-and-sources',
        'scopes-and-throw-false',
        'validation-matrix-and-io-free-describe',
        'queue-compaction-burst',
    ),
})

const time = {
    from: '2026-08-01T00:00:00.000Z',
    to: '2026-08-02T00:00:00.000Z',
} as const

const coreStates = (plan: CoreRuntimeHistory): string[] => [plan.scenario]

const buildInvalidConfigDiagnostics = (plan: CoreRuntimeHistory): string[] => {
    const expected: string[] = []
    if (plan.configCollision) expected.push('INSIGHT_C1004')
    if (plan.configBadPlugin) expected.push('INSIGHT_C1002')
    if (plan.configBadHookFn) expected.push('INSIGHT_C1002')
    if (plan.configBadValidateReturn) expected.push('INSIGHT_C1002')
    return expected
}

const makeUsageAdapter = (
    execute: (
        query: NormalizedMetricQuery,
        context: { readonly signal?: AbortSignal | undefined },
    ) => MetricAdapterOutput | Promise<MetricAdapterOutput>,
) =>
    defineMetricAdapter({
        dimensions: { account: { operators: ['eq'], type: 'string' } },
        execute,
        metrics: { spent: {}, units: {} },
    })

const makeScopeProvider = (v: number) =>
    defineProvider({
        adapters: {
            t: makeUsageAdapter((q) => {
                const acct = q.where && 'field' in q.where ? q.where.value : ''
                if (acct === 'bug') throw new Error('adapter-bug')
                if (acct === 'outage') throw new ProviderError('app', 'Down', { status: 503 })
                return { aggregate: { spent: v } }
            }),
        },
        id: 'traffic',
    })

const throwHookErr = () => {
    throw new Error('hook-err')
}

const codesOf = (opts: unknown): string[] => {
    // @ts-expect-error runtime boundary check on validateConfig
    const res = validateConfig(opts)
    return res.ok ? [] : res.diagnostics.map((d) => d.code)
}

oracleProperty({
    owns: [
        'src/core/insight.ts',
        'src/core/validate.ts',
        'src/core/config.ts',
        'src/core/describe.ts',
    ],
    id: 'core-runtime-config-and-execution',
    law: {
        statement:
            'For every client config, Scope directory, plugin setup, hook lifecycle, concurrency queue, dedupe key, abort signal, and throw mode, Core validates config without I/O, limits active executions to 8, deduplicates concurrent identical queries with isolated result clones, keeps shared executions alive until the last caller aborts, and isolates after/error hook faults.',
        authority: coreAuthority,
        limits: 'Schedules deterministic Promise-resolved adapter gates rather than network sockets.',
    },
    histories: {
        arbitrary: coreRuntimeArb,
        runs: 25,
        fixedSeeds: [42, 137],
        states: [
            'dedupe-and-clone-isolation',
            'concurrency-and-abort-semantics',
            'hooks-ordering-and-isolation',
            'plugin-controller-and-sources',
            'scopes-and-throw-false',
            'validation-matrix-and-io-free-describe',
            'queue-compaction-burst',
        ],
        constructed: [
            {
                name: 'dedupe-clone',
                enters: ['dedupe-and-clone-isolation'],
                build: (b): CoreRuntimeHistory => ({
                    ...b,
                    scenario: 'dedupe-and-clone-isolation',
                }),
            },
            {
                name: 'concurrency-abort',
                enters: ['concurrency-and-abort-semantics'],
                build: (b): CoreRuntimeHistory => ({
                    ...b,
                    scenario: 'concurrency-and-abort-semantics',
                }),
            },
            {
                name: 'hooks-lifecycle',
                enters: ['hooks-ordering-and-isolation'],
                build: (b): CoreRuntimeHistory => ({
                    ...b,
                    scenario: 'hooks-ordering-and-isolation',
                }),
            },
            {
                name: 'plugin-sources',
                enters: ['plugin-controller-and-sources'],
                build: (b): CoreRuntimeHistory => ({
                    ...b,
                    scenario: 'plugin-controller-and-sources',
                }),
            },
            {
                name: 'scopes-throw-false',
                enters: ['scopes-and-throw-false'],
                build: (b): CoreRuntimeHistory => ({ ...b, scenario: 'scopes-and-throw-false' }),
            },
            {
                name: 'validation-describe',
                enters: ['validation-matrix-and-io-free-describe'],
                build: (b): CoreRuntimeHistory => ({
                    ...b,
                    configBadHookFn: true,
                    configBadPlugin: true,
                    configBadValidateReturn: true,
                    configCollision: true,
                    scenario: 'validation-matrix-and-io-free-describe',
                }),
            },
            {
                name: 'queue-compaction',
                enters: ['queue-compaction-burst'],
                build: (b): CoreRuntimeHistory => ({ ...b, scenario: 'queue-compaction-burst' }),
            },
        ],
    },
    model: (plan) => {
        switch (plan.scenario) {
            case 'dedupe-and-clone-isolation':
                return {
                    ok: true,
                    value: {
                        distinctKeyExecutions: 8,
                        independentCallFailed: true,
                        independentOkValue: 7,
                        metaHasCursorFn: true,
                        rowsDistinct: true,
                        secondAfterMutate: {
                            aggSpent: 2,
                            bucketTimezone: 'UTC',
                            provisionalFrom: '2026-08-01T00:00:00.000Z',
                            rowAccount: 'acme',
                            rowSpent: 2,
                            rowTime: '2026-08-01T00:00:00.000Z',
                            sampled: true,
                            warnMsg: 'S',
                        },
                        totalExecutions: 1,
                    },
                }
            case 'concurrency-and-abort-semantics':
                return {
                    ok: true,
                    value: {
                        abandonedAborted: true,
                        alreadyAbortedSkippedIo: true,
                        compareFailureCancelledSibling: true,
                        maxConcurrent: 8,
                        queuedAbortedSkippedIo: true,
                        sharedSurvivedFirstAbort: 6,
                        sharedSurvivedSecondAbort: 8,
                        signalForwarded: true,
                        signalOmittedByDefault: true,
                        syncBoomExecuteCalls: 30,
                        syncBoomRejectedCount: 30,
                        totalExecuted: 12,
                    },
                }
            case 'hooks-ordering-and-isolation':
                return {
                    ok: true,
                    value: {
                        beforeAdapterErrorReachedAfter: true,
                        beforeQueryThrows: true,
                        calls: [
                            'plugin:beforeQuery:auto:compare',
                            'options:beforeQuery:auto:compare',
                            'plugin:beforeAdapter:app.usage',
                            'options:beforeAdapter:app.usage',
                            'plugin:beforeAdapter:app.usage',
                            'options:beforeAdapter:app.usage',
                            'plugin:afterAdapter:1',
                            'options:afterAdapter:1',
                            'plugin:afterAdapter:1',
                            'options:afterAdapter:1',
                            'plugin:onWarning:INSIGHT_W6001',
                            'options:onWarning:INSIGHT_W6001',
                            'plugin:afterQuery',
                            'options:afterQuery',
                        ],
                        filledRowsCount: 1,
                        filledRowsPartial: true,
                        onErrorCodes: ['INSIGHT_Q2002', 'bug'],
                        reportErrorCount: 4,
                        sharedQueryRefCount: 1,
                        sharedRequestsReported: 2,
                    },
                }
            case 'plugin-controller-and-sources':
                return {
                    ok: true,
                    value: {
                        controllerReady: true,
                        describedPlugins: { store: { adapters: ['mixed.managed'] } },
                        directHistoryCode: 'INSIGHT_H4002',
                        doubleServeCode: 'INSIGHT_C1002',
                        executeCalls: 3,
                        lateServeCode: 'INSIGHT_C1002',
                        liveNoHistoryQuality: true,
                        requests: ['auto', 'history'],
                        unknownAdapterExecuteCode: 'INSIGHT_C1002',
                    },
                }
            case 'scopes-and-throw-false':
                return {
                    ok: true,
                    value: {
                        bugRethrown: true,
                        defineQueryIdentity: true,
                        invalidOk: false,
                        outageCode: 'INSIGHT_P5002',
                        prod: 10,
                        staging: 1,
                        successOk: true,
                        thenUndefined: true,
                        toJsonUndefined: true,
                        unknownScopeCode: 'INSIGHT_C1003',
                    },
                }
            case 'validation-matrix-and-io-free-describe': {
                const codes = buildInvalidConfigDiagnostics(plan)
                return {
                    ok: true,
                    value: {
                        badConfigThrowCount: 11,
                        describeCalledExecute: 0,
                        describeJsonEqual: true,
                        described: {
                            plugins: {
                                tagger: { version: 1 },
                            },
                            scopes: {
                                default: {
                                    adapters: {
                                        'app.usage': {
                                            dimensions: {
                                                account: {
                                                    description: 'Acct',
                                                    nullable: false,
                                                    operators: ['eq', 'in'],
                                                    type: 'string',
                                                },
                                                tier: {
                                                    nullable: false,
                                                    operators: [
                                                        'eq',
                                                        'ne',
                                                        'in',
                                                        'notIn',
                                                        'isNull',
                                                        'isNotNull',
                                                        'gt',
                                                        'gte',
                                                        'lt',
                                                        'lte',
                                                    ],
                                                    type: 'number',
                                                },
                                            },
                                            history: {
                                                dimensions: ['account'],
                                                grains: ['day'],
                                                metrics: ['spent'],
                                                timezone: 'UTC',
                                            },
                                            metrics: {
                                                plain: {},
                                                ratioM: {
                                                    aggregation: {
                                                        denominator: 'spent',
                                                        kind: 'ratio',
                                                        numerator: 'spent',
                                                    },
                                                },
                                                spent: {
                                                    aggregation: 'sum',
                                                    description: 'Spend',
                                                    sortable: true,
                                                    unit: 'cent',
                                                },
                                            },
                                            provider: 'app',
                                        },
                                    },
                                },
                            },
                        },
                        factoryConfigWorks: 5,
                        pluginValidateDiagnostics: codes,
                        validateConfigExtra: {
                            badHooksType: ['INSIGHT_C1002'],
                            badPluginExecuteCode: 'INSIGHT_C1002',
                            badPluginExecuteInSetup: [],
                            badPluginNullReturn: ['INSIGHT_C1002'],
                            badPluginUnknownAdapter: ['INSIGHT_C1002'],
                            badProviderThrowInsight: ['INSIGHT_C1001'],
                            badProviderValidateArray: ['INSIGHT_C1001'],
                            badScopesType: ['INSIGHT_C1002', 'INSIGHT_C1002'],
                            nonInsightProviderThrowName: 'Error',
                        },
                        validateExecutedIo: 0,
                    },
                }
            }
            case 'queue-compaction-burst':
            default:
                return {
                    ok: true,
                    value: {
                        completedCount: 140,
                        maxActiveObserved: 8,
                    },
                }
        }
    },
    driver: async (plan, observe) => {
        const result = await captureAsync(async () => {
            switch (plan.scenario) {
                case 'dedupe-and-clone-isolation': {
                    let executions = 0
                    const insight = createInsight({
                        providers: [
                            defineProvider({
                                adapters: {
                                    usage: makeUsageAdapter(() => {
                                        executions += 1
                                        return {
                                            aggregate: { spent: 2, units: 1 },
                                            meta: {
                                                // Deliberate function property verified to survive clone without structuredClone throwing.
                                                cursor: () => 'next',
                                                freshness: {
                                                    provisionalFrom: '2026-08-01T00:00:00.000Z',
                                                },
                                                temporal: { bucketTimezone: 'UTC' },
                                            } as NonNullable<MetricAdapterOutput['meta']>,
                                            quality: {
                                                sampled: true,
                                                warnings: [{ code: 'INSIGHT_W6001', message: 'S' }],
                                            },
                                            rows: [
                                                {
                                                    dimensions: { account: 'acme' },
                                                    metrics: { spent: 2, units: 1 },
                                                    time: '2026-08-01T00:00:00.000Z',
                                                },
                                            ],
                                        }
                                    }),
                                },
                                id: 'app',
                            }),
                        ],
                    })
                    const q = {
                        groupBy: { account: true },
                        select: { spent: true, units: true },
                        time: { ...time, grain: 'day' },
                    } as const
                    const [first, second] = await Promise.all([insight.query(q), insight.query(q)])
                    const cursorFn =
                        'cursor' in first.meta && typeof first.meta.cursor === 'function'

                    // Mutate first caller's entire result graph and verify second's clone is isolated.
                    // Note: finish() hands `value` to firstCaller and clones for extraCallers.
                    Object.assign(first.aggregate, { spent: 999 })
                    if (first.rows[0]) {
                        Object.assign(first.rows[0].metrics, { spent: 999 })
                        if (first.rows[0].dimensions)
                            Object.assign(first.rows[0].dimensions, { account: 'mutated' })
                        Object.assign(first.rows[0], { time: 'mutated' })
                    }
                    if (first.meta.temporal) first.meta.temporal.bucketTimezone = 'Mars/Base'
                    if (first.meta.freshness) first.meta.freshness.provisionalFrom = 'mutated'
                    if (first.meta.quality?.warnings?.[0])
                        first.meta.quality.warnings[0].message = 'mutated'

                    const secondAfterMutate = {
                        aggSpent: second.aggregate.spent,
                        bucketTimezone: second.meta.temporal?.bucketTimezone,
                        provisionalFrom: second.meta.freshness?.provisionalFrom,
                        rowAccount: second.rows[0]?.dimensions.account,
                        rowSpent: second.rows[0]?.metrics.spent,
                        rowTime: second.rows[0]?.time,
                        sampled: second.meta.quality?.sampled,
                        warnMsg: second.meta.quality?.warnings?.[0]?.message,
                    }

                    // Distinct queries differing on individual key parts never falsely coalesce.
                    let keyCount = 0
                    const keyInsight = createInsight({
                        providers: [
                            defineProvider({
                                adapters: {
                                    usage: defineMetricAdapter({
                                        dimensions: {
                                            account: { operators: ['eq'], type: 'string' },
                                        },
                                        execute: () => {
                                            keyCount += 1
                                            return { aggregate: { spent: 1, units: 1 } }
                                        },
                                        metrics: {
                                            spent: { aggregation: 'sum', sortable: true },
                                            units: { aggregation: 'sum', sortable: true },
                                        },
                                    }),
                                },
                                id: 'app',
                            }),
                        ],
                    })
                    await Promise.all([
                        keyInsight.query({
                            groupBy: { account: true },
                            select: { spent: true },
                            time,
                        }),
                        keyInsight.query({
                            groupBy: { account: true },
                            orderBy: { account: 'asc' },
                            select: { spent: true },
                            time,
                        }),
                        keyInsight.query({
                            groupBy: { account: true },
                            orderBy: { account: 'desc' },
                            select: { spent: true },
                            time,
                        }),
                        keyInsight.query({
                            select: { spent: true },
                            time: { ...time, grain: 'hour' },
                        }),
                        keyInsight.query({
                            select: { spent: true },
                            time: { ...time, grain: 'day' },
                            timezone: 'America/Los_Angeles',
                        }),
                        keyInsight.query({
                            select: { spent: true },
                            time: { from: time.from, to: '2026-08-03T00:00:00.000Z' },
                        }),
                        keyInsight.query({ select: { units: true }, time }),
                        keyInsight.query({
                            groupBy: { account: true },
                            limit: 5,
                            select: { spent: true },
                            time,
                        }),
                    ])

                    // Independent queries isolate failures.
                    const indInsight = createInsight({
                        providers: [
                            defineProvider({
                                adapters: {
                                    usage: makeUsageAdapter((query) => {
                                        const val =
                                            query.where && 'field' in query.where
                                                ? query.where.value
                                                : ''
                                        if (val === 'broken') throw new Error('broken')
                                        return { aggregate: { spent: 7 } }
                                    }),
                                },
                                id: 'app',
                            }),
                        ],
                    })
                    const [broken, working] = await Promise.allSettled([
                        indInsight.query({
                            select: { spent: true },
                            time,
                            where: { account: 'broken' },
                        }),
                        indInsight.query({
                            select: { spent: true },
                            time,
                            where: { account: 'working' },
                        }),
                    ])
                    return {
                        distinctKeyExecutions: keyCount,
                        independentCallFailed: broken.status === 'rejected',
                        independentOkValue:
                            working.status === 'fulfilled' ? working.value.aggregate.spent : -1,
                        metaHasCursorFn: cursorFn && first.meta !== second.meta,
                        rowsDistinct:
                            first.rows[0] !== second.rows[0] &&
                            first.rows[0]?.metrics !== second.rows[0]?.metrics,
                        secondAfterMutate,
                        totalExecutions: executions,
                    }
                }
                case 'concurrency-and-abort-semantics': {
                    let active = 0
                    let maximum = 0
                    let count = 0
                    let notifyEight!: () => void
                    const reachedEight = new Promise<void>((resolve) => {
                        notifyEight = resolve
                    })
                    let release!: () => void
                    const gate = new Promise<void>((resolve) => {
                        release = resolve
                    })
                    const gatedInsight = createInsight({
                        providers: [
                            defineProvider({
                                adapters: {
                                    usage: makeUsageAdapter(async () => {
                                        count += 1
                                        active += 1
                                        maximum = Math.max(maximum, active)
                                        if (count === 8) notifyEight()
                                        await gate
                                        active -= 1
                                        return { aggregate: { spent: 1 } }
                                    }),
                                },
                                id: 'app',
                            }),
                        ],
                    })
                    const batch = Array.from({ length: 12 }, (_, idx) =>
                        gatedInsight.query({
                            select: { spent: true },
                            time,
                            where: { account: `a-${idx}` },
                        }),
                    )
                    await reachedEight
                    const maxWhileBlocked = maximum
                    release()
                    await Promise.all(batch)

                    let queuedCalled = 0
                    const cancelCtrl = new AbortController()
                    const abortInsight = createInsight({
                        providers: [
                            defineProvider({
                                adapters: {
                                    usage: makeUsageAdapter(() => {
                                        queuedCalled += 1
                                        return { aggregate: { spent: 1 } }
                                    }),
                                },
                                id: 'app',
                            }),
                        ],
                    })
                    const queuedPromise = abortInsight.query(
                        { select: { spent: true }, time },
                        { signal: cancelCtrl.signal },
                    )
                    cancelCtrl.abort(new Error('cancel-queued'))
                    const queuedRes = await captureAsync(() => queuedPromise)
                    const preCtrl = new AbortController()
                    preCtrl.abort(new Error('pre-aborted'))
                    const preRes = await captureAsync(() =>
                        abortInsight.query(
                            { select: { spent: true }, time },
                            { signal: preCtrl.signal },
                        ),
                    )

                    // Shared in-flight partial vs all-caller abort + signal forwarding.
                    const resolvers: ((v: MetricAdapterOutput) => void)[] = []
                    const signals: (AbortSignal | undefined)[] = []
                    let notifyTwoSignals!: () => void
                    const twoSignals = new Promise<void>((resolve) => {
                        notifyTwoSignals = resolve
                    })
                    let notifyThreeSignals!: () => void
                    const threeSignals = new Promise<void>((resolve) => {
                        notifyThreeSignals = resolve
                    })
                    const sigInsight = createInsight({
                        providers: [
                            defineProvider({
                                adapters: {
                                    usage: makeUsageAdapter((_q, ctx) => {
                                        signals.push(ctx.signal)
                                        if (signals.length === 2) notifyTwoSignals()
                                        if (signals.length === 3) notifyThreeSignals()
                                        if (!ctx.signal) return { aggregate: { spent: 1 } }
                                        return new Promise<MetricAdapterOutput>(
                                            (resolve, reject) => {
                                                resolvers.push(resolve)
                                                ctx.signal?.addEventListener(
                                                    'abort',
                                                    () => reject(ctx.signal?.reason),
                                                    { once: true },
                                                )
                                            },
                                        )
                                    }),
                                },
                                id: 'app',
                            }),
                        ],
                    })
                    await sigInsight.query({
                        select: { spent: true },
                        time,
                        where: { account: 'nosig' },
                    })
                    const c1 = new AbortController()
                    const c2 = new AbortController()
                    const sharedQ = {
                        select: { spent: true },
                        time,
                        where: { account: 'shared' },
                    } as const
                    const p1 = sigInsight.query(sharedQ, { signal: c1.signal })
                    const p2 = sigInsight.query(sharedQ, { signal: c2.signal })
                    await twoSignals
                    c1.abort(new Error('first-abort'))
                    await p1.catch(() => undefined)
                    const aliveAfterFirst = signals[1]?.aborted === false
                    resolvers[0]!({ aggregate: { spent: 6 } })
                    const survivedVal = (await p2).aggregate.spent

                    const c3 = new AbortController()
                    const c4 = new AbortController()
                    const abQ = {
                        select: { spent: true },
                        time,
                        where: { account: 'abandoned' },
                    } as const
                    const p3 = sigInsight.query(abQ, { signal: c3.signal })
                    const p4 = sigInsight.query(abQ, { signal: c4.signal })
                    await threeSignals
                    c3.abort(new Error('3'))
                    c4.abort(new Error('4'))
                    await Promise.allSettled([p3, p4])

                    // Aborting the second (extraCaller) leaves firstCaller alive (removeCaller extraCallers path).
                    let notifyExtra!: () => void
                    const extraReady = new Promise<void>((r) => {
                        notifyExtra = r
                    })
                    const extraInsight = createInsight({
                        providers: [
                            defineProvider({
                                adapters: {
                                    usage: makeUsageAdapter((_q, ctx) => {
                                        notifyExtra()
                                        return new Promise<MetricAdapterOutput>(
                                            (resolve, reject) => {
                                                ctx.signal?.addEventListener(
                                                    'abort',
                                                    () => reject(ctx.signal?.reason),
                                                    { once: true },
                                                )
                                                queueMicrotask(() =>
                                                    resolve({ aggregate: { spent: 8 } }),
                                                )
                                            },
                                        )
                                    }),
                                },
                                id: 'app',
                            }),
                        ],
                    })
                    const ec1 = new AbortController()
                    const ec2 = new AbortController()
                    const ep1 = extraInsight.query(
                        { select: { spent: true }, time },
                        { signal: ec1.signal },
                    )
                    const ep2 = extraInsight.query(
                        { select: { spent: true }, time },
                        { signal: ec2.signal },
                    )
                    await extraReady
                    ec2.abort(new Error('drop-second'))
                    await ep2.catch(() => undefined)
                    const extraSurvived = (await ep1).aggregate.spent

                    // scheduleBoth cancels sibling period execution when one fails.
                    const cmpSignals: AbortSignal[] = []
                    const cmpInsight = createInsight({
                        providers: [
                            defineProvider({
                                adapters: {
                                    usage: makeUsageAdapter((query, ctx) => {
                                        if (ctx.signal) cmpSignals.push(ctx.signal)
                                        if (query.time.from === time.from) {
                                            return Promise.reject(new Error('current-failed'))
                                        }
                                        return new Promise<MetricAdapterOutput>(
                                            (_resolve, reject) => {
                                                ctx.signal?.addEventListener(
                                                    'abort',
                                                    () => reject(ctx.signal?.reason),
                                                    { once: true },
                                                )
                                            },
                                        )
                                    }),
                                },
                                id: 'app',
                            }),
                        ],
                    })
                    const cmpParent = new AbortController()
                    await cmpInsight
                        .query(
                            { compare: 'previous_period', select: { spent: true }, time },
                            { signal: cmpParent.signal },
                        )
                        .catch(() => undefined)
                    const cmpCancelled = cmpSignals[1]?.aborted === true

                    // Sync throws from execute drain queued callers via microtask without stack overflow (#87).
                    let syncBoomCalls = 0
                    const syncBoomInsight = createInsight({
                        providers: [
                            defineProvider({
                                adapters: {
                                    usage: makeUsageAdapter(() => {
                                        syncBoomCalls += 1
                                        throw new Error('sync boom')
                                    }),
                                },
                                id: 'app',
                            }),
                        ],
                    })
                    const syncBoomSettled = await Promise.allSettled(
                        Array.from({ length: 30 }, (_, index) =>
                            syncBoomInsight.query({
                                select: { spent: true },
                                time: {
                                    from: new Date(Date.UTC(2026, 7, 1, 0, index)).toISOString(),
                                    to: new Date(Date.UTC(2026, 7, 1, 0, index + 1)).toISOString(),
                                },
                            }),
                        ),
                    )
                    const syncBoomRejected = syncBoomSettled.filter(
                        (r) => r.status === 'rejected',
                    ).length

                    return {
                        abandonedAborted: signals[2]?.aborted === true,
                        alreadyAbortedSkippedIo: !preRes.ok && queuedCalled === 0,
                        compareFailureCancelledSibling: cmpCancelled,
                        maxConcurrent: maxWhileBlocked,
                        queuedAbortedSkippedIo: !queuedRes.ok && queuedCalled === 0,
                        sharedSurvivedFirstAbort: aliveAfterFirst ? survivedVal : -1,
                        sharedSurvivedSecondAbort: extraSurvived,
                        signalForwarded: signals[1] instanceof AbortSignal,
                        signalOmittedByDefault: signals[0] === undefined,
                        syncBoomExecuteCalls: syncBoomCalls,
                        syncBoomRejectedCount: syncBoomRejected,
                        totalExecuted: count,
                    }
                }
                case 'hooks-ordering-and-isolation': {
                    const calls: string[] = []
                    const queries = new Set<NormalizedMetricQuery>()
                    const makeHooks = (prefix: string) => ({
                        afterAdapter: (e: { readonly requests: number }) => {
                            calls.push(`${prefix}:afterAdapter:${e.requests}`)
                        },
                        afterQuery: (e: { readonly query: NormalizedMetricQuery }) => {
                            queries.add(e.query)
                            calls.push(`${prefix}:afterQuery`)
                        },
                        beforeAdapter: (e: {
                            readonly execution: { readonly adapter: string }
                        }) => {
                            calls.push(`${prefix}:beforeAdapter:${e.execution.adapter}`)
                        },
                        beforeQuery: (e: {
                            readonly compare?: unknown
                            readonly query: NormalizedMetricQuery
                            readonly source: string
                        }) => {
                            queries.add(e.query)
                            calls.push(
                                `${prefix}:beforeQuery:${e.source}:${e.compare ? 'compare' : ''}`,
                            )
                        },
                        onWarning: (e: { readonly warning: { readonly code: string } }) => {
                            calls.push(`${prefix}:onWarning:${e.warning.code}`)
                        },
                    })
                    const sampledProvider = defineProvider({
                        adapters: {
                            usage: makeUsageAdapter(() => ({
                                aggregate: { spent: 1 },
                                quality: {
                                    warnings: [{ code: 'INSIGHT_W6001', message: 'Sampled' }],
                                },
                            })),
                        },
                        id: 'app',
                    })
                    const hookInsight = createInsight({
                        hooks: makeHooks('options'),
                        now: () => new Date('2026-08-03T00:00:00Z'),
                        plugins: [
                            definePlugin({
                                name: 'observer',
                                setup: () => ({ hooks: makeHooks('plugin') }),
                            }),
                        ],
                        providers: [sampledProvider],
                    })
                    await hookInsight.query({
                        compare: 'previous_period',
                        select: { spent: true },
                        time,
                    })

                    let sharedRequests = 0
                    const shareInsight = createInsight({
                        hooks: {
                            afterAdapter: (e) => {
                                sharedRequests = e.requests
                            },
                        },
                        providers: [sampledProvider],
                    })
                    await Promise.all([
                        shareInsight.query({ select: { spent: true }, time }),
                        shareInsight.query({ select: { spent: true }, time }),
                    ])

                    const onErrorCodes: string[] = []
                    let reportCalls = 0
                    const origReport = globalThis.reportError
                    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'reportError')
                    globalThis.reportError = () => {
                        reportCalls += 1
                    }
                    try {
                        const errInsight = createInsight({
                            hooks: {
                                onError: (e) => {
                                    onErrorCodes.push(
                                        isInsightError(e.error) ? e.error.code : 'bug',
                                    )
                                },
                            },
                            providers: [
                                defineProvider({
                                    adapters: {
                                        usage: makeUsageAdapter(() => {
                                            throw new Error('down')
                                        }),
                                    },
                                    id: 'app',
                                }),
                            ],
                        })
                        await errInsight
                            // @ts-expect-error deliberate runtime unknown metric check
                            .query({ select: { missing: true }, time })
                            .catch(() => undefined)
                        await errInsight
                            .query({ select: { spent: true }, time })
                            .catch(() => undefined)

                        const observed = createInsight({
                            hooks: {
                                afterAdapter: throwHookErr,
                                afterQuery: throwHookErr,
                                onError: throwHookErr,
                            },
                            providers: [sampledProvider],
                        })
                        await observed.query({ select: { spent: true }, time })
                        await observed.query({ select: { spent: true }, time }, { throw: false })

                        const guarded = createInsight({
                            hooks: { beforeQuery: throwHookErr },
                            providers: [sampledProvider],
                        })
                        const beforeFail = await captureAsync(() =>
                            guarded.query({ select: { spent: true }, time }),
                        )

                        // Failing beforeAdapter still notifies afterAdapter with error.
                        let afterAdErrSeen = false
                        const adHookInsight = createInsight({
                            hooks: {
                                afterAdapter: (e) => {
                                    afterAdErrSeen = 'error' in e && e.requests === 1
                                },
                                beforeAdapter: throwHookErr,
                            },
                            providers: [sampledProvider],
                        })
                        await adHookInsight
                            .query({ select: { spent: true }, time })
                            .catch(() => undefined)

                        // fillMissing inside query execution + limit truncation sets partial: true.
                        const emptyRowsInsight = createInsight({
                            providers: [
                                defineProvider({
                                    adapters: {
                                        usage: makeUsageAdapter(() => ({ rows: [] })),
                                    },
                                    id: 'app',
                                }),
                            ],
                        })
                        const filledRes = await emptyRowsInsight.query({
                            fillMissing: 0,
                            include: { rows: true },
                            limit: 1,
                            select: { spent: true },
                            time: {
                                from: '2026-08-01T00:00:00Z',
                                grain: 'day',
                                to: '2026-08-04T00:00:00Z',
                            },
                        })
                        return {
                            beforeAdapterErrorReachedAfter: afterAdErrSeen,
                            beforeQueryThrows: !beforeFail.ok,
                            calls,
                            filledRowsCount: filledRes.rows.length,
                            filledRowsPartial: filledRes.meta.quality?.partial === true,
                            onErrorCodes,
                            reportErrorCount: reportCalls,
                            sharedQueryRefCount: queries.size,
                            sharedRequestsReported: sharedRequests,
                        }
                    } finally {
                        if (descriptor) Object.defineProperty(globalThis, 'reportError', descriptor)
                        else globalThis.reportError = origReport
                    }
                }
                case 'plugin-controller-and-sources': {
                    let executeCalls = 0
                    const requests: string[] = []
                    let unknownAdapterErr: Captured | undefined
                    let lateServeErr: Captured | undefined
                    const foreignAdapter = defineMetricAdapter({
                        execute: () => ({ aggregate: { x: 1 } }),
                        metrics: { x: {} },
                    })
                    const provider = defineProvider({
                        adapters: {
                            direct: defineMetricAdapter({
                                execute: () => ({ aggregate: { units: 1 } }),
                                metrics: { units: {} },
                            }),
                            managed: defineMetricAdapter({
                                execute: () => {
                                    executeCalls += 1
                                    return { aggregate: { spent: 2 } }
                                },
                                metrics: { spent: {} },
                            }),
                        },
                        id: 'mixed',
                    })
                    const store = definePlugin({
                        name: 'store',
                        setup(ctx) {
                            const managed = ctx.adapters.find(({ key }) => key === 'managed')!
                            ctx.serve(managed, async (q, req) => {
                                requests.push(req.source)
                                const [res] = await Promise.all([
                                    ctx.execute(managed, q, req),
                                    ctx.execute(managed, q, req),
                                ])
                                return { ...res, quality: { source: 'history' } }
                            })
                            unknownAdapterErr = capture(() =>
                                ctx.execute(
                                    {
                                        definition: foreignAdapter,
                                        id: 'other.x',
                                        key: 'x',
                                        provider: 'other',
                                        scope: 'default',
                                    },
                                    {
                                        dimensions: [],
                                        include: { aggregate: true, rows: false },
                                        metrics: ['x'],
                                        time,
                                        timezone: 'UTC',
                                    },
                                ),
                            )
                            lateServeErr = undefined
                            return {
                                controller: { ready: true as const },
                                describe: () => ({ adapters: [managed.id] }),
                            }
                        },
                    })
                    const insight = createInsight({ plugins: [store], providers: [provider] })
                    await insight.query({ select: { spent: true }, time })
                    await insight.query({ select: { spent: true }, source: 'history', time })
                    const liveRes = await insight.query({
                        select: { spent: true },
                        source: 'live',
                        time,
                    })
                    const directHistory = await captureAsync(() =>
                        insight.query({ select: { units: true }, source: 'history', time }),
                    )
                    let lateCb: (() => void) | undefined
                    const serving = (name: string) =>
                        definePlugin({
                            name,
                            setup(ctx) {
                                const ad = ctx.adapters[0]!
                                ctx.serve(ad, async () => ({ data: { aggregate: { spent: 1 } } }))
                                lateCb = () => ctx.serve(ad, async () => ({ data: {} }))
                                return {}
                            },
                        })
                    const doubleServe = capture(() =>
                        createInsight({
                            plugins: [serving('first'), serving('second')],
                            providers: [provider],
                        }),
                    )
                    createInsight({ plugins: [serving('only')], providers: [provider] })
                    lateServeErr = capture(() => lateCb?.())
                    return {
                        controllerReady: insight.store.ready,
                        describedPlugins: insight.describe().plugins,
                        directHistoryCode: !directHistory.ok ? directHistory.code : 'OK',
                        doubleServeCode: !doubleServe.ok ? doubleServe.code : 'OK',
                        executeCalls,
                        lateServeCode: !lateServeErr.ok ? lateServeErr.code : 'OK',
                        liveNoHistoryQuality: liveRes.meta.quality === undefined,
                        requests,
                        unknownAdapterExecuteCode:
                            unknownAdapterErr && !unknownAdapterErr.ok
                                ? unknownAdapterErr.code
                                : 'OK',
                    }
                }
                case 'scopes-and-throw-false': {
                    const insight = createInsight({
                        scopes: {
                            production: [makeScopeProvider(10)],
                            staging: makeScopeProvider(1),
                        },
                    })
                    const prodRes = await insight.scopes.production.query({
                        select: { spent: true },
                        time,
                    })
                    const stagingRes = await insight.scopes.staging.query({
                        select: { spent: true },
                        time,
                    })
                    const defined = insight.scopes.production.defineQuery({
                        select: { spent: true },
                        time,
                    })
                    // @ts-expect-error runtime lookup verifies unknown Scope error
                    const unknownRes = capture(() => insight.scopes.missing)
                    // @ts-expect-error Promise/JSON probes return undefined
                    const thenVal: unknown = insight.scopes.then
                    // @ts-expect-error Promise/JSON probes return undefined
                    const jsonVal: unknown = insight.scopes.toJSON

                    const success = await insight.scopes.production.query(
                        { select: { spent: true }, time },
                        { throw: false },
                    )
                    const invalid = await insight.scopes.production.query(
                        // @ts-expect-error deliberate invalid query with throw: false
                        { select: { spen: true }, time },
                        { throw: false },
                    )
                    const outage = await insight.scopes.production.query(
                        { select: { spent: true }, time, where: { account: 'outage' } },
                        { throw: false },
                    )
                    const bug = await captureAsync(() =>
                        insight.scopes.production.query(
                            { select: { spent: true }, time, where: { account: 'bug' } },
                            { throw: false },
                        ),
                    )
                    return {
                        bugRethrown: !bug.ok && bug.errorName === 'Error',
                        defineQueryIdentity: defined.select.spent,
                        invalidOk: invalid.ok,
                        outageCode:
                            !outage.ok && isInsightError(outage.error) ? outage.error.code : 'OK',
                        prod: prodRes.aggregate.spent,
                        staging: stagingRes.aggregate.spent,
                        successOk: success.ok,
                        thenUndefined: thenVal === undefined,
                        toJsonUndefined: jsonVal === undefined,
                        unknownScopeCode: !unknownRes.ok ? unknownRes.code : 'OK',
                    }
                }
                case 'validation-matrix-and-io-free-describe': {
                    let execCalls = 0
                    const baseProvider = defineProvider({
                        adapters: {
                            usage: defineMetricAdapter({
                                dimensions: {
                                    account: {
                                        description: 'Acct',
                                        operators: ['eq', 'in'],
                                        type: 'string',
                                    },
                                    tier: 'number',
                                },
                                execute: () => {
                                    execCalls += 1
                                    return { aggregate: { plain: 1, ratioM: 2, spent: 5 } }
                                },
                                history: {
                                    dimensions: ['account'],
                                    grains: ['day'],
                                    metrics: ['spent'],
                                    timezone: 'UTC',
                                },
                                metrics: {
                                    plain: {},
                                    ratioM: {
                                        aggregation: {
                                            denominator: 'spent',
                                            kind: 'ratio',
                                            numerator: 'spent',
                                        },
                                    },
                                    spent: {
                                        aggregation: 'sum',
                                        description: 'Spend',
                                        sortable: true,
                                        unit: 'cent',
                                    },
                                },
                            }),
                        },
                        id: 'app',
                    })
                    const dupProvider = defineProvider({
                        adapters: {
                            second: defineMetricAdapter({
                                execute: () => ({ aggregate: { spent: 1 } }),
                                metrics: { spent: { aggregation: 'sum' } },
                            }),
                        },
                        id: 'other',
                    })
                    const configCheck = validateConfig({
                        // @ts-expect-error deliberate malformed hook for validateConfig matrix
                        hooks: plan.configBadHookFn ? { afterQuery: 'bad' } : undefined,
                        plugins: plan.configBadPlugin
                            ? [{ name: 'BadName', setup: () => ({}) }]
                            : undefined,
                        providers: [
                            ...(plan.configBadValidateReturn
                                ? [
                                      defineProvider({
                                          ...baseProvider,
                                          // @ts-expect-error deliberate invalid validate return
                                          validate: () => 'bad-return',
                                      }),
                                  ]
                                : [baseProvider]),
                            ...(plan.configCollision ? [dupProvider] : []),
                        ],
                    })
                    const foreignAdapter = defineMetricAdapter({
                        execute: () => ({ aggregate: { x: 1 } }),
                        metrics: { x: {} },
                    })
                    let execInSetupCode: string | undefined
                    const execInSetupCodes = codesOf({
                        plugins: [
                            definePlugin({
                                name: 'execSetup',
                                setup(ctx) {
                                    void ctx
                                        .execute(ctx.adapters[0]!, {
                                            dimensions: [],
                                            include: { aggregate: true, rows: false },
                                            metrics: ['spent'],
                                            time,
                                            timezone: 'UTC',
                                        })
                                        .catch((err: unknown) => {
                                            execInSetupCode = isInsightError(err) ? err.code : 'ERR'
                                        })
                                    return {}
                                },
                            }),
                        ],
                        providers: [baseProvider],
                    })
                    await Promise.resolve()
                    const nonInsightRes = capture(() =>
                        validateConfig({
                            providers: [
                                defineProvider({
                                    ...baseProvider,
                                    validate: () => {
                                        throw new Error('boom')
                                    },
                                }),
                            ],
                        }),
                    )
                    const validateConfigExtra = {
                        badHooksType: codesOf({ hooks: 'bad', providers: [baseProvider] }),
                        badPluginExecuteCode: execInSetupCode,
                        badPluginExecuteInSetup: execInSetupCodes,
                        badPluginNullReturn: codesOf({
                            // @ts-expect-error deliberate invalid setup return
                            plugins: [definePlugin({ name: 'nullRet', setup: () => null })],
                            providers: [baseProvider],
                        }),
                        badPluginUnknownAdapter: codesOf({
                            plugins: [
                                definePlugin({
                                    name: 'unknownAd',
                                    setup(ctx) {
                                        ctx.serve(
                                            {
                                                definition: foreignAdapter,
                                                id: 'other.x',
                                                key: 'x',
                                                provider: 'other',
                                                scope: 'default',
                                            },
                                            async () => ({ data: {} }),
                                        )
                                        return {}
                                    },
                                }),
                            ],
                            providers: [baseProvider],
                        }),
                        badProviderThrowInsight: codesOf({
                            providers: [
                                defineProvider({
                                    ...baseProvider,
                                    validate: () => {
                                        throw missingConfiguration('missing-key')
                                    },
                                }),
                            ],
                        }),
                        badProviderValidateArray: codesOf({
                            providers: [
                                defineProvider({
                                    ...baseProvider,
                                    validate: () => [missingConfiguration('missing-opt')],
                                }),
                            ],
                        }),
                        badScopesType: codesOf({ scopes: 'not-object' }),
                        nonInsightProviderThrowName: !nonInsightRes.ok
                            ? nonInsightRes.errorName
                            : undefined,
                    }
                    const invalidShapes: unknown[] = [
                        null,
                        {},
                        { now: 'not-fn', providers: [baseProvider] },
                        { providers: [baseProvider], scopes: {} },
                        { scopes: {} },
                        { scopes: { BadScope: [baseProvider] } },
                        { providers: [defineProvider({ adapters: {}, id: 'BadId' })] },
                        { providers: [baseProvider, defineProvider({ adapters: {}, id: 'app' })] },
                        { providers: [{ adapters: { bad: {} }, id: 'app' }] },
                        {
                            plugins: [
                                definePlugin({ name: 'p', setup: () => ({}) }),
                                definePlugin({ name: 'p', setup: () => ({}) }),
                            ],
                            providers: [baseProvider],
                        },
                        { hooks: { unknownHook() {} }, providers: [baseProvider] },
                    ]
                    let throwCount = 0
                    for (const shape of invalidShapes) {
                        // @ts-expect-error runtime boundary check on unvalidated shapes
                        const r = capture(() => createInsight(shape))
                        if (!r.ok && r.code === 'INSIGHT_C1002') throwCount += 1
                    }
                    const taggerPlugin = definePlugin({
                        name: 'tagger',
                        setup: () => ({ describe: () => ({ version: 1 }) }),
                    })
                    const factoryFn = defineInsightConfig(() => ({
                        plugins: [taggerPlugin],
                        providers: [baseProvider],
                    }))
                    const insight = createInsight(factoryFn())
                    const factoryRes = await insight.query({ select: { spent: true }, time })
                    const ioBeforeDescribe = execCalls
                    const desc = insight.describe()
                    const ioAfterDescribe = execCalls
                    return {
                        badConfigThrowCount: throwCount,
                        describeCalledExecute: ioAfterDescribe - ioBeforeDescribe,
                        describeJsonEqual:
                            JSON.stringify(JSON.parse(JSON.stringify(desc))) ===
                            JSON.stringify(desc),
                        described: desc,
                        factoryConfigWorks: factoryRes.aggregate.spent,
                        pluginValidateDiagnostics: !configCheck.ok
                            ? configCheck.diagnostics.map((d) => d.code)
                            : [],
                        validateConfigExtra,
                        validateExecutedIo:
                            execCalls - (ioAfterDescribe - ioBeforeDescribe) === 1 ? 0 : 1,
                    }
                }
                case 'queue-compaction-burst':
                default: {
                    let active = 0
                    let maxActive = 0
                    const burstInsight = createInsight({
                        providers: [
                            defineProvider({
                                adapters: {
                                    usage: makeUsageAdapter(async () => {
                                        active += 1
                                        maxActive = Math.max(maxActive, active)
                                        await Promise.resolve()
                                        active -= 1
                                        return { aggregate: { spent: 1 } }
                                    }),
                                },
                                id: 'app',
                            }),
                        ],
                    })
                    const all = await Promise.all(
                        Array.from({ length: 140 }, (_, i) =>
                            burstInsight.query({
                                select: { spent: true },
                                time,
                                where: { account: `k-${i}` },
                            }),
                        ),
                    )
                    return {
                        completedCount: all.length,
                        maxActiveObserved: maxActive,
                    }
                }
            }
        })
        observe('scenarioResult', result)
    },
    reached: coreStates,
    check: (_plan, observations: ReadonlyArray<Observation>, expected) => {
        const byCheckpoint = new Map(observations.map((obs) => [obs.checkpoint, obs.value]))
        return (
            differs(
                'scenarioResult',
                'core runtime configuration, concurrency, aborts, hooks, and scopes uphold contracts',
                byCheckpoint.get('scenarioResult'),
                expected,
            ) ?? pass
        )
    },
    calibrations: [
        {
            name: 'rejects exceeding concurrency limit of 8',
            law: 'core runtime configuration, concurrency, aborts, hooks, and scopes uphold contracts',
            history: { constructed: 'concurrency-abort' },
            corrupt: (trace) =>
                trace.map((obs) => {
                    if (
                        obs.checkpoint === 'scenarioResult' &&
                        typeof obs.value === 'object' &&
                        obs.value !== null &&
                        'value' in obs.value &&
                        typeof obs.value.value === 'object' &&
                        obs.value.value !== null
                    ) {
                        return {
                            ...obs,
                            value: { ok: true, value: { ...obs.value.value, maxConcurrent: 12 } },
                        }
                    }
                    return obs
                }),
        },
        {
            name: 'rejects unshared duplicate executions on identical queries',
            law: 'core runtime configuration, concurrency, aborts, hooks, and scopes uphold contracts',
            history: { constructed: 'dedupe-clone' },
            corrupt: (trace) =>
                trace.map((obs) => {
                    if (
                        obs.checkpoint === 'scenarioResult' &&
                        typeof obs.value === 'object' &&
                        obs.value !== null &&
                        'value' in obs.value &&
                        typeof obs.value.value === 'object' &&
                        obs.value.value !== null
                    ) {
                        return {
                            ...obs,
                            value: { ok: true, value: { ...obs.value.value, totalExecutions: 2 } },
                        }
                    }
                    return obs
                }),
        },
    ],
})
