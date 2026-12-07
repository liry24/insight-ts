import { defineInsightConfig, defineProvider } from 'insight-ts'
import { eventsPlugin, type Event } from 'insight-ts/events'
import { defineMetricAdapter } from 'insight-ts/metrics'
import { useRuntimeConfig } from 'nuxt/server'
import * as v from 'valibot'

/** Events the fixture destination received, read back by `/api/state`. */
export const delivered: Event[] = []

// The factory runs on the first `useInsight()`, so it reads runtime config, not build config.
export default defineInsightConfig(() => {
    const requests = Number(useRuntimeConfig().fixtureRequests)
    return {
        plugins: [
            eventsPlugin({
                destinations: [
                    {
                        track(event) {
                            delivered.push(event)
                        },
                    },
                ],
                events: { signup: v.strictObject({ plan: v.picklist(['free', 'pro']) }) },
            }),
        ],
        providers: [
            defineProvider({
                adapters: {
                    usage: defineMetricAdapter({
                        execute: () => ({ aggregate: { requests } }),
                        metrics: { requests: {} },
                    }),
                },
                id: 'server-only-fixture',
            }),
        ],
    }
})
