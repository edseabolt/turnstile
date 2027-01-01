# Gate dispatch guards

[← docs/architecture/gates.md](gates.md)

The gates that guard task dispatches: which pipeline stage may dispatch
when, and what credit, marker, or waiver releases each.

## Reviewer dispatch

`guardReviewerDispatch` blocks a reviewer task dispatch until the parent
holds `hasGatePass`, and caps reviewer rounds per task at
`maxReviewerRounds` (default 2). A scoped waiver spends its own
allowance: at most `maxReviewerRounds` waiver-unblocked dispatches
(default 2). These are metered on the `reviewWaiverRounds` counter,
apart from `reviewRounds`. Escape: a `userWaiver` covering any configured
reviewer-set member (`agents.reviewerSet`; an unscoped waiver covers
every stage).

Decision-time journal fallback: when a pending unverified PASS cannot
correlate against the in-memory evidence tracker (another plugin instance
or a reload journaled the child's execution and edge after this instance
booted), the promotion path repairs from the journal
(`journalEvidenceFor` in `src/journal/evidence-fallback.ts`).
Journaled `child-edge` rows naming the parent restore their edges
(`restoreEdge`, never re-journaled); in-window `evidence` rows for the
parent or those children restore into the tracker (`restoreHit`). A
repaired correlation promotes the PASS exactly like a live one. The read
is fail-open (a database failure repairs nothing and the refusal stands)
and bounded: at most one repair read per parent per memo state, and each
refused dispatch attempt re-arms one more. The observe path reads only
while an unverified PASS is pending and the in-memory check has already
failed, so a blocked dispatch gains at most one bounded read.

## Plan approval

`enforcePlanApproval` blocks an executor task while any plan the dispatch
resolves to (prompt-referenced, then session-bound, then all pending) is
_pending_. A plan is pending when it holds neither a current
`hasPlanVerdict` nor a durable approved-plan record for this project
([persistence](persistence.md)).

Staleness differs by binding:

- A bound approval (the dispatch names exactly one existing plan) is stale
  only on that plan's **spec-region** edit or removal (`plan-edited` /
  `plan-missing`). The key hashes everything from `# Objective` onward,
  excluding the leading `# Progress` section, via `src/gates/plan-region.ts`;
  a malformed or missing Progress header falls back to whole-file keying.
  A same-content re-record under a new name is neither: the renamed row
  carries its prior name in the `names` column
  ([file layout](../journal/file-layout.md)), and the reconcile rebinds the
  bound name to the current row name when the alias's content key still
  matches the bound key, leaving the key field untouched (no STALE row). An
  alias whose key no longer matches, or a bound name with no alias, still
  journals `plan-missing`.
- An unbound approval goes stale on any plan-store change
  (`signature-mismatch`).
- An unbound reviewer APPROVE also arms the plan-name ask: the parent's
  next parent-facing delivery carries a one-shot advisory line
  (`planNameAskSection` in `src/policy/policy.ts`) asking the orchestrator
  to name the approved plan, whose prompt then binds through the human
  path. A bound approval (reviewer or human) clears the ask beside the
  intent-nudge latch, a retired task drops it, and an armed entry expires
  on its own TTL if no delivery arrives.

Escapes: a `userWaiver` covering `plan-reviewer` or `executor` (the
plan-gate stage group; unscoped covers every stage), a `PLAN APPROVED:`
prompt, permission `always`, or a one-shot `once` grant.

## Decomposition

`enforceDecomposition` blocks an executor task without a chunk cite when
the resolved plan (dispatch-named, then session-bound, then the first
sorted pending decomposed plan) carries a `## Decomposition` block. There
is no escape hatch.

## Planner-plan presence

A plan-reviewer dispatch is blocked when a planner ran in the current task
scope but no plan row reached the turnstile plan store after the planner
dispatch. The reviewer never reviews a plan that exists only in a dispatch
prompt. The block carries `reason: "planner-plan-unrecorded"` and comes
from `enforcePlannerPlanRecorded` in `src/gates/plan-gate-enforce.ts`.

