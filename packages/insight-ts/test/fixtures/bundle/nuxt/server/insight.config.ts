import { defineInsightConfig, defineProvider } from 'insight-ts'
import { eventsPlugin } from 'insight-ts/events'

export default defineInsightConfig({
    plugins: [
        eventsPlugin({
            destinations: [{ track() {} }],
            events: { ping: true },
        }),
    ],
    providers: [defineProvider({ adapters: {}, id: 'server-only-bundle-fixture' })],
})
