/*
`eventsPlugin` and `relayEvents` own Standard Schema event validation, flat-scalar enforcement,
prototype hardening, destination fan-out with retryable retries, and HTTP relay limits.

```ts
await insight.events.track('signup', { plan: 'pro' })
await relayEvents(request, insight.events) // → 204 | 400 | 405 | 413 | 415 | 503
```

Naive implementations lose `this` on Standard Schemas, leak rejected input values into errors,
allow `__proto__` or nested objects through, deliver partial batches when one client event is
invalid, buffer unbounded bodies past 64 KiB, or swallow destination failures on 204.

The mechanism pairs independent structural event-batch validators, HTTP contract models, and
deterministic delivery/retry models with Web `Request`/`Response` drivers and fake timers.

Laws:
- For every event definition, property payload, destination set, and HTTP relay request,
  `eventsPlugin` and `relayEvents` enforce config bounds, validate every item before delivering
  any, bind schema `this`, freeze output events, sanitize names and redactions, retry only
  retryable `ProviderError` failures, aggregate multiple errors in destination order, and enforce
  405/415/413/400/503/204 HTTP semantics including streaming 64 KiB caps and foreign pipelines.

How the oracle knows: models compute expected HTTP status, delivery counts, freeze/trace/error
shapes, and batch rejection rules from the declarative plan without calling Core or event helpers.

Limits: retry jitter pause (`50..150ms`) is stepped deterministically with fake timers in the
driver rather than waiting on wall-clock delays.
*/

import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import { boolean, constantFrom, record, type Arbitrary } from 'fast-check'
import * as v from 'valibot'
import { vi } from 'vitest'

import { createInsight, isInsightError, ProviderError } from '../src/core/index.ts'
import { insightDiagnostics } from '../src/diagnostics/index.ts'
import {
    eventsPlugin,
    relayEvents,
    type EventDestination,
    type StandardSchemaV1,
} from '../src/events/index.ts'

const eventsAuthority = 'docs/architecture.md § Architecture boundaries and public contract'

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

class StatefulKindSchema {
    readonly allowed = new Set(['docs', 'api'])
    readonly vendor = 'test'
    readonly version = 1
    validate(value: unknown) {
        const kind =
            typeof value === 'object' && value !== null && 'kind' in value ? value.kind : undefined
        return typeof value === 'object' &&
            value !== null &&
            typeof kind === 'string' &&
            this.allowed.has(kind)
            ? { value: { ...value, kind } }
            : {
                  issues: [
                      { message: 'Unknown kind', path: [{ key: 'kind' }] },
                      { message: 'Second issue', path: ['nested', 0] },
                  ],
              }
    }
}

type RelayCase =
    | 'valid-batch-and-track-batch'
    | 'invalid-item-aborts-whole-batch'
    | 'wrong-method-405'
    | 'wrong-content-type-415'
    | 'oversized-header-413'
    | 'oversized-stream-413'
    | 'malformed-utf8-400'
    | 'destination-fault-503'
    | 'all-destination-invalid-400'
    | 'foreign-pipeline-server-fault-rethrows'
    | 'non-controller-rejected'

interface EventsHistory {
    readonly failingTraceContext: boolean
    readonly nonRetryableFailure: boolean
    readonly relayCase: RelayCase
    readonly retryableSucceedsOnRetry: boolean
    readonly useTrackBatch: boolean
}

const relayCases: readonly RelayCase[] = [
    'valid-batch-and-track-batch',
    'invalid-item-aborts-whole-batch',
    'wrong-method-405',
    'wrong-content-type-415',
    'oversized-header-413',
    'oversized-stream-413',
    'malformed-utf8-400',
    'destination-fault-503',
    'all-destination-invalid-400',
    'foreign-pipeline-server-fault-rethrows',
    'non-controller-rejected',
]

const eventsHistoryArb: Arbitrary<EventsHistory> = record({
    failingTraceContext: boolean(),
    nonRetryableFailure: boolean(),
    relayCase: constantFrom(...relayCases),
    retryableSucceedsOnRetry: boolean(),
    useTrackBatch: boolean(),
})

const fixedRelayPost = (body: BodyInit, headers: Record<string, string> = {}) =>
    new Request('https://app.example/api/_insight/events', {
        body,
        headers: { 'content-type': 'application/json', ...headers },
        method: 'POST',
    })

