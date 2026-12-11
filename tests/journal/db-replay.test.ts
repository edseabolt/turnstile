/**
 * @fileoverview Database-replay tests: the boot replay's per-family tail
 * semantics over the journal database (a hot unrelated family cannot evict
 * an active session's gate pass; a per-family bound skip of an
 * approval-carrying row sets the truncation flag; last-wins folds within a
 * family), and the config-resolved ledger factory's override precedence
 * (each override wins over its config default; an absent override resolves
 * from the config).
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { createLedgerForConfig, type GateLedger } from "../../src/state/ledger.ts"
import { defaultConfig } from "../../src/config/config.ts"
import {
  ledgerOverJournalerRows,
  seedJournal,
  seedRawPayloads,
  testJournaler,
  tmpDir,
} from "../support/helpers.ts"

test("a hot unrelated family does not evict the active session's gate pass", () => {
  const metricsDir = tmpDir()
  // 50 gate PASS rows for the filler session (one family) plus the single
  // restored PASS for p1 (its own family), seeded around a 10-row tail.
  const filler = Array.from({ length: 50 }, (_, i) => ({
    type: "gate",
    sessionID: "pFiller",
    raw: `c${i}`,
    result: "PASS",
  }))
  seedJournal(metricsDir, [...filler, { type: "gate", sessionID: "p1", raw: "c1", result: "PASS" }])
  const ledger = ledgerOverJournalerRows(metricsDir, { replayTailLines: 10 })
  assert.equal(
    ledger.peek("p1")?.hasGatePass,
    true,
    "the active session's single-row family survives the hot family's volume",
  )
  assert.equal(
    ledger.peek("pFiller")?.hasGatePass,
    true,
    "the hot family keeps its own last rows within the bound",
  )
})

test("a per-family bound skip of an approval row sets replayTruncated", () => {
  const metricsDir = tmpDir()
  // One family: a gate PASS, then 5 filler PASS rows, tail 5: the skipped
  // oldest row carried approval state.
  seedJournal(metricsDir, [
    { type: "gate", sessionID: "p1", raw: "c1", result: "PASS" },
    ...Array.from({ length: 5 }, (_, i) => ({
      type: "gate",
      sessionID: "p1",
      raw: `f${i}`,
      result: "PASS",
    })),
  ])
  const ledger = ledgerOverJournalerRows(metricsDir, { replayTailLines: 5 })
  assert.equal(ledger.replayTruncated(), true, "the skipped approval row sets the flag")
  assert.equal(
    ledger.peek("p1")?.hasGatePass,
    true,
    "the newest rows still restore within the bound",
  )
  const truncated = testJournaler(metricsDir)
    .store.readEntries({})
    .map((r) => JSON.parse(r.payload))
    .filter((e) => e.type === "replay-truncated")
  assert.equal(truncated.length, 1, "exactly one audit row per boot")
  assert.equal(truncated[0]!.tailLines, 5, "the row records the per-family bound")
})

test("a family whose whole history fits the tail sets no truncation flag", () => {
  const metricsDir = tmpDir()
  seedJournal(metricsDir, [
    { type: "gate", sessionID: "p1", raw: "c1", result: "PASS" },
    { type: "gate", sessionID: "p2", raw: "c1", result: "PASS" },
  ])
  const ledger = ledgerOverJournalerRows(metricsDir, { replayTailLines: 1 })
  assert.equal(
    ledger.replayTruncated(),
    false,
    "single-row families skip nothing even at a one-row tail",
  )
})

test("last-wins folds within a family: a trailing FAIL keeps the gate red", () => {
  const metricsDir = tmpDir()
  seedJournal(metricsDir, [
    { type: "gate", sessionID: "p1", raw: "c1", result: "PASS" },
    { type: "gate", sessionID: "p1", raw: "c2", result: "FAIL" },
  ])
  const ledger = ledgerOverJournalerRows(metricsDir)
  assert.equal(ledger.peek("p1"), undefined, "a trailing FAIL keeps the gate red")
})

test("createLedgerForConfig: each override wins over its config default", () => {
  const metricsDir = tmpDir()
  const journaler = testJournaler(metricsDir)
  const config = {
    ...defaultConfig({}),
    maxSessions: 64,
    replayTailLines: 2000,
    observeSessions: 0,
    agents: { ...defaultConfig({}).agents, reviewer: "config-reviewer" },
    tamperEvidence: { ...defaultConfig({}).tamperEvidence, enabled: true },
  }
  const ledger = createLedgerForConfig(config, journaler, {
    maxSessions: 8,
    replayTailLines: 5,
    observeSessions: 3,
    reviewerAgent: "override-reviewer",
    verifyReplay: false,
  })
  // maxSessions: the LRU cap is the override (25 buckets mint fine at 8).
  for (let i = 0; i < 25; i++) ledger.state(`s${i}`)
  assert.equal(ledger.peek("s0"), undefined, "the override cap evicted the oldest bucket")
  assert.ok(ledger.peek("s24"), "the newest bucket survives")
  // observeSessions: the override period arms observe mode.
  assert.deepEqual(
    ledger.observePhase("p1"),
    { phase: "observe", isNew: true, completed: false },
    "the override observe period arms",
  )
  // replayTailLines + verifyReplay: seeded rows fold unverified despite the
  // config's tamper evidence (the override wins).
  journaler.journal({ type: "gate", sessionID: "p1", raw: "c1", result: "PASS" })
  const seeded = createLedgerForConfig(config, testJournaler(metricsDir), {
    replayTailLines: 5,
    verifyReplay: false,
  })
  assert.equal(seeded.peek("p1")?.hasGatePass, true, "the tail bound folds the row")
})

test("createLedgerForConfig: an absent override resolves from the config", () => {
  const metricsDir = tmpDir()
  const journaler = testJournaler(metricsDir)
  const config = {
    ...defaultConfig({}),
    maxSessions: 2,
    replayTailLines: 2000,
    observeSessions: 0,
    agents: { ...defaultConfig({}).agents, reviewer: "config-reviewer" },
    tamperEvidence: { ...defaultConfig({}).tamperEvidence, enabled: false },
  }
  const ledger = createLedgerForConfig(config, journaler)
  // maxSessions resolves from the config (2): the third bucket evicts the first.
  ledger.state("a")
  ledger.state("b")
  ledger.state("c")
  assert.equal(ledger.peek("a"), undefined, "the config cap evicted the oldest bucket")
  assert.ok(ledger.peek("c"), "the newest bucket survives")
  // observeSessions resolves from the config (0): observe mode is off.
  assert.deepEqual(
    ledger.observePhase("p1"),
    { phase: "off", isNew: false, completed: false },
    "the config's zero period disables observe mode",
  )
})

test("createLedgerForConfig: the reviewerAgent override governs verdict credit", () => {
  const metricsDir = tmpDir()
  seedJournal(metricsDir, [
    {
      type: "verdict",
      sessionID: "p1",
      raw: "c1",
      agent: "override-reviewer",
      marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
      source: "task-result",
    },
  ])
  const config = {
    ...defaultConfig({}),
    agents: { ...defaultConfig({}).agents, reviewer: "config-reviewer" },
  }
  const overridden: GateLedger = createLedgerForConfig(config, testJournaler(metricsDir), {
    reviewerAgent: "override-reviewer",
  })
  assert.equal(
    overridden.peek("p1")?.hasReviewApprove,
    true,
    "the override credits the matching agent",
  )
  const fromConfig: GateLedger = createLedgerForConfig(config, testJournaler(metricsDir))
  assert.equal(
    fromConfig.state("p1").hasReviewApprove,
    false,
    "the config's reviewer name does not credit another agent's verdict",
  )
})

test("replayDrops counts the boot's dropped rows without parsing the journal", () => {
  const metricsDir = tmpDir()
  // One well-formed row and two shape-dropped rows: a malformed payload
  // (seeded raw) and an entry whose session ID fails the shape check.
  seedJournal(metricsDir, [
    { type: "gate", sessionID: "p1", raw: "c1", result: "PASS" },
    { type: "gate", sessionID: "not a session id", raw: "c2", result: "PASS" },
  ])
  seedRawPayloads(metricsDir, "p1", ['{"type":"gate","sessionID":"p1","resu'])
  const ledger = ledgerOverJournalerRows(metricsDir)
  assert.equal(ledger.replayDrops(), 2, "the malformed row and the bad session ID both dropped")
  assert.equal(ledger.replayDrops(), 2, "the count is stable across reads")
  assert.equal(ledger.peek("p1")?.hasGatePass, true, "the well-formed row still restores")
})
