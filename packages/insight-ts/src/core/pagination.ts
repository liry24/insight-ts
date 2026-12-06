import { invalidQuery } from './errors.ts'
import { textEncoder, toHex, utf8Decoder } from './shared.ts'
import type { InsightCursor } from './types.ts'

/**
 * A continuation cursor carries only the Provider's native position and a hash that binds it to
 * one Scope, capability, normalized query, and adapter. The application always sends the query
 * again with the cursor, so a cursor never selects or changes a query.
 */
export interface Continuation {
    binding: string
    nativeCursor: string
}

const prefix = 'insight:v3:'
const maximumLength = 4096

export const encodeCursor = (continuation: Continuation): InsightCursor => {
    const cursor = `${prefix}${base64url(JSON.stringify([continuation.binding, continuation.nativeCursor]))}`
    if (cursor.length > maximumLength) {
        throw invalidQuery('The Provider returned a continuation that is too large')
    }
    return cursor
}

export const decodeCursor = (cursor: unknown): Continuation => {
    if (typeof cursor !== 'string' || !cursor.startsWith(prefix) || cursor.length > maximumLength) {
        throw invalidCursor()
    }
    try {
        const value: unknown = JSON.parse(fromBase64url(cursor.slice(prefix.length)))
        if (
            Array.isArray(value) &&
            value.length === 2 &&
            typeof value[0] === 'string' &&
            typeof value[1] === 'string' &&
            value[1].length > 0
        ) {
            return { binding: value[0], nativeCursor: value[1] }
        }
    } catch {}
    throw invalidCursor()
}

export const cursorBinding = async (parts: readonly string[]): Promise<string> => {
    const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(parts.join('\0')))
    return toHex(new Uint8Array(digest, 0, 16))
}

export const invalidCursor = () =>
    invalidQuery('The cursor does not belong to this query; send the same query with its cursor')

export const mergePage = <T>(options: {
    compare: (left: T, right: T) => number
    id: (value: T) => string
    limit?: number
    pages: readonly (readonly T[])[]
}): readonly T[] => {
    const sorted = (options.pages.length === 1 ? options.pages[0]! : options.pages.flat()).toSorted(
        options.compare,
    )
    const limit = options.limit ?? sorted.length
    const seen = new Set<string>()
    const result: T[] = []
    for (const value of sorted) {
        if (result.length >= limit) break
        const id = options.id(value)
        if (!seen.has(id)) {
            seen.add(id)
            result.push(value)
        }
    }
    return result
}

const base64url = (value: string): string =>
    btoa(String.fromCharCode(...textEncoder.encode(value)))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replace(/=+$/, '')

const fromBase64url = (value: string): string => {
    const encoded = value.replaceAll('-', '+').replaceAll('_', '/')
    const binary = atob(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '='))
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    return utf8Decoder.decode(bytes)
}
