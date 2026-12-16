/*
The shared provider HTTP transport (`fetchWithRetry`, `checkToken`, `upstreamMessage`, `malformed`,
`readJson`, and `postRequest`) handles URL/header validation, non-replayable streams, retries with
bounded backoff and `Retry-After`, attempt timeouts, JSON decoding, and bearer POST construction.

```ts
const response = await fetchWithRetry(fetch, url, init, { now, provider, random, sleep })
const { payload } = await postRequest(fetch, url, { body, product, provider, token })
```

Naive implementations send malformed URLs or CRLF headers to `fetch`, retry `ReadableStream` bodies
or permanent 4xx errors, stall on huge `Retry-After` headers, swallow non-TypeError exceptions,
or mask HTML 200 error pages instead of raising `INSIGHT_P5001`.

The mechanism pairs declarative HTTP request/attempt histories with fake fetchers, deterministic clocks,
recorded sleep schedules, and independent retry/error models.

Laws:
- For every request input, body kind, attempt outcome sequence, randomness, and retry configuration,
  `fetchWithRetry` validates URLs and headers before the first attempt, disables retries on
  `ReadableStream` bodies, clamps safe integer retries at 10 while falling back invalid counts to 2,
  honors numeric and HTTP-date `Retry-After` up to 30 seconds, computes bounded jittered backoff,
  cancels retried response bodies, aborts cleanly through `abortableSleep`, and wraps exhausted
  network/timeout failures as retryable `INSIGHT_P5002`.
- For every token, upstream message, JSON response, and POST option set, `checkToken`,
  `upstreamMessage`, `malformed`, `readJson`, and `postRequest` enforce printable non-space ASCII
  tokens without leaking secrets, cap upstream messages at 512 characters, treat non-JSON error
  bodies as `undefined`, reject non-JSON `ok` bodies with `INSIGHT_P5001`, and attach bearer JSON
  headers on POST.

How the oracle knows: models compute expected attempt counts, sleep delays, response status, and
error codes/fields directly from the declarative attempt list and retry rules without calling Core or
shared HTTP helpers.

Limits: exponential jitter randomness is tested at deterministic endpoints (`0` and `1`), and real
`abortableSleep` cancellation uses a microtask Promise gate to abort mid-sleep deterministically.
*/

import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import { boolean, constantFrom, integer, record, type Arbitrary } from 'fast-check'

import { isInsightError, isProviderError } from '../src/core/index.ts'
import { fetchWithRetry } from '../src/providers/shared/fetch-with-retry.ts'
import {
    checkToken,
    malformed,
    postRequest,
    readJson,
    upstreamMessage,
} from '../src/providers/shared/http.ts'

const httpAuthority = 'docs/architecture.md § Provider contracts and error handling'

type TestFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

type AttemptKind =
    | 'ok'
    | '400'
    | '401'
    | '403'
    | '429-seconds-2'
    | '429-excessive'
    | '429-empty'
    | '500'
    | '502'
    | '503-http-date'
    | '503-past-http-date'
    | '503-bad-retry-after'
    | '504'
    | 'network-typeerror'
    | 'app-error'
    | 'timeout-hang'

type InputKind = 'valid-string' | 'url-object' | 'invalid-string'
type HeaderKind = 'valid' | 'crlf-invalid'
type BodyKind = 'none' | 'text' | 'stream'
type RetriesOption = 'default' | 'zero' | 'one' | 'clamped-15' | 'nan' | 'negative' | 'float'
type SignalMode =
    | 'active'
    | 'no-signal-native-sleep'
    | 'pre-aborted'
    | 'abort-during-sleep'
    | 'abort-native-sleep'

interface RetryPlan {
    readonly bodyKind: BodyKind
    readonly headerKind: HeaderKind
    readonly inputKind: InputKind
    readonly outcome: AttemptKind
    readonly outcomeTwo: AttemptKind
    readonly outcomeThree: AttemptKind
    readonly provider: 'cloudflare' | undefined
    readonly randomZero: boolean
    readonly retriesOption: RetriesOption
    readonly signalMode: SignalMode
}

interface RetryExpected {
    readonly attemptCount: number
    readonly bodyCancelledCount: number
    readonly errorCode: string | undefined
    readonly errorKind: 'none' | 'insight' | 'provider-network' | 'app-error' | 'abort'
    readonly provider: string | undefined
    readonly retryable: boolean | undefined
    readonly sleeps: readonly number[] | 'native-sleep'
    readonly status: number | undefined
}

const isRetryableOutcome = (kind: AttemptKind): boolean => {
    switch (kind) {
        case '429-seconds-2':
        case '429-empty':
        case '500':
        case '502':
        case '503-http-date':
        case '503-past-http-date':
        case '503-bad-retry-after':
        case '504':
        case 'network-typeerror':
        case 'timeout-hang':
            return true
        case 'ok':
        case '400':
        case '401':
        case '403':
        case '429-excessive':
        case 'app-error':
            return false
        default:
            return false
    }
}

