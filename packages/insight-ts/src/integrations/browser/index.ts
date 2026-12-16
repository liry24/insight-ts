/**
 * The browser client for `relayEvents`. It imports nothing from the server SDK, so it adds no
 * dependency to client bundles.
 */

/** Event names mapped to their properties. `EventInputs<typeof events>` from `insight-ts/events` derives it. */
export type InsightEventMap = Record<string, Record<string, unknown>>

/** An error of the browser client. `code` matches the server diagnostics catalog. */
export interface BrowserInsightError extends Error {
    readonly code: 'INSIGHT_C1002' | 'INSIGHT_E3001'
    /** The code's entry on the error reference page. */
    readonly docs: string
}

const browserError = (
    code: BrowserInsightError['code'],
    message: string,
    cause?: unknown,
): BrowserInsightError =>
    Object.assign(new Error(message, cause === undefined ? undefined : { cause }), {
        code,
        docs: `https://insight.liria.me/errors#${code.toLowerCase()}`,
        name: code,
    })

const invalidConfiguration = (message: string): BrowserInsightError =>
    browserError('INSIGHT_C1002', message)

/** What `onError` receives beside the error: why events were dropped and how many. */
export interface BrowserInsightErrorContext {
    /** Events the failure discarded. */
    dropped: number
    /**
     * `invalid-event` when the properties cannot be serialized as JSON, such as a cycle or a
     * `BigInt`; `queue-overflow` when `maxQueueSize` or `maxQueueBytes` is reached.
     */
    reason: 'event-too-large' | 'invalid-event' | 'queue-overflow' | 'send'
    /** Delivery retries before the failure. */
    retries: number
}

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

/** The options of `createBrowserInsight`. */
export interface BrowserInsightOptions {
    /** The same-origin relay URL. Defaults to `/api/_insight/events`. */
    endpoint?: string
    fetch?: Fetch
    /** How long events wait to be batched. Defaults to 500 ms. */
    flushIntervalMs?: number
    /**
     * The largest request body, up to and by default 64 KiB: the relay's limit, and what a browser
     * lets a page send as it closes.
     */
    maxBatchBytes?: number
    /** The most events per request, up to 100. Defaults to 20. */
    maxBatchSize?: number
    /** The most bytes of queued events; more are dropped. Defaults to 4 MiB. */
    maxQueueBytes?: number
    /** The most queued events; more are dropped. Defaults to 1000. */
    maxQueueSize?: number
    /** Retries of a failed request, up to 5. Defaults to 2. */
    maxRetries?: number
    /** Called for dropped events. Exceptions it throws are ignored. */
    onError?(error: unknown, context: BrowserInsightErrorContext): void
    /** The first retry delay, jittered; later retries double it. Defaults to 100 ms. */
    retryDelayMs?: number
}

/** The browser client `createBrowserInsight` returns. */
export interface BrowserInsight<Events extends object> {
    /**
     * Stop the flush timer and the page listeners, as a component that created the client unmounts.
     * Queued events stay queued for `flush`.
     */
    dispose(): void
    /** Send every queued event now. It rejects with the first delivery failure. */
    flush(): Promise<void>
    /** Queue an event for the relay. Failures go to `onError`; `track` never throws. */
    track<Name extends Extract<keyof Events, string>>(
        name: Name,
        ...properties: TrackArguments<Events[Name]>
    ): void
}

type TrackArguments<Properties> =
    Record<never, never> extends Properties ? [properties?: Properties] : [properties: Properties]

interface QueuedEvent {
    bytes: number
    json: string
}

const defaultEndpoint = '/api/_insight/events'
const defaultFlushIntervalMs = 500
/** The relay's body limit, and the keepalive budget browsers give a closing page. */
const maximumBatchBytes = 64 * 1024
const defaultMaxBatchSize = 20
const defaultMaxQueueBytes = 4 * 1024 * 1024
const defaultMaxQueueSize = 1000
const defaultMaxRetries = 2
const defaultRetryDelayMs = 100
/** `{"events":[]}` */
const envelopeBytes = 13

/**
 * Batch browser events to the same-origin relay that `relayEvents` serves. Batches flush after
 * `flushIntervalMs` and when full. When the page is hidden or closed, every queued batch is sent
 * at once with `keepalive`, without waiting for retries.
 */
