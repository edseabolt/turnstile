# Hooks: where the plugin intercepts the host

The host-facing seam is the `src/adapter/` boundary. The entry point the host
loads (`opencode/turnstile.ts`) is a thin factory; the OpenCode vendor adapter
(`src/adapter/opencode-adapter.ts`) maps the v2 hook payloads onto the
host-free `HarnessEvent` envelope and maps `GateVerdict`s back to host
outcomes (the sanctioned `BLOCKED by turnstile:` throw, forced asks, mutated
drafts). The core (`src/adapter/core.ts`) routes each event to the same hook
bodies described below, so the enforcement behavior is adapter-independent.

Before any registration, `setup(h)` runs the host-compat guard
(`src/hooks/host-compat.ts`): the host version (`app.version`) is compared against
the shipped range (`HOST_COMPAT`, ≥ 2.0.22 and < 3.0.0). An **incompatible**
host is journaled (`type:"compat"`, `event:"incompatible"`), toasted with the
upgrade instruction, and turnstile degrades to a full no-op: no hook is
registered and the heartbeat carries `compat:"incompatible"`. An **unknown**
host (version unreadable or unparseable) enforces as usual and journals a
one-time `compat` warning (`event:"unknown-host"`); its heartbeat reads
`compat:"unknown"`. A **compatible** host proceeds byte-identically to the
pre-guard behavior with `compat:"compatible"` on the heartbeat. The guard is
fail-open: evaluation or toast failures are journaled, never thrown.

`setup(h)` then registers eight interception points, each tracked for disposal and
counted into the load heartbeat (`type:"setup"`). The hook bodies live in the
per-surface modules named below; `setup.ts` wires them and owns the lifecycle.

![Hook surface](../images/d02-hooks.svg)

**`session.hook` ×4** (`hooks-session.ts`)

- **`prompt`** → `admitPrompt` (`prompt-admission.ts`): the single
  prompt-admission body, shared with the inbox stream and deduped on the
  host message id. Its concerns, in order:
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
- **`generate`** → decoding clamps (`applyClamps`): reviewer/plan-reviewer
  temperature forced to 0; executor/test-runner/debugger clamped ≤ 0.2, plus
  one-per-boot draft telemetry (`observeRequestDraft`, a bounded
  `type:"generate-draft"` descriptor). Background generations (goal judge,
  warming) stay clean of policy prose.
- **`context`** → the primary-turn surface (pre-first-model-call; on v2.2.x
  hosts the main conversation turn fires `session.context`, not
  `session.generate`). Its concerns:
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
    agent name on the draft, a registered child→parent edge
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
- **`compaction`** → appends a system block demanding verbatim preservation of
  open findings, AC status, and the last GATE/VERDICT markers, then the live
  gate-state snapshot (`formatGateSnapshot`) from the ledger, so the demand
  arrives with the concrete state beside it. The snapshot's `GATE:`/`VERDICT:` tokens are de-tokenized
  (leading token lowercased) so it can never re-parse as an authoritative
  marker. It reads, never mints, the parent bucket via `ledger.peek`,
  keyed off `draft.sessionID` and falling back to the last-admitted parent
  whenever parent resolution yields no bucket; both paths degrade to
  instruction-only (fail-open, no mint, no journal spam).

**`tool.hook("execute.before")`** (`hooks-tool.ts`): _all gating lives here_:

- `task`/`subagent`: dispatch budget (16 total), per-leg caps
  (planner 3 / plan-reviewer 3 / test-runner 4 / requirements 2, the last
  consulted only while `requirementsPhase` is on), plan-approval gate,
  decomposition gate, reviewer gate (green tests + round cap 2), one-shot
  grants; a waiver-covered dispatch additionally journals one `prov:waiver`
  decision-ledger row at its gate site ([persistence](persistence.md)); the counters advance at guard
  exit, only for admitted dispatches.
- `read`: parent-keyed read horizon (warn at 8 whole-file reads, once per task; block at 15).
- `bash`/`shell`: bash denylist → commit-message lint → hands-on bash
  telemetry + write-shaped bash gate (parent sessions and non-pipeline
  subagents; a registered pipeline child's own file-writing bash is the
  executor's own work and never gates, keyed off the event's agent name with
  the child→parent edge + emitter fallback behind it (`resolveChildStatus`),
  fail-closed on an unresolved agent, after the telemetry row is journaled;
  while a plan is bound, a gate-tier write command is first classified
  against the plan's scope by the plan-impact advisory (containment
  matching on the command text), and an overlapping command is allowed with
  a journaled `plan-impact` row instead of the block, `planImpactStrict`
  delegating structural overlap back into the ladder)
  → landing gate (with the empty-diff
  exemption, default on: ref-equality with upstream, force pushes always
  gate; `false` opts out; with `evidenceFreshGate` on (default), an
  approved release is additionally withheld while the evidence bundle is
  stale (a journaled `gate`/`plan`/`verdict` row after the last
  `event:"emit"` row) until the emit is re-run).
