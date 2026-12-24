# Session hooks

The four `session.hook` surfaces: prompt admission, generation clamps,
primary-turn context injection, and the compaction snapshot.

Parent: docs/architecture/hooks.md · Children: none · Siblings: gates, gates-lifecycle, gates-dispatch, gates-tool, gates-modes, gates-review-credit, gates-opt-ins, hooks-tool, hooks-permission-events, claude-code, claude-code-gates, claude-code-review-capture, claude-code-plan-approval, claude-code-hooks, startup-guards, task-flow, persistence, persistence-cc, policy-injection, policy-injection-cc, policy-status-tail, security, invariants, positioning

turnstile docs › architecture › hooks-session

## `prompt` (prompt admission)

`admitPrompt` (`prompt-admission.ts`) is the single prompt-admission body,
shared with the inbox stream and deduped on the host message id. Its
concerns, in order:

- _Admission and reset._ The body marks the session a live parent and
  performs `resetState`. When the worktree is unchanged, continuation
  carry rides along via `fingerprint.ts`. The reset releases the
  session's edge-registered children's metering counters; freeing at
  least one journals `type:"child-reset"`. It also clears evidence and
  latches.
- _Waiver and approval capture._ The body captures `USER WAIVER:` /
  `PLAN APPROVED:` literals. A waiver capture also parses its scope, the
  configured agent names named in the waiver text (`parseWaiverScope` in
  `src/markers/markers.ts`), into `userWaiverScope`.
- _Suspend and resume._ `captureSuspend` scans for the configured
  `suspendMarker` / `resumeMarker` literals (defaults `TURNSTILE OFF:` /
  `TURNSTILE ON:`) by strict `indexOf`; the later-occurring marker wins,
  and the winning action is journaled `type:"suspended"`. An OFF suspends
  enforcement for the session (fresh-start state clear via `clearState`,
  no restart-sticky merge); an ON resumes it (also fresh: no credit
  earned while suspended rehydrates).

  When `allowSuspend:false`, both
  markers are refused: journaled `refused:true` (with the refused
  marker's `action`) plus a parked marker-style diagnostic; no state
  changes, and the refused entry folds replay-inert (a refusal can never
  resurrect a suspension after a restart). When an allowed OFF shares the
  prompt with `PLAN APPROVED:` or `USER WAIVER:`, the waiver/approval is
  captured first and then wiped by the fresh-start clear (the clear is
  authoritative), with a skip notice journaled.

- _Near-miss diagnostics._ The body scans the text for marker-shaped
  near misses of the two literals (case, separator, or colon variants).
  This is diagnostic-only: the strict literal capture is untouched, the
  hits are journaled `type:"marker"` and parked for one-shot surfacing.
- _Intent nudge._ Under `intentNudge` (default on), admission also
  classifies the prompt via `classifyIntent` (`src/dispatch/intent.ts`). A
  detected implementation intent with no plan approval in the same
  admission journals `type:"intent"` (sessionID + signal kind) and arms
  a one-shot advisory nudge (one nudge per detected intent signal per
  session; a plan approval clears the latch). The nudge is delivered by
  prepending marker-syntax-free advisory prose to the first task
  delivery or the parent's own read delivery (`prependIntentNudge` /
  `prependIntentNudgeRead` in `hooks-core.ts`'s delivery helpers, text
  from `intentNudge` in `src/policy/policy.ts`). Advisory only: nothing gates,
  and a throw in classification journals `type:"error"` and never
  propagates from the prompt path.
- _Decision-ledger capture._ `captureLedgerBody`
  (`src/dispatch/prompt-admission.ts`), placed after the dedupe check and after
  the approval/waiver capture sequence, journals one `prov:stated` entry
  per admitted parent prompt, verbatim after redaction, capped at 2000
  chars, no relevance filtering ("continue" included). Pipeline-child
  dispatch prompts are skipped, and the capture is gated on
  `decisionLedger.enabled` (default `true`,
  [configuration](../usage/configuration.md)). Because it lives inside
  the single deduped admission body, both transport paths (the prompt
  hook and the inbox stream) capture exactly once.

## `generate` (decoding clamps)

`applyClamps` forces reviewer/plan-reviewer temperature to 0 and clamps
executor/test-runner/debugger to at most 0.2, plus one-per-boot draft
telemetry (`observeRequestDraft`, a bounded `type:"generate-draft"`
descriptor). Background generations (goal judge, warming) stay clean of
policy prose.

## `context` (primary-turn surface)

Pre-first-model-call; on v2.2.x hosts the main conversation turn fires
`session.context`, not `session.generate`. Its concerns:

- _Clamps and draft observation._ The body applies the same decoding
  clamps via the shared `applyClamps` helper (registering both hooks
  repairs the clamp gap: primary turns never rode `session.generate`)
  and observes the draft once per boot.
- _Policy injection._ `injectContextPolicy` (`context-surface.ts`)
  injects the orchestrator policy head (`orchestratorPolicyFor`) and any
  pending intent nudge into the draft's `system` array in place; the
  host builds the model request from the same object, so the prose
  precedes the first model call.
- _Parent guard._ Injection is parent-guarded: a config-known pipeline
  agent name on the draft, a registered child-to-parent edge
  (`ledger.childToParent`), or an unresolvable session id each skips
  with a journaled `reason` (`context-agent` / `context-child` /
  `context-no-id`).
- _Shared latch._ The shared `policyInjected` latch (declared on
  `GateState` in `src/util/types.ts`; carried and reset in
  `src/state/state-carry.ts`)
  dedupes against the `execute.after` prepend (whichever channel fires
  first wins), and the nudge is consumed one-shot from the same pending
  map.
- _Fail-open degradation._ An unusable draft shape journals one
  `type:"error"` row per boot and degrades to the `execute.after`
  fallback channel; a head append failure keeps the nudge pending;
  nothing ever throws.
- _Live posture line._ After a journaled gate-state transition (gate,
  verdict, plan, plan-review, suspension, engagement, block,
  task-complete), the journaler wrap in `posture.ts` arms a pending
  posture for the parent; the context hook consumes it one-shot and
  appends a one-line summary (`formatPostureLine`) naming the enforcement
  mode (armed / dormant / suspended) plus each gate's state, its
  release condition, and the evidence-freshness token
  (`evidence=STALE|FRESH`: STALE names the dirty flag the landing gate's
  freshness arm enforces). The line is advisory, read-only over the ledger
  (`peek`, no mint), fail-open, and lands after the parent guard and
  before the armed early-return, so suspended and dormant posture still
  surface.

  The pending posture is in-memory only: it is not journaled and
  replay does not restore it, so a transition fired just before a host
  restart or plugin reload delivers no line. That costs one missed
  advisory line; the next transition re-arms, and replay still restores
  the underlying gate state.

## `compaction` (gate-state snapshot)

Appends a system block demanding verbatim preservation of open findings,
AC status, and the last GATE/VERDICT markers, then the live gate-state
snapshot (`formatGateSnapshot`) from the ledger, so the demand arrives
with the concrete state beside it. The snapshot's `GATE:`/`VERDICT:`
tokens are de-tokenized (leading token lowercased) so it can never
re-parse as an authoritative marker. It reads, never mints, the parent
bucket via `ledger.peek`, keyed off `draft.sessionID` and falling back to
the last-admitted parent whenever parent resolution yields no bucket;
both paths degrade to instruction-only (fail-open, no mint, no journal
spam).
