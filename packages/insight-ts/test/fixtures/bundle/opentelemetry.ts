import { createOpenTelemetryInstrumentation } from 'insight-ts/opentelemetry'

Object.assign(globalThis, {
    __insightBundleFixture: createOpenTelemetryInstrumentation(),
})
