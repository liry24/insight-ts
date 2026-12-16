import type { QueryQuality, Warning } from './schema.ts'
import { isRecord } from './shared.ts'

const flags = ['approximate', 'partial', 'sampled', 'thresholded'] as const
const sources: ReadonlySet<unknown> = new Set(['history', 'live', 'mixed'])

const isWarning = (value: unknown): value is Warning =>
    isRecord(value) && typeof value.code === 'string' && typeof value.message === 'string'

/** Whether `value` is a well-formed `QueryQuality`. */
export const isQuality = (value: unknown): value is QueryQuality => {
    if (!isRecord(value)) return false
    for (const flag of flags) {
        if (value[flag] !== undefined && typeof value[flag] !== 'boolean') return false
    }
    const rate = value.sampleRate
    if (rate !== undefined && (typeof rate !== 'number' || !(rate >= 0 && rate <= 1))) return false
    if (value.source !== undefined && !sources.has(value.source)) return false
    const { warnings } = value
    return warnings === undefined || (Array.isArray(warnings) && warnings.every(isWarning))
}

/**
 * Combine Quality conservatively: any flag wins, the lowest sample rate wins, warnings dedupe. A
 * part without Quality counts as a part of unknown source, so a History part beside it is `mixed`.
 */
export const mergeQuality = (
    values: readonly (QueryQuality | undefined)[],
): QueryQuality | undefined => {
    const merged: QueryQuality = {}
    let empty = true
    let source: QueryQuality['source']
    let mixedSource = false
    let missingSource = false
    let warnings: Map<string, Warning> | undefined

    for (let index = 0; index < values.length; index += 1) {
        const quality = values[index]
        if (quality === undefined) {
            missingSource = true
            continue
        }
        for (const flag of flags) {
            if (quality[flag] === true) {
                merged[flag] = true
                empty = false
            }
        }
        const rate = quality.sampleRate
        if (typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 && rate <= 1) {
            merged.sampleRate =
                merged.sampleRate === undefined ? rate : Math.min(merged.sampleRate, rate)
            empty = false
        }
        if (quality.source) {
            if (source === undefined) source = quality.source
            else if (source !== quality.source) mixedSource = true
        } else {
            missingSource = true
        }
        const items = quality.warnings
        if (items && items.length > 0) {
            warnings ??= new Map()
            for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
                const item = items[itemIndex]!
                const key = `${item.code}\0${item.message}`
                if (!warnings.has(key)) {
                    warnings.set(key, { code: item.code, message: item.message })
                }
            }
        }
    }

    if (source !== undefined) {
        merged.source = mixedSource || missingSource ? 'mixed' : source
        empty = false
    }
    if (warnings !== undefined) {
        merged.warnings = [...warnings.values()]
        empty = false
    }
    return empty ? undefined : merged
}
