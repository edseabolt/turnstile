# Status

`opencode-turnstile status` reports turnstile gate and plan state per parent
session, read from the journal, as a human-readable table by default or JSON
with `--json`:

```
opencode-turnstile status
opencode-turnstile status --json
opencode-turnstile status --check-updates
```

It is read-only: it never appends journal rows or changes config. The one
write it
can make is `--check-updates`' cache file (`<home>/opencode/update-check.json`,
24h TTL), an opt-in npm lookup for a newer turnstile; failures are never cached.
(The read surfaces open the journal database read-write, so a first read on a
fresh home creates the database file; see
[file layout](../journal/file-layout.md).)

Per session it
replays the same gate/plan last-wins rules the runtime uses (a trailing
`GATE: FAIL` keeps the gate red; a `verified:false` PASS never
flips), plus last markers, waiver events, and dispatch/block/permission
counts. Waiver events carry their channel; the reviewer gate's WAIVED entry
also carries a scope in the journal, which status does not currently render.

Blocked dispatches are journaled with a `reason` (`round-limit`, `loop-cap`,
`dispatch-budget`, …) and every loop-cap exhaustion additionally writes a
paired `escalation` entry, so a stuck pipeline leaves a visible trail in the
journal. The BLK column counts blocked entries per session. The footer and
the JSON `blockedReasons` object summarize deduplicated blocked entries by
reason in the journal window. Entries without a valid reason code appear
under `unspecified`. Paired `escalation` entries are excluded from the
breakdown. With no blocked entries in the window, the footer line and the
JSON key are omitted.

The journal reflects the last prompt-cycle;
in-memory state can be fresher (a session that has prompted since is newer
than the journal records), so treat status as the durable state of the
previous cycle rather than a live snapshot. The `--json` document also
carries a top-level `suspension` block (the resolved `allowSuspend`,
`suspendMarker`/`resumeMarker`, config path, and file presence), the
surface the `turnstile-off`/`turnstile-on` skills read ([install](install.md)).

### Config block

The `--json` document carries a top-level `config` block: the resolved
config's layer breakdown (the keys the database layer, the config file, the
project file, and the environment contributed, with each layer's source),
the stale-file notice when a pre-migration config file sits ignored beside
a populated config table, the load's warnings, and the fully resolved
config. It is the same document `opencode-turnstile config show --json`
prints; the block is `null` when the config engine cannot be spawned. The
`turnstile-config` skill reads it (and `config show`) instead of the raw
config file ([configuration](configuration.md)).

### Marker near misses

When the journal contains mistyped marker events, the status table shows
their total. The `--json` report includes a `markerNearMisses` object with
`total` and `byDay` counts for UTC dates in the journal window. The report
contains counts only.

### Waiver counts

When the journal contains applied waivers, status reports separate counts
for the plan and reviewer gates. In JSON these appear under `waiverCounts`.
The counts cover distinct waiver applications in the status journal window.
A waiver can be applied more than once. The journal rows do not identify
a worktree for each application.

### Token usage

When the journal contains `token-usage` rows, `status` appends a rollup: one
line per task root (the `parentID`: a parent session and its subagent
children aggregate together) and a total line, each showing input, output,
reasoning, cache-read, and cache-write tokens plus host-computed cost, and a
`cacheHit <pct>%` segment (`cacheRead / (input + cacheRead)`; `input` is the
non-cached input component) on lines with cache activity; lines without one
omit the segment. `status --json` carries the same rollup in a `tokenUsage`
key, with each record's rate as `cacheHitRate` (`null` when there is no cache
activity). Sessions that
journaled per-message rows and later flushed a session rollup are counted
once, from the rollup. Claude Code sessions feed the same rollup from their
transcript-harvest rows; their cost component is always 0 (transcripts carry
no cost), so their lines show `$0.0000`. With no `token-usage` rows in the
journal (tokenUsage
`"off"`, or an older journal), the rollup is omitted and the output is
unchanged.

### Search mode

Status reports the journal database's search mode: on a runtime whose
SQLite build lacks full-text search, the table carries a
`search: sequential scan (full-text index unavailable on this runtime)`
line and `status --json` carries `search: "sequential-scan"` instead of
`"full-text"` (`null` when no database was opened). `opencode-turnstile
search` degrades the same way automatically; see
[the journal runtime requirements](../journal.md).

### Loaded plugin version

