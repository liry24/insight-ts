/*
The zero-dependency browser client owns event serialization bounds, batch splitting, queue limits,
ordered retries, timer flushing, and exit keepalive flushing without blocking page navigation.

```ts
const browser = createBrowserInsight({ maxBatchSize: 2, maxQueueSize: 50 })
browser.track('signup', { plan: 'pro' })
await browser.flush()
```

Naive implementations buffer arbitrarily large queues, reorder retries across batches, drop events
silently without notifying `onError`, leak timers after `dispose()`, or omit `keepalive` on exit.

The mechanism pairs a clean discrete state-machine expectation of queue/batch transitions,
validation failures, exit keepalive sends, and config checks with a fake-timer/stubbed-global driver.

Laws:
- For every browser config option, event payload, queue/byte cap, retry status, timer advance,
  dispose lifecycle, and `pagehide`/`visibilitychange` exit signal, `createBrowserInsight` rejects
  invalid limits/origins with `INSIGHT_C1002`, reports `INSIGHT_E3001` non-JSON/oversized/overflow
  drops without throwing from `track()`, preserves batch FIFO order across retries, stops timers
  after `dispose()`, and sends queued batches at once with `keepalive: true` on page exit.

How the oracle knows: an independent batching, UTF-8 byte counter, and retry counter model predicts
sent bodies, `keepalive` flags, `onError` contexts, and error codes from the scenario parameters.

Limits: timing uses Vitest fake timers and stubbed window/document listeners in the driver.
*/

import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import { constantFrom, integer, record, type Arbitrary } from 'fast-check'
import { vi } from 'vitest'

import {
    createBrowserInsight,
    type BrowserInsightErrorContext,
    type BrowserInsightOptions,
} from '../src/integrations/browser/index.ts'

type FetchFn = NonNullable<BrowserInsightOptions['fetch']>

const browserAuthority = 'docs/architecture.md § Architecture boundaries and public contract'

type ScenarioKind =
    | 'count-and-byte-batching'
    | 'timer-dispose-and-inflight-track'
    | 'retry-order-and-drop'
    | 'non-json-and-oversized-drop'
    | 'page-exit-keepalive'
    | 'invalid-config-bounds'

interface BrowserHistory {
    readonly maxBatchSize: number
    readonly scenario: ScenarioKind
}

const scenarios: readonly ScenarioKind[] = [
    'non-json-and-oversized-drop',
    'invalid-config-bounds',
    'count-and-byte-batching',
    'timer-dispose-and-inflight-track',
    'retry-order-and-drop',
    'page-exit-keepalive',
]

const browserHistoryArb: Arbitrary<BrowserHistory> = record({
    maxBatchSize: integer({ max: 4, min: 1 }),
    scenario: constantFrom(...scenarios),
})

const captureBrowserError = (fn: () => unknown) => {
    try {
        fn()
        return { code: 'OK', docs: undefined, hasCause: false, name: undefined }
    } catch (error) {
        if (
            typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            typeof error.code === 'string'
        ) {
            return {
                code: error.code,
                docs: 'docs' in error && typeof error.docs === 'string' ? error.docs : undefined,
                hasCause: 'cause' in error && error.cause !== undefined,
                name: 'name' in error && typeof error.name === 'string' ? error.name : undefined,
            }
        }
        return { code: 'ERR', docs: undefined, hasCause: false, name: undefined }
    }
}

const modelBatchCount = (eventCount: number, maxBatchSize: number): number =>
    Math.ceil(eventCount / maxBatchSize)

const flushMicrotasks = async (): Promise<void> => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
}

const createFakeClock = () => {
    let nextTimerId = 0
    let now = 0
    const timers = new Map<number, { at: number; fn: () => void }>()

    const setTimeoutFake = (fn: () => void, ms = 0): number => {
        nextTimerId += 1
        const id = nextTimerId
        const delayMs = Number.isFinite(ms) && ms > 0 ? ms : 0
        timers.set(id, { at: now + delayMs, fn })
        if (delayMs === 0) {
            queueMicrotask(() => {
                const entry = timers.get(id)
                if (!entry) return
                timers.delete(id)
                entry.fn()
            })
        }
        return id
    }

    const clearTimeoutFake = (id: unknown): void => {
        if (typeof id === 'number') timers.delete(id)
    }

    const drain = async (target: number, depth = 0): Promise<void> => {
        if (depth > 500) throw new Error('fake-clock-budget-exceeded')
        let nextId: number | undefined
        let nextAt = Number.POSITIVE_INFINITY
        for (const [id, entry] of timers) {
            if (entry.at <= target && entry.at < nextAt) {
                nextAt = entry.at
                nextId = id
            }
        }
        if (nextId === undefined) return
        const entry = timers.get(nextId)
        timers.delete(nextId)
        entry?.fn()
        await flushMicrotasks()
        await drain(target, depth + 1)
    }

    const advance = async (ms: number): Promise<void> => {
        now += ms
        await flushMicrotasks()
        await drain(now)
        await flushMicrotasks()
    }

    return { advance, clearTimeoutFake, setTimeoutFake }
}

