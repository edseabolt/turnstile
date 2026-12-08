/**
 * @fileoverview Replay round-trip tests: a mixed journal history seeded
 * across both sinks (the shared `turnstile.jsonl` and the per-session
 * `sessions/<parentID>.jsonl` files) restores gate state field-by-field
 * through the public `createLedger` composition path — including ts-ordering
 * across sinks, a generation-rotation boundary (seeded `.1` files, no 5 MB
 * generation), a rotate-then-restore second boot, refusal-suppressed
 * approval restore, and `prov:*` rows (including a malformed/future-shaped
 * payload and rows in a rotated `.1` generation) tolerated as replay-inert.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as path from "node:path"

import { createLedger } from "../../src/state/ledger.ts"
import { REVIEW_ENSEMBLE_SIZE } from "../../src/state/state.ts"
import { tmpDir } from "../support/helpers.ts"

/** The shared journal file name inside a metrics dir. */
const JOURNAL = path.join("opencode", "turnstile.jsonl")

/**
 * Writes lines to a file inside the metrics dir, creating parents.
 * @param metricsDir The temp metrics dir.
 * @param name The file name relative to the metrics dir.
 * @param lines Raw JSONL lines (joined with newlines).
 */
function writeLines(metricsDir: string, name: string, lines: string[]): void {
  const p = path.join(metricsDir, name)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, lines.join("\n") + "\n")
}

/**
 * A well-shaped replay-typed gate PASS line.
 * @param sessionID The session ID to journal.
 * @param fp The optional task fingerprint to journal.
 * @returns The raw JSONL line.
 */
function gateLine(sessionID: string, fp?: string): string {
  return JSON.stringify({
    ts: "t",
    type: "gate",
    sessionID,
    raw: "c1",
    result: "PASS",
    ...(fp === undefined ? {} : { fp }),
  })
}

/**
 * A reviewer-attributed task-result verdict APPROVE line.
 * @param sessionID The session ID to journal.
 * @param agent The emitting agent (defaults to the configured reviewer).
 * @returns The raw JSONL line.
 */
function verdictLine(sessionID: string, agent = "reviewer"): string {
  return JSON.stringify({
    ts: "t",
    type: "verdict",
    sessionID,
    raw: "c1",
    agent,
    marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
    source: "task-result",
  })
}

/**
 * A reviewer-ensemble count line with an optional refusal stamp.
 * @param sessionID The session ID to journal.
 * @param count The ensemble count.
 * @param refusedApprove The optional refusal stamp.
 * @returns The raw JSONL line.
 */
function ensembleLine(sessionID: string, count: number, refusedApprove?: boolean): string {
  return JSON.stringify({
    ts: "t",
    type: "ensemble",
    sessionID,
    agent: "reviewer",
    count,
    ...(refusedApprove === undefined ? {} : { refusedApprove }),
  })
}

/**
 * An observe-mode stamp line with an explicit timestamp.
 * @param ts The ISO timestamp controlling cross-sink fold order.
 * @param sessionID The session ID to journal.
 * @param observed The observed counter.
 * @returns The raw JSONL line.
 */
function observeLine(ts: string, sessionID: string, observed: number): string {
  return JSON.stringify({
    ts,
    type: "observe",
    sessionID,
    phase: "observe",
    observed,
    wouldBlocks: 0,
  })
}

/**
 * A `prov:stated` decision-ledger row (replay-inert by design).
 * @param sessionID The parent session the prompt was admitted in.
 * @returns The raw JSONL line.
 */
function provStatedLine(sessionID: string): string {
  return JSON.stringify({
    ts: "t",
    type: "prov:stated",
    sessionID,
    text: "ship it",
    truncated: false,
  })
}

/**
 * An `ensemble-identity` row for a session.
 * @param sessionID The session ID to journal.
 * @param agent The reviewer agent name (optional).
 * @param model The observed model ID (optional).
 * @returns The raw JSONL line.
 */
function identityLine(sessionID: string, agent?: string, model?: string): string {
  return JSON.stringify({
    ts: "t",
    type: "ensemble-identity",
    sessionID,
    ...(agent === undefined ? {} : { agent }),
    ...(model === undefined ? {} : { model }),
  })
}

/**
 * A bound plan APPROVE line.
 * @param sessionID The session ID to journal.
 * @param plan The bound plan file name.
 * @returns The raw JSONL line.
 */
function planLine(sessionID: string, plan: string): string {
  return JSON.stringify({
    ts: "t",
    type: "plan",
    sessionID,
    result: "APPROVE",
    plan,
  })
}

/**
 * A `task-complete` (explicit retire) line.
 * @param sessionID The session ID to journal.
 * @returns The raw JSONL line.
 */
function taskCompleteLine(sessionID: string): string {
  return JSON.stringify({ ts: "t", type: "task-complete", sessionID })
}

/**
 * Asserts the full restored bucket for the mixed-history session.
 * @param ledger The freshly-replayed ledger.
 * @param sessionID The session whose bucket to assert.
 */
