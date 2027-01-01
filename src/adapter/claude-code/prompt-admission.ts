/**
 * @fileoverview Claude Code prompt admission: the capture sequence for one
 * user-authored prompt on the UserPromptSubmit surface, mirroring the
 * OpenCode admission semantics (`src/dispatch/prompt-admission.ts`) without
 * coupling to the OpenCode ledger. The captures, in order: the once-per-
 * session policy-injection decision, the human plan approval
 * (`PLAN APPROVED:`), the waiver (`USER WAIVER:`), and the user plan-review
 * accept/reject literals (last-wins, acting only while the pause is
 * pending). Every capture is strict `indexOf` on the prompt text, guarded,
 * and never blocks: a coercion that throws journals an `error` telemetry row
 * and is swallowed (fail-open). The journal row shapes deliberately mirror
 * the OpenCode journal entries of the same names (minus `sessionID`, since
 * the CC sink is per-session), so the audit trail reads the same on both
 * hosts.
 */

import type { PromptHookProperties } from "../../util/types.ts"
import type { TurnstileConfig } from "../../util/types.ts"
import type { JournalStore } from "../../journal/store.ts"
import { promptTextOf } from "../../hooks/delivery.ts"
import { parseWaiverScope } from "../../markers/markers.ts"
import {
  issuePlanMatches,
  promptIssueNumbers,
  promptPlanNames,
  referencedPlans,
} from "../../gates/plan-gate-status.ts"
import type { PlansScan } from "../../gates/plans-store.ts"
import { missingDraftTarget, scanWithDraftRows } from "../../gates/plans-store.ts"
import { ccPolicyHeadFor, plannerDropNudge } from "../../policy/policy.ts"
import { plansCacheFor, plansPort, soleDecomposedPlan, type CcApprovalStore } from "./profile.ts"
import { CONFIGURED_AGENT_NAMES, type ClaudeCodePayload } from "./shim.ts"
import type { CcRow } from "./state-cycle.ts"
import type { ShimTelemetryRow } from "./shim.ts"

/**
 * The session-state slice admission reads and mutates (owned by enforce.ts's
 * cycle and rebuilt by its replay).
 */
export interface CcAdmissionState {
  /** True while the user plan-review pause is pending. */
  planReviewPending: boolean
  /** The approved plan file name ("" when nothing is approved). */
  approvedPlan: string
  /**
   * The approved plan's spec-region content key at approval time ("" when
   * the approval is unbound or the row is a legacy shape with no journaled
   * key); replayed from the approval row's `planKey` and cleared with the
   * approval on a task-scope retirement.
   */
  approvedPlanKey: string
  /** True while the session has seen an approval literal that bound to no plan. */
  unboundApproval: boolean
  /** True while the session holds a credited plan-reviewer verdict approval. */
  hasPlanVerdict: boolean
  /**
   * Live waiver scope: `[]` = unscoped (covers every stage), `null` = no
   * live waiver.
   */
  waiverStages: string[] | null
  /** True once the policy head has been injected this session. */
  policyInjected: boolean
  /**
   * The pending planner-drop warning (the reason the planner recorder gave),
   * replayed last-wins from the `planner-drop` rows and cleared (to "") by
   * the admission's one-shot consumption; "" and undefined both read as no
   * pending warning.
   */
  plannerDropPending?: string
  /** The unwaived reviewer dispatch count so far (the ensemble counter). */
  reviewerDispatches: number
  /**
   * The plan names the newest plan-reviewer dispatch prompt mentioned
   * (replayed last-wins from the `plan-target` rows); the verdict capture's
   * binding candidates, cleared with the task scope on a reject.
   */
  planReviewCandidates: string[]
  /**
   * The issue numbers the newest plan-reviewer dispatch prompt named
   * (replayed last-wins from the `plan-target` rows, alongside
   * `planReviewCandidates`); the verdict binding's issue-number precedence
   * input, cleared with the task scope on a reject.
   */
  planReviewIssues: string[]
  /**
   * The durable approval writes this cycle earned, queued for the post-commit
   * flush (the port's failure paths journal through the raw journaler, which
   * cannot run inside the cycle's write unit).
   */
  pendingApprovals: { name: string; key: string; provenance: "human" | "reviewer" }[]
  /**
   * The externally supplied plan ingestions this cycle decided, queued for the
   * post-commit flush (recordDraftPlan opens its own immediate transaction and
   * cannot run nested inside the cycle's write unit).
   */
  pendingPlanIngestions: { name: string; body: string }[]
  /**
   * The round's plan echo text (the decided plan-reviewer echo target's
   * body), sanitized against at review time; "" when nothing is echoed.
   * Cleared when the pending ingestions flush so a later round without a
   * plan echo is not sanitized against a stale plan.
   */
  planEchoText: string
}

