import { defineDiagnostics } from 'nostics'

/** The error reference page. A code's entry is `${diagnosticsDocsBase}#${code.toLowerCase()}`. */
export const diagnosticsDocsBase = 'https://insight.liria.me/errors'

/** The documentation URL of a code: its entry on the error reference page. */
export const docsOf = (code: string): string => `${diagnosticsDocsBase}#${code.toLowerCase()}`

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

/** Fixes `ProviderError` attaches; the catalog uses the same text. */
export const providerFixes = {
    INSIGHT_P5001:
        'Check the Provider credentials, permissions, and the query the message names; the Provider rejected the request.',
    INSIGHT_P5002:
        'Retry later. The Provider reported a transient failure, such as a network error, rate limit, or outage.',
} as const

const quoted = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(', ')

/** `INSIGHT_C1xxx`: configuration and Scopes. */
const configuration = {
    INSIGHT_C1001: {
        fix: 'Pass the missing option or credential to the Provider factory. In Nuxt, read secrets from runtimeConfig inside defineInsightConfig(() => ...).',
        why: (params: Message) => params.message,
    },
    INSIGHT_C1002: {
        fix: 'Correct the option the message names. validateConfig(options) lists every problem without I/O.',
        why: (params: Message) => params.message,
    },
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
} as const

/** `INSIGHT_Q2xxx`: query validation. */
const query = {
    INSIGHT_Q2001: {
        fix: "Check the query against the Scope's types; describe() lists each adapter's Metrics and dimensions.",
        why: (params: Message) => params.message,
    },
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
    INSIGHT_Q2004: {
        fix: 'The adapter cannot answer this query shape. Remove the option the message names, or query a Provider that supports it.',
        why: (params: Message) => params.message,
    },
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
} as const

/** `INSIGHT_E3xxx`: events. */
const events = {
    INSIGHT_E3001: {
        fix: 'Track an event the events plugin declares, with properties its Standard Schema accepts.',
        why: (params: Message) => params.message,
    },
} as const

/** `INSIGHT_H4xxx`: History. */
const history = {
    INSIGHT_H4001: {
        data: (params: { readonly location: string }) => ({ location: params.location }),
        fix: 'Remove the named storage key, or expire History before it, then sync the range again.',
        why: (params: { readonly location: string }) =>
            `History contains an invalid document: ${params.location}`,
    },
    INSIGHT_H4002: {
        fix: "Sync the range with insight.history.sync(), query a shape the adapter's History captures, or use source: 'auto'.",
        why: (params: Message) => params.message,
    },
} as const

/** `INSIGHT_P5xxx`: Provider failures. `ProviderError` instances carry these codes. */
const provider = {
    INSIGHT_P5001: {
        data: (params: ProviderFailure): ProviderFailure => params,
        fix: providerFixes.INSIGHT_P5001,
        why: (params: Message) => params.message,
    },
    INSIGHT_P5002: {
        data: (params: ProviderFailure): ProviderFailure => params,
        fix: providerFixes.INSIGHT_P5002,
        why: (params: Message) => params.message,
    },
} as const

/** The fixes of `INSIGHT_W6xxx` warnings, which `warningDiagnostic` also reads. */
export const warningFixes = {
    INSIGHT_W6001:
        'Values are estimates from sampled data. Narrow the range or the groupBy dimensions for less sampling.',
    INSIGHT_W6002:
        'Rows were cut at a Provider row limit. Add where filters, set a smaller limit, or narrow the range.',
    INSIGHT_W6003:
        'Data after meta.freshness.provisionalFrom may still change. History stores only stable buckets.',
    INSIGHT_W6004:
        'Search Console returns only its top rows for grouped queries, so the rows may not add up to the aggregate.',
    INSIGHT_W6005:
        'The Provider buckets data in its own time zone. Set timezone to meta.temporal.sourceTimezone for exact buckets.',
    INSIGHT_W6006:
        "Align time.from and time.to to the Provider's buckets to read exactly the requested range.",
    INSIGHT_W6007: 'Part of the Provider data failed. The result is partial; retry the query.',
} as const

const warning = <TFix extends string>(fix: TFix) => ({
    fix,
    why: (params: Message) => params.message,
})

/** `INSIGHT_W6xxx`: quality warnings in `meta.quality.warnings`. They are reported, never thrown. */
const warnings = {
    INSIGHT_W6001: warning(warningFixes.INSIGHT_W6001),
    INSIGHT_W6002: warning(warningFixes.INSIGHT_W6002),
    INSIGHT_W6003: warning(warningFixes.INSIGHT_W6003),
    INSIGHT_W6004: warning(warningFixes.INSIGHT_W6004),
    INSIGHT_W6005: warning(warningFixes.INSIGHT_W6005),
    INSIGHT_W6006: warning(warningFixes.INSIGHT_W6006),
    INSIGHT_W6007: warning(warningFixes.INSIGHT_W6007),
} as const

/**
 * Every Insight diagnostic code. Calling a code builds a diagnostic without reporting it; `.is`
 * narrows a caught error.
 *
 * @example
 * ```ts
 * if (insightDiagnostics.INSIGHT_Q2002.is(error)) console.error(error.fix)
 * ```
 */
export const insightDiagnostics = defineDiagnostics({
    codes: {
        ...configuration,
        ...query,
        ...events,
        ...history,
        ...provider,
        ...warnings,
    },
    docsBase: docsOf,
    reporters: [],
})

/** Every code in `insightDiagnostics`. */
export type InsightDiagnosticCode = Exclude<keyof typeof insightDiagnostics, 'is'>

/** The codes Insight throws. */
export type InsightErrorCode = Exclude<InsightDiagnosticCode, `INSIGHT_W${string}`>

/** The codes of `meta.quality.warnings` from built-in Providers. */
export type InsightWarningCode = Extract<InsightDiagnosticCode, `INSIGHT_W${string}`>
