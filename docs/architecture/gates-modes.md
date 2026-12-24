# Gate modes and overlays

The modes that sit on top of the gate decisions: repetition suspensions,
adoption and suspension periods that suppress blocking, and the opt-in
pauses and corroborations that extend the pipeline.

Parent: docs/architecture/gates.md · Children: none · Siblings: gates-lifecycle, gates-dispatch, gates-tool, gates-review-credit, gates-opt-ins, hooks, hooks-session, hooks-tool, hooks-permission-events, claude-code, claude-code-gates, claude-code-review-capture, claude-code-plan-approval, claude-code-hooks, startup-guards, task-flow, persistence, persistence-cc, policy-injection, policy-injection-cc, policy-status-tail, security, invariants, positioning

turnstile docs › architecture › gates-modes

## Loop guard (loop suspensions)

`loopGuard` (default on) suspends agents stuck in a repetition cycle, one
counter per kind (`src/policy/loop-guard.ts`, thresholds
`loopGuard.<kind>.threshold`: tool 8, test 4, review 2). The `tool` kind
counts identical tool calls (same tool plus a hash of the arguments) per
calling session in the `execute.after` arm; past the threshold the call's
result is rewritten into a synthetic `[turnstile] loop suspended:` failure
(journaled `loop-suspended` + `blocked`, reason `tool-loop-suspended`, kind
`tool`) so the model experiences a failure and breaks the cycle.

The `test` kind counts same-target `GATE: FAIL` cycles
per task (snapshot semantics: the first FAIL's hashed target anchors the
series, evidence growth between FAILs stays on it) and blocks executor
dispatches past the threshold; the `review` kind counts same-marker
`VERDICT: BLOCK` cycles per task and blocks reviewer dispatches. Both
dispatch suspensions throw the standard `BLOCKED by turnstile:` message
(journaled `loop-suspended` + `blocked`, reason `loop-suspended`), name what
kept failing, and are exempted by a stage-scoped waiver.

Recovery: a flipping
`GATE: PASS` clears the test counter, a first-sight `VERDICT: APPROVE` clears
the review counter, and a new user prompt resets both task-scoped counters
(the tool kind is per session and dies by LRU eviction). Fail-open
throughout: an internal guard error journals `type:"error"` and never blocks.

## Observe mode (adoption period)

`observeSessions: N` (default `0`) suppresses the deliberate block for the
first N admitted parent sessions. Every gate keeps evaluating
unchanged (markers, evidence, and credit are untouched); only the throw is
gated. A `BlockError` from a task-dispatch guard or the read-budget guard is
caught in the hook body (`dispatchBlockOutcome` / `handleReadBudget`),
journaled as a `would-block` entry, and the call proceeds, metered like an
admitted dispatch (tool-policy and git-gate blocks are not suppressed;
their own `mode` knobs govern).

The phase is per session: prompt admission
calls `stampObserveAdmission`, which reads `observePhase`. A process-new
session increments the running `observed` total (phase `observe` while
`observed <= N`, `enforce` past it, `off` for `N = 0`, the default path that
stamps and journals nothing) and journals one `observe` entry per first
admission; repeat admissions read the stored phase and journal nothing.
`observeActive` gates the suppression and fails toward enforce: any ledger
throw journals an `error` entry and the block proceeds normally.

On the
period-completing stamp, or at boot when the replayed tail shows a
completed period whose summary never surfaced, the `observeSummaryPending`
flag (beside `surfaceObserveSummary`) arms, and the first string-output
delivery after it is prefixed with the
once-per-load `[turnstile] observe:` block (`formatObserveSummary`, rendered
from the `observeCounts()` totals at injection time) and the inert
`kind:"summary"` marker is journaled so a restart never re-fires it.

## Gate suspension overlay

A user-typed `TURNSTILE OFF:` prompt marker (the `suspendMarker` literal,
honored only from admitted user prompts, never agent-dispatchable) suspends
gate enforcement for the session as an overlay on the state machine, exactly
like the observe period but session-scoped instead of adoption-scoped: gate
decisions keep computing and journaling; only the deliberate block (and the
permission asks) are suppressed. The flag lives in the ledger's suspension
map (outside the per-prompt bucket, like the observe period), keyed per
parent; children draw on the parent's suspension via `ledger.parentOf`.

At
each deliberate-block site (`dispatchBlockOutcome`, `handleReadBudget`, and
the `guardedToolBefore` choke via `suspendBlock`) the suspension predicate ORs
with `observeActive`, and the observe branch wins the flavor: a suppression
during an observe period journals under the observe totals, otherwise a
`suspended` / `event:"would-block"` audit entry is journaled and the call
proceeds (metered like an admit on the dispatch path).

Suspension clears the
session's gate state fresh (`clearState`, the shared reset body with the
`replayGrace` merge disabled) both on OFF and ON, so no credit earned before
or during the suspension rehydrates; a suspension survives a restart (the
journal tail replays it, [persistence](persistence.md)), and `TURNSTILE ON:` (the `resumeMarker`
literal) resumes enforcement with the same fresh start. `allowSuspend:false`
disables the markers: an OFF or ON is refused (`refused:true` journaled + a
parked `[turnstile] marker:` diagnostic) with no state change. A replay tail
bound that evicts a gate-pass or approval row sets `replayTruncated` on the
ledger and journals a `replay-truncated` audit row (see
`docs/journal/replay.md`).
