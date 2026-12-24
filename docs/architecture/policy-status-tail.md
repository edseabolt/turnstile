# The PIPELINE status tail

[← docs/architecture/policy-injection.md](policy-injection.md)

Every pipeline-stage delivery gains a one-line status tail that tells the
orchestrator which stage to dispatch next, decidable from the gate flags
alone.

Every pipeline-stage delivery (the delivery's
agent matched against the configured `config.agents` names, so a renamed
install names its renamed stages) gains a one-line status tail rendered
by `formatPipelineStatus` (`src/state/state.ts`) from the resolved parent's gate
state after the just-arrived delivery: `PIPELINE: <stage>=done
plan=APPROVED|PENDING tests=GREEN|RED reviewer=<n>/2 next=<successor>:
<directive>`.

The successor is the stage the orchestrator dispatches next,
decidable from the gate flags alone: planner → plan-reviewer; plan-reviewer
→ executor once `hasPlanVerdict` holds, else planner (a BLOCK re-plans);
executor → test-runner; test-runner → reviewer once `hasGatePass` holds,
else executor (a FAIL re-runs); reviewer → the literal `land` once
`hasReviewApprove` holds, else the reviewer again while `reviewerDispatches`
is below the configured `reviewEnsembleSize` (default 2), else the literal
`escalate`. The
directive is "dispatch the next agent in this same turn" for a stage
successor, "task complete; land through the gated push" for `land`, and
"escalate to the user" for `escalate`.

Two documented residuals: an agent
outside the five stages renders `""` and the append is skipped entirely
(non-pipeline deliveries stay byte-identical); and on a capped round (the
other legs carry dispatch caps too: `maxPlannerRounds` 3,
`maxPlanReviewerRounds` 3, `maxTestRunnerRounds` 4) the line may name a stage the dispatch gate will refuse;
it reports the pipeline's nominal successor, not the gate's cap check.

The tail rides the policy head's `mutateDeliveryText` shape ladder, and the
output always reads policy head → child text → `PIPELINE:` tail (the
once-per-load `[turnstile] config:` block sits between head and child text,
per the config-surface ordering). Every status word is a non-marker token,
so an echoed copy of the line never parses as a `GATE:`/`VERDICT:` marker,
and the line never enters the journal: persistence schema, replay,
rotation, and `opencode-turnstile status` are unchanged.
