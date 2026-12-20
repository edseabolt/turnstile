# Journal replay on restart

## Replay on restart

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

### Evidence freshness

Replay re-marks restored earned credit dirty and never clears the flag:
every restore loop that re-credits a green-rule dimension (a gate PASS, a
plan APPROVE, a credited reviewer verdict, a human landing grant, or a
sticky plan/landing scope fold) stamps the bucket's `evidenceDirtyAt`
with a fresh timestamp, so a restart conservatively demands one fresh
evidence emit before the next approved push. The landing gate clears the
flag only on a journaled `event:"emit"` evidence row at or after the
dirtying change; the conservative restart rule costs at most one no-op
re-emit (`evidence --emit-if-stale` skips the write when the bundle is
already current, and the skip itself journals the emit row that clears
the flag). Buckets with nothing green-rule restored (ensemble-only
lines, waiver or hands-on sticky folds) stay fresh.

Staleness then applies per approval kind. A restored _bound_ verdict is
validated against the current files immediately (bound plan edited or
removed → `plan-edited` / `plan-missing` STALE, no accept-once window). A
restored unbound verdict carries its journaled `plansSig` stamp and is
validated against the current store (any plan-store change →
`signature-mismatch` STALE). A field-less legacy line keeps the accept-once
window (accepted once and re-stamped). Any read error is fail-open. The
window bounds only the live approval: bound approvals older than it stay
exempt through [the durable approved-plan store](file-layout.md).

For a read-only status view: `opencode-turnstile status [--json]`
aggregates gate/plan/verdict/dispatch/blocked/permission/suspension entries
per parent session, walking the same per-family replay tail over the
database with the
same session-ID and marker shape checks (observation-only, so a dropped
line is silent there rather than journaled). Suspension folds last-wins
like the ledger's `foldSuspended` (an OFF marks, an ON clears, a
`refused:true` refusal, an `event:"would-block"` audit, and an unknown
action fold nothing) and surfaces per session as the `suspended` JSON
field and the table's SUS column.

When the journal holds observe-mode
entries, the report header adds the folded period line
(`observe: <phase> <observed>/<observeSessions> sessions, <wouldBlocks>
would-blocks`); journals without them render byte-identically. When the
journal holds `plan-rekey` rows (the durable-store scheme migration in the
[entry-type catalog](entry-types.md)),
one advisory line naming the re-keyed plans (capped at five, `+N more`
beyond) renders under the observe line; journals without them render
byte-identically too. When the journal holds `token-usage` rows, the report
appends a per-task-root token/cost rollup (the `tokenUsage` key in JSON),
including the derived `cacheHitRate` per record (display-only; no journal
field is added); journals without them render byte-identically as well.

`opencode-turnstile evidence [--task <session|latest>]` is the publishable
half of that view: the same tail window and shape checks, folded to one
task and projected key by key into `turnstile-evidence/v1`: derived
counts, canonical marker lines, and two shas (a one-way task handle, and
`sha256` of the task's last journaled line).

The window is scoped to the
task's session tree (its per-session sink, the child sinks its
`child-edge` rows name, and the shared file filtered to those sessions),
so another session's journal activity can neither enter the artifact nor
refresh its freshness signal, and a quiet session's rows cannot be evicted
by a hot shared tail.

`latest` selection is scoped to the emitting session:
when the host provides the caller's session id in `OPENCODE_SESSION_ID`,
`latest` resolves within that session's own journal tree (a child-keyed
emitter resolves to its parent, because the fold rows (gate/verdict/plan)
are parent-keyed) and a session with no journaled rows emits the `noTask`
document rather than another session's task. Without that variable (a human
terminal, a host that does not set it) `latest` scans the global tail as
before; a child-keyed last line resolves to the parent session whose tree
the window reads. An
explicit `--task` reads only that session's tree.

