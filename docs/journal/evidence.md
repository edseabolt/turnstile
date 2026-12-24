# Evidence: freshness, the status view, and the emitter

The evidence side of the replay walk: how restored credit is re-marked
stale, what the read-only status view folds, and how the standalone
`opencode-turnstile evidence` emitter projects one task into a publishable
artifact.

Parent: docs/journal.md · Children: evidence-badge · Siblings: file-layout, entry-types, rotation, retention, replay, chain, chain-verification, anchors, anchors-plugin-sink, migration

turnstile docs › journal › evidence

## Evidence freshness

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

## The read-only status view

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

## The evidence emitter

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

How the committed badge is judged stale, and the git hooks that re-emit it,
live in [evidence-badge](evidence-badge.md).
