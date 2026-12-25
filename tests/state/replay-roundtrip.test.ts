/**
 * @fileoverview Replay round-trip tests: a mixed journal history seeded
 * through the journaler (per-session families in the journal database)
 * restores gate state field-by-field through the public ledger composition
 * path (including ts-ordered folds across families, a restart's identical
 * re-replay, refusal-suppressed approval restore, and `prov:*` rows
 * (including a malformed/future-shaped payload) tolerated as replay-inert.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  createLedgerForConfig,
  type GateLedger,
  type LedgerOverrides,
} from "../../src/state/ledger.ts"
import { DEFAULT_REVIEW_ENSEMBLE_SIZE } from "../../src/state/state.ts"
import { defaultConfig } from "../../src/config/config.ts"
import { ledgerOverJournalerRows, seedJournal, testJournaler, tmpDir } from "../support/helpers.ts"

/**
 * A well-shaped replay-typed gate PASS entry.
 * @param sessionID The session ID to journal.
 * @param fp The optional task fingerprint to journal.
 * @returns The journal entry.
 */
function gateEntry(sessionID: string, fp?: string): Record<string, unknown> {
  return {
    ts: "t",
    type: "gate",
    sessionID,
    raw: "c1",
    result: "PASS",
    ...(fp === undefined ? {} : { fp }),
  }
}

/**
 * A reviewer-attributed task-result verdict APPROVE entry.
 * @param sessionID The session ID to journal.
 * @param agent The emitting agent (defaults to the configured reviewer).
 * @returns The journal entry.
 */
function verdictEntry(sessionID: string, agent = "reviewer"): Record<string, unknown> {
  return {
    ts: "t",
    type: "verdict",
    sessionID,
    raw: "c1",
    agent,
    marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
    source: "task-result",
  }
}

/**
 * A reviewer-ensemble count entry with an optional refusal stamp.
 * @param sessionID The session ID to journal.
 * @param count The ensemble count.
 * @param refusedApprove The optional refusal stamp.
 * @returns The journal entry.
 */
function ensembleEntry(
  sessionID: string,
  count: number,
  refusedApprove?: boolean,
): Record<string, unknown> {
  return {
    ts: "t",
    type: "ensemble",
    sessionID,
    agent: "reviewer",
    count,
    ...(refusedApprove === undefined ? {} : { refusedApprove }),
  }
}

/**
 * An observe-mode stamp entry with an explicit timestamp.
 * @param ts The timestamp controlling fold order.
 * @param sessionID The session ID to journal.
 * @param observed The observed counter.
 * @returns The journal entry.
 */
function observeEntry(ts: string, sessionID: string, observed: number): Record<string, unknown> {
  return {
    ts,
    type: "observe",
    sessionID,
    phase: "observe",
    observed,
    wouldBlocks: 0,
  }
}

/**
 * A `prov:stated` decision-ledger row (replay-inert by design).
 * @param sessionID The parent session the prompt was admitted in.
 * @returns The journal entry.
 */
function provStatedEntry(sessionID: string): Record<string, unknown> {
  return {
    ts: "t",
    type: "prov:stated",
    sessionID,
    text: "ship it",
    truncated: false,
  }
}

/**
 * An `ensemble-identity` entry for a session.
 * @param sessionID The session ID to journal.
 * @param agent The reviewer agent name (optional).
 * @param model The observed model ID (optional).
 * @returns The journal entry.
 */
function identityEntry(sessionID: string, agent?: string, model?: string): Record<string, unknown> {
  return {
    ts: "t",
    type: "ensemble-identity",
    sessionID,
    ...(agent === undefined ? {} : { agent }),
    ...(model === undefined ? {} : { model }),
  }
}

/**
 * A bound plan APPROVE entry.
 * @param sessionID The session ID to journal.
 * @param plan The bound plan file name.
 * @returns The journal entry.
 */
function planEntry(sessionID: string, plan: string): Record<string, unknown> {
  return {
    ts: "t",
    type: "plan",
    sessionID,
    result: "APPROVE",
    plan,
  }
}

/**
 * A `task-complete` (explicit retire) entry.
 * @param sessionID The session ID to journal.
 * @returns The journal entry.
 */
function taskCompleteEntry(sessionID: string): Record<string, unknown> {
  return { ts: "t", type: "task-complete", sessionID }
}

