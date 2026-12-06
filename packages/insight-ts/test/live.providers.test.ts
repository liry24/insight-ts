/**
 * Live Provider checks. They run only with `INSIGHT_LIVE=1` and the credentials each Provider
 * needs, and confirm that the real APIs accept the requests Insight.ts builds and return data the
 * canonical contracts accept. The variables are listed in `test/README.md`.
 */

import { describe, expect, it } from 'vitest'

import { createInsight } from '../src/core/index.ts'
import {
    cloudflareAnalyticsEngine,
    cloudflareWebAnalytics,
    cloudflareWorkersObservability,
} from '../src/providers/cloudflare/index.ts'
import { googleSearchConsole } from '../src/providers/google-search-console/index.ts'

const live = process.env.INSIGHT_LIVE === '1'
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? ''
const apiToken = process.env.CLOUDFLARE_API_TOKEN ?? ''
const siteTag = process.env.CLOUDFLARE_SITE_TAG ?? ''
const siteHost = process.env.CLOUDFLARE_WEB_ANALYTICS_HOST ?? ''
const dataset = process.env.CLOUDFLARE_ANALYTICS_ENGINE_DATASET ?? ''
const workers = process.env.CLOUDFLARE_WORKERS_OBSERVABILITY === '1'
const searchToken = process.env.GOOGLE_SEARCH_CONSOLE_ACCESS_TOKEN ?? ''
const searchProperty = process.env.GOOGLE_SEARCH_CONSOLE_PROPERTY ?? ''

const day = 86_400_000
const hour = 3_600_000
// Whole UTC days, so every Provider can answer the range.
const today = Math.floor(Date.now() / day) * day
const lastWeek = {
    from: new Date(today - 7 * day).toISOString(),
    to: new Date(today).toISOString(),
}
const lastHour = {
    from: new Date(Math.floor(Date.now() / hour) * hour - hour).toISOString(),
    to: new Date(Math.floor(Date.now() / hour) * hour).toISOString(),
}

describe.skipIf(!live)('live Providers', () => {
    const credentials = Boolean(accountId && apiToken)

    it.skipIf(!credentials || !siteTag)('queries Cloudflare Web Analytics', async () => {
        const insight = createInsight({
            providers: [
                cloudflareWebAnalytics({
                    accountId,
                    apiToken,
                    ...(siteHost ? { host: siteHost } : {}),
                    siteTag,
                }),
            ],
        })

        const result = await insight.metrics({
            dimensions: ['country'],
            limit: 5,
            projection: 'both',
            metrics: ['pageViews', 'visits'],
            time: { ...lastWeek, grain: 'day' },
        })

        expect(result.aggregate.pageViews).toBeTypeOf('number')
        expect(result.rows.length).toBeLessThanOrEqual(5)
        for (const row of result.rows) {
            expect(
                row.dimensions?.country === null ||
                    /^[A-Z]{2}$/.test(String(row.dimensions?.country)),
            ).toBe(true)
        }
    })

    it.skipIf(!credentials || !dataset)('queries Cloudflare Analytics Engine', async () => {
        const insight = createInsight({
            providers: [cloudflareAnalyticsEngine({ accountId, apiToken, dataset })],
        })

        const result = await insight.metrics({
            dimensions: ['name'],
            limit: 5,
            projection: 'both',
            metrics: ['events'],
            time: lastWeek,
        })

        expect(result.aggregate.events).toBeTypeOf('number')
        expect(result.rows.length).toBeLessThanOrEqual(5)
    })

    it.skipIf(!credentials || !workers)('queries Cloudflare Workers Observability', async () => {
        const insight = createInsight({
            providers: [cloudflareWorkersObservability({ accountId, apiToken })],
        })

        const [logs, traces, metrics] = await Promise.all([
            insight.logs({
                limit: 5,
                time: lastHour,
                where: { severity: { in: ['warn', 'error'] } },
            }),
            insight.traces({ limit: 5, time: lastHour }),
            insight.metrics({ metrics: ['workerInvocations'], time: lastHour }),
        ])

        expect(logs.logs.length).toBeLessThanOrEqual(5)
        for (const log of logs.logs) expect(['warn', 'error']).toContain(log.severity)
        expect(traces.traces.length).toBeLessThanOrEqual(5)
        expect(metrics.aggregate.workerInvocations).toBeTypeOf('number')
    })

    it.skipIf(!searchToken || !searchProperty)('queries Google Search Console', async () => {
        const insight = createInsight({
            providers: [
                googleSearchConsole({
                    auth: { getAccessToken: () => searchToken },
                    property: searchProperty,
                }),
            ],
        })

        const result = await insight.metrics({
            dimensions: ['country'],
            limit: 5,
            projection: 'both',
            metrics: ['clicks', 'impressions'],
            time: lastWeek,
        })

        expect(result.aggregate.clicks).toBeTypeOf('number')
        for (const row of result.rows) {
            expect(
                row.dimensions?.country === null ||
                    /^[A-Z]{2}$/.test(String(row.dimensions?.country)),
            ).toBe(true)
        }
    })
})
