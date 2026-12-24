# A task, end to end

The three lifelines: orchestrator (parent session), child subagent sessions,
and the journal, the only persistence edge.

Parent: docs/architecture.md · Children: none · Siblings: gates, gates-lifecycle, gates-dispatch, gates-tool, gates-modes, gates-review-credit, gates-opt-ins, hooks, hooks-session, hooks-tool, hooks-permission-events, claude-code, claude-code-gates, claude-code-review-capture, claude-code-plan-approval, claude-code-hooks, startup-guards, persistence, persistence-cc, policy-injection, policy-injection-cc, policy-status-tail, security, invariants, positioning

turnstile docs › architecture › task-flow

![Task flow](../images/d03-task-flow.svg)

A typical enforced run:

1. The user's prompt is admitted; a new task resets prior gate state (or
   carries earned flags across a continuation prompt with an unchanged
   worktree fingerprint).
2. The planner runs (subject only to loop caps); its `AC-n`/`chunk-N` plan
   lands in the journal database's plan store. With `requirementsPhase: true` a
   non-trivial task first dispatches the requirements subagent, whose spec
   (after the Open Questions round-trip) is passed verbatim into the planner
   dispatch (see [Requirements phase](gates-opt-ins.md#requirements-phase-opt-in-ungated)).
3. The plan-reviewer must APPROVE. A BLOCK dead-ends nothing: the plan is
   revised and re-review is attributed via round-scoped evidence (the newest
   dispatched plan-reviewer round wins within the parent).
4. The executor is gated on plan approval (keyed on the plan's **spec
   region**; the plan-approval row in [gates-dispatch.md](gates-dispatch.md) defines the hashing). Its result must
   cite `chunk-N` / `AC-n` entries from the decomposition.

   A **maintenance
   dispatch** (prompt declares maintenance scope for the live bound plan and
   the working-tree diff touches only non-src surfaces) rides a lighter
   path: it skips the plan-approval and decomposition gates and is capped at
   4 per plan. Eligibility is canonical in `src/gates/maintenance.ts`; the journaling
   semantics are in [journal/entry-types.md](../journal/entry-types.md)'s `maintenance` entry.

   An executor result may instead stop with a `QUESTION:` marker: the pipeline
   pauses until the user's answer (the next dispatch prompt), a cancel, or the
   configured timeout resolves it (see
   [Executor question pause](gates-opt-ins.md#executor-question-pause)).

5. The test-runner's `GATE: PASS` may require corroborating exit-0 bash
   evidence (`gateEvidence:"enforce"`); without it the flag is held as
   `unverifiedPass` and promoted when evidence arrives, including when a
   late child→parent edge back-fills the correlation, and only for
   executions journaled within the parent's current task window.
6. The reviewer's APPROVE credits the landing gate; under
   `reviewEnsemble:"enforce"` only after ≥2 unwaived reviewer dispatches.
   The reviewer protocol (agents/reviewer.md) bounds default execution on a
   re-review round to the fix delta: journaled gate rows stand in for the
   base-head chain, and the full chain re-runs only when the delta touches
   the gate core, the markers, or the test harness.
7. `git push` is blocked until reviewer approval exists; the interactive
   landing ask arms immediately when the session carries a credited reviewer
   APPROVE that the prompt reset just dropped, and on a repeat push otherwise.
   With `evidenceFreshGate` on (default), an approved push is additionally
   withheld while the evidence bundle is stale (a journaled gate-state change
   after the last emit) until the emit is re-run.
   The policy text also instructs the executor to refresh the evidence bundle
   (re-emit and commit the .turnstile/ pair) before every push that adds
   commits to an open PR; the freshness arm enforces the journal side of
   that rule mechanically, while the committed-badge side stays prose
   enforcement.