/**
 * Boots a ledger over the metrics home's journal database with replay
 * overrides, the same composition the production setup runs.
 * @param metricsDir The temp metrics dir.
 * @param overrides Optional ledger overrides (e.g. `observeSessions`).
 * @returns The booted ledger.
 */
function bootLedger(metricsDir: string, overrides: LedgerOverrides = {}): GateLedger {
  const base = defaultConfig({})
  const journaler = testJournaler(metricsDir)
  return createLedgerForConfig({ ...base, home: metricsDir }, journaler, overrides)
}

/**
 * Asserts the full restored bucket for the mixed-history session.
 * @param ledger The freshly-replayed ledger.
 * @param sessionID The session whose bucket to assert.
 */
function assertMixedBucket(ledger: GateLedger, sessionID: string): void {
  const s = ledger.peek(sessionID)
  assert.ok(s, "the mixed-history session restores a bucket")
  assert.equal(s.hasGatePass, true, "the gate PASS restores")
  assert.equal(s.hasReviewApprove, true, "the reviewer-attributed APPROVE restores")
  assert.equal(
    s.reviewerDispatches,
    DEFAULT_REVIEW_ENSEMBLE_SIZE,
    "the ensemble count restores clamped to the size",
  )
  assert.equal(s.replayGrace, true, "a restored flag tags replay grace")
  assert.equal(s.taskFingerprint, "wt\u0000dev", "the stamped fingerprint restores")
}

test("replay restores mixed history field-by-field and ts-orders the observe stamps", () => {
  const metricsDir = tmpDir()
  seedJournal(metricsDir, [
    gateEntry("p1", "wt\u0000dev"),
    verdictEntry("p1"),
    observeEntry("2026-01-01T00:00:00.000Z", "pObs", 1),
    ensembleEntry("p1", DEFAULT_REVIEW_ENSEMBLE_SIZE),
    observeEntry("2026-01-01T00:00:01.000Z", "pObs", 2),
  ])
  const ledger = bootLedger(metricsDir, { observeSessions: 2, reviewerAgent: "reviewer" })
  assertMixedBucket(ledger, "p1")
  assert.deepEqual(
    ledger.observeCounts(),
    { observed: 2, wouldBlocks: 0, pendingSummary: false },
    "the later-ts stamp wins the global totals",
  )
})

test("replay restores a refusal-stamped approval pair per the last-wins stamp", () => {
  const metricsDir = tmpDir()
  seedJournal(metricsDir, [
    verdictEntry("pRefused"),
    ensembleEntry("pRefused", 1, true),
    verdictEntry("pCleared"),
    ensembleEntry("pCleared", 1, false),
  ])
  const ledger = ledgerOverJournalerRows(metricsDir)
  assert.equal(
    ledger.peek("pRefused")?.hasReviewApprove,
    false,
    "a trailing refusedApprove:true suppresses the approval restore",
  )
  assert.equal(
    ledger.peek("pCleared")?.hasReviewApprove,
    true,
    "a trailing refusedApprove:false (human grant) restores the approval",
  )
})

test("replay tolerates recovery and prov rows interleaved with gate history", () => {
  const metricsDir = tmpDir()
  seedJournal(metricsDir, [
    gateEntry("p1"),
    { ts: "t", type: "continuation", sessionID: "p1", recovery: true },
    provStatedEntry("p1"),
    { ts: "t", type: "prov:stated", sessionID: "p1" },
    verdictEntry("p1"),
  ])
  const ledger = ledgerOverJournalerRows(metricsDir)
  const s = ledger.peek("p1")
  assert.equal(s?.hasGatePass, true, "the gate PASS beside the inert rows restores")
  assert.equal(s?.hasReviewApprove, true, "the verdict beside the inert rows restores")
})

test("replay restores rows written by an earlier journaler alongside newer rows", () => {
  const metricsDir = tmpDir()
  // Two seeding passes model two writer processes: the older rows (a gate
  // PASS beside a replay-inert prov row) must survive a later boot that also
  // folds rows appended after them.
  seedJournal(metricsDir, [gateEntry("pRot"), provStatedEntry("pRot")])
  seedJournal(metricsDir, [verdictEntry("pRot")])
  const ledger = ledgerOverJournalerRows(metricsDir)
  const s = ledger.peek("pRot")
  assert.equal(s?.hasGatePass, true, "the older PASS restores")
  assert.equal(s?.hasReviewApprove, true, "the newer verdict restores")
})

