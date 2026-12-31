# Claude Code gates

[← docs/architecture/claude-code.md](claude-code.md)

The minimal profile's plan gate and its two plan-review pause surfaces.

## Plan gate

A `PreToolUse` dispatch of `Agent`/`Task` targeting the
**executor** is denied while the plan store holds any plan row and no
approval covers it. The store-scope rule is the cross-host invariant with
the OpenCode plan-approval gate: an empty plan store allows, and any row, a
`## Decomposition` block, a below-trigger plan carrying the canonical
`No decomposition:` declaration, or a marker-less row, is pending exactly as
the OpenCode gate's pending set (`pendingPlans` over `scan.names`) treats
it. A below-trigger plan follows the same ladder as a decomposed one: a
reviewer verdict (unbound) or a human `PLAN APPROVED:` naming the row greens
the gate. Two credit channels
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

## User plan-review pause

With `planUserReview` on, a planner dispatch
arms the pause (a `plan-review` `pause` row) and a plan-reviewer dispatch
is blocked with a deliberate `BLOCKED by turnstile:` message naming the
pending plan and the two configured literals (the OpenCode pause prose,
paraphrased). The user's own prompt resolves the pause through the
admission captures: the accept literal unblocks the reviewer dispatch,
the reject literal also clears the approved plan and the policy-injection
latch (the task-retire analog). Waivers do not bypass the pause.

Before the block fires, the plan gate runs the OpenCode dispatch guard's
recovery-gap admission-time echo over the dispatch prompt: the echo decision
(the fenced `## Decomposition` body and its row name) resolves inside the
state cycle, and the row write queues for the post-commit flush, because the
plan store's write opens its own immediate transaction and cannot run nested
inside the cycle's write unit. The echo decision is wrapped fail-open: a
fault journals a `claude-code plan echo` row and falls through, so the
deliberate block still fires.

When the echo decision resolves no target and the dispatch prompt embeds
plan-shaped content in a fenced code block whose spec-region key matches no
stored plan row, the
plan gate blocks the plan-reviewer dispatch: the plan the reviewer would
review is absent from the plan store, and a concurrent session's fresh row
cannot stand in for it. The block reuses the OpenCode planner-plan presence
message (one shared builder). A prompt that embeds no plan-shaped content
in a fence (a prose citation of the marker is not plan-shaped content), or
whose content a stored row holds, or whose echo decision faulted
(fail-open), never takes this arm.

A flushed planner
draft also mirrors to the repo-local plans directory (`.opencode/plans/`,
resolved under the session's project dir) after its store row lands; a
mirror failure journals a `plan-mirror` row, persists a `planner-drop`
row (the parent-visible warning latch), and never blocks.

## Proactive plan-review ask

The `planReviewAsk` config key is shared across hosts, but the Claude Code
adapter implements no ask surface for it: with the key on, Claude Code
keeps the passive-marker flow. The full ask semantics live in
[features.md](../usage/features.md), the canonical home for the feature.

## Child attribution rows

The minimal profile has no reviewer-dispatch evidence gate: the review
gate earns credit from markers and never blocks a stop, so the OpenCode
gate-unverified refusal (#673's gate) has no Claude Code counterpart. What
the adapter contributes to the same attribution chain is the parent
linkage: when a SubagentStop attributes a pipeline child leg (the
dispatch-queue resolution), the adapter journals one OpenCode-shaped
`child-edge` telemetry row (`sessionID` = the sanitized child leg,
`parent` = the session key, `agent` = the resolved stage), first
attribution only. The row is replay-inert state (unknown row types fold
nothing) and makes the adapter's journaled Bash evidence rows attributable
to the parent task in the shared journal, for the evidence CLI and any
future evidence-consuming surface.
