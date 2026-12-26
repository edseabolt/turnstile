# AGENTS.md (turnstile)

## Branching & releases (standing instruction, Oct 2026)

- `dev` is the default and the only primary development branch; it is
  GitHub-protected (required `ci` status check, no direct pushes). All work
  lands in `dev` via PR: never push directly, never commit to `main`.
- `main` is release-only. It is promoted exclusively by a `dev` → `main`
  PR that a human merges deliberately. Do not merge anything into `main`,
  and do not click through a dev→main PR merge, unless the user asks
  explicitly in the session.
- Keep local `main` as a read-only mirror of `origin/main`; branch feature
  work from `dev`.

## What this repo is

OpenCode v2 promise-plugin: `opencode/turnstile.ts` is the thin entry point
the host loads; behavior lives in focused modules under `src/`, one boundary
per directory (`src/adapter/` holds the host-free gate core and the OpenCode
vendor adapter). A second adapter under `src/adapter/claude-code/`
(distributed as the `claude-code/` plugin directory, ADR 0001) enforces a
two-gate profile on Claude Code. The authoritative module map (every file + responsibility)
is `docs/modules.md`; do not hand-copy it here.

The plugin mechanically enforces an agent pipeline (planner → plan-reviewer →
executor → test-runner → reviewer). The orchestrator policy is injected
into the parent session at runtime by the plugin (from `src/policy/policy.ts`),
primarily via the `session.context` channel with the `execute.after` hook
as the fallback re-supply, rather than written to any instructions
file at install time; a fresh install can never lose it; per-agent
instruction lines live in each `agents/<name>.md`.

The plugin and pipeline subagent definitions are installed by
`npm run init` (symlinks by default, `--copy` for real copies; manifest:
`install.json`), making this repo the source of truth for
`~/.config/opencode/plugin(s)`, `~/.config/opencode/agents`, and
`~/.config/opencode/skills` (the twelve vendored skills `turnstile-init`,
`turnstile-on`, `turnstile-off`, `turnstile-evidence`, `turnstile-config`,
`turnstile-status`, `turnstile-log`, `turnstile-migrate`, `turnstile-prov`,
`turnstile-prov-views`, `turnstile-review`, and `turnstile-stats`).
The subagent definitions the pipeline dispatches (planner, plan-reviewer,
executor, test-runner, reviewer, debugger) ship as examples in
`agents/`;
`npm run init` links or copies them into `~/.config/opencode/agents/`;
the shipped definitions carry no `model:` frontmatter: subagents inherit
the dispatching session's model, and per-agent pins belong in
`~/.config/opencode/opencode.json` under `agents.<name>.model`; installs
never carry user state.

`--print-model-config` optionally prints a ready-to-paste `{"agents": {…}}`
model snippet (repeatable `--model [name=]provider/model[#variant]` seeds;
model ids may be multi-segment, e.g. `oMLX/oQ/GLM-5.3-Flash-oQ4-mtp`;
`--validate` checks concrete specs against `opencode models` and exits 1 on a
miss; `--model`/`--validate` given without `--print-model-config` exit 2) and
writes nothing: `install.mjs` prints the snippet and short-circuits before
any manifest work (see `docs/usage/install-opencode-agents.md`).

Verification tooling: ESLint + typescript-eslint (lint), Prettier
(format), `tsc` strict (typecheck), and `scripts/check-markers.mjs` (marker
drift). `npm test` enforces 100% line, branch, and function coverage over
`src/`, `opencode/turnstile.ts`, and `claude-code/bin/turnstile-hook.ts` via node:test's built-in V8 coverage thresholds
(100 for lines, branches, and functions) with `--experimental-test-isolation=none`. That is fully
deterministic on a green suite: a red branch report is a real
never-executed decision, never a merge artifact. `scripts/` sits outside
the gate; the Claude Code hook entry `claude-code/bin/turnstile-hook.ts`
is covered:

```
npm run ci           # ci:host (lint -> format:check -> typecheck -> check:markers -> check:links -> test): host chain only
npm run ci:installed # install:check: install-drift, run after npm run init
```

