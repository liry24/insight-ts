/* eslint-disable no-await-in-loop -- retries must wait for each response and delay sequentially */

import { invalidConfiguration, networkError, retryableStatuses } from '../../core/errors.ts'

const maxRetryDelay = 30_000
const defaultRetries = 2
const maximumRetries = 10
/** How long one attempt may take before it counts as a network failure. */
const attemptTimeout = 30_000

export type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

interface FetchRetryOptions {
    now?: () => number
    /** The Provider id a network failure's `ProviderError` names. */
    provider?: string
    random?: () => number
    retries?: number
    sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>
    /** Milliseconds one attempt may take. Defaults to 30 seconds. */
    timeout?: number
}

/**
 * Fetch, retrying network failures and 429/5xx responses with backoff. A `Retry-After` longer than
 * the longest backoff returns the response instead of waiting for it.
 */
export const fetchWithRetry = async (
    fetcher: Fetch,
    input: RequestInfo | URL,
    init?: RequestInit,
    options: FetchRetryOptions = {},
): Promise<Response> => {
    const provider = options.provider ?? 'provider'
    checkRequest(input, init, provider)
    // A stream body is consumed by the first attempt, so it cannot be sent again.
    const replayable = !(
        typeof ReadableStream === 'function' && init?.body instanceof ReadableStream
    )
    const retries = replayable ? retryCount(options.retries) : 0
    const sleep = options.sleep ?? abortableSleep
    const signal = init?.signal ?? undefined
    const timeout = options.timeout ?? attemptTimeout

    for (let attempt = 0; ; attempt += 1) {
        signal?.throwIfAborted()
        const timer = AbortSignal.timeout(timeout)
        let response: Response
        try {
            response = await fetcher(input, {
                ...init,
                signal: signal ? AbortSignal.any([signal, timer]) : timer,
            })
        } catch (error) {
            signal?.throwIfAborted()
            // Fetch uses TypeError for network failures; an attempt timeout is one too.
            // Application exceptions are not transient.
            if (!(error instanceof TypeError) && !timer.aborted) throw error
            if (attempt >= retries) throw networkError(provider, error)
            await wait(sleep, backoff(attempt, options), signal)
            continue
        }
        if (!retryableStatuses.has(response.status) || attempt >= retries) return response
        const delay = retryDelay(response, attempt, options)
        // The Provider asked for a longer wait than a query should take.
        if (delay === undefined) return response
        await response.body?.cancel().catch(() => undefined)
        await wait(sleep, delay, signal)
    }
}

const retryCount = (value: unknown): number =>
    typeof value === 'number' && Number.isInteger(value) && value >= 0
        ? Math.min(value, maximumRetries)
        : defaultRetries

/** Fail before the first attempt for requests `fetch` would always reject. */
const checkRequest = (
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    provider: string,
) => {
    try {
        // Constructing them throws the TypeError `fetch` would throw on every attempt.
        // oxlint-disable-next-line no-new
        if (typeof input === 'string') new URL(input)
        // oxlint-disable-next-line no-new
        if (init?.headers !== undefined) new Headers(init.headers)
    } catch (cause) {
        throw invalidConfiguration(`The request to ${provider} has an invalid URL or header`, {
            cause,
        })
    }
}

const wait = (
    sleep: NonNullable<FetchRetryOptions['sleep']>,
    delay: number,
    signal: AbortSignal | undefined,
) => (signal ? sleep(delay, signal) : sleep(delay))

/** The backoff before the next attempt, or `undefined` when `Retry-After` asks for too long. */
const retryDelay = (
    response: Response,
    attempt: number,
    options: FetchRetryOptions,
): number | undefined => {
    const retryAfter = response.headers.get('retry-after')?.trim()
    if (retryAfter) {
        let delay: number | undefined
        if (/^\d+$/.test(retryAfter)) delay = Number(retryAfter) * 1000
        else if (/\bGMT$/i.test(retryAfter)) {
            const timestamp = Date.parse(retryAfter)
            if (Number.isFinite(timestamp)) delay = Math.max(0, timestamp - wallClock(options))
        }
        if (delay !== undefined) return delay > maxRetryDelay ? undefined : delay
    }
    return backoff(attempt, options)
}

/** A Retry-After date is a real wait, so it is measured against the wall clock. */
const wallClock = (options: FetchRetryOptions): number =>
    // oxlint-disable-next-line no-restricted-properties
    options.now?.() ?? Date.now()

/** Exponential backoff with jitter: 125–375 ms, then doubling, at most 30 seconds. */
const backoff = (attempt: number, options: FetchRetryOptions): number =>
    Math.min(250 * 2 ** attempt * (0.5 + (options.random?.() ?? Math.random())), maxRetryDelay)

const abortableSleep = (milliseconds: number, signal?: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
        signal?.throwIfAborted()
        const done = () => {
            signal?.removeEventListener('abort', aborted)
            resolve()
        }
        const timeout = setTimeout(done, milliseconds)
        const aborted = () => {
            clearTimeout(timeout)
            reject(signal?.reason)
        }
        signal?.addEventListener('abort', aborted, { once: true })
    })
