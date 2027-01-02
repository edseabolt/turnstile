/**
 * @fileoverview Claude Code enforcement wiring: connects the shim's payload
 * translation to the state cycle and the minimal profile (two gates plus
 * prompt admission and policy injection). One hook payload becomes one
 * read-replay-modify-write cycle over the session's journal family in the
 * database: the replayed rows rebuild the session's gate state (the approved
 * plan and verdict credit, the credited legs, the plan-review pause, the
 * waiver scope, the ensemble count, the policy-injection latch), the profile
 * gate or the admission runs against it, and the rows earned persist before
 * the verdict returns. One surface is exempt from the cycle: a Bash
 * `PostToolUse` payload routes to the state-free evidence observation arm
 * (`evidence.ts`), which journals at most one row per run and never opens a
 * write transaction. Every failure
 * path fails open: a null session key or a cycle that cannot run allows,
 * with the cycle's overrun journaled as its own telemetry row.
 */

import * as fs from "node:fs"

import type { AnchorRef, AnchorSink, TurnstileConfig } from "../../util/types.ts"
import type { GateVerdict, HarnessEvent } from "../core.ts"
import { ALLOW } from "../core.ts"
import type { JournalStore } from "../../journal/store.ts"
import { CC_SINK_BOUNDS, appendCcRows, ccSnapshotEntry, type CcSnapshotHeader } from "./db-state.ts"
import {
  childKeyOf,
  deriveSessionKey,
  identityCycleOpts,
  lifecycleSourceOf,
  sanitizeSessionKey,
  transcriptFingerprint,
  type TranscriptStat,
} from "./identity.ts"
import { admitPrompt, ensembleWaived, type CcAdmissionState } from "./prompt-admission.ts"
import { effectiveReviewerSet, isReviewerAgent } from "../../config/reviewers.ts"
import { promptIssueNumbers, promptPlanNames } from "../../gates/plan-gate-status.ts"
import {
  applyVerdictRow,
  boundVerdictApproval,
  plansCacheFor,
  plansPort,
  capturePlannerPlan,
  planGate,
  planEchoTextForCandidates,
  refireMarkerEffects,
  matchesCredit,
  reviewGate,
  type CcApprovalStore,
  type PlanGateDeps,
  type ReviewCapture,
  type ReviewGateDeps,
} from "./profile.ts"
import { mirrorPlanFile, plansDirFor, recordDraftPlan } from "../../gates/plans-store.ts"
import {
  loadCcState,
  type CcRow,
  type CycleContext,
  type StateCycleOptions,
  type StateCycleResult,
  runStateCycle,
} from "./state-cycle.ts"
import {
  CC_REVIEWER_AGENTS,
  resolveStage,
  shortCircuit,
  translatePayload,
  type ClaudeCodePayload,
  type ShimTelemetryRow,
} from "./shim.ts"
import { harvestTokenUsage } from "./usage.ts"
import { observeBashRun } from "./evidence.ts"
import { observeToolLoop } from "./tool-loop.ts"
import { serializeCcState, type CcPersistedState, type DispatchEntry } from "./state-serialize.ts"
import { runSessionEndSweep } from "./session-end.ts"

/**
 * The host-facing seams enforcement needs beyond the shim's: which journal
 * database the session's family lives in, what the gates scan and read, and
 * the state cycle's wall-clock budget. All injected so the wiring stays
 * host-free and testable.
 */
export interface EnforceDeps {
  /** Journals one telemetry row (an ordinary chained journal row). */
  journalTelemetry(row: ShimTelemetryRow): void
  /** The storage port holding the Claude Code journal families. */
  store: JournalStore
  /** The absolute project directory the durable approval scope is keyed under. */
  projectDir: string
  /** The durable plan-approval port (probe at the gate, record at the flush). */
  approvals: CcApprovalStore
  /** Reads a transcript file's final assistant message text, or null. */
  readFinalAssistantMessage(transcriptPath: string): string | null
  /** Stats a transcript file for the fingerprint, or null when unreadable. */
  transcriptStat(transcriptPath: string): TranscriptStat | null
  /** The state cycle's wall-clock budget in milliseconds. */
  lockBudgetMs: number
  /** The resolved layered config (the markers, switches, and agent names). */
  config: TurnstileConfig
  /** The stage names the short-circuit and dispatch comparisons match against. */
  stageNames: ReadonlySet<string>
  /**
   * Queues committed epoch refs on the journaler's anchor fan-out. Optional:
   * plain deps (tests, translation-only path) omit it.
   */
  queueAnchorRefs?(refs: ReadonlyArray<AnchorRef>): void
  /**
   * Binds the resolved anchor sinks on the journaler's fan-out. Optional:
   * plain deps (tests, translation-only path) omit it.
   */
  bindAnchorSinks?(sinks: AnchorSink[]): void
  /**
   * Publishes the pending anchor refs without closing any partial epoch (the
   * journaler's publish-only drain). Optional: plain deps (tests,
   * translation-only path) omit it.
   */
  drainAnchors?: () => Promise<void>
}

/**
 * The capabilities digest stamped on every snapshot this profile builds:
 * one stable string naming the minimal profile (two gates plus prompt
 * admission and policy injection), so a family written under a different
 * profile shape is visible in its `cc-snapshot` rows.
 */
export const CC_CAPABILITIES_DIGEST = "cc-minimal-3"

/** The session gate state one cycle rebuilds and extends. */
interface CcSessionState extends CcPersistedState {
  /** The planner draft plans captured this cycle, flushed after the cycle commits. */
  pendingDraftPlans: { name: string; body: string }[]
  /** The rows this cycle's gate earned. */
  newRows: CcRow[]
  /**
   * The verdict the gate returned, initialized to the fail-open allow: a
   * cycle that cannot run returns without a gate verdict of its own.
   */
  verdict: GateVerdict
}

/**
 * Reads the dispatch's target subagent type: the PreToolUse Task payload's
 * `tool_input.subagent_type`, or "" when the payload names none. A
 * `turnstile:<stage>` type resolves to its configured stage, so the
 * downstream bare-name comparisons see the pipeline stage.
 * @param payload The host payload (lenient at the wire).
 * @param stageNames The configured stage-name set.
 * @returns The resolved target subagent type, or "".
 */
function subagentTypeOf(payload: ClaudeCodePayload, stageNames: ReadonlySet<string>): string {
  const input = payload.tool_input
  if (typeof input !== "object" || input === null) return ""
  const target = (input as { subagent_type?: unknown }).subagent_type
  return typeof target === "string" ? resolveStage(target, stageNames) : ""
}

/**
 * Reads the dispatch prompt text: the PreToolUse payload's
 * `tool_input.prompt`, or "" when the payload carries none. Lenient at the
 * wire like {@link subagentTypeOf}: a non-string prompt resolves to "".
 * @param payload The host payload (lenient at the wire).
 * @returns The dispatch prompt text, or "".
 */
function dispatchPromptOf(payload: ClaudeCodePayload): string {
  const input = payload.tool_input
  if (typeof input !== "object" || input === null) return ""
  const prompt = (input as { prompt?: unknown }).prompt
  return typeof prompt === "string" ? prompt : ""
}

/**
 * Extracts the review capture a stop-family payload carries: the child
 * output channel, the transcript fallback channel, the payload's
 * `last_assistant_message` final-text fallback channel, and whether the
 * surface is a Stop (vs a child result). The transcript channel is
 * surface-scoped: a
 * child result falls back only to the child's own transcript
 * (`agent_transcript_path`), a Stop only to the session transcript
 * (`transcript_path`). A child result never reads the parent transcript, so
 * a parent-side marker cannot false-PASS a child's review.
 * @param payload The host payload (lenient at the wire).
 * @returns The review capture.
 */
function captureOf(payload: ClaudeCodePayload): ReviewCapture {
  const isStop = payload.hook_event_name === "Stop"
  return {
    output: payload.tool_response ?? payload.output,
    transcriptPath: isStop ? payload.transcript_path : payload.agent_transcript_path,
    finalMessage: payload.last_assistant_message,
    isStop,
  }
}

/**
 * Replays one state row into the session state: a verdict row re-runs the
 * shared applier (fail-open delivery, invalid rows journaled) and restores
 * the approved plan name it captured plus the verdict credit, with or
 * without the captured plan name (the applier calls the credit seam only
 * for APPROVE rows, so a BLOCK verdict row restores nothing); a
 * gate-credit row restores only its credited leg (its marker needs no gate
 * state beyond the leg set); the admission row families restore the pause
 * flag, the approval, the waiver scope, the ensemble count, and the policy
 * latch. Unknown row types (including the two retired stop-side row
 * families, which replay as inert) carry no gate state
 * (forward-compatible replay); every arm is lenient at the wire, so a
 * wrong-typed field is ignored.
 * @param row The replayed row (lenient at the wire).
 * @param deps The enforcement deps.
 * @param state The session state being rebuilt.
 */
