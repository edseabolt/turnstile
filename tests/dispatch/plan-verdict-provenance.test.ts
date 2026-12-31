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
function stateOver(opts: {
  binding: { name: string; key: string } | null
  rows: ApprovalRow[]
  textBinding?: { name: string; key: string } | null
}): {
  st: PlanVerdictState
  s: GateState
  writes: DurableCall[]
  journaled: Record<string, unknown>[]
  armed: string[]
} {
  const writes: DurableCall[] = []
  const journaled: Record<string, unknown>[] = []
  const armed: string[] = []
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
      plansRowSet: (_projectDir: string) => "plan-a.md:key-a",
      // The fake honors the text argument: a non-empty dispatch text binds
      // the issue-number match (the verdict paths' precedence rule), an
      // empty one resolves nothing, so a test can pin that the raw text
      // reaches the binding resolution.
      planApprovalBinding: (_projectDir: string, _candidates: string[], text?: string) =>
        text === undefined || text === "" ? opts.binding : (opts.textBinding ?? opts.binding),
    } as unknown as Gates,
    planReviewTarget: new Map([["p1", ["plan-a.md"]]]),
    planReviewPrompt: new Map(),
    resolveProjectDir: async (_sid: string) => "/p",
    clearIntentNudge: () => {},
    clearPlanNameAsk: () => {},
    resetTaskScope: () => {},
    planReviewAsk: false,
    armPlanReviewAsk: () => {},
    armPlanNameAsk: (sid: string) => armed.push(sid),
  }
  return { st, s, writes, journaled, armed }
}

/** A draft plan row with the identity fields filled in. The text carries a
 * `## Decomposition` marker: the sole-row fallback binds only a decomposed
 * row, so a marker-less fixture would be refused and change what these
 * tests assert. */
