<p align="center">
  <img alt="header" src="https://shieldcn.dev/header/dots.svg?title=Insight.ts&amp;subtitle=A+runtime-neutral+TypeScript+SDK+for+analytics%2C+observability%2C+and+application+data.&amp;mode=dark&amp;font=geist" />
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/insight-ts"><img alt="badge" src="https://shieldcn.dev/npm/insight-ts.svg" /></a>
  <a href="https://www.npmjs.com/package/insight-ts"><img alt="license" src="https://shieldcn.dev/npm/license/insight-ts.svg" /></a>
  <a href="https://github.com/liry24/insight-ts/actions"><img alt="CI" src="https://shieldcn.dev/github/liry24/insight-ts/ci.svg" /></a>
</p>

# Insight.ts

Insight.ts is a runtime-neutral TypeScript SDK for reading analytics data across Providers. Configure Providers once, read Metrics through one typed `query()` method, and keep sampling, partial results, and freshness visible. Every error has a stable `INSIGHT_*` code, a fix, and a documentation page.

> **Alpha:** Insight.ts is under active development. Public APIs may change before the first stable release.

This README is the reference bundled with the package. The full documentation is at [insight.liria.me](https://insight.liria.me), with [`/llms.txt`](https://insight.liria.me/llms.txt) for coding agents.

## Install

```sh
npm install insight-ts
```

## Quick start

```ts
import { createInsight } from 'insight-ts'
import { cloudflareWebAnalytics } from 'insight-ts/cloudflare'

const insight = createInsight({
    providers: [cloudflareWebAnalytics({ accountId, apiToken, siteTag })],
})

const traffic = await insight.query({
    select: { pageViews: true, visits: true },
    time: { last: '7d', grain: 'day' },
    where: { country: { in: ['JP', 'US'] } },
})

traffic.aggregate // { pageViews: number | null; visits: number | null }
traffic.rows // { time, metrics: { pageViews, visits } }[]
traffic.meta // { queriedAt, temporal?, freshness?, quality? }
```

## Entrypoints

| Import                             | Exports                                                                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `insight-ts`                       | `createInsight`, `validateConfig`, `defineProvider`, `definePlugin`, `defineInsightConfig`, `ProviderError`, `isInsightError`, `isProviderError` |
| `insight-ts/metrics`               | `defineMetricAdapter` for custom Providers                                                                                                       |
| `insight-ts/events`                | `eventsPlugin`, `relayEvents`, `EventInputs`                                                                                                     |
| `insight-ts/history`               | `historyPlugin`                                                                                                                                  |
| `insight-ts/diagnostics`           | `insightDiagnostics`, `formatDiagnostic`, `warningDiagnostic`                                                                                    |
| `insight-ts/cloudflare`            | `cloudflareWebAnalytics`, `cloudflareAnalyticsEngine`, `cloudflareWorkersObservability`, `cloudflareAnalyticsEngineEvents`                       |
| `insight-ts/google-search-console` | `googleSearchConsole`                                                                                                                            |
| `insight-ts/opentelemetry`         | `otelPlugin`, `activeTraceContext` (peer: `@opentelemetry/api`)                                                                                  |
| `insight-ts/browser`               | `createBrowserInsight` (no dependencies)                                                                                                         |
| `insight-ts/nuxt`                  | the Nuxt 4.7+ module (peer: `nuxt`)                                                                                                              |

## Query

```ts
await insight.query({
    select: { metric: true }, // Metrics of one adapter
    time: { from: '2026-08-01T00:00:00Z', to: '2026-08-08T00:00:00Z', grain: 'day' }, // or { last: '7d', grain? }
    timezone: 'UTC', // IANA zone of buckets and `last`
    groupBy: { dimension: true },
    where: { dimension: { in: ['a', 'b'] }, OR: [{ other: 'x' }] },
    orderBy: { metric: 'desc' },
    limit: 10,
    include: { aggregate: true, rows: true },
    compare: 'previous_period', // adds `comparison: { aggregate, delta, rate }`
    fillMissing: 0, // fill empty buckets; needs a grain, no groupBy
    source: 'auto', // or 'history' (stored data only) or 'live'
})
```

- One query reads one adapter; Metrics from two adapters fail with `INSIGHT_Q2005`.
- Timestamps need an explicit offset; an offset-less literal is a type error. Ranges are `[from, to)`.
- `{ last: '7d', grain: 'day' }` is today and the six days before it in `timezone`; without a grain, `last` is `[now − 7d, now)`.
- Named Scopes query with `insight.scopes.<name>.query()`. `defineQuery()` types a reusable query.
- `insight.describe()` lists every Metric, dimension, operator, and History capability as JSON without I/O.

## Errors and quality

```ts
const result = await insight.query(query, { throw: false })
if (!result.ok) console.error(result.error.code, result.error.fix, result.error.docs)
```

- Errors are nostics diagnostics with `code`, `message`, `fix`, `docs`, and `data`. Domains: `C1` configuration, `Q2` query, `E3` events, `H4` History, `P5` Provider.
- `ProviderError` has `provider`, `status`, `retryable`; retryable failures are `INSIGHT_P5002`.
- `meta.quality` has `sampled`, `sampleRate`, `approximate`, `partial`, `source`, and `INSIGHT_W6xxx` `warnings`, which are reported, never thrown.
- `validateConfig(options)` and `insight.validateConfig()` list configuration problems without I/O.

Each code has an entry at `https://insight.liria.me/errors#<code in lower case>`.

## Plugins and hooks

```ts
import { eventsPlugin } from 'insight-ts/events'
import { historyPlugin } from 'insight-ts/history'
import { otelPlugin } from 'insight-ts/opentelemetry'

const insight = createInsight({
    hooks: { onWarning: ({ warning }) => console.warn(warning.code, warning.message) },
    plugins: [
        eventsPlugin({ destinations, events: { signup: signupSchema, ping: true } }),
        historyPlugin({ storage, grains: ['day', 'hour'] }),
        otelPlugin(),
    ],
    providers,
})

await insight.events.track('signup', { plan: 'pro' })
await insight.history.sync({ range: { from, to } })
await insight.history.expire({ before })
```

- **Events:** Standard Schema validation, frozen events, delivery to every destination (`trackBatch` when a destination has it), one retry of retryable failures, and an `AggregateError` when several destinations fail. `relayEvents(request, insight.events, { onError })` serves batches from `createBrowserInsight()`, whose client has `track()`, `flush()`, and `dispose()`.
- **History:** stores additive Metrics in any `getItem` / `setItem` / `removeItem` KV store. Queries read the stored prefix of the range and run the rest live; `source: 'history'` fails with `INSIGHT_H4002` instead of querying the Provider.
- **OpenTelemetry:** `insight.query` and `CLIENT` `insight.provider.execute` spans, parented to the query that started them; `activeTraceContext` links server events to traces. Requires the optional peer `@opentelemetry/api`.
- **Hooks** observe queries; an exception a hook throws goes to `reportError` and never changes the query's outcome.

## Nuxt

```ts
// nuxt.config.ts
export default defineNuxtConfig({
    modules: ['insight-ts/nuxt'],
    insight: { history: { grains: ['day'], sync: { cron: '0 3 * * *' } } },
})
```

`server/insight.config.ts` exports `defineInsightConfig(() => options)`. Server code calls the auto-imported `useInsight()`; app code calls `useInsightBrowser()`. With History, mount `insight` storage: `nitro.kv.insight` on Nitro 3, `nitro.storage.insight` on Nitro 2. On the development server, `GET /api/_insight/describe` returns `describe()`.

## License

[MIT](https://spdx.org/licenses/MIT.html)