/** The outcome of one admission: rows to persist and optional injected context. */
export interface AdmissionOutcome {
  /** The sink rows the captures earned, in capture order. */
  rows: CcRow[]
  /**
   * The context to inject via `additionalContext`: the once-per-session
   * policy head, plus the unbound-approval notice when this prompt's
   * approval literal bound to nothing.
   */
  context?: string
}

/** The deps admission reads. All injected so the module stays host-free. */
export interface AdmissionDeps {
  /** The resolved layered config (the markers, switches, and agent names). */
  config: TurnstileConfig
  /** The journal database's storage port (the plan-store writes). */
  store: JournalStore
  /** The absolute project directory the durable approval scope is keyed under. */
  projectDir: string
  /** The durable plan-approval port (the bound approval's record queues against it). */
  approvals: CcApprovalStore
  /** Appends one telemetry row to the family-wide telemetry sink. */
  journalTelemetry(row: ShimTelemetryRow): void
}

/**
 * The agent names a waiver scope parses against: the configured agent names
 * when the config carries any (the same source the OpenCode admission parses
 * against), else the shipped pipeline names for a config whose agent map is
 * empty. `parseWaiverScope` skips non-string entries, so the array-valued
 * `bareOutput`/`reviewerSet` fields contribute nothing.
 * @param config The resolved config.
 * @returns The agent names for scope parsing.
 */
function agentNamesOf(config: TurnstileConfig): readonly unknown[] {
  const names = Object.values(config.agents)
  return names.length > 0 ? names : [...CONFIGURED_AGENT_NAMES]
}

/**
 * Resolves the plan name a human approval binds, by the first rule that
 * resolves: the prompt's `*.md` mentions resolved against the current
 * plan-store scan (a unique existing mention binds), else the issue number
 * the literal names when exactly one decomposed plan's filename carries it,
 * else the sole decomposed plan. Zero or multiple candidates at every rule
 * yield "", so the approval stays unnamed and the plan gate stays red
 * rather than guessing.
 * @param text The prompt text scanned for candidates.
 * @param scan The current plan-store scan the caller fetched.
 * @returns The bound plan name, or "" when nothing binds.
 */
function boundPlanName(text: string, scan: PlansScan): string {
  const hits = referencedPlans(text, scan)
  if (hits.length === 1) return hits[0]!
  const issueHits = issuePlanMatches(text, scan)
  if (issueHits.length === 1) return issueHits[0]!
  return soleDecomposedPlan(scan)
}

/**
 * The policy-injection capture: on the session's first admitted prompt the
 * shared policy head becomes the injected context, the latch sets, and a
 * `policy` row journals the injection. A composition failure journals and
 * degrades to no context (fail-open).
 * @param state The session state (the latch is read and set).
 * @param deps The admission deps.
 * @param rows The outcome's row list (the policy row is appended).
 * @returns The policy head text, or undefined when latched or failed.
 */
function injectPolicyBody(
  state: CcAdmissionState,
  deps: AdmissionDeps,
  rows: CcRow[],
): string | undefined {
  if (state.policyInjected) return undefined
  try {
    const head = ccPolicyHeadFor(deps.config)
    state.policyInjected = true
    rows.push({ type: "policy", injected: true })
    return head
  } catch (e) {
    deps.journalTelemetry({ type: "error", error: `policy injection: ${String(e)}` })
    return undefined
  }
}