- `write`/`edit`: a guard chain, evaluated in order. Tool-class matching goes
  through the `tool-normalize.ts` predicates, so host-side renames route to
  the same chain: OpenCode v2.4.4 delivers file edits as `tool: "patch"`
  (formerly `apply_patch`) with an apply-patch `patchText` body; the target
  paths are parsed from the `*** Add/Update/Delete File:` headers (plus the
  `*** Move to:` rename target) and the added `+` lines become the
  secret-scan payload, and the per-target guards fan out over every path in
  a multi-file patch while the hands-on ladder runs once.
  - _Denylist._ The path denylist decides first; its decision wins over
    everything below.
  - _Scratch exemption._ A target resolving under the platform temp dir is
    zero-governance scratch work, allowed with a
    `{type:"tool", scratch:true}` audit row carrying the target path,
    before any once-grant consume or ladder run.
  - _Child exemption._ The hands-on gate covers parent sessions and
    non-pipeline subagents; a registered pipeline child's write/edit is
    the executor's own work and never gates. The exemption keys off the
    event's agent name first (a configured pipeline name alone exempts),
    with the child→parent edge + emitter fallback behind it
    (`resolveChildStatus`), so an unresolved or non-pipeline agent fails
    closed. The denylist decision wins first and the journal reasons stay
    disjoint.
  - _Plan-impact advisory._ While a plan is bound and the session is
    engaged, the advisory runs after the once-grant consume: a target
    overlapping the plan's scope (equality matching on the path; the plan
    file itself is always structural) is allowed with a journaled
    `plan-impact` row and a one-shot advisory prepended to the next
    delivery instead of the block. `planImpactStrict: true` restores the
    block for structural overlap only. An equality target outside the
    project dir classifies `uninspectable` and falls through to the
    hands-on ladder with no journal row. With no plan bound the hands-on
    ladder is unchanged.

  The deliberate blocks above (bash denylist, commit lint, landing gate,
  including its evidence-freshness arm) all
  rethrow through the same `guardedToolBefore` choke point in `setup.ts`,
  which is also where a session's gate suspension takes them: while
  suspended, the BlockError is journaled (`type:"suspended"`,
  `event:"would-block"`) and the tool call proceeds ([gates](gates.md)).

**`tool.hook("execute.after")`** (`hooks-tool.ts`): observation only, never blocks. First surfaces any
config-validation warnings once per load (a `[turnstile] config:` block
prepended to the first string-output result, journaled `type:"config"`), then
surfaces pending near-miss marker diagnostics once per prompt batch (a
`[turnstile] marker:` block prepended to the first string-output result of a
parent with a parked hit, journaled `type:"marker"` / `surfaced`), then
runs the tool-kind loop guard for every non-task tool under
`loopGuard.enabled` (the (threshold+1)-th identical call, same tool plus a
hash of the arguments and counted per calling session, has its result rewritten
into a synthetic `[turnstile] loop suspended:` failure with a
`turnstile:"loop-suspended"` metadata stamp and journals `loop-suspended` +
`blocked` (reason `tool-loop-suspended`, kind `tool`); fail-open, an internal
error journals `type:"error"` and the real result stands). Every tool event
also feeds the write/edit-surface liveness self-check (`surface-selfcheck.ts`):
a session that crosses 25 tool events with zero write/edit-class events
journals one `write-edit-surface-silent` compat row, and an unrecognized tool
name whose input carries file-ish keys (`path`/`filePath`/`patchText`/
`content`/`newString`) journals `unknown-write-like-tool` once per name:
both telemetry only, the loud signal that a host-side tool rename has made
the write/edit surface unreachable.

