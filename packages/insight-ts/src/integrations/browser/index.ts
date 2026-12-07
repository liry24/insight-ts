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

const browserError = (code: BrowserInsightError['code'], message: string): BrowserInsightError =>
    Object.assign(new Error(message), {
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
    reason: 'event-too-large' | 'queue-overflow' | 'send'
    /** Delivery retries before the failure. */
    retries: number
}

/** The options of `createBrowserInsight`. */
export interface BrowserInsightOptions {
    /** The same-origin relay URL. Defaults to `/api/_insight/events`. */
    endpoint?: string
    fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    /** How long events wait to be batched. Defaults to 50 ms. */
    flushIntervalMs?: number
    /** The largest request body. Defaults to 64 KiB, the relay's limit. */
    maxBatchBytes?: number
    /** The most events per request, up to 100. Defaults to 20. */
    maxBatchSize?: number
    /** The most queued events; more are dropped. Defaults to 1000. */
    maxQueueSize?: number
    /** Retries of a failed request, up to 5. Defaults to 2. */
    maxRetries?: number
    /** Called for dropped events. Exceptions it throws are ignored. */
    onError?(error: unknown, context: BrowserInsightErrorContext): void
    /** The first retry delay; later retries double it. Defaults to 100 ms. */
    retryDelayMs?: number
}

/** The browser client `createBrowserInsight` returns. */
export interface BrowserInsight<Events extends object> {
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
const defaultFlushIntervalMs = 50
const defaultMaxBatchBytes = 64 * 1024
const defaultMaxBatchSize = 20
const defaultMaxQueueSize = 1000
const defaultMaxRetries = 2
const defaultRetryDelayMs = 100
const envelopeBytes = 13

/**
 * Batch browser events to the same-origin relay that `relayEvents` serves. Batches flush after
 * `flushIntervalMs`, when full, and on `pagehide`.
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
        options.maxBatchBytes ?? defaultMaxBatchBytes,
        'maxBatchBytes',
        envelopeBytes + 2,
    )
    const maxBatchSize = integer(
        options.maxBatchSize ?? defaultMaxBatchSize,
        'maxBatchSize',
        1,
        100,
    )
    const maxQueueSize = integer(options.maxQueueSize ?? defaultMaxQueueSize, 'maxQueueSize', 1)
    const maxRetries = integer(options.maxRetries ?? defaultMaxRetries, 'maxRetries', 0, 5)
    const retryDelayMs = integer(options.retryDelayMs ?? defaultRetryDelayMs, 'retryDelayMs', 0)
    const send = options.fetch ?? globalThis.fetch
    const encoder = new TextEncoder()
    const queue: QueuedEvent[] = []
    let flushing: Promise<void> | undefined
    let head = 0
    let queuedBytes = 0
    let timer: ReturnType<typeof setTimeout> | undefined

    const activeCount = () => queue.length - head

    const report = (error: unknown, context: BrowserInsightErrorContext): void => {
        try {
            options.onError?.(error, context)
        } catch {}
    }

    const advance = (count: number): void => {
        for (let index = head; index < head + count; index += 1) queuedBytes -= queue[index]!.bytes
        head += count
        if (head === queue.length) {
            queue.length = 0
            head = 0
            queuedBytes = 0
        } else if (head >= 64 && head * 2 >= queue.length) {
            queue.splice(0, head)
            head = 0
        }
    }

    const nextBatch = (): { body: string; count: number } => {
        const events: string[] = []
        let bytes = envelopeBytes
        for (let index = head; index < queue.length && events.length < maxBatchSize; index += 1) {
            const event = queue[index]!
            const nextBytes = bytes + event.bytes + (events.length > 0 ? 1 : 0)
            if (events.length > 0 && nextBytes > maxBatchBytes) break
            events.push(event.json)
            bytes = nextBytes
        }
        return { body: `{"events":[${events.join(',')}]}`, count: events.length }
    }

    const deliver = async (body: string): Promise<{ error?: unknown; retries: number }> => {
        for (let retries = 0; retries <= maxRetries; retries += 1) {
            let error: unknown
            let retryable = true
            try {
                // Delivery retries are intentionally serialized.
                // oxlint-disable-next-line no-await-in-loop
                const response = await send(endpoint, {
                    body,
                    credentials: 'same-origin',
                    headers: { 'content-type': 'application/json' },
                    keepalive: true,
                    method: 'POST',
                })
                if (response.ok) return { retries }
                error = new Error(`Insight relay responded with ${response.status}`)
                retryable =
                    response.status === 408 || response.status === 429 || response.status >= 500
            } catch (caught) {
                error = caught ?? new Error('Insight relay delivery failed')
            }
            if (!retryable || retries === maxRetries) return { error, retries }
            // oxlint-disable-next-line no-await-in-loop
            await delay(Math.min(retryDelayMs * 2 ** retries, 30_000))
        }
        throw new Error('Unreachable retry termination')
    }

    const flush = (): Promise<void> => {
        if (timer) {
            clearTimeout(timer)
            timer = undefined
        }
        if (flushing) return flushing

        flushing = (async () => {
            let firstError: unknown
            while (activeCount() > 0) {
                const batch = nextBatch()
                // Batches and retries are serialized to preserve enqueue order.
                // oxlint-disable-next-line no-await-in-loop
                const result = await deliver(batch.body)
                advance(batch.count)
                if (result.error !== undefined) {
                    firstError ??= result.error
                    report(result.error, {
                        dropped: batch.count,
                        reason: 'send',
                        retries: result.retries,
                    })
                }
            }
            if (firstError !== undefined) throw firstError
        })().finally(() => {
            flushing = undefined
        })

        return flushing
    }

    const scheduleFlush = (): void => {
        if (timer || flushing) return
        timer = setTimeout(() => {
            timer = undefined
            void flush().catch(() => {})
        }, flushIntervalMs)
    }

    const flushNow = (): void => {
        if (timer) {
            clearTimeout(timer)
            timer = undefined
        }
        void flush().catch(() => {})
    }

    if (typeof globalThis.addEventListener === 'function') {
        globalThis.addEventListener('pagehide', flushNow)
    }

    return {
        flush,
        track(name, ...[properties]) {
            const json = JSON.stringify({ name, properties: properties ?? {} })
            const bytes = encoder.encode(json).byteLength
            if (bytes + envelopeBytes > maxBatchBytes) {
                report(browserError('INSIGHT_E3001', 'Insight event exceeds maxBatchBytes'), {
                    dropped: 1,
                    reason: 'event-too-large',
                    retries: 0,
                })
                return
            }
            if (activeCount() >= maxQueueSize) {
                report(browserError('INSIGHT_E3001', 'Insight event queue is full'), {
                    dropped: 1,
                    reason: 'queue-overflow',
                    retries: 0,
                })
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

const resolveSameOriginEndpoint = (endpoint: string): string => {
    if (typeof location === 'undefined') return endpoint

    const url = new URL(endpoint, location.origin)
    if (url.origin !== location.origin)
        throw invalidConfiguration('Insight relay must be same-origin')
    return url.href
}