const statusOfOutcome = (kind: AttemptKind): number | undefined => {
    switch (kind) {
        case 'ok':
            return 200
        case '400':
            return 400
        case '401':
            return 401
        case '403':
            return 403
        case '429-seconds-2':
        case '429-empty':
        case '429-excessive':
            return 429
        case '500':
            return 500
        case '502':
            return 502
        case '503-http-date':
        case '503-past-http-date':
        case '503-bad-retry-after':
            return 503
        case '504':
            return 504
        case 'network-typeerror':
        case 'app-error':
        case 'timeout-hang':
            return undefined
        default:
            return undefined
    }
}

const backoffDelay = (attemptIndex: number, randomZero: boolean): number =>
    Math.min(250 * 2 ** attemptIndex * (0.5 + (randomZero ? 0 : 1)), 30_000)

const delayOfOutcome = (
    kind: AttemptKind,
    attemptIndex: number,
    randomZero: boolean,
): number | undefined => {
    switch (kind) {
        case '429-seconds-2':
            return 2000
        case '503-http-date':
            return 4000
        case '503-past-http-date':
            return 0
        case '429-excessive':
            return undefined
        case '429-empty':
        case '503-bad-retry-after':
        case '500':
        case '502':
        case '504':
        case 'network-typeerror':
        case 'timeout-hang':
            return backoffDelay(attemptIndex, randomZero)
        case 'ok':
        case '400':
        case '401':
        case '403':
        case 'app-error':
            return undefined
        default:
            return undefined
    }
}

const effectiveRetriesFor = (option: RetriesOption, bodyKind: BodyKind): number => {
    if (bodyKind === 'stream') return 0
    switch (option) {
        case 'zero':
            return 0
        case 'one':
            return 1
        case 'clamped-15':
            return 10
        case 'default':
        case 'nan':
        case 'negative':
        case 'float':
            return 2
        default:
            return 2
    }
}

const resolveRetriesArg = (option: RetriesOption): number | undefined => {
    switch (option) {
        case 'default':
            return undefined
        case 'zero':
            return 0
        case 'one':
            return 1
        case 'clamped-15':
            return 15
        case 'nan':
            return Number.NaN
        case 'negative':
            return -1
        case 'float':
            return 1.5
        default:
            return undefined
    }
}

const usesNativeSleep = (plan: RetryPlan): boolean =>
    plan.signalMode === 'abort-native-sleep' ||
    (plan.signalMode === 'no-signal-native-sleep' &&
        plan.outcome === '503-past-http-date' &&
        plan.outcomeTwo === 'ok')

const modelFetchRetry = (plan: RetryPlan): RetryExpected => {
    const isNative = usesNativeSleep(plan)
    if (plan.inputKind === 'invalid-string' || plan.headerKind === 'crlf-invalid') {
        return {
            attemptCount: 0,
            bodyCancelledCount: 0,
            errorCode: 'INSIGHT_C1002',
            errorKind: 'insight',
            provider: undefined,
            retryable: undefined,
            sleeps: isNative ? 'native-sleep' : [],
            status: undefined,
        }
    }
    if (plan.signalMode === 'pre-aborted') {
        return {
            attemptCount: 0,
            bodyCancelledCount: 0,
            errorCode: undefined,
            errorKind: 'abort',
            provider: undefined,
            retryable: undefined,
            sleeps: [],
            status: undefined,
        }
    }

    const retries = effectiveRetriesFor(plan.retriesOption, plan.bodyKind)
    const outcomes = [plan.outcome, plan.outcomeTwo, plan.outcomeThree]
    const sleeps: number[] = []
    let attemptCount = 0
    let bodyCancelledCount = 0
    const abortInSleep =
        plan.signalMode === 'abort-during-sleep' || plan.signalMode === 'abort-native-sleep'

    for (let attempt = 0; attempt <= retries; attempt += 1) {
        const outcome =
            attempt < 3
                ? outcomes[attempt]!
                : plan.retriesOption === 'clamped-15'
                  ? '503-bad-retry-after'
                  : '500'
        attemptCount += 1

        if (outcome === 'app-error') {
            return {
                attemptCount,
                bodyCancelledCount,
                errorCode: undefined,
                errorKind: 'app-error',
                provider: undefined,
                retryable: undefined,
                sleeps: isNative ? 'native-sleep' : sleeps,
                status: undefined,
            }
        }

        const retryable = isRetryableOutcome(outcome)
        const hasMoreAttempts = attempt < retries
        const status = statusOfOutcome(outcome)

        if (!retryable || !hasMoreAttempts) {
            if (status !== undefined) {
                return {
                    attemptCount,
                    bodyCancelledCount,
                    errorCode: undefined,
                    errorKind: 'none',
                    provider: undefined,
                    retryable: undefined,
                    sleeps: isNative ? 'native-sleep' : sleeps,
                    status,
                }
            }
            return {
                attemptCount,
                bodyCancelledCount,
                errorCode: 'INSIGHT_P5002',
                errorKind: 'provider-network',
                provider: plan.provider ?? 'provider',
                retryable: true,
                sleeps: isNative ? 'native-sleep' : sleeps,
                status: undefined,
            }
        }

        if (status !== undefined) bodyCancelledCount += 1
        const delay = delayOfOutcome(outcome, attempt, plan.randomZero)
        if (abortInSleep) {
            return {
                attemptCount,
                bodyCancelledCount,
                errorCode: undefined,
                errorKind: 'abort',
                provider: undefined,
                retryable: undefined,
                sleeps:
                    plan.signalMode === 'abort-native-sleep'
                        ? 'native-sleep'
                        : delay !== undefined
                          ? [...sleeps, delay]
                          : sleeps,
                status: undefined,
            }
        }
        if (delay !== undefined) sleeps.push(delay)
    }

    return {
        attemptCount,
        bodyCancelledCount,
        errorCode: undefined,
        errorKind: 'none',
        provider: undefined,
        retryable: undefined,
        sleeps: isNative ? 'native-sleep' : sleeps,
        status: undefined,
    }
}

