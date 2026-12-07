/**
 * @fileoverview Replay-tail eviction observability tests: when the boot
 * replay's tail bound (`replayTailLines`) evicts a line that carried a gate
 * PASS or a task-result verdict APPROVE, the ledger sets `replayTruncated`
 * and journals exactly one `replay-truncated` audit row carrying the walked
 * bound; filler-only eviction leaves the flag false and journals nothing;
 * the journaled row is replay-inert on the next boot; and a journaler-backed
 * ledger appends the row chained through the journaler.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as path from "node:path"

import { createLedger, type GateLedger } from "../../src/state/ledger.ts"
import { createJournaler, type Journaler } from "../../src/journal/journal.ts"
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
 * Reads every raw line of a file inside the metrics dir.
 * @param metricsDir The temp metrics dir.
 * @param name The file name relative to the metrics dir.
 * @returns The raw JSONL lines, in file order.
 */
function readLines(metricsDir: string, name: string): string[] {
  return fs.readFileSync(path.join(metricsDir, name), "utf8").split("\n").filter(Boolean)
}

/**
 * A well-shaped gate PASS line with optional enforce-unverified flavor
 * fields.
 * @param sessionID The session ID to journal.
 * @param flavor Optional `verified`/`mode` fields appended to the row.
 * @returns The raw JSONL line.
 */
function gateLine(sessionID: string, flavor?: { verified?: boolean; mode?: string }): string {
  return JSON.stringify({
    ts: "t",
    type: "gate",
    sessionID,
    raw: "c1",
    result: "PASS",
    ...flavor,
  })
}

/**
 * A reviewer-attributed task-result verdict APPROVE line.
 * @param sessionID The session ID to journal.
 * @returns The raw JSONL line.
 */
function verdictLine(sessionID: string): string {
  return JSON.stringify({
    ts: "t",
    type: "verdict",
    sessionID,
    raw: "c1",
    agent: "reviewer",
    marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
    source: "task-result",
  })
}

/**
 * An observe-mode stamp line with an explicit timestamp (filler that never
 * carries approval state).
 * @param ts The ISO timestamp controlling cross-sink fold order.
 * @param sessionID The session ID to journal.
 * @returns The raw JSONL line.
 */
function observeLine(ts: string, sessionID: string): string {
  return JSON.stringify({
    ts,
    type: "observe",
    sessionID,
    phase: "observe",
    observed: 1,
    wouldBlocks: 0,
  })
}

/**
 * Boots a ledger over a seeded shared journal with a tight tail.
 * @param metricsDir The temp metrics dir.
 * @param tailLines The replay tail bound.
 * @param seed The lines written to the shared journal before the boot.
 * @returns The booted ledger.
 */
function bootSeeded(metricsDir: string, tailLines: number, seed: string[]): GateLedger {
  writeLines(metricsDir, JOURNAL, seed)
  return createLedger(path.join(metricsDir, JOURNAL), 64, tailLines)
}

/**
 * Reads the parsed rows of the shared journal.
 * @param metricsDir The metrics dir holding `turnstile.jsonl`.
 * @returns The parsed rows, in file order.
 */
function sharedRows(metricsDir: string): Array<Record<string, any>> {
  return readLines(metricsDir, JOURNAL).map((l) => JSON.parse(l))
}

/**
 * Asserts exactly one `replay-truncated` row exists and carries the walked
 * bound.
 * @param metricsDir The metrics dir holding `turnstile.jsonl`.
 * @param tailLines The expected walked bound.
 */
function assertTruncatedRow(metricsDir: string, tailLines: number): void {
  const rows = sharedRows(metricsDir).filter((r) => r.type === "replay-truncated")
  assert.equal(rows.length, 1, "exactly one replay-truncated row")
  assert.equal(rows[0]!.tailLines, tailLines, "the row carries the walked bound")
  assert.equal(typeof rows[0]!.ts, "string", "the row carries a ts")
}

test("a gate PASS evicted by the tail sets replayTruncated and journals the row", () => {
  const metricsDir = tmpDir()
  const ledger = bootSeeded(metricsDir, 1, [
    gateLine("p1"),
    observeLine("t", "p1"),
    observeLine("t", "p1"),
  ])
  assert.equal(ledger.replayTruncated(), true)
  assertTruncatedRow(metricsDir, 1)
})

