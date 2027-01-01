/**
 * @fileoverview Tool-surface execute.after body: the once-per-scope surface
 * blocks (observe summary, config block, near-miss diagnostics) followed by
 * the per-tool delivery bodies: task/subagent delivery classification,
 * emitter seeding, marker parsing, verdict capture + attribution, bare-output
 * violation, policy injection; read count correction + once-per-task warn;
 * bash trace + evidence correlation. Extracted from `src/hooks-tool.ts` (the
 * factory holds no state; everything delegates to the shared context).
 * `after` never gates: every failure journals fail-open.
 */

import { isMarkerContracted, isReviewerAgent } from "../config/reviewers.ts"
import { agentFromDeliveryEvent } from "../dispatch/child-registration.ts"
import { dispatchStampKey } from "../dispatch/dispatch-guard.ts"
import {
  carriesPlanShape,
  PLANNER_DELIVERY_DROPPED,
  mirrorPlanFile,
  plansDirFor,
  recordDraftPlan,
  resolvePlanRowName,
} from "../gates/plans-store.ts"
import { asSessionID, classifyDelivery } from "./delivery.ts"
import { isBashTool, isTaskTool, isWriteEditTool, writeEditTargets } from "./tool-normalize.ts"
import { observeToolEvent } from "./surface-selfcheck.ts"
import { provOverrideEntry } from "../journal/decision-ledger.ts"
import { sha256Hex16 } from "../journal/chain.ts"
import { QUESTION_RE, findAgentMarkerNearMisses, parseQuestionMarker } from "../markers/markers.ts"
import {
  describeToolTarget,
  evaluateToolLoop,
  normalizeToolTarget,
  toolLoopSuspensionRows,
} from "../policy/loop-guard.ts"
import { toolLoopSuspendedMessage } from "../gates/gate-messages.ts"
import type { TurnstileContext } from "./hooks-core.ts"
import type { MarkerEvent, ToolHookEvent, ToolResult } from "../util/types.ts"

/** Drop reason: the delivered planner output was empty. */
export const PLANNER_DROP_EMPTY = "empty output"
/** Drop reason: the delivered planner output carried no plan shape. */
export const PLANNER_DROP_PLANLESS = "no plan-shaped body"

/**
 * The ordering invariant for the once-per-scope surface blocks: every block
 * is PREPENDED, and each call prepends above everything the earlier calls
 * already landed, so the call order is bottom-up in the final render: the
 * first surface called lands closest to the child output. On a task delivery
 * carrying every surface the output reads the policy head (prepended last,
 * by the per-tool body), then `[turnstile] marker:` (once-per-prompt
 * near-miss diagnostics), then `[turnstile] config:` (once-per-plugin-load
 * block), then `[turnstile] observe:` (once-per-load end-of-period summary),
 * then the child's own output, then the appended PIPELINE: status line
 * (per-delivery, so it lands even on a delivery whose policy head already
 * landed). All fail-open; the head, marker, config, and observe blocks are
 * once-per-scope, the status tail is per-delivery.
 */

/**
 * Awaits the child→parent edge for the deliveries that need it before
 * marker parsing and attribution: plan-reviewer, test-runner, and
 * empty-agent deliveries only: a background dispatch whose edge
 * resolves late (or only via session.get) still attributes. The
 * empty-agent arm is the v2 structured / background result that omits
 * input.agent: without the edge + emitter resolved first, the child's
 * verdict is denied authority and the credit would attribute to the
 * unregistered child. Every other agent keeps today's byte-identical
 * sync ordering.
 * @param ctx The shared per-setup context.
 * @param agent The dispatch-input agent name ("" when unnamed).
 * @param child The delivery's child session ID.
 */
async function awaitEdgeFor(ctx: TurnstileContext, agent: string, child: string): Promise<void> {
  if (
    agent === ctx.config.agents.planReviewer ||
    agent === ctx.config.agents.testRunner ||
    agent === ""
  ) {
    await ctx.resolveParent(child)
  }
}

