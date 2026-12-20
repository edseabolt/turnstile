/**
 * @fileoverview Plan-approval provenance tests: a reviewer APPROVE records
 * its durable plan approval with `provenance: "reviewer"`, an unbound
 * reviewer APPROVE falls back to the project's sole plan row (the
 * issue-597 case: zero rows no-op, multiple rows stay unbound), and the
 * human arm records `provenance: "human"`.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { createPlanVerdict, type PlanVerdictState } from "../../src/dispatch/plan-verdict.ts"
import type { GateState } from "../../src/util/types.ts"
import type { Gates } from "../../src/gates/gates.ts"
import type { GateLedger } from "../../src/state/ledger.ts"
import type { Journaler } from "../../src/journal/journal.ts"
import type { ApprovalRow } from "../../src/journal/store.ts"

/** A durable-approval write captured by the fake ledger. */
interface DurableCall {
  name: string
  key: string
  projectDir: string
  provenance: "human" | "reviewer"
}

/**
 * Builds the plan-verdict state over fakes: the gate service's binding and
 * the plan store's rows are injectable per test, and the ledger captures
 * the durable-approval writes.
 * @param opts The binding result and the project's plan rows.
 * @returns The state plus the captured writes.
 */
function stateOver(opts: { binding: { name: string; key: string } | null; rows: ApprovalRow[] }): {
  st: PlanVerdictState
  s: GateState
  writes: DurableCall[]
} {
  const writes: DurableCall[] = []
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
      journal: () => {},
      traceEvent: () => {},
      harness: "test",
      store: { approvalsForProject: () => opts.rows },
    } as unknown as Journaler,
    ledger: {
      state: (_sid: string) => s,
      recordPlanApprovalDurable: (
        name: string,
        key: string,
        projectDir: string,
        provenance?: "human" | "reviewer",
      ) => writes.push({ name, key, projectDir, provenance: provenance! }),
    } as unknown as GateLedger,
    gates: {
      plansSignature: (_projectDir: string) => "sig",
      planApprovalBinding: (_projectDir: string, _candidates: string[]) => opts.binding,
    } as unknown as Gates,
    planReviewTarget: new Map([["p1", ["plan-a.md"]]]),
    planReviewPrompt: new Map(),
    resolveProjectDir: async (_sid: string) => "/p",
    clearIntentNudge: () => {},
    resetTaskScope: () => {},
    planReviewAsk: false,
    armPlanReviewAsk: () => {},
  }
  return { st, s, writes }
}

/** A draft plan row with the identity fields filled in. */
function planRow(name: string, key: string): ApprovalRow {
  return {
    harness: "test",
    project: "scope",
    key,
    name,
    scheme: "draft",
    updatedAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    plan: "# plan",
    provenance: null,
  }
}

test("a bound reviewer APPROVE records the durable approval with reviewer provenance", async () => {
  const { st, writes } = stateOver({ binding: { name: "plan-a.md", key: "k-a" }, rows: [] })
  const surfaces = createPlanVerdict(st)
  await surfaces.journalPlanApproval("p1", "c1", "APPROVE", "VERDICT: APPROVE", "reviewer", "m")
  assert.deepEqual(writes, [
    { name: "plan-a.md", key: "k-a", projectDir: "/p", provenance: "reviewer" },
  ])
})

test("an unbound reviewer APPROVE falls back to the project's sole plan row", async () => {
  const { st, writes } = stateOver({
    binding: null,
    rows: [planRow("solo.md", "k-solo")],
  })
  const surfaces = createPlanVerdict(st)
  await surfaces.journalPlanApproval("p1", "c1", "APPROVE", "VERDICT: APPROVE", "reviewer", "m")
  assert.deepEqual(writes, [
    { name: "solo.md", key: "k-solo", projectDir: "/p", provenance: "reviewer" },
  ])
})

test("an unbound reviewer APPROVE with zero plan rows records nothing", async () => {
  const { st, writes } = stateOver({ binding: null, rows: [] })
  const surfaces = createPlanVerdict(st)
  await surfaces.journalPlanApproval("p1", "c1", "APPROVE", "VERDICT: APPROVE", "reviewer", "m")
  assert.deepEqual(writes, [])
})

test("an unbound reviewer APPROVE with multiple plan rows records nothing", async () => {
  const { st, writes } = stateOver({
    binding: null,
    rows: [planRow("a.md", "k-a"), planRow("b.md", "k-b")],
  })
  const surfaces = createPlanVerdict(st)
  await surfaces.journalPlanApproval("p1", "c1", "APPROVE", "VERDICT: APPROVE", "reviewer", "m")
  assert.deepEqual(writes, [])
})

test("the human arm records the durable approval with human provenance", () => {
  const { st, s, writes } = stateOver({ binding: { name: "plan-a.md", key: "k-a" }, rows: [] })
  s.approvedPlan = "plan-a.md"
  s.approvedPlanKey = "k-a"
  const surfaces = createPlanVerdict(st)
  surfaces.recordDurablePlanApproval(s, "/p", "human")
  assert.deepEqual(writes, [
    { name: "plan-a.md", key: "k-a", projectDir: "/p", provenance: "human" },
  ])
})

test("the human arm never takes the sole-plan-row fallback", () => {
  // An unbound human approval with exactly one plan row must bind nothing
  // and record nothing: the fallback is reviewer-only, so a dropped human
  // ternary would bind the human approval to the row and this stays red.
  const { st, writes } = stateOver({ binding: null, rows: [planRow("solo.md", "k-solo")] })
  const surfaces = createPlanVerdict(st)
  const s = surfaces.applyApprovalBinding("p1", "/p", ["solo.md"], true)
  assert.equal(s.approvedPlan, "")
  assert.equal(s.approvedPlanKey, "")
  assert.deepEqual(writes, [])
})
