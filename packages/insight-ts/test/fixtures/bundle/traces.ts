import { defineTraceAdapter } from 'insight-ts/traces'

Object.assign(globalThis, {
    __insightBundleFixture: defineTraceAdapter({
        execute: () => ({ traces: [] }),
    }),
})
