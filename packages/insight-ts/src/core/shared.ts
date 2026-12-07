export const textEncoder = new TextEncoder()
export const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

/** The candidate within a small edit distance of `name`, for "did you mean" suggestions. */
export const closest = (name: string, candidates: readonly string[]): string | undefined => {
    const limit = Math.max(2, Math.floor(name.length / 3))
    let best: string | undefined
    let bestDistance = limit + 1
    for (const candidate of candidates) {
        const distance = editDistance(name.toLowerCase(), candidate.toLowerCase())
        if (distance < bestDistance) {
            best = candidate
            bestDistance = distance
        }
    }
    return best
}

const editDistance = (left: string, right: string): number => {
    let previous = Array.from({ length: right.length + 1 }, (_, index) => index)
    for (let row = 1; row <= left.length; row += 1) {
        const current = [row]
        for (let column = 1; column <= right.length; column += 1) {
            current[column] = Math.min(
                previous[column]! + 1,
                current[column - 1]! + 1,
                previous[column - 1]! + (left[row - 1] === right[column - 1] ? 0 : 1),
            )
        }
        previous = current
    }
    return previous[right.length]!
}

export const compareStrings = (left: string, right: string): number =>
    left < right ? -1 : left > right ? 1 : 0

export const toHex = (bytes: Uint8Array): string => {
    let result = ''
    for (let index = 0; index < bytes.length; index += 1) {
        const byte = bytes[index]!
        result += byte < 16 ? `0${byte.toString(16)}` : byte.toString(16)
    }
    return result
}