The freshness anchor is the `plannerDispatchAt` map entry the single
admitted-dispatch exit stamps when a planner dispatch passes the guard
chain (`src/dispatch/dispatch-guard.ts`). A guard-refused planner attempt
(a leg cap or the dispatch budget) stamps nothing, so the plan a previous
admitted round recorded stays fresh. The anchor clears on a task-scope
reset. A session that never dispatched a planner keeps the pre-gate
behavior. The anchor is in-memory only: a restart mid-task drops it,
leaving the gate dormant until the parent's next admitted planner
dispatch re-stamps it.

The gate ingests the dispatch prompt's plan echo unconditionally at the
plan-reviewer dispatch (`ingestPlanEcho` in `src/gates/plans-store.ts`),
before the freshness read. Only a fenced code block carrying the plan shape
(the `## Decomposition` marker, or the canonical no-decomposition declaration)
ingests, so a planless prompt records nothing. The unconditional echo
re-records on every dispatch that embeds a fenced plan (an identical
re-record refreshes the row's `updatedAt` without touching its scheme). A
just-written echo row admits; a stale same-named row the prompt merely names
never does. Only a fence body with a line-start H1 heading ingests: a
marker-carrying fence without one is a nested-fence continuation fragment
(the tail of a plan whose inner fences split the scan), never the plan, so
it ingests nothing and contributes no attribution keys. A heading-less echo
body that would supersede an existing row under a different content key is
suppressed and journaled under the dropped-delivery prefix
(`planEchoTarget`), so a fragment can never overwrite a recorded plan.

The admit signal is freshness plus attribution: the project's newest plan row
must carry an `updatedAt` at or after the anchor (a row stamped exactly at
the anchor admits), and when the dispatch prompt embeds plan-shaped content
in a fenced code block, a fresh row must hold that content
(`freshRowHoldsPromptPlan` in `src/gates/plans-store.ts`, keyed from the
prompt's marker-carrying fences only, so a prose citation of the marker is
never plan-shaped content). A prompt whose embedded plan matches no fresh
row is blocked even when a concurrent session's row is fresh: the freshness
hit is that session's row, not this round's plan.

The mechanical delivery write is shape-admitted too
(`recordPlannerPlanDelivery` in `src/hooks/tool-hooks-after.ts`): a
planner result is recorded only when its text carries the plan shape
(`carriesPlanShape`: the `## Decomposition` marker, or the canonical
line-start `No decomposition: N files, M independently testable outcomes`
declaration a below-trigger plan carries instead of chunks). A
background-dispatch notification or other planless delivery journals a
drop row and records nothing. A dropped delivery also arms a one-shot
parent warning: the parent's next injected context carries
`[turnstile] planner plan NOT recorded (<reason>)` (the pending map on the
OpenCode context draft, `appendPlannerDropBody`; the replayed
`planner-drop` row on the Claude Code `admitPrompt` additional context),
so an unrecorded plan is never presented as ready.

Row names resolve through one rule (`resolvePlanRowName` in
`src/gates/plans-store.ts`): the plan's own heading derives the name
(`planNameFromHeading` scans the ATX heading levels shallowest-first and
slugs the first line at the shallowest level that yields a valid name,
fenced blocks excluded). A dispatch prompt's `*.md` mention names the row
only when it agrees with that heading; a mention naming a different
existing row never redirects a heading-bearing delivery, so the cited row
stays byte-identical and the delivery records under its own heading name.
So a prose doc citation ("follow AGENTS.md")
never names a plan row.

The planner template mandates a task-specific first heading
(`# Plan: <short task slug>`, see `agents/planner.md`), so
template-compliant plans name uniquely. Tasks whose slugs differ never
collapse onto one shared row name (`objective.md` under the earlier
template), and a delivery never supersedes an earlier task's row: a
re-plan supersedes a same-name row under its own heading-derived name, and
a candidate can no longer redirect it to another row's spelling. A
delivery that ignores the mandate still resolves
to its heading-derived name: a delivery titled with a deeper heading
level (for example `## Plan: fix login`) derives the same style of name
from that heading. A plan-shaped body with no heading at all still drops
with the journaled `no plan name` reason. The sole-row binding fallback,
the journaled drop, and the presence gate stay the fail-safe backstops
for that shape.

A concurrent session's plan write in the same project after this parent's
planner dispatch can no longer admit this parent's reviewer dispatch when
the dispatch prompt embeds a plan: the attribution check requires a fresh
row holding the embedded content. When the prompt carries no plan-shaped
content (it only names a plan, or names nothing), the newest-row stamp alone
still admits; the sole-row binding fallback and the journaled binding reason
stay the backstops for that shape. A prompt that only names a plan which is
in no store row can still be admitted by a concurrent session's fresh row;
that residual is deliberate (see the plan-store row-provenance follow-up)
and stays observable through the `plan-binding` journal row the fallback
writes.

Two further residuals share the same structural gap (plan rows carry no
writer provenance, so a cross-session write is indistinguishable from a
same-session one) and are accepted, not coded:

- A heading-less dispatch prompt whose single `*.md` candidate names a row
  another session's planner just wrote, and whose fenced content diverges,
  is suppressed by the echo's supersede guard; the residual that remains is
  a heading-less delivery through the whole-text delivery arms, which the
  single-candidate rule still names after the cited row. The deleted row
  would take its durable approval scheme with it: the owning session's next
  enforcing dispatch stale-drops its bound approval as if the plan had been
  edited. Re-approval restores it.
- A prompt that only names a plan in no store row can stand in a
  concurrent session's fresh row for admission (the naming-only residual
  above).

