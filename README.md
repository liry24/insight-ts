<p align="center">
  <img alt="header" src="https://shieldcn.dev/header/dots.svg?title=Insight.ts&amp;subtitle=A+runtime-neutral+TypeScript+SDK+for+analytics%2C+observability%2C+and+application+data.&amp;mode=dark&amp;font=geist" />
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/insight-ts"><img alt="badge" src="https://shieldcn.dev/npm/insight-ts.svg" /></a>
  <a href="https://www.npmjs.com/package/insight-ts"><img alt="license" src="https://shieldcn.dev/npm/license/insight-ts.svg" /></a>
  <a href="https://github.com/liry24/insight-ts/actions"><img alt="CI" src="https://shieldcn.dev/github/liry24/insight-ts/ci.svg" /></a>
</p>

# Insight.ts

Insight.ts is a runtime-neutral TypeScript SDK for querying metrics, logs, and traces across services. Configure providers once per scope, query capabilities with inferred types, and keep sampling, partiality, and freshness visible without exposing backend topology.

Start with Core and one provider. Add events, History, Nuxt, or OpenTelemetry only when your application needs them.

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

Configured metrics and dimensions are inferred from your providers without `as const` or explicit generics. Scalar metric queries default to `aggregate`; grouped or time-series queries default to `both` (`aggregate` and `rows`). Timestamps require RFC 3339 with an explicit offset, logs and traces page via `cursor: result.meta.pagination.next`, and concurrent calls deduplicate identical in-flight adapter work while preserving per-caller cancellation.

## Why Insight.ts?

- **Typed end to end.** Providers declare supported metrics, dimensions, and operators; incompatible combinations fail TypeScript checks and runtime validation before network I/O.
- **Provider semantics stay visible.** Sampling, approximation, partial errors, top-row limits, pagination, and freshness remain intact on `meta.quality` and `meta.freshness`.
- **Add only what you need.** Zero runtime dependencies; providers, History, OpenTelemetry, Nuxt, and browser tracking import from separate tree-shakeable entrypoints.

## Providers

- `cloudflareWebAnalytics` — page views, visits, dimensions, filters, GraphQL batching, and sampling metadata
- `cloudflareWorkersObservability` — logs, distributed traces, `workerInvocations`, and `workerDurationP95`
- `cloudflareAnalyticsEngine` — SQL metric reads, Workers binding event writes, or both
- `googleSearchConsole` — Search Analytics metrics, automatic pagination, `dataState`, and Pacific timezone bounds
- **Custom providers** — `defineMetricAdapter()`, `defineLogAdapter()`, `defineTraceAdapter()`, and `defineProvider()`

## Events

Define event schemas using any [Standard Schema](https://standardschema.dev) library (Valibot, Zod, ArkType, etc.), validate on the server via `insight.track()`, or accept browser batches with `relayEvents()` + `createBrowserInsight()`.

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

History stores additive metrics (`'sum' | 'count'`) and their derived ratios in any `getItem` / `setItem` / `removeItem` KV store (such as unstorage or Nitro storage). `sync()` stores stable partitions; eligible queries read from storage while others run live.

```ts
import { createHistory } from 'insight-ts/history'

const insight = createInsight({
    history: createHistory({ storage }),
    providers,
})

await insight.history.sync({ range: { from, to } })
```

## Nuxt

`insight-ts/nuxt` supports Nuxt 4.7+ on Nitro 2 or Nitro 3. It reads `server/insight.config.ts`, provides a typed server `useInsight()` and browser `useInsightBrowser()`, registers `/api/_insight/events`, and wires Nitro `insight` storage with `insight:history:sync`.

```ts
// nuxt.config.ts
export default defineNuxtConfig({
    modules: ['insight-ts/nuxt'],
})
```

## Documentation

Complete documentation is available at [insight.liria.me](https://insight.liria.me):

- [Introduction](https://insight.liria.me/getting-started/introduction) & [First query](https://insight.liria.me/getting-started/first-query)
- [Query](https://insight.liria.me/query/introduction) ([Metrics](https://insight.liria.me/query/metrics), [Logs](https://insight.liria.me/query/logs), [Traces](https://insight.liria.me/query/traces))
- [Track](https://insight.liria.me/track/events) & [Browser tracking](https://insight.liria.me/track/browser-tracking)
- [History](https://insight.liria.me/history/introduction)
- [Cloudflare](https://insight.liria.me/providers/cloudflare), [Google Search Console](https://insight.liria.me/providers/google-search-console), & [Custom providers](https://insight.liria.me/providers/custom-providers)
- [Nuxt](https://insight.liria.me/integrations/nuxt) & [OpenTelemetry](https://insight.liria.me/integrations/opentelemetry)
- [API reference](https://insight.liria.me/reference/api)

## Development

This Bun workspace contains the published SDK (`packages/insight-ts`), the Docus docs site (`apps/docs`), architectural invariants (`docs/architecture.md`), contributor conventions (`AGENTS.md`), and upstream workarounds (`UPSTREAM.md`).

```sh
bun ci
bun run check
bun run bundle:size
bun run bench
bun --filter insight-ts-docs dev
```

- `bun run check` runs formatting, SDK build (`attw`/`publint`), linting, workspace checks (`sherif`, `knip`), typechecking, Vitest, docs build, and packed consumer verification (`ts6`, `ts7`, `nitro2`, `nitro3`).
- `benchmarks.yml` converts Vitest 5 benchmark JSON via `jq` before reporting to Bencher (`BENCHER_PROJECT` / `BENCHER_API_KEY`).
- Uppt owns `release/v*` release PRs, tags, and npm publication; branch everyday work from `main`.

## License

[MIT](./LICENSE)