The status report also checks which plugin version the running host loaded.
When the newest setup heartbeat in the journal is older than the installed
package, the table carries a `loaded plugin:` line asking for an OpenCode
restart, and `status --json` carries the same facts in a `pluginLoad` key
(`loadedVersion`, `loadedAt`, `installedVersion`, `stale`). With no setup
row, or a version that cannot be parsed, neither appears. The scan reads
only the replay-tail-bounded journal window (`replayTailLines`, default
2000): a very long-lived host whose journal tail no longer contains its
setup row omits the check rather than warning.

### The live pipeline view

`opencode-turnstile ps` answers "where is the pipeline right now?" from the
journal alone: which pipeline children are in flight (agent role, round,
dispatch age, running or done) and what the parent is waiting on, in
precedence order (plan approved awaiting executor, reviewer ensemble
pending, test gate failing, gate green, idle). It is read-only and never
blocks; "in flight" is inferred from the journal tail, so a child killed
mid-run shows `running` with a growing age.

```
opencode-turnstile ps
opencode-turnstile ps <sessionID>
opencode-turnstile ps --json
```

### Sharing the evidence

`opencode-turnstile evidence` is the sharing half of the same read-only view:
where `status` answers "what is this session's state right now", `evidence`
answers "what did this task earn, in a form I can publish". It folds the same
replay-parity window with the same shape checks, then emits only derived
counts, canonical marker lines, and shas; session IDs, prompts, dispatch
descriptions, and bash command text are absent by construction, because the
document is built key by key rather than filtered. A task is named by a
one-way handle (`t-<8 hex>`), the journal by its head sha.

The window is
scoped to the task's session tree, so on a machine running several agents,
another session's journal activity can neither enter the artifact nor
refresh its freshness signal. `--format markdown`
renders the sticky-comment body; `--out` writes `<name>.json` and the sibling
`<name>.md`; `--validate` re-checks a committed artifact without writing. The
orchestrator policy and the executor definition both instruct the refresh:
before every push that adds commits to an open PR, re-emit and commit the
pair so the badge stays current.

The
`review` section reports against the ensemble bar the runtime credits at (two
unwaived reviewer dispatches under the default `reviewEnsemble: "enforce"`, one
under `"advise"`), not against `maxReviewerRounds`, which only caps dispatches.
A refusal stamp keeps the section red, and a human release satisfies it: the
same credit rule the landing gate applies. It
is a correlated claim, not proof; say so in the comment you post.

### The review bundle

`opencode-turnstile review` answers "what did this task claim, and what does
the journal back it with?" for one task. It renders the plan-delta evidence
chain from the journal database alone: the plan verdict history, the bound plan's
`## Decomposition` items with their per-item journal evidence
(dispatches citing the item, writes to paths the item names, plan-impact
classifications), the files touched (writes not matched to a plan item are
grouped explicitly), the gate history with test evidence, waivers, and
refusal stamps, the reviewer verdicts (credited and uncredited, with the
final credit state), and the recovery/continuation rows. Empty sections
render an explicit "none" line: the bundle shows absence rather than hiding
it.

It is read-only: it writes nothing (no journal row, unlike `evidence --out`,
which journals an emit event) and never touches the trace store, so it works
with `trace: false`. The window is scoped to the task's session tree and is
read from the journal database. The plan text itself is read from the
journal database's plan store (the newest text-bearing row bound to the
session's project); when it is absent or the plan row is unbound, the
decomposition section says so honestly and the identity fields still render.

```
opencode-turnstile review                 # most recent session
opencode-turnstile review <sessionID>     # a specific session
opencode-turnstile review --json          # machine-readable output
opencode-turnstile review --tail <n>      # bound the shared-file side
opencode-turnstile review --help          # usage text
```

An explicit session ID that names no session is an input error (exit 2); the
default `latest` with no rows renders a degraded bundle and exits 0.

### Aggregate rollups

`opencode-turnstile stats` answers "what do the journals say over time?" by
folding the same journal rows as `status` (the database's rows, ts-ordered,
`replayTailLines`-bounded) into four rollups:
the marker near-miss rate by UTC day (near misses ÷ distinct active journal
days), waiver frequency per gate and per worktree fingerprint, the
blocked-reason breakdown, and token/cost per task. It is read-only: it
writes nothing and never touches the host.

```
opencode-turnstile stats            # human-readable tables
opencode-turnstile stats --json     # machine-readable JSON
opencode-turnstile stats --help     # usage
```

Unknown flags are an input error (exit 2).
