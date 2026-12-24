# Contributing to turnstile

## Dev loop

```sh
npm install
npm run ci           # ci:host (lint, format:check, typecheck, check:markers, check:links, test): host chain only; green on a fresh clone
npm run ci:installed # install:check: only after `npm run init` on a machine with installed artifacts
```

- `npm run lint`: ESLint (flat config, `eslint.config.mjs`)
- `npm run format` / `format:check`: Prettier (`.prettierrc.json`)
- `npm run typecheck`: `tsc --noEmit`, strict
- `npm run check:markers`: marker-drift guard (see below)
- `npm run check:links`: doc-link guard (relative links and anchors in README.md, CONTRIBUTING.md, AGENTS.md, docs/**)
- `npm run lint:fix`: ESLint with `--fix`
- `npm run init:copy`: the installer with real copies instead of symlinks
- `npm run init:check`: the installer drift check
- `npm run test:probe`: the probe harness (`scripts/probe/run.mjs`)
- `npm test`: `node --test --experimental-strip-types --experimental-test-isolation=none
tests/**/*.test.ts`, with 100% line/branch/function coverage enforced over
  `src/`, `opencode/turnstile.ts`, and `claude-code/bin/turnstile-hook.ts` via node:test's built-in thresholds, so no coverage
  extension is needed. `--experimental-test-isolation=none` makes a green suite deterministic, so a
  red branch report is a real never-executed decision, never a merge artifact.
  `npm test` is the sole coverage authority; `scripts/branch-coverage.mjs` is
  a diagnostic, never a work queue. `scripts/` sits outside the gate; the
  Claude Code hook entry `claude-code/bin/turnstile-hook.ts` is covered.

The runtime and test-suite floor is Node >= 22.13 (`node:sqlite` /
`DatabaseSync` ships unflagged from 22.13; `--experimental-test-isolation`
shipped in v22.8.0 and `--experimental-strip-types` predates it); the
package declares `engines: { "node": ">=22.13" }` to match.

`npm run test:differential` is the required check for any change claimed to
be behavior-preserving: it drives HEAD's `src/` through identical inputs and
records the outputs (sqlite-only, `mode=self`), so a behavior snapshot is
produced by a command, not by eye; it runs outside the `npm run ci` chain.
See `docs/usage/differential-characterization.md` for the scenario list.

## Repo rules

1. **Marker drift:** the regex literals in `src/markers/markers.ts` and the
   marker examples in `docs/usage/markers.md` (the canonical block),
   `agents/*.md`, and the policy
   templates in `src/policy/policy.ts` are synced by `scripts/check-markers.mjs`,
   which extracts the literals by name and asserts every example parses.
   Edit all sides together; `prettier-ignore` comments on the literals
   keep them single-line so the extraction keeps working.
2. **Erasable TypeScript only:** `src/` and `tests/` must stay erasable TS
   (no enums, namespaces, or parameter properties): the test harness runs
   the real source through `node --experimental-strip-types`.
3. **Verified host shape:** the plugin targets the OpenCode v2
   promise-plugin shape (`{ tool.hook, session.hook, permission.hook,
event.subscribe }`, with permission registered when the host exposes it),
   verified against opencode v2.0.22. Do not assume hooks, events, or
   payload fields not already handled in `src/util/types.ts` without verifying
   them against a real host.

   The Claude Code adapter (`claude-code/`; its distribution decision
   record lives in docs/architecture/claude-code.md) has its own contract
   (exit-2 deny, fail-open); its docs live in docs/architecture/claude-code.md
   and docs/architecture/claude-code-hooks.md.

4. **Fail-open contract:** hook bodies are guarded; internal errors are
   journaled and the tool call proceeds. The only deliberate throws are
   `BlockError` instances with the `BLOCKED by turnstile:` prefix. New
   enforcement paths must follow this.
5. **Config:** defaults live in `src/config/config.ts`; unknown keys fail the
   plugin load with an error naming every offending key
   (`schemas/turnstile.schema.json` is the valid-key reference). With no
   config file and no env vars, behavior must be identical to the documented
   defaults.
6. **Dependencies:** zero runtime dependencies is a stated feature;
   devDependencies are tooling only.

Rules for shipped artifacts and docs:

7. **Shipped scripts are dependency-free:** `scripts/*.mjs` and `bin/cli.mjs`
   import only `node:` builtins; they run from `npx opencode-turnstile`
   without a repo clone. Do not add imports beyond Node builtins, and keep
   the publish artifact aligned with `package.json` `files` (verify with
   `npm run pack:dry`).
8. **Shipped agent definitions treat config values as defaults, not
   constants:** where `agents/*.md` names a path or count backed by a config
   key, the instruction defers to a value given in the dispatch prompt and
   names the key. See the "Enforcement behavior" section of AGENTS.md; when
   a config default changes, check `agents/*.md` in the same change set.
9. **Architecture docs stay in sync:** `docs/architecture.md` (the entry
   point, with section files under `docs/architecture/` and
   `docs/images/*.svg` rendered from `docs/diagrams/*.d2`) is the living
   architecture reference. When a change alters what it describes (module
   map, hook surface, gates/`GateState`, journal/replay, config surface),
   update the D2 source (never the SVG), re-render with
   `d2 --theme 200 <docs/diagrams/X.d2> <docs/images/X.svg>`, update the
   prose, and commit source + SVG + doc in the same change set. Diagrams
   cite real function/hook/field names; a stale name is a docs bug. See the
   "Architecture docs" section of AGENTS.md for the full trigger list.
10. **Writing style:** ISO 24495-1 applies to all prose; em dashes are used
    sparingly (see AGENTS.md §"Writing style" for the rule).

## Tests

Tests live in `tests/` and run the real plugin source against a fake host
(`tests/support/helpers.ts`) with injected temp `home`; no test writes to
the real journal home. When changing behavior, update the goldens in
`tests/journal/default-golden.test.ts` deliberately: they pin journal entry shapes,
trace format, and the exact block messages.

## Release checklist

- At release: bump `HOST_COMPAT` in `src/hooks/host-compat.ts` when a new opencode
  was tested, update the compatibility matrix in `docs/architecture/claude-code.md`
  (including the tested list), and run `npm run ci`.
- `CHANGELOG.md` is updated by the gh-release skill as part of cutting a
  release: the `## [Unreleased]` section is renamed to the new version,
  populated, and a fresh empty `## [Unreleased]` is opened.

## Commit style

Conventional messages (`feat:`, `fix:`, `refactor:`, `docs:`, `chore:`).
Keep each commit green under `npm run ci`.

## Dogfooding

Turnstile is developed with turnstile: feature work on this repo is expected
to run through the plugin's own pipeline (planner → plan-reviewer → executor
→ test-runner → reviewer) with the gates and journal on, and to land via the
same evidence rules it enforces on users. Hand-edits are fine for docs,
formatting, and trivial fixes; if a change skips the pipeline, say so in the
commit body. The statistics in `docs/usage/field-tested.md` ("Field-tested
on itself") show what the journal records about this in practice.

That includes published evidence: `.github/workflows/turnstile-evidence.yml`
is a copy of `examples/turnstile-evidence.yml` with two deltas: the
substitution (`node scripts/evidence.mjs` instead of the published CLI, so
the tree validates itself) and an added header comment explaining the
copy. Edit the example and re-copy it in the same change set;
drift between the two is drift in what consumers install.
