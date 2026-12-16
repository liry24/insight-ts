import { Diagnostic } from 'nostics'

import {
    insightDiagnostics,
    type InsightErrorCode,
    type ProviderFailure,
} from '../diagnostics/catalog.ts'
import { docsOf, insightErrorTag, providerFixes } from '../diagnostics/fixes.ts'
import { closest, isRecord } from './shared.ts'

export type { InsightErrorCode, InsightWarningCode } from '../diagnostics/catalog.ts'

/**
 * An error Insight raises. It is a nostics `Diagnostic`: `code` names the problem, `message` (also
 * `why`) explains it, `fix` says how to resolve it, and `docs` links to its page.
 */
export type InsightError = Diagnostic<unknown, InsightErrorCode>

/** The options every error factory accepts. */
interface ErrorOptions {
    /** The error that caused this one. */
    readonly cause?: unknown
}

/**
 * The tag every `ProviderError` carries, shared across copies of the package through the global
 * symbol registry, so `isProviderError` holds for errors another bundled copy raised.
 */
const providerErrorTag: unique symbol = Symbol.for('insight-ts.ProviderError')

const hasTag = (value: unknown, tag: symbol): boolean =>
    typeof value === 'object' && value !== null && Reflect.get(value, tag) === true

/** Whether `error` is an error Insight raised, including `ProviderError`, by any copy of Insight. */
export const isInsightError = (error: unknown): error is InsightError =>
    (insightDiagnostics.is(error) && !error.code.startsWith('INSIGHT_W')) ||
    isProviderError(error) ||
    hasTag(error, insightErrorTag)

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
        for (const [tag, descriptor] of registryTags(code)) {
            Object.defineProperty(this, tag, descriptor)
        }
        Object.defineProperty(this, providerErrorTag, { value: true })
        this.provider = provider
        this.providerCode = options.providerCode
        this.retryable = retryable
        this.status = options.status
    }
}

const tags = new Map<ProviderErrorCode, readonly (readonly [symbol, PropertyDescriptor])[]>()

/**
 * `insightDiagnostics.is` recognizes only diagnostics its handles built, by a private tag. A
 * `ProviderError` copies the tags of a diagnostic the catalog built for the same code, so
 * `INSIGHT_P5001.is(error)` holds as well. See UPSTREAM.md.
 */
const registryTags = (code: ProviderErrorCode) => {
    let list = tags.get(code)
    if (!list) {
        const sample = insightDiagnostics[code]({ message: '', provider: '' })
        list = Object.getOwnPropertySymbols(sample).map(
            (tag) => [tag, Object.getOwnPropertyDescriptor(sample, tag)!] as const,
        )
        tags.set(code, list)
    }
    return list
}

/** Whether `error` is a `ProviderError`, from any copy of Insight. */
export const isProviderError = (error: unknown): error is ProviderError =>
    error instanceof ProviderError || hasTag(error, providerErrorTag)

export const retryableStatuses: ReadonlySet<number> = new Set([429, 500, 502, 503, 504])

/** `INSIGHT_P5002`: the request did not reach the Provider. */
export const networkError = (provider: string, cause: unknown): ProviderError =>
    new ProviderError(provider, `The request to ${provider} failed before a response`, {
        cause,
        retryable: true,
    })

export const missingConfiguration = (message: string, options: ErrorOptions = {}): InsightError =>
    insightDiagnostics.INSIGHT_C1001({ cause: options.cause, message })

export const invalidConfiguration = (message: string, options: ErrorOptions = {}): InsightError =>
    insightDiagnostics.INSIGHT_C1002({ cause: options.cause, message })

export const unknownScope = (
    scope: string,
    known: readonly string[],
    options: ErrorOptions = {},
): InsightError => insightDiagnostics.INSIGHT_C1003({ cause: options.cause, known, scope })

export const invalidQuery = (message: string, options: ErrorOptions = {}): InsightError =>
    insightDiagnostics.INSIGHT_Q2001({ cause: options.cause, message })

export const requireRecord = (value: unknown, name: string): Record<string, unknown> => {
    if (!isRecord(value)) throw invalidQuery(`${name} must be an object`)
    return value
}

export const unsupportedDimension = (
    dimension: string,
    known: readonly string[],
    options: ErrorOptions = {},
): InsightError =>
    insightDiagnostics.INSIGHT_Q2003({
        cause: options.cause,
        dimension,
        suggestion: closest(dimension, known),
    })

export const unsupported = (message: string, options: ErrorOptions = {}): InsightError =>
    insightDiagnostics.INSIGHT_Q2004({ cause: options.cause, message })

export const invalidEvent = (message: string, options: ErrorOptions = {}): InsightError =>
    insightDiagnostics.INSIGHT_E3001({ cause: options.cause, message })

export const historyCorrupt = (location: string, options: ErrorOptions = {}): InsightError =>
    insightDiagnostics.INSIGHT_H4001({ cause: options.cause, location })

export const historyUnavailable = (message: string, options: ErrorOptions = {}): InsightError =>
    insightDiagnostics.INSIGHT_H4002({ cause: options.cause, message })
