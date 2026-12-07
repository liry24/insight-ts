import { defineMetricAdapter } from 'insight-ts/metrics'

Object.assign(globalThis, {
    __insightBundleFixture: defineMetricAdapter({
        execute: () => ({ aggregate: { views: 1 } }),
        metrics: { views: { aggregation: 'sum' } },
    }),
})
