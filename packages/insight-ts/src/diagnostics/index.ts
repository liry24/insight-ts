/**
 * The Insight diagnostics catalog. Every error and warning code has a `why`, a `fix`, and an entry
 * on the error reference page at `https://insight.liria.me/errors#<code>`.
 */
import { Diagnostic } from 'nostics'

import { docsOf, warningFixes } from './catalog.ts'

export { Diagnostic, formatDiagnostic } from 'nostics'
export {
    diagnosticsDocsBase,
    insightDiagnostics,
    type InsightDiagnosticCode,
    type InsightErrorCode,
    type InsightWarningCode,
    type ProviderFailure,
} from './catalog.ts'

const isWarningCode = (code: string): code is keyof typeof warningFixes =>
    Object.hasOwn(warningFixes, code)

/**
 * A diagnostic for a `meta.quality.warnings` entry, with the catalog's `fix` and `docs` for an
 * Insight code. It is built, not reported: pass it to `formatDiagnostic` or a logger.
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
    new Diagnostic({
        code: warning.code,
        ...(isWarningCode(warning.code)
            ? { docs: docsOf(warning.code), fix: warningFixes[warning.code] }
            : {}),
        why: warning.message,
    })
