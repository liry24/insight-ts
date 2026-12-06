<p align="center">
  <img alt="header" src="https://shieldcn.dev/header/dots.svg?title=Insight.ts&amp;subtitle=A+runtime-neutral+TypeScript+SDK+for+analytics%2C+observability%2C+and+application+data.&amp;mode=dark&amp;font=geist" />
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/insight-ts"><img alt="badge" src="https://shieldcn.dev/npm/insight-ts.svg" /></a>
  <a href="https://www.npmjs.com/package/insight-ts"><img alt="license" src="https://shieldcn.dev/npm/license/insight-ts.svg" /></a>
  <a href="https://github.com/liry24/insight-ts/actions"><img alt="CI" src="https://shieldcn.dev/github/liry24/insight-ts/ci.svg" /></a>
</p>

# Insight.ts

Insight.ts is a runtime-neutral TypeScript SDK for querying metrics, logs, and traces across services. Configure providers once inside a logical scope and query capabilities without exposing backend topology.

Start with Core and one provider. Add events, History, Nuxt, or OpenTelemetry only when you need them.

> **Alpha:** Insight.ts is under active development. Public APIs may change before the first stable release.

## Install

```sh
npm install insight-ts
```

## Quick start

```ts
import { createInsight } from 'insight-ts'
import { cloudflareWebAnalytics } from 'insight-ts/cloudflare'

const insight = createInsight({
    providers: [
        cloudflareWebAnalytics({
            accountId,
            apiToken,
            siteTag,
        }),
    ],
})

const traffic = await insight.metrics({
    metrics: ['pageViews', 'visits'],
    time: {
        from: '2026-08-01T00:00:00Z',
        to: '2026-08-08T00:00:00Z',
        grain: 'day',
    },
    where: {
        country: { in: ['JP', 'US'] },
    },
})

console.log(traffic.aggregate.pageViews)
```

Configured metrics and dimensions are inferred from your providers without `as const` or explicit generics. Scalar metric queries default to `aggregate`; grouped and time-series queries default to `both`. Times use RFC 3339 with an explicit offset, logs and traces continue via `cursor: result.meta.pagination.next`, and concurrent calls deduplicate identical in-flight adapter work while preserving per-caller cancellation.

## What you get

- **Typed queries and results** — configured providers define available metrics, dimensions, and filter operators.
- **Provider details stay visible** — sampling, approximation, partial results, pagination, freshness, and native metadata remain intact on every result.
- **Composable features** — import Core alone or add tree-shakeable providers, History, Nuxt, and OpenTelemetry independently.
- **Logical scopes** — use the same capability methods across production, staging, or multi-tenant scopes.

## Built-in providers

- `cloudflareWebAnalytics` (`insight-ts/cloudflare`)
- `cloudflareWorkersObservability` (`insight-ts/cloudflare`) — logs, traces, and telemetry metrics
- `cloudflareAnalyticsEngine` (`insight-ts/cloudflare`) — SQL reads and Workers binding event writes
- `googleSearchConsole` (`insight-ts/google-search-console`)

Author application-specific capabilities via `defineMetricAdapter()`, `defineLogAdapter()`, `defineTraceAdapter()`, and `defineProvider()`.

## Events

Event properties accept any [Standard Schema](https://standardschema.dev) validator. `relayEvents()` validates browser batches from `createBrowserInsight()` on the server using Web `Request` and `Response`.

```ts
import { createInsight } from 'insight-ts'
import * as v from 'valibot'

const insight = createInsight({
    events: { signup: v.strictObject({ plan: v.picklist(['free', 'pro']) }) },
    providers,
})

await insight.track('signup', { plan: 'pro' })
```

## History

History preserves additive metrics beyond native provider retention in any `getItem` / `setItem` / `removeItem` KV store, such as unstorage or Nitro storage.

```ts
import { createHistory } from 'insight-ts/history'

const insight = createInsight({
    history: createHistory({ storage }),
    providers,
})

await insight.history.sync({ range: { from, to } })
```

Queries it can reproduce accurately read from stored partitions; all other queries execute live.

## Nuxt

`insight-ts/nuxt` supports Nuxt 4.7+ on Nitro 2 or Nitro 3. Add the module and create `server/insight.config.ts` with `defineInsightConfig()`.

```ts
export default defineNuxtConfig({
    modules: ['insight-ts/nuxt'],
})
```

## Documentation

Read the complete documentation at [insight.liria.me](https://insight.liria.me):

- [Getting Started](https://insight.liria.me/getting-started/introduction)
- [First query](https://insight.liria.me/getting-started/first-query)
- [Query](https://insight.liria.me/query/introduction)
- [Track](https://insight.liria.me/track/events)
- [History](https://insight.liria.me/history/introduction)
- [Providers](https://insight.liria.me/providers/cloudflare)
- [Nuxt](https://insight.liria.me/integrations/nuxt) & [OpenTelemetry](https://insight.liria.me/integrations/opentelemetry)
- [API reference](https://insight.liria.me/reference/api)

## License

[MIT](https://spdx.org/licenses/MIT.html)