function replayRow(row: CcRow, deps: EnforceDeps, state: CcSessionState): void {
  if (row.type === "verdict") {
    replayVerdictRow(row, deps, state)
    return
  }
  if (row.type === "gate-credit") {
    restoreCreditedLeg(row, state)
    return
  }
  if (row.type === "plan-review") replayPlanReviewRow(row, state)
  else if (row.type === "plan") replayPlanApprovalRow(row, state)
  else if (row.type === "plan-target") replayPlanTargetRow(row, state)
  else if (row.type === "waiver") replayWaiverRow(row, state)
  else if (row.type === "ensemble") replayEnsembleRow(row, state)
  else if (row.type === "policy") replayPolicyRow(row, state)
  else if (row.type === "dispatch") replayDispatchRow(row, state)
  else if (row.type === "stop") replayStopRow(row, deps, state)
  else if (row.type === "planner-drop") replayPlannerDropRow(row, state)
}
/**
 * Replays one `planner-drop` row into the pending-warning latch: the row's
 * reason (a non-string restores as "", the cleared state). Last-wins over
 * the chronological replay, so a later clear row consumed by the admission
 * resets the latch for everything after it.
 * @param row The replayed row (lenient at the wire).
 * @param state The session state being rebuilt.
 */
function replayPlannerDropRow(row: CcRow, state: CcSessionState): void {
  state.plannerDropPending = typeof row.reason === "string" ? row.reason : ""
}
/**
 * Replays one `dispatch` row into the attribution queue: the dispatched
 * stage and, when the row carries one, its plan-name candidates. Lenient at
 * the wire: a non-string agent restores as "" and a non-array candidates
 * field restores as [].
 * @param row The replayed row (lenient at the wire): a non-string agent
 *     restores as "", a non-array candidates field as [], and a non-string
 *     or empty planName restores absent.
 * @param state The session state being rebuilt.
 */
function replayDispatchRow(row: CcRow, state: CcSessionState): void {
  state.dispatchQueue.push({
    agent: typeof row.agent === "string" ? row.agent : "",
    candidates: Array.isArray(row.candidates)
      ? row.candidates.filter((c): c is string => typeof c === "string")
      : [],
    ...(typeof row.planName === "string" && row.planName !== "" ? { planName: row.planName } : {}),
  })
}
/**
 * Replays one `stop` row: the stop consumed one attribution-queue entry
 * live, so replay consumes the same entry the same way (the shared
 * consumption helper), keeping the queue's remaining entries identical to
 * what the live session held at this point. A row carrying a leg marks that
 * leg seen, and a leg the replay has already seen consumes nothing: a
 * re-fired stop's own row must not consume a second entry. The consumed
 * entry's echo names are recorded for the leg (plan-reviewer legs only), so
 * a re-fired stop after a state rebuild re-derives the same echo text the
 * live first delivery sanitized with.
 * @param row The replayed row (lenient at the wire).
 * @param state The session state being rebuilt.
 */
function replayStopRow(row: CcRow, deps: EnforceDeps, state: CcSessionState): void {
  const leg = typeof row.leg === "string" && row.leg !== "" ? row.leg : null
  const agent = typeof row.agent === "string" ? row.agent : ""
  if (leg !== null) {
    if (state.consumedStopLegs.has(leg)) return
    state.consumedStopLegs.add(leg)
  }
  const entry = consumeDispatchEntry(state.dispatchQueue, agent)
  rememberStopLegEcho(state, deps.config.agents.planReviewer, leg, agent, echoNamesOf(entry))
}
/**
 * Records one delivered stop leg's plan echo names (plan-reviewer legs only):
 * the re-fire arm reads them back so a duplicate stop for the leg sanitizes
 * its capture with the same echo text the first delivery used. Other stages'
 * legs record nothing (their captures strip nothing).
 * @param state The session state (the leg→names map is written).
 * @param planReviewer The configured plan-reviewer stage name.
 * @param leg The stop's child leg key, null when unattributed.
 * @param agent The stop's resolved stage name.
 * @param names The echo names the leg's dispatch carried.
 */
function rememberStopLegEcho(
  state: CcSessionState,
  planReviewer: string,
  leg: string | null,
  agent: string,
  names: string[],
): void {
  if (leg === null || agent !== planReviewer) return
  state.stopLegEcho.set(leg, { agent, names })
}
/**
 * Removes and returns the queue entry a stop consumes: the oldest entry
 * carrying `agent` when it names one, else the head when `agent` is ""
 * (an unattributed stop consumes whatever is outstanding). An empty
 * queue, or a named agent with no matching entry, consumes nothing and
 * returns the empty entry.
 * @param queue The attribution queue (mutated: the consumed entry is removed).
 * @param agent The stop's resolved agent name ("" when the payload names none).
 * @returns The consumed entry, or the empty entry when nothing matched.
 */
function consumeDispatchEntry(queue: DispatchEntry[], agent: string): DispatchEntry {
  const idx = agent === "" ? 0 : queue.findIndex((e) => e.agent === agent)
  if (idx === -1 || queue[idx] === undefined) return { agent: "", candidates: [] }
  return queue.splice(idx, 1)[0]!
}

/**
 * Restores one credit row's leg into the credited-leg map: a non-empty
 * string leg marks that leg credited, with the row's kind and marker as the
 * leg's latest credit (an absent or empty marker restores the leg with an
 * empty marker, so a later re-fire cannot match it). The row also becomes
 * the session's latest child credit (the stop relay's target) when it
 * carries a non-empty string marker: the replay reaches this helper exactly
 * for `gate-credit` rows and marker-valid `APPROVE` verdict rows, so a
 * `VERDICT: BLOCK` row never becomes the target, and the chronological
 * replay makes the newest credit row win per leg and for the family. The
 * field is set independently of the leg, so an unattributable child
 * result's legless credit row is still a child result.
 * @param row The credit row (lenient at the wire).
 * @param state The session state being rebuilt.
 */
function restoreCreditedLeg(row: CcRow, state: CcSessionState): void {
  const leg = row.leg
  const kind = row.type === "verdict" ? "verdict" : "gate"
  if (typeof leg === "string" && leg !== "") {
    state.creditedLegs.set(leg, { kind, marker: typeof row.marker === "string" ? row.marker : "" })
  }
  const marker = row.marker
  if (typeof marker === "string" && marker !== "") {
    state.lastChildCredit = { kind, marker }
  }
}

/**
 * Replays one `verdict` row through the shared applier: the credit seam
 * restores the verdict credit and the row's credited leg (the applier calls
 * the seam only for a marker-valid APPROVE row, so a BLOCK or malformed
 * verdict row restores neither), and a non-empty captured plan name
 * restores the approved plan.
 * @param row The replayed row (lenient at the wire).
 * @param deps The enforcement deps.
 * @param state The session state being rebuilt.
 */
function replayVerdictRow(row: CcRow, deps: EnforceDeps, state: CcSessionState): void {
  applyVerdictRow(row, {
    recordCredit: () => {
      state.hasPlanVerdict = true
      restoreCreditedLeg(row, state)
    },
    journalTelemetry: deps.journalTelemetry,
  })
  if (typeof row.plan === "string" && row.plan !== "") {
    state.approvedPlan = row.plan
    // The approval-time content key rides the row when the capture bound a
    // plan; a row without it (legacy shape) leaves the field as the replay
    // found it, keeping the accept-once semantics for older approvals. The
    // key restores only beside a bound name, so a corrupt row carrying a
    // key without a plan cannot stamp the approval state.
    if (typeof row.planKey === "string") state.approvedPlanKey = row.planKey
  }
}

/**
 * Replays one `plan-review` row: the pause arm sets the pending flag, the
 * accept arm clears it, and the reject arm retires the task scope (the
 * approved plan and the verdict credit clear so a rejected task cannot keep
 * its approval, the policy-injection latch clears so the next task's
 * first prompt re-injects the head, the ensemble counter resets, the
 * OpenCode retired-task re-arm analog, and the unbound-approval flag clears
 * so a retired task's unbound history does not color the next task's block
 * message).
 * @param row The replayed row (lenient at the wire).
 * @param state The session state being rebuilt.
 */
function replayPlanReviewRow(row: CcRow, state: CcSessionState): void {
  if (row.action === "pause") {
    state.planReviewPending = true
    return
  }
  if (row.action === "accept") {
    state.planReviewPending = false
    return
  }
  if (row.action === "reject") {
    state.planReviewPending = false
    state.approvedPlan = ""
    state.approvedPlanKey = ""
    state.hasPlanVerdict = false
    state.planReviewCandidates = []
    state.planReviewIssues = []
    state.policyInjected = false
    state.reviewerDispatches = 0
    state.unboundApproval = false
  }
}

