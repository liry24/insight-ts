# Test suite notes

Tests act as executable product contracts: an internal refactor must not force edits to `oracle.*.test.ts`, `types.*.test-d.ts`, or `scripts/test-consumers.ts` unless a public contract changed intentionally.

- **Assert behavior, not source shape.** Verify returned values, `InsightError` / `ProviderError` codes, I/O counts, and deterministic outputs using fixtures and an injected clock (`createInsight({ now })`).
- **Suite layout.** By file prefix: `oracle.*` (TanStack Oracles property/model/calibration suites owning all runtime modules under `src/`), `types.*.test-d.ts` (type inference, checked by Vitest's typecheck), `integration.nuxt.test.ts` (Nuxt production build E2E), `internal.architecture-boundaries.test.ts` (AST import boundaries), `internal.docs-parity.test.ts` (error docs parity), `live.providers.test.ts` (opt-in live Provider checks), and `benchmark/*.bench.ts` (hot paths and scale cases).
- **Oracles workflow.** Run `bun run test:oracles` for fast oracle execution, `bun run lint:oracles` to enforce `@tanstack/eslint-plugin-oracles`, and `bun run test:oracle-gaps -- --seed 42 --source <src/file.ts>` to run mutation gap analysis.
- **Public types against the build.** `types.public.test-d.ts` imports entrypoints by package name. `tsconfig.json` maps those names to `src/`; `tsconfig.dist.json`, run by `bun run typecheck`, checks the same file against `dist/*.d.ts` with `exactOptionalPropertyTypes: false`, as a consumer's default compiler options would.
- **Build prerequisite.** `integration.nuxt.test.ts`, the `dist` typecheck, and `scripts/test-consumers.ts` consume the built `packages/insight-ts/dist/` package—run `bun run build:sdk` first. You can filter consumer checks by name (e.g., `bun packages/insight-ts/scripts/test-consumers.ts core-ts7 nuxt-nitro3`).

## Live Provider checks

`live.providers.test.ts` is excluded from `bun run test` by `vitest.config.ts` and runs only via `INSIGHT_LIVE=1` (`bun run test:live`), skipping Providers whose env vars (see `.github/workflows/live.yml` and `live.providers.test.ts`) are unset. In CI, Search Console authenticates via GitHub OIDC Workload Identity Federation without static keys:

1. Enable Search Console and IAM Service Account Credentials APIs on the GCP project.
2. Create a keyless service account and add it to the Search Console property as a Restricted user.
3. Configure a GitHub OIDC Workload Identity Pool (`https://token.actions.githubusercontent.com`) restricted to this repo, granting `roles/iam.workloadIdentityUser` for subject `principal://iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/<pool>/subject/repo:liry24/insight-ts:environment:live`.
4. Populate `GOOGLE_WORKLOAD_IDENTITY_PROVIDER` and `GOOGLE_SERVICE_ACCOUNT` in the protected `live` environment.