const makeAttemptResponse = (kind: AttemptKind, onCancel: () => void): Response => {
    const stream = new ReadableStream<Uint8Array>({
        cancel() {
            onCancel()
        },
        start(controller) {
            controller.enqueue(new Uint8Array([123, 125]))
            controller.close()
        },
    })
    switch (kind) {
        case 'ok':
            return new Response(stream, { status: 200 })
        case '400':
            return new Response(stream, { status: 400 })
        case '401':
            return new Response(stream, { status: 401 })
        case '403':
            return new Response(stream, { status: 403 })
        case '429-seconds-2':
            return new Response(stream, { headers: { 'retry-after': ' 2 ' }, status: 429 })
        case '429-excessive':
            return new Response(stream, { headers: { 'retry-after': '3600' }, status: 429 })
        case '429-empty':
            return new Response(stream, { headers: { 'retry-after': '' }, status: 429 })
        case '500':
            return new Response(stream, { status: 500 })
        case '502':
            return new Response(stream, { status: 502 })
        case '503-http-date':
            return new Response(stream, {
                headers: { 'retry-after': 'Thu, 01 Jan 1970 00:00:05 GMT' },
                status: 503,
            })
        case '503-past-http-date':
            return new Response(stream, {
                headers: { 'retry-after': 'Thu, 01 Jan 1970 00:00:00 GMT' },
                status: 503,
            })
        case '503-bad-retry-after':
            return new Response(stream, {
                headers: { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 UTC' },
                status: 503,
            })
        case '504':
            return new Response(stream, { status: 504 })
        default:
            return new Response(stream, { status: 500 })
    }
}

const retryStates = [
    'preflight-rejected',
    'completed-http',
    'retried-then-succeeded',
    'exhausted-network-error',
    'aborted',
] as const

const attemptArb = constantFrom<AttemptKind>(
    'ok',
    '400',
    '401',
    '403',
    '429-seconds-2',
    '429-excessive',
    '429-empty',
    '500',
    '502',
    '503-http-date',
    '503-past-http-date',
    '503-bad-retry-after',
    '504',
    'network-typeerror',
    'app-error',
    'timeout-hang',
)

const retryPlanArb: Arbitrary<RetryPlan> = record({
    bodyKind: constantFrom<BodyKind>('none', 'text', 'stream'),
    headerKind: constantFrom<HeaderKind>('valid', 'crlf-invalid'),
    inputKind: constantFrom<InputKind>('valid-string', 'url-object', 'invalid-string'),
    outcome: attemptArb,
    outcomeTwo: attemptArb,
    outcomeThree: attemptArb,
    provider: constantFrom<'cloudflare' | undefined>('cloudflare', undefined),
    randomZero: boolean(),
    retriesOption: constantFrom<RetriesOption>(
        'default',
        'zero',
        'one',
        'clamped-15',
        'nan',
        'negative',
        'float',
    ),
    signalMode: constantFrom<SignalMode>(
        'active',
        'pre-aborted',
        'abort-during-sleep',
        'abort-native-sleep',
        'no-signal-native-sleep',
    ),
})

const retryLaw =
    'For every URL/header input, body streamability, attempt outcome sequence, Retry-After header, jittered backoff, timeout, and AbortSignal, fetchWithRetry validates before fetching, caps retries cleanly, honors Retry-After bounds, cancels retried bodies, and wraps exhausted transient failures as retryable INSIGHT_P5002.'

oracleProperty({
    owns: ['src/providers/shared/fetch-with-retry.ts'],
    id: 'provider-fetch-with-retry',
    law: {
        statement: retryLaw,
        authority: httpAuthority,
        limits: 'Custom sleep hook records backoff schedules deterministically; abort-native-sleep exercises built-in abortableSleep via Promise microtask cancellation.',
    },
    histories: {
        arbitrary: retryPlanArb,
        runs: 45,
        fixedSeeds: [42, 137],
        states: [...retryStates],
        fixed: [
            {
                name: 'no-signal-native-sleep-completes',
                enters: ['retried-then-succeeded'],
                history: {
                    bodyKind: 'none',
                    headerKind: 'valid',
                    inputKind: 'valid-string',
                    outcome: '503-past-http-date',
                    outcomeTwo: 'ok',
                    outcomeThree: 'ok',
                    provider: undefined,
                    randomZero: true,
                    retriesOption: 'one',
                    signalMode: 'no-signal-native-sleep',
                },
            },
        ],
        constructed: [
            {
                name: 'excessive-retries-clamped-at-10-and-capped-backoff',
                enters: ['retried-then-succeeded'],
                build: (base): RetryPlan => ({
                    ...base,
                    bodyKind: 'none',
                    headerKind: 'valid',
                    inputKind: 'valid-string',
                    outcome: '503-bad-retry-after',
                    outcomeTwo: '503-bad-retry-after',
                    outcomeThree: '503-bad-retry-after',
                    provider: undefined,
                    randomZero: false,
                    retriesOption: 'clamped-15',
                    signalMode: 'active',
                }),
            },
            {
                name: 'native-abortable-sleep-cancelled-by-signal',
                enters: ['aborted'],
                build: (base): RetryPlan => ({
                    ...base,
                    bodyKind: 'none',
                    headerKind: 'valid',
                    inputKind: 'valid-string',
                    outcome: '503-bad-retry-after',
                    outcomeTwo: 'ok',
                    outcomeThree: 'ok',
                    provider: undefined,
                    randomZero: true,
                    retriesOption: 'default',
                    signalMode: 'abort-native-sleep',
                }),
            },
            {
                name: 'network-exhausted-default-provider-name',
                enters: ['exhausted-network-error'],
                build: (base): RetryPlan => ({
                    ...base,
                    bodyKind: 'none',
                    headerKind: 'valid',
                    inputKind: 'url-object',
                    outcome: 'network-typeerror',
                    outcomeTwo: 'network-typeerror',
                    outcomeThree: 'network-typeerror',
                    provider: undefined,
                    randomZero: true,
                    retriesOption: 'nan',
                    signalMode: 'active',
                }),
            },
            {
                name: 'stream-body-forces-zero-retries-and-cancels-nothing',
                enters: ['completed-http'],
                build: (base): RetryPlan => ({
                    ...base,
                    bodyKind: 'stream',
                    headerKind: 'valid',
                    inputKind: 'valid-string',
                    outcome: '503-http-date',
                    outcomeTwo: 'ok',
                    outcomeThree: 'ok',
                    provider: 'cloudflare',
                    randomZero: true,
                    retriesOption: 'default',
                    signalMode: 'active',
                }),
            },
            {
                name: 'invalid-url-preflight',
                enters: ['preflight-rejected'],
                build: (base): RetryPlan => ({
                    ...base,
                    bodyKind: 'none',
                    headerKind: 'valid',
                    inputKind: 'invalid-string',
                    outcome: 'ok',
                    outcomeTwo: 'ok',
                    outcomeThree: 'ok',
                    provider: 'cloudflare',
                    randomZero: true,
                    retriesOption: 'default',
                    signalMode: 'active',
                }),
            },
            {
                name: 'excessive-retry-after-returns-immediately',
                enters: ['completed-http'],
                build: (base): RetryPlan => ({
                    ...base,
                    bodyKind: 'text',
                    headerKind: 'valid',
                    inputKind: 'valid-string',
                    outcome: '429-excessive',
                    outcomeTwo: 'ok',
                    outcomeThree: 'ok',
                    provider: 'cloudflare',
                    randomZero: true,
                    retriesOption: 'one',
                    signalMode: 'active',
                }),
            },
            {
                name: 'retry-after-seconds-and-http-date',
                enters: ['retried-then-succeeded'],
                build: (base): RetryPlan => ({
                    ...base,
                    bodyKind: 'none',
                    headerKind: 'valid',
                    inputKind: 'valid-string',
                    outcome: '429-seconds-2',
                    outcomeTwo: '503-http-date',
                    outcomeThree: 'ok',
                    provider: 'cloudflare',
                    randomZero: true,
                    retriesOption: 'default',
                    signalMode: 'active',
                }),
            },
        ],
    },
    model: modelFetchRetry,
    driver: async (plan, observe) => {
        try {
            const abortReason = new Error('user aborted during backoff')
            const appError = new Error('application boom')
            const networkError = new TypeError('network down')
            const controller = new AbortController()
            if (plan.signalMode === 'pre-aborted') controller.abort(abortReason)

            const sleeps: number[] = []
            let bodyCancelledCount = 0
            let attemptCount = 0
            const outcomes = [plan.outcome, plan.outcomeTwo, plan.outcomeThree]
            let timeoutMs: number | undefined
            let pendingAbortTimer: ReturnType<typeof setTimeout> | undefined

            if (
                plan.outcome === 'timeout-hang' ||
                plan.outcomeTwo === 'timeout-hang' ||
                plan.outcomeThree === 'timeout-hang'
            ) {
                timeoutMs = 1
            }

            const effectiveMaxRetries = effectiveRetriesFor(plan.retriesOption, plan.bodyKind)
            const scheduleNativeAbort = (outcome: AttemptKind, attemptNumber: number) => {
                if (plan.signalMode !== 'abort-native-sleep') return
                if (!isRetryableOutcome(outcome) || attemptNumber > effectiveMaxRetries) return
                if (outcome === '503-past-http-date') {
                    queueMicrotask(() => controller.abort(abortReason))
                } else {
                    pendingAbortTimer = setTimeout(() => controller.abort(abortReason), 5)
                }
            }

            const fetcher: TestFetch = async (_input, init) => {
                const index = attemptCount
                attemptCount += 1
                const outcome =
                    index < 3
                        ? outcomes[index]!
                        : plan.retriesOption === 'clamped-15'
                          ? '503-bad-retry-after'
                          : '500'
                if (outcome === 'network-typeerror') {
                    scheduleNativeAbort(outcome, attemptCount)
                    throw networkError
                }
                if (outcome === 'app-error') throw appError
                if (outcome === 'timeout-hang') {
                    return new Promise((_resolve, reject) => {
                        init?.signal?.addEventListener('abort', () => {
                            scheduleNativeAbort(outcome, attemptCount)
                            reject(init.signal?.reason)
                        })
                    })
                }
                scheduleNativeAbort(outcome, attemptCount)
                return makeAttemptResponse(outcome, () => {
                    bodyCancelledCount += 1
                })
            }

            const customSleep = async (ms: number, signal?: AbortSignal): Promise<void> => {
                sleeps.push(ms)
                if (plan.signalMode === 'abort-during-sleep') {
                    controller.abort(abortReason)
                    throw signal?.reason ?? abortReason
                }
            }

            const input =
                plan.inputKind === 'invalid-string'
                    ? 'not a valid url'
                    : plan.inputKind === 'url-object'
                      ? new URL('https://provider.test/read')
                      : 'https://provider.test/read'

            const body =
                plan.bodyKind === 'stream'
                    ? new ReadableStream<Uint8Array>({
                          start(c) {
                              c.close()
                          },
                      })
                    : plan.bodyKind === 'text'
                      ? '{"q":1}'
                      : undefined

            const useNativeSleep = usesNativeSleep(plan)
            const init: RequestInit = {
                ...(body !== undefined ? { body, method: 'POST' } : {}),
                headers:
                    plan.headerKind === 'crlf-invalid'
                        ? { authorization: 'Bearer a\nb' }
                        : { authorization: 'Bearer ok' },
                ...(plan.signalMode === 'no-signal-native-sleep'
                    ? {}
                    : { signal: controller.signal }),
            }

            const retries = resolveRetriesArg(plan.retriesOption)

            let observed: RetryExpected
            try {
                const response = await fetchWithRetry(fetcher, input, init, {
                    ...(useNativeSleep && plan.signalMode === 'no-signal-native-sleep'
                        ? {}
                        : { now: () => 1000 }),
                    ...(plan.provider !== undefined ? { provider: plan.provider } : {}),
                    random: () => (plan.randomZero ? 0 : 1),
                    ...(retries !== undefined ? { retries } : {}),
                    ...(useNativeSleep ? {} : { sleep: customSleep }),
                    ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
                })
                observed = {
                    attemptCount,
                    bodyCancelledCount,
                    errorCode: undefined,
                    errorKind: 'none',
                    provider: undefined,
                    retryable: undefined,
                    sleeps: useNativeSleep ? 'native-sleep' : sleeps,
                    status: response.status,
                }
            } catch (error) {
                if (error === abortReason) {
                    observed = {
                        attemptCount,
                        bodyCancelledCount,
                        errorCode: undefined,
                        errorKind: 'abort',
                        provider: undefined,
                        retryable: undefined,
                        sleeps: useNativeSleep ? 'native-sleep' : sleeps,
                        status: undefined,
                    }
                } else if (error === appError) {
                    observed = {
                        attemptCount,
                        bodyCancelledCount,
                        errorCode: undefined,
                        errorKind: 'app-error',
                        provider: undefined,
                        retryable: undefined,
                        sleeps: useNativeSleep ? 'native-sleep' : sleeps,
                        status: undefined,
                    }
                } else if (isProviderError(error)) {
                    observed = {
                        attemptCount,
                        bodyCancelledCount,
                        errorCode: error.code,
                        errorKind: 'provider-network',
                        provider: error.provider,
                        retryable: error.retryable,
                        sleeps: useNativeSleep ? 'native-sleep' : sleeps,
                        status: error.status,
                    }
                } else if (isInsightError(error)) {
                    observed = {
                        attemptCount,
                        bodyCancelledCount,
                        errorCode: error.code,
                        errorKind: 'insight',
                        provider: undefined,
                        retryable: undefined,
                        sleeps: useNativeSleep ? 'native-sleep' : sleeps,
                        status: undefined,
                    }
                } else {
                    observed = {
                        attemptCount,
                        bodyCancelledCount,
                        errorCode: error instanceof Error ? error.name : 'UNKNOWN',
                        errorKind: 'insight',
                        provider: undefined,
                        retryable: undefined,
                        sleeps: useNativeSleep ? 'native-sleep' : sleeps,
                        status: undefined,
                    }
                }
            } finally {
                if (pendingAbortTimer !== undefined) clearTimeout(pendingAbortTimer)
            }
            observe('outcome', observed)
        } catch (error) {
            observe('outcome', {
                crashed: true,
                errorName: error instanceof Error ? error.name : 'non-error',
            })
        }
    },
    reached: (plan) => {
        const expected = modelFetchRetry(plan)
        if (expected.errorKind === 'insight') return ['preflight-rejected']
        if (expected.errorKind === 'abort') return ['aborted']
        if (expected.errorKind === 'provider-network') return ['exhausted-network-error']
        if (expected.errorKind === 'none' && expected.attemptCount > 1) {
            return ['retried-then-succeeded']
        }
        return ['completed-http']
    },
    check: (_plan, observations: ReadonlyArray<Observation>, expected) => {
        const actual = observations.find((o) => o.checkpoint === 'outcome')?.value
        return differs('outcome', retryLaw, actual, expected) ?? pass
    },
    calibrations: [
        {
            name: 'rejects retrying after excessive Retry-After header',
            law: retryLaw,
            history: { constructed: 'stream-body-forces-zero-retries-and-cancels-nothing' },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, attemptCount: 2 } }
                        : obs,
                ),
        },
        {
            name: 'rejects misreporting exhausted network failure provider name',
            law: retryLaw,
            history: { constructed: 'network-exhausted-default-provider-name' },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, provider: 'wrong-provider' } }
                        : obs,
                ),
        },
    ],
})

