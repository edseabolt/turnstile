# Claude Code review capture

[← docs/architecture/claude-code.md](claude-code.md)

How the minimal profile captures child results and stops: the review
gate's marker capture and relay check, the planner plan-store capture,
and reviewer ensemble counting.

## Review gate

A child result or stop capture is parsed for
`GATE: PASS` / `VERDICT: APPROVE` markers. A single message within the
30 KB band is parsed directly; otherwise the gate falls back to the
transcript's final assistant message (journaled `capture-fallback`, never
the whole transcript, so a marker in an earlier message cannot false-PASS),
and when that yields nothing, to the payload's `last_assistant_message`
field (the SubagentStop final-text channel). The transcript keeps
precedence over `last_assistant_message`: a `SubagentHandback` delivery's
report text lives in the transcript's handback turn, while
`last_assistant_message` carries only the closing text.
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
satisfied: it always allows and journals a `leg-already-credited`
telemetry row, so a host that delivers the SubagentStop surface twice for
one credited leg cannot double-prompt. Before it allows, the recognition
still parses the re-delivered capture for markers, latest-wins (the same
treatment the planner plan capture gives a re-delivered revision): a
`PASS`/`APPROVE` marker identical to the leg's credited marker (same
kind, same text after `normalizeMarker`) earns nothing, keeping the
duplicate-credit dedupe; a different `PASS`/`APPROVE` marker records a
new credit row that supersedes the earlier one on replay (chronological
last-wins); a `VERDICT: BLOCK` marker journals its credit-free `verdict`
row, so a reviewer correction re-delivered on a credited leg lands on the
audit trail like a fresh BLOCK. An unreadable re-fired capture allows
with no marker effects. The credit rows
(`gate-credit`, `verdict`) carry the leg as an optional `leg` field when
the payload names one, and replay restores the credited-leg map (each leg
with its latest credited kind and marker), so the
recognition survives a restart.

## Planner plan-store capture

The SubagentStop surface records the planner's delivered plan as a plan-store draft row, the CC mirror of the OpenCode `recordPlannerPlanDelivery` (`src/hooks/tool-hooks-after.ts`). A SubagentStop payload names no `subagent_type` (that field exists only on the PreToolUse Task dispatch). Its top-level `agent_type` names the configured stage on the live host; an empty `agent_type` is still treated as absent so the payload reaches the state cycle either way. Attribution therefore prefers the payload's `agent_type` and falls back to the dispatch-time record: every admitted Agent/Task dispatch of a configured stage journals a `dispatch` row (a dispatch the plan gate blocks journals none; the planner's carries the dispatch prompt's plan-name candidates), and each SubagentStop journals a `stop` row that consumes the oldest unconsumed `dispatch` entry for the resolved agent (the payload's top-level `agent_type` wins when it names a configured stage; a named non-stage agent consumes nothing; a stop whose leg the state has already seen, a re-fired stop, consumes nothing (live resolution and replay share one consumption helper); a re-fired stop whose resolved agent is the planner re-captures with no dispatch candidates, so a re-delivered plan revision supersedes its row latest-wins while an identical re-delivery rewrites the same content key in place). The queue is FIFO, so out-of-order or concurrent dispatches can still mis-pair a stop with a dispatch; the shape admission bounds a false record (a mis-paired capture records only when its output carries the plan shape) and the drop rows keep every missed capture visible. Note the empty-type rule also arms the review gate's existing child-result behavior on SubagentStops that previously short-circuited to allow, including the unreadable-capture re-prompt block; that re-prompt stays restricted to stops the attribution resolves to a configured stage, so an unattributed stop keeps the pre-change allow. When the resolved agent is the planner, the capture text (the payload output, else the child transcript's final assistant message, else the payload's `last_assistant_message` field, the same resolution the review gate uses) is shape-admitted on the plan shape (`carriesPlanShape`: the Decomposition heading at either `#` or `##` level, or the canonical line-start `No decomposition: N files, M independently testable outcomes` declaration a below-trigger plan carries), the row name resolves through the shared rule (`resolvePlanRowName`), and the draft write is queued and flushed after the cycle commits (the `pendingApprovals` pattern). Every dropped delivery (unreadable or empty output, no plan-shaped body, no resolvable name) journals a `planner plan delivery dropped` error row naming the reason, so a missed capture is always visible, and queues a replayable `planner-drop` row: the parent's next admitted prompt carries the one-shot `[turnstile] planner plan NOT recorded (<reason>)` warning in its `admitPrompt` additional context (the OpenCode mirror rides that host's context draft), and the consumption queues a clear row so the warning is delivered exactly once. The capture never blocks: the stop allows whatever the capture carried.

## Reviewer ensemble counting

Every unwaived dispatch of a configured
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
