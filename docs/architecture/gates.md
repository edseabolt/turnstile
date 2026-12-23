# Gate state machine

All state is keyed per parent session. `replayGrace` gives restart-restored
flags a one-prompt survival window. Continuation carry (default on) re-arms
that window when a continuing prompt has an unchanged worktree fingerprint
and earned credit (a green test gate or a reviewer approval).

A retired task's credit rides the same window when the review phase was
interrupted mid-flight: the task has a green test gate, at least one counted
reviewer dispatch or waived reviewer round, and no credited reviewer
approval (`isInterruptedReview`, `src/state/task-scope.ts`). Both the live abort
path and the restart-replay path recover identically; the journaled
`continuation` row carries `recovery: true` in that case. The recovery
re-opens the retired task's plan-bound scope. That scope then persists like
any live plan-bound green task: bounded by the ensemble cap and the landing
gate, not by prompt count.

### Dormant-until-engaged

Enforcement is dormant by default (`alwaysEnforce: false`). A fresh session's
reactive gates (the dispatch guards for plan, decomposition, budget, and the
reviewer ensemble; the hands-on and bash-write ladders; the landing gate; the
commit lint; and the read horizon) sleep until the pipeline engages. The
user-configured denylists (`toolPolicy.bashDeny` / `toolPolicy.pathDeny`), the
built-in CI/CD protected class (`toolPolicy.cicdGuard`, below), and
all telemetry (dispatch, landing, hands-on, scratch rows) keep running while
dormant, so the audit trail stays complete. The `engaged` flag on the parent
bucket arms enforcement:

- **Arm**: a prompt carrying the `PLAN APPROVED:` marker (reason
  `plan-approved`), a prompt classified `plan-ref` or `dispatch` by the
  intent classifier (reasons `plan-reference` / `dispatch-request`), or an
  actual planner dispatch (reason `dispatch-request`). Every transition
  journals a `type:"engagement"` row.
- **Sleep**: task retire (`markTaskComplete`, reason `task-complete`), the
  `TURNSTILE OFF:` suspend clear (reason `abort`), and a scope-changing new
  prompt with no continuation credit (reason `continuation-drop`; on a
  carry, `mergeAfterReplay` preserves `engaged` like the other
  restart-sticky flags, and replay restores it last-wins from the journal).
- **Hint**: while dormant, a `work`/`issue`-intent prompt produces exactly
  the existing one-time advisory nudge; a dispatch/plan-ref prompt journals
  its `intent` row but never nudges (engagement replaced the reminder).
  The orchestrator policy head is also gated: a dormant session's context
  and deliveries stay clean of pipeline governance prose.

`alwaysEnforce: true` restores the legacy always-armed behavior in one
branch of the `enforcementArmed` predicate consulted at the four choke
points (`guardedTaskDispatch`, `handleBashDispatch`, `handleWriteEditDispatch`,
`handleReadBudget`); the guards themselves are unchanged.

![Gate state machine](../images/d04-gate-state.svg)

### What each gate blocks