/**
 * Replays one human-approval `plan` row: an APPROVE row with a non-empty
 * plan name restores the approved plan (with its approval-time content key
 * when the row journals one), and clears the unbound-approval flag; an
 * APPROVE row with no plan name sets the flag (the capture was
 * seen but bound to nothing, so the plan gate's block message names the
 * binding requirement). Anything else restores nothing. Last-wins over the
 * chronological row order, so a later binding approval clears the flag.
 * @param row The replayed row (lenient at the wire).
 * @param state The session state being rebuilt.
 */
function replayPlanApprovalRow(row: CcRow, state: CcSessionState): void {
  if (row.result !== "APPROVE") return
  if (typeof row.plan === "string" && row.plan !== "") {
    state.approvedPlan = row.plan
    state.unboundApproval = false
    if (typeof row.planKey === "string") state.approvedPlanKey = row.planKey
    return
  }
  state.unboundApproval = true
}

/**
 * Replays one `plan-target` row: a candidates array restores the verdict
 * capture's binding candidates (string entries only) and an issues array
 * restores the dispatch prompt's issue numbers (digit-string entries only,
 * the shape `promptIssueNumbers` writes: a malformed entry would build an
 * invalid binding pattern and roll back the cycle's earned credit),
 * last-wins over the chronological replay: an empty array is the legitimate
 * "the prompt named no plan" and overrides older candidates. A non-array
 * field restores nothing; a family without the row keeps the empty default.
 * @param row The replayed row (lenient at the wire).
 * @param state The session state being rebuilt.
 */
function replayPlanTargetRow(row: CcRow, state: CcSessionState): void {
  if (!Array.isArray(row.candidates)) return
  state.planReviewCandidates = row.candidates.filter((c): c is string => typeof c === "string")
  state.planReviewIssues = Array.isArray(row.issues)
    ? row.issues.filter((i): i is string => typeof i === "string" && /^\d{1,6}$/.test(i))
    : []
}

/**
 * Replays one `waiver` row: a stages array restores the live waiver scope
 * (string entries only). Lenient toward no state, never toward the most
 * permissive one: a raw array that is non-empty but carries no string
 * entries (a corrupted row) is ignored, so it cannot degrade to an unscoped
 * waiver; a raw empty array is the legitimate unscoped shape and restores.
 * @param row The replayed row (lenient at the wire).
 * @param state The session state being rebuilt.
 */
function replayWaiverRow(row: CcRow, state: CcSessionState): void {
  if (!Array.isArray(row.stages)) return
  const stages = row.stages.filter((s): s is string => typeof s === "string")
  if (stages.length === 0 && row.stages.length > 0) return
  state.waiverStages = stages
}

/**
 * Replays one `ensemble` row: a numeric count restores the reviewer dispatch
 * counter max-wins, so a partial tail cannot lower it.
 * @param row The replayed row (lenient at the wire).
 * @param state The session state being rebuilt.
 */
function replayEnsembleRow(row: CcRow, state: CcSessionState): void {
  if (typeof row.count !== "number") return
  state.reviewerDispatches = Math.max(state.reviewerDispatches, row.count)
}

/**
 * Replays one `policy` row: an `injected: true` row restores the
 * policy-injection latch, so a restart never re-injects the head.
 * @param row The replayed row (lenient at the wire).
 * @param state The session state being rebuilt.
 */
function replayPolicyRow(row: CcRow, state: CcSessionState): void {
  if (row.injected === true) state.policyInjected = true
}

/**
 * Builds the plan-gate deps for one before-phase dispatch from the rebuilt
 * session state: the approval fields, the durable port, the dispatch
 * target and prompt, and the plan-review pause literals.
 * @param payload The host payload (the dispatch target and prompt are read
 *     from it).
 * @param deps The enforcement deps.
 * @param state The session state (the approval fields are read).
 * @returns The plan-gate deps.
 */
function planGateDepsOf(
  payload: ClaudeCodePayload,
  deps: EnforceDeps,
  state: CcSessionState,
): PlanGateDeps {
  return {
    plans: plansCacheFor(deps),
    approvedPlan: state.approvedPlan,
    approvedPlanKey: state.approvedPlanKey,
    projectDir: deps.projectDir,
    approvals: deps.approvals,
    unboundApproval: state.unboundApproval,
    targetAgent: subagentTypeOf(payload, deps.stageNames),
    hasPlanVerdict: state.hasPlanVerdict,
    prompt: dispatchPromptOf(payload),
    store: deps.store,
    planReviewPending: state.planReviewPending,
    planReviewAcceptMarker: deps.config.planReviewAcceptMarker,
    planReviewRejectMarker: deps.config.planReviewRejectMarker,
    journalTelemetry: deps.journalTelemetry,
    queueIngestion: (target) => {
      state.pendingPlanIngestions.push(target)
    },
  }
}

/**
 * Runs the profile gate for one translated event against the rebuilt state.
 * A session prompt runs the admission inside its own journal-and-allow
 * guard; a before-phase tool dispatch arms the plan-review pause, captures
 * the plan-reviewer binding candidates, and counts the reviewer ensemble
 * before the plan gate runs; everything else runs the review gate. The
 * gate's credit and verdict-row seams persist their effects as journal
 * rows, so the next cycle's replay restores them; a verdict approval binds
 * the journaled dispatch candidates (or the sole decomposed plan) and
 * journals the approval-time content key with it.
 * @param event The translated harness event.
 * @param payload The host payload (for the review capture channels).
 * @param deps The enforcement deps.
 * @param state The session state (read for approval, extended with rows).
 * @returns The gate's verdict.
 */
function enforceEvent(
  event: HarnessEvent,
  payload: ClaudeCodePayload,
  deps: EnforceDeps,
  state: CcSessionState,
): GateVerdict {
  if (event.kind === "session") {
    return admitEvent(payload, deps, state)
  }
  if (event.kind === "tool" && event.phase === "before") {
    armPlanReview(payload, deps, state)
    capturePlanTargets(payload, deps, state)
    countEnsemble(payload, deps, state)
    const ingestionsBefore = state.pendingPlanIngestions.length
    const verdict = planGate(event, planGateDepsOf(payload, deps, state))
    // The dispatch row is the stop side's attribution record: a dispatch the
    // gate blocked never ran a child, so it must leave no queue entry.
    if (verdict.action !== "block") {
      journalDispatchRow(payload, deps, state, resolvedEchoPlanName(state, ingestionsBefore))
    }
    return verdict
  }
  return reviewEvent(payload, deps, state)
}

/**
 * The review-gate arm of {@link enforceEvent}: a re-fired child result for
 * an already-credited leg is recognized as satisfied before the gate runs;
 * everything else runs the review gate over the payload's capture. A
 * `PASS`/`APPROVE` marker earns credit, a `VERDICT: BLOCK` marker journals
 * a no-credit verdict row, and the gate never blocks a stop.
 * @param payload The host payload (the review capture channels).
 * @param deps The enforcement deps.
 * @param state The session state (rows are pushed).
 * @returns The gate's verdict.
 */
function reviewEvent(
  payload: ClaudeCodePayload,
  deps: EnforceDeps,
  state: CcSessionState,
): GateVerdict {
  const capture = captureOf(payload)
  const isSubagentStop = payload.hook_event_name === "SubagentStop"
  const entry = isSubagentStop ? capturePlannerDelivery(capture, payload, deps, state) : null
  const agent = entry?.agent ?? ""
  const leg = childKeyOf(payload)
  const recognized = refireVerdict(capture, leg, deps, state, entry)
  if (recognized !== null) return recognized
  const seams = reviewGateSeams(capture, leg, deps, state, entry)
  // An unattributed SubagentStop short-circuited to allow before the
  // dispatch-queue attribution existed; an unreadable capture on one keeps
  // that allow instead of re-prompting a child the pipeline cannot place.
  if (isSubagentStop && !deps.stageNames.has(agent)) seams.unreadableAllow = true
  return reviewGate(capture, seams)
}
/**
 * Journals the child→parent attribution linkage for an attributed SubagentStop
 * as one OpenCode-shaped `child-edge` telemetry row (the same channel the
 * Bash evidence capture uses), first attribution only: a re-fired stop (a leg
 * the state has already seen), a non-stage agent, an unattributed stop, and a
 * payload with no session identity journal nothing. Attribution telemetry
 * only: the minimal profile consumes no evidence correlation, so the row
 * exists to make the adapter's journaled child executions attributable to the
 * parent task in the shared journal (the evidence CLI and any future
 * evidence-consuming surface). Exported as a test seam (like
 * {@link resolveStopAgent}): the live entry derives the session key before
 * any gate runs, so the no-identity guard is reachable only directly.
 * @param payload The host payload (the stop's session identity).
 * @param deps The enforcement deps (the stage-name set, the telemetry seam).
 * @param agent The resolved stage the child ran as.
 * @param leg The payload's child leg key (`childKeyOf`), null when
 *     unattributed.
 * @param seen Whether the stop's leg was already seen (a re-fired stop).
 */
