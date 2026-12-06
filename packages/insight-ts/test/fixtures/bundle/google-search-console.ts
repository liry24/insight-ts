import { googleSearchConsole } from 'insight-ts/google-search-console'

Object.assign(globalThis, {
    __insightBundleFixture: googleSearchConsole({
        auth: { getAccessToken: () => 'token' },
        property: 'sc-domain:example.com',
    }),
})
