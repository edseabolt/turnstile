# Permission and event hooks

[← docs/architecture/hooks.md](hooks.md)

The `permission.hook("evaluate")` arms that force human asks, and the
`event.subscribe` loop that keeps state current between tool calls.

## `permission.hook("evaluate")` (never blocks)

When the plan gate is red on
a task dispatch (the host exposes the action as `subagent` on current hosts and `task` on older hosts
within the supported compat range), the task arm's behavior follows `escalation`: under `"ask"` it _forces_ an interactive
`ask` to the user, while under the default `"block"` it stays inert (the dispatch guard
(`enforcePlanApproval`) blocks with the stop-and-report instruction and release flows via
`PLAN APPROVED:` plus the sticky waiver/ask paths).

Before the red-gate check, the task arm consumes the proactive plan-review
ask latch: with `planReviewAsk` on, a plan-reviewer APPROVE bound to a plan
armed the one-shot `pendingPlanReviewAsk` latch (plan file + TTL), and the
next task dispatch turns it into a forced ask naming the plan file (reason
`plan-review`), regardless of the gate color. On the reply path, an
`always` answer to a recorded plan ask stamps the human approval and binds
the durable plan record with provenance `human` (the plan-store row flips
`draft` to `spec`); a resolution failure journals and continues (the grant
still releases the gate). The ask semantics live in
[features](../usage/features.md) (canonical home).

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
enforcement is suspended (the
[suspension overlay](gates-modes.md#gate-suspension-overlay)): the task arm returns
before the ask and its latch, and the landing arm returns after deleting the
parent's armed `pendingLandingAsk` latch (the one-shot consume), so a latch
armed before the suspension cannot fire a mislabeled landing ask after a
`TURNSTILE ON:` resume; the guard re-arms on a fresh repeat attempt. The
landing and hands-on arms consume their latches the same one-shot way, and
all three arms are inert when the parent's gate state carries the matching
standing release (`handsOnRelease` / an executor-scoped waiver).

## `event.subscribe` loop

Child-to-parent edges (`session.created`), marker
parsing from streamed child text (`message.part.updated`,
`session.text.ended`, `session.text.delta`): each `GATE:`/`VERDICT:`
observation is applied only when the emitting session's agent holds the marker
contract for that kind (a `GATE:` from `test-runner`, a `VERDICT:` from
`reviewer` / `plan-reviewer`), and a denied observation is journaled
`suppressed` rather than flipping state. Permission ask/reply bookkeeping
runs here too; its three human-reject sites (the plan, landing, and hands-on
ask replies) each journal one `prov:denied` entry via `journalProvDenied`
(`src/hooks/event-stream-handlers.ts`), carrying the ask `kind`; gated on
`decisionLedger.enabled`, replay-inert. Prompt admission also arrives via
`session.inbox.enqueued` (opencode >= 2.0.29; an
additive channel the host publishes immediately after the prompt hook fires,
deduped against the hook path on the shared host message id).

Background
subagent-completion parsing on the same event (opencode >= 2.0.29: a
synthetic item with `metadata.source === "subagent"` carries a background
child's final text, which turnstile parses child-keyed under the
`subagent-synthetic` source with a per-child dedup scope (so one child's or a
streamed source's identical marker never suppresses another child's credit,
while a durable-event replay still dedupes) and credits through the
child-to-parent edge, so a
background plan-reviewer's `VERDICT: APPROVE` moves the plan-approval gate
the same way a foreground tool result does, and a background planner's
completion records its plan into the plan store through the same
shape-admitted recorder the foreground delivery uses (a plan carries no
markers, so this arm runs before the replay dedup early return and is
deduped per child instead; the dispatch-time placeholder delivery for a
background planner stays a journaled drop — the completion path is
authoritative). The parsed completion text is bare: the host wraps a
background completion in a `background-result` delivery envelope (an opening
`<background-result ...>` tag line and a closing `</background-result>` tag
line), and the synthetic-completion parser strips both tag lines before any
consumer (planner plan recording, plan-reviewer verdict attribution, reviewer
credit, marker parsing) reads the text. Stripping is removal, never dropping:
text with no envelope passes through unchanged, and a truncated delivery keeps
its body. The plan-store presence gate's dispatch stamp survives a
reset-at-capture approval (a mid-task scope rebuild) and is cleared only by
a new-prompt admission reset, including the continuation/carry arm; on
2.0.22-2.0.28 the event does
not exist and completions arrive as foreground tool results).

The
session-end summary (`session.idle` on hosts <= 2.3.x or
`session.execution.succeeded`/`session.execution.failed` on hosts >= 2.4.1,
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

token-usage journaling (`message.updated` on hosts <= 2.3.x, `session.step.ended`
on hosts >= 2.4.1: a `token-usage` per-message row or a session-end rollup per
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