export const createBrowserInsight = <Events extends object = InsightEventMap>(
    options: BrowserInsightOptions = {},
): BrowserInsight<Events> => {
    const endpoint = resolveSameOriginEndpoint(options.endpoint ?? defaultEndpoint)
    const flushIntervalMs = integer(
        options.flushIntervalMs ?? defaultFlushIntervalMs,
        'flushIntervalMs',
        1,
    )
    const maxBatchBytes = integer(
        options.maxBatchBytes ?? maximumBatchBytes,
        'maxBatchBytes',
        envelopeBytes + 2,
        maximumBatchBytes,
    )
    const maxBatchSize = integer(
        options.maxBatchSize ?? defaultMaxBatchSize,
        'maxBatchSize',
        1,
        100,
    )
    const maxQueueBytes = integer(options.maxQueueBytes ?? defaultMaxQueueBytes, 'maxQueueBytes', 1)
    const maxQueueSize = integer(options.maxQueueSize ?? defaultMaxQueueSize, 'maxQueueSize', 1)
    const maxRetries = integer(options.maxRetries ?? defaultMaxRetries, 'maxRetries', 0, 5)
    const retryDelayMs = integer(options.retryDelayMs ?? defaultRetryDelayMs, 'retryDelayMs', 0)
    // `fetch` called detached from `globalThis` throws "Illegal invocation" in some browsers.
    const send: Fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
    // Sent slots are cleared so their payloads can be collected before the queue compacts.
    const queue: (QueuedEvent | undefined)[] = []
    let flushing: Promise<void> | undefined
    let head = 0
    let queuedBytes = 0
    /** The batch being delivered still counts against the queue limits until it settles. */
    let sending = { bytes: 0, count: 0 }
    let timer: ReturnType<typeof setTimeout> | undefined

    const activeCount = () => queue.length - head

    const report = (error: unknown, context: BrowserInsightErrorContext): void => {
        try {
            options.onError?.(error, context)
        } catch {}
    }

    const drop = (
        error: unknown,
        reason: BrowserInsightErrorContext['reason'],
        dropped = 1,
        retries = 0,
    ): void => report(error, { dropped, reason, retries })

    const clearTimer = (): void => {
        if (timer === undefined) return
        clearTimeout(timer)
        timer = undefined
    }

    /** Take the next batch out of the queue. */
    const takeBatch = (): { body: string; bytes: number; count: number } => {
        const events: string[] = []
        let bytes = envelopeBytes
        let eventBytes = 0
        for (let index = head; index < queue.length && events.length < maxBatchSize; index += 1) {
            const event = queue[index]!
            const nextBytes = bytes + event.bytes + (events.length > 0 ? 1 : 0)
            if (events.length > 0 && nextBytes > maxBatchBytes) break
            events.push(event.json)
            bytes = nextBytes
            eventBytes += event.bytes
            queue[index] = undefined
        }
        queuedBytes -= eventBytes
        head += events.length
        if (head === queue.length) {
            queue.length = 0
            head = 0
            queuedBytes = 0
        } else if (head >= 64 && head * 2 >= queue.length) {
            queue.splice(0, head)
            head = 0
        }
        return { body: `{"events":[${events.join(',')}]}`, bytes: eventBytes, count: events.length }
    }

    const post = (body: string, keepalive: boolean): Promise<Response> =>
        send(endpoint, {
            body,
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            keepalive,
            method: 'POST',
        })

    const deliver = async (body: string): Promise<{ error?: unknown; retries: number }> => {
        let error: unknown
        for (let retries = 0; retries <= maxRetries; retries += 1) {
            let retryable = true
            try {
                // Delivery retries are intentionally serialized.
                // oxlint-disable-next-line no-await-in-loop
                const response = await post(body, false)
                if (response.ok) return { retries }
                response.body?.cancel().catch(() => undefined)
                error = new Error(`Insight relay responded with ${response.status}`)
                retryable =
                    response.status === 408 || response.status === 429 || response.status >= 500
            } catch (caught) {
                error = caught ?? new Error('Insight relay delivery failed')
            }
            if (!retryable || retries === maxRetries) return { error, retries }
            // Jitter keeps clients that failed together from retrying together.
            const backoff = Math.min(retryDelayMs * 2 ** retries, 30_000) * (0.5 + Math.random())
            // oxlint-disable-next-line no-await-in-loop
            await delay(backoff)
        }
        return { error, retries: maxRetries }
    }

    const flush = (): Promise<void> => {
        clearTimer()
        if (flushing) return flushing
        if (activeCount() === 0) return Promise.resolve()
        flushing = (async () => {
            let firstError: unknown
            try {
                while (activeCount() > 0) {
                    const batch = takeBatch()
                    sending = batch
                    // Batches and retries are serialized to preserve enqueue order.
                    // oxlint-disable-next-line no-await-in-loop
                    const result = await deliver(batch.body)
                    sending = { bytes: 0, count: 0 }
                    if (result.error !== undefined) {
                        firstError ??= result.error
                        drop(result.error, 'send', batch.count, result.retries)
                    }
                }
            } finally {
                // Cleared before the promise settles, so an event tracked now schedules a flush.
                flushing = undefined
                sending = { bytes: 0, count: 0 }
                if (activeCount() > 0) scheduleFlush()
            }
            if (firstError !== undefined) throw firstError
        })()
        return flushing
    }

    let disposed = false

    const scheduleFlush = (): void => {
        if (disposed || timer || flushing) return
        timer = setTimeout(() => {
            timer = undefined
            void flush().catch(() => {})
        }, flushIntervalMs)
    }

    const flushNow = (): void => {
        void flush().catch(() => {})
    }

    /** The page may not come back: send everything now, respecting the 64 KiB keepalive budget. */
    const flushOnExit = (): void => {
        clearTimer()
        let keepaliveBudget = maximumBatchBytes
        while (activeCount() > 0) {
            const batch = takeBatch()
            const bytes = utf8Length(batch.body)
            const keepalive = bytes <= keepaliveBudget
            if (keepalive) keepaliveBudget -= bytes
            let request: Promise<Response>
            try {
                request = post(batch.body, keepalive)
            } catch (error) {
                drop(error, 'send', batch.count)
                continue
            }
            request.then(
                (response) => {
                    if (response.ok) return
                    response.body?.cancel().catch(() => undefined)
                    drop(
                        new Error(`Insight relay responded with ${response.status}`),
                        'send',
                        batch.count,
                    )
                },
                (error: unknown) => drop(error, 'send', batch.count),
            )
        }
    }

    const onVisibilityChange = (): void => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') flushOnExit()
    }

    const listeningPagehide = typeof globalThis.addEventListener === 'function'
    const visibilityTarget =
        typeof document !== 'undefined' && typeof document.addEventListener === 'function'
            ? document
            : listeningPagehide
              ? globalThis
              : undefined
    if (listeningPagehide) globalThis.addEventListener('pagehide', flushOnExit)
    visibilityTarget?.addEventListener('visibilitychange', onVisibilityChange)

    return {
        dispose() {
            disposed = true
            clearTimer()
            if (listeningPagehide) globalThis.removeEventListener('pagehide', flushOnExit)
            visibilityTarget?.removeEventListener('visibilitychange', onVisibilityChange)
        },
        flush,
        track(name, ...[properties]) {
            let json: string
            try {
                json = JSON.stringify(properties === undefined ? { name } : { name, properties })
            } catch (error) {
                drop(
                    browserError('INSIGHT_E3001', 'Insight event properties are not JSON', error),
                    'invalid-event',
                )
                return
            }
            const bytes = utf8Length(json)
            if (bytes + envelopeBytes > maxBatchBytes) {
                drop(
                    browserError('INSIGHT_E3001', 'Insight event exceeds maxBatchBytes'),
                    'event-too-large',
                )
                return
            }
            if (
                activeCount() + sending.count >= maxQueueSize ||
                queuedBytes + sending.bytes + bytes > maxQueueBytes
            ) {
                drop(browserError('INSIGHT_E3001', 'Insight event queue is full'), 'queue-overflow')
                return
            }
            queue.push({ bytes, json })
            queuedBytes += bytes
            if (
                activeCount() >= maxBatchSize ||
                queuedBytes + envelopeBytes + activeCount() - 1 >= maxBatchBytes
            ) {
                flushNow()
            } else scheduleFlush()
        },
    }
}