/**
 * Handles a bare-output delivery: a marker-less, non-empty delivery
 * from a marker-contracted agent: in the bare-output list or a reviewer-set
 * member, per `isMarkerContracted` (reviewer-set members are
 * VERDICT-contracted by definition, so a second reviewer needs no bareOutput
 * entry). The suppression (a streamed
 * verdict in the child's own text hiding a summarized, marker-less
 * delivery) is scoped to the plan-reviewer only. reviewer/test-runner
 * keep their pre-suppression behavior: a marker-less delivery violates
 * even when the child's streamed text quoted a VERDICT. Before the
 * violation fires, one bounded compliance re-prompt is attempted; the
 * violation is journaled only when the retry is unavailable or
 * exhausted. Not gate-moving: nothing releases because of it.
 * @param ctx The shared per-setup context.
 * @param agent The dispatch-input agent name.
 * @param child The delivery's child session ID.
 * @param output The classified delivery text ("" when unclassifiable).
 *   Forwarded to the retry prompt so it can quote the delivery's tail.
 */
async function handleBareOutput(
  ctx: TurnstileContext,
  agent: string,
  child: string,
  output: string,
): Promise<void> {
  const bare =
    isMarkerContracted(ctx.config.agents, agent) &&
    output !== "" &&
    !ctx.hasMarker(output) &&
    (agent !== ctx.config.agents.planReviewer || ctx.ledger.childVerdict(child).marker === "")
  if (!bare) return
  const nearMisses = findAgentMarkerNearMisses(output, ctx.gateRe, ctx.verdictRe)
  const recovered = await ctx.retryMarker(child, agent, output, nearMisses)
  if (recovered) return
  ctx.journaler.journal({
    type: "violation",
    sessionID: child,
    agent,
    reason: "task output contained no GATE/VERDICT marker",
    ...(nearMisses.length > 0 ? { nearMiss: nearMisses } : {}),
  })
}

/**
 * Applies reviewer-APPROVE capture (landing gate) when the delivery's
 * effective agent is a configured reviewer-set member: a reviewer task-result
 * delivery
 * whose first-sight verdict is APPROVE sets hasReviewApprove: the
 * landing gate's release signal. Mirrors the plan-reviewer verdict
 * lifecycle but for the landing gate. The effective agent is the
 * edge/emitter-resolved one: a v2 structured or background result may
 * omit input.agent, and the awaited resolveParent above has already
 * seeded the child's emitter from the host session record. Streaming
 * child text does NOT set it: this runs only on task-result delivery,
 * keeping the stream attribution-neutral (a streamed verdict in child
 * text can't release the landing gate).
 * @param ctx The shared per-setup context.
 * @param child The delivery's child session ID.
 * @param effectiveAgent The edge/emitter-resolved delivery agent.
 * @param markerEvents The parsed marker events of the delivery.
 * @param output The classified delivery text, for the grounding retry's
 *     quoted tail.
 */
function creditReviewerDelivery(
  ctx: TurnstileContext,
  child: string,
  effectiveAgent: string,
  markerEvents: MarkerEvent[],
  output: string,
): void {
  if (isReviewerAgent(ctx.config.agents, effectiveAgent)) {
    ctx.creditReviewApproval(child, markerEvents, output, effectiveAgent)
  }
}

/**
 * Applies plan-approval attribution when the delivery's effective
 * agent is the plan-reviewer: only a plan-reviewer result moves the
 * plan gate (on the resolved effectiveAgent, same reason as the
 * reviewer credit). See attributePlanVerdict: `raw` is always an
 * actual child session ID, never the parent; an unattributable,
 * marker-less parent-keyed re-fire journals type:"error" and leaves
 * the gate untouched (never clobbers a live approval).
 * @param ctx The shared per-setup context.
 * @param child The delivery's child session ID.
 * @param effectiveAgent The edge/emitter-resolved delivery agent.
 * @param output The classified delivery text.
 */
async function attributePlanDelivery(
  ctx: TurnstileContext,
  child: string,
  effectiveAgent: string,
  output: string,
): Promise<void> {
  if (effectiveAgent === ctx.config.agents.planReviewer) {
    await ctx.attributePlanVerdict(child, output)
    return
  }
  if (effectiveAgent === ctx.config.agents.planner) {
    const result = recordPlannerPlanDelivery(ctx, child, output)
    if (!result.recorded && result.reason !== undefined) {
      // Set-once: the first drop's reason wins until the parent's next
      // context draft consumes it (the synthetic arm dedupes per child).
      const parent = ctx.ledger.parentOf(child)
      if (!ctx.plannerDropPending.has(parent)) ctx.plannerDropPending.set(parent, result.reason)
    }
  }
}