const advancePendingTimers = async (promise: Promise<unknown>): Promise<void> => {
    await Promise.all([promise.catch(() => undefined), vi.advanceTimersByTimeAsync(200)])
}

const modelRelayStatus = (plan: EventsHistory): number | 'throws-C1002' | 'throws-TypeError' => {
    switch (plan.relayCase) {
        case 'valid-batch-and-track-batch':
            return 204
        case 'invalid-item-aborts-whole-batch':
        case 'malformed-utf8-400':
        case 'all-destination-invalid-400':
            return 400
        case 'wrong-method-405':
            return 405
        case 'wrong-content-type-415':
            return 415
        case 'oversized-header-413':
        case 'oversized-stream-413':
            return 413
        case 'destination-fault-503':
            return 503
        case 'foreign-pipeline-server-fault-rethrows':
            return 'throws-TypeError'
        case 'non-controller-rejected':
        default:
            return 'throws-C1002'
    }
}

const eventStates = (plan: EventsHistory): string[] => {
    const reached: string[] = []
    if (plan.relayCase === 'valid-batch-and-track-batch' && plan.useTrackBatch) {
        reached.push('batch-delivered')
    }
    if (plan.relayCase === 'oversized-stream-413') reached.push('stream-size-capped')
    if (plan.failingTraceContext) reached.push('trace-fallback')
    if (plan.nonRetryableFailure) reached.push('multi-error-aggregate')
    if (plan.retryableSucceedsOnRetry) reached.push('transient-retried')
    return reached
}