export function journalChildEdgeRow(
  payload: ClaudeCodePayload,
  deps: EnforceDeps,
  agent: string,
  leg: string | null,
  seen: boolean,
): void {
  if (leg === null || seen || !deps.stageNames.has(agent)) return
  const parent = deriveSessionKey(payload)
  if (parent === null) return
  deps.journalTelemetry({ type: "child-edge", sessionID: sanitizeSessionKey(leg), parent, agent })
}

/**
 * The SubagentStop capture arm: attributes the stop's child stage (the
 * payload's `agent_type` when it names a configured stage, else the
 * dispatch-time record), journals the `stop` row that consumes the
 * attribution-queue entry, journals the child→parent attribution row (first
 * attribution only), and when the resolved agent is the planner
 * captures the delivered plan as a draft queued for the post-commit flush.
 * Runs before the re-fire recognition, so a planner stop whose leg already
 * earned credit still records its draft. A leg the state has already seen
 * (a re-fired stop) consumes no further queue entry; a planner stop still
 * captures on every delivery (latest-wins: the store's supersede rule makes
 * an identical re-delivery idempotent and a revision supersedes the row),
 * with no dispatch candidates (a seen leg consumes no queue entry), so the
 * row name resolves from the plan's own heading. The capture never blocks:
 * the stop allows whatever the capture carried.
 * @param capture The review capture (the plan-text channels).
 * @param payload The host payload (the top-level agent type).
 * @param deps The enforcement deps (the planner name, the capture seams).
 * @param state The session state (the queue, the seen legs, the rows, the
 *     draft queue).
 * @returns The resolved dispatch entry: the agent name and the plan
 *     candidates its dispatch carried (candidates empty when the stop names
 *     nothing and the queue held no entry).
 */
function capturePlannerDelivery(
  capture: ReviewCapture,
  payload: ClaudeCodePayload,
  deps: EnforceDeps,
  state: CcSessionState,
): DispatchEntry {
  const leg = childKeyOf(payload)
  const { agent, candidates, planName, seen } = resolveStopAgent(payload, deps, state)
  if (!seen) {
    rememberStopLegEcho(
      state,
      deps.config.agents.planReviewer,
      leg,
      agent,
      echoNamesOf({ agent, candidates, planName }),
    )
  }
  state.newRows.push({ type: "stop", agent, ...(leg === null ? {} : { leg }) })
  if (leg !== null) state.consumedStopLegs.add(leg)
  journalChildEdgeRow(payload, deps, agent, leg, seen)
  if (agent !== deps.config.agents.planner) return { agent, candidates, planName }
  const draft = capturePlannerPlan(capture, candidates, deps.projectDir, deps)
  if ("skipped" in draft) {
    // A payload-named leg transcript that does not stat says nothing about
    // the planner: no drop row, no warning latch, and the real completion
    // records later (latest-wins re-capture).
    return { agent, candidates: [], planName: undefined }
  }
  if ("dropped" in draft) {
    // The drop rides a replayable row: the CC hook is one process per hook
    // call, so the parent's next-prompt warning must survive the restart
    // (the OpenCode pending map is process-lifetime; this row is the CC
    // equivalent). An empty reason clears a pending warning (last-wins).
    state.newRows.push({ type: "planner-drop", reason: draft.dropped })
  } else {
    state.pendingDraftPlans.push(draft)
  }
  return { agent, candidates, planName }
}
/**
 * Resolves the stage a SubagentStop payload's child ran as, with its
 * dispatch-time plan candidates: the payload's top-level `agent_type` wins
 * when it names a configured stage, else the stop consumes the oldest
 * unconsumed attribution-queue entry and takes that entry's stage. A
 * payload-named non-stage agent consumes nothing (it is not a pipeline
 * child; the raw name rides the stop row, whose replay consumes nothing
 * for the same reason), and so does a leg the state has already seen (a
 * re-fired stop): a leg with a recorded identity (a delivered plan-reviewer
 * leg) returns that identity, so the echo decision scopes by the leg's
 * original stage even when the re-fired payload names a different or
 * non-stage `agent_type`; a seen leg with no recorded identity resolves
 * from the payload as a first delivery would, with no candidates. A
 * payload-named agent with no matching dispatch
 * row carries no candidates (the entry the payload's name consumed is not
 * its own dispatch).
 * @param payload The host payload (lenient at the wire).
 * @param deps The enforcement deps (the stage-name set).
 * @param state The session state (the attribution queue, the seen-leg set,
 *     and the leg-identity map are read; the queue is consumed).
 * @returns The resolved agent name, the plan candidates its dispatch
 *     carried, and whether the stop's leg was already seen.
 */
export function resolveStopAgent(
  payload: ClaudeCodePayload,
  deps: EnforceDeps,
  state: CcSessionState,
): DispatchEntry & { seen: boolean } {
  const leg = childKeyOf(payload)
  const seen = leg !== null && state.consumedStopLegs.has(leg)
  // A seen leg with a recorded identity keeps it whatever the re-fired
  // payload names: the echo decision scopes by the leg's original stage,
  // so a relabeled or non-stage re-fire cannot parse unsanitized.
  const recorded = seen && leg !== null ? state.stopLegEcho.get(leg) : undefined
  if (recorded !== undefined) {
    return { agent: recorded.agent, candidates: recorded.names, seen }
  }
  const type = payload.agent_type
  const stage = typeof type === "string" && type !== "" ? resolveStage(type, deps.stageNames) : ""
  if (stage !== "" && !deps.stageNames.has(stage)) return { agent: stage, candidates: [], seen }
  if (seen) {
    return { agent: stage, candidates: [], seen }
  }
  const entry = consumeDispatchEntry(state.dispatchQueue, stage)
  const agent = stage !== "" ? stage : entry.agent
  return {
    agent,
    candidates: entry.agent === agent ? entry.candidates : [],
    planName: entry.agent === agent ? entry.planName : undefined,
    seen,
  }
}

/**
 * The re-fire recognition: a child result whose leg already earned credit
 * is satisfied, whatever its capture now carries. Returns the allow verdict
 * for a recognized re-fire, null when the gate must run (a Stop surface, an
 * unattributable leg, a leg with no credit). The recognition journals a
 * `leg-already-credited` telemetry row, then still parses the re-delivered
 * capture for markers and applies them latest-wins through the same seams a
 * fresh result uses (a marker identical to the leg's credited marker earns
 * nothing; a different credit supersedes it; a BLOCK journals its row), and
 * never blocks.
 * @param capture The review capture (the surface is read from it).
 * @param leg The payload's child leg key (`childKeyOf`), null when unattributable.
 * @param deps The enforcement deps (the telemetry seam).
 * @param state The session state (the credited-leg map is read).
 * @param entry The attributed dispatch entry (agent and candidates), null
 *     when the surface resolved none.
 * @returns The allow verdict, or null when the gate must run.
 */
function refireVerdict(
  capture: ReviewCapture,
  leg: string | null,
  deps: EnforceDeps,
  state: CcSessionState,
  entry: DispatchEntry | null,
): GateVerdict | null {
  if (capture.isStop === true) return null
  if (leg === null) return null
  const credited = state.creditedLegs.get(leg)
  if (credited === undefined) return null
  deps.journalTelemetry({ type: "leg-already-credited", leg })
  refireMarkerEffects(capture, reviewGateSeams(capture, leg, deps, state, entry), credited)
  return ALLOW
}

/**
 * Builds the review gate's seams over the enforcement deps: the credit seam
 * records the leg with the credit (relay-checked on a stop surface), and the
 * BLOCK-verdict seam journals the valid, credit-free verdict row. The plan
 * echo text is computed at review time from the attributed dispatch entry:
 * a plan-reviewer leg re-derives the round's plan text from the entry's
 * resolved plan row name when the dispatch's echo decision resolved one,
 * falling back to the prompt's name candidates otherwise; everything else
 * strips nothing.
 * @param capture The review capture (its `isStop` flag selects the credit arm).
 * @param leg The payload's child leg key (`childKeyOf`), null when unattributable.
 * @param deps The enforcement deps.
 * @param state The session state (rows are pushed).
 * @param entry The attributed dispatch entry, null when the surface resolved
 *     none.
 * @returns The review-gate deps.
 */
function reviewGateSeams(
  capture: ReviewCapture,
  leg: string | null,
  deps: EnforceDeps,
  state: CcSessionState,
  entry: DispatchEntry | null,
): ReviewGateDeps {
  const isStop = capture.isStop === true
  return {
    readFinalAssistantMessage: deps.readFinalAssistantMessage,
    transcriptStat: deps.transcriptStat,
    recordCredit: (kind, marker) => recordCredit(kind, marker, isStop, leg, deps, state),
    recordBlockVerdict: (marker) => {
      state.newRows.push({ type: "verdict", marker, ...(leg === null ? {} : { leg }) })
    },
    journalTelemetry: deps.journalTelemetry,
    planEchoText:
      entry !== null && entry.agent === deps.config.agents.planReviewer
        ? planEchoTextForCandidates(deps, deps.projectDir, echoNamesOf(entry))
        : "",
  }
}
/**
 * Selects the plan names a plan-reviewer leg's echo re-derivation reads the
 * store through: the dispatch's resolved plan row name when the
 * admission-time echo decision resolved one (the round's actual plan
 * identity), else the dispatch prompt's name candidates (a prompt that named
 * a plan without embedding it resolved nothing).
 * @param entry The attributed dispatch entry.
 * @returns The plan names the shared echo reader resolves.
 */
