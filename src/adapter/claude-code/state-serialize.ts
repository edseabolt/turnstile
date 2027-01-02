/**
 * @fileoverview Serialization for the Claude Code session state: the
 * plain-data state one enforcement cycle rebuilds rides in the family's
 * `cc-snapshot` row so the next cycle can replay only the rows appended
 * since (the replay cursor's suffix) instead of the full family. Maps and
 * Sets cross the payload as entry arrays; the per-cycle fields
 * (`pendingDraftPlans`, `newRows`, `verdict`) stay out: every cycle
 * re-initializes them. Deserialization is strict: any shape problem yields
 * `null` and the caller falls back to the full-family fold, so a corrupt
 * snapshot can never restore a half-valid state.
 */

import type { CcAdmissionState } from "./prompt-admission.ts"

/** One attribution-queue entry: the dispatched stage and its plan-name candidates. */
export interface DispatchEntry {
  /** The dispatched stage's name ("" when the row restored none). */
  agent: string
  /** The dispatch prompt's plan-name candidates ([] when it named none). */
  candidates: string[]
  /** The echo decision's resolved plan row name, absent when none resolved. */
  planName?: string
}

/** The credit kind a credited leg or child-credit row carries. */
type CreditKind = "gate" | "verdict"

/**
 * The session-state slice that persists across cycles: the admission state
 * plus the replay-built collections. `CcSessionState` (enforce.ts) extends
 * this with the per-cycle fields the snapshot never carries.
 */
export interface CcPersistedState extends CcAdmissionState {
  /** The child transcript paths whose captures already earned credit. */
  creditedLegs: Map<string, { kind: CreditKind; marker: string }>
  /** The newest child-result credit row's kind and marker; null when none. */
  lastChildCredit: { kind: CreditKind; marker: string } | null
  /** The attribution queue: one entry per journaled `dispatch` row, oldest first. */
  dispatchQueue: DispatchEntry[]
  /** The child transcript paths a stop surface has already been seen for. */
  consumedStopLegs: Set<string>
  /** The recorded identity of each delivered plan-reviewer stop leg. */
  stopLegEcho: Map<string, { agent: string; names: string[] }>
}

/**
 * Serializes the persisted-state slice of one session state to the snapshot
 * payload's `state` string. Maps and Sets become entry arrays; the per-cycle
 * fields are read from nothing and so never appear.
 * @param state The session state to serialize.
 * @returns The canonical JSON string.
 */
export function serializeCcState(state: CcPersistedState): string {
  return JSON.stringify({
    planReviewPending: state.planReviewPending,
    approvedPlan: state.approvedPlan,
    approvedPlanKey: state.approvedPlanKey,
    unboundApproval: state.unboundApproval,
    hasPlanVerdict: state.hasPlanVerdict,
    waiverStages: state.waiverStages,
    policyInjected: state.policyInjected,
    plannerDropPending: state.plannerDropPending,
    reviewerDispatches: state.reviewerDispatches,
    planReviewCandidates: state.planReviewCandidates,
    planReviewIssues: state.planReviewIssues,
    pendingApprovals: state.pendingApprovals,
    pendingPlanIngestions: state.pendingPlanIngestions,
    creditedLegs: [...state.creditedLegs],
    lastChildCredit: state.lastChildCredit,
    dispatchQueue: state.dispatchQueue,
    consumedStopLegs: [...state.consumedStopLegs],
    stopLegEcho: [...state.stopLegEcho],
  })
}

/**
 * Validates a value as a JSON array of strings.
 * @param v The value to validate.
 * @returns True when the value is an array of strings.
 */
function isStringArray(v: unknown): boolean {
  return Array.isArray(v) && v.every((item) => typeof item === "string")
}

/**
 * Validates a value as a JSON array of objects with only string fields.
 * @param v The value to validate.
 * @param keys The field names every entry must carry as strings.
 * @returns True when the value matches the shape.
 */
function isStringRecordArray(v: unknown, keys: readonly string[]): boolean {
  return (
    Array.isArray(v) &&
    v.every(
      (item) =>
        item !== null &&
        typeof item === "object" &&
        keys.every((k) => typeof (item as Record<string, unknown>)[k] === "string"),
    )
  )
}

/**
 * Validates a value as a credited-legs entry array (`[leg, {kind, marker}]`
 * pairs).
 * @param v The value to validate.
 * @returns True when the value matches the shape.
 */
function isCreditedLegs(v: unknown): boolean {
  return (
    Array.isArray(v) &&
    v.every((entry) => {
      if (!Array.isArray(entry) || entry.length !== 2) return false
      const [leg, credit] = entry as [unknown, unknown]
      return (
        typeof leg === "string" &&
        credit !== null &&
        typeof credit === "object" &&
        ((credit as Record<string, unknown>).kind === "gate" ||
          (credit as Record<string, unknown>).kind === "verdict") &&
        typeof (credit as Record<string, unknown>).marker === "string"
      )
    })
  )
}

/**
 * Validates a value as a stop-leg echo entry array (`[leg, {agent, names}]`
 * pairs).
 * @param v The value to validate.
 * @returns True when the value matches the shape.
 */