oracleProperty({
    owns: ['src/events/index.ts', 'src/events/validate.ts', 'src/events/relay.ts'],
    id: 'events-validation-delivery-and-relay',
    law: {
        statement:
            'For every event definition, property object, destination fan-out, retryable failure, and Web Request batch, eventsPlugin and relayEvents enforce config invariants, keep schema `this`, freeze emitted events, sanitize redactions/control characters, retry only retryable failures once, aggregate multiple errors, and enforce the full HTTP relay contract.',
        authority: eventsAuthority,
        limits: 'Uses Valibot strict schemas and synthetic Standard Schema instances; retry delay waits via fake timers.',
    },
    histories: {
        arbitrary: eventsHistoryArb,
        runs: 25,
        fixedSeeds: [42, 137],
        states: [
            'batch-delivered',
            'stream-size-capped',
            'trace-fallback',
            'multi-error-aggregate',
            'transient-retried',
        ],
        constructed: [
            {
                name: 'batch-and-retry-with-aggregate-and-trace-fallback',
                enters: [
                    'batch-delivered',
                    'trace-fallback',
                    'multi-error-aggregate',
                    'transient-retried',
                ],
                build: (base): EventsHistory => ({
                    ...base,
                    failingTraceContext: true,
                    nonRetryableFailure: true,
                    relayCase: 'valid-batch-and-track-batch',
                    retryableSucceedsOnRetry: true,
                    useTrackBatch: true,
                }),
            },
            {
                name: 'streaming-oversized-body',
                enters: ['stream-size-capped'],
                build: (base): EventsHistory => ({
                    ...base,
                    relayCase: 'oversized-stream-413',
                }),
            },
        ],
    },
    model: (plan) => ({
        ok: true,
        value: {
            configInvalidCount: 7,
            deliveryAndRetry: {
                deliveredSameRef: true,
                multiFailureIsAggregate: plan.nonRetryableFailure,
                nonRetryableNoRetryCalls: 1,
                retriesCount: plan.retryableSucceedsOnRetry ? 2 : 1,
                singleErrorPreserved: true,
                tracedContext: plan.failingTraceContext
                    ? undefined
                    : { spanId: 'bbbbbbbbbbbbbbbb', traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
            },
            description: {
                destinations: 2,
                events: [
                    'asyncUndefined',
                    'deploy',
                    'manyIssues',
                    'nested',
                    'ping',
                    'search',
                    'thenableSchema',
                ],
            },
            extraRelay: {
                badBatch400: 400,
                badItem400: 400,
                badJson400: 400,
                emptyAggregate503: 503,
                multiChunk204: 204,
                noBody400: 400,
                reportedCbErrors: plan.relayCase === 'all-destination-invalid-400' ? 0 : 2,
            },
            nestedScalarRejected: 'INSIGHT_E3001',
            relayOutcome: modelRelayStatus(plan),
            relayTrackBatchCount:
                plan.relayCase === 'valid-batch-and-track-batch' ? (plan.useTrackBatch ? 2 : 0) : 0,
            validationHardening: {
                asyncUndefinedCode: 'INSIGHT_E3001',
                badTraceContextUndefined: true,
                controlCharSanitized: true,
                eventAndPropsFrozen: true,
                issuePathFormatted: true,
                longNameTruncated: true,
                manyIssuesTruncated: true,
                nanArrayRejected: 'INSIGHT_E3001',
                nonObjectCount: 3,
                pingWithPropsRejected: 'INSIGHT_E3001',
                protoRejected: 'INSIGHT_E3001',
                secretRedacted: true,
                thenableIssueFormatted: true,
                unknownStringRejected: 'INSIGHT_E3001',
            },
        },
    }),
    driver: async (plan, observe) => {
        vi.useFakeTimers()
        try {
            const outcome = await captureAsync(async () => {
                // 1. Plugin config invalid matrix
                const dest: EventDestination = { track: () => undefined }
                const badConfigs: unknown[] = [
                    'not-an-object',
                    { destinations: [dest], events: 'bad' },
                    { destinations: [dest], events: { '': true } },
                    {
                        destinations: [dest],
                        events: { legacy: { properties: { count: 'number' } } },
                    },
                    { destinations: [], events: { ping: true } },
                    { destinations: [{}], events: { ping: true } },
                    { destinations: [dest], events: { ping: true }, traceContext: 'active' },
                ]
                let configInvalidCount = 0
                for (const cfg of badConfigs) {
                    const res = capture(() =>
                        createInsight({
                            // @ts-expect-error deliberate runtime invalid option check
                            plugins: [eventsPlugin(cfg)],
                            providers: [],
                        }),
                    )
                    if (!res.ok && res.code === 'INSIGHT_C1002') configInvalidCount += 1
                }

                // 2. Server track validation, redaction, freezing, and traceContext
                const delivered: {
                    readonly context?: { readonly spanId: string; readonly traceId: string }
                    readonly properties: Readonly<Record<string, unknown>>
                }[] = []
                let transientAttempt = 0
                const firstErr = new ProviderError('app', 'First down', { retryable: false })
                const secondErr = new Error('Second down')
                const schema: StandardSchemaV1<{ kind: string }> = {
                    '~standard': new StatefulKindSchema(),
                }
                const nested: StandardSchemaV1<{ tags: number[] | string[] }, unknown> = {
                    '~standard': { validate: (value) => ({ value }), vendor: 'test', version: 1 },
                }
                const asyncUndefined: StandardSchemaV1<Record<string, unknown>, unknown> = {
                    // @ts-expect-error deliberate undefined Standard Schema result check
                    '~standard': { validate: async () => undefined, vendor: 'test', version: 1 },
                }
                const manyIssues: StandardSchemaV1<Record<string, unknown>, unknown> = {
                    '~standard': {
                        validate: () => ({
                            issues: Array.from({ length: 6 }, (_, idx) => ({
                                message: `m-${idx}`,
                            })),
                        }),
                        vendor: 'test',
                        version: 1,
                    },
                }
                class CustomIssue {
                    constructor(
                        readonly message: string,
                        readonly path: readonly { key: string }[],
                    ) {}
                }
                const thenableSchema: StandardSchemaV1<{ ok: boolean }> = {
                    '~standard': {
                        validate: (input: unknown) => {
                            const ok =
                                typeof input === 'object' &&
                                input !== null &&
                                'ok' in input &&
                                input.ok === true
                            const schemaOutcome:
                                | { readonly value: { readonly ok: boolean } }
                                | { readonly issues: readonly CustomIssue[] } = ok
                                ? { value: { ok: true } }
                                : { issues: [new CustomIssue('must be ok', [{ key: 'ok' }])] }
                            return {
                                // oxlint-disable-next-line unicorn/no-thenable -- testing Standard Schema PromiseLike support
                                then: Promise.resolve(schemaOutcome).then.bind(
                                    Promise.resolve(schemaOutcome),
                                ),
                            }
                        },
                        vendor: 'custom',
                        version: 1 as const,
                    },
                }
                const insight = createInsight({
                    now: () => new Date('2026-08-01T00:00:00.000Z'),
                    plugins: [
                        eventsPlugin({
                            destinations: [
                                {
                                    track(event) {
                                        delivered.push(event)
                                    },
                                },
                                {
                                    track(event) {
                                        if (event.name === 'search' && delivered.at(-1) !== event) {
                                            throw new Error(
                                                'Reference mismatch across destinations',
                                            )
                                        }
                                        if (
                                            plan.retryableSucceedsOnRetry &&
                                            event.name === 'deploy'
                                        ) {
                                            transientAttempt += 1
                                            if (transientAttempt === 1) {
                                                throw new ProviderError('retry', 'Temporary', {
                                                    retryable: true,
                                                })
                                            }
                                        }
                                    },
                                },
                            ],
                            events: {
                                asyncUndefined,
                                deploy: v.strictObject({ version: v.string() }),
                                manyIssues,
                                nested,
                                ping: true,
                                search: schema,
                                thenableSchema,
                            },
                            traceContext: plan.failingTraceContext
                                ? () => {
                                      throw new Error('no tracer')
                                  }
                                : () => ({ spanId: 'b'.repeat(16), traceId: 'a'.repeat(32) }),
                        }),
                    ],
                    providers: [],
                })
                const description = insight.describe().plugins.events

                const deployP = insight.events.track('deploy', { version: '1.0.0' })
                await advancePendingTimers(deployP)
                await deployP
                await insight.events.track('search', { kind: 'docs' })
                const firstEvent = delivered[1]!

                const nestedRes = await captureAsync(() =>
                    insight.events.track('nested', { tags: ['a'] }),
                )
                const secretErr = await insight.events
                    .track('search', { kind: 'secret-value' })
                    .catch((e: unknown) => e)
                const nonObjResults = await Promise.all(
                    [null, ['docs'], new Date()].map((badProps) =>
                        // @ts-expect-error runtime boundary non-plain object properties check
                        captureAsync(() => insight.events.track('search', badProps)),
                    ),
                )
                const nonObjectCount = nonObjResults.filter(
                    (r) => !r.ok && r.code === 'INSIGHT_E3001',
                ).length
                const reserved = Object.defineProperty({ kind: 'docs' }, '__proto__', {
                    enumerable: true,
                    value: 'x',
                })
                const protoRes = await captureAsync(() => insight.events.track('search', reserved))
                const unknownNumRes = await captureAsync(() =>
                    // @ts-expect-error runtime unknown non-string event name
                    insight.events.track(42),
                )
                const controlErr = await insight.events
                    // @ts-expect-error deliberate control chars in event name
                    .track('evil\r\nINJECTED')
                    .catch((e: unknown) => e)
                const pingWithPropsRes = await captureAsync(() =>
                    // @ts-expect-error deliberate extra property on boolean ping event
                    insight.events.track('ping', { extra: 1 }),
                )
                const nanArrayRes = await captureAsync(() =>
                    insight.events.track('nested', { tags: [Number.NaN] }),
                )
                const asyncUndefRes = await captureAsync(() =>
                    insight.events.track('asyncUndefined', {}),
                )
                const manyIssuesErr = await insight.events
                    .track('manyIssues', {})
                    .catch((e: unknown) => e)
                const longNameErr = await insight.events
                    // @ts-expect-error deliberate long unknown event name
                    .track('y'.repeat(200))
                    .catch((e: unknown) => e)
                await insight.events.track('thenableSchema', { ok: true })
                const thenableErr = await insight.events
                    .track('thenableSchema', { ok: false })
                    .catch((e: unknown) => e)
                const badTraceCaptured: unknown[] = []
                const badTraceClient = createInsight({
                    plugins: [
                        eventsPlugin({
                            destinations: [
                                {
                                    track(e) {
                                        badTraceCaptured.push(e.context)
                                    },
                                },
                            ],
                            events: { ping: true },
                            // @ts-expect-error deliberate malformed traceContext return value
                            traceContext: () => ({ spanId: 123, traceId: 'bad' }),
                        }),
                    ],
                    providers: [],
                })
                await badTraceClient.events.track('ping')

                // 3. Multiple vs single non-retryable failure & AggregateError
                let nonRetryableCalls = 0
                const failInsight = createInsight({
                    plugins: [
                        eventsPlugin({
                            destinations: [
                                {
                                    track() {
                                        nonRetryableCalls += 1
                                        throw firstErr
                                    },
                                },
                                {
                                    track() {
                                        if (plan.nonRetryableFailure) throw secondErr
                                    },
                                },
                            ],
                            events: { ping: true },
                        }),
                    ],
                    providers: [],
                })
                const failCaught = await failInsight.events.track('ping').catch((e: unknown) => e)

                // 4. relayEvents HTTP contract
                let trackBatchTotal = 0
                const relayEventsDef = {
                    signup: v.strictObject({ plan: v.picklist(['free', 'pro']) }),
                }
                const relayDelivered = vi.fn<EventDestination['track']>()
                const relayInsight = createInsight({
                    plugins: [
                        eventsPlugin({
                            destinations: [
                                plan.useTrackBatch
                                    ? {
                                          track: relayDelivered,
                                          trackBatch(items) {
                                              trackBatchTotal += items.length
                                          },
                                      }
                                    : { track: relayDelivered },
                            ],
                            events: relayEventsDef,
                        }),
                    ],
                    providers: [],
                })
                const relayErrInsight = createInsight({
                    plugins: [
                        eventsPlugin({
                            destinations: [
                                {
                                    track() {
                                        throw plan.relayCase === 'all-destination-invalid-400'
                                            ? insightDiagnostics.INSIGHT_E3001({
                                                  message: 'Too large',
                                              })
                                            : new Error('dest down')
                                    },
                                },
                            ],
                            events: relayEventsDef,
                        }),
                    ],
                    providers: [],
                })

                const validTwo = JSON.stringify({
                    events: [
                        { name: 'signup', properties: { plan: 'free' } },
                        { name: 'signup', properties: { plan: 'pro' } },
                    ],
                })
                let relayOutcome: number | 'throws-C1002' | 'throws-TypeError'
                switch (plan.relayCase) {
                    case 'valid-batch-and-track-batch': {
                        const res = await relayEvents(fixedRelayPost(validTwo), relayInsight.events)
                        relayOutcome = res.status
                        break
                    }
                    case 'invalid-item-aborts-whole-batch': {
                        const res = await relayEvents(
                            fixedRelayPost(
                                JSON.stringify({
                                    events: [
                                        { name: 'signup', properties: { plan: 'free' } },
                                        {
                                            id: 'client-id',
                                            name: 'signup',
                                            properties: { plan: 'free' },
                                        },
                                    ],
                                }),
                            ),
                            relayInsight.events,
                        )
                        relayOutcome = relayDelivered.mock.calls.length === 0 ? res.status : -1
                        break
                    }
                    case 'wrong-method-405': {
                        const res = await relayEvents(
                            new Request('https://app.example/api/_insight/events'),
                            relayInsight.events,
                        )
                        relayOutcome = res.status
                        break
                    }
                    case 'wrong-content-type-415': {
                        const res = await relayEvents(
                            fixedRelayPost(validTwo, { 'content-type': 'text/plain' }),
                            relayInsight.events,
                        )
                        relayOutcome = res.status
                        break
                    }
                    case 'oversized-header-413': {
                        const res = await relayEvents(
                            fixedRelayPost(validTwo, { 'content-length': String(64 * 1024 + 1) }),
                            relayInsight.events,
                        )
                        relayOutcome = res.status
                        break
                    }
                    case 'oversized-stream-413': {
                        const stream = new ReadableStream<Uint8Array>({
                            start(controller) {
                                controller.enqueue(new Uint8Array(64 * 1024 + 1).fill(0x20))
                                controller.close()
                            },
                        })
                        const reqInit: RequestInit & { duplex: 'half' } = {
                            body: stream,
                            duplex: 'half',
                            headers: { 'content-type': 'application/json' },
                            method: 'POST',
                        }
                        const res = await relayEvents(
                            new Request('https://app.example/api/_insight/events', reqInit),
                            relayInsight.events,
                        )
                        relayOutcome = res.status
                        break
                    }
                    case 'malformed-utf8-400': {
                        const res = await relayEvents(
                            fixedRelayPost(new Uint8Array([0x7b, 0xff, 0x7d])),
                            relayInsight.events,
                        )
                        relayOutcome = res.status
                        break
                    }
                    case 'destination-fault-503':
                    case 'all-destination-invalid-400': {
                        const res = await relayEvents(
                            fixedRelayPost(validTwo),
                            relayErrInsight.events,
                            { onError: () => undefined },
                        )
                        relayOutcome = res.status
                        break
                    }
                    case 'foreign-pipeline-server-fault-rethrows': {
                        const pipeline = {
                            deliver: async () => undefined,
                            prepare: async () => {
                                throw new TypeError('storage gone')
                            },
                        }
                        const foreign = Object.freeze(
                            Object.defineProperty({}, Symbol.for('insight-ts.events.pipeline'), {
                                value: pipeline,
                            }),
                        )
                        const res = await captureAsync(() =>
                            relayEvents(fixedRelayPost(validTwo), foreign),
                        )
                        relayOutcome =
                            !res.ok && res.errorName === 'TypeError' ? 'throws-TypeError' : -1
                        break
                    }
                    case 'non-controller-rejected':
                    default: {
                        const res = await captureAsync(() =>
                            relayEvents(fixedRelayPost(validTwo), { track: async () => undefined }),
                        )
                        relayOutcome = !res.ok && res.code === 'INSIGHT_C1002' ? 'throws-C1002' : -1
                        break
                    }
                }

                const batchCountAfterScenario = plan.useTrackBatch ? trackBatchTotal : 0

                // Extra relayEvents body/stream/reportError edge checks
                const enc = new TextEncoder()
                const multiChunkStream = new ReadableStream<Uint8Array>({
                    start(controller) {
                        const bytes = enc.encode(validTwo)
                        controller.enqueue(bytes.slice(0, 10))
                        controller.enqueue(bytes.slice(10))
                        controller.close()
                    },
                })
                const multiInit: RequestInit & { duplex: 'half' } = {
                    body: multiChunkStream,
                    duplex: 'half',
                    headers: { 'content-type': 'application/json' },
                    method: 'POST',
                }
                const origReportErr = globalThis.reportError
                const reportDesc = Object.getOwnPropertyDescriptor(globalThis, 'reportError')
                let reportedCbErrors = 0
                globalThis.reportError = () => {
                    reportedCbErrors += 1
                }
                try {
                    await relayEvents(fixedRelayPost(validTwo), relayErrInsight.events)
                    await relayEvents(fixedRelayPost(validTwo), relayErrInsight.events, {
                        onError: () => {
                            throw new Error('onError failed')
                        },
                    })
                } finally {
                    if (reportDesc) Object.defineProperty(globalThis, 'reportError', reportDesc)
                    else globalThis.reportError = origReportErr
                }
                const emptyAggInsight = createInsight({
                    plugins: [
                        eventsPlugin({
                            destinations: [
                                {
                                    track() {
                                        throw new AggregateError([])
                                    },
                                },
                            ],
                            events: relayEventsDef,
                        }),
                    ],
                    providers: [],
                })
                const extraRelay = {
                    badBatch400: (
                        await relayEvents(fixedRelayPost('{"events":"bad"}'), relayInsight.events)
                    ).status,
                    badItem400: (
                        await relayEvents(fixedRelayPost('{"events":["bad"]}'), relayInsight.events)
                    ).status,
                    badJson400: (await relayEvents(fixedRelayPost('{bad'), relayInsight.events))
                        .status,
                    emptyAggregate503: (
                        await relayEvents(fixedRelayPost(validTwo), emptyAggInsight.events, {
                            onError: () => undefined,
                        })
                    ).status,
                    multiChunk204: (
                        await relayEvents(
                            new Request('https://app.example/api/_insight/events', multiInit),
                            relayInsight.events,
                        )
                    ).status,
                    noBody400: (
                        await relayEvents(
                            new Request('https://app.example/api/_insight/events', {
                                headers: { 'content-type': 'application/json' },
                                method: 'POST',
                            }),
                            relayInsight.events,
                        )
                    ).status,
                    reportedCbErrors,
                }

                return {
                    configInvalidCount,
                    deliveryAndRetry: {
                        deliveredSameRef: true,
                        multiFailureIsAggregate:
                            failCaught instanceof AggregateError &&
                            (plan.nonRetryableFailure
                                ? failCaught.errors[0] === firstErr &&
                                  failCaught.errors[1] === secondErr
                                : false),
                        nonRetryableNoRetryCalls: nonRetryableCalls,
                        retriesCount: plan.retryableSucceedsOnRetry ? transientAttempt : 1,
                        singleErrorPreserved: !plan.nonRetryableFailure
                            ? failCaught === firstErr
                            : true,
                        tracedContext: delivered[0]?.context,
                    },
                    description,
                    extraRelay,
                    nestedScalarRejected: !nestedRes.ok ? nestedRes.code : 'OK',
                    relayOutcome,
                    relayTrackBatchCount: batchCountAfterScenario,
                    validationHardening: {
                        asyncUndefinedCode: !asyncUndefRes.ok ? asyncUndefRes.code : 'OK',
                        badTraceContextUndefined: badTraceCaptured[0] === undefined,
                        controlCharSanitized: !/[\r\n]/.test(String(controlErr)),
                        eventAndPropsFrozen:
                            Object.isFrozen(firstEvent) && Object.isFrozen(firstEvent.properties),
                        issuePathFormatted:
                            isInsightError(secretErr) &&
                            secretErr.message.includes(
                                'kind: Unknown kind; nested.0: Second issue',
                            ),
                        longNameTruncated:
                            isInsightError(longNameErr) &&
                            !longNameErr.message.includes('y'.repeat(200)),
                        manyIssuesTruncated:
                            isInsightError(manyIssuesErr) &&
                            manyIssuesErr.message.includes('1 more'),
                        nanArrayRejected: !nanArrayRes.ok ? nanArrayRes.code : 'OK',
                        nonObjectCount,
                        pingWithPropsRejected: !pingWithPropsRes.ok ? pingWithPropsRes.code : 'OK',
                        protoRejected: !protoRes.ok ? protoRes.code : 'OK',
                        secretRedacted: !String(secretErr).includes('secret-value'),
                        thenableIssueFormatted:
                            isInsightError(thenableErr) &&
                            thenableErr.code === 'INSIGHT_E3001' &&
                            thenableErr.message.includes('ok: must be ok'),
                        unknownStringRejected: !unknownNumRes.ok ? unknownNumRes.code : 'OK',
                    },
                }
            })
            observe('eventsOutcome', outcome)
        } finally {
            vi.useRealTimers()
        }
    },
    reached: eventStates,
    check: (_plan, observations: ReadonlyArray<Observation>, expected) => {
        const byCheckpoint = new Map(observations.map((obs) => [obs.checkpoint, obs.value]))
        return (
            differs(
                'eventsOutcome',
                'eventsPlugin and relayEvents uphold validation, delivery, retry, and HTTP invariants',
                byCheckpoint.get('eventsOutcome'),
                expected,
            ) ?? pass
        )
    },
    calibrations: [
        {
            name: 'rejects allowing destination fault to answer 204',
            law: 'eventsPlugin and relayEvents uphold validation, delivery, retry, and HTTP invariants',
            history: { constructed: 'streaming-oversized-body' },
            corrupt: (trace) =>
                trace.map((obs) => {
                    if (
                        obs.checkpoint === 'eventsOutcome' &&
                        typeof obs.value === 'object' &&
                        obs.value !== null &&
                        'value' in obs.value &&
                        typeof obs.value.value === 'object' &&
                        obs.value.value !== null
                    ) {
                        return {
                            ...obs,
                            value: { ok: true, value: { ...obs.value.value, relayOutcome: 204 } },
                        }
                    }
                    return obs
                }),
        },
        {
            name: 'rejects leaking secret input into validation error',
            law: 'eventsPlugin and relayEvents uphold validation, delivery, retry, and HTTP invariants',
            history: { constructed: 'batch-and-retry-with-aggregate-and-trace-fallback' },
            corrupt: (trace) =>
                trace.map((obs) => {
                    if (
                        obs.checkpoint === 'eventsOutcome' &&
                        typeof obs.value === 'object' &&
                        obs.value !== null &&
                        'value' in obs.value &&
                        typeof obs.value.value === 'object' &&
                        obs.value.value !== null &&
                        'validationHardening' in obs.value.value &&
                        typeof obs.value.value.validationHardening === 'object' &&
                        obs.value.value.validationHardening !== null
                    ) {
                        return {
                            ...obs,
                            value: {
                                ok: true,
                                value: {
                                    ...obs.value.value,
                                    validationHardening: {
                                        ...obs.value.value.validationHardening,
                                        secretRedacted: false,
                                    },
                                },
                            },
                        }
                    }
                    return obs
                }),
        },
    ],
})
