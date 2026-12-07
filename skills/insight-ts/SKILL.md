---
name: insight-ts
description: Use Insight.ts (the insight-ts npm package) to query analytics Metrics from Cloudflare, Google Search Console, or custom Providers; track validated events; store History; and wire the Nuxt module or OpenTelemetry. Use when code imports insight-ts, or when adding analytics queries, dashboards, or event tracking with it.
---

# Insight.ts

Insight.ts reads Metrics from Providers through one typed method, `insight.query()`. Docs: https://insight.liria.me (index for agents: https://insight.liria.me/llms.txt).

## Before writing code

1. Find the client configuration: `createInsight({ ... })`, or `server/insight.config.ts` in Nuxt. Configure Providers and plugins only there.
2. Learn the available Metrics, dimensions, and operators from `insight.describe()` (pure JSON, no I/O). In a running Nuxt dev server, `GET /api/_insight/describe` returns it. Do not guess Metric names.
3. Let TypeScript check queries. Do not add `as` casts or explicit generics to queries; types are inferred from the Providers.

## Query rules

```ts
const result = await insight.query({
    select: { pageViews: true, visits: true },
    groupBy: { country: true },
    orderBy: { pageViews: 'desc' },
    limit: 10,
    time: { last: '7d', grain: 'day' },
    timezone: 'UTC',
})
```

- `select`, `groupBy`, and `include` are objects of `true`, not arrays.
- One query reads Metrics of one adapter. For Metrics of different adapters, run separate queries with `Promise.all` (otherwise `INSIGHT_Q2005`).
- Times: `{ from, to }` with explicit offsets (`2026-08-01T00:00:00Z`, never `2026-08-01`), or `{ last }` with `m`, `h`, `d`, `w`. With a grain, `last` includes the current, incomplete bucket.
- Named Scopes: `insight.scopes.production.query(...)`. There is no `insight.scope()`, `insight.metrics()`, `insight.logs()`, or `insight.traces()`.
- `compare: 'previous_period'` adds `comparison: { aggregate, delta, rate }`.
- `fillMissing: 0 | null` fills empty time buckets for charts; it needs `time.grain` and no `groupBy`.
- `source: 'history'` reads only stored History and fails with `INSIGHT_H4002` rather than calling the Provider.
- Pass cancellation as `insight.query(query, { signal })`.

## Results

- `aggregate` is computed by the Provider for the whole range; never sum `rows` to get a total.
- `rows` exist with `groupBy` or a grain. Each row has `metrics`, plus `dimensions` and `time`.
- Show `meta.quality` (`sampled`, `approximate`, `partial`, `warnings`) next to the figures. Warnings have `INSIGHT_W6xxx` codes and are never thrown.

## Errors

- Errors have `code` (`INSIGHT_C1xxx` configuration, `Q2xxx` query, `E3xxx` events, `H4xxx` History, `P5xxx` Provider), `message`, `fix`, and `docs` (its entry at https://insight.liria.me/errors#<code in lower case>). Read `fix` before changing code.
- `insight.query(query, { throw: false })` resolves `{ ok: true, data, meta }` or `{ ok: false, error }`.
- `isProviderError(error) && error.retryable` marks transient Provider failures (`INSIGHT_P5002`).
- `insight.validateConfig()` reports missing credentials without I/O.

## Plugins

| Need                   | Add to `createInsight({ plugins })`                                       | Then use                                           |
| ---------------------- | ------------------------------------------------------------------------- | -------------------------------------------------- |
| server events          | `eventsPlugin({ events, destinations })` from `insight-ts/events`         | `insight.events.track(name, properties)`           |
| browser events         | `eventsPlugin`, plus `relayEvents(request, insight.events)` on the server | `createBrowserInsight()` from `insight-ts/browser` |
| History past retention | `historyPlugin({ storage, grains })` from `insight-ts/history`            | `insight.history.sync({ range })`                  |
| tracing                | `otelPlugin()` from `insight-ts/opentelemetry`                            | spans are automatic                                |

- Event schemas are Standard Schemas (Valibot, Zod, ArkType) or `true` for no properties. In browser code, `import type` the schemas and type the client with `EventInputs<typeof events>`.
- `relayEvents(request, insight.events, { onError })` answers `400` for invalid events and `503` when a destination fails, passing the failure to `onError`. The browser client never throws from `track()`; call `dispose()` when a client is discarded, such as in tests.
- Write Cloudflare Analytics Engine events with the `cloudflareAnalyticsEngineEvents({ binding })` destination; read them with the `cloudflareAnalyticsEngine({ dataset })` Provider.
- Observe all queries with `createInsight({ hooks: { afterQuery, onWarning, onError } })`. Hooks are synchronous observers; a hook that throws is reported with `reportError` and never fails the query.

## Nuxt

- Add `modules: ['insight-ts/nuxt']` and create `server/insight.config.ts` exporting `defineInsightConfig(() => options)`. Read secrets with `useRuntimeConfig()` inside the factory.
- Server code calls the auto-imported `useInsight()`; Vue code calls `useInsightBrowser()`, which needs `eventsPlugin` in the config.
- History: set `insight: { history: { grains: ['day'], sync: { cron: '0 3 * * *' } } }` and mount `insight` storage: `nitro.storage.insight` on Nitro 2, and `nitro.kv.insight` on Nitro 3, which reads only that mount.
- To cache results, use Nitro route rules such as `routeRules: { '/api/traffic': { swr: 300 } }`; Insight.ts has no query cache.

## Custom Providers

```ts
import { defineProvider } from 'insight-ts'
import { defineMetricAdapter } from 'insight-ts/metrics'

const usage = defineMetricAdapter({
    dimensions: { environment: { type: 'string', operators: ['eq', 'in'] } },
    metrics: { requests: { aggregation: 'sum', unit: '{request}' } },
    execute: async (query, { signal }) => ({
        aggregate: { requests: await countRequests(query, signal) },
    }),
})

export const app = defineProvider({ id: 'app', adapters: { usage } })
```

`execute` receives UTC `query.time`, `query.metrics`, `query.dimensions`, `query.grain`, `query.include`, `query.where`, `query.orderBy`, and `query.limit`. Throw `ProviderError` from `insight-ts` for API failures.