/**
 * Records a delivered planner result as a plan-store draft row (the
 * production write path for planner-produced plans). The delivery is
 * shape-admitted: only a text carrying the plan shape (`carriesPlanShape`:
 * the `## Decomposition` marker, or the canonical no-decomposition
 * declaration a below-trigger plan carries) records,
 * so a background-dispatch notification or other planless delivery journals
 * a one-line drop row and records nothing. The row name resolves through the
 * shared rule ({@link resolvePlanRowName}): the plan's heading-derived name
 * owns it, a dispatch prompt's `*.md` candidate only when it agrees with the
 * heading, else the single candidate when the body derives no heading; a
 * delivery with no resolvable name is dropped with a one-line journal row
 * (observability only). The call result reports the outcome (`recorded`,
 * with the drop `reason`), so the caller can surface a drop to the parent,
 * and the mirror outcome (`mirrored`, `mirrorError`) for the
 * `.opencode/plans/` mirror write.
 * Fail-open: any error journals and never touches the delivery. Exported
 * for the fail-open test, which drives the guard with a hostile context.
 * @param ctx The shared per-setup context.
 * @param child The planner's child session ID (resolved to its parent for
 *     the dispatch candidates and the project scope).
 * @param output The delivered plan text.
 * @returns `recorded: true` with the mirror outcome (`mirrored`, and
 *     `mirrorError` when the mirror write failed), or `recorded: false`
 *     with the drop reason (`empty output`, `no plan-shaped body`, `no plan
 *     name`, or the caught error's text).
 */
export function recordPlannerPlanDelivery(
  ctx: TurnstileContext,
  child: string,
  output: string,
): { recorded: boolean; reason?: string; mirrored?: boolean; mirrorError?: string } {
  try {
    if (output === "") return dropPlannerDelivery(ctx, child, PLANNER_DROP_EMPTY)
    if (!carriesPlanShape(output)) return dropPlannerDelivery(ctx, child, PLANNER_DROP_PLANLESS)
    const parent = ctx.ledger.parentOf(child)
    const candidates = [...new Set(ctx.plannerPlanTarget.get(parent) ?? [])]
    const name = resolvePlanRowName(
      ctx.journaler,
      ctx.currentProjectDir(parent),
      candidates,
      output,
    )
    if (name === "") return dropPlannerDelivery(ctx, child, "no plan name")
    recordDraftPlan(ctx.journaler, ctx.currentProjectDir(parent), name, output)
    const mirror = mirrorPlanFile(
      ctx.journaler,
      plansDirFor(ctx.currentProjectDir(parent)),
      name,
      output,
    )
    return mirror.written
      ? { recorded: true, mirrored: true }
      : { recorded: true, mirrored: false, mirrorError: mirror.error }
  } catch (e) {
    const reason = String(e)
    ctx.journaler.journal({ type: "error", error: `planner plan delivery: ${reason}` })
    return { recorded: false, reason }
  }
}
/**
 * Journals one planner delivery's drop row (the shared reason wording, one
 * journal search finds both hosts' drops) and reports the drop to the
 * caller. Never throws.
 * @param ctx The shared per-setup context.
 * @param child The planner's child session ID.
 * @param reason The drop reason (the row's text after the shared prefix).
 * @returns The drop report.
 */
function dropPlannerDelivery(
  ctx: TurnstileContext,
  child: string,
  reason: string,
): { recorded: boolean; reason: string } {
  ctx.journaler.journal({
    type: "error",
    error: `${PLANNER_DELIVERY_DROPPED} ${reason} for child ${child}`,
  })
  return { recorded: false, reason }
}

