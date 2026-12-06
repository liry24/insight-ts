import { createHistory } from 'insight-ts/history'

const items = new Map<string, unknown>()
const storage = {
    getItem: (key: string) => items.get(key) ?? null,
    removeItem: (key: string) => void items.delete(key),
    setItem: (key: string, value: object) => void items.set(key, value),
}

Object.assign(globalThis, {
    __insightBundleFixture: createHistory({ storage }),
})