function echoNamesOf(entry: DispatchEntry): string[] {
  return entry.planName !== undefined && entry.planName !== "" ? [entry.planName] : entry.candidates
}

/**
 * The review gate's credit seam: on a stop surface the marker is relay-checked
 * against the session's latest child credit instead of earning credit; on a
 * child surface it records the credit and journals the credit row (carrying
 * the payload's child leg when it names an attributable one, so replay can
 * restore the credited-leg set).
 * @param kind The credit kind ("gate" for a GATE marker, "verdict" for an APPROVE).
 * @param marker The credited marker text.
 * @param isStop True when the capture came from a Stop surface.
 * @param leg The payload's child leg key (`childKeyOf`), null when unattributable.
 * @param deps The enforcement deps (the plan store and replayed candidates
 *     resolve the verdict row's plan binding).
 * @param state The session state (rows are pushed).
 */
/**
 * Records one verdict credit with its plan binding: the binding resolves
 * from the journaled dispatch candidates and issue numbers (falling back to
 * the sole decomposed plan), the credit row carries the bound name and its
 * approval-time content key, and the durable record QUEUES rather than
 * writes: this seam runs inside the cycle's write unit, and the port's
 * failure paths journal through the raw journaler, which would nest a
 * second immediate transaction and roll the whole cycle (the credit row
 * with it) back. The queue drains post-commit. A binding that resolved
 * nothing, or resolved only through the sole-decomposed fallback, journals
 * a `plan-binding` telemetry row naming the reason, so a silent mis-bind is
 * diagnosable (a candidates- or issue-bound approval journals nothing new).
 * @param marker The credited marker text.
 * @param leg The payload's child leg key, null when unattributable.
 * @param deps The enforcement deps (the plan store resolves the binding).
 * @param state The session state (the credit, the row, and the queue).
 */
function recordVerdictCredit(
  marker: string,
  leg: string | null,
  deps: EnforceDeps,
  state: CcSessionState,
): void {
  state.hasPlanVerdict = true
  const bound = boundVerdictApproval(
    state.planReviewCandidates,
    plansCacheFor(deps).get(deps.projectDir),
    state.planReviewIssues,
  )
  state.newRows.push({
    type: "verdict",
    marker,
    plan: bound?.name ?? "",
    ...(bound !== null ? { planKey: bound.key } : {}),
    ...(leg === null ? {} : { leg }),
  })
  if (bound === null || bound.rule === "sole-decomposed") {
    deps.journalTelemetry({
      type: "plan-binding",
      reason: bound?.rule ?? "unbound",
      candidates: state.planReviewCandidates,
      issues: state.planReviewIssues,
      plan: bound?.name ?? "",
    })
  }
  if (bound !== null) state.pendingApprovals.push(bound)
}

function recordCredit(
  kind: "gate" | "verdict",
  marker: string,
  isStop: boolean,
  leg: string | null,
  deps: EnforceDeps,
  state: CcSessionState,
): void {
  if (isStop) {
    recordStopCredit(kind, marker, deps, state)
    return
  }
  if (kind === "verdict") {
    recordVerdictCredit(marker, leg, deps, state)
    return
  }
  state.newRows.push({ type: "gate-credit", marker, ...(leg === null ? {} : { leg }) })
}

/**
 * The stop surface's relay check: a stop-carried `PASS`/`APPROVE` marker
 * earns credit only when it matches the session's latest child-result credit
 * row (same kind, same marker text after `normalizeMarker` strips the
 * decoration prefix). On a match the stop journals the `relayed` telemetry
 * row and appends no state row: the child's own credit row already carries
 * the state, and this cycle's replay has restored it. With no child credit
 * row in the family, or a latest credit whose kind or marker differs, the
 * stop journals the outcome row and earns nothing. The stop itself always
 * allows; this helper only decides what is journaled.
 * @param kind The credit kind the stop capture carried.
 * @param marker The stop capture's marker text.
 * @param deps The enforcement deps (the telemetry seam).
 * @param state The session state (the latest child credit is read).
 */
function recordStopCredit(
  kind: "gate" | "verdict",
  marker: string,
  deps: EnforceDeps,
  state: CcSessionState,
): void {
  const last = state.lastChildCredit
  if (last !== null && matchesCredit(kind, marker, last)) {
    deps.journalTelemetry({ type: "stop-credit-relay", kind, outcome: "relayed" })
    return
  }
  deps.journalTelemetry({
    type: "stop-credit-relay",
    kind,
    outcome: last === null ? "no-child-credit" : "marker-mismatch",
  })
}

/**
 * The admission arm for one session prompt: runs the admission inside a
 * journal-and-allow guard (the backstop behind the admission module's own
 * per-capture guards, because `runHookWithState` has no try/catch of its own
 * and an escaping error would reach `cliVerdict`, which allows but journals
 * nothing). On success the outcome's rows persist and a present context
 * rides the allow verdict.
 * @param payload The host payload (lenient at the wire).
 * @param deps The enforcement deps.
 * @param state The session state (mutated by the admission).
 * @returns The allow verdict, carrying the policy head when injected.
 */
function admitEvent(
  payload: ClaudeCodePayload,
  deps: EnforceDeps,
  state: CcSessionState,
): GateVerdict {
  try {
    const outcome = admitPrompt(payload, state, {
      config: deps.config,
      store: deps.store,
      projectDir: deps.projectDir,
      approvals: deps.approvals,
      journalTelemetry: deps.journalTelemetry,
    })
    state.newRows.push(...outcome.rows)
    return outcome.context === undefined ? ALLOW : { action: "allow", context: outcome.context }
  } catch (e) {
    // The seam here is the cycle's deferred queue (it cannot throw); the
    // guarded flush is where a dead telemetry seam is contained.
    deps.journalTelemetry({ type: "error", error: `claude-code admission: ${String(e)}` })
    return ALLOW
  }
}

/**
 * Journals the dispatch-time attribution record for one before-phase Task
 * dispatch: every dispatch of a configured stage pushes one `dispatch` row,
 * and a dispatch naming no stage pushes nothing. The planner's and the plan
 * reviewer's rows carry the dispatch prompt's plan-name candidates (the
 * reviewer's feed the review-time echo re-derivation; the planner's feed
 * the draft capture). The row is the stop side's only identity signal: a
 * SubagentStop payload names no `subagent_type`; its
 * top-level `agent_type` names the stage on the live host, but the dispatch
 * row keeps attribution working when a payload arrives without one.
 * @param payload The host payload (the dispatch target and prompt are read
 *     from it).
 * @param deps The enforcement deps (the stage-name set and the planner name).
 * @param state The session state (rows are pushed).
 * @param echoPlanName The plan row name the dispatch's admission-time echo
 *     decision resolved, undefined when none resolved (only a plan-reviewer
 *     dispatch can resolve one; the row carries it so the review-time echo
 *     re-derivation keys off the round's plan identity, not a prompt
 *     spelling).
 */
function journalDispatchRow(
  payload: ClaudeCodePayload,
  deps: EnforceDeps,
  state: CcSessionState,
  echoPlanName?: string,
): void {
  const stage = subagentTypeOf(payload, deps.stageNames)
  if (stage === "" || !deps.stageNames.has(stage)) return
  const namesStage =
    stage === deps.config.agents.planner || stage === deps.config.agents.planReviewer
  state.newRows.push({
    type: "dispatch",
    agent: stage,
    ...(namesStage ? { candidates: promptPlanNames(dispatchPromptOf(payload)) } : {}),
    ...(stage === deps.config.agents.planReviewer && echoPlanName
      ? { planName: echoPlanName }
      : {}),
  })
}
/**
 * Reads the plan row name the just-run plan gate's echo decision resolved,
 * if any: the last ingestion the gate queued past `before` (only the
 * plan-reviewer branch queues ingestions, so a non-reviewer dispatch
 * resolves none).
 * @param state The session state (the pending ingestion queue is read).
 * @param before The queue's length before the gate ran.
 * @returns The resolved row name, undefined when the gate queued nothing.
 */
function resolvedEchoPlanName(state: CcSessionState, before: number): string | undefined {
  const pushed = state.pendingPlanIngestions.slice(before)
  return pushed[pushed.length - 1]?.name
}
/**
 * Arms the user plan-review pause at planner-dispatch time: a planner
 * dispatch is the moment a plan-writing round begins. Inert unless
 * `planUserReview` is on; a re-plan re-arms naturally (an already-pending
 * flag journals nothing, mirroring the OpenCode `armPlanReviewBody`).
 * @param payload The host payload (the dispatch target is read from it).
 * @param deps The enforcement deps.
 * @param state The session state (the pause flag is set).
 */