/**
 * Classifies the delivery once and seeds the emitter-authority source:
 * marker parsing, the bare-output check, and policy injection all read
 * the same classified child + text ("" for unknown/absent, so the
 * marker and bare paths no-op on an unclassifiable shape).
 * @param ctx The shared per-setup context.
 * @param event The host execute.after tool-hook payload.
 * @returns The classified delivery pieces: the delivery record, its text,
 *     the child session ID, the dispatch-input agent, and the
 *     edge/emitter-resolved effective agent.
 */
async function classifyAndSeed(
  ctx: TurnstileContext,
  event: ToolHookEvent,
): Promise<{
  delivery: ReturnType<typeof classifyDelivery>
  output: string
  child: string
  agent: string
  effectiveAgent: string
}> {
  const delivery = classifyDelivery(event)
  const child = delivery.child
  // Delivery-agent resolution: the dispatch input and the structured
  // result's input echo name the CHILD and win first; the payload's
  // generic `event.agent` is the last fallback (it can carry the
  // parent's name on structured/background deliveries: see
  // agentFromDeliveryEvent).
  const agent = agentFromDeliveryEvent(event)
  // Delivery seed: the always-firing emitter-authority source. The
  // agent is resolved from dispatch input here, so a legitimate
  // child's markers land authoritatively even when every streaming
  // seed failed (fail-closed at streaming, authoritative at delivery).
  ctx.seedEmitter(child, agent)
  await awaitEdgeFor(ctx, agent, child)
  // Gate-moving attribution (reviewer credit, plan verdict) resolves
  // the delivery agent through the child→parent edge + host session
  // record when the dispatch input names none; the raw agent stays
  // the signal for the cosmetic status tail / policy injection and
  // the fail-closed emitter seed above (byte-identity + documented
  // seeding semantics), and for the bare-output check (not
  // gate-moving: nothing releases because of it).
  const effectiveAgent = agent || ctx.emitterAgent(child)
  markResolvedParent(ctx, child)
  return { delivery, output: delivery.text, child, agent, effectiveAgent }
}

/**
 * Marks the resolved parent live: covers both host delivery shapes
 * (parent-keyed and child-keyed). A genuinely unresolved child delivery
 * self-marks, protecting one extra bucket until the registry LRU ages it
 * out: bounded, documented.
 * @param ctx The shared per-setup context.
 * @param child The delivery's child session ID.
 */
function markResolvedParent(ctx: TurnstileContext, child: string): void {
  ctx.ledger.markParent(ctx.ledger.parentOf(child))
}

/**
 * Delivery-time tamper check (best-effort, fail-open): when the host's
 * structured delivery echoes the dispatch input prompt
 * (`result.input.prompt`) and the dispatch guard recorded a hash for this
 * child, a mismatch journals one `dispatch-tamper` audit row: the signal
 * that the prompt the child received differs from what was dispatched. A
 * missing echo or an unrecorded child journals nothing (no false
 * positives); the row is replay-inert and never touches gate state.
 * @param ctx The shared per-setup context.
 * @param event The execute.after payload.
 * @param child The delivery's child session ID (resolved to its dispatching
 *     parent to find the dispatch-time stamp).
 */
function checkDispatchTamper(ctx: TurnstileContext, event: ToolHookEvent, child: string): void {
  const echoed = (event.result?.input as { prompt?: unknown } | undefined)?.prompt
  if (typeof echoed !== "string" || echoed === "") return
  const expected = ctx.dispatchPromptHashes.get(
    dispatchStampKey(ctx.ledger.parentOf(child), agentFromDeliveryEvent(event)),
  )
  if (expected === undefined) return
  const actual = sha256Hex16(echoed)
  if (actual === expected) return
  ctx.journaler.journal({ type: "dispatch-tamper", sessionID: child, expected, actual })
}

/**
 * Builds one `question` `open` journal row: the authoritative shape carries
 * the question text only; the suppressed shape adds `authority:"suppressed"`
 * (audit only: the replay fold skips it).
 * @param sessionID The parent session the row is keyed on.
 * @param question The extracted question text.
 * @param suppressed Whether the observation was denied authority.
 * @returns The journal row.
 */
function questionOpenRow(
  sessionID: string,
  question: string,
  suppressed: boolean,
): Record<string, unknown> {
  return {
    type: "question",
    sessionID,
    action: "open",
    ...(suppressed ? { authority: "suppressed" } : {}),
    question,
  }
}