## Coding practices

These rules are enforced on every change, not aspirational. A review that
spots a violation rejects the change or refactors it in the same change set;
"cleanup later" is not an option.

### Writing style: ISO 24495-1 (standing instruction, Nov 2026)

All prose written in this repo must follow ISO 24495-1 (Plain language,
Part 1: Governing principles and guidelines). This applies everywhere prose
is written: documentation (README, `docs/`), docstrings/JSDoc, code comments,
commit messages, and agent/skill definition text. Prioritize the standard's
core principles: write for your readers, keep it findable and usable, and
say only what's needed, nothing more.

Em dashes are a taste rule on top of the standard: use them sparingly, at
most one per document, and only for a genuine break no comma, colon,
parenthesis, or sentence split can carry. The routine appositive pattern
(a qualification set off by a pair of em dashes) is rewritten as a colon,
commas, parentheses, or a split sentence. This applies to the same surfaces
as the paragraph above.

### Functional design (function size cap)

Functions should be small, focused, and easy to understand. Hard guideline:
**a function is at most 20–30 lines** (clean-code best practice; the tighter
20 is the target, 30 is the ceiling before a refactor is mandatory). If a
function exceeds it, break it down by the concerns inside it; extraction is
not optional past the ceiling. A function that needs a comment to explain its
structure is already too big. (In this repo, behavior already splits one
concern per file under `src/`; keep new logic in the boundary that owns it,
not in `opencode/turnstile.ts`, which stays a thin entry point.)

### DRY (don't repeat yourself)

No duplicated logic. The same decision, rule, constant, or transformation
lives in exactly one place; a second occurrence of non-trivial logic is a
defect, not a shortcut. Concretely in this repo:

- A value already derived in one boundary is passed in, not recomputed in
  another (e.g. a computed path or count is threaded as a parameter, not
  rebuilt at each call site).
- Marker syntax, config defaults, and policy text each have one canonical
  source (`src/markers/markers.ts`, `src/config/config.ts`, `src/policy/policy.ts`); anything that
  needs them imports or is checked against the source by
  `scripts/check-markers.mjs`; never copy them by hand.
- When a repeated block appears a third time, extract it in the same change
  set that added it. A comment like "keep these in sync" marks a DRY
  violation to fix, not a convention to follow.

### Architectural alignment (SOLID)

Follow SOLID principles. Each module or component should have a single,
well-defined responsibility. Avoid tight coupling between modules. (The
`src/` boundaries are the architecture: `src/gates/` decides, `src/markers/`
parses, `src/state/` remembers, `src/state/ledger.ts` persists and evicts, `src/journal/`
persists, the `src/hooks/` modules carry the per-surface hook bodies, and
`src/hooks/setup.ts` wires.
Dependencies flow one way; no cycles. New behavior extends existing
boundaries through their exported interfaces: a boundary is never reached
into or bypassed to avoid touching its API.)

### Security

- Never store secrets in code
- Validate all user input
- Use parameterized queries for database operations
- Keep dependencies updated

### Performance awareness

Write efficient code by default. Profile before optimizing. Avoid premature
optimization but be mindful of algorithmic complexity.

### Testing

Write tests for critical paths and complex logic. Aim for high test coverage
on business logic. Use descriptive test names that explain the expected
behavior. All tests should have docstrings too. (The gate state machine in `src/state/state.ts` and `src/markers/markers.ts` is
the critical path; the harness is `node:test` with
`--experimental-strip-types --experimental-test-isolation=none`, wired into `npm run ci`.
Coverage is enforced at 100% lines, branches, and functions over `src/`,
`opencode/turnstile.ts`, and `claude-code/bin/turnstile-hook.ts` by the same command: a coverage extension is not needed, the
Node test runner's built-in thresholds gate it, and with `--experimental-test-isolation=none`
a green suite is deterministic: a red branch report is a real
never-executed decision, never a merge artifact. `scripts/` sits outside
the gate; the Claude Code hook entry `claude-code/bin/turnstile-hook.ts`
is covered.)

### Error handling

