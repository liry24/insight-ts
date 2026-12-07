import {
    missingConfiguration,
    ProviderError,
    unsupported,
    type InsightError,
} from '../../core/errors.ts'
import type { MetricAdapterOutput, NormalizedMetricQuery, QueryQuality } from '../../core/schema.ts'
import { isRecord } from '../../core/shared.ts'
import { parseTimestamp } from '../../core/time.ts'
import {
    checkToken,
    malformed as providerMalformed,
    upstreamMessage,
    type Fetch,
} from '../shared/http.ts'

export interface CloudflareCredentials {
    /** The Cloudflare account id. It may be set later, such as from runtime config. */
    accountId?: string
    /** An API token with Analytics Read access. It is read on each request. */
    apiToken?: string
    /** A custom `fetch`, such as for tests or proxies. */
    fetch?: Fetch
}

/** The credentials one request uses, read when it starts. */
export interface Credentials {
    accountId: string
    apiToken: string
    /** Requests batch only with requests that use the same account and token. */
    key: string
}

const api = 'https://api.cloudflare.com/client/v4'
export const graphqlEndpoint = `${api}/graphql`
export const accountEndpoint = (accountId: string, path: string): string =>
    `${api}/accounts/${encodeURIComponent(accountId)}/${path}`

/**
 * Credentials are read per request, so a missing secret fails the query, not the app, and a
 * changed secret applies to the next query.
 */
export const requireCredentials = (
    options: CloudflareCredentials,
    product: string,
): Credentials => {
    const { accountId, apiToken } = options
    if (!accountId || !apiToken) {
        throw missingConfiguration(`Cloudflare ${product} credentials are missing`)
    }
    checkToken(apiToken, `Cloudflare ${product} API`)
    return { accountId, apiToken, key: `${accountId}\0${tokenId(apiToken)}` }
}

/** A 64-bit FNV-1a digest that tells tokens apart without keeping them in batch keys. */
const tokenId = (token: string): string => {
    let low = 0x84222325
    let high = 0xcbf29ce4
    for (let index = 0; index < token.length; index += 1) {
        low = (low ^ token.charCodeAt(index)) >>> 0
        // Multiply by the prime 2^40 + 0x1b3 in 32-bit halves: `low << 40` adds `low << 8` to `high`.
        const product = low * 0x1b3
        high = (Math.imul(high, 0x1b3) + Math.floor(product / 0x1_0000_0000) + (low << 8)) >>> 0
        low = product >>> 0
    }
    return `${high.toString(16)}${low.toString(16).padStart(8, '0')}`
}

/** `validate()` diagnostics: missing credentials are reported without I/O. */
export const credentialDiagnostics = (
    options: CloudflareCredentials,
    product: string,
): InsightError[] => {
    const missing: string[] = []
    if (!options.accountId) missing.push('accountId')
    if (!options.apiToken) missing.push('apiToken')
    return missing.length === 0
        ? []
        : [missingConfiguration(`Cloudflare ${product} needs ${missing.join(' and ')}`)]
}

export const malformed = (message: string): ProviderError =>
    providerMalformed('cloudflare', message)

export interface GraphQLErrorShape {
    code?: number | string
    message?: string
    path?: readonly (number | string)[]
}

export const apiError = (
    payload: unknown,
    status: number,
    fallback: string,
    errors = graphqlErrors(payload),
): ProviderError => {
    const first = errors[0]
    const response = isRecord(payload) ? payload : undefined
    const message =
        first?.message ??
        (typeof response?.message === 'string' ? response.message : undefined) ??
        `${fallback} (${status})`
    const options: ConstructorParameters<typeof ProviderError>[2] = { status }
    if (first?.code !== undefined) options.providerCode = first.code
    return new ProviderError('cloudflare', upstreamMessage(message), options)
}

const isCode = (value: unknown): value is number | string =>
    typeof value === 'string' || typeof value === 'number'

/** GraphQL `errors`. `code` prefers `extensions.code`. */
export const graphqlErrors = (payload: unknown): GraphQLErrorShape[] => {
    const errors = isRecord(payload) ? payload.errors : undefined
    if (!Array.isArray(errors)) return []
    return errors.map((error) => {
        const shape: GraphQLErrorShape = {}
        if (!isRecord(error)) return shape
        const code = isRecord(error.extensions) ? error.extensions.code : undefined
        if (isCode(code)) shape.code = code
        else if (isCode(error.code)) shape.code = error.code
        if (typeof error.message === 'string') shape.message = upstreamMessage(error.message)
        if (Array.isArray(error.path) && error.path.every(isCode)) shape.path = error.path
        return shape
    })
}

/** An `INSIGHT_W6007` warning for an error the Provider returned beside partial data. */
export const partialError = (
    product: string,
    error: GraphQLErrorShape,
): { code: 'INSIGHT_W6007'; message: string } => ({
    code: 'INSIGHT_W6007',
    message: `Cloudflare ${product} error${error.code === undefined ? '' : ` (${error.code})`}: ${error.message ?? 'no message'}`,
})

export const number = (value: unknown): number | null => {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value)
        if (Number.isFinite(parsed)) return parsed
    }
    return null
}

export const text = (value: unknown): string => {
    if (typeof value === 'string') return value
    if (typeof value === 'number' || typeof value === 'boolean') return String(value)
    return ''
}

/** Cloudflare returns `YYYY-MM-DD`, `YYYY-MM-DD HH:MM:SS`, or RFC 3339 times, all in UTC. */
export const utcTime = (value: unknown): number => {
    const raw = text(value)
    const candidate = /^\d{4}-\d{2}-\d{2}$/.test(raw)
        ? `${raw}T00:00:00Z`
        : /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
          ? `${raw.replace(' ', 'T')}Z`
          : raw
    const time = parseTimestamp(candidate)
    if (time === undefined)
        throw malformed(`Cloudflare returned an invalid time: ${raw.slice(0, 64)}`)
    return time
}