/**
 * Captures a first-sight `QUESTION:` marker on a task-result delivery:
 * parses the delivery text through the question arm (dedup keyed on the
 * delivery's scope, provenance keyed on the child session) and journals the
 * open row. Only the configured executor stage's deliveries carry question
 * authority: a question from any other emitter is journaled first-sight
 * with `authority:"suppressed"` (audit only) and pauses nothing. An
 * authoritative open sets `questionPending`/`questionOpenedAt` on the
 * parent's bucket. Fail-open: an internal error journals `type:"error"` and
 * never throws (the delivery surface never gates).
 * @param ctx The shared per-setup context.
 * @param child The delivery's child session ID.
 * @param agent The resolved delivery agent name.
 * @param output The classified delivery text.
 * @param dedupScope The delivery's dedup scope (shared with the marker
 *     parse so one delivery is one observation).
 */
function captureQuestionOpen(
  ctx: TurnstileContext,
  child: string,
  agent: string,
  output: string,
  dedupScope: string,
): void {
  try {
    const sid = ctx.ledger.parentOf(child)
    if (!sid) return
    const s = ctx.ledger.state(sid)
    const allowed = agent === ctx.config.agents.executor
    const parsed = parseQuestionMarker(s, output, QUESTION_RE, dedupScope, child, allowed)
    if (!parsed) return
    const suppressed = parsed.authority === "suppressed"
    if (!suppressed) {
      s.questionPending = parsed.question
      s.questionOpenedAt = Date.now()
    }
    ctx.journaler.journal(questionOpenRow(sid, parsed.question, suppressed))
  } catch (e) {
    ctx.journaler.journal({ type: "error", sessionID: child, error: `question open capture: ${e}` })
  }
}

/**
 * The task/subagent delivery body: classifies the delivery once
 * (marker parsing, the bare-output check, and policy injection all
 * read the same classified child + text), seeds the emitter-authority
 * source, awaits the edge where needed, parses the markers, captures
 * the reviewer APPROVE (landing-gate release signal) and the plan
 * verdict (both attributed on the effective agent), journals the
 * bare-output violation (plan-reviewer-scoped suppression), and
 * injects the orchestrator policy.
 * @param ctx The shared per-setup context.
 * @param event The host execute.after tool-hook payload (mutated in place).
 */
async function afterTaskDelivery(ctx: TurnstileContext, event: ToolHookEvent): Promise<void> {
  const { delivery, output, child, agent, effectiveAgent } = await classifyAndSeed(ctx, event)
  checkDispatchTamper(ctx, event, child)
  const dedupScope = `task-result\u0000${ctx.nextTaskDeliverySeq()}`
  const markerEvents = ctx.parseMarkers(output, child, "task-result", dedupScope)
  captureQuestionOpen(ctx, child, agent, output, dedupScope)
  creditReviewerDelivery(ctx, child, effectiveAgent, markerEvents, output)
  await attributePlanDelivery(ctx, child, effectiveAgent, output)
  await handleBareOutput(ctx, agent, child, output)
  // Orchestrator policy injection: see injectOrchestratorPolicy.
  // Attribution is edge-first via childToParent (both host
  // delivery shapes inject when the edge resolves); the name
  // guard is a conservative fallback for unregistered children
  // only, and its skip is journaled. Runs after the bare-output
  // phase, so the config-surface ordering invariant above (policy
  // prepend lands on top) is preserved.
  await ctx.injectOrchestratorPolicy(event, child, delivery, agent)
}

/**
 * The read delivery body: journals the corrected parent read count
 * and prepends the once-per-task warn. Same parent keying as the
 * guard: count and budget stay in step regardless of which session ID
 * the host reports. The increment happens atomically in the
 * before-hook (guardReadLimit); this body journals the running count
 * and corrects it down when the read did not produce a string output
 * (a non-string result never consumed budget).
 * @param ctx The shared per-setup context.
 * @param event The host execute.after tool-hook payload (mutated in place).
 */