| Gate                  | Guard                                            | Blocks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Escape hatches                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reviewer dispatch     | `guardReviewerDispatch`                          | reviewer task until `hasGatePass`; round cap 2 (a scoped waiver spends its own allowance: max 2 waiver-unblocked dispatches on `reviewWaiverRounds`, metered apart from `reviewRounds`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `userWaiver` covering any configured reviewer-set member (`agents.reviewerSet`; unscoped covers every stage)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Plan approval         | `enforcePlanApproval`                            | executor task while any plan the dispatch resolves to (prompt-referenced → session-bound → all pending) is _pending_: it holds neither a current `hasPlanVerdict` (a bound approval (dispatch-named plan) is stale only on that plan's **spec-region** edit/removal (`plan-edited` / `plan-missing`; the key hashes everything from `# Objective` onward, excluding the leading `# Progress` section, via `src/gates/plan-region.ts`; a malformed or missing Progress header falls back to whole-file keying); unbound approvals go stale on any plan-store change (`signature-mismatch`) nor a durable approved-plan record for this project ([persistence](persistence.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `userWaiver` covering `plan-reviewer` or `executor` (the plan-gate stage group; unscoped covers every stage), `PLAN APPROVED:`, permission `always`, one-shot `once` grant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Decomposition         | `enforceDecomposition`                           | executor task without a chunk cite when the resolved plan (dispatch-named → session-bound → first sorted _pending_ decomposed) carries `## Decomposition`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | none                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Planner-plan presence | `enforcePlannerPlanRecorded`                     | plan-reviewer task when a planner ran in the current task scope but no plan row reached the plan store after the planner dispatch (the mechanical delivery write never landed)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | none (no waiver tail: re-dispatch the planner, or echo the plan text in the dispatch prompt inside a fenced code block carrying a ## Decomposition heading, which is ingested as a draft row at dispatch)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Loop caps / budget    | `guardDispatchBudget`                            | planner>3, plan-reviewer>3, test-runner>4, total>16; then the per-task token/cost budget (`guardTokenBudget`: `maxTokensPerTask`/`maxCostPerTaskUsd` under `tokenBudgetMode`, see [below](#per-task-tokencost-budget-opt-in-caps)); a block on an edge-registered child carries the end-the-turn-and-report clause (it never admits a user prompt) and stamps `parent` on the entries                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `userWaiver` covering the dispatched stage (unscoped covers every stage); the parent's next prompt (releases the registered children's counters)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Read horizon          | `guardReadLimit`                                 | whole-file read #15+ per parent (warn once at 8)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | none                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Reviewer ensemble     | `reviewEnsembleComplete`                         | landing credit below 2 unwaived reviewer dispatches (a reviewer dispatch admitted on the dormant arm, i.e. a session disengaged by `continuation-drop`, also increments the ensemble counter and journals the count entry via `countReviewerEnsemble`, so the credit check stays symmetric with dispatch-time admission; the dormant arm neither consumes nor is bounded by the round cap); a counted APPROVE must also be grounded in a journaled `GATE: PASS` or an evidence-tracker hit (see [reviewer credit grounding](#reviewer-credit-grounding)); under `reviewEnsembleDiversity:"agent"`/`"model"` (enforce mode only) the counted dispatches must additionally carry distinct reviewer agents / model IDs, observed at reviewer result delivery into `reviewerEnsembleIdentities` (one slot per counted dispatch, filled verdict-agnostically (a BLOCK delivery fills its slot too; waived dispatches never claim one)); the eligible reviewer names are the configured `agents.reviewerSet` (default: the configured `agents.reviewer` name plus the shipped second reviewer `reviewer2`), so dispatches to any set member count and capture their own identity; an identity list shorter than the dispatch count, or a duplicate identity on the chosen axis, refuses the credit (fail-closed: an unobserved identity cannot prove diversity); a reviewer dispatch admitted against an already-retired task (`taskComplete`, e.g. same-turn after a `TASK DONE:` marker) first re-arms the ensemble metering (`reviewerDispatches`, `reviewerEnsembleIdentities`, `reviewRounds`, `reviewWaiverRounds` reset to fresh via `resetRetiredTaskEnsemble`, before the round-cap enforcement and the count), so the post-retire ensemble starts and can complete independently of the retired task's count; a retired bucket with no post-retire dispatch keeps its count for the interrupted-review recovery carry | `reviewEnsemble:"advise"`; `reviewEnsembleDiversity:"off"` (the default) skips the identity check entirely; at load, `maxReviewerRounds < 2` under `reviewEnsemble:"enforce"` is clamped to 2 with a warning naming the original value (the clamp pattern of `readBudgetWarning`), so the ensemble is always satisfiable                                                                                                                                                                                                                                                                                                                                                                                  |
| Landing               | `guardLanding`                                   | `git push` without `hasReviewApprove`: a repeat attempt (or a credited first attempt) journals the permission ask and arms the latch in BOTH `escalation` modes (within-TTL dedupe hits take the block path, the no-human fallback); a live user waiver whose scope covers the effective reviewer set (or unscoped) releases the push before the empty-diff probe and journals the `tool` row with `exempt:"waiver"`, so an out-of-scope or consumed waiver still falls through to the ladder; the landing permission arm (`evaluateLandingArm`) is inert under the same coverage, mirroring the hands-on arm                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | reviewer `VERDICT: APPROVE` / `PLAN APPROVED:` / permission `always` / `once` / user waiver covering the effective reviewer set (unscoped covers every stage) / provable empty diff (`emptyDiffExempt`); with `evidenceFreshGate` on (default), an approved release is additionally withheld while the evidence bundle is stale (a journaled `gate`/`plan`/`verdict` row after the last `event:"emit"` row; the `evidence-stale` block names the re-emit command and never increments `landingBlocks` or arms the ask; the pending `once`-grant release (`consumeLandingGrant` early return in `src/hooks/bash-write-guard.ts`) sits before `guardLanding` entirely, so it is not freshness-gated either) |
| Hands-on              | `guardHandsOn` / `guardBashWrite`                | parent-session and non-pipeline-subagent `write`/`edit` (always on; a registered pipeline child never gates: a configured pipeline agent name on the event exempts, with the child→parent edge + emitter fallback behind it via `resolveChildStatus`, fail-closed on an unresolved agent; plan approval does not release it) and, via `guardBashWrite` (`toolPolicy.bashWriteGate`, default true), confident file-writing bash commands (`cat > f`, `echo x >> f`, `tee f`, `sed -i`/`--in-place`, `cp`/`mv`/`dd`/`truncate`/`touch`); output capture (`> /dev/null`, `npm test > log`), `2>&1`, heredoc-bearing commands (`cat <<EOF`: body lines are stdin data, so the command is observed, never gated), `tee /dev/null`/fd-dup operands, and `dd of=/dev/...` never gate, and every write-shaped command journals `handsOn` telemetry via `observeBashWrite`; a repeat attempt journals the permission ask and arms the latch in BOTH `escalation` modes (within-TTL dedupe hits take the block path, the no-human fallback)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `handsOnRelease` (permission `always`), `pendingOnceGrant.handsOn`, `userWaiver` covering `executor` (unscoped covers every stage)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Tool policy           | `guardBash` / `guardCommitMessage` / `guardPath` | denied git operations (worktree, branch switch, merge, `gh pr`), non-conforming commit subjects                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | the denylists default empty: configuring a rule is what turns it on; `TURNSTILE OFF:` suspends session-wide                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| CI/CD class           | `guardCicdPath` / `guardCicdBashWrite`           | the built-in CI/CD configuration protected class (`toolPolicy.cicdGuard`, default true): parent `write`/`edit` targets and write-shaped bash redirect/`tee` targets (via `collectBashWriteTargets`) matching `cicdPaths` ⊕ `cicdExtraPaths`: `.github/workflows/`, `.github/CODEOWNERS`, `.gitlab-ci.yml`, `.circleci/`, `.drone.yml`, `Jenkinsfile`, `azure-pipelines.yml`, `.travis.yml` by default; enforces regardless of arming (like the denylists) and after the child/scratch exemptions, so a registered child session's planned edits are never blocked (any edge-registered subagent, mirroring the hands-on exemption); a match journals `{type:"blocked", reason:"cicd-guard", rule:<index>, list:<source list>}` and throws; heredoc body lines are never targets (the bash arm skips the simples marked as body lines, while the heredoc operator-carrying simple keeps its redirect/`tee` targets collectable, so `cat > f <<EOF` into a protected path blocks); reads (`cat .github/workflows/ci.yml`) and `/dev`/output-capture targets never match; `cp`/`mv`/`sed -i`/`touch`/`dd` destinations are not extracted (they still hit the hands-on ladder for parents)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `toolPolicy.cicdAllow` (checked before the class; anchor a pattern on the repo's directory name to scope a global-config exemption to one repository); `cicdGuard: false`; a `pathDeny` match still blocks (deny wins)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Secret write          | `guardSecretWrite`                               | a write/edit/bash payload whose content matches a secret pattern (the compiled built-ins plus `secrets.patterns` extras, from `src/util/secret-patterns.ts`): the write/edit arm scans `input.content` ?? `input.newString` (new content only; `oldString` is already on disk) before the child/scratch exemptions, so a pipeline child's write is covered too, and the bash arm scans the full command text (heredoc bodies ride inside it); the tool-call payload only, never a file read; `secrets.writeGuard: "advise"` (default) journals `{type:"tool", secretWrite:true, pattern:<index>}` and stashes one advisory nudge for the next delivery, `enforce` journals `{type:"blocked", reason:"secret-write"}` and throws, `off` disables; with `secrets.entropy` on, a no-match write carrying a high-entropy literal journals an advisory-only `entropy:true` row that never blocks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `secrets.writeGuard: "off"`; `TURNSTILE OFF:` suspends session-wide                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

### Planner-plan presence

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
the two share a slug. A delivery that ignores the mandate still resolves
to its first heading's name; the sole-row binding fallback, the journaled
drop, and the presence gate stay the fail-safe backstops for that shape.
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

### Reviewer credit grounding

A counted reviewer `VERDICT: APPROVE` must correlate with the task's
journaled verification facts. At `creditReviewApproval`
(`src/hooks/hooks-core.ts`) every reviewer APPROVE is run through
`correlateReviewCredit` (`src/hooks/review-credit.ts`): the verdict counts as
credit only when a prior journaled `GATE: PASS` for the parent in the task
window (`hasGatePass`) or a live evidence-tracker hit grounds it. Dispatch
records and touched change-set paths are journaled as informational hits but
never ground alone, so a waiver-opened reviewer dispatch cannot self-ground.

An ungrounded verdict is uncounted (`hasReviewApprove` stays false), journals
a `review-credit` row with `decision:"uncounted"` plus a refusal-stamped
ensemble entry (`refusedApprove:true`, the same replay suppression the
ensemble-incomplete refusal uses), and fires one bounded citation-only
re-prompt (`retryReviewerGrounding`): the reviewer is asked to restate the
marker and cite the verified gate pass or test run it rests on, never to
re-review. The re-prompt shares the compliance retry's per-child
`agentMarkerRetry` budget and journals the same `marker-retry` row shape.
When a later grounded credit lands, a clearing ensemble entry
(`refusedApprove:false`) is journaled so replay's last-wins suppression does
not bury it.

`gateEvidence:"off"` skips the correlation entirely (credit
behaves as before the grounding check). Correlation errors fail open: an
`error` row is journaled and the verdict credits. Every correlation outcome
is journaled as a `review-credit` row ([persistence](persistence.md)), so the
approval's provenance stays inspectable. `guardReviewerDispatch` still blocks
the reviewer dispatch itself until `hasGatePass`; the grounding check closes
the remaining holes (waiver-opened dispatches, gate resets, out-of-band
deliveries).

### Plan-echo suppression

Marker lines that also appear in the plan file content are treated as echoes
of untrusted text: before the live parse of plan-reviewer output, any GATE or
VERDICT line whose text matches a line of the round's plan files is removed. A
genuine verdict never matches the plan, so only echoed poison is suppressed.
An unreadable plan suppresses nothing (fail open). The round's plan files are
the names the latest plan-reviewer dispatch prompt mentioned
(`planReviewTarget`); the reader (`Gates.planEchoText`,
`src/gates/plan-gate-status.ts`) concatenates their contents with a bounded
mtime-keyed cache, skips missing or oversized (over 1 MiB) files, and journals
non-ENOENT read errors. Only the plan-reviewer emitter is sanitized: it is the
one verdict-authoritative emitter fed plan content as untrusted input.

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

### Loop guard (loop suspensions)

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

### Observe mode (adoption period)

`observeSessions: N` (default `0`) suppresses the deliberate block for the
first N admitted parent sessions. Every gate above keeps evaluating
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

### Gate suspension overlay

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

### User plan review (opt-in pause)

With `planUserReview: true` (default `false`, the fully-automated flow), the
pipeline pauses between the planner writing a plan and the plan-reviewer
dispatch: an admitted planner dispatch arms `planReviewPending` (journaled as
a `plan-review` `pause` row), and the next plan-reviewer dispatch is blocked
with a deliberate `BLOCKED by turnstile:` error naming the pending plan and
the two literals.

The user accepts or rejects via their OWN prompt:
`planReviewAcceptMarker` (default `PLAN REVIEWED:`) clears the pause so
the reviewer dispatch proceeds (the reviewer reads the plan text from the
plan store; the accept does not change it), and
`planReviewRejectMarker` (default `PLAN REJECTED:`) retires the task scope
with no counted plan-reviewer dispatch (a new planner dispatch re-arms the
pause).

The flag is restart-sticky: it rides `carryStickyFlags` across
task-scope resets and is restored by the last-wins `plan-review` replay fold,
so the pause survives both a restart and the user-prompt boundary. The
literals are admission-only (never agent-dispatchable) and waivers do not
bypass the pause; a prompt carrying neither literal leaves the pause armed
(fail-toward-strict: a lost accept never dispatches an unreviewed plan).

### Executor question pause

When the executor's task result carries a first-sight `QUESTION: <text>`
marker (parsed by `parseQuestionMarker`; only the configured executor stage's
deliveries carry question authority: a question from any other emitter is
journaled `authority:"suppressed"` and pauses nothing), the parent's bucket
arms `questionPending`/`questionOpenedAt` and journals a `question` `open`
row. The next pipeline dispatch is blocked with a deliberate
`BLOCKED by turnstile:` error naming the question (journaled
`reason:"question-pending"`); the dispatch after that block is the
user-relayed answer: both fields clear, an `answer` row journals, and the
dispatch proceeds with its prompt verbatim.

The user can cancel instead:
`questionCancelMarker` (default `QUESTION CANCELLED:`) in their own prompt
clears the pause and journals a `cancel` row. A pending question aged past
`questionTimeoutMinutes` (default `0`: never) resolves per
`questionTimeoutAction`: `hold` (default) keeps blocking; `resume` clears the
pause, journals a `timeout` row, and lets the dispatch proceed with a warning
line appended to the dispatch prompt.

The pause is task-scoped and
restart-sticky: it rides `carryStickyFlags`/`mergeAfterReplay` and the
continuation-carry predicate, and is restored by the last-wins `question`
replay fold (the open row's `ts` re-arms the timeout clock, so a restart does
not reset it).

### Requirements phase (opt-in, ungated)

With `requirementsPhase: true` (default `false`; the pipeline is
byte-identical when off), non-trivial tasks dispatch a `requirements` subagent
before the planner: it converts the user's request into a spec (objective,
explicit/implied requirements, constraints, non-goals, numbered acceptance
criteria `AC-1…AC-n`, and Open Questions each marked blocking or
non-blocking). The orchestrator relays any remaining Open Questions to the
user, folds the written answers in (an explicit delegation is recorded with
its scope), and passes the finalized spec verbatim into the planner dispatch
prompt.

If the task needs the spec on disk, the dispatch prompt names a path
under `.opencode/requirements/`; the requirements agent's definition allows
writes there (a repo-local convention, not a config key) and it still
returns the spec verbatim. Trivial tasks (small fixes, renames, doc/config changes) skip the
leg.

The phase is soft and ungated: it emits no marker and no gate. The only
enforcement surface is the loop cap (`maxRequirementsRounds`, default 2,
counted in `requirementsRounds` and the total dispatch budget, waived
dispatches exempt) and the injected policy prose
(`requirementsPhaseSection` in `src/policy/policy.ts`, appended under the
`planUserReview` precedent). The leg is not a pipeline stage in the
mechanical `PIPELINE:` successor logic beyond the requirements→planner edge
(`nextStage` in `src/state/state.ts`, keyed on the optional `PipelineStages.requirements`
name); a requirements dispatch in a still-dormant session is admitted without
engaging enforcement: the planner dispatch that follows engages and runs the
full chain.

### Test-overlap corroboration (opt-in)

`requireTestOverlap: true` (default `false`) corroborates a first-sight
`GATE: PASS` with change-set overlap: the tests that ran must relate to the
files the task changed. Two capture surfaces feed the evidence tracker
(`src/policy/evidence.ts`, `src/policy/evidence-hits.ts`; the pure computation lives in
`src/policy/overlap.ts`):

- Executed test files: path-like tokens from the exit-0 bash/shell command
  line and from the command's stdout window (tail-capped at 64 KB, scanned
  and discarded, never retained), classified as test files by the
  `testOverlapTestFilePattern` regex list (cross-ecosystem defaults:
  JS/TS, Python, Go, Rust, Java/Kotlin, Ruby, C/C++).