export const utcTimestamp = (value: unknown): string => new Date(utcTime(value)).toISOString()

/**
 * Add sampling to quality: sampled results are estimates and carry an `INSIGHT_W6001` warning
 * before any other warning.
 */
export const withSampling = (interval: number, quality: QueryQuality = {}): QueryQuality => {
    if (interval <= 1) return quality
    return {
        ...quality,
        approximate: true,
        sampled: true,
        sampleRate: 1 / interval,
        warnings: [
            {
                code: 'INSIGHT_W6001',
                message: `Cloudflare sampled one in ${Math.round(interval)} events; values are estimates`,
            },
            ...(quality.warnings ?? []),
        ],
    }
}

/** The native grouping of a rows request: `time` first when the query has a grain. */
export const rowDimensions = (query: NormalizedMetricQuery): readonly string[] => {
    if (!query.include.rows) return []
    return query.grain === undefined ? query.dimensions : ['time', ...query.dimensions]
}

export const reportMeta = (
    query: NormalizedMetricQuery,
    quality: QueryQuality,
): Pick<MetricAdapterOutput, 'meta' | 'quality'> => {
    const temporal: NonNullable<NonNullable<MetricAdapterOutput['meta']>['temporal']> = {
        bucketTimezone: query.timezone,
        sourceTimezone: 'UTC',
    }
    if (query.include.rows && query.grain !== undefined) temporal.grain = query.grain
    const output: Pick<MetricAdapterOutput, 'meta' | 'quality'> = { meta: { temporal } }
    if (Object.keys(quality).length > 0) output.quality = quality
    return output
}

export const requireUtc = (query: NormalizedMetricQuery, product: string): void => {
    if (query.timezone !== 'UTC')
        throw unsupported(`Cloudflare ${product} supports UTC buckets only`)
}

export const captureResult = <T>(operation: () => T): PromiseSettledResult<T> => {
    try {
        return { status: 'fulfilled', value: operation() }
    } catch (reason) {
        return { reason, status: 'rejected' }
    }
}

interface BatchInput {
    batchKey: string
}

interface BatchEntry<TInput, TOutput> {
    aborted: () => void
    active: boolean
    group?: BatchGroup<TInput, TOutput>
    input: TInput
    reject: (reason?: unknown) => void
    resolve: (value: TOutput) => void
    signal?: AbortSignal
}

interface BatchGroup<TInput, TOutput> {
    controller: AbortController
    entries: Set<BatchEntry<TInput, TOutput>>
}

const maximumBatch = 8

/**
 * Coalesce requests made in the same microtask that share a `batchKey` into one Cloudflare
 * request. A batch aborts only when every caller in it aborts.
 */
export const createBatcher = <TInput extends BatchInput, TOutput>(
    execute: (
        inputs: readonly TInput[],
        signal?: AbortSignal,
    ) => Promise<readonly PromiseSettledResult<TOutput>[]>,
): ((input: TInput, signal?: AbortSignal) => Promise<TOutput>) => {
    let queue: BatchEntry<TInput, TOutput>[] = []
    let flushQueued = false

    const settle = (entry: BatchEntry<TInput, TOutput>, result: PromiseSettledResult<TOutput>) => {
        if (!entry.active) return
        entry.active = false
        entry.signal?.removeEventListener('abort', entry.aborted)
        entry.group?.entries.delete(entry)
        if (result.status === 'fulfilled') entry.resolve(result.value)
        else entry.reject(result.reason)
    }

    const run = async (entries: BatchEntry<TInput, TOutput>[]) => {
        // One caller passes its own signal; a batch aborts when all of its callers have.
        let signal = entries[0]!.signal
        if (entries.length > 1) {
            const group: BatchGroup<TInput, TOutput> = {
                controller: new AbortController(),
                entries: new Set(entries),
            }
            for (const entry of entries) entry.group = group
            signal = group.controller.signal
        }
        try {
            const results = await execute(
                entries.map(({ input }) => input),
                signal,
            )
            for (let index = 0; index < entries.length; index += 1) {
                settle(entries[index]!, results[index]!)
            }
        } catch (reason) {
            for (const entry of entries) settle(entry, { reason, status: 'rejected' })
        }
    }

    const flush = () => {
        flushQueued = false
        const groups = new Map<string, BatchEntry<TInput, TOutput>[]>()
        for (const entry of queue) {
            if (!entry.active) continue
            const entries = groups.get(entry.input.batchKey)
            if (entries) entries.push(entry)
            else groups.set(entry.input.batchKey, [entry])
        }
        queue = []
        for (const entries of groups.values()) {
            for (let index = 0; index < entries.length; index += maximumBatch) {
                void run(entries.slice(index, index + maximumBatch))
            }
        }
    }

    return (input, signal) => {
        if (signal?.aborted) return Promise.reject(signal.reason)
        return new Promise((resolve, reject) => {
            const entry: BatchEntry<TInput, TOutput> = {
                aborted: () => {
                    if (!entry.active) return
                    entry.active = false
                    entry.group?.entries.delete(entry)
                    reject(signal?.reason)
                    if (entry.group?.entries.size === 0) {
                        entry.group.controller.abort(signal?.reason)
                    }
                },
                active: true,
                input,
                reject,
                resolve,
            }
            if (signal) entry.signal = signal
            queue.push(entry)
            signal?.addEventListener('abort', entry.aborted, { once: true })
            if (!flushQueued) {
                flushQueued = true
                queueMicrotask(flush)
            }
        })
    }
}
