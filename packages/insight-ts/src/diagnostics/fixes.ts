/** The error reference page. A code's entry is `${diagnosticsDocsBase}#${code.toLowerCase()}`. */
export const diagnosticsDocsBase = 'https://insight.liria.me/errors'

/** The documentation URL of a code: its entry on the error reference page. */
export const docsOf = (code: string): string => `${diagnosticsDocsBase}#${code.toLowerCase()}`

/** Fixes `ProviderError` attaches; the catalog uses the same text. */
export const providerFixes = {
    INSIGHT_P5001:
        'Check the Provider credentials, permissions, and the query the message names; the Provider rejected the request.',
    INSIGHT_P5002:
        'Retry later. The Provider reported a transient failure, such as a network error, rate limit, or outage.',
} as const

/** The fixes of `INSIGHT_W6xxx` warnings. */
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

/** Whether `code` is a built-in `INSIGHT_W6xxx` warning code. */
export const isWarningCode = (code: string): code is keyof typeof warningFixes =>
    Object.hasOwn(warningFixes, code)

/**
 * The tag every Insight error carries, shared across copies of the package through the global
 * symbol registry, so `isInsightError` holds for errors another bundled copy raised.
 */
export const insightErrorTag: unique symbol = Symbol.for('insight-ts.InsightError')