It then
parses markers out of task deliveries, attributes plan verdicts, credits reviewer
approval (ensemble-gated); both on the delivery's agent, resolved through the
child→parent edge + host session record when the dispatch input names none;
appends the per-delivery `PIPELINE:` status tail
(skipped when the delivery's agent is not a pipeline stage), prepends the
orchestrator policy head once per task (the first pipeline delivery reads
head+tail, later deliveries tail-only),
corrects the read counter charge down when a read produced no string output
(`execute.before` charged it on the guard).

Finally it promotes an `unverifiedPass`
when a correlated exit-0 test execution appears (the same correlation
re-checks when a child→parent edge resolves late (a background dispatch, via
`session.created` or `session.get`) and again at reviewer-dispatch time,
bounded to the parent's current task window (stamped at prompt admission).

**`permission.hook("evaluate")`** (`hooks-permission.ts`): never blocks. When the plan gate is red on
a task dispatch (the host exposes the action as `subagent` on current hosts and `task` on older hosts
within the supported compat range), the task arm's behavior follows `escalation`: under `"ask"` it _forces_ an interactive
`ask` to the user, while under the default `"block"` it stays inert (the dispatch guard
(`enforcePlanApproval`) blocks with the stop-and-report instruction and release flows via
`PLAN APPROVED:` plus the sticky waiver/ask paths.

Before the red-gate check, the task arm consumes the proactive plan-review
ask latch: with `planReviewAsk` on, a plan-reviewer APPROVE bound to a plan
armed the one-shot `pendingPlanReviewAsk` latch (plan file + TTL), and the
next task dispatch turns it into a forced ask naming the plan file (reason
`plan-review`), regardless of the gate color. On the reply path, an
`always` answer to a recorded plan ask stamps the human approval and binds
the durable plan record with provenance `human` (the plan-store row flips
`draft` to `spec`); a resolution failure journals and continues (the grant
still releases the gate).

The landing arm does the same when a push lacks reviewer approval and the
parent carries a live `pendingLandingAsk` latch; the write/edit arm does the
same for the hands-on gate: a
parent `write`/`edit` with a live `pendingHandsOnAsk` latch (each armed by the
guard in BOTH `escalation` modes; the ask-first ladder arms the one-shot ask
latch on the armed repeat attempt; the block-throw is only the no-human
fallback, so both arms fire the ask whenever the latch is live) is forced to
`ask`. Replies are matched to recorded ask request-IDs only:
`always` stands a verdict/approval, `once` releases exactly one dispatch/push/edit,
`reject` keeps the gate red. The landing gate's evidence-freshness block
(the `evidence-stale` arm on an approved push) never arms the latch, so it
never reaches this arm: its fix is a command run, not a human decision.

Both arms are inert while the parent's gate
enforcement is suspended (the [suspension overlay](gates.md#gate-suspension-overlay)): the task arm returns
before the ask and its latch, and the landing arm returns after deleting the
parent's armed `pendingLandingAsk` latch (the one-shot consume), so a latch
armed before the suspension cannot fire a mislabeled landing ask after a
`TURNSTILE ON:` resume; the guard re-arms on a fresh repeat attempt. The
landing and hands-on arms consume their latches the same one-shot way, and
all three arms are inert when the parent's gate state carries the matching
standing release (`handsOnRelease` / an executor-scoped waiver).

**`event.subscribe` loop** (`hooks-events.ts`): child→parent edges (`session.created`), marker
parsing from streamed child text (`message.part.updated`,
`session.text.ended`, `session.text.delta`): each `GATE:`/`VERDICT:`
observation is applied only when the emitting session's agent holds the marker
contract for that kind (a `GATE:` from `test-runner`, a `VERDICT:` from
`reviewer` / `plan-reviewer`), and a denied observation is journaled
`suppressed` rather than flipping state, permission ask/reply bookkeeping
(whose three human-reject sites, the plan, landing, and hands-on ask
replies, each journal one `prov:denied` entry via `journalProvDenied`
(`src/hooks/event-stream-handlers.ts`), carrying the ask `kind`; gated on
`decisionLedger.enabled`, replay-inert),
prompt admission via `session.inbox.enqueued` (opencode ≥ 2.0.29; an
additive channel the host publishes immediately after the prompt hook fires,
deduped against the hook path on the shared host message id).

Background
subagent-completion parsing on the same event (opencode ≥ 2.0.29: a
synthetic item with `metadata.source === "subagent"` carries a background
child's final text, which turnstile parses child-keyed under the
`subagent-synthetic` source with a per-child dedup scope (so one child's or a
streamed source's identical marker never suppresses another child's credit,
while a durable-event replay still dedupes) and credits through the
child→parent edge, so a
background plan-reviewer's `VERDICT: APPROVE` moves the plan-approval gate
the same way a foreground tool result does; on 2.0.22–2.0.28 the event does
not exist and completions arrive as foreground tool results).

The
session-end summary (`session.idle` on hosts ≤ 2.3.x or
`session.execution.succeeded`/`session.execution.failed` on hosts ≥ 2.4.1,
one recap per session per host process: the once-per-session dedup means
the recap and token rollup land after the FIRST trigger, so on 2.4.1 that is
after the first agent run rather than at true quiescence; see the
`session-summary` entry kind in [persistence](persistence.md); the recap
line carries the session's token/cost rollup when the journal holds
token-usage rows for it).

The rollup row and the `session-summary` proof row
are journaled synchronously before the session-end anchor and verify awaits,
so both survive headless hosts that exit the process right after
`session.execution.succeeded`. The config-row prune
(`src/journal/config-store.ts`) and the retention step
(`src/journal/retention.mjs`) also run in that synchronous window, the
prune before the retention step and both before
the anchor: the prune deletes user-scope config rows carrying a retired
file-journal key so the key's "removed" config warning stops repeating,
and a cut's epoch-close ref joins the pending-ref fan-out the
session-end anchor publishes (see
[the retention doc](../journal/retention.md)).

token-usage journaling (`message.updated` on hosts ≤ 2.3.x, `session.step.ended`
on hosts ≥ 2.4.1 → a `token-usage` per-message row or a session-end rollup per
the `tokenUsage` mode, see the `token-usage`
entry kind in [persistence](persistence.md)), and error
telemetry.

Streamed child text
is ingested through a per-session sliding window: a marker the host splits
across `session.text.delta` chunks is reassembled and re-parsed so a completed
marker is first-sighted once (dedup-suppressing the re-parse), then the window
ages out on the next task dispatch. A marker longer than the window is not
reassembled in streaming; the fold journals a `delta-truncated` marker entry
for a span never seen complete in streaming (a span already credited by
streaming first-sight is not reported), and gate credit is unaffected: it
arrives from streaming first-sight or the task-result delivery re-parse. A marker that
never completes within any pre-truncation buffer stays undetectable until
delivery.

A subscription that throws is
journaled per death and the consumer re-subscribes under a cumulative
budget of 5 restarts; the disablement journals once, then
`session.text.*` ingestion stops. A clean host recycle (a stream that
completes without abort) re-subscribes for free and never spends the
budget, its stream-ended telemetry journaling once per stop rather than
once per close (an aborted exit stays silent).

## Claude Code hook surfaces

Turnstile also runs on Claude Code through a command-hook shim instead of a
promise plugin. Registration is declarative: `claude-code/hooks/hooks.json`
binds the gate-relevant surfaces only (`PreToolUse` on `Task` and the write
tools, `PostToolUse` on `Bash`, `SubagentStop`, `Stop`, and
`UserPromptSubmit`) to
`claude-code/bin/turnstile-hook.ts`, a thin CLI that reads one payload from
stdin, enforces it, and prints the verdict JSON. A block maps to Claude
Code's deny contract: exit 2, the blocking JSON
(`{"decision":"block","reason":…}`) on stdout, and the reason on stderr. Any
internal error fails open (allow, exit 0); only a deliberate
`BLOCKED by turnstile:` block denies.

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
can each journal the warning once. An `agent_type` outside the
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
[gates](gates.md#claude-code-minimal-profile). The wall-clock ceiling for
the shim's state cycle is the shim budget (`TURNSTILE_SHIM_BUDGET_MS`,
default 5000 ms, capped at 60000), which funds the journal database's
serialization wait; a cycle that gives up within it fails open with a
journaled `lock-overrun` row.

**Token-usage harvest** (`usage.ts`): the Stop and SubagentStop surfaces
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

**Bash-run evidence** (`evidence.ts`): the PostToolUse surface on Bash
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

The end-to-end CC sequence is diagrammed in
[d06](../images/d06-cc-task-flow.svg).

**`UserPromptSubmit`** (`prompt-admission.ts`): the CC prompt-admission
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
  plan-reviewer block arm ([gates](gates.md#claude-code-minimal-profile)).

Every capture is strict `indexOf` on the prompt text, guarded, and never
blocks: a coercion that throws journals an `error` telemetry row and is
swallowed, and the admission runs inside a journal-and-allow backstop guard
so no admission error can escape the hook body.
