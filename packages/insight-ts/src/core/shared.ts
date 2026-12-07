import type { DimensionValue } from './schema.ts'

export const textEncoder = new TextEncoder()
export const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

/**
 * A plain data object: an object literal, `JSON.parse` output, or a null-prototype object. `Date`,
 * `RegExp`, `Map`, `Set`, arrays, and class instances are not records, so they never pass as
 * filters, selections, or documents.
 */
export const isRecord = <T>(value: T): value is T & Record<string, unknown> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
    const prototype: unknown = Object.getPrototypeOf(value)
    return (
        prototype === Object.prototype ||
        prototype === null ||
        Object.getPrototypeOf(prototype) === null
    )
}

/**
 * Any non-array object. Structural interfaces, such as storage, bindings, and destinations, may be
 * class instances or host objects, so they are checked by their members, not their prototype.
 */
export const isObject = <T>(value: T): value is T & Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

/** Property names a record key must not take: they reach `Object.prototype` or its members. */
export const prototypeNames: ReadonlySet<string> = new Set([
    '__defineGetter__',
    '__defineSetter__',
    '__lookupGetter__',
    '__lookupSetter__',
    '__proto__',
    'constructor',
    'hasOwnProperty',
    'isPrototypeOf',
    'propertyIsEnumerable',
    'prototype',
    'toLocaleString',
    'toString',
    'valueOf',
])

const maximumSuggestionInput = 128

/** The candidate within a small edit distance of `name`, for "did you mean" suggestions. */
export const closest = (name: string, candidates: readonly string[]): string | undefined => {
    if (name.length > maximumSuggestionInput) return undefined
    const limit = Math.max(2, Math.floor(name.length / 3))
    const lower = name.toLowerCase()
    let best: string | undefined
    let bestDistance = limit + 1
    for (const candidate of candidates) {
        if (Math.abs(name.length - candidate.length) > limit) continue
        const distance = editDistance(lower, candidate.toLowerCase())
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

/**
 * Report an error nothing can handle, such as a hook's after the outcome settled: with
 * `reportError` where the runtime has it, and logged otherwise.
 */
export const reportUncaught = (error: unknown): void => {
    if (typeof globalThis.reportError === 'function') globalThis.reportError(error)
    // oxlint-disable-next-line no-console -- the last resort where reportError is missing
    else console.error(error)
}

export const compareStrings = (left: string, right: string): number =>
    left < right ? -1 : left > right ? 1 : 0

/** A row dimension value: a string, a finite number, or a boolean; anything else is `null`. */
export const dimensionValue = (value: unknown): DimensionValue =>
    typeof value === 'string' || typeof value === 'boolean'
        ? value
        : typeof value === 'number' && Number.isFinite(value)
          ? value
          : null

/** Whether `value` is a valid dimension value: a string, a finite number, a boolean, or `null`. */
export const isDimensionValue = (value: unknown): value is DimensionValue =>
    value === null || dimensionValue(value) !== null

/**
 * The UTF-8 byte length of `value` without encoding it. Lone surrogates count as the 3-byte
 * replacement character, as `TextEncoder` encodes them.
 */
export const utf8Length = (value: string): number => {
    let bytes = value.length
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index)
        if (code < 0x80) continue
        if (code < 0x800) bytes += 1
        else if (code >= 0xd800 && code <= 0xdbff) {
            const next = value.charCodeAt(index + 1)
            if (next >= 0xdc00 && next <= 0xdfff) {
                // A surrogate pair: 2 UTF-16 units, 4 UTF-8 bytes.
                bytes += 2
                index += 1
            } else bytes += 2
        } else bytes += 2
    }
    return bytes
}

export const toHex = (bytes: Uint8Array): string => {
    let result = ''
    for (let index = 0; index < bytes.length; index += 1) {
        const byte = bytes[index]!
        result += byte < 16 ? `0${byte.toString(16)}` : byte.toString(16)
    }
    return result
}
