# Journal replay on restart

How the boot replay folds journal tails back into gate state.

Parent: docs/journal.md · Children: none · Siblings: file-layout, entry-types, rotation, retention, evidence, evidence-badge, chain, chain-verification, anchors, anchors-plugin-sink, migration

turnstile docs › journal › replay

On restart, `replayGatePasses` (`src/state/ledger.ts`) reads the replay
window from the journal database through the journaler's storage port: one
`readEntries` query with a per-family tail (`tailPerFamily`), scoped to the
journaler's harness. A family is the shared journal or one session key (the
database analog of the per-session sink files), so the tail bound applies
per family: the last `replayTailLines` rows (default 2000) of every family
the harness wrote.

The per-family bound is an inclusion bound only. The collected rows merge
ordered by their `ts` field (stable, so rows sharing a timestamp keep their
append order) before the last-wins folds run. Last-wins folds are
per-sessionID, and the stable ts-ordered merge makes them
family-independent: a session's rows fold in append order whichever families
they were read from (a migrated home can split a session's rows across
families, legacy shared-file rows carrying sessionIDs into family
"shared"). The `ts` merge only preserves the observe-mode global totals'
last-wins behavior.

That eviction is observable. When a family's tail bound skipped a row that
carried a gate PASS or a task-result verdict APPROVE, the ledger sets
`replayTruncated` on `GateLedger` and journals exactly one
`{type:"replay-truncated", tailLines}` row through the journaler, where
`tailLines` is the per-family bound. The probe reads the family's rows
(transient: the rows are classified and discarded, never folded) and checks
the ones strictly below the window's first sequence number: the per-family
`seq` is the true append order, so the filter is sequence-based, not
timestamp-based (a cross-writer clock skew that puts a skipped row's `ts`
inside the window must not hide it). A family whose whole history fits the
window skips the read entirely; the read is fail-open (see below). The row is
replay-inert and status-inert by construction (an unknown type folds
nothing); `opencode-turnstile status` self-detects the same eviction during
its own walk and prints `replay: tail truncated at <N> lines; older gate
passes exist but were not replayed`, with `replayTruncated` in its JSON doc
`false` when nothing was evicted and `{tailLines: <N>}` otherwise. The
classification is deliberately a superset of the counted approvals: a
skipped row's reviewer attribution and refusal stamps are not re-checked,
because the flag is observability, not enforcement, and over-reporting a
skipped non-counted approval is benign (its history aged out either way).

The boot replay is fail-open. A throwing storage-port read (an I/O error,
corruption past the open-time version check) never fails plugin setup: the
tail read journals one message-free `{type:"replay", error:true}` row and
folds nothing (an empty window), and the truncation probe's read journals
the same row and reports no truncation while the family's already-read tail
rows still fold. The plugin's only fail-closed paths remain the two startup
guards (see [migration](migration.md)).

The per-family bound caps the fold's memory, not the database size: the
fold holds at most (number of families) × `replayTailLines` rows. The
database's size control is retention (see
[the retention doc](retention.md)): the configured `journal.retention`
bounds drop the oldest rows per family at every session end, with the
approval/evidence carve-out protecting referenced rows.

The journal is treated as untrusted data on the read side. A line folds
into the last-wins maps only if its `sessionID` passes the replay ID-shape
check (alphanumeric plus `.`, `_`, `-`, length 1–64) and its kind fields
pass their shape guards: verdict marker ≤ 512 chars, ensemble count an
integer in `[0, REVIEW_ENSEMBLE_SIZE]` (higher integers clamp, others
drop). Each dropped line journals one replay-drop `suppressed` entry
([entry-type catalog](entry-types.md)).

One fold restores evidence rather than gate state: an `evidence` row with
`event:"observed"` and `exit === 0` parks a last-wins hit (the row's `ts`,
sanitized; a hostile or unparseable stamp degrades to 0 without dropping the
hit) that the wiring layer restores into the evidence tracker via
`reseedEvidence`/`restoreHit` after boot. The restored hit carries no
test-file tokens (tokens were never journaled), so a restart-degraded
overlap computation shows `executed:0` and the overlap rule skips as
`no-test-files` rather than violating. Other `evidence` events and non-zero
exits are fold-inert.