- Touched files: the write/edit target paths of the parent and its pipeline
  children, recorded per task window.

At PASS evaluation (`computeOverlapFields` in `src/dispatch/verdict-capture.ts`) the
overlap computes beside the ordinary evidence stamp. An empty touched set or
an executed set with no extractable tokens journals `skipped` and today's
evidence behavior stands; a touched set entirely matching
`testOverlapExempt` globs journals `exempt: true`. A zero-overlap verdict
under `gateEvidence: "enforce"` forces `passVerified = false`: the gate
stays red, `unverifiedPass` is stamped, and the ordinary
unverified-PASS/escalation/waiver ladder asks the human (no new block
path). Under `flag` the event is stamped `overlap` but still flips. The
computation is fail-open: an error journals `type:"error"` and leaves gate
behavior byte-identical to the no-overlap path. The evidence rides the
`type:"gate"` journal row as `overlap` ([persistence](persistence.md)).

### Key `GateState` fields (`src/util/types.ts`)

| Field                                                                                        | Set by                                                                                                                                                                                                                                                             | Cleared by                                                                                                                                                                                                                                | Blocks                                                                                                                                        |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `hasGatePass`                                                                                | first-sight `GATE: PASS`; evidence promotion; replay                                                                                                                                                                                                               | `GATE: FAIL` (latest-wins); prompt reset                                                                                                                                                                                                  | reviewer dispatch                                                                                                                             |
| `unverifiedPass`                                                                             | `GATE: PASS` without correlated exit-0 test (`gateEvidence:"enforce"`)                                                                                                                                                                                             | green flip; FAIL; task reset                                                                                                                                                                                                              | reviewer block reason becomes `gate-unverified`                                                                                               |
| `hasPlanVerdict`                                                                             | plan-reviewer APPROVE; `PLAN APPROVED:`; permission `always`; replay                                                                                                                                                                                               | BLOCK; signature mismatch; prompt reset                                                                                                                                                                                                   | executor dispatch                                                                                                                             |
| `plansSignature`                                                                             | stamped at approval from the row-based plan-store signature; replayed from the `plansSig` journal field; governs **unbound** approvals only                                                                                                                        | BLOCK; (unbound) plan-store change ⇒ `signature-mismatch` STALE journaled + re-review                                                                                                                                                     | stale unbound approvals                                                                                                                       |
| `approvedPlan` / `approvedPlanKey`                                                           | stamped at approval when the dispatch prompt names exactly one existing plan file (replayed from the `plan`/`planKey` journal fields); a bound approval is also recorded durably in the database `approvals` table (project-scoped, [persistence](persistence.md)) | BLOCK; the bound plan's edit ⇒ `plan-edited` STALE; its removal ⇒ `plan-missing` STALE; prompt reset                                                                                                                                      | stale bound approvals (per-plan staleness)                                                                                                    |
| `hasReviewApprove`                                                                           | reviewer APPROVE on task-result delivery, ensemble-gated and grounded in a journaled `GATE: PASS` or evidence-tracker hit (`creditReviewApproval`); landing permission `always`; replay (suppressed while the last ensemble entry is refusal-stamped)              | prompt reset                                                                                                                                                                                                                              | `git push`                                                                                                                                    |
| `userWaiver`                                                                                 | `USER WAIVER:` in the user's prompt only (trace-gated quote, or `<present>` when `trace` is off)                                                                                                                                                                   | unscoped: the first reviewer dispatch it unlocks; prompt reset (carried one prompt through `mergeAfterReplay` like the restart-sticky flags)                                                                                              | every gate while unscoped; the named stages' gates when scoped (the plan gate is covered by `plan-reviewer` or `executor`)                    |
| `userWaiverScope`                                                                            | parsed at capture from the waiver text: the configured agent names named in it (`parseWaiverScope`, `src/markers/markers.ts`); `[]` = unscoped                                                                                                                     | prompt reset (carried one prompt through `mergeAfterReplay` like the restart-sticky flags)                                                                                                                                                | none; scopes `userWaiver` to the named stages' gates (a name with no guarded gate scopes it to nothing)                                       |
| `userWaiverConsumed`                                                                         | the reviewer gate consuming an unscoped waiver                                                                                                                                                                                                                     | prompt reset (carried one prompt through `mergeAfterReplay` like the restart-sticky flags)                                                                                                                                                | none; reports the consumed state to block messages and the compaction snapshot                                                                |
| `reviewWaiverRounds`                                                                         | scoped-waived reviewer dispatches (one allowance slot each)                                                                                                                                                                                                        | prompt reset (carried one prompt through `mergeAfterReplay` like the restart-sticky flags; deliberately not shared with the replay-restored `reviewRounds`)                                                                               | reviewer dispatch past the waiver allowance (`maxReviewerRounds` waiver-unblocked dispatches)                                                 |
| `pendingOnceGrant.plan/.landing`                                                             | permission reply `once`                                                                                                                                                                                                                                            | consumed by one executor dispatch / one push                                                                                                                                                                                              | per-reason keying prevents cross-consumption                                                                                                  |
| `pendingOnceGrant.handsOn`                                                                   | permission reply `once` on a hands-on ask                                                                                                                                                                                                                          | consumed by one parent write/edit or one gate-tier bash write (the bash consume runs inside `guardBashWrite`, after its flag and verdict checks); prompt reset; dropped by `mergeAfterReplay` (task-scoped)                               | per-reason keying prevents cross-consumption                                                                                                  |
| `handsOnBlocks`                                                                              | `guardHandsOn` on a parent write/edit                                                                                                                                                                                                                              | prompt reset; dropped by `mergeAfterReplay` (task-scoped); never replay-restored (a restart mid-task re-arms the ladder, fail-toward-strict)                                                                                              | arms the hands-on permission ask on a repeat attempt in BOTH `escalation` modes (`prior >= 1`; the block-throw is only the no-human fallback) |
| `handsOnRelease`                                                                             | permission reply `always` on a hands-on ask                                                                                                                                                                                                                        | prompt reset; restart-sticky (carried through `mergeAfterReplay` and restored by replay; a restart mid-task keeps it)                                                                                                                     | standing release of the hands-on gate for the task                                                                                            |
| `reviewRounds`, `plannerRounds`, `planReviewerRounds`, `testRunnerRounds`, `totalDispatches` | dispatch guards                                                                                                                                                                                                                                                    | prompt reset                                                                                                                                                                                                                              | round caps / budget                                                                                                                           |
| `reads`                                                                                      | `execute.before` increments; `execute.after` corrects a failed read                                                                                                                                                                                                | prompt reset                                                                                                                                                                                                                              | warn once at 8 / block 15                                                                                                                     |
| `readWarned`                                                                                 | first string-output read at-or-past `readWarn`                                                                                                                                                                                                                     | prompt reset                                                                                                                                                                                                                              | read-budget warn injection (once per task)                                                                                                    |
| `replayGrace`                                                                                | journal replay; continuation-carry re-arm                                                                                                                                                                                                                          | consumed by first `resetState`                                                                                                                                                                                                            | one-prompt survival of restored flags                                                                                                         |
| `taskFingerprint`                                                                            | stamped when continuation carry is enabled (default on)                                                                                                                                                                                                            | new stamp                                                                                                                                                                                                                                 | identity signal for carry                                                                                                                     |
| `lastGateMarker`, `lastVerdictMarker`                                                        | stamped at first-sight `GATE:`/`VERDICT:` (de-tokenized, so they cannot re-parse)                                                                                                                                                                                  | prompt reset                                                                                                                                                                                                                              | rendered into the compaction snapshot; display only, never enforces                                                                           |
| `engaged`                                                                                    | engagement capture (`PLAN APPROVED:` prompt, `plan-ref`/`dispatch` classified prompt); an actual planner dispatch; replay (last-wins `engagement` row)                                                                                                             | task retire (`markTaskComplete`); `TURNSTILE OFF:` clear; a no-credit scope-changing prompt reset (journaled `continuation-drop`); restart-sticky otherwise (carried through `mergeAfterReplay`)                                          | arms the reactive gates (dormant-until-engaged); display in the compaction snapshot (`- engaged: yes/no`)                                     |
| `planReviewPending`                                                                          | an admitted planner dispatch while `planUserReview` is on (journaled `plan-review` `pause` row); replay (last-wins `plan-review` row)                                                                                                                              | the `planReviewAcceptMarker` capture; the `planReviewRejectMarker` capture (which also retires the task); restart-sticky otherwise (carried through `carryStickyFlags`/`mergeAfterReplay`)                                                | plan-reviewer dispatch (the user plan-review pause; only while `planUserReview` is on)                                                        |
| `questionPending` / `questionOpenedAt`                                                       | a first-sight authoritative `QUESTION:` on an executor delivery (journaled `question` `open` row; `questionOpenedAt` = open time); replay (last-wins `question` row, clock from the row `ts`)                                                                      | the answer dispatch (after a block); the `questionCancelMarker` capture; a `resume` timeout; restart-sticky otherwise (carried through `carryStickyFlags`/`mergeAfterReplay`)                                                             | every pipeline dispatch (the executor question pause; the first dispatch after the open blocks, the next one is the answer)                   |
| `evidenceDirtyAt`                                                                            | the journaler's state-change listener on a `gate`/`plan`/`verdict` row (count-only telemetry never stamps); replay restore (every loop that re-credits a green-rule dimension re-stamps; replay never clears)                                                      | the landing gate's freshness arm, on a journaled `event:"emit"` evidence row at or after the stamp (self-clearing; a read failure keeps it standing, fail-toward-strict); task-scope reset; carried one prompt through `mergeAfterReplay` | an approved `git push` while stale under `evidenceFreshGate` (the `evidence-stale` block); rendered as `evidence=STALE                        | FRESH` in the posture line |