/**
 * Builds the additionalContext notice for an approval literal that bound
 * to no plan: it names the re-statement shape and the plan files the
 * literal could have named (the decomposed ones, or every stored plan
 * when the store holds no decomposed row).
 * @param deps The admission deps (the plan store and the marker).
 * @param scan The plan-store scan the caller already fetched.
 * @returns The notice text.
 */
function unboundApprovalNotice(deps: AdmissionDeps, scan: PlansScan): string {
  const marker = deps.config.approvalMarker
  const decomposed = scan.decomp.size > 0
  const names = [...(decomposed ? scan.decomp : new Set(scan.names))].sort()
  if (names.length === 0) {
    return (
      `Turnstile: the approval marker in this prompt (${marker}) did not bind to any ` +
      `plan, and no decomposed plan exists in the turnstile plan store. Re-state the ` +
      `approval naming the plan once it is written.`
    )
  }
  const label = decomposed ? "Decomposed plans" : "Plans"
  return (
    `Turnstile: the approval marker in this prompt (${marker}) did not bind to any ` +
    `plan, so the plan gate stays red. Re-state the approval naming the plan, for ` +
    `example: ${marker} ${names[0]}. ${label} in the turnstile plan store: ` +
    `${names.join(", ")}.`
  )
}

/**
 * Records a bound human approval into the session state and the outcome's
 * rows: the approved plan (with its approval-time content key) sets, the
 * unbound flag clears, the APPROVE row journals the key, and the durable
 * record queues for the post-commit flush. The port is not called in-unit,
 * so its failure paths cannot nest a second immediate transaction. The
 * bound plan is a scan member, so its key exists.
 * @param plan The bound plan file name.
 * @param state The session state (the approval and the queue are mutated).
 * @param rows The outcome's row list (the approval row is appended).
 * @param scan The plan-store scan the binding resolved against.
 */
function recordBoundApproval(
  plan: string,
  state: CcAdmissionState,
  rows: CcRow[],
  scan: PlansScan,
): void {
  state.approvedPlan = plan
  // The key rides the state beside the name, so a same-cycle gate read
  // never compares a stale key against the new name.
  const key = scan.fileKeys.get(plan)!
  state.approvedPlanKey = key
  state.unboundApproval = false
  rows.push({
    type: "plan",
    result: "APPROVE",
    plan,
    planKey: key,
    source: "session-prompt",
  })
  state.pendingApprovals.push({ name: plan, key, provenance: "human" })
}

/**
 * Decides the prompt's raw plan-name candidates against the plan store and
 * queues the missing rows for the post-commit flush: a plan supplied outside
 * the planner (named and carried by the approval prompt itself) lands in the
 * store by flush time, and the caller overlays its binding scan with the
 * queued drafts. A name with an existing row is left untouched, and a name
 * whose text carries no plan-shaped body queues nothing. Read-only here: the
 * write cannot run inside the cycle's write unit.
 * @param deps The admission deps (the plan-store port binds from them).
 * @param state The session state (the queue is appended).
 * @param names The raw plan names the prompt mentions.
 * @param text The prompt text the plans are carried in.
 * @returns The queued drafts (also appended to the state's queue).
 */
function queueApprovalIngestions(
  deps: AdmissionDeps,
  state: CcAdmissionState,
  names: string[],
  text: string,
): { name: string; body: string }[] {
  const queued: { name: string; body: string }[] = []
  for (const name of names) {
    const decision = missingDraftTarget(plansPort(deps), deps.projectDir, name, text)
    if (decision !== null && decision.status === "record") {
      const target = { name: decision.name, body: decision.body }
      state.pendingPlanIngestions.push(target)
      queued.push(target)
    }
  }
  return queued
}

