import {
    missingConfiguration,
    ProviderError,
    unsupported,
    type InsightError,
} from '../../core/errors.ts'
import type {
    DimensionValue,
    MetricAdapterOutput,
    NormalizedMetricQuery,
    QueryQuality,
} from '../../core/schema.ts'
import { isRecord } from '../../core/shared.ts'
import { parseTimestamp } from '../../core/time.ts'

export type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export interface CloudflareCredentials {
    /** The Cloudflare account id. It may be set later, such as from runtime config. */
    accountId?: string
    /** An API token with Analytics Read access. It is read on each request. */
    apiToken?: string
    /** A custom `fetch`, such as for tests or proxies. */
    fetch?: Fetch
}

const api = 'https://api.cloudflare.com/client/v4'
export const graphqlEndpoint = `${api}/graphql`
export const accountEndpoint = (accountId: string, path: string): string =>
    `${api}/accounts/${encodeURIComponent(accountId)}/${path}`

/** Credentials are checked per request, so a missing secret fails the query, not the app. */
export const requireCredentials = (
    options: CloudflareCredentials,
    product: string,
): { accountId: string; apiToken: string } => {
    if (!options.accountId || !options.apiToken) {
        throw missingConfiguration(`Cloudflare ${product} credentials are missing`)
    }
    return { accountId: options.accountId, apiToken: options.apiToken }
}

/** `validate()` diagnostics: missing credentials are reported without I/O. */
export const credentialDiagnostics = (
    options: CloudflareCredentials,
    product: string,
): InsightError[] =>
    options.accountId && options.apiToken
        ? []
        : [
              missingConfiguration(
                  `Cloudflare ${product} needs ${[
                      options.accountId ? '' : 'accountId',
                      options.apiToken ? '' : 'apiToken',
                  ]
                      .filter(Boolean)
                      .join(' and ')}`,
              ),
          ]

export const malformed = (message: string): ProviderError =>
    new ProviderError('cloudflare', message, { status: 502 })

export interface GraphQLErrorShape {
    code?: number | string
    extensions?: { code?: number | string }
    message?: string
    path?: readonly (number | string)[]
}

export const readJson = async (response: Response, product: string): Promise<unknown> => {
    try {
        return await response.json()
    } catch {
        throw new ProviderError('cloudflare', `${product} returned invalid JSON`, {
            status: response.status,
        })
    }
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
    const providerCode = first?.extensions?.code ?? first?.code
    return new ProviderError('cloudflare', message, {
        ...(providerCode === undefined ? {} : { providerCode }),
        status,
    })
}

export const graphqlErrors = (payload: unknown): GraphQLErrorShape[] => {
    const errors = isRecord(payload) ? payload.errors : undefined
    if (!Array.isArray(errors)) return []
    return errors.map((error) => {
        const item = isRecord(error) ? error : undefined
        const extensions = isRecord(item?.extensions) ? item.extensions : undefined
        return {
            ...(typeof item?.code === 'string' || typeof item?.code === 'number'
                ? { code: item.code }
                : {}),
            ...(typeof item?.message === 'string' ? { message: item.message } : {}),
            ...(Array.isArray(item?.path) &&
            item.path.every((part: unknown) => typeof part === 'string' || typeof part === 'number')
                ? { path: item.path }
                : {}),
            ...(typeof extensions?.code === 'string' || typeof extensions?.code === 'number'
                ? { extensions: { code: extensions.code } }
                : {}),
        }
    })
}

/** An `INSIGHT_W6007` warning for an error the Provider returned beside partial data. */
export const partialError = (
    product: string,
    error: GraphQLErrorShape,
): { code: 'INSIGHT_W6007'; message: string } => {
    const code = error.extensions?.code ?? error.code
    return {
        code: 'INSIGHT_W6007',
        message: `Cloudflare ${product} error${code === undefined ? '' : ` (${code})`}: ${error.message ?? 'no message'}`,
    }
}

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

