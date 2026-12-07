# Upstream workarounds

Code that exists solely for an upstream bug, gap, or transition; delete each entry in the same change that removes the workaround.

## Nitro 2 import switch

- **Files:** `packages/insight-ts/src/integrations/nuxt/module.ts` (`serverTemplate`, `syncTemplate`),
  `packages/insight-ts/src/integrations/nuxt/nitro.ts` (`configureNitro`),
  `packages/insight-ts/scripts/test-consumers.ts` (`nuxt-nitro2`).
- **Reason:** Nuxt 4.7 builds with Nitro 2 (`nitropack`) by default and treats Nitro 3 as
  experimental. `nuxt/server` covers handlers and runtime config but not storage or tasks, which
  come from `nitropack/runtime` on Nitro 2 and from `nitro/kv` and `nitro/task` on Nitro 3. Nitro 2
  also mounts storage under `nitro.storage` rather than `nitro.kv`.
- **Remove when:** Nuxt builds with Nitro 3 by default and Insight.ts drops Nitro 2 support.

## nostics registry tags on `ProviderError`

- **Files:** `packages/insight-ts/src/core/errors.ts` (`ProviderError`, `registryTags`).
- **Reason:** nostics 1.4 recognizes a diagnostic in a registry's `.is` checks only by a private
  symbol tag that the registry's own code handles attach, and offers no way to register a
  `Diagnostic` subclass. `ProviderError` copies the tags from a catalog-built `INSIGHT_P5001`
  diagnostic so `insightDiagnostics.INSIGHT_P5001.is(error)` and `isInsightError` hold for it.
- **Remove when:** nostics supports branding subclasses or constructing registry diagnostics with a
  custom class.

## Nitro configuration typing in the module hook

- **Files:** `packages/insight-ts/src/integrations/nuxt/nitro.ts` (`NitroConfig`).
- **Reason:** The `nitro:config` hook is typed for the Nitro 2 builder, while the module must also
  write the Nitro 3 `kv` mount. A local interface describes only the fields both versions share.
- **Remove when:** Nuxt types the hook for the active builder.

## `nitro.storage` in test fixtures

- **Files:** `packages/insight-ts/test/fixtures/nuxt-history/nuxt.config.ts`.
- **Reason:** `NuxtConfig['nitro']` falls back to `NitroConfigFallback`, which lacks `storage` until
  Nuxt generates the builder's type augmentations, so the fixture asserts the config type.
- **Remove when:** `defineNuxtConfig` types `nitro.storage` before `nuxt prepare` runs.

## Nitro 3 release candidate in consumer tests

- **Files:** `packages/insight-ts/scripts/test-consumers.ts` (`nuxt-nitro3`).
- **Reason:** Nitro 3 is published only as release candidates, so the consumer test pins
  `nitro@3.0.261103-rc` with `@nuxt/nitro-v3-server`.
- **Remove when:** Nitro 3.0.0 is released; then pin the stable version.

## Bencher report format

- **Files:** `.github/workflows/benchmarks.yml` ("Adapt benchmark results for Bencher").
- **Reason:** Bencher 0.6.12's `js_vitest` adapter reads Vitest 4 JSON, so the workflow converts
  Vitest 5 benchmark output with `jq`.
- **Remove when:** Bencher's adapter reads Vitest 5 JSON.

## TypeScript 6 in the workspace

- **Files:** `apps/docs/package.json` and `packages/insight-ts/package.json` (`typescript`).
- **Reason:** `vue-tsc`, which type-checks the documentation site, does not support TypeScript 7.
  The SDK's packed types are still checked with TypeScript 7 by `scripts/test-consumers.ts`
  (`core-ts7`, `nuxt-nitro3`).
- **Remove when:** `vue-tsc` supports TypeScript 7; then move the workspace to TypeScript 7.

## Release PR lockfile regeneration

- **Files:** `.github/workflows/release.yml` ("Update release PR lockfiles").
- **Reason:** Uppt `v0.6.9` bumps `package.json` versions on `release/v*` PRs without regenerating
  `bun.lock`, causing `bun ci` (`--frozen-lockfile`) to fail until `bun install --lockfile-only --ignore-scripts`
  updates and commits `bun.lock`.
- **Remove when:** Uppt regenerates `bun.lock` on version bumps or supports a post-bump lockfile hook.
