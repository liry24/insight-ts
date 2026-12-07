import { createInsight, defineProvider } from 'insight-ts'

// A structural adapter keeps this consumer to the Core entry alone.
const usage = {
    dimensions: {},
    execute: async () => ({ data: { aggregate: { spent: 4 } } }),
    metricAdapter: true,
    metrics: { spent: {} },
} as const

Object.assign(globalThis, {
    __insightBundleFixture: createInsight({
        providers: [defineProvider({ adapters: { usage }, id: 'fixture' })],
    }),
})
