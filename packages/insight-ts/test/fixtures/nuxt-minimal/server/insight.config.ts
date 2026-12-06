import { defineInsightConfig, defineProvider, type Event } from 'insight-ts'
import { defineMetricAdapter } from 'insight-ts/metrics'
import { useRuntimeConfig } from 'nuxt/server'
import * as v from 'valibot'

/** Events the fixture destination received, read back by `/api/state`. */
export const delivered: Event[] = []

// The factory runs on the first `useInsight()`, so it reads runtime config, not build config.
export default defineInsightConfig(() => {
    const requests = Number(useRuntimeConfig().fixtureRequests)
    return {
        events: { signup: v.strictObject({ plan: v.picklist(['free', 'pro']) }) },
        providers: [
            defineProvider({
                adapters: {
                    usage: defineMetricAdapter({
                        execute: () => ({ values: { requests } }),
                        metrics: { requests: {} },
                    }),
                },
                events: {
                    track(event) {
                        delivered.push(event)
                    },
                },
                id: 'server-only-fixture',
            }),
        ],
    }
})