Handle errors explicitly and provide meaningful error messages. Log errors
appropriately without exposing sensitive information to users. (This repo's
contract: fail open; journal internal errors, never throw from hooks except
the deliberate `BLOCKED by turnstile:` enforcement messages. The two
fail-closed startup guards are a bounded exception outside the hook bodies;
see the enforcement behavior section.)

### Intentional commenting

Write comments only when necessary. Code should be self-explanatory through
clear naming and structure. Comments should explain "why" not "what".
(All functions carry Google-standard JSDoc with fully typed parameters and
returns; the doc comment atop `opencode/turnstile.ts` is a contract-level summary
pointing at `docs/architecture.md` (the entry-point index into the
section files under `docs/architecture/`), the authoritative detailed
reference.)

Comments and docstrings must be self-contained: a reader without the plan,
the issue, or this session's context must still understand them. Never
reference chunks, acceptance criteria, plan files, or issue numbers in
source comments, docstrings, or test titles; those citations belong in the
plan file and the commit message, not the code.

### Naming conventions

Use descriptive, self-documenting names for variables, functions, and
classes. Follow language-specific conventions (camelCase for TypeScript).

### Formatting

Follow language-specific formatting standards. Use consistent indentation
and spacing. (Enforced mechanically by Prettier, `npm run format`, except
the marker regex literals in `src/markers/markers.ts`, which are `prettier-ignore`d
because `scripts/check-markers.mjs` extracts them as single lines.)

### Dependencies

Minimize the use of external dependencies. Only add dependencies that are
absolutely necessary for the project. (Zero runtime dependencies is a
stated feature; devDependencies are tooling only.)

## Plugin contract (do not break silently)

- Module shape: default export `{ id: "turnstile", server, setup }`. `id`
  must stay `"turnstile"`. `server` is a legacy v1 shim kept only for loaders
  that require it; the factory is exported as `turnstile`.
- `src/` and `tests/` must stay erasable TypeScript (no enums, namespaces,
  parameter properties); the test harness runs the real source through
  `node --experimental-strip-types`.
- Host API is the v2 shape
  `{ tool.hook, session.hook, permission.hook, event.subscribe }`, verified
  against opencode v2.0.22. If hooks don't fire, check the host version before
  assuming a logic bug.
- `docs/architecture.md` is the entry point to the authoritative reference
  for enforced contracts (the section files live under `docs/architecture/`);
  the doc comment atop `opencode/turnstile.ts` is a contract-level summary that points
  at it, and its module list must track `src/`.
- `docs/index.md` is the global documentation root (the card map);
  `docs/architecture.md` remains the entry point to
  the architecture section files under `docs/architecture/`.

## Enforcement behavior (easy to regress)

- Fail-open by design: every hook body is guarded; internal errors are
  journaled, never block tool calls. Only deliberate `BLOCKED by turnstile:`
  errors throw. Keep that distinction when editing hooks.
- Startup-guard exception (deliberate, bounded): plugin setup runs two
  fail-closed guards once per process, before the journaler is constructed
  (`src/journal/startup-guards.ts`). The migration guard blocks a session
  start while legacy manifest journal files sit beside an absent or empty
  database; the writability probe blocks a start whose database cannot take
  writes. Both share the `TURNSTILE_SKIP_STARTUP_GUARDS=1` bypass and both
  name the fix in their message. The fail-open contract above is about hook
  bodies and still holds: these two conditions at session startup are the
  only fail-closed paths in the plugin, and a persisted dropped-writes
  counter is read then reset at startup so a degraded window is re-announced
  once (`N` = the window since the last announcement). The database open
  boundary adds three open-path hard stops of the same style (version guard,
  foreign-table guard, table-shape check in `src/journal/shape-guard.mjs`):
  a stamped file whose table columns do not match the build's DDL is refused
  with "Move or delete the file" guidance.
