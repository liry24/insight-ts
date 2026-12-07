import { defineInsightConfig, defineProvider } from 'insight-ts'
import { eventsPlugin, type Event } from 'insight-ts/events'
import { defineMetricAdapter } from 'insight-ts/metrics'

const day = 86_400_000

/** Events and Provider requests the fixture observed, read back by `/api/state`. */
export const delivered: Event[] = []
export const executions: string[] = []

export default defineInsightConfig({
    plugins: [
        eventsPlugin({
            destinations: [
                {
                    track(event) {
                        delivered.push(event)
                    },
                },
            ],
            events: { deploy: true },
        }),
    ],
    scopes: {
        // On day N of a month the fixture serves N requests.
        analytics: [
            defineProvider({
                adapters: {
                    traffic: defineMetricAdapter({
                        execute(query) {
                            executions.push(query.time.from)
                            const rows = []
                            const to = Date.parse(query.time.to)
                            for (let time = Date.parse(query.time.from); time < to; time += day) {
                                rows.push({
                                    metrics: { requests: new Date(time).getUTCDate() },
                                    time: new Date(time).toISOString(),
                                })
                            }
                            const requests = rows.reduce(
                                (sum, row) => sum + row.metrics.requests,
                                0,
                            )
                            return { aggregate: { requests }, ...(query.grain ? { rows } : {}) }
                        },
                        metrics: { requests: { aggregation: 'sum' } },
                    }),
                },
                id: 'analytics',
            }),
        ],
    },
})