function assertMixedBucket(ledger: ReturnType<typeof createLedger>, sessionID: string): void {
  const s = ledger.peek(sessionID)
  assert.ok(s, "the mixed-history session restores a bucket")
  assert.equal(s.hasGatePass, true, "the gate PASS restores")
  assert.equal(s.hasReviewApprove, true, "the reviewer-attributed APPROVE restores")
  assert.equal(
    s.reviewerDispatches,
    REVIEW_ENSEMBLE_SIZE,
    "the ensemble count restores clamped to the size",
  )
  assert.equal(s.replayGrace, true, "a restored flag tags replay grace")
  assert.equal(s.taskFingerprint, "wt\u0000dev", "the stamped fingerprint restores")
}

test("replay restores mixed history across both sinks field-by-field", () => {
  const metricsDir = tmpDir()
  writeLines(metricsDir, JOURNAL, [
    gateLine("p1", "wt\u0000dev"),
    verdictLine("p1"),
    observeLine("2026-01-01T00:00:00.000Z", "pObs", 1),
  ])
  writeLines(metricsDir, path.join("opencode", "sessions", "p1.jsonl"), [
    ensembleLine("p1", REVIEW_ENSEMBLE_SIZE),
    observeLine("2026-01-01T00:00:01.000Z", "pObs", 2),
  ])
  const ledger = createLedger(
    path.join(metricsDir, JOURNAL),
    64,
    2000,
    undefined,
    2,
    "reviewer",
    path.join(metricsDir, "opencode", "sessions"),
  )
  assertMixedBucket(ledger, "p1")
  assert.deepEqual(
    ledger.observeCounts(),
    { observed: 2, wouldBlocks: 0, pendingSummary: false },
    "the later-ts session-sink stamp wins the global totals (ts-ordering across sinks)",
  )
})

test("replay restores a refusal-stamped approval pair per the last-wins stamp", () => {
  const metricsDir = tmpDir()
  writeLines(metricsDir, JOURNAL, [
    verdictLine("pRefused"),
    ensembleLine("pRefused", 1, true),
    verdictLine("pCleared"),
    ensembleLine("pCleared", 1, false),
  ])
  const ledger = createLedger(path.join(metricsDir, JOURNAL), 64, 2000)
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
  writeLines(metricsDir, JOURNAL, [
    gateLine("p1"),
    JSON.stringify({ ts: "t", type: "continuation", sessionID: "p1", recovery: true }),
    provStatedLine("p1"),
    '{"ts":"t","type":"prov:stated","sessionID":"p1"}',
    verdictLine("p1"),
  ])
  const ledger = createLedger(path.join(metricsDir, JOURNAL), 64, 2000)
  const s = ledger.peek("p1")
  assert.equal(s?.hasGatePass, true, "the gate PASS beside the inert rows restores")
  assert.equal(s?.hasReviewApprove, true, "the verdict beside the inert rows restores")
})

test("replay restores from a seeded rotated .1 generation containing prov rows", () => {
  const metricsDir = tmpDir()
  writeLines(metricsDir, `${JOURNAL}.1`, [gateLine("pRot"), provStatedLine("pRot")])
  writeLines(metricsDir, JOURNAL, [verdictLine("pRot")])
  const ledger = createLedger(path.join(metricsDir, JOURNAL), 64, 2000)
  const s = ledger.peek("pRot")
  assert.equal(s?.hasGatePass, true, "the PASS in the rotated generation restores")
  assert.equal(s?.hasReviewApprove, true, "the verdict in the current file restores")
})

test("rotate-then-restore replays identically from the renamed generation", () => {
  const metricsDir = tmpDir()
  const journalPath = path.join(metricsDir, JOURNAL)
  writeLines(metricsDir, JOURNAL, [
    gateLine("p1", "wt\u0000dev"),
    verdictLine("p1"),
    ensembleLine("p1", REVIEW_ENSEMBLE_SIZE),
    provStatedLine("p1"),
  ])
  const first = createLedger(journalPath, 64, 2000)
  const before = first.peek("p1")
  fs.renameSync(journalPath, `${journalPath}.1`)
  const second = createLedger(journalPath, 64, 2000)
  assert.deepEqual(second.peek("p1"), before, "the second boot restores the bucket identically")
  assertMixedBucket(second, "p1")
})

test("replay restores ensemble identities clamped to the size and the count", () => {
  const metricsDir = tmpDir()
  // Three identity rows fold clamped to the ensemble size (newest kept);
  // the restore then clamps to the restored count (1), keeping the newest.
  writeLines(metricsDir, JOURNAL, [
    ensembleLine("p1", 1),
    identityLine("p1", "reviewer", "m1"),
    identityLine("p1", "reviewer2", "m2"),
    identityLine("p1", "reviewer3", "m3"),
  ])
  const ledger = createLedger(path.join(metricsDir, JOURNAL), 64, 2000)
  const s = ledger.peek("p1")
  assert.deepEqual(
    s?.reviewerEnsembleIdentities,
    [{ agent: "reviewer3", model: "m3" }],
    "the list restores newest-first-clamped to the count",
  )
})

