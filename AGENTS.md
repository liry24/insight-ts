# Insight.ts development

> Broadly designed, narrowly implemented, minimally configured, runtime-native.

Design for plausible future Provider shapes without adding speculative abstractions; ask callers only for inputs the SDK cannot derive.

## Design and architecture

`docs/architecture.md` defines the authoritative invariants and boundaries; read it before changing public contracts, Providers, History, integrations, packaging, or release mechanics, and update it in the same change.

- **Web standards first.** `nostics` (MIT) is the only runtime dependency of `packages/insight-ts`, and `insight-ts/browser` has none; add no others. Accept minimal structural interfaces (Standard Schema, `getItem`/`setItem`/`removeItem` KV, Web `Request`) over library lock-in.
- **Minimal, explicit surface.** Keep public exports small, validate configuration at boundaries, and never surface bare `TypeError`/`RangeError` for user input. Every error and warning is an `INSIGHT_*` diagnostic from `src/diagnostics/catalog.ts` with a fix and an entry on the error reference page, `apps/docs/content/8.errors/00.index.md`.
- **One config point.** Configure Providers per client/Scope (`server/insight.config.ts` in Nuxt); application code invokes capability methods only.
- **Clock and runtime discipline.** Never read `Date.now()` for logical time (use `createInsight({ now })`). Write server integration against `nuxt/server` and Nitro 3, keeping Nitro 2 differences confined to generated imports. Preserve sampling, freshness, incomplete-data warnings, and exact History materialization semantics.
- **Upstream workarounds.** Record every upstream workaround in `UPSTREAM.md` with affected files and its removal condition.

## Dependencies and verification

- **Bun workspace.** Reproduce the lockfile with `bun ci`. Add or remove dependencies only via `bun add` / `bun remove` in the owning workspace. (Renovate updates manifests and regenerates `bun.lock` with the pinned Bun after rebasing; never delete `bun.lock` to resolve conflicts.) Keep manual Bun upgrades synchronized across `packageManager` and CI workflows.
- **Verification.** Run `bun run format:check` for docs-only changes and `bun run check` before handing off source, config, packaging, or generated-output changes.

## Testing and documentation

- Follow `packages/insight-ts/test/README.md`. Assert observable outputs, error codes, packed consumer compatibility, trust boundaries, and I/O counts (never source shape, and never I/O per row/metric/dimension). Default tests use deterministic fixtures; live Provider checks are explicit opt-ins.
- **MIT license hygiene.** Verify dependency licenses before adding tooling or dependencies, and preserve required notices when deriving third-party code.
- Update `apps/docs`, affected `README.md` files, and `skills/insight-ts/SKILL.md` in the same change whenever public API, configuration, entrypoints, Providers, or integrations change.