function planRow(name: string, key: string): ApprovalRow {
  return {
    harness: "test",
    project: "scope",
    key,
    name,
    scheme: "draft",
    updatedAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    plan: "# plan\n\n## Decomposition\n\n- step one\n",
    provenance: null,
    names: [],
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

test("a mixed store binds the approval to the sole decomposed plan row", async () => {
  // A marker-less garbage row does not make the store ambiguous: the
  // fallback filters it out, so one decomposed row plus any number of
  // garbage rows binds the approval to the decomposed plan.
  const { st, writes, journaled } = stateOver({
    binding: null,
    rows: [
      { ...planRow("garbage.md", "k-garbage"), plan: "# plan, no decomposition" },
      planRow("real.md", "k-real"),
    ],
  })
  const surfaces = createPlanVerdict(st)
  await surfaces.journalPlanApproval("p1", "c1", "APPROVE", "VERDICT: APPROVE", "reviewer", "m")
  assert.deepEqual(writes, [
    { name: "real.md", key: "k-real", projectDir: "/p", provenance: "reviewer" },
  ])
  assert.deepEqual(
    journaled.filter((r) => r.type === "plan-binding"),
    [
      {
        type: "plan-binding",
        sessionID: "p1",
        reason: "sole-row-fallback",
        candidates: ["plan-a.md"],
        plan: "real.md",
      },
    ],
  )
})

test("a marker-less sole plan row is refused by the fallback and stays unbound", async () => {
  // The sole-row fallback binds only a decomposed row: a lone garbage row
  // (no `## Decomposition` marker) must leave the approval unbound, journal
  // the `unbound` reason, and record no durable approval.
  const { st, writes, journaled } = stateOver({
    binding: null,
    rows: [{ ...planRow("solo.md", "k-solo"), plan: "# plan, no decomposition" }],
  })
  const surfaces = createPlanVerdict(st)
  await surfaces.journalPlanApproval("p1", "c1", "APPROVE", "VERDICT: APPROVE", "reviewer", "m")
  assert.deepEqual(writes, [])
  assert.deepEqual(
    journaled.filter((r) => r.type === "plan-binding"),
    [
      {
        type: "plan-binding",
        sessionID: "p1",
        reason: "unbound",
        candidates: ["plan-a.md"],
        plan: "",
      },
    ],
  )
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

test("a verdict APPROVE threads the dispatch text into the binding resolution", async () => {
  // The divergence pin: the verdict path passes the raw dispatch text, so a
  // unique issue-number match can bind over an explicit unrelated .md
  // mention (the fake resolves the issue match only when text arrives).
  const { st, writes } = stateOver({
    binding: null,
    rows: [],
    textBinding: { name: "issue-545-work.md", key: "k-545" },
  })
  st.planReviewPrompt.set("p1", "review for #545, see unrelated.md")
  const surfaces = createPlanVerdict(st)
  await surfaces.journalPlanApproval("p1", "c1", "APPROVE", "VERDICT: APPROVE", "reviewer", "m")
  assert.deepEqual(writes, [
    { name: "issue-545-work.md", key: "k-545", projectDir: "/p", provenance: "reviewer" },
  ])
})

test("a fallback-bound APPROVE journals plan-binding after the plan entry", async () => {
  const { st, journaled } = stateOver({ binding: null, rows: [planRow("solo.md", "k-solo")] })
  const surfaces = createPlanVerdict(st)
  await surfaces.journalPlanApproval("p1", "c1", "APPROVE", "VERDICT: APPROVE", "reviewer", "m")
  assert.equal(journaled.length, 2)
  assert.equal(journaled[0]!.type, "plan")
  assert.deepEqual(journaled[1], {
    type: "plan-binding",
    sessionID: "p1",
    reason: "sole-row-fallback",
    candidates: ["plan-a.md"],
    plan: "solo.md",
  })
})

test("an unbound APPROVE with no candidates journals unbound-no-candidates", async () => {
  const { st, journaled } = stateOver({ binding: null, rows: [] })
  st.planReviewTarget.set("p1", [])
  const surfaces = createPlanVerdict(st)
  await surfaces.journalPlanApproval("p1", "c1", "APPROVE", "VERDICT: APPROVE", "reviewer", "m")
  const binding = journaled.find((r) => r.type === "plan-binding")
  assert.deepEqual(binding, {
    type: "plan-binding",
    sessionID: "p1",
    reason: "unbound-no-candidates",
    candidates: [],
    plan: "",
  })
})

test("a candidates-bound APPROVE journals no plan-binding row", async () => {
  const { st, journaled } = stateOver({ binding: { name: "plan-a.md", key: "k-a" }, rows: [] })
  const surfaces = createPlanVerdict(st)
  await surfaces.journalPlanApproval("p1", "c1", "APPROVE", "VERDICT: APPROVE", "reviewer", "m")
  assert.deepEqual(
    journaled.filter((r) => r.type === "plan-binding"),
    [],
  )
})

test("a BLOCK verdict journals no plan-binding row", async () => {
  const { st, journaled } = stateOver({ binding: null, rows: [] })
  const surfaces = createPlanVerdict(st)
  await surfaces.journalPlanApproval("p1", "c1", "BLOCK", "VERDICT: BLOCK", "reviewer", "m")
  assert.deepEqual(
    journaled.filter((r) => r.type === "plan-binding"),
    [],
  )
})

test("the human arm journals plan-binding only when it binds nothing", () => {
  // Bound: no plan-binding row. Unbound: one row, after nothing else (the
  // human arm's plan entry journals at its capture site, after this call).
  const bound = stateOver({ binding: { name: "plan-a.md", key: "k-a" }, rows: [] })
  const boundSurfaces = createPlanVerdict(bound.st)
  boundSurfaces.applyApprovalBinding("p1", "/p", ["plan-a.md"], true)
  assert.deepEqual(
    bound.journaled.filter((r) => r.type === "plan-binding"),
    [],
  )
  const unbound = stateOver({ binding: null, rows: [] })
  const unboundSurfaces = createPlanVerdict(unbound.st)
  const s = unboundSurfaces.applyApprovalBinding("p1", "/p", ["plan-a.md"], true)
  assert.equal(s.approvedPlan, "")
  assert.deepEqual(unbound.journaled, [
    {
      type: "plan-binding",
      sessionID: "p1",
      reason: "unbound",
      candidates: ["plan-a.md"],
      plan: "",
    },
  ])
})

test("an unbound reviewer APPROVE arms the plan-name ask; a bound one does not", async () => {
  // Unbound (zero rows, no fallback): the ask arms for both unbound reasons.
  const unbound = stateOver({ binding: null, rows: [] })
  const unboundSurfaces = createPlanVerdict(unbound.st)
  await unboundSurfaces.journalPlanApproval(
    "p1",
    "c1",
    "APPROVE",
    "VERDICT: APPROVE",
    "reviewer",
    "m",
  )
  assert.deepEqual(unbound.armed, ["p1"])
  const noCandidates = stateOver({ binding: null, rows: [] })
  noCandidates.st.planReviewTarget.set("p1", [])
  const noCandidatesSurfaces = createPlanVerdict(noCandidates.st)
  await noCandidatesSurfaces.journalPlanApproval(
    "p1",
    "c1",
    "APPROVE",
    "VERDICT: APPROVE",
    "reviewer",
    "m",
  )
  assert.deepEqual(noCandidates.armed, ["p1"])
  // A bound APPROVE never arms the ask.
  const bound = stateOver({ binding: { name: "plan-a.md", key: "k-a" }, rows: [] })
  const boundSurfaces = createPlanVerdict(bound.st)
  await boundSurfaces.journalPlanApproval(
    "p1",
    "c1",
    "APPROVE",
    "VERDICT: APPROVE",
    "reviewer",
    "m",
  )
  assert.deepEqual(bound.armed, [])
  // A sole-row-fallback bound APPROVE never arms the ask either.
  const fallback = stateOver({ binding: null, rows: [planRow("solo.md", "k-solo")] })
  const fallbackSurfaces = createPlanVerdict(fallback.st)
  await fallbackSurfaces.journalPlanApproval(
    "p1",
    "c1",
    "APPROVE",
    "VERDICT: APPROVE",
    "reviewer",
    "m",
  )
  assert.deepEqual(fallback.armed, [])
  // A BLOCK verdict never arms the ask.
  const blocked = stateOver({ binding: null, rows: [] })
  const blockedSurfaces = createPlanVerdict(blocked.st)
  await blockedSurfaces.journalPlanApproval("p1", "c1", "BLOCK", "VERDICT: BLOCK", "reviewer", "m")
  assert.deepEqual(blocked.armed, [])
})
test("a plan-name ask arm failure is journaled and never thrown", async () => {
  // Fail-open: a throwing arm leaves the verdict path intact, journaling
  // the error row instead.
  const { st, journaled } = stateOver({ binding: null, rows: [] })
  ;(st as unknown as Record<string, unknown>).armPlanNameAsk = () => {
    throw new Error("arm blew up")
  }
  const surfaces = createPlanVerdict(st)
  await surfaces.journalPlanApproval("p1", "c1", "APPROVE", "VERDICT: APPROVE", "reviewer", "m")
  const error = journaled.find((r) => r.type === "error")
  assert.ok(error)
  assert.match(String(error!.error), /plan-name ask arm failed: Error: arm blew up/)
})
