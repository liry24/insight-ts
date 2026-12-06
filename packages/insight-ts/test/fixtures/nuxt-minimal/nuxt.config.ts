import insight from 'insight-ts/nuxt'
import { defineNuxtConfig } from 'nuxt/config'

export default defineNuxtConfig({
    modules: [insight],
    runtimeConfig: { fixtureRequests: '0' },
})
