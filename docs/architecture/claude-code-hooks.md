# Claude Code hook surfaces

[← docs/architecture/claude-code.md](claude-code.md)

What each Claude Code hook surface runs: the shim's payload translation
and config handling, the token-usage harvest, bash-run evidence, and the
`UserPromptSubmit` admission captures.

## Shim translation and config

The shim (`src/adapter/claude-code/shim.ts`) translates the payload into the
same host-free `HarnessEvent` envelope the OpenCode adapter uses, so the
enforcement behavior is adapter-independent. Config resolves through the
same layered loader the OpenCode plugin uses, including the database config
table (`resolveCcConfigDetailed` in `claude-code/bin/turnstile-hook.ts`); a
config-table open failure warns, and the warning is journaled when the
shim's journaler can open. After the journaler opens, the shim prunes
user-scope config rows carrying a retired file-journal key (the same
fail-open prune the OpenCode session end runs), so a stale row's warning
normally journals once and then stops: a config-load or read failure can
delete the row with no last warning journaled, and overlapping invocations
can each journal the warning once.

An `agent_type` outside the
configured pipeline names journals an `unmatched-agent-type` telemetry row
and allows before any state load; a present-but-empty type is absent, so
the payload reaches the state cycle. That rule also arms the review
gate's existing child-result behavior on SubagentStops that previously
short-circuited to allow, including the unreadable-capture re-prompt
block; the re-prompt stays restricted to stops the attribution resolves
to a configured stage, so an unattributed stop keeps the pre-change
allow. The match is namespace-aware: a
type of the form `turnstile:<stage>` (the plugin's own namespace, the
`name` in `claude-code/.claude-plugin/plugin.json`) resolves to `<stage>`
when `<stage>` is a configured pipeline name, so a namespaced dispatch
(`turnstile:executor`) runs the same gates as the bare name; a configured
stage under any other namespace stays unmatched. The configured set is the
shipped pipeline names (`CONFIGURED_AGENT_NAMES`) unioned with the
configured agent names (the `config.agents` values, the set the OpenCode
dispatch guard reads). The minimal profile (two gates
plus prompt admission and policy injection,
`src/adapter/claude-code/profile.ts` and
`src/adapter/claude-code/prompt-admission.ts`) enforces the plan gate on
Agent/Task dispatches, the review gate on child results and stops (the
review gate never blocks a stop: the Stop hook fires for the parent
session, which has no marker of its own, and a captured `VERDICT: BLOCK`
journals a no-credit `verdict` row), the planner plan-store capture on
SubagentStop, and the
prompt-admission captures on `UserPromptSubmit`; all are described in
[claude-code-gates](claude-code-gates.md) and
[claude-code-review-capture](claude-code-review-capture.md). The
wall-clock ceiling for
the shim's state cycle is the shim budget (`TURNSTILE_SHIM_BUDGET_MS`,
default 5000 ms, capped at 60000), which funds the journal database's
serialization wait; a cycle that gives up within it fails open with a
journaled `lock-overrun` row.

## Token-usage harvest (`usage.ts`)

The Stop and SubagentStop surfaces
also capture token usage, after the enforcement body and independent of
the `agent_type` short-circuit, so every CC session journals `token-usage`
rows under the `claude-code` harness. The carrier is the session's
transcript JSONL (the hook payloads carry no usage data): each harvest
reads the transcript incrementally from that transcript path's newest
`cc-usage-cursor` byte offset (a family harvesting both a parent and a
child transcript keeps one cursor per path, so alternating surfaces do
not reset each other; the offset resets to 0 when a rewrite left the
recorded offset past the file's end), maps each assistant
record's `message.usage` onto the shared token-usage shape (absent fields
journal 0; cost is always 0, the transcript carries none), and journals per
the `tokenUsage` switch: one `session-rollup` row per harvest in `summary`
mode, one row per assistant message in `per-message` mode, nothing under
`off`. The harvest is fail-open: an internal error journals an `error` row
and never affects the verdict.

## Bash-run evidence (`evidence.ts`)

The PostToolUse surface on Bash
journals the OpenCode-shaped evidence row
(`{type:"evidence", event:"observed", exit}`) under the same gate the
OpenCode producer applies (`isEvidenceObservation`: a strict numeric exit-0
on a command matching the configured `evidencePattern`), so the evidence
emitter's `exitZeroRuns` counts CC runs. The routing sits outside the state
cycle (a Bash run earns no gate state, so no write transaction opens per
run). The documented Bash tool response (`stdout`, `stderr`, `interrupted`,
`isImage`) carries no exit code, so today the surface journals an
`evidence-capture-skip` row per run instead; the extraction reads `exit`
then `exitCode` and never fabricates an observation. A payload with no
session identity journals the matching skip row; a gated-out run or a
non-Bash tool journals nothing. Observation never blocks.

