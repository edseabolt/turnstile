# Journal retention

[← docs/journal.md](../journal.md)

The database's size control: the maintenance step that applies the
configured `journal.retention.maxRows` / `maxAgeDays` bounds per
`(harness, family)`, with the carve-out that protects referenced rows.

Retention is the database's size-control mechanism: the maintenance step
that applies the configured `journal.retention.maxRows` / `maxAgeDays`
bounds per `(harness, family)`. Both bounds default to `0` (unbounded), so
a default install never deletes anything. The step runs at every session
end (in the shared session-end sequence, before the anchor fan-out) and on
demand through `opencode-turnstile retention`.

The bounds apply to the `entries` table only. The `evidence` bundles,
`trace_events`, and `anchors` tables have no pruning surface yet and grow
unbounded; bounding them is a separate decision, not part of this step.

Both hosts prune user-scope `config` rows whose key is a retired
file-journal knob (`journalPerSession` plus the four per-file rotation
keys; `PRUNED_CONFIG_KEYS` in `src/journal/config-store.ts`). The OpenCode
host prunes in the session-end maintenance step, so the stale key's
"removed" config warning stops after the session ends. The Claude Code
adapter prunes when it builds its enforcement deps (`defaultDeps` in
`claude-code/bin/turnstile-hook.ts`), once per hook invocation: the first
invocation after the row appears normally journals the warning one last
time and deletes the row, and later invocations are silent. The "one last
time" is the normal path, not a guarantee: when the config load fails or
the read-only config read throws, the load-time warnings are discarded or
never computed, yet the prune still deletes the row with no warning
journaled; and under concurrency, two overlapping hook invocations can
both observe the row before either prunes it, so each journals the warning
once per observing invocation. On both hosts the
prune is silent on success, a failure journals one `config-prune:` error
row and never blocks the hook, and keys with a replacement are not
pruned: their rows keep warning until the user acts.

## The cut

A cut is a prefix delete. Per family the step computes the boundary cursor
from the row count (`maxRows`: drop the oldest rows beyond the cap), the age
cutoff (`maxAgeDays`: drop rows older than the bound), or whichever reaches
further when both are set. It then deletes the expired prefix through the
storage port's `deleteEntriesThrough` and re-stamps the trust-root marker on
the oldest survivor through `stampTrustRoot`, inside one serialized write
unit. The stamp keeps the chain fold honest: the survivor's stored
`prev_hash` still names the deleted predecessor, and the fold waives
continuity there (see [the chain doc](chain.md)). A cut never empties a
family: the boundary always leaves at least one survivor to stamp.

When the caller can anchor the closed epoch's ref (the session-end
sequence), the cut also closes the family's open Merkle epoch in the same
write unit and queues the ref into the journaler's fan-out, so the anchor
that follows publishes it. The CLI binds no anchor sinks, so its cut leaves
the open epoch for the plugin's next anchor run to close and publish (an
epoch closed on a path that cannot publish its ref would fold verify red
forever). For the same reason the CLI's cut never deletes the family's
newest committed `chain-epoch` row: the carve-out treats it as referenced,
so the clamp sits below it. With no committed epoch row left, verify would
report every anchored index as a positive mismatch. Older epoch rows stay
deletable: their anchored indexes sit below the family's lowest retained
epoch, which verify treats as a pruned prefix.

## The approval/evidence carve-out

Rows that durable approval and evidence state still references survive a
cut: a journaled evidence row other than the emitter's `event:"emit"` emit
row, a journaled plan approval (`type:"plan"` with `result:"APPROVE"`), and
the gate/verdict rows an evidence bundle cites (the bundle document's
`journal.head` names the truncated sha256 of the cited row's chain hash).
An emit row is deliberately not protected: it is replay-inert (the replay
fold reads only `event:"observed"` evidence rows), and the freshness check
only needs an emit row at or after the dirty stamp, which re-running the
prescribed emit re-appends. A bundle's `journal.head` may name an emit row
a later cut prunes; the head is shape-validated and never resolved against
the journal, so the pruning loses nothing. Because the delete is a
prefix delete, the carve-out clamps the boundary to before the oldest
referenced row in the cut window; rows behind the clamp survive until a
later cut finds them unreferenced. Unreferenced rows before the clamp are
still deleted: the clamp moves the boundary, it does not cancel the cut.

One consequence of the clamp: a referenced oldest row (an observed evidence
row or an approved-plan citation) halts that family's cuts indefinitely
until the reference is removed, because the boundary can never move below
it.
Retention on evidence-heavy families may therefore not bound the database.
A citation removed between the plan and the apply relaxes the clamp only to
the plan's boundary: the cut deletes through the plan's clamped boundary, a
conservative under-delete relative to the raw bound (never an over-delete).

## The replay-cursor clamp

A Claude Code session family's newest `cc-snapshot` row carries the
serialized session state beside a replay cursor (the family chain sequence
the state folded through). The next enforcement cycle seeds from that state
and replays only the rows after the cursor, so a cut that deleted rows above
the cursor would silently drop effects no snapshot state has folded yet.
The cut therefore clamps to before the oldest row the family's newest
usable snapshot has not folded (sequence above its replay cursor, the
snapshot row itself included), the same way the carve-out clamps. The
newest snapshot row decides, matching the load: a family whose newest
snapshot cannot seed the replay-cursor load (a zero cursor, a missing
state) takes the full-family fold, and its cut runs unclamped.

## Dry runs and reporting

`opencode-turnstile retention --dry-run` reports each family's cut boundary
and clamp position without deleting. The run prints a per-family summary
(`--json` for the machine-readable envelope). See
[../usage/cli.md](../usage/cli.md) for the flags.

## The approvals table's pruning surface

Retention bounds the `entries` table only. The plan store (the `approvals`
table) prunes through a separate surface:
`opencode-turnstile plans-prune`. A row is auto-selected when it is an
unapproved draft (`scheme` `"draft"`) whose text carries no plan shape
(the admission predicate `carriesPlanShape` in `src/gates/plans-store.ts`:
neither a `## Decomposition` heading nor the canonical `No decomposition:`
declaration), or when its content key is named with `--key <key>` (the
escape hatch for any row the criterion keeps, such as a shaped row that is
not a plan, or an approved row the operator deliberately removes).
Approved rows (every scheme the approval read-back honors: `spec` and the
legacy untagged shapes) and canonical no-decomposition plans are never
auto-selected. Rows whose `plan` is null (pre-plan-store rows) are never
selected by the marker criterion; only an explicit `--key` selects one.

The default run is a dry-run: it lists the selected rows (name, harness,
project, scheme, provenance, content key, and the selection reason) and
deletes nothing. `--apply` deletes the selected rows in one write unit,
which also deletes the durable approvals bound to them. Auto-selection
never deletes an approved row, so a `--apply` run cannot destroy a durable
approval; only an explicit `--key` does, as a deliberate act. The
full-text index stays consistent
through the table's delete trigger. `--project <dir>` narrows the
selection to one project scope; `--json` prints the machine-readable
report. A `--key` names a content hash, not a scope-local id: it matches
rows in every harness and project scope, and `--apply` deletes them all.
Before a delete-capable run whose selection spans more than one
`(harness, project)` scope, the CLI prints a warning naming the scope
count. The journal's `GATE`/`VERDICT` history is untouched: the entries
table keeps its record of what happened; only the plan store's claim is
removed.
