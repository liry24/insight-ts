import insight from 'insight-ts/nuxt'
import { defineNuxtConfig } from 'nuxt/config'
import type { NuxtConfig } from 'nuxt/schema'

// The server builder types `nitro.storage` only once Nuxt generates its types.
// eslint-disable-next-line typescript/no-unsafe-type-assertion
const nitro = { storage: { insight: { driver: 'memory' } } } as NonNullable<NuxtConfig['nitro']>

export default defineNuxtConfig({
    insight: {
        browser: { scope: 'web' },
        history: { scopes: ['analytics'], sync: { cron: '0 3 * * *', days: 3 } },
    },
    modules: [insight],
    nitro,
})