test("replay restores identity rows with absent fields as empty strings", () => {
  const metricsDir = tmpDir()
  writeLines(metricsDir, JOURNAL, [
    ensembleLine("p1", 2),
    identityLine("p1"),
    identityLine("p1", "reviewer"),
  ])
  const ledger = createLedger(path.join(metricsDir, JOURNAL), 64, 2000)
  assert.deepEqual(ledger.peek("p1")?.reviewerEnsembleIdentities, [
    { agent: "", model: "" },
    { agent: "reviewer", model: "" },
  ])
})

test("a completed task's ensemble count and identities do not replay into the next task", () => {
  const metricsDir = tmpDir()
  writeLines(metricsDir, JOURNAL, [
    ensembleLine("p1", 2),
    identityLine("p1", "reviewer", "m1"),
    taskCompleteLine("p1"),
  ])
  const ledger = createLedger(path.join(metricsDir, JOURNAL), 64, 2000)
  const s = ledger.peek("p1")
  assert.equal(s?.reviewerDispatches, 0, "the prior task's count did not carry")
  assert.deepEqual(s?.reviewerEnsembleIdentities, [], "the prior task's identities did not carry")
})

test("a green gate with no counted dispatch does not survive a retire either", () => {
  const metricsDir = tmpDir()
  writeLines(metricsDir, JOURNAL, [gateLine("p1"), taskCompleteLine("p1")])
  const ledger = createLedger(path.join(metricsDir, JOURNAL), 64, 2000)
  assert.equal(ledger.peek("p1")?.reviewerDispatches, 0, "a count-0 retired task restores count 0")
})

test("a scope-restarting plan approval clears the prior task's ensemble count", () => {
  const metricsDir = tmpDir()
  writeLines(metricsDir, JOURNAL, [ensembleLine("p1", 2), planLine("p1", "plan-b.md")])
  const ledger = createLedger(path.join(metricsDir, JOURNAL), 64, 2000)
  const s = ledger.peek("p1")
  assert.equal(s?.reviewerDispatches, 0, "the prior scope's count did not carry")
  assert.equal(s?.activePlan, "plan-b.md", "the scope restarted onto the new plan")
})

test("a prior task's refusal stamp does not suppress the new task's approval restore", () => {
  const metricsDir = tmpDir()
  writeLines(metricsDir, JOURNAL, [
    ensembleLine("p1", 1, true),
    taskCompleteLine("p1"),
    verdictLine("p1"),
  ])
  const ledger = createLedger(path.join(metricsDir, JOURNAL), 64, 2000)
  assert.equal(
    ledger.peek("p1")?.hasReviewApprove,
    true,
    "the new task's verdict is not suppression-blocked",
  )
})

test("a completed approved review clears the count and un-suppresses the verdict", () => {
  const metricsDir = tmpDir()
  writeLines(metricsDir, JOURNAL, [
    gateLine("p1"),
    verdictLine("p1"),
    ensembleLine("p1", 2),
    taskCompleteLine("p1"),
  ])
  const ledger = createLedger(path.join(metricsDir, JOURNAL), 64, 2000)
  const s = ledger.peek("p1")
  assert.equal(s?.reviewerDispatches, 0, "the completed task's count cleared")
  assert.equal(s?.hasReviewApprove, true, "the approval restores (no stale refusal stamp)")
})

test("a refused reviewer APPROVE keeps the retired task's count for the recovery carry", () => {
  const metricsDir = tmpDir()
  // The reviewer's APPROVE was refused credit (refusedApprove:true stamped on
  // the count row), so the review was still interrupted at the retire: the
  // count must survive the fold as the recovery carry's witness.
  writeLines(metricsDir, JOURNAL, [
    gateLine("p1"),
    verdictLine("p1"),
    ensembleLine("p1", 1, true),
    taskCompleteLine("p1"),
  ])
  const ledger = createLedger(path.join(metricsDir, JOURNAL), 64, 2000)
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
  writeLines(metricsDir, JOURNAL, [
    gateLine("p1"),
    verdictLine("p1", "executor"),
    ensembleLine("p1", 1),
    taskCompleteLine("p1"),
  ])
  const ledger = createLedger(path.join(metricsDir, JOURNAL), 64, 2000)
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
  writeLines(metricsDir, JOURNAL, [
    gateLine("p1"),
    ensembleLine("p1", 1, false),
    taskCompleteLine("p1"),
  ])
  const ledger = createLedger(path.join(metricsDir, JOURNAL), 64, 2000)
  assert.equal(
    ledger.peek("p1")?.hasReviewApprove,
    false,
    "the grant belonged to the retired scope",
  )
})

test("a same-plan re-approval does not clear the ensemble count", () => {
  const metricsDir = tmpDir()
  writeLines(metricsDir, JOURNAL, [
    planLine("p1", "plan.md"),
    ensembleLine("p1", 1),
    planLine("p1", "plan.md"),
  ])
  const ledger = createLedger(path.join(metricsDir, JOURNAL), 64, 2000)
  assert.equal(
    ledger.peek("p1")?.reviewerDispatches,
    1,
    "the non-restarting approval keeps the count",
  )
})