export const dimensionValue = (value: unknown): DimensionValue =>
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
        ? value
        : null

/** Cloudflare returns `YYYY-MM-DD`, `YYYY-MM-DD HH:MM:SS`, or RFC 3339 times, all in UTC. */
export const utcTimestamp = (value: unknown): string => {
    const raw = text(value)
    const candidate = /^\d{4}-\d{2}-\d{2}$/.test(raw)
        ? `${raw}T00:00:00Z`
        : /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
          ? `${raw.replace(' ', 'T')}Z`
          : raw
    const time = parseTimestamp(candidate)
    if (time === undefined) throw malformed(`Cloudflare returned an invalid time: ${raw}`)
    return new Date(time).toISOString()
}

/** Sampled results are estimates and carry an `INSIGHT_W6001` warning. */
export const sampledQuality = (interval: number): QueryQuality =>
    interval > 1
        ? {
              approximate: true,
              sampled: true,
              sampleRate: 1 / interval,
              warnings: [
                  {
                      code: 'INSIGHT_W6001',
                      message: `Cloudflare sampled one in ${Math.round(interval)} events; values are estimates`,
                  },
              ],
          }
        : {}

/** Merge `sampledQuality` with other quality flags, keeping every warning. */
export const withSampling = (interval: number, quality: QueryQuality): QueryQuality => {
    const sampled = sampledQuality(interval)
    const warnings = [...(sampled.warnings ?? []), ...(quality.warnings ?? [])]
    return { ...sampled, ...quality, ...(warnings.length > 0 ? { warnings } : {}) }
}

/** The native grouping of a rows request: `time` first when the query has a grain. */
export const rowDimensions = (query: NormalizedMetricQuery): readonly string[] => {
    if (!query.include.rows) return []
    return query.grain === undefined ? query.dimensions : ['time', ...query.dimensions]
}

export const reportMeta = (
    query: NormalizedMetricQuery,
    quality: QueryQuality,
): Pick<MetricAdapterOutput, 'meta' | 'quality'> => ({
    meta: {
        temporal: {
            bucketTimezone: query.timezone,
            ...(query.include.rows && query.grain !== undefined ? { grain: query.grain } : {}),
            sourceTimezone: 'UTC',
        },
    },
    ...(Object.keys(quality).length > 0 ? { quality } : {}),
})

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
        if (entries.length === 1) {
            const entry = entries[0]!
            try {
                const results = await execute([entry.input], entry.signal)
                settle(entry, results[0]!)
            } catch (reason) {
                settle(entry, { reason, status: 'rejected' })
            }
            return
        }
        const group: BatchGroup<TInput, TOutput> = {
            controller: new AbortController(),
            entries: new Set(entries),
        }
        for (const entry of entries) entry.group = group
        try {
            const results = await execute(
                entries.map(({ input }) => input),
                group.controller.signal,
            )
            for (const [index, entry] of entries.entries()) settle(entry, results[index]!)
        } catch (reason) {
            for (const entry of entries) settle(entry, { reason, status: 'rejected' })
        }
    }

    const flush = () => {
        flushQueued = false
        const groups = new Map<string, BatchEntry<TInput, TOutput>[]>()
        for (const entry of queue) {
            if (!entry.active) continue
            const entries = groups.get(entry.input.batchKey) ?? []
            entries.push(entry)
            groups.set(entry.input.batchKey, entries)
        }
        queue = []
        for (const entries of groups.values()) {
            for (let index = 0; index < entries.length; index += maximumBatch) {
                void run(entries.slice(index, index + maximumBatch))
            }
        }
    }

    return (input, signal) => {
        signal?.throwIfAborted()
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
                ...(signal ? { signal } : {}),
            }
            queue.push(entry)
            signal?.addEventListener('abort', entry.aborted, { once: true })
            if (!flushQueued) {
                flushQueued = true
                queueMicrotask(flush)
            }
        })
    }
}
