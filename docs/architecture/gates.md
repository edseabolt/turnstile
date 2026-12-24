# Gate state machine

[← docs/architecture.md](../architecture.md)

This card lists what each gate blocks, the guard that enforces it, and what
releases it. Each row links to the child card that carries that gate's full
semantics.

State is keyed per parent session, survives restarts through journal
replay, and arms dormant until the pipeline engages. That lifecycle lives
in [gates-lifecycle](gates-lifecycle.md). The modes that overlay the
decisions (loop guard, observe period, suspension) live in
[gates-modes](gates-modes.md).

![Gate state machine](../images/d04-gate-state.svg)

## What each gate blocks

| Gate                                                                        | Guard                                            | Blocks                                                                                                                                                                                                                                      | Escape hatches                                                                                                                                   |
| --------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Reviewer dispatch](gates-dispatch.md#reviewer-dispatch)                    | `guardReviewerDispatch`                          | reviewer task until `hasGatePass`; round cap `maxReviewerRounds` (default 2; a scoped waiver spends its own allowance)                                                                                                                      | `userWaiver` covering a configured reviewer-set member (`agents.reviewerSet`; unscoped covers every stage)                                       |
| [Plan approval](gates-dispatch.md#plan-approval)                            | `enforcePlanApproval`                            | executor task while any plan the dispatch resolves to is pending (no current verdict and no durable approved-plan record); a bound approval stales only on that plan's spec-region edit or removal, an unbound one on any plan-store change | `userWaiver` covering `plan-reviewer` or `executor`, `PLAN APPROVED:`, permission `always`, one-shot `once` grant                                |
| [Decomposition](gates-dispatch.md#decomposition)                            | `enforceDecomposition`                           | executor task without a chunk cite when the resolved plan carries `## Decomposition`                                                                                                                                                        | none                                                                                                                                             |
| [Planner-plan presence](gates-dispatch.md#planner-plan-presence)            | `enforcePlannerPlanRecorded`                     | plan-reviewer task when a planner ran in the current task scope but no plan row reached the plan store after the planner dispatch                                                                                                           | none (re-dispatch the planner, or echo the plan text in the dispatch prompt)                                                                     |
| [Loop caps / budget](gates-dispatch.md#loop-caps-and-the-token-budget)      | `guardDispatchBudget` / `guardTokenBudget`       | per-leg caps (`maxPlannerRounds` 3, `maxPlanReviewerRounds` 3, `maxTestRunnerRounds` 4, `maxTotalDispatches` 16), then the opt-in per-task token/cost budget                                                                                | `userWaiver` covering the dispatched stage; the parent's next prompt (releases registered children's counters)                                   |
| [Read horizon](gates-dispatch.md#read-horizon)                              | `guardReadLimit`                                 | whole-file read #`readBlock`+ per parent (default 15; warn once at `readWarn`, default 8)                                                                                                                                                   | none                                                                                                                                             |
| [Reviewer ensemble](gates-review-credit.md#reviewer-ensemble-and-diversity) | `reviewEnsembleComplete`                         | landing credit below `reviewEnsembleSize` (default 2) unwaived, grounded reviewer dispatches (diversity-distinct under `reviewEnsembleDiversity`)                                                                                           | `reviewEnsemble:"advise"`; `reviewEnsembleDiversity:"off"` (the default)                                                                         |
| [Landing](gates-tool.md#landing-gate-and-evidence-freshness)                | `guardLanding`                                   | `git push` without `hasReviewApprove`; with `evidenceFreshGate` on (default), also while the evidence bundle is stale                                                                                                                       | reviewer `VERDICT: APPROVE` / `PLAN APPROVED:` / permission `always` / `once` / reviewer-set waiver / provable empty diff; re-emit for staleness |
| [Hands-on](gates-tool.md#hands-on-and-bash-write-ladder)                    | `guardHandsOn` / `guardBashWrite`                | parent-session and non-pipeline-subagent `write`/`edit` (always on), plus confident file-writing bash commands                                                                                                                              | `handsOnRelease` (permission `always`), `pendingOnceGrant.handsOn`, `userWaiver` covering `executor`                                             |
| [Tool policy](gates-tool.md#tool-policy)                                    | `guardBash` / `guardCommitMessage` / `guardPath` | denied git operations (worktree, branch switch, merge, `gh pr`), non-conforming commit subjects                                                                                                                                             | the denylists default empty: configuring a rule turns it on; `TURNSTILE OFF:` suspends session-wide                                              |
| [CI/CD class](gates-tool.md#cicd-protected-class)                           | `guardCicdPath` / `guardCicdBashWrite`           | the built-in CI/CD configuration protected class (`toolPolicy.cicdGuard`, default true), regardless of arming                                                                                                                               | `toolPolicy.cicdAllow`; `cicdGuard: false` (a `pathDeny` match still blocks)                                                                     |
| [Secret write](gates-tool.md#secret-write-guard)                            | `guardSecretWrite`                               | a write/edit/bash payload whose content matches a secret pattern (`advise` by default)                                                                                                                                                      | `secrets.writeGuard: "off"`; `TURNSTILE OFF:` suspends session-wide                                                                              |

## Where the rest of the story lives

- [gates-dispatch](gates-dispatch.md): the dispatch guards' full semantics,
  including the planner-plan presence gate and the token budget.
- [gates-review-credit](gates-review-credit.md): the reviewer ensemble,
  diversity, credit grounding, and plan-echo suppression.
- [gates-tool](gates-tool.md): the landing, hands-on, tool-policy, CI/CD,
  and secret-write gates, plus the plan-impact advisory.
- [gates-opt-ins](gates-opt-ins.md): user plan review, the executor
  question pause, the requirements phase, and test-overlap corroboration.
- [claude-code](claude-code.md): the Claude Code adapter's minimal
  two-gate profile.

On Claude Code the adapter runs a minimal profile (two gates plus prompt
admission and policy injection) instead of this full gate set. See
[claude-code](claude-code.md).
