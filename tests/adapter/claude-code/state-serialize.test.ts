/**
 * @fileoverview Tests for the Claude Code session-state serialization: the
 * round trip (Maps and Sets cross the payload as entry arrays and come back
 * as collections), the per-cycle fields staying out of the payload, and the
 * strict deserializer (any shape problem yields `null`, so the caller falls
 * back to the full-family fold).
 */

import assert from "node:assert/strict"
import { describe, test } from "node:test"

import {
  deserializeCcState,
  serializeCcState,
  type CcPersistedState,
} from "../../../src/adapter/claude-code/state-serialize.ts"

/** Builds a fully-populated persisted state with non-default collections. */
function fullState(): CcPersistedState {
  return {
    planReviewPending: true,
    approvedPlan: "p.md",
    approvedPlanKey: "key-1",
    unboundApproval: true,
    hasPlanVerdict: true,
    waiverStages: ["reviewer"],
    policyInjected: true,
    plannerDropPending: "drop-1",
    reviewerDispatches: 2,
    planReviewCandidates: ["a.md"],
    planReviewIssues: ["iss-1"],
    pendingApprovals: [{ name: "a.md", key: "k", provenance: "human" }],
    pendingPlanIngestions: [{ name: "b.md", body: "## Decomposition\n" }],
    creditedLegs: new Map([["leg-1", { kind: "gate", marker: "GATE: PASS" }]]),
    lastChildCredit: { kind: "verdict", marker: "VERDICT: APPROVE" },
    dispatchQueue: [{ agent: "plan-reviewer", candidates: ["a.md"], planName: "a.md" }],
    consumedStopLegs: new Set(["leg-2"]),
    stopLegEcho: new Map([["leg-3", { agent: "plan-reviewer", names: ["a.md"] }]]),
  }
}

/** Builds a minimal valid serialized-state JSON string with the given overrides. */
function payloadOf(overrides: Record<string, unknown>): string {
  const base: Record<string, unknown> = {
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
    creditedLegs: [],
    lastChildCredit: null,
    dispatchQueue: [],
    consumedStopLegs: [],
    stopLegEcho: [],
  }
  return JSON.stringify({ ...base, ...overrides })
}

describe("cc state serialization", () => {
  test("a full state round trips through the payload with collections intact", () => {
    const state = fullState()
    const restored = deserializeCcState(serializeCcState(state))
    assert.ok(restored !== null)
    assert.deepEqual(restored, state)
    assert.ok(restored.creditedLegs instanceof Map)
    assert.ok(restored.consumedStopLegs instanceof Set)
    assert.ok(restored.stopLegEcho instanceof Map)
  })

  test("the per-cycle fields never appear in the payload", () => {
    const payload = JSON.parse(serializeCcState(fullState())) as Record<string, unknown>
    assert.equal("pendingDraftPlans" in payload, false)
    assert.equal("newRows" in payload, false)
    assert.equal("verdict" in payload, false)
  })

  test("a dispatch-queue entry without planName round trips with the field absent", () => {
    const state = fullState()
    state.dispatchQueue = [{ agent: "executor", candidates: [] }]
    const restored = deserializeCcState(serializeCcState(state))
    assert.deepEqual(restored?.dispatchQueue, [{ agent: "executor", candidates: [] }])
  })

  test("malformed JSON yields null", () => {
    assert.equal(deserializeCcState("{not json"), null)
  })

  test("a non-object payload yields null", () => {
    assert.equal(deserializeCcState("null"), null)
    assert.equal(deserializeCcState("7"), null)
    assert.equal(deserializeCcState('"text"'), null)
  })

  test("a mistyped scalar field yields null", () => {
    assert.equal(deserializeCcState(payloadOf({ planReviewPending: "yes" })), null)
    assert.equal(deserializeCcState(payloadOf({ approvedPlan: 3 })), null)
    assert.equal(deserializeCcState(payloadOf({ reviewerDispatches: "2" })), null)
    assert.equal(deserializeCcState(payloadOf({ waiverStages: ["x", 3] })), null)
    assert.equal(deserializeCcState(payloadOf({ plannerDropPending: 4 })), null)
  })

  test("a mistyped collection field yields null", () => {
    assert.equal(deserializeCcState(payloadOf({ planReviewCandidates: "a.md" })), null)
    assert.equal(deserializeCcState(payloadOf({ pendingApprovals: [{ name: 1 }] })), null)
    assert.equal(deserializeCcState(payloadOf({ pendingPlanIngestions: "x" })), null)
    assert.equal(deserializeCcState(payloadOf({ consumedStopLegs: [3] })), null)
  })

  test("a malformed credited-legs entry yields null", () => {
    assert.equal(deserializeCcState(payloadOf({ creditedLegs: [["leg"]] })), null)
    assert.equal(
      deserializeCcState(payloadOf({ creditedLegs: [[3, { kind: "gate", marker: "m" }]] })),
      null,
    )
    assert.equal(deserializeCcState(payloadOf({ creditedLegs: [["leg", null]] })), null)
    assert.equal(
      deserializeCcState(payloadOf({ creditedLegs: [["leg", { kind: "other", marker: "m" }]] })),
      null,
    )
    assert.equal(deserializeCcState(payloadOf({ creditedLegs: [["leg", { kind: "gate" }]] })), null)
  })

  test("a malformed stop-leg echo entry yields null", () => {
    assert.equal(deserializeCcState(payloadOf({ stopLegEcho: [["leg"]] })), null)
    assert.equal(deserializeCcState(payloadOf({ stopLegEcho: [["leg", null]] })), null)
    assert.equal(
      deserializeCcState(payloadOf({ stopLegEcho: [["leg", { agent: 1, names: [] }]] })),
      null,
    )
    assert.equal(
      deserializeCcState(payloadOf({ stopLegEcho: [["leg", { agent: "a", names: "x" }]] })),
      null,
    )
  })

  test("a malformed dispatch-queue entry yields null", () => {
    assert.equal(deserializeCcState(payloadOf({ dispatchQueue: [{ agent: "a" }] })), null)
    assert.equal(
      deserializeCcState(payloadOf({ dispatchQueue: [{ agent: "a", candidates: "x" }] })),
      null,
    )
    assert.equal(
      deserializeCcState(
        payloadOf({ dispatchQueue: [{ agent: "a", candidates: [], planName: 3 }] }),
      ),
      null,
    )
    assert.equal(deserializeCcState(payloadOf({ dispatchQueue: [null] })), null)
  })

  test("a malformed last-child credit yields null", () => {
    assert.equal(
      deserializeCcState(payloadOf({ lastChildCredit: { kind: "other", marker: "m" } })),
      null,
    )
    assert.equal(deserializeCcState(payloadOf({ lastChildCredit: { kind: "gate" } })), null)
    assert.equal(deserializeCcState(payloadOf({ lastChildCredit: "gate" })), null)
  })
})