test("a restart replays the restored bucket identically", () => {
  const metricsDir = tmpDir()
  seedJournal(metricsDir, [
    gateEntry("p1", "wt\u0000dev"),
    verdictEntry("p1"),
    ensembleEntry("p1", DEFAULT_REVIEW_ENSEMBLE_SIZE),
    provStatedEntry("p1"),
  ])
  const before = ledgerOverJournalerRows(metricsDir).peek("p1")
  const second = ledgerOverJournalerRows(metricsDir)
  // The evidence-dirty stamp is a fresh Date.now() per boot (the conservative
  // replay rule re-marks restored credit dirty), so it is normalized away
  // before the identity compare; every other field must re-fold identically.
  const { evidenceDirtyAt: _before, ...beforeRest } = before!
  const { evidenceDirtyAt: _second, ...secondRest } = second.peek("p1")!
  assert.ok(_before > 0 && _second > 0, "both boots restored the bucket dirty")
  assert.deepEqual(secondRest, beforeRest, "the second boot restores the bucket identically")
  assertMixedBucket(second, "p1")
})

test("replay restores ensemble identities clamped to the size and the count", () => {
  const metricsDir = tmpDir()
  // Three identity rows fold clamped to the ensemble size (newest kept);
  // the restore then clamps to the restored count (1), keeping the newest.
  seedJournal(metricsDir, [
    ensembleEntry("p1", 1),
    identityEntry("p1", "reviewer", "m1"),
    identityEntry("p1", "reviewer2", "m2"),
    identityEntry("p1", "reviewer3", "m3"),
  ])
  const ledger = ledgerOverJournalerRows(metricsDir)
  const s = ledger.peek("p1")
  assert.deepEqual(
    s?.reviewerEnsembleIdentities,
    [{ agent: "reviewer3", model: "m3" }],
    "the list restores newest-first-clamped to the count",
  )
})

test("replay restores identity rows with absent fields as empty strings", () => {
  const metricsDir = tmpDir()
  seedJournal(metricsDir, [
    ensembleEntry("p1", 2),
    identityEntry("p1"),
    identityEntry("p1", "reviewer"),
  ])
  const ledger = ledgerOverJournalerRows(metricsDir)
  assert.deepEqual(ledger.peek("p1")?.reviewerEnsembleIdentities, [
    { agent: "", model: "" },
    { agent: "reviewer", model: "" },
  ])
})

test("a completed task's ensemble count and identities do not replay into the next task", () => {
  const metricsDir = tmpDir()
  seedJournal(metricsDir, [
    ensembleEntry("p1", 2),
    identityEntry("p1", "reviewer", "m1"),
    taskCompleteEntry("p1"),
  ])
  const ledger = ledgerOverJournalerRows(metricsDir)
  const s = ledger.peek("p1")
  assert.equal(s?.reviewerDispatches, 0, "the prior task's count did not carry")
  assert.deepEqual(s?.reviewerEnsembleIdentities, [], "the prior task's identities did not carry")
})

test("a green gate with no counted dispatch does not survive a retire either", () => {
  const metricsDir = tmpDir()
  seedJournal(metricsDir, [gateEntry("p1"), taskCompleteEntry("p1")])
  const ledger = ledgerOverJournalerRows(metricsDir)
  assert.equal(ledger.peek("p1")?.reviewerDispatches, 0, "a count-0 retired task restores count 0")
})

test("a scope-restarting plan approval clears the prior task's ensemble count", () => {
  const metricsDir = tmpDir()
  seedJournal(metricsDir, [ensembleEntry("p1", 2), planEntry("p1", "plan-b.md")])
  const ledger = ledgerOverJournalerRows(metricsDir)
  const s = ledger.peek("p1")
  assert.equal(s?.reviewerDispatches, 0, "the prior scope's count did not carry")
  assert.equal(s?.activePlan, "plan-b.md", "the scope restarted onto the new plan")
})

test("a prior task's refusal stamp does not suppress the new task's approval restore", () => {
  const metricsDir = tmpDir()
  seedJournal(metricsDir, [
    ensembleEntry("p1", 1, true),
    taskCompleteEntry("p1"),
    verdictEntry("p1"),
  ])
  const ledger = ledgerOverJournalerRows(metricsDir)
  assert.equal(
    ledger.peek("p1")?.hasReviewApprove,
    true,
    "the new task's verdict is not suppression-blocked",
  )
})