A row whose stored payload does not parse (a raw-database write only)
folds nothing: the family breaks at that row like any broken chain (see
below), and the verdict is journaled through the journaler
([entry-type catalog](entry-types.md)).

## Chain verification at replay

With `tamperEvidence.enabled` true, replay is chain-verified: before the
merge, each family's collected tail rows fold through `verifyReplayRows`
(`src/state/replay-verify.ts`), which runs the same hash-chain fold verify
uses ([chain.md](chain.md)) with the tail's first row as a trust root (the
tail window may start below the family's oldest surviving row). Only
chain-verified rows proceed to the merge and the last-wins folds;
everything else is excluded:

- a row whose hash does not verify, and every row after it in its family
  (the first broken link cuts the tail);
- a row whose stored payload does not parse (a raw-database write only).

Excluded rows surface as `unverified` replay drops (the same `suppressed`
telemetry as the shape drops above), and each broken family journals one
`{type:"replay", error:true, detail}` entry whose detail names the composite
`<harness>/<family>` label and the fold's broken-link reason. This is
deliberate enforcement, not a fail-open path: a broken chain never fails
open into trusting its tail.

With `tamperEvidence.enabled` false (the default), replay is unverified and
byte-identical to the pre-chain behavior: every well-shaped line folds.
Disabling the switch (or a user waiver) is the recovery valve for a broken
chain; there is no separate replay-verification knob.

Trust-model limit: the chain is tamper evidence, not authentication. It has
no secret, so a writer who controls the file can recompute a valid tail.
Verification defeats the naive forged row (a row the journaler never wrote
does not carry a verifying hash) and makes truncation and mutation inside
the retained window detectable; a deliberate full re-forge is detectable
only against the epoch anchors ([anchors.md](anchors.md)). The default
tool policy's `journalGuard` protected class denies session writes into the
metrics directory in the first place; it is a string match on the resolved
absolute paths, so a `cd` into the directory followed by a relative target,
a shell variable, or a tilde path is not resolved and slips past it (see
[architecture/security.md](../architecture/security.md)).

The walk then restores per session, last-wins: `hasGatePass`,
`hasPlanVerdict` (+ `plansSignature`), `hasReviewApprove` (task-result
source only; streamed child verdicts never restore it), ensemble counts,
the observe period (per-session phase, the admission dedup set, and the
running `observed`/`wouldBlocks` totals; last-wins, and a `kind:"summary"`
marker sets the pending-summary probe), and the gate suspension map
(last-wins `action:"off"` / `action:"on"`; a restart mid-suspension stays
suspended; the `refused:true` refusal flavor and the `event:"would-block"`
audit flavor fold inert).

The ensemble count, identity list, and `refusedApprove` stamp are
task-scoped: a `task-complete` row or a scope-restarting plan APPROVE
clears them at the fold, so a prior task's count and refusal stamp never
restore into the next task's bucket, except an interrupted review (green
gate, counted dispatch, no credited approval), whose count survives the
retire as the recovery carry's witness.

A plan APPROVE entry may carry the bound identity fields `plan` (file
name) and `planKey` (that file's content hash); a field restores it only
in legal shape (path-free file name ≤ 128 chars; `planKey` a 64-char
lowercase sha256 hex; `plansSig` ≤ 4096 chars). Absent, non-string, or
malformed-shape means unbound, so legacy lines replay unchanged and
hostile bytes degrade to the existing unbound validation paths. Restored
buckets get `replayGrace`, surviving exactly the resume prompt. Values,
not provenance, are carried: a live `GATE: FAIL` after replay stays false.
The evidence side of the same walk (freshness stamps, the status view, and
the emitter) lives in [evidence.md](evidence.md).
