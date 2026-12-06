# Insight.ts architecture

Authoritative architectural invariants for contributors. Update this file in the same change when a boundary or invariant changes.

## Core and capability contracts

Core is capability-agnostic: it owns Scope resolution, bounded concurrency, per-caller abort handling, generic capability execution, conservative Quality merging, event validation/delivery, the browser relay, and the instrumentation port without classifying capabilities into a closed union.

- **Logical Scopes, opaque Providers.** `insight.scope(name)` isolates capabilities and event destinations by analysis boundary. Queries never select a Provider or adapter; native Provider IDs and cursors stay internal.
- **Strict module boundaries.** Core imports no capability helper, History, Provider, Integration, or `@opentelemetry/api`. Capability helpers and History depend only on Core. The browser client imports only Core errors. Enforce these via `packages/insight-ts/test/internal.architecture-boundaries.test.ts`.
- **Single-point runtime configuration.** Credentials and `getAccessToken` callbacks are validated on query execution so clients construct before secrets exist. Clients never expose unconfigured capability methods.

### Query planning, time, and fidelity

- **Client clock only.** Every public timestamp requires RFC 3339 with an explicit offset, normalizes to UTC, and forms half-open `[from, to)` ranges. Logical time reads `createInsight({ now })` / `context.now()`, never `Date.now()`.
- **Native projections and no row-proportional I/O.** External I/O may scale with Provider request groups, never per result row, metric, or dimension value. Query-wide `aggregate` must never be derived by reducing grouped or limited rows. Future funnel, retention, unique, or percentile results remain non-additive unless a contract explicitly models safe composition.
- **Query-bound pagination.** Pageable capabilities encode only the native cursor and an unsigned SHA-256 binding hash covering Scope, capability, normalized query, and adapter; the caller resends the same query plus `cursor`, so cursors never alter query scope or require a signing key. Multi-adapter pagination is intentionally unsupported (`UNSUPPORTED_OPERATION`).
- **Preserve Provider truth.** Sampling, approximation, row limits, incomplete data (`provisionalFrom`), and partial errors remain visible in `meta.quality` and `meta.freshness`. All failures throw `InsightError` (with `ProviderError` capturing native status, code, and retryability).

### Events and OpenTelemetry

- **Trust boundaries.** Event properties use Standard Schema structurally (no runtime dependency) and normalize to flat records of JSON scalars before delivery. `relayEvents()` accepts JSON `POST` requests, rejects client-supplied system fields and unknown keys, validates the whole batch before delivering any event, and isolates per-request delivery.
- **Delivery guarantees.** `track()` retries a destination once on retryable `ProviderError`; destinations are at-least-once rather than transactional.
- **Host-owned observability.** Applications own the OpenTelemetry SDK, exporter, and sampling. Instrumentation spans use `insight.*` names/attributes and never record raw queries, filters, event properties, credentials, or PII.

## History

History is **exact Metric materialization**, not a query-result cache:

- Only `'sum'` / `'count'` Metrics and ratios derived from them are stored (plus non-time dimensions declared on `history`); Logs, Traces, and non-additive Metrics always run live.
- **Read/write separation.** Only `history.sync()` writes partitions, stopping at the earlier of the current bucket or `meta.freshness.provisionalFrom`. Queries never write; they answer from storage only when stored data reproduces the query exactly (matching Metrics, dimensions, no filter, timezone, aligned boundaries, and equal or coarser UTC grain), filling up to three uncovered gaps live.
- **Key-listing-free KV layout.** Targets hash `[scope, capability, adapter, signature]`, partition daily (`hour` grain) or monthly (`day` grain) in the capture timezone, and track manifests under private `history:v5:*` keys so `expire()` never needs KV key listing. Storage shape is internal with no alpha compatibility guarantee.

## Integrations and releases

- **Nuxt and UI.** The Nuxt module evaluates `server/insight.config.ts` lazily on first `useInsight()` execution (so runtime secrets are never build-time serialized), generates `nuxt/server` handlers targeting Nitro 3 by default (isolating Nitro 2 storage/task import differences cleanly in `module.ts`), and ships no UI.
- **Releases.** Uppt owns release versions, release PRs, tags, and npm publishing metadata; never bump package versions manually on `main`. Keep Bun versions synchronized across `packageManager` and CI workflows.