test("a completed approved review clears the count and un-suppresses the verdict", () => {
  const metricsDir = tmpDir()
  seedJournal(metricsDir, [
    gateEntry("p1"),
    verdictEntry("p1"),
    ensembleEntry("p1", 2),
    taskCompleteEntry("p1"),
  ])
  const ledger = ledgerOverJournalerRows(metricsDir)
  const s = ledger.peek("p1")
  assert.equal(s?.reviewerDispatches, 0, "the completed task's count cleared")
  assert.equal(s?.hasReviewApprove, true, "the approval restores (no stale refusal stamp)")
})

test("a refused reviewer APPROVE keeps the retired task's count for the recovery carry", () => {
  const metricsDir = tmpDir()
  // The reviewer's APPROVE was refused credit (refusedApprove:true stamped on
  // the count row), so the review was still interrupted at the retire: the
  // count must survive the fold as the recovery carry's witness.
  seedJournal(metricsDir, [
    gateEntry("p1"),
    verdictEntry("p1"),
    ensembleEntry("p1", 1, true),
    taskCompleteEntry("p1"),
  ])
  const ledger = ledgerOverJournalerRows(metricsDir)
  const s = ledger.peek("p1")
  assert.equal(
    s?.reviewerDispatches,
    1,
    "the refused APPROVE is not credited, so the count survives the retire",
  )
  assert.equal(s?.hasReviewApprove, false, "the refused verdict restored no approval")
})

test("a non-reviewer APPROVE keeps the retired task's count for the recovery carry", () => {
  const metricsDir = tmpDir()
  // The only APPROVE row came from a non-reviewer agent, so no approval was
  // credited and the review was still interrupted at the retire: the count
  // must survive the fold as the recovery carry's witness.
  seedJournal(metricsDir, [
    gateEntry("p1"),
    verdictEntry("p1", "executor"),
    ensembleEntry("p1", 1),
    taskCompleteEntry("p1"),
  ])
  const ledger = ledgerOverJournalerRows(metricsDir)
  const s = ledger.peek("p1")
  assert.equal(
    s?.reviewerDispatches,
    1,
    "the non-reviewer APPROVE is not credited, so the count survives the retire",
  )
  assert.equal(s?.hasReviewApprove, false, "the non-reviewer verdict restored no approval")
})

test("a prior task's human-grant clear does not credit the next task", () => {
  const metricsDir = tmpDir()
  seedJournal(metricsDir, [gateEntry("p1"), ensembleEntry("p1", 1, false), taskCompleteEntry("p1")])
  const ledger = ledgerOverJournalerRows(metricsDir)
  assert.equal(
    ledger.peek("p1")?.hasReviewApprove,
    false,
    "the grant belonged to the retired scope",
  )
})

test("a same-plan re-approval does not clear the ensemble count", () => {
  const metricsDir = tmpDir()
  seedJournal(metricsDir, [
    planEntry("p1", "plan.md"),
    ensembleEntry("p1", 1),
    planEntry("p1", "plan.md"),
  ])
  const ledger = ledgerOverJournalerRows(metricsDir)
  assert.equal(
    ledger.peek("p1")?.reviewerDispatches,
    1,
    "the non-restarting approval keeps the count",
  )
})

/** The replay clamp follows the configured ensemble size: a journaled
 *  count above a size-3 ensemble restores as 3 (the enforcement-equivalent
 *  clamp), not the shipped default 2. */
test("replay clamps an over-size ensemble count to the configured size", () => {
  const metricsDir = tmpDir()
  seedJournal(metricsDir, [ensembleEntry("p1", 5)])
  const ledger = bootLedger(metricsDir, { reviewEnsembleSize: 3 })
  assert.equal(
    ledger.peek("p1")?.reviewerDispatches,
    3,
    "the count restores clamped to the configured size",
  )
})

/** An invalid `reviewEnsembleSize` override (the override path skips the
 *  loader's validation) falls back to the config value instead of making the
 *  ensemble unsatisfiable. */
test("an invalid reviewEnsembleSize override falls back to the config value", () => {
  const metricsDir = tmpDir()
  seedJournal(metricsDir, [ensembleEntry("p1", 5)])
  const ledger = bootLedger(metricsDir, { reviewEnsembleSize: 0 })
  assert.equal(
    ledger.peek("p1")?.reviewerDispatches,
    DEFAULT_REVIEW_ENSEMBLE_SIZE,
    "the zero override is ignored and the config default clamps",
  )
})