test("a verdict APPROVE skipped only by the global slice sets the flag and journals the row", () => {
  const metricsDir = tmpDir()
  writeLines(metricsDir, JOURNAL, [verdictLine("p1")])
  writeLines(metricsDir, path.join("opencode", "sessions", "p2.jsonl"), [observeLine("u", "p2")])
  const ledger = createLedger(path.join(metricsDir, JOURNAL), 64, 1)
  assert.equal(ledger.replayTruncated(), true, "the global slice evicted the APPROVE")
  assertTruncatedRow(metricsDir, 1)
})

test("malformed and non-object skipped lines classify as false", () => {
  const metricsDir = tmpDir()
  const ledger = bootSeeded(metricsDir, 1, [
    "{not json",
    "[1, 2]",
    observeLine("t", "p1"),
    observeLine("t", "p1"),
  ])
  assert.equal(ledger.replayTruncated(), false)
  assert.ok(
    !readLines(metricsDir, JOURNAL).some((l) => l.includes("replay-truncated")),
    "no replay-truncated row",
  )
})

test("filler-only eviction leaves the flag false and journals nothing", () => {
  const metricsDir = tmpDir()
  const ledger = bootSeeded(metricsDir, 1, [
    observeLine("t", "p1"),
    observeLine("t", "p1"),
    observeLine("t", "p1"),
  ])
  assert.equal(ledger.replayTruncated(), false)
  assert.ok(
    !sharedRows(metricsDir).some((r) => r.type === "replay-truncated"),
    "no replay-truncated row",
  )
})

test("an enforce-unverified PASS skipped by the tail leaves the flag false", () => {
  const metricsDir = tmpDir()
  const ledger = bootSeeded(metricsDir, 1, [
    gateLine("p1", { verified: false }),
    observeLine("t", "p1"),
    observeLine("t", "p1"),
  ])
  assert.equal(ledger.replayTruncated(), false)
  assert.ok(!sharedRows(metricsDir).some((r) => r.type === "replay-truncated"))
})

test("a flag-mode unverified PASS skipped by the tail sets the flag", () => {
  const metricsDir = tmpDir()
  const ledger = bootSeeded(metricsDir, 1, [
    gateLine("p1", { verified: false, mode: "flag" }),
    observeLine("t", "p1"),
    observeLine("t", "p1"),
  ])
  assert.equal(ledger.replayTruncated(), true)
  assertTruncatedRow(metricsDir, 1)
})

test("no truncation leaves the flag false and journals no row", () => {
  const metricsDir = tmpDir()
  const ledger = bootSeeded(metricsDir, 2000, [gateLine("p1"), verdictLine("p1")])
  assert.equal(ledger.replayTruncated(), false)
  assert.ok(!sharedRows(metricsDir).some((r) => r.type === "replay-truncated"))
})

test("the journaled row is replay-inert: a second boot folds nothing from it", () => {
  const metricsDir = tmpDir()
  bootSeeded(metricsDir, 1, [gateLine("p1"), observeLine("t", "p1"), observeLine("t", "p1")])
  // Second boot with a wide tail: the replay-truncated row is in-tail but
  // folds nothing, and this walk truncated nothing.
  const second = createLedger(path.join(metricsDir, JOURNAL), 64, 2000)
  assert.equal(second.replayTruncated(), false, "the second walk truncated nothing")
  const s = second.peek("p1")
  assert.ok(s, "the gate PASS still restores")
  assert.equal(s.hasGatePass, true, "the gate PASS folds despite the inert row")
})

test("the replay-truncated row appends chained through the journaler when supplied", () => {
  const metricsDir = tmpDir()
  const journaler: Journaler = createJournaler({
    metricsDir: path.join(metricsDir, "opencode"),
    trace: false,
    maxBytes: 1024 * 1024,
    maxGenerations: 5,
    archiveGenerations: 0,
    rotateEveryEntries: 512,
    tamper: { enabled: true, epochEntries: 8 },
  })
  writeLines(metricsDir, JOURNAL, [gateLine("p1"), observeLine("t", "p1"), observeLine("t", "p1")])
  const ledger = createLedger(
    journaler.journalPath,
    64,
    1,
    undefined,
    0,
    "reviewer",
    journaler.sessionsDir,
    journaler,
  )
  assert.equal(ledger.replayTruncated(), true)
  const row = sharedRows(metricsDir).find((r) => r.type === "replay-truncated")
  assert.ok(row, "the row landed on the shared journal")
  assert.equal(typeof row!.seq, "number", "chained: numeric seq")
  assert.equal(typeof row!.prevHash, "string", "chained: string prevHash")
  assert.equal(typeof row!.hash, "string", "chained: string hash")
})
