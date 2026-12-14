/**
 * @fileoverview Replay dirty-flag tests: every restore loop that re-credits
 * a green-rule dimension (a restored gate PASS, plan APPROVE, credited
 * reviewer verdict, human landing grant, or a sticky plan/landing scope
 * fold) re-marks the restored bucket's evidence dirty, and replay never
 * clears the flag. Buckets with nothing green-rule restored (ensemble-only
 * lines, waiver or hands-on sticky folds) keep the fresh 0.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { ledgerOverJournalerRows, seedJournal, tmpDir } from "../support/helpers.ts"

/**
 * A well-shaped replay-typed gate PASS entry.
 * @param sessionID The session ID to journal.
 * @returns The journal entry.
 */
function gateEntry(sessionID: string): Record<string, unknown> {
  return { ts: "t", type: "gate", sessionID, raw: "c1", result: "PASS" }
}

/**
 * A reviewer-attributed task-result verdict APPROVE entry.
 * @param sessionID The session ID to journal.
 * @returns The journal entry.
 */
function verdictEntry(sessionID: string): Record<string, unknown> {
  return {
    ts: "t",
    type: "verdict",
    sessionID,
    raw: "c1",
    agent: "reviewer",
    marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
    source: "task-result",
  }
}

/**
 * A plan APPROVE entry.
 * @param sessionID The session ID to journal.
 * @returns The journal entry.
 */
function planEntry(sessionID: string): Record<string, unknown> {
  return { ts: "t", type: "plan", sessionID, result: "APPROVE" }
}

/**
 * A reviewer-ensemble entry with an explicit refusal stamp: `false` is the
 * human `always` landing grant (the clear), `true` the refusal.
 * @param sessionID The session ID to journal.
 * @param refusedApprove The refusal stamp.
 * @returns The journal entry.
 */
function ensembleEntry(sessionID: string, refusedApprove: boolean): Record<string, unknown> {
  return { ts: "t", type: "ensemble", sessionID, agent: "reviewer", count: 2, refusedApprove }
}

/**
 * A sticky `permission` decision row (scope:"task") of the given kind.
 * @param sessionID The session ID to journal.
 * @param kind The sticky release kind (`plan`, `landing`, `hands-on`, or
 *     `waiver`).
 * @returns The journal entry.
 */
function stickyEntry(sessionID: string, kind: string): Record<string, unknown> {
  const base: Record<string, unknown> = {
    ts: "t",
    type: "permission",
    sessionID,
    scope: "task",
    decision: "always",
    kind,
  }
  if (kind === "waiver") {
    base.decision = "waiver"
    base.stages = ["reviewer"]
  }
  return base
}

test("replay re-marks every restored green-rule dimension dirty", () => {
  const metricsDir = tmpDir()
  seedJournal(metricsDir, [
    gateEntry("pGate"),
    planEntry("pPlan"),
    verdictEntry("pVerdict"),
    ensembleEntry("pHuman", false),
    stickyEntry("pStickyPlan", "plan"),
    stickyEntry("pStickyLanding", "landing"),
  ])
  const ledger = ledgerOverJournalerRows(metricsDir)
  for (const p of ["pGate", "pPlan", "pVerdict", "pHuman", "pStickyPlan", "pStickyLanding"]) {
    const s = ledger.peek(p)
    assert.ok(s, `${p} restored a bucket`)
    assert.ok(s.evidenceDirtyAt > 0, `${p} restored dirty`)
  }
})

test("replay keeps buckets without restored green-rule credit fresh", () => {
  const metricsDir = tmpDir()
  seedJournal(metricsDir, [
    // An ensemble-only line restores a count, never a green-rule flag.
    { ts: "t", type: "ensemble", sessionID: "pCount", agent: "reviewer", count: 2 },
    // A refusal-stamped verdict is not re-credited, so nothing green restores.
    verdictEntry("pRefused"),
    {
      ts: "t",
      type: "ensemble",
      sessionID: "pRefused",
      agent: "reviewer",
      count: 2,
      refusedApprove: true,
    },
    // Waiver and hands-on sticky releases are not green-rule dimensions.
    stickyEntry("pWaiver", "waiver"),
    stickyEntry("pHandsOn", "hands-on"),
  ])
  const ledger = ledgerOverJournalerRows(metricsDir)
  for (const p of ["pCount", "pRefused", "pWaiver", "pHandsOn"]) {
    const s = ledger.peek(p)
    if (s === undefined) continue // nothing restored: no bucket, trivially fresh
    assert.equal(s.evidenceDirtyAt, 0, `${p} stays fresh`)
  }
})
