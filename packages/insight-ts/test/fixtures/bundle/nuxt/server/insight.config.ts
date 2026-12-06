import { defineInsightConfig, defineProvider } from 'insight-ts'

export default defineInsightConfig({
    events: { ping: true },
    providers: [defineProvider({ events: { track() {} }, id: 'server-only-bundle-fixture' })],
})
