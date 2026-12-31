# Turnstile: CLI reference

[← docs/usage/cli.md](cli.md)

Per-command detail for the `opencode-turnstile` surfaces: what each command
prints, its flags, and its failure behavior. The command table and the JSON
envelope contract live in [cli.md](cli.md); the install lifecycle in
[install-opencode.md](install-opencode.md), the config surface in
[configuration.md](configuration.md).

## status

`opencode-turnstile status` reports gate and plan state per parent session
from the journal: a human-readable table by default, JSON with `--json`.
Per session it replays the same gate/plan last-wins rules the runtime uses
(a trailing `GATE: FAIL` keeps the gate red; a `verified:false` PASS never
flips), plus last markers, waiver events, and dispatch/block/permission
counts. The journal reflects the last prompt cycle; in-memory state can be
fresher, so treat status as the previous cycle's durable state, not live.

Blocked dispatches are journaled with a `reason` (`round-limit`,
`loop-cap`, `dispatch-budget`, ...), and every loop-cap exhaustion
additionally writes a paired `escalation` entry. The BLK column counts
blocked entries per session; the footer and the JSON `blockedReasons`
object summarize deduplicated blocked entries by reason in the journal
window. Entries without a valid reason code appear under `unspecified`;
paired `escalation` entries are excluded; with no blocked entries the
footer line and the JSON key are omitted. With `--json`, the document
also carries:

- `suspension`: the resolved `allowSuspend`, `suspendMarker` /
  `resumeMarker`, config path, and file presence; the surface the
  `turnstile-off` / `turnstile-on` skills read (see [features.md](features.md)).
- `config`: the resolved config's layer breakdown, the stale-file notice,
  the load's warnings, and the fully resolved config; the same document
  `config show --json` prints, `null` when the config engine cannot be
  spawned (see [configuration.md](configuration.md)).
- `markerNearMisses`: `total` and `byDay` counts (UTC dates in the window)
  for mistyped marker events; the table shows the total. Counts only.
- `waiverCounts`: separate counts for the plan and reviewer gates, covering
  distinct waiver applications in the window; a waiver can be applied more
  than once, and the rows do not identify a worktree.
- `tokenUsage`: one record per task root (a parent session and its subagent
  children aggregate together) plus a total: input, output, reasoning,
  cache-read, and cache-write tokens plus host-computed cost, with
  `cacheHitRate` (`null` with no cache activity). Sessions that journaled
  per-message rows and later flushed a rollup are counted once, from the
  rollup; Claude Code sessions feed the same rollup from their
  transcript-harvest rows at cost 0 (transcripts carry no cost). With no
  `token-usage` rows the key is omitted. `pluginLoad` (`loadedVersion`,
  `loadedAt`, `installedVersion`, `stale`): when the newest setup heartbeat
  is older than the installed package, the table carries a
  `loaded plugin:` line asking for an OpenCode restart; with no setup row,
  or an unparseable version, neither appears, and the scan reads only the
  replay-tail-bounded window (`replayTailLines`, default 2000).
- `search`: the journal's search mode, `"full-text"` or
  `"sequential-scan"` (`null` when no database was opened); the table
  carries the matching `search: sequential scan (...)` line on a runtime
  without full-text search, and `search` degrades the same way (see
  [the journal runtime requirements](../journal.md)).

## ps

`opencode-turnstile ps` answers "where is the pipeline right now?" from the
journal alone: which pipeline children are in flight (agent role, round,
dispatch age, running or done) and what the parent is waiting on, in
precedence order (plan approved awaiting executor, reviewer ensemble
pending, test gate failing, gate green, idle). "In flight" is inferred from
the journal tail, so a child killed mid-run shows `running` with a growing
age. Forms: `ps`, `ps <sessionID>`, `ps --json`.

## evidence