function afterRead(ctx: TurnstileContext, event: ToolHookEvent): void {
  // Advisory intent nudge first: an armed nudge prepends to the parent's
  // own read delivery ahead of the read-budget telemetry below.
  ctx.prependIntentNudgeRead(event)
  journalReadTelemetry(ctx, event)
  const sessionID = ctx.ledger.parentOf(asSessionID(event?.sessionID))
  const s = ctx.ledger.state(sessionID)
  // The warn prefix is once per task: the corrected `reads` counter
  // is not monotonic, so equality with readWarn could re-inject on
  // a later climb: the task-scoped flag (fresh on every task-scope
  // reset) suppresses the repeat. `>=` rather than `==`: a burst of
  // before-reads can carry the counter past the threshold before
  // any string-output after-read runs, so equality could skip the
  // warn entirely.
  if (
    !s.readWarned &&
    s.reads >= ctx.config.readWarn &&
    event.result &&
    typeof event.result.output === "string"
  ) {
    event.result.output =
      `[turnstile] Warning: ${ctx.config.readWarn} whole-file reads this session; prefer grep/glob. Blocks at ${ctx.config.readBlock}.\n` +
      event.result.output
    s.readWarned = true
  }
}

/**
 * Journals the read's telemetry row: the running count with the budget
 * correction (the before-hook already incremented; a read that did not
 * produce a string output never consumed budget, floor 0). Split from
 * `afterRead` so a loop-suspended read still journals its counted read
 * while skipping the warning prepend.
 * @param ctx The shared per-setup context.
 * @param event The host execute.after tool-hook payload.
 */
function journalReadTelemetry(ctx: TurnstileContext, event: ToolHookEvent): void {
  const sessionID = ctx.ledger.parentOf(asSessionID(event?.sessionID))
  const s = ctx.ledger.state(sessionID)
  if (typeof event.result?.output !== "string" && s.reads > 0) s.reads--
  ctx.journaler.journal({ type: "tool", sessionID, tool: "read", reads: s.reads })
}

/**
 * Correlates bash/shell evidence: records a plausible exit-0 test
 * execution and promotes an earlier unverified PASS the moment its
 * evidence arrives, within the same task lifetime. No command text
 * ever leaves memory (redaction contract). The promote helper peeks
 * (never mints) the parent bucket, so unknown bash sessions stay out
 * of the LRU.
 * @param ctx The shared per-setup context.
 * @param event The host execute.after tool-hook payload.
 * @param meta The result metadata (empty object when absent).
 */
function correlateBashEvidence(
  ctx: TurnstileContext,
  event: ToolHookEvent,
  meta: NonNullable<ToolResult["metadata"]>,
): void {
  const obsSid = asSessionID(event?.sessionID)
  const exit = meta.exit ?? meta.exitCode ?? meta.code
  // Test-overlap capture: when the overlap rule is on, the command's stdout
  // window is scanned for test-file tokens (scanned and discarded: only
  // the extracted tokens are retained, per the redaction contract). The
  // window is tail-capped so a pathological output cannot balloon the scan.
  const stdout = ctx.config.requireTestOverlap
    ? (typeof event.result?.output === "string" ? event.result.output : "").slice(-65_536)
    : undefined
  if (
    ctx.evidence.observe(
      obsSid,
      event.input?.command ?? event.input?.cmd ?? event.result?.title ?? "",
      exit,
      stdout,
    )
  ) {
    ctx.journaler.journal({
      type: "evidence",
      sessionID: obsSid,
      event: "observed",
      exit,
    })
  }
  // Attempt 0: the delivery path shares the attempt-0 memo (one repair read
  // per memo state; the reviewer-dispatch recheck re-arms it per refused
  // attempt).
  ctx.promoteOnEvidence(ctx.ledger.parentOf(obsSid), 0)
}

/**
 * The bash/shell delivery body: journals the trace-gated command
 * (shell commands can contain secrets; recorded only when the trace
 * is enabled) and correlates evidence when the evidence gate is not
 * off (promoting an earlier unverified PASS the moment its evidence
 * arrives).
 * @param ctx The shared per-setup context.
 * @param event The host execute.after tool-hook payload.
 */
