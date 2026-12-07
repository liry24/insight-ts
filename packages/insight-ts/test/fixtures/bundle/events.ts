import { eventsPlugin } from 'insight-ts/events'

Object.assign(globalThis, {
    __insightBundleFixture: eventsPlugin({
        destinations: [{ track() {} }],
        events: { ping: true },
    }),
})