A hook-fired emit (`--hook <name>`, the git hook family's invocation)
removes the global-tail fallback: it binds only to the emitting session's
own task, and when neither `OPENCODE_SESSION_ID` nor
`CLAUDE_CODE_SESSION_ID` carries a well-shaped session id it writes nothing,
journals one `evidence` `event:"skip"` row (`reason:"no-emitter-session"`,
shared family) naming the hook, and exits 0, so a hook badge commit can
never project another session's task.

Nothing is filtered out
of a larger object: the document is built from whitelisted keys, so a
journal field cannot leak into a public artifact by oversight. It adds no
entry type and changes no replay rule; an artifact write (`--out`) appends
one chained `evidence` `event:"emit"` row to the task's family in the
journal database, so
a re-emit is visible in the audit trail and carries the emit timestamp
into the committed artifact's `emittedAt` field, and mirrors the artifact
to `sessions/<parentID>/evidence.json` beside the sink (best-effort,
fail-open). The document also carries `nearMisses`, the count of journaled
`marker`/`near-miss` detection rows inside the task window, rendered as a
`· near-misses N` extra only when non-zero.

## Badge staleness

The PR posting job compares the committed evidence's newest journaled
timestamp (the plan/verdict, tests, or emit-time event; every artifact write
journals an `event:"emit"` row that lands in the artifact as `emittedAt`)
with the latest commit that could have changed code, found by walking back
from the PR head to the first commit touching anything outside
`.turnstile/`. Badge staleness therefore means exactly one thing: a code
commit landed and nobody has re-emitted since; the normal re-emit → commit →
push cycle is never flagged, on merge commits and mixed commits included.
The emitter scopes its read to the task's session tree (see above), so
another agent's journal activity on the same machine cannot refresh the
badge's freshness signal.

The same rule also runs locally: `scripts/evidence.mjs --emit-if-stale`
(requires `--out`) performs the identical walk-back over git history and
skips the write when the badge is still fresh and the on-disk artifact
still matches the fresh document's substantive projection, so re-running it
after every head-moving operation is safe and cannot loop; the skip still
journals the emit row, which is what clears the landing gate's freshness
flag. The shipped git hooks (activate once per clone: `npm run init` does this
on a fresh clone, or run `npm run hooks`)
invoke it after every head-moving operation: `post-commit` after a commit,
`post-merge` after a pull or merge, and `post-rewrite` after a rebase or
amend. Each stacks an evidence-only refresh commit only when the badge
changed. One exception: after a fast-forward pull or merge, a refresh whose
diff is only the volatile fields (the emit timestamp and the journal head) is
restored rather than committed, so a pull never stacks a content-free
badge commit, fast-forward or divergent (the in-progress guard exempts
MERGE_HEAD on post-merge, so the volatile-only restore applies there),
and the other hooks keep the re-stamp. A substantive refresh on a
divergent pull still defers to the next commit: the commit path is
skipped while MERGE_HEAD exists, because git refuses a partial commit
during a merge, and the next commit's re-stamp covers it. On a pull-request branch merged
from base, re-run the emit without `--emit-if-stale` (the staleness gate would
skip: the suppressed run's emit row already postdates the merge) and commit
both files before pushing, or CI's staleness notice reads amber. The CI
walk-back is the API-based mirror of this canonical local rule (the publish
job has no checkout, so it cannot run the script); the shared parameters
are pinned together by `tests/cli/script-defaults.test.ts`.

One workflow detail: validation runs on the pull request itself, while the
comment posts from a trusted `pull_request_target` run; GitHub asks a
maintainer to approve that run for a first-time contributor's fork PR, so an
outside contributor's first badge can sit pending. The alternative is a job
that executes contributor code holding a write token.

Post-emit journal rows are not staleness. The emit itself appends rows
(the emit event and the evidence bundle), and ordinary activity keeps
advancing the live journal afterward, so the artifact's `journal.head` is
always the head at emit time. The staleness rule is commit-based by
design: the posting job has no journal access, and the local fresh-skip's
substantive projection deliberately excludes the journal block, so this
drift never forces a re-emit. The re-affirmation emit row, not the
journal head, is the freshness signal the landing gate reads.