`opencode-turnstile evidence` is the sharing half of the same read-only
view: where `status` answers "what is this session's state right now",
`evidence` answers "what did this task earn, in a form I can publish". It
folds the same replay-parity window with the same shape checks, then emits
only derived counts, canonical marker lines, and shas; session IDs, prompts,
dispatch descriptions, and bash command text are absent by construction,
because the document is built key by key rather than filtered. A task is
named by a one-way handle (`t-<8 hex>`), the journal by its head sha, and
the window is scoped to the task's session tree, so on a machine running
several agents another session's journal activity can neither enter the
artifact nor refresh its freshness signal.

`--format markdown` renders the sticky-comment body; `--out` writes
`<name>.json` and the sibling `<name>.md`; `--validate` re-checks a
committed artifact without writing. The orchestrator policy and the
executor definition both instruct the refresh: before every push that adds
commits to an open PR, re-emit and commit the pair so the badge stays
current. The `review` section reports against the ensemble bar the runtime
credits at (two unwaived reviewer dispatches under the default
`reviewEnsemble: "enforce"`, one under `"advise"`), not against
`maxReviewerRounds`, which only caps dispatches; a refusal stamp keeps the
section red, and a human release satisfies it. The artifact is a correlated
claim, not proof; say so in the comment you post.

## review

`opencode-turnstile review` answers "what did this task claim, and what
does the journal back it with?" for one task: the plan-delta evidence chain
from the journal database alone. It renders the plan verdict history, the
bound plan's `## Decomposition` items with their per-item journal evidence
(dispatches citing the item, writes to paths the item names, plan-impact
classifications), the files touched (writes not matched to a plan item are
grouped explicitly), the gate history with test evidence, waivers, and
refusal stamps, the reviewer verdicts (credited and uncredited, with the
final credit state), and the recovery/continuation rows. Empty sections
render an explicit "none" line: the bundle shows absence rather than
hiding it. It writes nothing (no journal row, unlike `evidence --out`,
which journals an emit event) and never touches the trace store, so it
works with `trace: false`. The plan text comes from the journal database's
plan store (the newest text-bearing row bound to the session's project);
when it is absent or unbound, the decomposition section says so honestly
and the identity fields still render. Forms: `review` (most recent
session), `review <sessionID>`, `--json`, `--tail <n>`. An explicit
session ID that names no session is an input error (exit 2); the default
`latest` with no rows renders a degraded bundle and exits 0.

## stats

`opencode-turnstile stats` folds the same journal rows as `status`
(ts-ordered, `replayTailLines`-bounded) into four rollups: the marker
near-miss rate by UTC day (near misses over distinct active journal days),
waiver frequency per gate and per worktree fingerprint, the blocked-reason
breakdown, and token/cost per task. Read-only; unknown flags are an input
error (exit 2). Forms: `stats`, `stats --json`.

## Flags worth knowing beyond the table

- `prov --verify` checks the journal hash chain and anchors; `--session <id>`
  scopes the check to one session, with per-row inclusion proofs.
- `follow --cursor <name>` delivers at-least-once: the cursor persists after
  each delivered batch, so a crash redelivers it. `--once` exits after the
  first batch; `--json` requires `--once` (one envelope per batch, empty
  `entries` allowed).
- `plans --drafts [--project <dir>]` lists unapproved draft plan rows;
  a plain query searches the plan store's full-text index.
- `plans-prune` defaults to a dry-run listing; `--apply` deletes the
  selected rows in one write unit. The automatic criterion only picks
  unapproved draft rows carrying no plan shape (no Decomposition heading
  and no canonical `No decomposition:` declaration); approved rows are
  never auto-selected. A `--key` names a content hash, so it matches any
  row it names in every harness and project scope, approved rows included.
- `migrate --dry-run` lists what would convert and writes nothing;
  `--prune` deletes the converted sources after a clean verify (exit 4 on
  per-path errors); the command refuses while a legacy session is live
  (see [migration](../journal/migration.md)). `retention --dry-run` reports
  the per-family cut boundaries and carve-out clamps without deleting
  (see [retention](../journal/retention.md)). `check --repair` prints which
  targets would be auto-repaired, writing nothing (a repair dry run).