const delay = (milliseconds: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, milliseconds))

const integer = (
    value: number,
    name: string,
    minimum: number,
    maximum = Number.MAX_SAFE_INTEGER,
) => {
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
        throw invalidConfiguration(`${name} must be an integer between ${minimum} and ${maximum}`)
    }
    return value
}

const resolveSameOriginEndpoint = (endpoint: unknown): string => {
    if (typeof endpoint !== 'string' || endpoint.length === 0) {
        throw invalidConfiguration('Insight relay endpoint must be a non-empty string')
    }
    if (typeof location === 'undefined') return endpoint
    let url: URL
    try {
        url = new URL(endpoint, location.origin)
    } catch {
        throw invalidConfiguration('Insight relay endpoint is not a valid URL')
    }
    if (url.origin !== location.origin)
        throw invalidConfiguration('Insight relay must be same-origin')
    return url.href
}

/**
 * The UTF-8 byte length of `value` without encoding it. Lone surrogates count as the 3-byte
 * replacement character, as `TextEncoder` encodes them.
 */
const utf8Length = (value: string): number => {
    let bytes = value.length
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index)
        if (code < 0x80) continue
        if (code < 0x800) bytes += 1
        else if (code >= 0xd800 && code <= 0xdbff) {
            const next = value.charCodeAt(index + 1)
            // A surrogate pair is 2 UTF-16 units and 4 UTF-8 bytes.
            if (next >= 0xdc00 && next <= 0xdfff) index += 1
            bytes += 2
        } else bytes += 2
    }
    return bytes
}