function armPlanReview(payload: ClaudeCodePayload, deps: EnforceDeps, state: CcSessionState): void {
  if (subagentTypeOf(payload, deps.stageNames) !== "planner") return
  if (!deps.config.planUserReview) return
  if (state.planReviewPending) return
  state.planReviewPending = true
  state.newRows.push({ type: "plan-review", action: "pause" })
}

/**
 * Captures the plan-reviewer dispatch's binding candidates at dispatch time:
 * the dispatch prompt's plan names and issue numbers journal as one
 * `plan-target` row, and the verdict capture replays them to bind the
 * approval (the CC mirror of the OpenCode dispatch guard's
 * `planReviewTarget` channel; the issue numbers drive the binding's
 * issue-number precedence rule). Fires on every plan-reviewer dispatch
 * regardless of `planUserReview`; any other target journals nothing, and a
 * promptless dispatch journals an empty candidates row (the legitimate "the
 * prompt named no plan").
 * @param payload The host payload (the dispatch target and prompt are read
 *     from it).
 * @param deps The enforcement deps (the stage-name set).
 * @param state The session state (rows are pushed).
 */
function capturePlanTargets(
  payload: ClaudeCodePayload,
  deps: EnforceDeps,
  state: CcSessionState,
): void {
  if (subagentTypeOf(payload, deps.stageNames) !== "plan-reviewer") return
  const prompt = dispatchPromptOf(payload)
  state.newRows.push({
    type: "plan-target",
    candidates: promptPlanNames(prompt),
    issues: promptIssueNumbers(prompt),
  })
}

/**
 * Decides whether a dispatch target is a counted reviewer: membership in the
 * configured reviewer set (`effectiveReviewerSet`, the same source every
 * OpenCode ensemble surface reads), with the shipped CC reviewer names as
 * the fallback for a config whose effective set is empty.
 * @param deps The enforcement deps (the resolved agents block).
 * @param agent The dispatch target name.
 * @returns True when the dispatch counts toward the ensemble.
 */
function isCountedReviewer(deps: EnforceDeps, agent: string): boolean {
  if (effectiveReviewerSet(deps.config.agents).length === 0) {
    return CC_REVIEWER_AGENTS.has(agent)
  }
  return isReviewerAgent(deps.config.agents, agent)
}

/**
 * Counts one unwaived reviewer dispatch for the ensemble: the counter
 * advances and an `ensemble` row journals the running count. A waived
 * dispatch pushes nothing (waived dispatches never satisfy the ensemble; the
 * waiver row is already the audit record).
 * @param payload The host payload (the dispatch target is read from it).
 * @param deps The enforcement deps (the reviewer-set membership source).
 * @param state The session state (the counter is read and advanced).
 */
function countEnsemble(payload: ClaudeCodePayload, deps: EnforceDeps, state: CcSessionState): void {
  const agent = subagentTypeOf(payload, deps.stageNames)
  if (!isCountedReviewer(deps, agent)) return
  if (ensembleWaived(agent, state)) return
  state.reviewerDispatches += 1
  state.newRows.push({ type: "ensemble", agent, count: state.reviewerDispatches })
}

/**
 * Computes the transcript fingerprint for a payload: the shared fingerprint
 * over the payload's transcript path and its stat, or "" without a path.
 * @param payload The host payload (lenient at the wire).
 * @param deps The enforcement deps.
 * @returns The fingerprint string ("" when the payload has no transcript).
 */
function fingerprintOf(payload: ClaudeCodePayload, deps: EnforceDeps): string {
  const p = payload.transcript_path
  if (typeof p !== "string" || p === "") return ""
  return transcriptFingerprint(p, deps.transcriptStat(p))
}

/**
 * Builds the cycle's deps with telemetry deferred: rows journaled while the
 * state cycle's write unit is open are queued (a journal append inside the
 * unit would nest a second BEGIN IMMEDIATE on the same connection and fail),
 * and `flush` emits them through the real seam after the unit commits or
 * fails. The queue is per enforcement call. The flush is guarded per row:
 * the journal-internal-errors contract never lets a telemetry fault escape
 * enforcement (the production seam's guarded write never throws, but a
 * hostile injected seam can, and the enforcement entry is a try/finally with
 * no catch of its own).
 * @param deps The enforcement deps (the real telemetry seam).
 * @returns The wrapped deps for the cycle body and the flush step.
 */
function deferredCycleTelemetry(deps: EnforceDeps): { deps: EnforceDeps; flush: () => void } {
  const queue: ShimTelemetryRow[] = []
  // The wrapped copy skips the original seam instead of spreading it: a
  // hostile injected seam can throw on property read, and only the guarded
  // flush may ever touch it.
  const wrapped = { journalTelemetry: (row: ShimTelemetryRow) => void queue.push(row) }
  for (const key of Object.keys(deps)) {
    if (key === "journalTelemetry") continue
    ;(wrapped as unknown as Record<string, unknown>)[key] = (
      deps as unknown as Record<string, unknown>
    )[key]
  }
  return {
    deps: wrapped as EnforceDeps,
    flush: () => {
      for (const row of queue) {
        try {
          deps.journalTelemetry(row)
        } catch {
          // The seam is the error reporter; a seam that throws has nowhere
          // safer to report to, so the row's loss stays silent (fail-open).
        }
      }
    },
  }
}

/**
 * Creates the empty session state one enforcement cycle rebuilds and extends:
 * every field starts at its fail-open or neutral default (the allow verdict,
 * no credited legs).
 * @returns The fresh session state.
 */
function freshCcState(): CcSessionState {
  return {
    planReviewPending: false,
    approvedPlan: "",
    approvedPlanKey: "",
    unboundApproval: false,
    hasPlanVerdict: false,
    waiverStages: null,
    policyInjected: false,
    reviewerDispatches: 0,
    planReviewCandidates: [],
    planReviewIssues: [],
    pendingApprovals: [],
    pendingPlanIngestions: [],
    dispatchQueue: [],
    consumedStopLegs: new Set<string>(),
    stopLegEcho: new Map<string, { agent: string; names: string[] }>(),
    pendingDraftPlans: [],
    creditedLegs: new Map(),
    lastChildCredit: null,
    newRows: [],
    verdict: ALLOW,
  }
}

/**
 * Drains the cycle's queued durable approval writes through the port, after
 * the cycle's write unit committed: outside the unit the port's failure-path
 * journals cannot nest a second immediate transaction. A cycle that failed
 * never reaches this drain, so its pending writes drop with its rolled-back
 * rows: nothing is recorded that the journal does not show. Guarded per row
 * (mirroring the deferred-telemetry flush): a port fault journals one error
 * row and never escapes enforcement. Each queued entry carries its own
 * provenance, so a human prompt approval records "human" and a reviewer
 * verdict credit records "reviewer". Each entry the port accepted is
 * drained from the queue (a faulted entry stays queued for the next cycle's
 * retry), and the caller persists the drained state so the queues do not
 * re-flush on every later cycle.
 * @param deps The enforcement deps (the port and the project scope).
 * @param state The session state (the pending queue is read and drained).
 * @returns True when at least one entry was drained.
 */
export function flushPendingApprovals(
  deps: Pick<EnforceDeps, "approvals" | "journalTelemetry" | "projectDir">,
  state: CcAdmissionState,
): boolean {
  let drained = false
  state.pendingApprovals = state.pendingApprovals.filter((p) => {
    try {
      deps.approvals.recordPlanApprovalDurable(p.name, p.key, deps.projectDir, p.provenance)
      drained = true
      return false
    } catch (e) {
      try {
        deps.journalTelemetry({ type: "error", error: `approval flush: ${String(e)}` })
      } catch {
        // The seam is the error reporter; a seam that throws has nowhere
        // safer to report to, so the row's loss stays silent (fail-open).
      }
      return true
    }
  })
  return drained
}

/**
 * Drains the cycle's queued plan ingestion writes through the plan-store
 * port, after the cycle's write unit committed (the same post-commit
 * discipline as {@link flushPendingApprovals}: {@link recordDraftPlan} opens
 * its own immediate transaction and cannot run nested inside the cycle's
 * write unit). A cycle that failed never reaches this drain, so its queued
 * ingestions drop with its rolled-back rows. No mirror: the externally
 * supplied plans these rows carry are not planner deliveries. Guarded per
 * row (mirroring the deferred-telemetry flush): a port fault journals one
 * error row and never escapes enforcement. Each entry the port accepted is
 * drained from the queue (a faulted entry stays queued for the next cycle's
 * retry), and the caller persists the drained state so the queues do not
 * re-flush on every later cycle.
 * @param deps The enforcement deps (the plan-store port and the project scope).
 * @param state The session state (the pending ingestion queue is read and drained).
 * @returns True when at least one entry was drained.
 */