/**
 * The human plan-approval capture: on the approval marker the prompt's raw
 * plan-name candidates are ingested first (a plan supplied outside the
 * planner is queued for the post-commit flush and the binding scan is
 * overlaid with it), then the plan name binds into
 * the session state and an APPROVE row journals. A prompt
 * binding nothing (zero or multiple candidates at every binding rule)
 * records the unbound-approval flag, journals the row with `plan: ""` plus
 * a `plan-binding` telemetry row naming why nothing bound, and returns the
 * additionalContext notice naming the re-statement shape: the
 * capture is recorded, the plan gate stays red, and any prior binding stays
 * live (the same no-op-for-scope rule as the OpenCode admission). A
 * coercion that throws journals and is swallowed.
 * @param text The prompt text.
 * @param state The session state (the approved plan and the unbound flag
 *     are set).
 * @param deps The admission deps.
 * @param rows The outcome's row list (the approval row is appended).
 * @returns The unbound-approval notice, or undefined when nothing is due.
 */
function captureApprovalBody(
  text: string,
  state: CcAdmissionState,
  deps: AdmissionDeps,
  rows: CcRow[],
): string | undefined {
  try {
    if (text.indexOf(deps.config.approvalMarker) === -1) return undefined
    const names = [...new Set(promptPlanNames(text))]
    // Pre-bind ingestion from the RAW prompt names (unfiltered by the scan):
    // a plan supplied outside the planner (named and carried by the approval
    // prompt itself) is queued for the post-commit flush (the plan store's
    // write cannot run nested inside the cycle's write unit), and the binding
    // scan below is overlaid with the queued drafts so the approval still
    // binds on the first statement. A name with an existing row is left
    // untouched.
    const ingested = queueApprovalIngestions(deps, state, names, text)
    const scan = scanWithDraftRows(plansCacheFor(deps).get(deps.projectDir), ingested)
    const plan = boundPlanName(text, scan)
    if (plan !== "") {
      recordBoundApproval(plan, state, rows, scan)
      return undefined
    }
    state.unboundApproval = true
    rows.push({ type: "plan", result: "APPROVE", plan: "", source: "session-prompt" })
    deps.journalTelemetry({
      type: "plan-binding",
      reason: names.length === 0 ? "unbound-no-candidates" : "unbound",
      candidates: names,
      issues: promptIssueNumbers(text),
      plan: "",
    })
    return unboundApprovalNotice(deps, scan)
  } catch (e) {
    deps.journalTelemetry({ type: "error", error: `approval capture: ${String(e)}` })
    return undefined
  }
}

/**
 * The waiver capture: on the waiver marker the scope parses from the
 * marker-onward window against the configured agent names and lands in the
 * session state; a `waiver` row journals the parsed stages. A coercion that
 * throws journals and is swallowed.
 * @param text The prompt text.
 * @param state The session state (the waiver scope is set).
 * @param deps The admission deps.
 * @param rows The outcome's row list (the waiver row is appended).
 */
function captureWaiverBody(
  text: string,
  state: CcAdmissionState,
  deps: AdmissionDeps,
  rows: CcRow[],
): void {
  try {
    const at = text.indexOf(deps.config.waiverMarker)
    if (at === -1) return
    const stages = parseWaiverScope(text.slice(at), agentNamesOf(deps.config))
    state.waiverStages = stages
    rows.push({ type: "waiver", stages })
  } catch (e) {
    deps.journalTelemetry({ type: "error", error: `waiver capture: ${String(e)}` })
  }
}

/**
 * The user plan-review capture: inert unless `planUserReview` is on. When
 * both literals appear the later-occurring one wins (the OpenCode last-wins
 * rule). An accept or reject acts only while the pause is pending: a prompt
 * can never forge credit when nothing is pending, so markers with nothing
 * pending return no row. Accept clears the pause; reject also retires the
 * task scope: the approved plan clears, the plan-verdict credit clears (a
 * rejected task cannot keep its approval), the policy-injection latch clears
 * (the next task's first prompt re-injects the head), and the ensemble
 * counter resets (the OpenCode retired-task re-arm analog).
 * @param text The prompt text.
 * @param state The session state (the pause flag and task scope are mutated).
 * @param deps The admission deps.
 * @param rows The outcome's row list (the accept/reject row is appended).
 */