function afterBash(ctx: TurnstileContext, event: ToolHookEvent): void {
  const meta = event.result?.metadata ?? {}
  ctx.journaler.journal({
    type: "tool",
    sessionID: asSessionID(event?.sessionID),
    tool: "bash",
    // Shell commands can contain secrets; record them only when
    // the trace is enabled.
    command: ctx.config.trace
      ? String(event.input?.command ?? event.input?.cmd ?? event.result?.title ?? "").slice(0, 500)
      : "<redacted>",
    exit: meta.exit ?? meta.exitCode ?? meta.code,
  })
  if (ctx.config.gateEvidence !== "off") {
    correlateBashEvidence(ctx, event, meta)
  }
}

/**
 * The write/edit delivery body: captures a `prov:override` when the
 * completed parent write/edit targets a path a pipeline child wrote within
 * the adjacency window. Child writes were recorded at dispatch (the
 * before-guard's exempt arm), so a child-keyed event is skipped here to
 * avoid a duplicate row; non-pipeline-subagent sessions (`"unknown"`) reach
 * this too: they are parent-keyed by `parentOf` and an adjacency hit is
 * still a human-surface correction. Gated on `decisionLedger.enabled`;
 * fail-open: a capture failure journals `type:"error"` and never throws.
 * @param ctx The shared per-setup context.
 * @param event The host execute.after tool-hook payload.
 */
function afterWriteEdit(ctx: TurnstileContext, event: ToolHookEvent): void {
  const sid = asSessionID(event?.sessionID)
  const raw = writeEditTargets(event)[0]
  const path = typeof raw === "string" ? raw : ""
  // Test-overlap capture: the write/edit target joins the task's change
  // set. Recorded before the child-status early return: pipeline children's
  // edits are part of the change set too (the tracker keys under the raw
  // session and correlates to the parent like the bash evidence).
  if (ctx.config.requireTestOverlap && path !== "") ctx.evidence.touched(sid, path)
  const agent = typeof event?.agent === "string" ? event.agent : ""
  if (ctx.childStatus(sid, agent) === "child") return
  if (!ctx.config.decisionLedger.enabled) return
  const child = ctx.overrideAdjacency.findOverride(ctx.ledger.parentOf(sid), path, Date.now())
  if (child === "") return
  try {
    ctx.journaler.journal(
      provOverrideEntry(
        {
          sessionID: ctx.ledger.parentOf(sid),
          tool: event.tool === "edit" ? "edit" : "write",
          path,
          child,
        },
        ctx.secretPatterns,
      ) as unknown as Record<string, unknown>,
    )
  } catch (e) {
    ctx.journaler.journal({
      type: "error",
      sessionID: sid,
      error: `prov: override capture: ${e}`,
    })
  }
}

/**
 * Rewrites a suspended call's result into the synthetic suspension failure
 * and stamps the metadata the suspended-read skip keys off. An absent result
 * is left absent (the rows still journal).
 * @param event The host execute.after tool-hook payload (mutated in place).
 * @param tool The tool name.
 * @param count The cycle count to name in the message.
 * @param threshold The configured threshold.
 */
function rewriteToolLoopResult(
  event: ToolHookEvent,
  tool: string,
  count: number,
  threshold: number,
): void {
  if (!event.result) return
  event.result.output = toolLoopSuspendedMessage(tool, count, threshold)
  const meta = (event.result.metadata ??= {})
  ;(meta as Record<string, unknown>)["turnstile"] = "loop-suspended"
}

/**
 * The tool-kind loop guard: counts identical tool calls (tool name + hash of
 * the arguments) per calling session and, past `loopGuard.tool.threshold`,
 * rewrites the call's result into a synthetic failure so the agent
 * experiences a failure and breaks the cycle. The suspension latches per
 * (session, tool, target): a target already suspended re-issues the message
 * but is not re-counted and journals no further rows. Task/subagent
 * deliveries never reach this body (their loops are the dispatch caps' and
 * the gate/verdict guards' domain). Fail-open: any internal error journals
 * `type:"error"` and returns: the real result stands and nothing throws out
 * of execute.after.
 * @param ctx The shared per-setup context.
 * @param event The host execute.after tool-hook payload (mutated in place on
 *     a suspension).
 */
