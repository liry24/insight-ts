import { invalidQuery } from './errors.ts'

export const textEncoder = new TextEncoder()
export const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

export const requireRecord = (value: unknown, name: string): Record<string, unknown> => {
    if (!isRecord(value)) throw invalidQuery(`${name} must be an object`)
    return value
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

export const uniqueStrings = <T extends string>(values: readonly T[]): T[] => {
    if (values.length === 0) return []
    if (values.length === 1) return [values[0]!]
    if (values.length === 2) {
        return values[0] === values[1] ? [values[0]!] : [values[0]!, values[1]!]
    }
    return [...new Set(values)]
}