function isStopLegEcho(v: unknown): boolean {
  return (
    Array.isArray(v) &&
    v.every((entry) => {
      if (!Array.isArray(entry) || entry.length !== 2) return false
      const [leg, echo] = entry as [unknown, unknown]
      return (
        typeof leg === "string" &&
        echo !== null &&
        typeof echo === "object" &&
        typeof (echo as Record<string, unknown>).agent === "string" &&
        isStringArray((echo as Record<string, unknown>).names)
      )
    })
  )
}

/**
 * Validates a value as a dispatch-queue entry array. Each entry carries a
 * string `agent`, a string-array `candidates`, and an optional string
 * `planName`.
 * @param v The value to validate.
 * @returns True when the value matches the shape.
 */
function isDispatchQueue(v: unknown): boolean {
  return (
    Array.isArray(v) &&
    v.every((item) => {
      if (item === null || typeof item !== "object") return false
      const e = item as Record<string, unknown>
      return (
        typeof e.agent === "string" &&
        isStringArray(e.candidates) &&
        (e.planName === undefined || typeof e.planName === "string")
      )
    })
  )
}

/**
 * Validates a value as the last child credit (`{kind, marker}` or null).
 * @param v The value to validate.
 * @returns True when the value matches the shape.
 */
function isLastChildCredit(v: unknown): boolean {
  if (v === null) return true
  return (
    typeof v === "object" &&
    v !== null &&
    ((v as Record<string, unknown>).kind === "gate" ||
      (v as Record<string, unknown>).kind === "verdict") &&
    typeof (v as Record<string, unknown>).marker === "string"
  )
}

/**
 * Validates the scalar admission fields of a parsed state payload.
 * @param s The parsed payload object.
 * @returns True when every scalar field carries the right type.
 */
function scalarsOk(s: Record<string, unknown>): boolean {
  return (
    typeof s.planReviewPending === "boolean" &&
    typeof s.approvedPlan === "string" &&
    typeof s.approvedPlanKey === "string" &&
    typeof s.unboundApproval === "boolean" &&
    typeof s.hasPlanVerdict === "boolean" &&
    typeof s.policyInjected === "boolean" &&
    typeof s.reviewerDispatches === "number" &&
    (s.plannerDropPending === undefined || typeof s.plannerDropPending === "string") &&
    (s.waiverStages === null || isStringArray(s.waiverStages))
  )
}

/**
 * Validates the collection fields of a parsed state payload.
 * @param s The parsed payload object.
 * @returns True when every collection field carries the right shape.
 */
function collectionsOk(s: Record<string, unknown>): boolean {
  return (
    isStringArray(s.planReviewCandidates) &&
    isStringArray(s.planReviewIssues) &&
    isStringRecordArray(s.pendingApprovals, ["name", "key", "provenance"]) &&
    isStringRecordArray(s.pendingPlanIngestions, ["name", "body"]) &&
    isCreditedLegs(s.creditedLegs) &&
    isLastChildCredit(s.lastChildCredit) &&
    isDispatchQueue(s.dispatchQueue) &&
    isStringArray(s.consumedStopLegs) &&
    isStopLegEcho(s.stopLegEcho)
  )
}

/**
 * Builds the restored state from a validated payload object: the scalars
 * pass through and the entry arrays reconstruct as Maps and Sets.
 * @param s The validated payload object.
 * @returns The restored state.
 */
function restoredStateOf(s: Record<string, unknown>): CcPersistedState {
  return {
    planReviewPending: s.planReviewPending as boolean,
    approvedPlan: s.approvedPlan as string,
    approvedPlanKey: s.approvedPlanKey as string,
    unboundApproval: s.unboundApproval as boolean,
    hasPlanVerdict: s.hasPlanVerdict as boolean,
    waiverStages: s.waiverStages as string[] | null,
    policyInjected: s.policyInjected as boolean,
    plannerDropPending: s.plannerDropPending as string | undefined,
    reviewerDispatches: s.reviewerDispatches as number,
    planReviewCandidates: s.planReviewCandidates as string[],
    planReviewIssues: s.planReviewIssues as string[],
    pendingApprovals: s.pendingApprovals as CcPersistedState["pendingApprovals"],
    pendingPlanIngestions: s.pendingPlanIngestions as CcPersistedState["pendingPlanIngestions"],
    creditedLegs: new Map(s.creditedLegs as CcPersistedState["creditedLegs"]),
    lastChildCredit: s.lastChildCredit as CcPersistedState["lastChildCredit"],
    dispatchQueue: s.dispatchQueue as DispatchEntry[],
    consumedStopLegs: new Set(s.consumedStopLegs as string[]),
    stopLegEcho: new Map(s.stopLegEcho as CcPersistedState["stopLegEcho"]),
  }
}

/**
 * Deserializes a snapshot payload's `state` string back into the persisted
 * state, reconstructing the Maps and Sets. Strict: any shape problem yields
 * `null` so the caller falls back to the full-family fold.
 * @param json The serialized state string.
 * @returns The restored state, or `null` when the payload is not a valid
 *     serialized state.
 */
export function deserializeCcState(json: string): CcPersistedState | null {
  let v: unknown
  try {
    v = JSON.parse(json)
  } catch {
    return null
  }
  if (v === null || typeof v !== "object") return null
  const s = v as Record<string, unknown>
  if (!scalarsOk(s) || !collectionsOk(s)) return null
  return restoredStateOf(s)
}