export function flushPendingPlanIngestions(
  deps: EnforceDeps,
  state: Pick<CcSessionState, "pendingPlanIngestions">,
): boolean {
  let drained = false
  state.pendingPlanIngestions = state.pendingPlanIngestions.filter((p) => {
    try {
      recordDraftPlan(plansPort(deps), deps.projectDir, p.name, p.body)
      drained = true
      return false
    } catch (e) {
      try {
        deps.journalTelemetry({ type: "error", error: `plan ingestion flush: ${String(e)}` })
      } catch {
        // The seam is the error reporter; a seam that throws has nowhere
        // safer to report to, so the row's loss stays silent (fail-open).
      }
      return true
    }
  })
  return drained
}

/**
 * Drains the cycle's queued planner draft writes through the plan-store
 * port, after the cycle's write unit committed (the same post-commit
 * discipline as {@link flushPendingApprovals}: inside the unit the port's
 * failure-path journals would nest a second immediate transaction). A cycle
 * that failed never reaches this drain, so its pending drafts drop with its
 * rolled-back rows. Each landed row is mirrored to the repo-local plans
 * directory under the project dir ({@link plansDirFor}); a mirror failure
 * journals its own `plan-mirror` row through the same port and persists a
 * `planner-drop` row, so the parent's next prompt carries the warning (the
 * same latch a dropped draft rides). Guarded per row: a port fault journals
 * one error row and never escapes enforcement.
 * @param deps The enforcement deps (the plan-store port and the project scope).
 * @param state The session state (the pending draft queue is read).
 * @param persistDrop Persists one `planner-drop` row post-commit (the
 *     parent-visible warning latch; see {@link persistPlannerDropRow}).
 */
function flushPendingDraftPlans(
  deps: EnforceDeps,
  state: CcSessionState,
  persistDrop: (reason: string) => void,
): void {
  for (const p of state.pendingDraftPlans) {
    try {
      const recorded = recordDraftPlan(plansPort(deps), deps.projectDir, p.name, p.body)
      // The mirror rides the recorded row: a row that did not land leaves no
      // file behind, so the artifact never claims a store row it lacks.
      if (!recorded) continue
      const mirror = mirrorPlanFile(plansPort(deps), plansDirFor(deps.projectDir), p.name, p.body)
      if (!mirror.written) {
        persistPlannerDrop(deps, persistDrop, `plan mirror failed: ${mirror.error}`)
      }
    } catch (e) {
      try {
        deps.journalTelemetry({ type: "error", error: `planner plan flush: ${String(e)}` })
      } catch {
        // The seam is the error reporter; a seam that throws has nowhere
        // safer to report to, so the row's loss stays silent (fail-open).
      }
    }
  }
}
/**
 * Records one planner-drop warning for a mirror failure: the telemetry row
 * (the diagnosable copy) plus the persisted `planner-drop` row (the
 * parent-visible latch). Guarded: a fault journals and never escapes the
 * flush.
 * @param deps The enforcement deps (the telemetry seam).
 * @param persistDrop The post-commit row persister.
 * @param reason The drop reason.
 */
function persistPlannerDrop(
  deps: EnforceDeps,
  persistDrop: (reason: string) => void,
  reason: string,
): void {
  try {
    deps.journalTelemetry({ type: "error", error: `planner-drop: ${reason}` })
    persistDrop(reason)
  } catch (e) {
    try {
      deps.journalTelemetry({ type: "error", error: `planner-drop persist: ${String(e)}` })
    } catch {
      // The seam is the error reporter; a seam that throws has nowhere
      // safer to report to, so the row's loss stays silent (fail-open).
    }
  }
}
/**
 * Persists one `planner-drop` row through a follow-up state cycle: the
 * post-commit flush runs after the enforcement cycle committed, so a
 * parent-visible warning can only ride its own cycle (the admission replay
 * restores the latch from the row, last-wins). Fail-open: a cycle that
 * cannot run drops the warning; the telemetry row already recorded it.
 * @param payload The host payload (the cycle's identity source).
 * @param deps The enforcement deps (the storage port).
 * @param sessionKey The session family key.
 * @param reason The drop reason.
 */
function persistPlannerDropRow(
  payload: ClaudeCodePayload,
  deps: EnforceDeps,
  sessionKey: string,
  reason: string,
): void {
  runStateCycle(deps.store, sessionKey, cycleOptsOf(payload, deps, sessionKey), () => [
    { type: "planner-drop", reason },
  ])
}
/**
 * Journals the state cycle's overrun: a cycle that could not run within the
 * shim's wall-clock budget (the store's serialization wait gives up under
 * the same ceiling) fails open with this row, carrying the caught error's
 * message so a storage fault is diagnosable. The row keeps its historical
 * name so telemetry consumers see one shape.
 * @param deps The enforcement deps.
 * @param error The error the failed cycle caught, when it caught one.
 */
function journalCycleOverrun(deps: EnforceDeps, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error)
  deps.journalTelemetry({ type: "lock-overrun", budgetMs: deps.lockBudgetMs, error: detail })
}

/**
 * Computes the enforcement cycle's identity options from an advisory
 * pre-cycle load (the cycle re-loads inside its write unit; the race only
 * affects the rare clear/fork epoch bump), stamping the capabilities digest.
 * @param payload The host payload (lenient at the wire).
 * @param deps The enforcement deps.
 * @param sessionKey The payload's session key.
 * @returns The cycle options carrying the identity overrides and digest.
 */
function cycleOptsOf(
  payload: ClaudeCodePayload,
  deps: EnforceDeps,
  sessionKey: string,
): StateCycleOptions {
  const loaded = loadCcState(deps.store, sessionKey)
  const opts = identityCycleOpts(
    loaded.snapshot,
    lifecycleSourceOf(payload),
    fingerprintOf(payload, deps),
  )
  opts.capabilitiesDigest = CC_CAPABILITIES_DIGEST
  return opts
}

/**
 * Runs the state cycle for one payload and session: the read-replay-modify-
 * write unit over the session's family, with the cycle's telemetry deferred
 * and flushed after the unit settles. The caller decides the post-commit
 * tail (the durable-approval flush) from the cycle's result.
 * @param payload The host payload (lenient at the wire).
 * @param event The translated harness event.
 * @param deps The enforcement deps.
 * @param sessionKey The payload's session key.
 * @param state The session state the cycle rebuilds and extends.
 * @returns The cycle result, or null when the cycle could not run (the
 *     caught error, if any, rides along).
 */
function runCcStateCycle(
  payload: ClaudeCodePayload,
  event: HarnessEvent,
  deps: EnforceDeps,
  sessionKey: string,
  state: CcSessionState,
): { result: ReturnType<typeof runStateCycle>; error: unknown } {
  const cycle = deferredCycleTelemetry(deps)
  const opts = cycleOptsOf(payload, deps, sessionKey)
  let cycleError: unknown = null
  const result = runStateCycle(
    deps.store,
    sessionKey,
    opts,
    (ctx: CycleContext) => cycleApply(ctx, payload, event, cycle.deps, state),
    CC_SINK_BOUNDS,
    (error: unknown) => {
      cycleError = error
    },
    deps.queueAnchorRefs,
    deps.config.tamperEvidence.epochEntries,
  )
  cycle.flush()
  return { result, error: cycleError }
}

/**
 * Enforces one translated payload behind the state cycle: replays the
 * session's journal family into state, runs the profile gate, persists the
 * earned rows, and returns the verdict. The identity options are computed
 * from an advisory pre-cycle load (the cycle re-loads inside its write unit;
 * the race only affects the rare clear/fork epoch bump). Fail-open: no
 * session key or a cycle that cannot run allows. On a committed cycle the
 * post-commit tail flushes the queued plan ingestion writes, then the queued
 * durable approval writes, then the queued planner draft writes; a failed
 * cycle drops them all with its rolled-back rows.
 * @param payload The host payload (lenient at the wire).
 * @param event The translated harness event.
 * @param deps The enforcement deps.
 * @returns The enforcement verdict.
 */
function enforceWithState(
  payload: ClaudeCodePayload,
  event: HarnessEvent,
  deps: EnforceDeps,
): GateVerdict {
  const sessionKey = deriveSessionKey(payload)
  if (sessionKey === null) return ALLOW
  const state = freshCcState()
  const { result, error } = runCcStateCycle(payload, event, deps, sessionKey, state)
  if (result === null) {
    journalCycleOverrun(deps, error)
    return ALLOW
  }
  const drainedIngestions = flushPendingPlanIngestions(deps, state)
  const drainedApprovals = flushPendingApprovals(deps, state)
  if (drainedIngestions || drainedApprovals) {
    persistDrainedSnapshot(deps, sessionKey, state, result)
  }
  flushPendingDraftPlans(deps, state, (reason) =>
    persistPlannerDropRow(payload, deps, sessionKey, reason),
  )
  return state.verdict
}
/**
 * Persists the post-flush session state as the family's newest snapshot, so
 * the queues a successful flush just drained leave the persisted state too:
 * without this the snapshot the cycle wrote still carries the queues and
 * every later cycle re-flushes them. The header is the cycle's own snapshot
 * header with the drained serialization in place of its state: the replay
 * cursor stays where the cycle left it, so the next cycle still replays the
 * cycle's rows (the replay restores state the live event deliberately leaves
 * to the row, such as the last child credit). At-least-once recovery is
 * untouched: a crash before this snapshot lands leaves the older snapshot's
 * queues in place and the idempotent flush retries them. Fail-open: a fault
 * journals one error row.
 * @param deps The enforcement deps (the port, the config cadence, the
 *     anchor fan-out, the telemetry seam).
 * @param sessionKey The session family key.
 * @param state The drained session state to serialize.
 * @param prior The cycle result whose snapshot header the drained snapshot
 *     stamps forward.
 */
