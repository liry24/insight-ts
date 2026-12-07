import { otelPlugin } from 'insight-ts/opentelemetry'

Object.assign(globalThis, {
    __insightBundleFixture: otelPlugin(),
})
