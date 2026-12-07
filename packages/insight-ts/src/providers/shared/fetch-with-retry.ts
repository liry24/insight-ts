/* eslint-disable no-await-in-loop -- retries must wait for each response and delay sequentially */

import { networkError, retryableStatuses } from '../../core/errors.ts'

const maxRetryDelay = 30_000

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

interface FetchRetryOptions {
    now?: () => number
    /** The Provider id a network failure's `ProviderError` names. */
    provider?: string
    random?: () => number
    retries?: number
    sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>
}

export const fetchWithRetry = async (
    fetcher: Fetch,
    input: RequestInfo | URL,
    init?: RequestInit,
    options: FetchRetryOptions = {},
): Promise<Response> => {
    const retries = options.retries ?? 2
    const sleep = options.sleep ?? abortableSleep
    const signal = init?.signal ?? undefined

    for (let attempt = 0; ; attempt += 1) {
        signal?.throwIfAborted()
        let response: Response
        try {
            response = await fetcher(input, init)
        } catch (error) {
            signal?.throwIfAborted()
            // Fetch uses TypeError for network failures. Application exceptions are not transient.
            if (!(error instanceof TypeError)) throw error
            if (attempt >= retries) throw networkError(options.provider ?? 'provider', error)
            const delay = retryDelay(undefined, attempt, options)
            await (signal ? sleep(delay, signal) : sleep(delay))
            continue
        }
        if (!retryableStatuses.has(response.status) || attempt >= retries) return response

        await response.body?.cancel()
        const delay = retryDelay(response, attempt, options)
        await (signal ? sleep(delay, signal) : sleep(delay))
    }
}

const retryDelay = (
    response: Response | undefined,
    attempt: number,
    options: FetchRetryOptions,
): number => {
    const retryAfter = response?.headers.get('retry-after')
    if (retryAfter !== undefined && retryAfter !== null) {
        const seconds = Number(retryAfter)
        if (Number.isFinite(seconds) && seconds >= 0) return boundedDelay(seconds * 1000)

        const timestamp = Date.parse(retryAfter)
        if (Number.isFinite(timestamp)) {
            // A Retry-After date is a real wait, so it is measured against the wall clock.
            // oxlint-disable-next-line no-restricted-properties
            const now = options.now?.() ?? Date.now()
            return boundedDelay(Math.max(0, timestamp - now))
        }
    }
    return boundedDelay(250 * 2 ** attempt * (0.5 + (options.random?.() ?? Math.random())))
}

const boundedDelay = (milliseconds: number): number => Math.min(milliseconds, maxRetryDelay)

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