## `UserPromptSubmit` (`prompt-admission.ts`)

The CC prompt-admission
surface. The payload's `prompt` field is the user-authored text; the
captures run in the OpenCode admission order and journal the same row
shapes (the CC rows land in the session's journal family):

- _Policy injection._ On the session's first admitted prompt, the orchestrator
  policy head (`ccPolicyHeadFor` in `src/policy/policy.ts`, composed from the
  same shared section builders as the OpenCode injection, minus the three
  host-specific sections) rides the allow verdict back to the CLI, which
  prints it as
  `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":…}}`,
  the channel Claude Code reads model-facing context from. The head is
  latched once per session (a `policy` row restores the latch on replay) and
  re-armed when a plan-review reject retires the task scope; CC has no
  per-task boundary signal the minimal profile could reset the latch on.
- _Human plan approval._ A `PLAN APPROVED:` prompt binds the plan name by
  the first rule that resolves: the prompt's `*.md` mentions resolved
  against the plan store (a unique existing mention binds), else the issue
  number the literal names (`#545`, `issue 545`, `issue-545`) when exactly
  one decomposed plan's filename carries that number, else the sole
  decomposed plan. Zero or multiple decomposed plans keep the approval
  unnamed and the plan gate red. An unnamed approval is loud: the same
  prompt injects an `additionalContext` notice naming the decomposed plan
  files and the re-statement shape, and the session records the unbound
  approval (the `unboundApproval` flag, restored on replay), so the plan
  gate's block message names the binding requirement instead of only asking
  for a reviewer round. The `plan` APPROVE row replays into the
  approved-plan state and the unbound flag. A bound approval also journals
  its approval-time content key (`planKey`) and queues the durable
  `approvals`-table record (flushed after the hook cycle commits), so the
  plan gate's staleness comparison and durable probe cover human approvals
  too.
- _Waiver capture._ A `USER WAIVER:` prompt parses its scope with the shared
  `parseWaiverScope` against the configured agent names and journals a
  `waiver` row. On CC the waiver is session-scoped (recorded once, restored
  on replay) and its scope drives one decision: whether a reviewer dispatch
  is waived for the ensemble counter (there is no per-stage waiver
  consumption metering, and no next-prompt reset like the OpenCode
  task-scoped lifecycle).
- _User plan review._ With `planUserReview` on, the accept/reject literals
  resolve a pending pause (last-wins between the two literals, acting only
  while the pause holds, so a prompt can never forge credit). Accept
  unblocks the plan-reviewer dispatch; reject also clears the approved plan,
  the plan-verdict credit, and the policy-injection latch and resets the
  ensemble counter (the
  task-retire analog). The pause itself
  is armed by a planner dispatch and enforced by the plan gate's
  plan-reviewer block arm ([claude-code-gates](claude-code-gates.md)).

Every capture is strict `indexOf` on the prompt text, guarded, and never
blocks: a coercion that throws journals an `error` telemetry row and is
swallowed, and the admission runs inside a journal-and-allow backstop guard
so no admission error can escape the hook body.

## `SessionEnd` and `SessionStart` (maintenance and identity)

The two lifecycle surfaces run outside the enforcement profile and always
exit allow.

- **`SessionEnd`** runs the maintenance-only sweep
  (`src/adapter/claude-code/session-end.ts`): the shared journal-retention
  step for the `claude-code` harness — the same host-free `applyRetention`
  the OpenCode session-end sequence runs, with the same epoch-close
  primitive so a cut's closed epoch refs reach the anchor fan-out — and
  nothing else: no enforcement verdict, no state cycle. Fail-open: an
  internal error journals one `retention:` error row and the surface still
  exits allow.
- **`SessionStart`** is the identity boundary's surface: a `clear` source
  (and `fork`, when a host ever delivers it — Claude Code's documented
  SessionStart sources are `startup`, `resume`, `clear`, and `compact`)
  bumps the identity epoch through one state cycle
  (`identityCycleOpts`/`lifecycleSourceOf` in `identity.ts`). The cycle
  replays the family's rows into a fresh state exactly as the full-family
  fold would, so the snapshot it persists (epoch bumped, serialized state,
  replay cursor) restores the same state the fallback fold would rebuild.
  Any other source is a no-op allow. Fail-open: a cycle that cannot run
  leaves the epoch unchanged and still allows.
