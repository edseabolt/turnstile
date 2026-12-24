# Claude Code gates

The minimal profile's plan gate and its two plan-review pause surfaces.

Parent: docs/architecture/claude-code.md · Children: none · Siblings: gates, gates-lifecycle, gates-dispatch, gates-tool, gates-modes, gates-review-credit, gates-opt-ins, hooks, hooks-session, hooks-tool, hooks-permission-events, claude-code-review-capture, claude-code-plan-approval, claude-code-hooks, startup-guards, task-flow, persistence, persistence-cc, policy-injection, policy-injection-cc, policy-status-tail, security, invariants, positioning

turnstile docs › architecture › claude-code-gates

## Plan gate

A `PreToolUse` dispatch of `Agent`/`Task` targeting the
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

## User plan-review pause

With `planUserReview` on, a planner dispatch
arms the pause (a `plan-review` `pause` row) and a plan-reviewer dispatch
is blocked with a deliberate `BLOCKED by turnstile:` message naming the
pending plan and the two configured literals (the OpenCode pause prose,
paraphrased). The user's own prompt resolves the pause through the
admission captures: the accept literal unblocks the reviewer dispatch,
the reject literal also clears the approved plan and the policy-injection
latch (the task-retire analog). Waivers do not bypass the pause.

## Proactive plan-review ask

With `planReviewAsk` on (OpenCode host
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
