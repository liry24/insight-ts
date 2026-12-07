import { Diagnostic } from 'nostics'

import {
    docsOf,
    insightDiagnostics,
    providerFixes,
    type InsightErrorCode,
    type ProviderFailure,
} from '../diagnostics/catalog.ts'
import { closest, isRecord } from './shared.ts'

export type { InsightErrorCode, InsightWarningCode } from '../diagnostics/catalog.ts'

/**
 * An error Insight raises. It is a nostics `Diagnostic`: `code` names the problem, `message` (also
 * `why`) explains it, `fix` says how to resolve it, and `docs` links to its page.
 */
export type InsightError = Diagnostic<unknown, InsightErrorCode>

/** Whether `error` is an error Insight raised, including `ProviderError`. */
export const isInsightError = (error: unknown): error is InsightError =>
    insightDiagnostics.is(error) && !error.code.startsWith('INSIGHT_W')

/** The options of `new ProviderError(provider, message, options)`. */
export interface ProviderErrorOptions {
    cause?: unknown
    /** How to resolve the failure. Defaults to the code's general fix. */
    fix?: string
    /** The Provider's own error code. */
    providerCode?: number | string
    /** Whether retrying can succeed. Defaults to `true` for HTTP 429, 500, 502, 503, and 504. */
    retryable?: boolean
    /** The HTTP status of the failed response. */
    status?: number
}

/** `INSIGHT_P5002` for retryable Provider failures, `INSIGHT_P5001` for the rest. */
export type ProviderErrorCode = 'INSIGHT_P5001' | 'INSIGHT_P5002'

/**
 * A failure reported by a Provider's API, or a network failure reaching it. A retryable failure has
 * code `INSIGHT_P5002`; any other has `INSIGHT_P5001`.
 */
export class ProviderError extends Diagnostic<ProviderFailure, ProviderErrorCode> {
    /** The Provider id, such as `cloudflare` or `google-search-console`. */
    readonly provider: string
    readonly providerCode: number | string | undefined
    readonly retryable: boolean
    readonly status: number | undefined

    constructor(provider: string, message: string, options: ProviderErrorOptions = {}) {
        const retryable =
            options.retryable ??
            (options.status !== undefined && retryableStatuses.has(options.status))
        const code: ProviderErrorCode = retryable ? 'INSIGHT_P5002' : 'INSIGHT_P5001'
        super(
            {
                cause: options.cause,
                code,
                data: {
                    provider,
                    providerCode: options.providerCode,
                    retryable,
                    status: options.status,
                },
                docs: docsOf(code),
                fix: options.fix ?? providerFixes[code],
                why: message,
            },
            new.target,
        )
        for (const tag of registryTags()) Reflect.set(this, tag, 1)
        this.provider = provider
        this.providerCode = options.providerCode
        this.retryable = retryable
        this.status = options.status
    }
}

let tags: readonly symbol[] | undefined

/**
 * `insightDiagnostics.is` recognizes only diagnostics its handles built, by a private tag. A
 * `ProviderError` copies that tag so that `INSIGHT_P5001.is(error)` holds as well. See UPSTREAM.md.
 */
const registryTags = (): readonly symbol[] =>
    (tags ??= Object.getOwnPropertySymbols(
        insightDiagnostics.INSIGHT_P5001({ message: '', provider: '', retryable: false }),
    ))

/** Whether `error` is a `ProviderError`. */
export const isProviderError = (error: unknown): error is ProviderError =>
    error instanceof ProviderError

export const retryableStatuses: ReadonlySet<number> = new Set([429, 500, 502, 503, 504])

/** `INSIGHT_P5002`: the request did not reach the Provider. */
export const networkError = (provider: string, cause: unknown): ProviderError =>
    new ProviderError(provider, `The request to ${provider} failed before a response`, {
        cause,
        retryable: true,
    })

export const missingConfiguration = (message: string): InsightError =>
    insightDiagnostics.INSIGHT_C1001({ message })

export const invalidConfiguration = (message: string): InsightError =>
    insightDiagnostics.INSIGHT_C1002({ message })

export const unknownScope = (scope: string, known: readonly string[]): InsightError =>
    insightDiagnostics.INSIGHT_C1003({ known, scope })

export const metricCollision = (metric: string, scope: string): InsightError =>
    insightDiagnostics.INSIGHT_C1004({ metric, scope })

export const invalidQuery = (message: string): InsightError =>
    insightDiagnostics.INSIGHT_Q2001({ message })

export const requireRecord = (value: unknown, name: string): Record<string, unknown> => {
    if (!isRecord(value)) throw invalidQuery(`${name} must be an object`)
    return value
}

export const unsupportedMetric = (metric: string, known: readonly string[]): InsightError =>
    insightDiagnostics.INSIGHT_Q2002({ metric, suggestion: closest(metric, known) })

export const unsupportedDimension = (dimension: string, known: readonly string[]): InsightError =>
    insightDiagnostics.INSIGHT_Q2003({ dimension, suggestion: closest(dimension, known) })

export const unsupported = (message: string): InsightError =>
    insightDiagnostics.INSIGHT_Q2004({ message })

export const crossAdapterQuery = (metrics: readonly string[]): InsightError =>
    insightDiagnostics.INSIGHT_Q2005({ metrics })

export const fillMissingWithoutGrain = (): InsightError => insightDiagnostics.INSIGHT_Q2006()

export const invalidEvent = (message: string): InsightError =>
    insightDiagnostics.INSIGHT_E3001({ message })

export const historyCorrupt = (location: string): InsightError =>
    insightDiagnostics.INSIGHT_H4001({ location })

export const historyUnavailable = (message: string): InsightError =>
    insightDiagnostics.INSIGHT_H4002({ message })
