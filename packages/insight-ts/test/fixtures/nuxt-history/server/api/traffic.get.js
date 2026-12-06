import { defineHandler } from 'nuxt/server'

export default defineHandler(async () => {
    const result = await useInsight()
        .scope('analytics')
        .metrics({
            metrics: ['requests'],
            time: { from: '2026-08-01T00:00:00Z', to: '2026-08-04T00:00:00Z' },
        })
    return { quality: result.meta.quality, requests: result.aggregate.requests }
})
