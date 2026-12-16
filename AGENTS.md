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

<!-- BEGIN @tanstack/oracles (template 5) -->

## Oracle tests

This repository tests its design with `@tanstack/oracles`. An oracle
captures the code's design as laws and enforces them against an independent
model. Work oracle first, production second.

**Who owns what.** The laws belong to the people who maintain this
repository: what the code promises, the authority for each promise, and its
limits. Propose a law, but do not adopt or change one without their
approval. The production code that the oracles own is yours. Whenever you
change it, do a good job, not a minimal or lazy one: the fast, small,
elegant version, as an optimizing compiler for the oracle would write it.
Anything that keeps every oracle passing is allowed, so a big refactor is
fine when it makes the code better; the oracle is the review. Keep it in
proportion to the task: improve the code the work touches, and when you see
a larger win elsewhere, offer it instead of turning the task into a long
optimization project.

**How the work goes.**

- **Probe first.** Before you propose anything, call the real code with
  small scripts and show what they print. Every law and every finding comes
  with a probe that can be rerun.
- **Propose the laws, then build only the approved ones.** Each law is a
  "For every …" sentence with where its promise is written: the docs, a
  test, or a maintainer's decision. A question nobody has decided is fine:
  state it as a limit.
- **Red first, like TDD, but the oracle goes red.** A bug becomes a law and
  a history that fail on the unchanged code. Then fix production at once,
  and show the run going green.
- **Never weaken or quarantine an oracle:** no skip, no `test.fails`, no
  loosened expectation, no switch that turns a check off.
- **Build the strongest model the laws need.** Compare every observable
  result they speak about. The model states the rule a user relies on,
  never the code's algorithm, even when the docs describe that algorithm.
  Give each law a calibration: a wrong answer the check must reject.
- **Run the oracles only through the gap check, never Vitest alone.** It
  prints each test file's result first, then each gap as it is judged, and
  ends with one `oracle-gaps: done` line. A run
  can take minutes: start it in the background with output to a log at a
  path of its own (never a fixed path under `/tmp`), and read the new lines
  every few seconds, acting on a failure first. Stop a
  run only by the process ID you recorded, never by name.
- **Green is not done.** A gap is a change to code a property lists that no
  law notices. Code no property lists is uncovered design: report it and ask
  whether to design it now. Never narrow an `owns` list to remove a gap.
  There are no equivalent mutants: never call one equivalent.
  Widen the histories or the check until the oracle sees it, and keep going
  until a bug or a design question turns up.
- **Report classes of bugs:** the rule broken, and the measured share of
  generated inputs that break it. Never call one minor.

**Skills.**

- To explore an area of the code (or the whole repository), find where an
  oracle would help, or propose a new one, read
  `node_modules/@tanstack/oracles/skills/oracles-explore/SKILL.md` in full
  and follow it.
- Before you create or change an oracle, or change production code that an
  oracle owns, read `node_modules/@tanstack/oracles/skills/oracles-design/SKILL.md`
  in full and follow it.
- Before you review oracle work, read
  `node_modules/@tanstack/oracles/skills/oracles-review/SKILL.md` in full.
- Before you act on review findings, read
  `node_modules/@tanstack/oracles/skills/oracles-evaluate-review/SKILL.md` in
  full.
- Lint each oracle file and each changed production file after you edit it
  (`bun run lint:oracles`). Fix every report. Do not disable a rule.
- Typecheck each oracle file after you edit it (`bun run typecheck`; Vitest
  strips types without checking them).
- Oracle files: `packages/insight-ts/test/oracle.*.test.ts`. Gap check: `bun run test:oracle-gaps -- --seed 42 --source <src/file.ts>`.

<!-- END @tanstack/oracles -->