function guardToolLoop(ctx: TurnstileContext, event: ToolHookEvent): void {
  try {
    if (!ctx.config.loopGuard.enabled) return
    const sid = asSessionID(event?.sessionID)
    if (sid === "") return
    const tool = String(event.tool)
    const target = normalizeToolTarget(tool, event.input ?? {})
    const threshold = ctx.config.loopGuard.tool.threshold
    const prior = ctx.loopGuard.cycleFor("tool", sid, target)
    // The threshold-th identical call still delivers its real result; the
    // next one is suspended. A latched target is not re-counted.
    const count =
      prior !== null && prior.count > threshold
        ? prior.count
        : ctx.loopGuard.recordCycle("tool", sid, {
            target,
            text: describeToolTarget(tool),
            count: 0,
          })
    const decision = evaluateToolLoop(prior, count, threshold)
    if (decision.action !== "suspend") return
    if (!decision.latched) {
      // Uniform block-reason journaling: every enforcement block carries a
      // `blocked` row with a machine-readable reason (the shape the
      // status/stats reason folds accept), so the reason breakdown counts
      // this suspension too.
      for (const row of toolLoopSuspensionRows({
        sessionID: sid,
        tool,
        target,
        count: decision.count,
        threshold,
      })) {
        ctx.journaler.journal(row)
      }
    }
    rewriteToolLoopResult(event, tool, decision.count, threshold)
  } catch (e) {
    ctx.journaler.journal({
      type: "error",
      sessionID: asSessionID(event?.sessionID),
      error: `tool loop-guard: ${e}`,
    })
  }
}

/**
 * execute.after body: surfaces the once-per-scope blocks FIRST: the
 * end-of-period observe summary, the once-per-plugin-load config block, and
 * the once-per-prompt near-miss diagnostics (ordering invariant documented at
 * the module head), then routes per tool: task/subagent to
 * afterTaskDelivery, read to afterRead, bash/shell to afterBash. The
 * per-tool bodies inherit this guard: they never throw; every
 * failure journals `tool.execute.after:` and the call proceeds.
 * @param ctx The shared per-setup context (config, journaler, ledger,
 *     gates, tool policy, evidence tracker, and the dispatch/verdict
 *     services).
 * @param event The host execute.after tool-hook payload (mutated in place).
 */
export async function toolHooksAfter(ctx: TurnstileContext, event: ToolHookEvent): Promise<void> {
  try {
    ctx.surfaceObserveSummary(event)
    ctx.surfaceConfigWarnings(event)
    ctx.surfaceNearMissDiagnostics(event)
    // Write/edit-surface liveness self-check: journals compat drift rows
    // (never blocks) when the tool stream shows no write/edit-class events
    // past the threshold or an unknown write-like tool name appears.
    observeToolEvent(ctx.surfaceSelfCheck, event, ctx.journaler)
    if (isTaskTool(event?.tool)) {
      await afterTaskDelivery(ctx, event)
      return
    }
    // Tool-kind loop guard: a default arm for every non-task tool the host
    // fires (bash, read, write, edit, grep, glob, and anything else): it
    // counts identical calls and rewrites the result past the threshold.
    // Runs before the per-tool routing so every fired tool is counted.
    if (event?.tool !== undefined && event?.tool !== "") guardToolLoop(ctx, event)
    if (event?.tool === "read") {
      // A suspended read's result is exactly the loop-suspension message;
      // the read warning prepend would bury it. The telemetry row still
      // journals (the before-hook already counted the read); only the
      // warning prepend and its budget correction are skipped.
      if (event.result?.metadata?.turnstile === "loop-suspended") {
        journalReadTelemetry(ctx, event)
        return
      }
      afterRead(ctx, event)
      return
    }
    if (isBashTool(event?.tool)) {
      afterBash(ctx, event)
      return
    }
    if (isWriteEditTool(event?.tool)) {
      afterWriteEdit(ctx, event)
      return
    }
  } catch (e) {
    // execute.after performs no gating, so nothing here can throw a
    // BlockError; every failure is journaled and the call proceeds.
    ctx.journaler.journal({ type: "error", error: `tool.execute.after: ${e}` })
  }
}
