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
import { promptTextOf } from "../../hooks/delivery.ts"
import { parseWaiverScope } from "../../markers/markers.ts"
import { promptPlanNames } from "../../gates/plan-gate-status.ts"
import { ccPolicyHeadFor } from "../../policy/policy.ts"
import { soleDecomposedPlan, plansScan } from "./profile.ts"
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
  /** True while the session holds a credited plan-reviewer verdict approval. */
  hasPlanVerdict: boolean
  /**
   * Live waiver scope: `[]` = unscoped (covers every stage), `null` = no
   * live waiver.
   */
  waiverStages: string[] | null
  /** True once the policy head has been injected this session. */
  policyInjected: boolean
  /** The unwaived reviewer dispatch count so far (the ensemble counter). */
  reviewerDispatches: number
}

/** The outcome of one admission: rows to persist and optional injected context. */
export interface AdmissionOutcome {
  /** The sink rows the captures earned, in capture order. */
  rows: CcRow[]
  /**
   * The policy head to inject via `additionalContext`, present only on the
   * prompt that fires the once-per-session injection.
   */
  context?: string
}

/** The deps admission reads. All injected so the module stays host-free. */
export interface AdmissionDeps {
  /** The resolved layered config (the markers, switches, and agent names). */
  config: TurnstileConfig
  /** The absolute plans directory the approval binding resolves against. */
  plansDir: string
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
 * Resolves the plan name a human approval binds: the prompt's `*.md`
 * candidates intersected with the current plans-dir scan; exactly one
 * distinct existing candidate binds it, else the sole decomposed plan binds
 * (zero or multiple decomposed plans yield "", so the approval stays unnamed
 * and the plan gate stays red rather than guessing).
 * @param text The prompt text scanned for candidates.
 * @param plansDir The plans directory to resolve against.
 * @returns The bound plan name, or "" when nothing binds.
 */
function boundPlanName(text: string, plansDir: string): string {
  const scan = plansScan.get(plansDir)
  const hits = [...new Set(promptPlanNames(text))].filter((n) => scan.names.includes(n))
  return hits.length === 1 ? hits[0]! : soleDecomposedPlan(plansDir)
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
 * The human plan-approval capture: on the approval marker the plan name
 * binds into the session state and an APPROVE row journals. A prompt binding
 * nothing (zero or multiple decomposed plans, no unique existing mention)
 * mutates nothing and still journals the row with `plan: ""`: the capture is
 * recorded, the plan gate stays red, and any prior binding stays live (the
 * same no-op-for-scope rule as the OpenCode admission). A coercion that
 * throws journals and is swallowed.
 * @param text The prompt text.
 * @param state The session state (the approved plan is set).
 * @param deps The admission deps.
 * @param rows The outcome's row list (the approval row is appended).
 */
function captureApprovalBody(
  text: string,
  state: CcAdmissionState,
  deps: AdmissionDeps,
  rows: CcRow[],
): void {
  try {
    if (text.indexOf(deps.config.approvalMarker) === -1) return
    const plan = boundPlanName(text, deps.plansDir)
    if (plan !== "") state.approvedPlan = plan
    rows.push({ type: "plan", result: "APPROVE", plan, source: "session-prompt" })
  } catch (e) {
    deps.journalTelemetry({ type: "error", error: `approval capture: ${String(e)}` })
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
    state.hasPlanVerdict = false
    state.policyInjected = false
    state.reviewerDispatches = 0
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
  const context = injectPolicyBody(state, deps, rows)
  captureApprovalBody(text, state, deps, rows)
  captureWaiverBody(text, state, deps, rows)
  capturePlanReviewBody(text, state, deps, rows)
  return context === undefined ? { rows } : { rows, context }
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