### Claude Code minimal profile

On Claude Code the adapter runs a minimal profile
(`src/adapter/claude-code/profile.ts` plus
`src/adapter/claude-code/prompt-admission.ts`) instead of the full gate set:
two gates plus prompt admission and policy injection. The "two-gate" name
the profile historically carried still describes the gates, but not the
whole story: the adapter also runs the prompt-admission captures and the
policy injection described in [hooks](hooks.md#claude-code-hook-surfaces).

- **Plan gate.** A `PreToolUse` dispatch of `Agent`/`Task` targeting the
  **executor** is denied while a plan in the scanned plan store carries a
  `## Decomposition` block and no approval covers it. Two credit channels
  green the gate before that deny, mirroring the OpenCode dispatch guard
  (`planGateStatus` in `src/gates/plan-gate-status.ts`): a credited
  plan-reviewer `VERDICT: APPROVE` in the session state (the
  `hasPlanVerdict` short-circuit), and an executor dispatch prompt naming
  exactly one existing decomposed plan, which resolves that plan as active
  and is green when the session's approval covers it (the `referencedPlans`
  resolution, narrowed to a single mention; zero or multiple mentions fall
  back to the bound plan or the deny). The scoping mirrors the OpenCode
  dispatch guard's executor branch: the plan-reviewer dispatch that earns
  the approval, and every other pipeline stage, dispatch freely while the
  gate is red. The scan reuses the shared plan-store scan boundary
  (`src/gates/plans-store.ts`); the marker regexes are imported from
  `src/markers/markers.ts`, never duplicated, and the prompt-mention
  resolution reuses `referencedPlans` from `src/gates/plan-gate-status.ts`.
  An unreadable plan store fails open (journaled).
