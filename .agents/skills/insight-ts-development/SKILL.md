---
name: insight-ts-development
description: Implement, review, or extend Insight.ts core queries, Providers, History, events and the browser relay, the Nuxt module, and package exports without breaking its architectural boundaries.
---

# Insight.ts development

Read `AGENTS.md`, `docs/architecture.md`, `UPSTREAM.md`, and the target package entrypoint before changing Insight.ts behavior or public APIs; follow the design, dependency, and testing rules in `AGENTS.md` and `packages/insight-ts/test/README.md`.

## Workflow

1. Trace every contract change from the public entrypoint through implementation, tests, `docs/architecture.md`, `apps/docs`, and `README.md`.
2. Reuse core primitives (`core/shared.ts`, `core/errors.ts`, `core/zoned.ts`, `diagnostics/catalog.ts`) and runtime-native Web APIs before adding helpers or dependencies. Every new error or warning gets an `INSIGHT_*` code in the catalog and an entry on the single error reference page, `apps/docs/content/8.errors/00.index.md`.
3. Keep the consumer agent assets current: `skills/insight-ts/SKILL.md`, the `llms` notes in `apps/docs/nuxt.config.ts`, and `packages/insight-ts/README.md`.
4. Implement only real capabilities without speculative options or compatibility shims.

## Git and verification

- Branch from `main`, use Conventional Commits PR titles (`feat:`, `fix:`, `perf:`, `refactor:`, `docs:`, `chore:`), and target squash merge. For stacked PRs, stack sequentially and rebase cleanly after predecessor merges.
- Run `bun run format:check` for docs-only changes; otherwise run targeted Vitest files while iterating and `bun run check` (`format:check`, `build:sdk`, `lint`, `workspace:check`, `unused`, `typecheck`, `test`, `build:docs`, `test:consumers`) before handoff.
- Inspect the packed tarball and `test-consumers` output whenever package exports or build outputs change.