- Journal replay: `GATE: PASS` entries from `~/.turnstile/opencode/turnstile.jsonl`
  and the per-session `sessions/<parentID>.jsonl` sinks restore gate state on
  restart (the newest `replayTailLines` lines, default
  2000, walked across journal generations newest-first and merged
  ts-ordered across sinks), and plan-reviewer
  `VERDICT: APPROVE` entries restore the plan-approval gate the same way.
  A new user prompt resets the session's gate state, unless
  `continuationCarry` re-arms the one-prompt grace for a same-worktree/branch
  continuation carrying earned credit (a journaled `GATE: PASS` or a credited
  reviewer `VERDICT: APPROVE`; a retired plan-bound task whose review was
  interrupted mid-flight (green gate, ≥1 counted reviewer dispatch or a
  waived reviewer round, no credited approval) carries the same way,
  journaled as a `recovery: true` continuation row); replay-time
  `refusedApprove:true` last-wins
  suppression still outranks the carried approval.
- Marker regexes (`GATE: PASS|FAIL tests=…`, `VERDICT: APPROVE|BLOCK …`) are
  parsed from task results and child-session text, and the plan-shape gate
  also parses the canonical no-decomposition declaration
  (`NO_DECOMPOSITION_RE`, its example in the marker card). Changing marker
  syntax requires updating both the regexes here and the marker examples in
  the validated sources. README.md carries no marker examples; the canonical
  marker-example block lives in `docs/usage/markers.md`; the validated
  sources are `docs/usage/markers.md`, `agents/*.md`, and
  `src/policy/policy.ts`, checked together by `scripts/check-markers.mjs`.
- The read-counter keys off the parent session (`childToParent` map); state
  is per parent, not per child subagent session.
- Shipped agent definitions (`agents/*.md`) must treat configured values as
  defaults, not constants: where a definition names a path that maps to a
  config key (`.opencode/plans/` → `plansDir`), the surrounding instruction
  must say to honor a path given in the dispatch prompt and name the
  config key so a customized setup doesn't strand the agent. Frontmatter
  permission rules that mirror a default (planner's `.opencode/plans/**`
  allow) carry a comment stating they must be updated when the key changes.
  `.opencode/knowledge/` is exempt: it is a repo-local convention, not a
  turnstile config key. When a config default changes, check `agents/*.md`
  phrasing in the same change set.

## Operational notes

- Journals live outside the repo under the turnstile home `~/.turnstile`
  (override with the absolute-only `TURNSTILE_HOME`; the OpenCode family
  nests under `opencode/`, the Claude Code adapter's under `claude-code/`;
  the pre-rename `~/.local/share/turnstile` and
  `~/.local/share/opencode/metrics` trees stay readable as a fallback).
  The live journal is the one SQLite database per home
  (`<home>/turnstile.db`), shared by both harnesses with the harness
  carried as a data key on every row; the family trees and the legacy
  JSONL files inside them (rotation generations, gzip archives,
  per-session sinks) are migration sources only. The
  database's size control is retention: the configured
  `journal.retention.maxRows` / `maxAgeDays` bounds (both `0` = unbounded)
  drop the oldest rows per `(harness, family)` at every session end and via
  `opencode-turnstile retention`, with the approval/evidence carve-out
  protecting referenced rows (`src/journal/retention.mjs`). Retention
  bounds the `entries` table only: the `evidence` bundles, `trace_events`,
  and `anchors` tables have no pruning surface yet and grow unbounded
  (bounding them is a separate decision).
- With `trace: false` the trace store is never written; the journal
  database's entries are the audit trail and always write.
- Executor dispatch blocking resolves the plan through the DB-backed plan
  store (`src/gates/plans-store.ts`), the single source for plan text;
  recorded plans are load-bearing, not scratch files. (`.opencode/plans/`
  remains a repo-local convention where drafted plan files may sit, not a
  config key or a scan target.)
  A below-trigger plan recorded with the canonical `No decomposition:`
  declaration (no `## Decomposition` block) is load-bearing too: it
  satisfies the presence gate and never enters the chunk-citation gate.
- `CONTRIBUTING.md` is the contributor-facing summary of the rules in this
  file (dev loop, marker-drift source set, erasable TS, fail-open,
  dependencies, architecture-docs sync). When a rule here changes, update
  CONTRIBUTING.md in the same change set; if a rule lives only here, leave
  CONTRIBUTING.md pointing at this file rather than duplicating it.