- **User plan-review pause.** With `planUserReview` on, a planner dispatch
  arms the pause (a `plan-review` `pause` row) and a plan-reviewer dispatch
  is blocked with a deliberate `BLOCKED by turnstile:` message naming the
  pending plan and the two configured literals (the OpenCode pause prose,
  paraphrased). The user's own prompt resolves the pause through the
  admission captures: the accept literal unblocks the reviewer dispatch,
  the reject literal also clears the approved plan and the policy-injection
  latch (the task-retire analog). Waivers do not bypass the pause.
- **Proactive plan-review ask.** With `planReviewAsk` on (OpenCode host
  only), a plan-reviewer APPROVE bound to a plan arms a one-shot in-memory
  latch (`pendingPlanReviewAsk`, carrying the plan file and a TTL) in the
  plan-verdict concern (`src/dispatch/plan-verdict.ts`), journaled as a
  `plan-review` `ask-armed` row. The next task dispatch consumes the latch
  in `evaluateTaskArm` (`src/hooks/permission-evaluate.ts`) before the
  red-gate check and forces a host permission ask naming the plan file
  (reason `plan-review`, so the PERM table distinguishes it from a
  red-gate `plan-gate` ask); the ask fires regardless of the gate color.
  An `always` reply stamps the human approval and binds the durable plan
  record with provenance `human` (the plan-store row flips `draft` to
  `spec`), the same record the `PLAN APPROVED:` prompt path writes;
  `once` releases exactly one dispatch and `reject` denies it. Because the
  ask fires regardless of the gate color, a `reject` on a green gate is
  advisory only: the dispatch proceeds and the denial is journaled as a
  prov-denied row; on a red gate the gate stays red.
  The latch is in-memory: a restart between the approval and the dispatch
  silently skips the ask (fail-open), and an unbound approval (no plan
  attached to the verdict) arms nothing. With the config off, behavior is
  byte-identical to the passive-marker flow.
