import { defineLogAdapter } from 'insight-ts/logs'

Object.assign(globalThis, {
    __insightBundleFixture: defineLogAdapter({
        execute: () => ({ logs: [] }),
    }),
})
