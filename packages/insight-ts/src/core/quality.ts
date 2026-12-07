import type { QueryQuality, Warning } from './schema.ts'

/** Combine Quality conservatively: any flag wins, the lowest sample rate wins, warnings dedupe. */
export const mergeQuality = (
    values: readonly (QueryQuality | undefined)[],
): QueryQuality | undefined => {
    let approximate = false
    let partial = false
    let sampled = false
    let thresholded = false
    let sampleRate: number | undefined
    let source: QueryQuality['source']
    let mixedSource = false
    let missingSource = false
    let warnings: Map<string, Warning> | undefined

    for (let index = 0; index < values.length; index += 1) {
        const quality = values[index]
        if (quality === undefined) continue
        if (quality.approximate) approximate = true
        if (quality.partial) partial = true
        if (quality.sampled) sampled = true
        if (quality.thresholded) thresholded = true
        if (quality.sampleRate !== undefined) {
            sampleRate =
                sampleRate === undefined
                    ? quality.sampleRate
                    : Math.min(sampleRate, quality.sampleRate)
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
                if (!warnings.has(key))
                    warnings.set(key, { code: item.code, message: item.message })
            }
        }
    }

    const mergedSource =
        source === undefined ? undefined : mixedSource || missingSource ? 'mixed' : source
    if (
        !approximate &&
        !partial &&
        !sampled &&
        !thresholded &&
        sampleRate === undefined &&
        mergedSource === undefined &&
        warnings === undefined
    ) {
        return undefined
    }

    const merged: QueryQuality = {}
    if (approximate) merged.approximate = true
    if (partial) merged.partial = true
    if (sampled) merged.sampled = true
    if (sampleRate !== undefined) merged.sampleRate = sampleRate
    if (mergedSource !== undefined) merged.source = mergedSource
    if (thresholded) merged.thresholded = true
    if (warnings !== undefined) merged.warnings = [...warnings.values()]
    return merged
}