function capturePlanReviewBody(
  text: string,
  state: CcAdmissionState,
  deps: AdmissionDeps,
  rows: CcRow[],
): void {
  try {
    if (!deps.config.planUserReview) return
    const atAccept = text.indexOf(deps.config.planReviewAcceptMarker)
    const atReject = text.indexOf(deps.config.planReviewRejectMarker)
    if (atAccept === -1 && atReject === -1) return
    const accept = atAccept !== -1 && (atReject === -1 || atAccept > atReject)
    if (!state.planReviewPending) return
    state.planReviewPending = false
    if (accept) {
      rows.push({ type: "plan-review", action: "accept" })
      return
    }
    state.approvedPlan = ""
    state.approvedPlanKey = ""
    state.hasPlanVerdict = false
    state.planReviewCandidates = []
    state.planReviewIssues = []
    state.policyInjected = false
    state.reviewerDispatches = 0
    state.unboundApproval = false
    rows.push({ type: "plan-review", action: "reject" })
  } catch (e) {
    deps.journalTelemetry({ type: "error", error: `plan-review capture: ${String(e)}` })
  }
}

/**
 * Admits one user-authored prompt: resolves the prompt text (an
 * unresolvable text journals one `error` telemetry row and captures
 * nothing), then runs the captures in the OpenCode order: policy injection
 * first (so the head lands on the prompt that starts the task), then the
 * approval, waiver, and plan-review captures. Never blocks and never throws
 * at the caller's capture level; the enforcement wiring carries the backstop
 * guard.
 * @param payload The host payload (lenient at the wire).
 * @param state The session state (read and mutated by the captures).
 * @param deps The admission deps.
 * @returns The rows to persist and the optional injected context.
 */
export function admitPrompt(
  payload: ClaudeCodePayload,
  state: CcAdmissionState,
  deps: AdmissionDeps,
): AdmissionOutcome {
  const text = promptTextOf(payload as PromptHookProperties)
  if (text === "") {
    deps.journalTelemetry({
      type: "error",
      error: "claude-code admission: neither prompt text key (text|prompt) is a string",
    })
    return { rows: [] }
  }
  const rows: CcRow[] = []
  const head = injectPolicyBody(state, deps, rows)
  const notice = captureApprovalBody(text, state, deps, rows)
  captureWaiverBody(text, state, deps, rows)
  capturePlanReviewBody(text, state, deps, rows)
  const drop = consumePlannerDropBody(state, rows)
  const parts = [head, notice, drop].filter((s) => s !== undefined)
  const context = parts.length > 0 ? parts.join("\n\n") : undefined
  return context === undefined ? { rows } : { rows, context }
}
/**
 * Consumes the session's pending planner-drop warning one-shot: a non-empty
 * latch yields the shared warning prose (`plannerDropNudge`, the single
 * prose source both hosts inject) and queues the clear row, so the replay
 * marks the warning delivered exactly once. An empty or unset latch yields
 * undefined and queues nothing.
 * @param state The session state (the latch is read and cleared).
 * @param rows The admission's row list (the clear row is appended).
 * @returns The warning text, or undefined when nothing is pending.
 */
function consumePlannerDropBody(state: CcAdmissionState, rows: CcRow[]): string | undefined {
  const reason = state.plannerDropPending
  state.plannerDropPending = ""
  if (reason === undefined || reason === "") return undefined
  rows.push({ type: "planner-drop", reason: "" })
  return plannerDropNudge(reason)
}

/**
 * Decides whether a live waiver covers a reviewer dispatch for the ensemble
 * counter: `null` scope means no live waiver (never waived); a live waiver
 * covers the name when it is unscoped (`[]`, every stage) or names the agent.
 * @param agent The reviewer agent name.
 * @param state The session state (the waiver scope is read).
 * @returns True when the dispatch is waived.
 */
export function ensembleWaived(agent: string, state: CcAdmissionState): boolean {
  if (state.waiverStages === null) return false
  return state.waiverStages.length === 0 || state.waiverStages.includes(agent)
}