type TokenKind = 'valid' | 'empty' | 'space' | 'crlf' | 'del' | 'non-ascii'

interface HttpPlan {
    readonly messageLen: number
    readonly postOkJson: boolean
    readonly postStringBody: boolean
    readonly responseBodyKind: 'json' | 'invalid-html' | 'empty'
    readonly responseStatus: 200 | 201 | 401 | 403 | 429 | 500
    readonly tokenKind: TokenKind
}

const tokenOf = (kind: TokenKind): string => {
    switch (kind) {
        case 'valid':
            return 'tok_safe-123!'
        case 'empty':
            return ''
        case 'space':
            return 'tok secret'
        case 'crlf':
            return 'tok\r\nsecret'
        case 'del':
            return 'tok\u007Fsecret'
        case 'non-ascii':
            return 'tokésecret'
        default:
            return 'tok'
    }
}

const modelHttp = (plan: HttpPlan) => {
    const tokenValid = plan.tokenKind === 'valid'
    const headerValid = plan.tokenKind !== 'crlf'
    const isOkStatus = plan.responseStatus < 300
    const jsonSuccess = plan.responseBodyKind === 'json'
    const rawToken = tokenOf(plan.tokenKind)
    return {
        malformedCode: 'INSIGHT_P5002',
        malformedRetryable: true,
        malformedStatus: 502,
        postAbortedReadJsonError: 'abort',
        postAcceptHeader: headerValid ? 'application/json' : null,
        postAuthHeader: headerValid ? `Bearer ${rawToken}`.trim() : null,
        postBody: headerValid ? (plan.postStringBody ? 'SELECT 1' : '{"query":"q"}') : undefined,
        postContentType: headerValid ? (plan.postStringBody ? null : 'application/json') : null,
        postFetchCalled: headerValid,
        postMethod: headerValid ? 'POST' : undefined,
        postBadUrlHasProvider: true,
        postNoSignalOk: true,
        postOk: headerValid && plan.postOkJson,
        postSignalForwarded: headerValid,
        postStatus: headerValid ? 200 : undefined,
        readJsonCode: !jsonSuccess && isOkStatus ? 'INSIGHT_P5001' : undefined,
        readJsonHasCause: !jsonSuccess && isOkStatus,
        readJsonOk: jsonSuccess || !isOkStatus,
        readJsonPayload: jsonSuccess ? { ok: isOkStatus } : undefined,
        readJsonStatus: !jsonSuccess && isOkStatus ? plan.responseStatus : undefined,
        readJsonStreamErrCode: 'INSIGHT_P5002',
        returnedToken: tokenValid ? rawToken : undefined,
        tokenErrorCode: tokenValid ? undefined : 'INSIGHT_C1002',
        tokenOk: tokenValid,
        tokenSecretLeaked: false,
        truncatedHasEllipsis: plan.messageLen > 512,
        truncatedLength: Math.min(plan.messageLen, 512),
    }
}

