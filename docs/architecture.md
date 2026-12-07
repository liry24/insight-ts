# Insight.ts architecture

Authoritative architectural invariants for contributors. Update this file in the same change when a boundary or invariant changes.

## Core

Core is the Metric query engine. It owns configuration validation, Scope resolution, query planning, bounded scheduling with per-caller abort handling, conservative Quality merging, comparisons, filled series, `describe()`, `validateConfig()`, hooks, and plugins. Events, History, and OpenTelemetry are plugins; Core imports none of them.

- **One query method.** `insight.query()` (or `insight.scopes.<name>.query()`) is the only data method. A query selects Metrics of one adapter; Metrics from two adapters fail with `INSIGHT_Q2005`. Queries never select a Provider or adapter, and native Provider IDs stay internal.
- **Strict module boundaries.** `diagnostics` imports only `nostics`. Core imports `diagnostics` but no events, History, Provider, Integration, or `@opentelemetry/api`. Events, History, and the Metric API depend only on Core; Providers may import event types. The browser client imports nothing, local or external. `packages/insight-ts/test/internal.architecture-boundaries.test.ts` and the bundle invariants in `scripts/measure-bundles.ts` enforce these.
- **One runtime dependency.** `nostics` (MIT) is the only runtime dependency. `insight-ts/browser` stays dependency-free.
- **Single-point runtime configuration.** `createInsight` throws structural configuration errors (`INSIGHT_C1xxx`). Credentials and `getAccessToken` callbacks are checked when a query executes (`INSIGHT_C1001`), so clients construct before secrets exist. `validateConfig(options)` and `insight.validateConfig()` report every structural problem and each Provider's `validate()` diagnostics without I/O.
- **Pure description.** `insight.describe()` returns JSON for every Scope, adapter, Metric (`aggregation`, `unit`, `sortable`, `description`), dimension (`type`, `operators`, `nullable`, `description`), History capability, and plugin `describe()` output, without I/O. `sortable` is descriptive only.

### Plugins and hooks

- **Shape.** A plugin is `{ name, setup(context) }`. `setup` runs once, in order, inside `createInsight` and returns `{ controller?, describe?, hooks? }`. A controller is exposed as `insight.<name>`; names are lower camel case, unique, and not reserved client properties.
- **Serving adapters.** `context.serve(adapter, resolver)` lets one plugin answer an adapter's `auto` and `history` queries. It is callable only during setup, and only one plugin may serve an adapter. `context.execute()` runs a live Provider execution through the scheduler.
- **Scheduler.** Live executions take one of 8 concurrency slots. Resolver executions take no slot but are still de-duplicated, so a resolver waiting for its own live executions cannot deadlock the scheduler. Concurrent identical executions share one Provider request.
- **Observe-only hooks.** Hooks run synchronously, their return values are ignored, and an exception a hook throws fails the query. Plugin hooks run in plugin order, then `createInsight({ hooks })`. `beforeQuery` fires once per validated query, including a comparison; `beforeAdapter` and `afterAdapter` fire per live Provider execution, and a shared execution reports how many `requests` it served; `onWarning` fires per merged warning before `afterQuery`; `onError` fires for every failure, including validation failures where only `scope` is known. History answers fire no adapter hooks.
- **History source.** `source: 'history'` on an adapter no plugin serves fails with `INSIGHT_H4002`.

### Query planning, time, and fidelity

- **Client clock only.** Every public timestamp requires RFC 3339 with an explicit offset, normalizes to UTC, and forms half-open `[from, to)` ranges; an offset-less literal is a type error. Logical time reads `createInsight({ now })` / `context.now()`, never `Date.now()`.
- **Relative ranges.** `time.last` (`m`, `h`, `d`, `w`) resolves against `now()`. Without a grain it is `[now − N, now)`. With a grain it ends with the current, incomplete bucket and covers the buckets of the duration, aligned in the query time zone; weeks start on Monday.
- **Filled series.** `fillMissing` requires `time.grain` (`INSIGHT_Q2006`) and rejects `groupBy`. The adapter receives neither `orderBy` nor `limit`; Core fills every bucket, then sorts (nulls last), then applies the limit.
- **Native projections and no row-proportional I/O.** External I/O may scale with Provider request groups, never per result row, Metric, or dimension value. A query-wide `aggregate` is never derived by reducing grouped or limited rows. Non-additive results stay non-additive unless a contract models safe composition.
- **Preserve Provider truth.** Sampling, approximation, row limits, incomplete data (`provisionalFrom`), and partial errors stay visible in `meta.quality` and `meta.freshness`. Built-in Providers report them as `INSIGHT_W6xxx` warnings; sampled data always carries `INSIGHT_W6001`.

### Diagnostics

