import { defineInsightConfig, defineProvider, type Event } from 'insight-ts'
import { defineMetricAdapter } from 'insight-ts/metrics'

const day = 86_400_000

/** Events and Provider requests the fixture observed, read back by `/api/state`. */
export const delivered: Event[] = []
export const executions: string[] = []

export default defineInsightConfig({
    events: { deploy: true },
    scopes: {
        // On day N of a month the fixture serves N requests.
        analytics: [
            defineProvider({
                adapters: {
                    traffic: defineMetricAdapter({
                        execute(query) {
                            executions.push(query.time.from)
                            const points = []
                            const to = Date.parse(query.time.to)
                            for (let time = Date.parse(query.time.from); time < to; time += day) {
                                const requests = new Date(time).getUTCDate()
                                points.push({
                                    time: new Date(time).toISOString(),
                                    values: { requests },
                                })
                            }
                            const requests = points.reduce(
                                (sum, point) => sum + point.values.requests,
                                0,
                            )
                            return { points, values: { requests } }
                        },
                        history: {},
                        metrics: {
                            requests: { aggregation: 'sum' },
                        },
                    }),
                },
                id: 'analytics',
            }),
        ],
        web: [
            defineProvider({
                events: {
                    track(event) {
                        delivered.push(event)
                    },
                },
                id: 'web',
            }),
        ],
    },
})
