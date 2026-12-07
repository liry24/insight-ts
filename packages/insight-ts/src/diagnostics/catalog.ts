import { defineDiagnostics, type Diagnostic } from 'nostics'

import { docsOf, insightErrorTag, providerFixes, warningFixes } from './fixes.ts'

export { diagnosticsDocsBase, docsOf, providerFixes, warningFixes } from './fixes.ts'

interface Message {
    readonly message: string
}

interface Suggested {
    /** The closest known name, when one is near enough to be a likely typo. */
    readonly suggestion: string | undefined
}

/**
 * Provider failure details, shared by `ProviderError` and the `INSIGHT_P5xxx` codes. A type alias, not an
 * interface, so it is assignable to the diagnostic data record.
 */
export type ProviderFailure = {
    readonly provider: string
    readonly providerCode?: number | string | undefined
    readonly retryable: boolean
    readonly status?: number | undefined
}

const quoted = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(', ')

/** A code whose `why` is the message it is raised with. */
const withMessage = <TFix extends string>(fix: TFix) => ({
    fix,
    why: (params: Message) => params.message,
})

/** The Provider failure fields of `INSIGHT_P5xxx` data, without the message or other params. */
const providerData =
    (retryable: boolean) =>
    (params: Omit<ProviderFailure, 'retryable'>): ProviderFailure => ({
        provider: params.provider,
        providerCode: params.providerCode,
        retryable,
        status: params.status,
    })

/**
 * Tags every error the catalog builds, so `isInsightError` recognizes it even when another copy of
 * the package built it. It reports nothing.
 */
const tagError = (diagnostic: Diagnostic<unknown>): void => {
    if (!diagnostic.code.startsWith('INSIGHT_W')) {
        Object.defineProperty(diagnostic, insightErrorTag, { value: true })
    }
}

/**
 * Every Insight diagnostic code. Calling a code builds a diagnostic without reporting it; `.is`
 * narrows a caught error. Domains: `C1` configuration, `Q2` query, `E3` events, `H4` History, `P5`
 * Provider failures, and `W6` quality warnings, which are reported in `meta.quality.warnings` and
 * never thrown.
 *
 * @example
 * ```ts
 * if (insightDiagnostics.INSIGHT_Q2002.is(error)) console.error(error.fix)
 * ```
 */
export const insightDiagnostics = /*#__PURE__*/ defineDiagnostics({
    codes: {
        INSIGHT_C1001: withMessage(
            'Pass the missing option or credential to the Provider factory. In Nuxt, read secrets from runtimeConfig inside defineInsightConfig(() => ...).',
        ),
        INSIGHT_C1002: withMessage(
            'Correct the option the message names. validateConfig(options) lists every problem without I/O.',
        ),
        INSIGHT_C1003: {
            data: (params: { readonly known: readonly string[]; readonly scope: string }) => ({
                scope: params.scope,
            }),
            fix: (params: { readonly known: readonly string[] }) =>
                params.known.length === 0
                    ? 'Configure the Scope in createInsight({ scopes }).'
                    : `Use a configured Scope: ${quoted(params.known)}.`,
            why: (params: { readonly scope: string }) => `Unknown Scope: ${params.scope}`,
        },
        INSIGHT_C1004: {
            data: (params: { readonly metric: string; readonly scope: string }) => ({
                metric: params.metric,
                scope: params.scope,
            }),
            fix: 'Serve each Metric from one adapter per Scope: move one of the Providers to another Scope.',
            why: (params: { readonly metric: string; readonly scope: string }) =>
                `Metric "${params.metric}" is served by more than one adapter in Scope "${params.scope}"`,
        },
        INSIGHT_Q2001: withMessage(
            "Check the query against the Scope's types; describe() lists each adapter's Metrics and dimensions.",
        ),
        INSIGHT_Q2002: {
            data: (params: { readonly metric: string } & Suggested) => ({
                metric: params.metric,
                suggestion: params.suggestion,
            }),
            fix: (params: Suggested) =>
                params.suggestion === undefined
                    ? 'Select a Metric the Scope declares; describe() lists them.'
                    : `Did you mean "${params.suggestion}"?`,
            why: (params: { readonly metric: string }) => `Unsupported Metric: ${params.metric}`,
        },
        INSIGHT_Q2003: {
            data: (params: { readonly dimension: string } & Suggested) => ({
                dimension: params.dimension,
                suggestion: params.suggestion,
            }),
            fix: (params: Suggested) =>
                params.suggestion === undefined
                    ? 'Use a dimension of the adapter that serves the selected Metrics; describe() lists them.'
                    : `Did you mean "${params.suggestion}"?`,
            why: (params: { readonly dimension: string }) =>
                `Unsupported dimension: ${params.dimension}`,
        },
        INSIGHT_Q2004: withMessage(
            'The adapter cannot answer this query shape. Remove the option the message names, or query a Provider that supports it.',
        ),
        INSIGHT_Q2005: {
            data: (params: { readonly metrics: readonly string[] }) => ({
                metrics: params.metrics,
            }),
            fix: 'Query each adapter separately, for example with Promise.all.',
            why: (params: { readonly metrics: readonly string[] }) =>
                `Metrics ${quoted(params.metrics)} come from different adapters`,
        },
        INSIGHT_Q2006: {
            fix: 'Add time.grain, or remove fillMissing.',
            why: 'fillMissing requires time.grain',
        },
        INSIGHT_E3001: withMessage(
            'Track an event the events plugin declares, with properties its Standard Schema accepts.',
        ),
        INSIGHT_H4001: {
            data: (params: { readonly location: string }) => ({ location: params.location }),
            fix: 'Remove the named storage key, or expire History before it, then sync the range again.',
            why: (params: { readonly location: string }) =>
                `History contains an invalid document: ${params.location}`,
        },
        INSIGHT_H4002: withMessage(
            "Sync the range with insight.history.sync(), query a shape the adapter's History captures, or use source: 'auto'.",
        ),
        INSIGHT_P5001: {
            data: providerData(false),
            fix: providerFixes.INSIGHT_P5001,
            why: (params: Message) => params.message,
        },
        INSIGHT_P5002: {
            data: providerData(true),
            fix: providerFixes.INSIGHT_P5002,
            why: (params: Message) => params.message,
        },
        INSIGHT_W6001: withMessage(warningFixes.INSIGHT_W6001),
        INSIGHT_W6002: withMessage(warningFixes.INSIGHT_W6002),
        INSIGHT_W6003: withMessage(warningFixes.INSIGHT_W6003),
        INSIGHT_W6004: withMessage(warningFixes.INSIGHT_W6004),
        INSIGHT_W6005: withMessage(warningFixes.INSIGHT_W6005),
        INSIGHT_W6006: withMessage(warningFixes.INSIGHT_W6006),
        INSIGHT_W6007: withMessage(warningFixes.INSIGHT_W6007),
    },
    docsBase: docsOf,
    reporters: [tagError],
})

/** Every code in `insightDiagnostics`. */
export type InsightDiagnosticCode = Exclude<keyof typeof insightDiagnostics, 'is'>

/** The codes Insight throws. */
export type InsightErrorCode = Exclude<InsightDiagnosticCode, `INSIGHT_W${string}`>

/** The codes of `meta.quality.warnings` from built-in Providers. */
export type InsightWarningCode = Extract<InsightDiagnosticCode, `INSIGHT_W${string}`>