- **Review gate.** A child result or stop capture is parsed for
  `GATE: PASS` / `VERDICT: APPROVE` markers. A single message within the
  30 KB band is parsed directly; otherwise the gate falls back to the
  transcript's final assistant message (journaled `capture-fallback`, never
  the whole transcript, so a marker in an earlier message cannot false-PASS).
  The final assistant message's rendering includes the string fields of a
  `SubagentHandback` tool_use input, and when the final message carries such
  a block the immediately preceding assistant message's text is joined
  before it, so the newest marker in the joined text wins: the subagent
  handback harness delivers the leg's final prose one assistant turn before
  the handback call. Outside that shape the no-fallback rule holds.
  The gate never blocks a stop. The Stop hook surface fires for the
  parent session's own stop, the parent has no marker of its own, and the
  anti-fabrication rule forbids it writing one, so a marker-less stop
  always allows and plan-approval enforcement stays at the dispatch gate.
  Stop-surface credit is relay-checked. A stop capture whose parse finds a
  `PASS`/`APPROVE` marker earns credit only when the marker matches the
  session's latest recorded child-result credit row: the same credit kind
  (`gate` or `verdict`) and the same marker text after `normalizeMarker`
  (`src/markers/markers.ts`) strips the decoration prefix the marker regexes
  tolerate. Because the regexes capture the whole marker line, the match is
  count-exact, and because it reads only journaled rows it is replay-safe
  across restarts. On a match the stop journals a `stop-credit-relay`
  telemetry row with `outcome: "relayed"` and appends no state row: the
  child's own credit row already carries the state, and the cycle's replay
  has restored it. With no child-result credit row in the session family, or
  with a latest credit whose kind or marker differs, the stop still allows
  but earns nothing: the `stop-credit-relay` row journals `no-child-credit`
  or `marker-mismatch`, and `hasPlanVerdict` stays whatever the child rows
  restored, so a parent-written `VERDICT: APPROVE` with no reviewer result
  behind it cannot green the plan gate. The legitimate relay channel stays
  open: the handback rendering delivers the child's marker text verbatim, so
  a parent carrying a genuine child result through its stop still matches.
  A capture carrying `VERDICT: BLOCK` journals a `verdict` row without
  credit (the blocked verdict is on the audit trail and the plan gate
  stays red). An unreadable capture re-prompts on a child result and
  allows on a stop. A re-fired child result for a leg whose capture already
  earned credit (the same `agent_transcript_path`) is recognized as
  satisfied: it allows without re-running the marker parse and journals a
  `leg-already-credited` telemetry row, so a host that delivers the
  SubagentStop surface twice for one credited leg cannot record a duplicate
  credit row. The credit rows
  (`gate-credit`, `verdict`) carry the leg as an optional `leg` field when
  the payload names one, and replay restores the credited-leg set, so the
  recognition survives a restart.