- `npm test` is the sole coverage authority. `scripts/branch-coverage.mjs` is
  diagnostic-only: it localizes what `npm test` already flagged (file:line +
  snippet); never loop on its output, never treat its findings as a work
  queue, and do not write ad-hoc V8-parsing scripts to re-derive coverage
  the gate already enforces; if per-file attribution is needed, run a single
  test file with the same `node --test` invocation the gate uses.
  `test:stable`-style retry aliases are forbidden by design: the gate is
  deterministic, so a red run is a real gap.

## Architecture docs (keep in sync when code changes)

`docs/architecture.md` (the entry-point index, with the section files under
`docs/architecture/` and `docs/images/*.svg` rendered from
`docs/diagrams/*.d2`) is the living architecture reference for new users and
devs. It is not a snapshot: when a change alters what the diagrams or
document describe, update them in the same change set, not as a follow-up.

- **Trigger for updates**: touch the docs when a change affects any of:
  - the module map (`docs/modules.md`): new/renamed/removed files under
    `src/`, or changed dependency direction between boundaries;
  - the hook surface: hooks registered in `src/setup.ts` (session, tool,
    permission, event types handled), or what fires on each hook;
  - enforcement: gates added/removed/renamed, `GateState` fields, block
    reasons, caps/budgets/defaults, marker semantics;
  - persistence (`docs/journal.md` entry point and its section files under
    `docs/journal/`): journal entry types, replay behavior,
    rotation, the `opencode-turnstile status` output;
  - configuration: keys, defaults, validation, or the layered resolution.
    Refactors that move code without changing behavior (renames aside) don't
    require doc edits.
- **How to update**: edit the D2 source in `docs/diagrams/` (not the SVG),
  re-render the matching image, and update the matching architecture doc
  (the index or a section file under `docs/architecture/`) to match:

  ```sh
  d2 --theme 200 docs/diagrams/d01-modules.d2 docs/images/d01-modules.svg
  ```

  Commit the source, the rendered SVG, and the doc together. Keep the
  diagram identities stable: `d01-modules` (module map), `d02-hooks` (hook
  surface), `d03-task-flow` (end-to-end sequence), `d04-gate-state` (state
  machine), `d05-persistence` (journal/replay), `d06-cc-task-flow` (Claude
  Code enforcement sequence). Add a new numbered diagram
  rather than overloading an existing one. The README hero banner
  (`docs/images/hero.svg`) is the exception: it is hand-authored SVG with no
  D2 source: edit the SVG directly (keep it valid XML, dark theme, wide
  aspect), and update it whenever enforcement points change.

- **Same accuracy bar as code**: diagrams cite real function/hook/field
  names; if a name in a diagram no longer exists in source, that's a bug in
  the docs. The doc's claims are verified against source the same way test
  expectations are.
- **CONTRIBUTING.md stays aligned too**: it mirrors the repo rules in
  short form (dev loop, marker-drift source set, architecture-docs rule).
  When a change above makes CONTRIBUTING.md's claims stale (the CI chain
  composition, the set of marker-validated sources, or the docs-sync rule),
  update it in the same change set. CONTRIBUTING.md defers detail to this
  file; keep it a summary, not a second source of truth.
- **`examples/turnstile.example.json` mirrors `defaultConfig()`**: the
  example carries every user-facing key from the defaults in
  `src/config/config.ts` verbatim. Omitted: `home` (computed at load
  time); the removed internal journal scalars (`journalPerSession` plus
  the per-file rotation keys) are gone from `defaultConfig()` entirely,
  and the example never carried them. When a
  default value, key, or sub-block (`agents`, `toolPolicy`,
  `gitGates`) changes in `defaultConfig()`, update the example in the same
  change set, including the marker regex sources when `GATE_RE` /
  `VERDICT_RE` change. The configuration card (`docs/usage/configuration.md`)
  documents the example as matching the code defaults, so a stale example is
  a documented-behavior bug, not just a stale snippet.
