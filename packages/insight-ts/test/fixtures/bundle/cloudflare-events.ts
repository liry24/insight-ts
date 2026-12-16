import { cloudflareAnalyticsEngineEvents } from 'insight-ts/cloudflare'

// The event destination alone: the Cloudflare readers must tree-shake away.
Object.assign(globalThis, {
    __insightBundleFixture: cloudflareAnalyticsEngineEvents({ binding: { writeDataPoint() {} } }),
})