- **One catalog.** Every error and warning is a `nostics` diagnostic with an `INSIGHT_<domain><number>` code, a `why`, a `fix`, and an entry on the error reference page at `https://insight.liria.me/errors#<code in lower case>`. Domains are `C1` configuration, `Q2` query, `E3` events, `H4` History, `P5` Provider, and `W6` quality warnings, which are reported in `meta.quality.warnings` and never thrown. `apps/docs/content/8.errors` is that one page, with a section per code.
- **Provider failures.** `ProviderError` extends `Diagnostic` with `INSIGHT_P5002` when retryable and `INSIGHT_P5001` otherwise, so `instanceof ProviderError`, `isProviderError`, `isInsightError`, and the catalog's `.is` checks all hold (see `UPSTREAM.md`). Built-in Providers turn a network failure that outlasts their retries into a retryable `ProviderError`.
- **Values or exceptions.** With `{ throw: false }`, Insight diagnostics resolve as `{ ok: false, error }`; aborts and unexpected exceptions, such as a bug in a custom adapter, still reject.
- **No implicit reporting.** The catalog has no reporters. Hosts decide what to print; the Nuxt module prints warnings only on its development server.

### Events

- **Plugin.** `eventsPlugin` (`insight-ts/events`) owns event definitions and destinations and exposes `insight.events.track()`. Event names and properties are typed from the plugin's definitions.
- **Trust boundaries.** Event properties use Standard Schema structurally and normalize to flat records of JSON scalars before delivery. `relayEvents(request, insight.events)` accepts JSON `POST` requests, rejects client-supplied system fields and unknown keys, validates the whole batch before delivering any event, and isolates per-request delivery.
- **Delivery guarantees.** Every destination receives each event; a destination that fails with a retryable `ProviderError` is retried once. Destinations are at-least-once, not transactional.
- **Writers are destinations.** Provider-side writers, such as `cloudflareAnalyticsEngineEvents({ binding })`, are event destinations, separate from the Providers that read the data back.
- **Browser client.** `insight-ts/browser` batches events to the relay with no dependency and reports its own errors with the same `INSIGHT_*` codes and documentation links.

### OpenTelemetry

- **Host-owned observability.** Applications own the OpenTelemetry SDK, exporter, and sampling. `otelPlugin` observes hooks only and opens `insight.query` and `insight.provider.execute` spans with `insight.*` attributes. Spans never record raw queries, filters, event properties, credentials, or PII. `activeTraceContext()` attaches the active trace to server events.

## History

History is **exact Metric materialization**, not a query-result cache:

- **Responsibilities.** An adapter declares what it can store exactly: `defineMetricAdapter({ history })` validates and records the additive Metrics, the dimensions, the grains it can capture, and the capture time zone as a metadata-only `HistoryCapability`. `historyPlugin({ storage, grains, adapters, scopes })` chooses what to store and owns capture, storage, and restoration (`src/history/materialize.ts`); a grain an adapter cannot capture is a configuration error. Only `sum` / `count` Metrics and ratios of them are stored; non-additive Metrics run live.
- **Read/write separation.** Only `history.sync()` writes partitions, stopping at the earlier of the current bucket and `meta.freshness.provisionalFrom`. Queries never write.
- **Two-layer answers.** A query is answered from History only when stored data can reproduce it exactly (stored Metrics and dimensions, no filter, the capture time zone, aligned boundaries, and an equal or coarser grain). History answers the contiguous stored prefix of the range and runs the rest as one live tail; stored data after a gap makes the whole query run live. Coarser stored grains are tried first.
- **Strict History source.** `source: 'history'` never queries the Provider: a query History cannot answer completely fails with `INSIGHT_H4002`.
- **Key-listing-free KV layout.** Targets hash `[scope, 'metrics', adapter, signature]`, partition daily (`hour` grain) or monthly (`day` grain) in the capture time zone, and track manifests under private `history:v5:*` keys, so `expire()` never lists keys. The `'metrics'` segment keeps stored targets stable. The storage shape is internal, with no alpha compatibility guarantee.

## Integrations and releases

- **Nuxt.** The Nuxt module evaluates `server/insight.config.ts` lazily on the first `useInsight()` call, so runtime secrets are never serialized at build time. It appends `historyPlugin` over the `insight` storage mount when History is enabled, routes the browser relay to `insight.events`, and generates `nuxt/server` handlers targeting Nitro 3 by default, with Nitro 2 storage and task imports isolated in `module.ts`. On the development server only, it serves `/api/_insight/describe` and prints each distinct quality warning once. It ships no UI.
- **Agent assets.** `skills/insight-ts/SKILL.md` and the documentation site's `/llms.txt` and `/llms-full.txt`, which Docus generates from `apps/docs/content` with the notes in `apps/docs/nuxt.config.ts`, describe the public API for coding agents; `packages/insight-ts/README.md` is the reference bundled in the npm package. Update them with the public API.
- **Releases.** Uppt owns release versions, release PRs, tags, and npm publishing metadata; never bump package versions manually on `main`. Keep Bun versions synchronized across `packageManager` and CI workflows.
