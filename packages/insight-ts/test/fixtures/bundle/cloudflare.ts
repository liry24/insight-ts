import { cloudflareWebAnalytics } from 'insight-ts/cloudflare'

Object.assign(globalThis, {
    __insightBundleFixture: cloudflareWebAnalytics({ siteTag: 'site' }),
})
