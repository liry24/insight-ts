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

Start with Core and one Provider. Add events, History, Nuxt, or OpenTelemetry only when your application needs them.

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
    providers: [cloudflareWebAnalytics({ accountId, apiToken, siteTag })],
})

const traffic = await insight.query({
    select: { pageViews: true, visits: true },
    time: { last: '7d', grain: 'day' },
    where: { country: { in: ['JP', 'US'] } },
})

console.log(traffic.aggregate.pageViews, traffic.rows, traffic.meta.quality)
```

Metrics, dimensions, and filter operators are inferred from your Providers without `as const` or generics. Timestamps need an explicit offset; `time.last` resolves relative ranges against the client clock. `insight.describe()` returns the whole configuration as JSON without I/O.

## Why Insight.ts?

- **Typed end to end.** Providers declare their Metrics, dimensions, and operators; invalid queries fail type checks and runtime validation before any request.
- **Provider truth stays visible.** Sampling, row limits, top-row results, partial errors, and provisional data stay in `meta.quality` and `meta.freshness`, with `INSIGHT_W6xxx` warnings.
- **Actionable errors.** Errors are [nostics](https://github.com/posva/nostics) diagnostics with `code`, `fix`, and `docs`; `{ throw: false }` returns them as values.
- **Add only what you need.** Providers, plugins, and integrations are separate entrypoints. `nostics` is the only runtime dependency, and the browser client has none.

## Providers

- `cloudflareWebAnalytics`: page views and visits, GraphQL batching, and sampling metadata
- `cloudflareWorkersObservability`: `workerInvocations` and `workerDurationP95`
- `cloudflareAnalyticsEngine`: SQL reads of event datasets; `cloudflareAnalyticsEngineEvents` writes them
- `googleSearchConsole`: Search Analytics with `dataState`, Pacific days, and automatic paging
- **Custom Providers**: `defineProvider()` with `defineMetricAdapter()`

## Plugins

```ts
import { eventsPlugin } from 'insight-ts/events'
import { historyPlugin } from 'insight-ts/history'
import { otelPlugin } from 'insight-ts/opentelemetry'
import * as v from 'valibot'

const insight = createInsight({
    plugins: [
        eventsPlugin({ destinations, events: { signup: v.strictObject({ plan: v.string() }) } }),
        historyPlugin({ storage, grains: ['day', 'hour'] }),
        otelPlugin(),
    ],
    providers,
})

await insight.events.track('signup', { plan: 'pro' })
await insight.history.sync({ range: { from, to } })
```

- **Events** validate properties with any [Standard Schema](https://standardschema.dev) library and deliver them to every destination. `relayEvents()` accepts batches from the dependency-free `createBrowserInsight()`.
- **History** stores additive Metrics past Provider retention in any `getItem` / `setItem` / `removeItem` KV store and answers matching queries from storage; `source: 'history'` never touches the Provider.
- **OpenTelemetry** traces queries and Provider executions as `insight.*` spans.
- **Hooks** (`beforeQuery`, `afterQuery`, `onWarning`, `onError`, `beforeAdapter`, `afterAdapter`) observe every query; an exception a hook throws is reported, never changing the query's outcome.

## Nuxt

`insight-ts/nuxt` supports Nuxt 4.7+ on Nitro 2 or Nitro 3. It reads `server/insight.config.ts`, provides a typed server `useInsight()` and browser `useInsightBrowser()`, serves `/api/_insight/events`, and wires Nitro `insight` storage into History with an `insight:history:sync` task. On the development server it also serves `/api/_insight/describe` and prints quality warnings.

```ts
// nuxt.config.ts
export default defineNuxtConfig({
    modules: ['insight-ts/nuxt'],
})
```

## For coding agents

- Agent skill: `npx skills add liry24/insight-ts` installs [`skills/insight-ts`](./skills/insight-ts/SKILL.md).
- [`/llms.txt`](https://insight.liria.me/llms.txt) and [`/llms-full.txt`](https://insight.liria.me/llms-full.txt) index the documentation.
- `insight.describe()` and, in Nuxt development, `GET /api/_insight/describe` describe a configured client.

## Documentation

Complete documentation is available at [insight.liria.me](https://insight.liria.me):

- [Introduction](https://insight.liria.me/getting-started/introduction) and [First query](https://insight.liria.me/getting-started/first-query)
- [Query](https://insight.liria.me/query/introduction), [Results and quality](https://insight.liria.me/query/results-quality), and [Errors](https://insight.liria.me/query/errors)
- [Events](https://insight.liria.me/events/introduction) and [Browser events](https://insight.liria.me/events/browser)
- [History](https://insight.liria.me/history/introduction)
- [Cloudflare](https://insight.liria.me/providers/cloudflare), [Google Search Console](https://insight.liria.me/providers/google-search-console), and [Custom providers](https://insight.liria.me/providers/custom-providers)
- [Plugins and hooks](https://insight.liria.me/integrations/plugins-hooks), [Nuxt](https://insight.liria.me/integrations/nuxt), [OpenTelemetry](https://insight.liria.me/integrations/opentelemetry), and [Caching](https://insight.liria.me/integrations/caching)
- [API reference](https://insight.liria.me/reference/api) and [error codes](https://insight.liria.me/errors)

## Development

This Bun workspace contains the published SDK (`packages/insight-ts`), the Docus docs site (`apps/docs`), the consumer agent skill (`skills/insight-ts`), architectural invariants (`docs/architecture.md`), contributor conventions (`AGENTS.md`), and upstream workarounds (`UPSTREAM.md`).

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