const httpStates = [
    'valid-token-and-json',
    'rejected-token',
    'malformed-ok-body',
    'error-non-json-body',
] as const

const httpPlanArb: Arbitrary<HttpPlan> = record({
    messageLen: integer({ max: 600, min: 0 }),
    postOkJson: boolean(),
    postStringBody: boolean(),
    responseBodyKind: constantFrom<'json' | 'invalid-html' | 'empty'>(
        'json',
        'invalid-html',
        'empty',
    ),
    responseStatus: constantFrom<200 | 201 | 401 | 403 | 429 | 500>(200, 201, 401, 403, 429, 500),
    tokenKind: constantFrom<TokenKind>('valid', 'empty', 'space', 'crlf', 'del', 'non-ascii'),
})

const httpHelpersLaw =
    'For every token, upstream message, JSON response status/body, and POST config, checkToken, upstreamMessage, malformed, readJson, and postRequest reject unsafe tokens without leaking secrets, cap upstream messages at 512 chars, return undefined on non-JSON errors, reject non-JSON ok bodies as INSIGHT_P5001, and send bearer JSON/text POST requests with forwarded signal.'

oracleProperty({
    owns: ['src/providers/shared/http.ts'],
    id: 'provider-http-helpers',
    work: { ratio: 1 },
    law: {
        statement: httpHelpersLaw,
        authority: httpAuthority,
        limits: 'In-memory Request/Response objects with deterministic message lengths and token alphabets.',
    },
    histories: {
        arbitrary: httpPlanArb,
        runs: 35,
        fixedSeeds: [42, 137],
        states: [...httpStates],
        constructed: [
            {
                name: 'valid-token-and-json-200',
                enters: ['valid-token-and-json'],
                build: (base): HttpPlan => ({
                    ...base,
                    messageLen: 64,
                    postOkJson: true,
                    postStringBody: false,
                    responseBodyKind: 'json',
                    responseStatus: 200,
                    tokenKind: 'valid',
                }),
            },
            {
                name: 'empty-ok-body-throws-P5001',
                enters: ['malformed-ok-body'],
                build: (base): HttpPlan => ({
                    ...base,
                    messageLen: 512,
                    postOkJson: false,
                    postStringBody: true,
                    responseBodyKind: 'empty',
                    responseStatus: 200,
                    tokenKind: 'valid',
                }),
            },
            {
                name: 'crlf-token-and-513-message-truncation',
                enters: ['rejected-token'],
                build: (base): HttpPlan => ({
                    ...base,
                    messageLen: 513,
                    postOkJson: true,
                    postStringBody: false,
                    responseBodyKind: 'invalid-html',
                    responseStatus: 429,
                    tokenKind: 'crlf',
                }),
            },
            {
                name: 'non-ok-non-json-returns-undefined',
                enters: ['error-non-json-body'],
                build: (base): HttpPlan => ({
                    ...base,
                    messageLen: 40,
                    postOkJson: true,
                    postStringBody: false,
                    responseBodyKind: 'invalid-html',
                    responseStatus: 500,
                    tokenKind: 'valid',
                }),
            },
        ],
    },
    model: modelHttp,
    driver: async (plan, observe) => {
        try {
            const rawToken = tokenOf(plan.tokenKind)
            let tokenOk = false
            let returnedToken: string | undefined
            let tokenErrorCode: string | undefined
            let tokenSecretLeaked = false
            try {
                returnedToken = checkToken(rawToken, 'Test API')
                tokenOk = true
            } catch (error) {
                tokenErrorCode = isInsightError(error) ? error.code : undefined
                tokenSecretLeaked = rawToken.length > 0 && String(error).includes('secret')
            }

            const truncated = upstreamMessage('x'.repeat(plan.messageLen))
            const mal = malformed('test', 'bad payload')

            const bodyText =
                plan.responseBodyKind === 'json'
                    ? JSON.stringify({ ok: plan.responseStatus < 300 })
                    : plan.responseBodyKind === 'invalid-html'
                      ? '<html>Bad</html>'
                      : ''
            const res = new Response(bodyText, { status: plan.responseStatus })
            let readJsonOk = false
            let readJsonCode: string | undefined
            let readJsonHasCause = false
            let readJsonPayload: unknown
            let readJsonStatus: number | undefined
            try {
                readJsonPayload = await readJson(res, 'test', 'Test API')
                readJsonOk = true
            } catch (error) {
                readJsonCode = isInsightError(error) ? error.code : 'UNKNOWN'
                readJsonHasCause = error instanceof Error && error.cause !== undefined
                readJsonStatus = isProviderError(error) ? error.status : undefined
            }

            const controller = new AbortController()
            const htmlController = new AbortController()
            let postFetchCalled = false
            let postMethod: string | undefined
            let postBody: string | undefined
            let postAcceptHeader: string | null = null
            let postAuthHeader: string | null = null
            let postContentType: string | null = null
            let postSignalForwarded = false

            const fetcher: TestFetch = async (_input, init) => {
                postFetchCalled = true
                postMethod = init?.method
                postBody = typeof init?.body === 'string' ? init.body : undefined
                const headers = new Headers(init?.headers)
                postAcceptHeader = headers.get('accept')
                postAuthHeader = headers.get('authorization')
                postContentType = headers.get('content-type')
                if (plan.postOkJson) controller.abort()
                postSignalForwarded = init?.signal !== undefined
                return plan.postOkJson
                    ? new Response(JSON.stringify({ ok: true }), { status: 200 })
                    : new Response('<html>Oops</html>', { status: 200 })
            }

            let postOk = false
            let postStatus: number | undefined
            try {
                const postResult = await postRequest(fetcher, 'https://provider.test/query', {
                    body: plan.postStringBody ? 'SELECT 1' : { query: 'q' },
                    product: 'Test API',
                    provider: 'test',
                    signal: plan.postOkJson ? controller.signal : htmlController.signal,
                    token: rawToken,
                })
                postOk = true
                postStatus = postResult.response.status
            } catch (error) {
                postStatus = isProviderError(error) ? error.status : undefined
            }

            const abortCtrl = new AbortController()
            let postAbortedReadJsonError: string | undefined
            try {
                await postRequest(
                    async () => {
                        abortCtrl.abort(new Error('stream-aborted'))
                        return new Response('<html>Oops</html>', { status: 200 })
                    },
                    'https://provider.test/query',
                    {
                        body: 'SELECT 1',
                        product: 'Test API',
                        provider: 'test',
                        signal: abortCtrl.signal,
                        token: 'tok',
                    },
                )
            } catch (error) {
                postAbortedReadJsonError =
                    error instanceof Error && error.message === 'stream-aborted' ? 'abort' : 'other'
            }

            let readJsonStreamErrCode: string | undefined
            try {
                const brokenResponse = new Response('ok', { status: 200 })
                Object.defineProperty(brokenResponse, 'json', {
                    value: () => Promise.reject(new TypeError('stream broken')),
                })
                await readJson(brokenResponse, 'test', 'Test API')
            } catch (error) {
                readJsonStreamErrCode = isProviderError(error) ? error.code : undefined
            }

            const noSigRes = await postRequest(
                async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
                'https://provider.test/query',
                { body: 'SELECT 1', product: 'Test API', provider: 'test', token: 'tok' },
            )
            let postBadUrlHasProvider = false
            try {
                await postRequest(fetcher, 'not-a-valid-url', {
                    body: 'SELECT 1',
                    product: 'Test API',
                    provider: 'my-test-provider',
                    token: 'tok',
                })
            } catch (error) {
                postBadUrlHasProvider = String(error).includes('my-test-provider')
            }

            observe('outcome', {
                malformedCode: mal.code,
                malformedRetryable: mal.retryable,
                malformedStatus: mal.status,
                postAbortedReadJsonError,
                postAcceptHeader,
                postAuthHeader,
                postBadUrlHasProvider,
                postBody,
                postContentType,
                postFetchCalled,
                postMethod,
                postNoSignalOk: noSigRes.response.ok,
                postOk,
                postSignalForwarded,
                postStatus,
                readJsonCode,
                readJsonHasCause,
                readJsonOk,
                readJsonPayload,
                readJsonStatus,
                readJsonStreamErrCode,
                returnedToken,
                tokenErrorCode,
                tokenOk,
                tokenSecretLeaked,
                truncatedHasEllipsis: truncated.endsWith('…'),
                truncatedLength: truncated.length,
            })
        } catch (error) {
            observe('outcome', {
                crashed: true,
                errorName: error instanceof Error ? error.name : 'non-error',
            })
        }
    },
    reached: (plan) => {
        if (plan.tokenKind !== 'valid') return ['rejected-token']
        if (plan.responseBodyKind !== 'json' && plan.responseStatus < 300) {
            return ['malformed-ok-body']
        }
        if (plan.responseBodyKind !== 'json') return ['error-non-json-body']
        return ['valid-token-and-json']
    },
    check: (_plan, observations: ReadonlyArray<Observation>, expected) => {
        const actual = observations.find((o) => o.checkpoint === 'outcome')?.value
        return differs('outcome', httpHelpersLaw, actual, expected) ?? pass
    },
    calibrations: [
        {
            name: 'rejects allowing truncated message without ellipsis at 513 chars',
            law: httpHelpersLaw,
            history: { constructed: 'crlf-token-and-513-message-truncation' },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, truncatedHasEllipsis: false } }
                        : obs,
                ),
        },
        {
            name: 'rejects returning undefined for invalid empty 200 JSON body',
            law: httpHelpersLaw,
            history: { constructed: 'empty-ok-body-throws-P5001' },
            corrupt: (obsTrace) =>
                obsTrace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? {
                              ...obs,
                              value: { ...obs.value, readJsonCode: undefined, readJsonOk: true },
                          }
                        : obs,
                ),
        },
    ],
})
