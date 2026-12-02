/**
 * @fileoverview Reviewer-credit grounding predicate. Correlates a reviewer
 * APPROVE against the task's journaled verification facts (a prior
 * `GATE: PASS`, evidence-tracker hits, dispatch records, touched change-set
 * paths) and decides whether the verdict counts as credit. Pure decision:
 * the caller reads ledger/tracker state, journals the outcome, and owns the
 * fail-open try/catch.
 */

import type { TurnstileConfig } from "../util/types.ts"

/** The journaled facts a reviewer APPROVE is correlated against. */
export interface ReviewCreditHits {
  /** Journaled `GATE: PASS` for the parent in the task window. */
  gatePass: boolean
  /** Evidence-tracker hit for the parent in the task window. */
  evidence: boolean
  /** The parent has at least one recorded reviewer dispatch (informational). */
  dispatch: boolean
  /** Touched change-set paths in the task window (informational count). */
  touchedFiles: number
}

/** The grounding decision for one reviewer APPROVE. */
export interface ReviewCreditDecision {
  /** Whether the verdict counts as credit. */
  grounded: boolean
  /** The facts observed for the correlation. */
  hits: ReviewCreditHits
}

/** The observed facts the caller reads from ledger and tracker state. */
export interface ReviewCreditFacts {
  hasGatePass: boolean
  evidenceHit: boolean
  hasDispatchRecord: boolean
  touchedFileCount: number
  evidenceMode: TurnstileConfig["gateEvidence"]
}

/**
 * Decides whether a reviewer APPROVE is grounded in journaled verification
 * facts. With `gateEvidence:"off"` grounding is skipped (the mode disables
 * evidence correlation, so credit behaves as before). Otherwise a prior
 * `GATE: PASS` or a live evidence-tracker hit grounds the verdict; dispatch
 * records and touched paths are informational only and never ground alone
 * (a waiver-opened reviewer dispatch must not self-ground).
 * @param facts The observed gate/evidence/dispatch facts and the mode.
 * @returns The grounding decision with all observed hits.
 */
export function correlateReviewCredit(facts: ReviewCreditFacts): ReviewCreditDecision {
  const hits: ReviewCreditHits = {
    gatePass: facts.hasGatePass,
    evidence: facts.evidenceHit,
    dispatch: facts.hasDispatchRecord,
    touchedFiles: facts.touchedFileCount,
  }
  if (facts.evidenceMode === "off") return { grounded: true, hits }
  return { grounded: facts.hasGatePass || facts.evidenceHit, hits }
}
