import { invalidConfiguration, networkError, ProviderError } from '../../core/errors.ts'
import { fetchWithRetry, type Fetch } from './fetch-with-retry.ts'

export type { Fetch } from './fetch-with-retry.ts'

const maximumMessage = 512
/** Visible ASCII only: a token with a line break or control character would forge headers. */
const tokenPattern = /^[\x21-\x7E]+$/

/** A response body that does not match what the Provider documents. */
export const malformed = (provider: string, message: string): ProviderError =>
    new ProviderError(provider, message, { status: 502 })

/** An upstream error message, trimmed so a huge or hostile body cannot flood logs. */
export const upstreamMessage = (message: string): string =>
    message.length > maximumMessage ? `${message.slice(0, maximumMessage - 1)}…` : message

/** Reject a bearer token that could not be sent safely, without echoing it. */
export const checkToken = (token: string, product: string): string => {
    if (!tokenPattern.test(token)) {
        throw invalidConfiguration(`${product} token contains spaces or control characters`)
    }
    return token
}

/**
 * Read a JSON body. An error response without one, such as an HTML error page or an empty body,
 * reads as `undefined`, so the caller's error keeps the status.
 */
export const readJson = async (
    response: Response,
    provider: string,
    product: string,
    signal?: AbortSignal,
): Promise<unknown> => {
    try {
        return await response.json()
    } catch (cause) {
        signal?.throwIfAborted()
        if (!(cause instanceof SyntaxError)) throw networkError(provider, cause)
        if (!response.ok) return undefined
        throw new ProviderError(provider, `${product} returned invalid JSON`, {
            cause,
            status: response.status,
        })
    }
}

/** POST with a bearer token and read the JSON answer. Object bodies are sent as JSON. */
export const postRequest = async (
    fetcher: Fetch,
    url: string,
    options: {
        body: object | string
        product: string
        provider: string
        signal?: AbortSignal | undefined
        token: string
    },
): Promise<{ payload: unknown; response: Response }> => {
    const { body } = options
    const headers: Record<string, string> = {
        accept: 'application/json',
        authorization: `Bearer ${options.token}`,
    }
    if (typeof body !== 'string') headers['content-type'] = 'application/json'
    const init: RequestInit = {
        body: typeof body === 'string' ? body : JSON.stringify(body),
        headers,
        method: 'POST',
    }
    if (options.signal) init.signal = options.signal
    const response = await fetchWithRetry(fetcher, url, init, { provider: options.provider })
    return {
        payload: await readJson(response, options.provider, options.product, options.signal),
        response,
    }
}
