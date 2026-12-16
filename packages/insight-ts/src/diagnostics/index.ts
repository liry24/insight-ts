/**
 * The Insight diagnostics catalog. Every error and warning code has a `why`, a `fix`, and an entry
 * on the error reference page at `https://insight.liria.me/errors#<code>`.
 */
import { Diagnostic } from 'nostics'

import { insightDiagnostics } from './catalog.ts'
import { isWarningCode } from './fixes.ts'

export { Diagnostic, formatDiagnostic } from 'nostics'
export {
    diagnosticsDocsBase,
    insightDiagnostics,
    type InsightDiagnosticCode,
    type InsightErrorCode,
    type InsightWarningCode,
    type ProviderFailure,
} from './catalog.ts'

/**
 * A diagnostic for a `meta.quality.warnings` entry. A built-in `INSIGHT_W6xxx` code is the
 * catalog's own diagnostic, so its `.is` check holds; any other code gets a plain `Diagnostic`. It
 * is built, not reported: pass it to `formatDiagnostic` or a logger.
 *
 * @example
 * ```ts
 * hooks: { onWarning: ({ warning }) => console.warn(formatDiagnostic(warningDiagnostic(warning))) }
 * ```
 */
export const warningDiagnostic = (warning: {
    readonly code: string
    readonly message: string
}): Diagnostic =>
    isWarningCode(warning.code)
        ? insightDiagnostics[warning.code]({ message: warning.message })
        : new Diagnostic({ code: warning.code, why: warning.message })
