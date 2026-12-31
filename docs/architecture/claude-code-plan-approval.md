# Claude Code plan approval binding

[← docs/architecture/claude-code.md](claude-code.md)

The design decision behind CC plan approval, the state-cycle wiring that
runs the profile gates, and the replay leniency that keeps older row
shapes readable.

## Design decision: name-based, session-scoped, durable-record-backed

CC plan approval is **name-based, session-scoped, and
durable-record-backed**. The approved record is the plan file's name plus
its approval-time content key, captured by the review gate's verdict
credit and held in the session's own state. The binding comes from the
plan-reviewer dispatch prompt: the dispatch journals a `plan-target` row
carrying the prompt's plan names and issue numbers, and the verdict capture
binds the unique candidate that exists in the current scan, falling back to
the sole decomposed plan (the OpenCode `planApprovalBinding` rule and the
pre-existing CC fallback). Binding precedence on the verdict paths: a
unique decomposed plan whose body is embedded in the dispatch text (a
fenced `## Decomposition` block whose spec-region digest equals the row's
content key) binds first (the exact content identity outranks every name
heuristic), then a unique decomposed plan whose filename carries the
dispatch prompt's issue
numbers binds (a deliberate divergence from the Claude Code human
arm's candidates-first order, because the observed mis-bind was a
unique-but-wrong candidate: a prose citation of an unrelated plan), then
the prompt-candidates intersection, which like the fallback binds only a row
whose text carries the `## Decomposition` marker (a legacy marker-less row,
e.g. a garbage row named after a doc mention, never binds), then the
reviewer-only sole-plan-row
fallback, which binds only a row whose text carries the `## Decomposition`
marker (the same decomposed-only rule the Claude Code fallback applies),
so a verdict can never bind a non-plan row; a fallback-bound or unbound
APPROVE journals a `plan-binding` row
naming the reason. The approval-time spec key rides the row
(`planKey`) and replays with it, so the plan gate detects a re-plan the
same way the OpenCode reconcile does: a bound approval whose plan's
current key differs, or whose file is gone, blocks the executor dispatch
(an approval with no journaled key, the legacy shape, stays accept-once).
A bound approval, verdict or human, is also recorded after the hook cycle
commits in the database `approvals` table (project-scoped, content-keyed),
the same record the OpenCode adapter writes, and the plan gate probes that
record read-only: a `live` record greens a dispatch whose prompt names the
plan even after a restart has aged the session credit out of the replay
window. A record stored under the project's pre-canonicalization scope
token (a sidecar-migrated or pre-upgrade row) binds through the probe's
scope fallback, so a project directory reached through a symlink keeps its
migrated approval. An `absent` record changes nothing, so session-scoped approvals
keep their old behavior. The verdict credit still carries an unattributed
form: when the candidates and the sole-plan fallback both resolve nothing,
the credit binds no name and no key, and the gate greens on the credit
alone. What stays narrower than the OpenCode adapter: CC has no plan-store
signature machinery and no task-scope reset, so an unbound credit detects
no store change, and the session credit still dies with the session (the
durable record is the only cross-restart channel, and only for a
prompt-named plan). A below-trigger plan (a row carrying the canonical
no-decomposition declaration) gates the same way: the store-scope rule
(`planStoreHoldsPlans`) makes the executor branch enforce approval for it,
its verdict approval binds nothing (the decomposed-only binding rules skip
it) and greens through the unbound-credit arm, and a human approval binds it
through the unique-mention rule.

## Wiring: the state cycle

The profile gates run inside the state cycle
(`src/adapter/claude-code/enforce.ts`). Each hook payload is one locked
read-replay-modify-write cycle over the per-`sessionKey` sink: the replayed
rows rebuild the session's gate state (the approved plan name from verdict
and human-approval rows, the unbound-approval flag (an approval row with no
plan name sets it, a bound row or a plan-review reject clears it), the
plan-review pause flag, the waiver scope, the ensemble count max-wins, the
policy-injection latch), the gate or the admission runs against that state,
and the rows earned persist before the verdict returns. A plan-reviewer
dispatch journals a `plan-target` row with the dispatch prompt's plan
names and issue numbers (last-wins on replay), and a verdict approval
binds the unique existing candidate (a unique issue-number filename match
first), falling back to the sole decomposed plan; the
approval-time spec key rides the row (`planKey`) and replays with it, so
the gate blocks a dispatch when the bound plan's content has changed or
the file is gone. When both binding rules resolve nothing the approval
stays unnamed. A bound approval is also recorded durably after the cycle
commits, and the gate probes the record read-only (a live record greens a
prompt-named plan without session credit). The credit itself restores on
replay whether or not a name was captured, so a reviewed pipeline run
survives a restart. The transcript fallback channel is surface-scoped: a
child result reads only `agent_transcript_path`, a Stop only
`transcript_path`, so a parent-side marker cannot false-PASS a child's
review. Every failure path (null session key, a state cycle that cannot
run within the shim budget) fails open to an allow, with the cycle
journaling its own `lock-overrun` telemetry row.

## Replay leniency at the wire

The admission rows replay leniently at the wire: a wrong-typed field is
ignored, and unknown row types carry no gate state, so families written under
an older profile shape replay cleanly under the newer code (the
`cc-snapshot` row's `capabilitiesDigest`, `cc-minimal-3`, makes the shape
visible, never validated). The `plan-review` and `plan` row shapes deliberately
mirror the OpenCode journal entries of the same names (minus `sessionID`),
so the audit trail reads the same on both hosts.
