export type InsightErrorCode =
    | 'CAPABILITY_UNAVAILABLE'
    | 'CONFIGURATION_INVALID'
    | 'CONFIGURATION_MISSING'
    | 'HISTORY_CORRUPT'
    | 'INVALID_EVENT'
    | 'INVALID_QUERY'
    | 'PROVIDER_ERROR'
    | 'SOURCE_NOT_FOUND'
    | 'UNSUPPORTED_DIMENSION'
    | 'UNSUPPORTED_METRIC'
    | 'UNSUPPORTED_OPERATION'

export class InsightError extends Error {
    readonly code: InsightErrorCode

    constructor(code: InsightErrorCode, message: string, options?: ErrorOptions) {
        super(message, options)
        this.name = 'InsightError'
        this.code = code
    }
}

export interface ProviderErrorOptions {
    cause?: unknown
    providerCode?: number | string
    retryable?: boolean
    status?: number
}

/** A failure reported by a Provider's native API. */
export class ProviderError extends InsightError {
    readonly provider: string
    readonly providerCode: number | string | undefined
    readonly retryable: boolean
    readonly status: number | undefined

    constructor(provider: string, message: string, options: ProviderErrorOptions = {}) {
        super(
            'PROVIDER_ERROR',
            message,
            options.cause === undefined ? undefined : { cause: options.cause },
        )
        this.name = 'ProviderError'
        this.provider = provider
        this.providerCode = options.providerCode
        this.retryable =
            options.retryable ??
            (options.status !== undefined && retryableStatuses.has(options.status))
        this.status = options.status
    }
}

export const retryableStatuses: ReadonlySet<number> = new Set([429, 500, 502, 503, 504])

export const invalidConfiguration = (message: string): InsightError =>
    new InsightError('CONFIGURATION_INVALID', message)

export const invalidQuery = (message: string): InsightError =>
    new InsightError('INVALID_QUERY', message)

export const unsupported = (message: string): InsightError =>
    new InsightError('UNSUPPORTED_OPERATION', message)