oracleProperty({
    owns: ['src/integrations/browser/index.ts'],
    id: 'browser-batching-retries-and-keepalive',
    work: { ratio: 1 },
    law: {
        statement:
            'For every browser client config, event stream, byte/queue cap, retry outcome, dispose transition, and exit signal, createBrowserInsight validates limits and same-origin endpoints, batches within limits, reports non-throwing track drops, preserves FIFO order through retries, stops timers on dispose, and flushes exit batches with keepalive.',
        authority: browserAuthority,
        limits: 'Evaluates fetch and DOM visibility/pagehide contracts via deterministic fake timers and stubbed globals.',
    },
    histories: {
        arbitrary: browserHistoryArb,
        runs: 25,
        fixedSeeds: [42, 137],
        states: [
            'non-json-and-oversized-drop',
            'invalid-config-bounds',
            'count-and-byte-batching',
            'timer-dispose-and-inflight-track',
            'retry-order-and-drop',
            'page-exit-keepalive',
        ],
        constructed: scenarios.map((scenario) => ({
            name: scenario,
            enters: [scenario],
            build: (base: BrowserHistory): BrowserHistory => ({ ...base, scenario }),
        })),
    },
    model: (plan) => {
        switch (plan.scenario) {
            case 'count-and-byte-batching':
                return {
                    compactedPosts: 2,
                    countBatchPosts: modelBatchCount(5, plan.maxBatchSize),
                    defaultFetchUsed: true,
                    overflowDropped: 1,
                    overflowReason: 'queue-overflow',
                    splitByBytesPosts: 2,
                    utf8Accepted: true,
                }
            case 'timer-dispose-and-inflight-track':
                return {
                    callsAfterDisposeTimerAdvance: 2,
                    callsAfterExplicitFlush: 3,
                    callsAfterFirstTimer: 1,
                    callsAfterSecondTimer: 2,
                    callsBeforeTimer: 0,
                    firstKeepalive: false,
                }
            case 'retry-order-and-drop':
                return {
                    badStatusCalls: 1,
                    badStatusRetries: 0,
                    droppedContext: { dropped: 1, reason: 'send', retries: 1 },
                    firstRetryIdenticalBody: true,
                    flushRejected503: true,
                    networkRejectCount: 2,
                    secondDeliveredPlan: 'second',
                }
            case 'non-json-and-oversized-drop':
                return {
                    bigIntAndCycleHasCause: [true, true],
                    bigIntAndCycleReasons: ['invalid-event', 'invalid-event'],
                    emojiOversizedReason: 'event-too-large',
                    errorDocsOk: true,
                    oversizedReason: 'event-too-large',
                    postCalls: 0,
                    trackDidNotThrow: true,
                }
            case 'page-exit-keepalive':
                return {
                    budgetKeepalives: [true, false],
                    docVisibilityListener: true,
                    exitErrorReasons: ['send', 'send', 'send'],
                    exitKeepalives: [true, true],
                    listenersRemovedOnDispose: true,
                    pagehideTriggered: 4,
                    visibilityTriggered: 3,
                }
            case 'invalid-config-bounds':
            default:
                return {
                    invalidCodes: [
                        'INSIGHT_C1002',
                        'INSIGHT_C1002',
                        'INSIGHT_C1002',
                        'INSIGHT_C1002',
                        'INSIGHT_C1002',
                        'INSIGHT_C1002',
                    ],
                    invalidMetaOk: true,
                }
        }
    },
    driver: async (plan, observe) => {
        const clock = createFakeClock()
        vi.stubGlobal('setTimeout', clock.setTimeoutFake)
        vi.stubGlobal('clearTimeout', clock.clearTimeoutFake)
        try {
            switch (plan.scenario) {
                case 'count-and-byte-batching': {
                    const sent: string[] = []
                    const errors: BrowserInsightErrorContext[] = []
                    const send: FetchFn = async (_input, init) => {
                        sent.push(typeof init?.body === 'string' ? init.body : '')
                        return new Response(null, { status: 204 })
                    }
                    const client = createBrowserInsight<{ signup: { plan: string } }>({
                        fetch: send,
                        flushIntervalMs: 10_000,
                        maxBatchSize: plan.maxBatchSize,
                    })
                    for (let i = 0; i < 5; i += 1) client.track('signup', { plan: `p-${i}` })
                    await client.flush()
                    client.dispose()

                    // Byte-cap batch split + UTF-8 multibyte lengths (é=2, 日=3, 🚀=4).
                    const splitPosts: string[] = []
                    const singleEvent = JSON.stringify({
                        name: 'signup',
                        properties: { plan: 'é日🚀' },
                    })
                    const singleBytes = new TextEncoder().encode(singleEvent).byteLength
                    const byteCapClient = createBrowserInsight<{ signup: { plan: string } }>({
                        fetch: async (_i, init) => {
                            splitPosts.push(typeof init?.body === 'string' ? init.body : '')
                            return new Response(null, { status: 204 })
                        },
                        flushIntervalMs: 10_000,
                        maxBatchBytes: 13 + singleBytes,
                        maxBatchSize: 10,
                    })
                    byteCapClient.track('signup', { plan: 'é日🚀' })
                    byteCapClient.track('signup', { plan: 'é日🚀' })
                    await byteCapClient.flush()
                    byteCapClient.dispose()

                    // Queue compaction past head >= 64 & globalThis.fetch fallback.
                    const compacted: string[] = []
                    let defaultFetchUsed = false
                    const originalFetch = globalThis.fetch
                    vi.stubGlobal('fetch', async (_i: RequestInfo | URL, init?: RequestInit) => {
                        defaultFetchUsed = true
                        compacted.push(typeof init?.body === 'string' ? init.body : '')
                        return new Response(null, { status: 204 })
                    })
                    try {
                        const bulk = createBrowserInsight<{ p: { i: number } }>({
                            flushIntervalMs: 10_000,
                            maxBatchSize: 65,
                        })
                        for (let i = 0; i < 70; i += 1) bulk.track('p', { i })
                        await bulk.flush()
                        bulk.dispose()
                    } finally {
                        vi.stubGlobal('fetch', originalFetch)
                    }

                    const sampleJson = JSON.stringify({
                        events: [
                            { name: 'signup', properties: { plan: 'free' } },
                            { name: 'signup', properties: { plan: 'free' } },
                        ],
                    })
                    const twoEventBytes = new TextEncoder().encode(sampleJson).byteLength
                    const capped = createBrowserInsight<{ signup: { plan: string } }>({
                        fetch: async () => new Response(null, { status: 204 }),
                        flushIntervalMs: 10_000,
                        maxBatchBytes: twoEventBytes,
                        maxQueueSize: 2,
                        onError: (_err, ctx) => errors.push(ctx),
                    })
                    capped.track('signup', { plan: 'free' })
                    capped.track('signup', { plan: 'free' })
                    capped.track('signup', { plan: 'dropped' })
                    await capped.flush()
                    capped.dispose()

                    observe('outcome', {
                        compactedPosts: compacted.length,
                        countBatchPosts: sent.length,
                        defaultFetchUsed,
                        overflowDropped: errors[0]?.dropped,
                        overflowReason: errors[0]?.reason,
                        splitByBytesPosts: splitPosts.length,
                        utf8Accepted: splitPosts[0]?.includes('é日🚀') ?? false,
                    })
                    break
                }
                case 'timer-dispose-and-inflight-track': {
                    let respond!: (r: Response) => void
                    const keepalives: boolean[] = []
                    let sendCount = 0
                    const send: FetchFn = (_input, init) => {
                        sendCount += 1
                        keepalives.push(Boolean(init?.keepalive))
                        if (sendCount === 2) {
                            return new Promise((resolve) => {
                                respond = resolve
                            })
                        }
                        return Promise.resolve(new Response(null, { status: 204 }))
                    }
                    const client = createBrowserInsight<{
                        ping: Record<never, never>
                        tag: { v: string }
                    }>({
                        fetch: send,
                        flushIntervalMs: 25,
                    })
                    client.track('ping')
                    await clock.advance(24)
                    const beforeTimer = sendCount
                    await clock.advance(1)
                    await client.flush()
                    const afterFirst = sendCount

                    client.track('ping')
                    const secondFlush = client.flush()
                    respond(new Response(null, { status: 204 }))
                    client.track('tag', { v: 'pro' })
                    await secondFlush
                    await clock.advance(25)
                    const afterSecond = sendCount - 1

                    client.track('ping')
                    client.dispose()
                    client.track('ping')
                    await clock.advance(1000)
                    const afterDisposeTimer = sendCount - 1
                    await client.flush()
                    const afterExplicit = sendCount - 1

                    observe('outcome', {
                        callsAfterDisposeTimerAdvance: afterDisposeTimer,
                        callsAfterExplicitFlush: afterExplicit,
                        callsAfterFirstTimer: afterFirst,
                        callsAfterSecondTimer: afterSecond,
                        callsBeforeTimer: beforeTimer,
                        firstKeepalive: keepalives[0],
                    })
                    break
                }
                case 'retry-order-and-drop': {
                    const bodies: string[] = []
                    let idx = 0
                    const send: FetchFn = async (_input, init) => {
                        bodies.push(typeof init?.body === 'string' ? init.body : '')
                        idx += 1
                        return new Response(null, { status: idx <= 2 ? 503 : 204 })
                    }
                    const contexts: BrowserInsightErrorContext[] = []
                    const client = createBrowserInsight<{ signup: { plan: string } }>({
                        fetch: send,
                        flushIntervalMs: 10_000,
                        maxBatchSize: 1,
                        maxRetries: 1,
                        onError: (_err, ctx) => contexts.push(ctx),
                        retryDelayMs: 0,
                    })
                    client.track('signup', { plan: 'first' })
                    client.track('signup', { plan: 'second' })
                    let rejected = false
                    const pendingFlush = client.flush().catch((err: unknown) => {
                        rejected = String(err).includes('503')
                    })
                    await clock.advance(1000)
                    await pendingFlush
                    client.dispose()

                    // Non-retryable 400 fails immediately without retries.
                    let badStatusCalls = 0
                    const badContexts: BrowserInsightErrorContext[] = []
                    const badClient = createBrowserInsight<{ signup: { plan: string } }>({
                        fetch: async () => {
                            badStatusCalls += 1
                            return new Response('bad', { status: 400 })
                        },
                        flushIntervalMs: 10_000,
                        maxBatchSize: 1,
                        maxRetries: 1,
                        onError: (_err, ctx) => badContexts.push(ctx),
                        retryDelayMs: 0,
                    })
                    badClient.track('signup', { plan: 'bad' })
                    const pendingBad = badClient.flush().catch(() => undefined)
                    await clock.advance(1000)
                    await pendingBad
                    badClient.dispose()

                    // Network promise rejection also triggers retry up to maxRetries.
                    let netCalls = 0
                    const netClient = createBrowserInsight<{ signup: { plan: string } }>({
                        fetch: () => {
                            netCalls += 1
                            if (netCalls >= 10)
                                return Promise.resolve(new Response('budget', { status: 400 }))
                            return Promise.reject(new Error('offline'))
                        },
                        flushIntervalMs: 10_000,
                        maxBatchSize: 1,
                        maxRetries: 1,
                        retryDelayMs: 0,
                    })
                    netClient.track('signup', { plan: 'x' })
                    const pendingNet = netClient.flush().catch(() => undefined)
                    await clock.advance(1000)
                    await pendingNet
                    netClient.dispose()

                    const secondPlanMatch = bodies[2]?.includes('"plan":"second"') ?? false
                    observe('outcome', {
                        badStatusCalls,
                        badStatusRetries: badContexts[0]?.retries,
                        droppedContext: contexts[0],
                        firstRetryIdenticalBody: bodies[0] === bodies[1],
                        flushRejected503: rejected,
                        networkRejectCount: netCalls,
                        secondDeliveredPlan: secondPlanMatch ? 'second' : undefined,
                    })
                    break
                }
                case 'non-json-and-oversized-drop': {
                    let postCalls = 0
                    const errors: { ctx: BrowserInsightErrorContext; err: unknown }[] = []
                    const client = createBrowserInsight({
                        fetch: async () => {
                            postCalls += 1
                            return new Response(null, { status: 204 })
                        },
                        flushIntervalMs: 10_000,
                        maxBatchBytes: 60,
                        maxBatchSize: 1,
                        onError: (err, ctx) => errors.push({ ctx, err }),
                    })
                    const cyclic: Record<string, unknown> = {}
                    cyclic.self = cyclic
                    let threw = false
                    try {
                        client.track('c', cyclic)
                        client.track('b', { v: 1n })
                        client.track('big', { plan: 'x'.repeat(100) })
                        client.track('emoji', { text: '😀'.repeat(10) })
                    } catch {
                        threw = true
                    }
                    client.dispose()
                    const errDocsOk = errors.every(
                        ({ err }) =>
                            typeof err === 'object' &&
                            err !== null &&
                            'code' in err &&
                            'name' in err &&
                            'docs' in err &&
                            err.name === err.code &&
                            err.docs === 'https://insight.liria.me/errors#insight_e3001',
                    )
                    observe('outcome', {
                        bigIntAndCycleHasCause: errors
                            .slice(0, 2)
                            .map(
                                ({ err }) =>
                                    typeof err === 'object' &&
                                    err !== null &&
                                    'cause' in err &&
                                    err.cause !== undefined,
                            ),
                        bigIntAndCycleReasons: errors.slice(0, 2).map((e) => e.ctx.reason),
                        emojiOversizedReason: errors[3]?.ctx.reason,
                        errorDocsOk: errDocsOk,
                        oversizedReason: errors[2]?.ctx.reason,
                        postCalls,
                        trackDidNotThrow: !threw,
                    })
                    break
                }
                case 'page-exit-keepalive': {
                    const listeners = new Map<string, () => void>()
                    const docListeners = new Map<string, () => void>()
                    const removed: string[] = []
                    const docRemoved: string[] = []
                    vi.stubGlobal('addEventListener', (name: string, fn: () => void) => {
                        listeners.set(name, fn)
                    })
                    vi.stubGlobal('removeEventListener', (name: string) => {
                        removed.push(name)
                    })
                    const visibility = {
                        addEventListener: (name: string, fn: () => void) => {
                            docListeners.set(name, fn)
                        },
                        removeEventListener: (name: string) => {
                            docRemoved.push(name)
                        },
                        visibilityState: 'visible',
                    }
                    vi.stubGlobal('document', visibility)
                    const calls: { keepalive: boolean }[] = []
                    let respond!: (r: Response) => void
                    const send: FetchFn = (_i, init) => {
                        if (calls.length > 25) throw new Error('exit-loop-budget')
                        calls.push({ keepalive: Boolean(init?.keepalive) })
                        if (calls.length === 1) {
                            return new Promise((resolve) => {
                                respond = resolve
                            })
                        }
                        return Promise.resolve(new Response(null, { status: 204 }))
                    }
                    const client = createBrowserInsight<{ ping: Record<never, never> }>({
                        fetch: send,
                        flushIntervalMs: 10_000,
                        maxBatchSize: 20,
                    })
                    client.track('ping')
                    const pending = client.flush()
                    for (let i = 0; i < 25; i += 1) client.track('ping')
                    visibility.visibilityState = 'hidden'
                    docListeners.get('visibilitychange')?.()
                    const afterVis = calls.length
                    const visKeepalives = calls.slice(1).map((c) => c.keepalive)
                    respond(new Response(null, { status: 204 }))
                    await pending
                    client.track('ping')
                    listeners.get('pagehide')?.()
                    const afterHide = calls.length
                    client.dispose()

                    // Cumulative 64 KiB keepalive budget drops keepalive on second 40 KiB batch (#106).
                    const budgetKeepalives: boolean[] = []
                    let releaseBudget!: (r: Response) => void
                    let budgetStep = 0
                    const budgetClient = createBrowserInsight<{ big: { pad: string } }>({
                        fetch: (_i, init) => {
                            budgetStep += 1
                            if (budgetStep === 1) {
                                return new Promise((resolve) => {
                                    releaseBudget = resolve
                                })
                            }
                            budgetKeepalives.push(Boolean(init?.keepalive))
                            return Promise.resolve(new Response(null, { status: 204 }))
                        },
                        flushIntervalMs: 10_000,
                        maxBatchSize: 1,
                    })
                    budgetClient.track('big', { pad: 'hold' })
                    const budgetPending = budgetClient.flush()
                    budgetClient.track('big', { pad: 'x'.repeat(40_000) })
                    budgetClient.track('big', { pad: 'y'.repeat(40_000) })
                    listeners.get('pagehide')?.()
                    releaseBudget(new Response(null, { status: 204 }))
                    await budgetPending
                    await Promise.resolve()
                    budgetClient.dispose()

                    // Exit failures (503 body cancel, network reject, and sync fetch throw) notify onError.
                    const exitErrReasons: string[] = []
                    let failStep = 0
                    const failClient = createBrowserInsight<{ ping: Record<never, never> }>({
                        fetch: () => {
                            failStep += 1
                            if (failStep === 1)
                                return Promise.resolve(new Response('err', { status: 503 }))
                            if (failStep === 2) return Promise.reject(new Error('exit-network'))
                            throw new Error('sync-exit-throw')
                        },
                        flushIntervalMs: 10_000,
                        maxBatchSize: 5,
                        onError: (_e, ctx) => exitErrReasons.push(ctx.reason),
                    })
                    failClient.track('ping')
                    listeners.get('pagehide')?.()
                    failClient.track('ping')
                    listeners.get('pagehide')?.()
                    failClient.track('ping')
                    listeners.get('pagehide')?.()
                    await Promise.resolve()
                    await Promise.resolve()
                    failClient.dispose()

                    observe('outcome', {
                        budgetKeepalives,
                        docVisibilityListener: docListeners.has('visibilitychange'),
                        exitErrorReasons: exitErrReasons,
                        exitKeepalives: visKeepalives,
                        listenersRemovedOnDispose:
                            removed.includes('pagehide') && docRemoved.includes('visibilitychange'),
                        pagehideTriggered: afterHide,
                        visibilityTriggered: afterVis,
                    })
                    break
                }
                case 'invalid-config-bounds':
                default: {
                    vi.stubGlobal('location', new URL('https://app.example/'))
                    const results = [
                        captureBrowserError(() => createBrowserInsight({ maxBatchSize: 101 })),
                        captureBrowserError(() =>
                            createBrowserInsight({ maxBatchBytes: 64 * 1024 + 1 }),
                        ),
                        captureBrowserError(() =>
                            createBrowserInsight({ endpoint: 'https://other.example/events' }),
                        ),
                        captureBrowserError(() =>
                            createBrowserInsight({ endpoint: 'http://[invalid' }),
                        ),
                        captureBrowserError(() => createBrowserInsight({ endpoint: '' })),
                        captureBrowserError(() => createBrowserInsight({ maxRetries: 6 })),
                    ]
                    observe('outcome', {
                        invalidCodes: results.map((r) => r.code),
                        invalidMetaOk: results.every(
                            (r) =>
                                r.name === 'INSIGHT_C1002' &&
                                r.docs === 'https://insight.liria.me/errors#insight_c1002' &&
                                !r.hasCause,
                        ),
                    })
                    break
                }
            }
        } catch (error) {
            observe('outcome', {
                crashed: true,
                errorName: error instanceof Error ? error.name : 'non-error',
            })
        } finally {
            vi.unstubAllGlobals()
        }
    },
    reached: (plan) => [plan.scenario],
    check: (_plan, observations: ReadonlyArray<Observation>, expected) => {
        const actual = observations.find((o) => o.checkpoint === 'outcome')?.value
        return (
            differs(
                'outcome',
                'browser client honors batching, limits, retry, dispose, and exit contracts',
                actual,
                expected,
            ) ?? pass
        )
    },
    calibrations: [
        {
            name: 'rejects missing keepalive on page exit flush',
            law: 'browser client honors batching, limits, retry, dispose, and exit contracts',
            history: { constructed: 'page-exit-keepalive' },
            corrupt: (trace) =>
                trace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, exitKeepalives: [false, false] } }
                        : obs,
                ),
        },
        {
            name: 'rejects allowing cross-origin relay URL',
            law: 'browser client honors batching, limits, retry, dispose, and exit contracts',
            history: { constructed: 'invalid-config-bounds' },
            corrupt: (trace) =>
                trace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? {
                              ...obs,
                              value: {
                                  ...obs.value,
                                  invalidCodes: [
                                      'INSIGHT_C1002',
                                      'INSIGHT_C1002',
                                      'OK',
                                      'INSIGHT_C1002',
                                      'INSIGHT_C1002',
                                      'INSIGHT_C1002',
                                  ],
                              },
                          }
                        : obs,
                ),
        },
    ],
})
