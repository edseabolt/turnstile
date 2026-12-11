/**
 * @fileoverview Replay-tail eviction observability tests: when the boot
 * replay's per-family tail bound (`replayTailLines`) evicts a row that
 * carried a gate PASS or a task-result verdict APPROVE, the ledger sets
 * `replayTruncated` and journals exactly one `replay-truncated` audit row
 * carrying the walked bound; filler-only and malformed-row eviction leave
 * the flag false and journal nothing; the journaled row is replay-inert on
 * the next boot; and the row appends chained through the boot journaler.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { type GateLedger } from "../../src/state/ledger.ts"
import type { EntryRow } from "../../src/journal/store.ts"
import { ledgerOverJournalerRows, seedJournal, testJournaler, tmpDir } from "../support/helpers.ts"

/**
 * A well-shaped gate PASS entry with optional enforce-unverified flavor
 * fields.
 * @param sessionID The session ID to journal.
 * @param flavor Optional `verified`/`mode` fields appended to the entry.
 * @returns The journal entry.
 */
function gateEntry(
  sessionID: string,
  flavor?: { verified?: boolean; mode?: string },
): Record<string, unknown> {
  return {
    ts: "t",
    type: "gate",
    sessionID,
    raw: "c1",
    result: "PASS",
    ...flavor,
  }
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
 * An observe-mode stamp entry with an explicit timestamp (filler that never
 * carries approval state).
 * @param ts The timestamp controlling fold order.
 * @param sessionID The session ID to journal.
 * @returns The journal entry.
 */
function observeEntry(ts: string, sessionID: string): Record<string, unknown> {
  return {
    ts,
    type: "observe",
    sessionID,
    phase: "observe",
    observed: 1,
    wouldBlocks: 0,
  }
}

/**
 * Seeds one raw stored row with an unparseable payload, for fixtures the
 * journaler cannot produce (a malformed or non-object payload the replay
 * must drop). The row is appended unchained, which the non-verifying boot
 * replay tolerates.
 * @param metricsDir The temp metrics dir whose database the row lands in.
 * @param family The family key the row is stored under.
 * @param payload The raw payload text.
 */
function seedRawRow(metricsDir: string, family: string, payload: string): void {
  const journaler = testJournaler(metricsDir)
  journaler.store.withImmediateWrite((tx) =>
    tx.insertEntry({
      harness: "opencode",
      family,
      ts: "2026-01-01T00:00:00.000Z",
      type: "",
      payload,
      prevHash: "",
      hash: "0".repeat(64),
    }),
  )
}

/**
 * Boots a ledger over a seeded database with a tight per-family tail.
 * @param metricsDir The temp metrics dir.
 * @param tailLines The per-family replay tail bound.
 * @param seed The entries journaled before the boot.
 * @returns The booted ledger.
 */
function bootSeeded(
  metricsDir: string,
  tailLines: number,
  seed: Record<string, unknown>[],
): GateLedger {
  seedJournal(metricsDir, seed)
  return ledgerOverJournalerRows(metricsDir, { replayTailLines: tailLines })
}

/**
 * Reads the journal database's stored `replay-truncated` rows. The read goes
 * through the storage port (not the parsed-entry helpers) because this suite
 * also stores deliberately malformed payloads those helpers cannot parse.
 * @param metricsDir The metrics dir holding the journal database.
 * @returns The matching stored rows, oldest-first.
 */
function truncatedRows(metricsDir: string): EntryRow[] {
  return testJournaler(metricsDir)
    .store.readEntries({})
    .filter((r) => r.type === "replay-truncated")
}

/**
 * Asserts exactly one `replay-truncated` row exists and carries the walked
 * bound.
 * @param metricsDir The metrics dir holding the journal database.
 * @param tailLines The expected walked bound.
 */
function assertTruncatedRow(metricsDir: string, tailLines: number): void {
  const rows = truncatedRows(metricsDir)
  assert.equal(rows.length, 1, "exactly one replay-truncated row")
  const entry = JSON.parse(rows[0]!.payload) as Record<string, unknown>
  assert.equal(entry.tailLines, tailLines, "the row carries the walked bound")
  assert.equal(typeof rows[0]!.ts, "string", "the row carries a ts")
}

/**
 * Asserts no `replay-truncated` row was journaled.
 * @param metricsDir The metrics dir holding the journal database.
 */
function assertNoTruncatedRow(metricsDir: string): void {
  assert.equal(truncatedRows(metricsDir).length, 0, "no replay-truncated row")
}

test("a gate PASS evicted by the tail sets replayTruncated and journals the row", () => {
  const metricsDir = tmpDir()
  const ledger = bootSeeded(metricsDir, 1, [
    gateEntry("p1"),
    observeEntry("t", "p1"),
    observeEntry("t", "p1"),
  ])
  assert.equal(ledger.replayTruncated(), true)
  assertTruncatedRow(metricsDir, 1)
})

test("a verdict APPROVE skipped by its family's tail bound sets the flag and journals the row", () => {
  const metricsDir = tmpDir()
  const ledger = bootSeeded(metricsDir, 1, [verdictEntry("p1"), observeEntry("t", "p1")])
  assert.equal(ledger.replayTruncated(), true, "the family tail evicted the APPROVE")
  assertTruncatedRow(metricsDir, 1)
})

test("malformed and non-object skipped rows classify as false", () => {
  const metricsDir = tmpDir()
  seedRawRow(metricsDir, "p1", "{not json")
  seedRawRow(metricsDir, "p1", "[1, 2]")
  const ledger = bootSeeded(metricsDir, 1, [observeEntry("t", "p1"), observeEntry("t", "p1")])
  assert.equal(ledger.replayTruncated(), false)
  assertNoTruncatedRow(metricsDir)
})

test("filler-only eviction leaves the flag false and journals nothing", () => {
  const metricsDir = tmpDir()
  const ledger = bootSeeded(metricsDir, 1, [
    observeEntry("t", "p1"),
    observeEntry("t", "p1"),
    observeEntry("t", "p1"),
  ])
  assert.equal(ledger.replayTruncated(), false)
  assertNoTruncatedRow(metricsDir)
})

test("an enforce-unverified PASS skipped by the tail leaves the flag false", () => {
  const metricsDir = tmpDir()
  const ledger = bootSeeded(metricsDir, 1, [
    gateEntry("p1", { verified: false }),
    observeEntry("t", "p1"),
    observeEntry("t", "p1"),
  ])
  assert.equal(ledger.replayTruncated(), false)
  assertNoTruncatedRow(metricsDir)
})

test("a flag-mode unverified PASS skipped by the tail sets the flag", () => {
  const metricsDir = tmpDir()
  const ledger = bootSeeded(metricsDir, 1, [
    gateEntry("p1", { verified: false, mode: "flag" }),
    observeEntry("t", "p1"),
    observeEntry("t", "p1"),
  ])
  assert.equal(ledger.replayTruncated(), true)
  assertTruncatedRow(metricsDir, 1)
})

test("no truncation leaves the flag false and journals no row", () => {
  const metricsDir = tmpDir()
  const ledger = bootSeeded(metricsDir, 2000, [gateEntry("p1"), verdictEntry("p1")])
  assert.equal(ledger.replayTruncated(), false)
  assertNoTruncatedRow(metricsDir)
})

test("the journaled row is replay-inert: a second boot folds nothing from it", () => {
  const metricsDir = tmpDir()
  bootSeeded(metricsDir, 1, [gateEntry("p1"), observeEntry("t", "p1"), observeEntry("t", "p1")])
  // Second boot with a wide tail: the replay-truncated row is in-tail but
  // folds nothing, and this walk truncated nothing.
  const second = ledgerOverJournalerRows(metricsDir)
  assert.equal(second.replayTruncated(), false, "the second walk truncated nothing")
  const s = second.peek("p1")
  assert.ok(s, "the gate PASS still restores")
  assert.equal(s.hasGatePass, true, "the gate PASS folds despite the inert row")
})

test("the replay-truncated row appends chained through the journaler", () => {
  const metricsDir = tmpDir()
  const ledger = bootSeeded(metricsDir, 1, [
    gateEntry("p1"),
    observeEntry("t", "p1"),
    observeEntry("t", "p1"),
  ])
  assert.equal(ledger.replayTruncated(), true)
  const row = truncatedRows(metricsDir)[0]
  assert.ok(row, "the row landed in the journal database")
  assert.equal(typeof row!.seq, "number", "chained: numeric seq")
  assert.equal(typeof row!.prevHash, "string", "chained: string prevHash")
  assert.equal(typeof row!.hash, "string", "chained: string hash")
})