Both stay observable through the journaled `plan-binding` rows (the
fallback's binding reason, and the owning session's stale-drop), and both
close with the same structural fix: per-row writer provenance on plan rows.

The block message names both recoveries: re-dispatch the planner, or paste
the plan text into the dispatch prompt inside a fenced code block that
carries the `## Decomposition` marker. It carries no waiver escape tail:
a waiver cannot conjure a plan to review.

The gate is wrapped fail-open for an unreadable plan store: reads fail, a
`plan store unreadable` row is journaled, and the dispatch proceeds. A
store that reads but rejects writes (for example `SQLITE_BUSY` or a
read-only filesystem) is not covered by that arm: every reviewer dispatch
blocks, and both named recoveries stay unavailable until writes succeed.
Any other internal error journals a `plan-store gate:` row and proceeds.

The Claude Code adapter has no plan-reviewer surface and is untouched.

## Loop caps and the token budget

`guardDispatchBudget` caps dispatches per task: planner >
`maxPlannerRounds` (default 3), plan-reviewer >
`maxPlanReviewerRounds` (default 3), test-runner >
`maxTestRunnerRounds` (default 4), total > `maxTotalDispatches`
(default 16). A block on an
edge-registered child carries the end-the-turn-and-report clause (it
never admits a user prompt) and stamps `parent` on the entries. Escapes:
a `userWaiver` covering the dispatched stage (unscoped covers every
stage), or the parent's next prompt (it releases the registered
children's counters).

### Per-task token/cost budget (opt-in caps)

`tokenBudgetMode` (default `advise`) gates a per-task ceiling on tokens
and cost. The dispatch-budget boundary enforces it (`guardTokenBudget` in
`src/dispatch/dispatch-budget.ts`), after the loop caps and the total
budget, so those reasons keep precedence.

The running totals (`tokensUsed`/`costUsed` on `GateState`) advance from
the same turn-usage stream that feeds the `token-usage` rows. Each
completed assistant turn adds its five token components and its
host-precomputed cost to the owning task root's bucket. A child's usage
draws down the parent's task budget via the childToParent edge, so
`tokenUsage: "off"` disables the budget too. The token cap is
`maxTokensPerTask` and the cost cap is `maxCostPerTaskUsd`; both
default `0` (unlimited), so the default config is inert.

Check order: token cap, then cost cap; the first exceeded reason wins.

Under `enforce`, the crossing dispatch is blocked with the standard
STOP-and-escalate `BLOCKED by turnstile:` message. The block is journaled
as `blocked` + `escalation`, reason `token-budget`, details
`{kind, used, cap}`. Under `advise`, the dispatch proceeds and one
advisory `token-budget` row (`enforced:false`) is journaled per task per
cap kind. A sticky flag dedups a sustained exceedance until the
task-scope reset clears it.

A waiver covering the dispatched stage exempts the budget like every
other dispatch cap. A new task resets the counters to fresh 0, never
replay-restored: a restart mid-task drops the running total, the
fail-open direction.

## Read horizon

`guardReadLimit` blocks whole-file reads from `readBlock` (default 15)
per parent onward and warns once at `readWarn` (default 8). There is no
escape hatch.