- **Planner plan-store capture.** The SubagentStop surface records the planner's delivered plan as a plan-store draft row, the CC mirror of the OpenCode `recordPlannerPlanDelivery` (`src/hooks/tool-hooks-after.ts`). A SubagentStop payload names no `subagent_type` (that field exists only on the PreToolUse Task dispatch) and its top-level `agent_type` arrives empty, so two things make the capture reachable and attributable: an empty `agent_type` is treated as absent (the payload reaches the state cycle instead of short-circuiting), and the adapter attributes the stop from the dispatch-time record: every admitted Agent/Task dispatch of a configured stage journals a `dispatch` row (a dispatch the plan gate blocks journals none; the planner's carries the dispatch prompt's plan-name candidates), and each SubagentStop journals a `stop` row that consumes the oldest unconsumed `dispatch` entry for the resolved agent (the payload's top-level `agent_type` wins when it names a configured stage; a named non-stage agent consumes nothing; a stop whose leg the state has already seen, a re-fired stop, neither consumes nor captures again; live resolution and replay share one consumption helper). The queue is FIFO, so out-of-order or concurrent dispatches can still mis-pair a stop with a dispatch; the shape admission bounds a false record (a mis-paired capture records only when its output carries a Decomposition heading) and the drop rows keep every missed capture visible. Note the empty-type rule also arms the review gate's existing child-result behavior on SubagentStops that previously short-circuited to allow, including the unreadable-capture re-prompt block; that re-prompt stays restricted to stops the attribution resolves to a configured stage, so an unattributed stop keeps the pre-change allow. When the resolved agent is the planner, the capture text (the payload output, else the child transcript's final assistant message, the same resolution the review gate uses) is shape-admitted on the Decomposition heading (either `#` or `##` level), the row name resolves through the shared rule (`resolvePlanRowName`), and the draft write is queued and flushed after the cycle commits (the `pendingApprovals` pattern). Every dropped delivery (unreadable or empty output, no plan-shaped body, no resolvable name) journals a `planner plan delivery dropped` error row naming the reason, so a missed capture is always visible. The capture never blocks: the stop allows whatever the capture carried.
- **Prompt admission and policy injection.** The `UserPromptSubmit` captures
  (approval, waiver, plan-review literals, policy-injection latch) and the
  `additionalContext` channel are described in
  [hooks](hooks.md#claude-code-hook-surfaces).
- **Reviewer ensemble counting.** Every unwaived dispatch of a configured
  reviewer (the `agents.reviewerSet` membership every OpenCode ensemble
  surface reads, with the shipped `reviewer` / `reviewer2` names as the
  fallback for a config whose effective set is empty) journals an `ensemble`
  row carrying the running count, so the landing gate's reviewer `<n>/2`
  state is meaningful on CC. `null` waiver scope means no live waiver; a
  live unscoped waiver (`[]`) covers every stage and a scoped waiver covers
  its named stages. Waived dispatches never advance the count, and replay
  restores it max-wins. The count is per-session, not per-task: CC has no
  task-scope machinery, so it resets only on a plan-review reject (the
  OpenCode retired-task re-arm analog, live and replayed), and the landing
  gate itself does not enforce on CC (no Bash hook).

Design decision: CC plan approval is **name-based, session-scoped, and
durable-record-backed**. The approved record is the plan file's name plus
its approval-time content key, captured by the review gate's verdict
credit and held in the session's own state. The binding comes from the
plan-reviewer dispatch prompt: the dispatch journals a `plan-target` row
carrying the prompt's plan names and issue numbers, and the verdict capture
binds the unique candidate that exists in the current scan, falling back to
the sole decomposed plan (the OpenCode `planApprovalBinding` rule and the
pre-existing CC fallback). Binding precedence on the verdict paths: a
unique decomposed plan whose filename carries the dispatch prompt's issue
numbers binds first (a deliberate divergence from the Claude Code human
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
window. An `absent` record changes nothing, so session-scoped approvals
keep their old behavior. The verdict credit still carries an unattributed
form: when the candidates and the sole-plan fallback both resolve nothing,
the credit binds no name and no key, and the gate greens on the credit
alone. What stays narrower than the OpenCode adapter: CC has no plan-store
signature machinery and no task-scope reset, so an unbound credit detects
no store change, and the session credit still dies with the session (the
durable record is the only cross-restart channel, and only for a
prompt-named plan).

Wiring: the profile gates run inside the state cycle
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

The admission rows replay leniently at the wire: a wrong-typed field is
ignored, and unknown row types carry no gate state, so families written under
an older profile shape replay cleanly under the newer code (the
`cc-snapshot` row's `capabilitiesDigest`, `cc-minimal-3`, makes the shape
visible, never validated). The `plan-review` and `plan` row shapes deliberately
mirror the OpenCode journal entries of the same names (minus `sessionID`),
so the audit trail reads the same on both hosts.