function persistDrainedSnapshot(
  deps: EnforceDeps,
  sessionKey: string,
  state: CcSessionState,
  prior: StateCycleResult,
): void {
  try {
    const refs: AnchorRef[] = []
    deps.store.withImmediateWrite((tx) => {
      const header: CcSnapshotHeader = {
        ...prior.snapshot,
        state: serializeCcState(state),
      }
      refs.push(
        ...appendCcRows(
          tx,
          sessionKey,
          [ccSnapshotEntry(header)],
          deps.config.tamperEvidence.epochEntries,
        ).refs,
      )
    })
    if (refs.length > 0) deps.queueAnchorRefs?.(refs)
  } catch (e) {
    try {
      deps.journalTelemetry({ type: "error", error: `drained snapshot: ${String(e)}` })
    } catch {
      // The seam is the error reporter; a seam that throws has nowhere
      // safer to report to, so the row's loss stays silent (fail-open).
    }
  }
}

/**
 * The cycle's modify step, run inside the cycle's write unit: replays the rows into
 * session state, runs the profile gate, and returns the rows the gate
 * earned for persistence.
 * @param ctx The cycle context (snapshot, replayed rows, allocator).
 * @param payload The host payload (lenient at the wire).
 * @param event The translated harness event.
 * @param deps The enforcement deps.
 * @param state The session state being rebuilt and extended.
 * @returns The new rows to append.
 */
/**
 * Seeds the cycle's state and replays the family's rows into it: the shared
 * modify-step prologue of every state-backed surface (the enforcement cycle
 * and the SessionStart identity bump alike).
 * @param ctx The cycle context (snapshot, replayed rows, allocator).
 * @param deps The enforcement deps.
 * @param state The session state being rebuilt and extended.
 */
function seedAndReplay(ctx: CycleContext, deps: EnforceDeps, state: CcSessionState): void {
  // The replay-cursor path seeds the state from the snapshot's serialized
  // state, so only the suffix rows replay; the full-family fold starts from
  // the fresh defaults and replays everything.
  if (ctx.seedState !== undefined) Object.assign(state, ctx.seedState)
  ctx.serializeState = () => serializeCcState(state)
  for (const row of ctx.rows) replayRow(row, deps, state)
}
/**
 * The cycle's modify step, run inside the cycle's write unit: replays the rows into
 * session state, runs the profile gate, and returns the rows the gate
 * earned for persistence.
 * @param ctx The cycle context (snapshot, replayed rows, allocator).
 * @param payload The host payload (lenient at the wire).
 * @param event The translated harness event.
 * @param deps The enforcement deps.
 * @param state The session state being rebuilt and extended.
 * @returns The new rows to append.
 */
function cycleApply(
  ctx: CycleContext,
  payload: ClaudeCodePayload,
  event: HarnessEvent,
  deps: EnforceDeps,
  state: CcSessionState,
): CcRow[] {
  seedAndReplay(ctx, deps, state)
  state.verdict = enforceEvent(event, payload, deps, state)
  return state.newRows
}
/**
 * The enforcement entry: the agent-type short-circuit first (before any
 * state load), then translation, then the state-backed profile gates. An
 * unrecognized surface journals and allows (the shim's fail-open contract).
 * The token-usage transcript harvest runs in the `finally`, after the
 * enforcement body, so it captures usage on every path the entry takes
 * (the short-circuit allow and a deliberate block included); being
 * internally fail-open, it can neither throw nor mask the verdict.
 * @param payload The host payload (lenient at the wire).
 * @param deps The enforcement deps.
 * @returns The enforcement verdict.
 */
export function runHookWithState(payload: ClaudeCodePayload, deps: EnforceDeps): GateVerdict {
  try {
    return enforceHook(payload, deps)
  } finally {
    harvestTokenUsage(payload, deps)
  }
}

/**
 * The SessionStart surface: a lifecycle source (`clear`, and `fork` when a
 * host delivers it — Claude Code's documented SessionStart sources are
 * `startup`, `resume`, `clear`, and `compact`, so the fork half of the
 * identity boundary stays reachable only if a host ever ships the source)
 * bumps the identity epoch through one state cycle. The cycle replays the
 * family's rows into a fresh state exactly as the full-family fold would, so
 * the snapshot it persists (epoch bumped, serialized state, replay cursor)
 * restores the same state the fallback fold would rebuild. Any other source
 * (`startup`, `resume`, `compact`, absent) is a no-op allow: the epoch is
 * the identity boundary's only SessionStart concern. Fail-open: a cycle
 * that cannot run leaves the epoch unchanged and still allows.
 * @param payload The host payload (lenient at the wire).
 * @param deps The enforcement deps.
 * @returns The allow verdict.
 */
function sessionStartSurface(payload: ClaudeCodePayload, deps: EnforceDeps): GateVerdict {
  const sessionKey = deriveSessionKey(payload)
  const source = lifecycleSourceOf(payload)
  if (sessionKey === null || source === null) return ALLOW
  const loaded = loadCcState(deps.store, sessionKey)
  const opts = identityCycleOpts(loaded.snapshot, source, fingerprintOf(payload, deps))
  opts.capabilitiesDigest = CC_CAPABILITIES_DIGEST
  const state = freshCcState()
  runStateCycle(
    deps.store,
    sessionKey,
    opts,
    (ctx: CycleContext) => {
      seedAndReplay(ctx, deps, state)
      return []
    },
    CC_SINK_BOUNDS,
    undefined,
    deps.queueAnchorRefs,
    deps.config.tamperEvidence.epochEntries,
  )
  return ALLOW
}

/**
 * The enforcement body {@link runHookWithState} wraps: short-circuit,
 * translation, then either the tool-loop arm followed by the Bash-run
 * evidence arm (a PostToolUse payload: the tool-loop arm may block; the
 * evidence arm is state-free observation, no write transaction, and never
 * the review gate a SubagentStop's tool-after envelope would reach) or the
 * state-backed profile gates.
 * @param payload The host payload (lenient at the wire).
 * @param deps The enforcement deps.
 * @returns The enforcement verdict.
 */
function enforceHook(payload: ClaudeCodePayload, deps: EnforceDeps): GateVerdict {
  const surface = typeof payload.hook_event_name === "string" ? payload.hook_event_name : ""
  if (surface === "SessionEnd") {
    runSessionEndSweep({
      store: deps.store,
      retention: deps.config.journal.retention,
      journalTelemetry: deps.journalTelemetry,
      queueAnchorRefs: deps.queueAnchorRefs,
    })
    return ALLOW
  }
  if (surface === "SessionStart") return sessionStartSurface(payload, deps)
  const shorted = shortCircuit(payload, deps)
  if (shorted !== null) return shorted
  const event = translatePayload(payload)
  if (event === null) {
    deps.journalTelemetry({
      type: "error",
      error: `claude-code shim: unrecognized hook_event_name ${JSON.stringify(payload.hook_event_name)}`,
    })
    return ALLOW
  }
  if (
    event.kind === "tool" &&
    event.phase === "after" &&
    payload.hook_event_name === "PostToolUse"
  ) {
    const loop = observeToolLoop(payload, deps)
    if (loop.action !== "allow") return loop
    return observeBashRun(payload, deps)
  }
  return enforceWithState(payload, event, deps)
}

/**
 * Reads a transcript file's contents for the final-assistant-message parser:
 * an unreadable file is the caller's null path.
 * @param transcriptPath The transcript file path.
 * @returns The file contents, or null when unreadable.
 */
export function readTranscript(transcriptPath: string): string | null {
  try {
    return fs.readFileSync(transcriptPath, "utf8")
  } catch {
    return null
  }
}

/**
 * Stats a transcript file for the fingerprint: size and mtime, or null when
 * the file is unreadable.
 * @param transcriptPath The transcript file path.
 * @returns The stat, or null.
 */
export function statTranscript(transcriptPath: string): TranscriptStat | null {
  try {
    const s = fs.statSync(transcriptPath)
    return { size: s.size, mtimeMs: s.mtimeMs }
  } catch {
    return null
  }
}
