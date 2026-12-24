# Gate dispatch guards

The gates that interpose on task dispatches: which pipeline stage may
dispatch when, and what credit, marker, or waiver releases each.

Parent: docs/architecture/gates.md · Children: none · Siblings: gates-lifecycle, gates-tool, gates-modes, gates-review-credit, gates-opt-ins, hooks, hooks-session, hooks-tool, hooks-permission-events, claude-code, claude-code-gates, claude-code-review-capture, claude-code-plan-approval, claude-code-hooks, startup-guards, task-flow, persistence, persistence-cc, policy-injection, policy-injection-cc, policy-status-tail, security, invariants, positioning

turnstile docs › architecture › gates-dispatch

## Reviewer dispatch

`guardReviewerDispatch` blocks a reviewer task dispatch until the parent
holds `hasGatePass`, and caps reviewer rounds at 2 per task. A scoped
waiver spends its own allowance: at most 2 waiver-unblocked dispatches,
metered on the `reviewWaiverRounds` counter apart from `reviewRounds`.
Escape: a `userWaiver` covering any configured reviewer-set member
(`agents.reviewerSet`; an unscoped waiver covers every stage).

## Plan approval

`enforcePlanApproval` blocks an executor task while any plan the dispatch
resolves to (prompt-referenced, then session-bound, then all pending) is
_pending_: it holds neither a current `hasPlanVerdict` nor a durable
approved-plan record for this project ([persistence](persistence.md)).

Staleness differs by binding:

- A bound approval (the dispatch names exactly one existing plan) is stale
  only on that plan's **spec-region** edit or removal (`plan-edited` /
  `plan-missing`). The key hashes everything from `# Objective` onward,
  excluding the leading `# Progress` section, via `src/gates/plan-region.ts`;
  a malformed or missing Progress header falls back to whole-file keying.
- An unbound approval goes stale on any plan-store change
  (`signature-mismatch`).

Escapes: a `userWaiver` covering `plan-reviewer` or `executor` (the
plan-gate stage group; unscoped covers every stage), a `PLAN APPROVED:`
prompt, permission `always`, or a one-shot `once` grant.

## Decomposition

`enforceDecomposition` blocks an executor task without a chunk cite when
the resolved plan (dispatch-named, then session-bound, then the first
sorted pending decomposed plan) carries a `## Decomposition` block. There
is no escape hatch.

## Planner-plan presence

A plan-reviewer dispatch is blocked (`reason: "planner-plan-unrecorded"`,
`enforcePlannerPlanRecorded` in `src/gates/plan-gate-enforce.ts`) when a
planner ran in the current task scope but no plan row reached the turnstile
plan store after the planner dispatch: the reviewer never reviews a plan
that exists only in a dispatch prompt. The freshness anchor is the
`plannerDispatchAt` map entry the planner arm of the dispatch prologue
stamps (`src/dispatch/dispatch-guard.ts`); it clears on a task-scope reset,
and a session that never dispatched a planner keeps the pre-gate behavior.
The freshness anchor is in-memory only: a restart mid-task drops it,
leaving the gate dormant until the parent's next planner dispatch
re-stamps it.

The admit signal is freshness-first: the project's newest plan row must
carry an `updatedAt` at or after the anchor (the mechanical delivery
write; a row stamped exactly at the anchor admits). On a freshness miss
the dispatch prompt's plan echo is ingested as the side-effect write
(`ingestPlanEcho` in `src/gates/plans-store.ts`: only a fenced code block
carrying the `## Decomposition` marker ingests, so a planless prompt
records nothing) and the scan is re-read, so a just-written echo row
admits and a stale same-named row the prompt merely names never does.
The mechanical delivery write is shape-admitted too
(`recordPlannerPlanDelivery` in `src/hooks/tool-hooks-after.ts`): a
planner result is recorded only when its text carries the `## Decomposition`
marker, so a background-dispatch notification or other planless delivery
journals a drop row and records nothing. Row names resolve through one
rule (`resolvePlanRowName` in `src/gates/plans-store.ts`): the plan's
first heading owns the name; a dispatch prompt's `*.md` mention names the
row only when it agrees with that heading or already names an existing
row (a re-plan supersedes in place), so a prose doc citation ("follow
AGENTS.md") never names a plan row.
The planner template mandates a task-specific first heading
(`# Plan: <short task slug>`, see `agents/planner.md`), so
template-compliant plans name uniquely: tasks whose slugs differ never
collapse onto one shared row name (`objective.md` under the earlier
template), and a delivery never supersedes an earlier task's row unless
the two share a slug. A delivery that ignores
the mandate still resolves to its first heading's name; the sole-row
binding fallback, the journaled drop, and the presence gate stay the
fail-safe backstops for that shape.
The admit signal is the project's newest plan row stamp regardless of
name, so a concurrent session's plan write in the same project after
this parent's planner dispatch can admit this parent's reviewer
dispatch (an accepted trade-off: per-project freshness over per-plan
bookkeeping).
The block message names both recoveries (re-dispatch the planner, or
paste the plan text into the dispatch prompt inside a fenced code block
that carries the `## Decomposition` marker) and carries no waiver escape
tail: a waiver cannot conjure a plan to review. The gate is wrapped
fail-open for an unreadable plan store: reads fail, a `plan store
unreadable` row is journaled, and the dispatch proceeds. A store that
reads but rejects writes (for example `SQLITE_BUSY` or a read-only
filesystem) is not covered by that arm: every reviewer dispatch blocks
and both named recoveries stay unavailable until writes succeed. Any
other internal error journals a `plan-store gate:` row and proceeds.
The Claude Code adapter has no plan-reviewer surface and is untouched.

## Loop caps and the token budget

`guardDispatchBudget` caps dispatches per task: planner > 3,
plan-reviewer > 3, test-runner > 4, total > 16. A block on an
edge-registered child carries the end-the-turn-and-report clause (it
never admits a user prompt) and stamps `parent` on the entries. Escapes:
a `userWaiver` covering the dispatched stage (unscoped covers every
stage); the parent's next prompt (it releases the registered children's
counters).

### Per-task token/cost budget (opt-in caps)

`tokenBudgetMode` (default `advise`) gates a per-task ceiling on tokens and
cost, enforced in the dispatch-budget boundary (`guardTokenBudget` in
`src/dispatch/dispatch-budget.ts`, checked after the loop caps and the total
budget, so those reasons keep precedence). The running totals
(`tokensUsed`/`costUsed` on `GateState`) advance from the same turn-usage
stream that feeds the `token-usage` rows: each completed assistant turn adds
its five token components and its host-precomputed cost to the owning task
root's bucket (a child's usage draws down the parent's task budget via the
childToParent edge), so `tokenUsage: "off"` disables the budget too. Both
caps default `0` (unlimited), so the default config is inert.

Check order:
token cap, then cost cap; the first exceeded reason wins. Under `enforce`
the crossing dispatch is blocked with the standard STOP-and-escalate
`BLOCKED by turnstile:` message (journaled `blocked` + `escalation`, reason
`token-budget`, details `{kind, used, cap}`); under `advise` the dispatch
proceeds and one advisory `token-budget` row (`enforced:false`) is journaled
per task per cap kind (a sticky flag dedups a sustained exceedance until the
task-scope reset clears it).

A waiver covering the dispatched stage exempts
the budget like every other dispatch cap, and a new task resets the counters
(fresh 0, never replay-restored: a restart mid-task drops the running total,
the fail-open direction).

## Read horizon

`guardReadLimit` blocks whole-file reads from the 15th per parent onward
and warns once at 8. There is no escape hatch.
