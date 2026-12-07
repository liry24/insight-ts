import { defineHandler } from 'nuxt/server'

import { delivered } from '../insight.config'

export default defineHandler(async () => {
    const result = await useInsight().query({
        select: { requests: true },
        time: { from: '2026-08-01T00:00:00Z', to: '2026-08-02T00:00:00Z' },
    })
    return { delivered, requests: result.aggregate.requests }
})
