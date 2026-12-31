/**
 * @fileoverview Plan-verdict stamping against an unreadable plan store:
 * an APPROVE whose `plansSignature` fails open to null stamps the empty
 * signature (unknown) and journals the legacy-shaped entry with no
 * `plansSig` field, so replay re-validates the approval on the next
 * enforcing dispatch instead of trusting an unstampable approval.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { createPlanVerdict, type PlanVerdictState } from "../../src/dispatch/plan-verdict.ts"
import type { GateState } from "../../src/util/types.ts"
import type { Gates } from "../../src/gates/gates.ts"
import type { GateLedger } from "../../src/state/ledger.ts"
import type { Journaler } from "../../src/journal/journal.ts"

/** Builds the plan-verdict state over fakes: the gate service reports an
 *  unreadable plan store (null signature, no binding). */
function stateOverUnreadableStore(): {
  st: PlanVerdictState
  s: GateState
  journaled: Record<string, unknown>[]
} {
  const journaled: Record<string, unknown>[] = []
  const s = {
    plansSignature: "unset",
    approvedPlan: "unset",
    approvedPlanKey: "unset",
    activePlan: "",
    taskComplete: false,
    hasPlanVerdict: false,
    taskFingerprint: "",
  } as unknown as GateState
  const st: PlanVerdictState = {
    journaler: {
      journal: (row: Record<string, unknown>) => journaled.push(row),
      traceEvent: () => {},
    } as unknown as Journaler,
    ledger: { state: (_sid: string) => s } as unknown as GateLedger,
    gates: {
      plansSignature: (_projectDir: string) => null,
      plansRowSet: (_projectDir: string) => "",
      planApprovalBinding: (_projectDir: string, _candidates: string[]) => null,
    } as unknown as Gates,
    planReviewTarget: new Map([["p1", ["plan-a.md"]]]),
    planReviewPrompt: new Map(),
    resolveProjectDir: async (_sid: string) => "/p",
    clearIntentNudge: () => {},
    clearPlanNameAsk: () => {},
    resetTaskScope: () => {},
    planReviewAsk: false,
    armPlanReviewAsk: () => {},
    armPlanNameAsk: () => {},
  }
  return { st, s, journaled }
}

/** An APPROVE over an unreadable store stamps "" and journals no plansSig. */
test("an APPROVE against an unreadable plan store stamps the empty signature", async () => {
  const { st, s, journaled } = stateOverUnreadableStore()
  const surfaces = createPlanVerdict(st)
  await surfaces.journalPlanApproval("p1", "c1", "APPROVE", "VERDICT: APPROVE", "reviewer", "m")
  assert.equal(s.plansSignature, "")
  assert.equal(s.approvalRowSet, "", "an unreadable store leaves the row set empty")
  assert.equal("plansSig" in journaled[0]!, false)
  assert.equal("plansRows" in journaled[0]!, false)
  assert.equal(journaled[0]!.type, "plan")
})
/** Builds the plan-verdict state over a readable-store fake: the signature
 *  and row set are injectable strings, the binding resolves nothing (the
 *  unbound shape). */
function stateOverReadableStore(): {
  st: PlanVerdictState
  s: GateState
  journaled: Record<string, unknown>[]
} {
  const journaled: Record<string, unknown>[] = []
  const s = {
    plansSignature: "unset",
    approvalRowSet: "unset",
    approvedPlan: "unset",
    approvedPlanKey: "unset",
    activePlan: "",
    taskComplete: false,
    hasPlanVerdict: false,
    taskFingerprint: "",
  } as unknown as GateState
  const st: PlanVerdictState = {
    journaler: {
      journal: (row: Record<string, unknown>) => journaled.push(row),
      traceEvent: () => {},
    } as unknown as Journaler,
    ledger: { state: (_sid: string) => s } as unknown as GateLedger,
    gates: {
      plansSignature: (_projectDir: string) => "plan-a.md:key-a",
      plansRowSet: (_projectDir: string) => "plan-a.md:key-a",
      planApprovalBinding: (_projectDir: string, _candidates: string[]) => null,
    } as unknown as Gates,
    planReviewTarget: new Map([["p1", ["plan-a.md"]]]),
    planReviewPrompt: new Map(),
    resolveProjectDir: async (_sid: string) => "/p",
    clearIntentNudge: () => {},
    clearPlanNameAsk: () => {},
    resetTaskScope: () => {},
    planReviewAsk: false,
    armPlanReviewAsk: () => {},
    armPlanNameAsk: () => {},
  }
  return { st, s, journaled }
}
/** An unbound APPROVE over a readable store stamps the row set and journals
 *  it as the entry's `plansRows` field, so replay restores the scoped stamp. */
test("an unbound APPROVE journals plansRows and stamps approvalRowSet", async () => {
  const { st, s, journaled } = stateOverReadableStore()
  const surfaces = createPlanVerdict(st)
  await surfaces.journalPlanApproval("p1", "c1", "APPROVE", "VERDICT: APPROVE", "reviewer", "m")
  assert.equal(s.approvalRowSet, "plan-a.md:key-a")
  assert.equal(journaled[0]!.plansRows, "plan-a.md:key-a")
})
/** A BLOCK verdict clears the row set alongside the other stamp identity. */
test("a BLOCK verdict clears approvalRowSet", async () => {
  const { st, s } = stateOverReadableStore()
  s.approvalRowSet = "plan-a.md:key-a"
  const surfaces = createPlanVerdict(st)
  await surfaces.journalPlanApproval("p1", "c1", "BLOCK", "VERDICT: BLOCK", "reviewer", "m")
  assert.equal(s.approvalRowSet, "")
})
