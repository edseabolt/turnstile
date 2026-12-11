/**
 * @fileoverview Evidence-replay tests: the boot replay's `evidence` fold
 * restores journaled exit-0 test-execution hits into the evidence tracker
 * (via the ledger's `reseedEvidence` and the tracker's `restoreHit`), so a
 * restarted or second plugin instance re-arms the hits the deciding process
 * never held in memory. Covers the fold's shape guards (exit, event,
 * timestamp sanitization), the child→parent attribution through the replayed
 * edge, and the last-wins per-session fold.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { createHooksCore } from "../../src/hooks/hooks-core.ts"
import { isolatedEnv, SEED_TS, testJournaler, tmpDir } from "../support/helpers.ts"
import { canonicalJson, recordHash } from "../../src/journal/chain.ts"

/**
 * Seeds rows as chained database rows through the port, preserving each
 * row's own `ts` in the payload: the evidence fold reads the journaled
 * timestamp, so the timestamp-sanitization scenarios need controlled values
 * the journaler's own stamping would overwrite.
 * @param metricsDir The temp metrics dir.
 * @param rows The row objects to seed, oldest-first.
 */
function seedChainedRows(metricsDir: string, rows: Array<Record<string, unknown>>): void {
  const journaler = testJournaler(metricsDir)
  let prevHash = ""
  for (const raw of rows) {
    // The JSON round trip matches what a journal line could hold (a NaN ts
    // serializes to null), so the hostile-shape rows seed byte-faithfully.
    const r = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>
    journaler.store.withImmediateWrite((tx) => {
      const ts = typeof r.ts === "string" && r.ts !== "" ? r.ts : SEED_TS
      const hash = recordHash(prevHash, ts, r)
      tx.insertEntry({
        harness: "opencode",
        family: "shared",
        ts,
        type: typeof r.type === "string" ? r.type : "",
        sessionID: typeof r.sessionID === "string" ? r.sessionID : null,
        payload: canonicalJson(r),
        prevHash,
        hash,
      })
      prevHash = hash
    })
  }
}

/**
 * Boots the hooks core over a pre-seeded metrics dir (the restart
 * simulation) and re-applies the replayed child edges, exactly as setup does
 * before any hook registers.
 * @param metricsDir The metrics dir holding the seeded journal.
 * @returns The wired context.
 */
function bootSeeded(metricsDir: string): ReturnType<typeof createHooksCore> {
  const ctx = createHooksCore({ env: isolatedEnv(metricsDir), config: { home: metricsDir } })
  ctx.reseedChildEdges()
  return ctx
}

test("replay of an evidence observed row restores the hit after restart", () => {
  const metricsDir = tmpDir()
  seedChainedRows(metricsDir, [
    { ts: "2026-01-01T00:00:00.000Z", type: "child-edge", sessionID: "c1", parent: "p1" },
    {
      ts: "2026-01-01T00:00:01.000Z",
      type: "evidence",
      sessionID: "c1",
      event: "observed",
      exit: 0,
    },
  ])
  const ctx = bootSeeded(metricsDir)
  assert.equal(ctx.evidence.has("p1"), true, "the restored child hit attributes to the parent")
  assert.deepEqual(ctx.evidence.testFiles("p1"), [], "tokens were never journaled")
  const view = ctx.evidence.snapshot()
  assert.equal(view.length, 1)
  assert.equal(view[0]!.last, Date.parse("2026-01-01T00:00:01.000Z"))
})

test("replay ignores evidence rows with a non-zero exit or another event", () => {
  const metricsDir = tmpDir()
  seedChainedRows(metricsDir, [
    { ts: "t1", type: "evidence", sessionID: "c1", event: "observed", exit: 1 },
    { ts: "t2", type: "evidence", sessionID: "c1", event: "emit", exit: 0 },
    { ts: "t3", type: "evidence", sessionID: "c1", event: "observed" },
  ])
  const ctx = bootSeeded(metricsDir)
  assert.deepEqual(ctx.evidence.snapshot(), [], "no hit restores from a non-observed-exit-0 row")
})

test("replay folds evidence rows last-wins per session", () => {
  const metricsDir = tmpDir()
  seedChainedRows(metricsDir, [
    {
      ts: "2026-01-01T00:00:01.000Z",
      type: "evidence",
      sessionID: "c1",
      event: "observed",
      exit: 0,
    },
    {
      ts: "2026-01-01T00:00:05.000Z",
      type: "evidence",
      sessionID: "c1",
      event: "observed",
      exit: 0,
    },
  ])
  const ctx = bootSeeded(metricsDir)
  assert.deepEqual(ctx.evidence.snapshot(), [
    { session: "c1", last: Date.parse("2026-01-01T00:00:05.000Z") },
  ])
})

test("a hostile evidence timestamp degrades to 0 without dropping the hit", () => {
  const metricsDir = tmpDir()
  seedChainedRows(metricsDir, [
    {
      ts: "not-a-timestamp-but-fairly-long-hostile-payload-padding-padding",
      type: "evidence",
      sessionID: "c1",
      event: "observed",
      exit: 0,
    },
  ])
  const ctx = bootSeeded(metricsDir)
  assert.deepEqual(ctx.evidence.snapshot(), [{ session: "c1", last: 0 }])
  assert.equal(ctx.evidence.has("c1"), true, "the hit itself still restores")
})

test("a numeric evidence timestamp restores as-is (floored)", () => {
  const metricsDir = tmpDir()
  seedChainedRows(metricsDir, [
    { ts: 1700000000000.7, type: "evidence", sessionID: "c1", event: "observed", exit: 0 },
  ])
  const ctx = bootSeeded(metricsDir)
  assert.deepEqual(ctx.evidence.snapshot(), [{ session: "c1", last: 1700000000000 }])
})

test("hostile evidence timestamps of every shape degrade to 0 without dropping the hit", () => {
  const metricsDir = tmpDir()
  seedChainedRows(metricsDir, [
    {
      ts: "x".repeat(65),
      type: "evidence",
      sessionID: "c1",
      event: "observed",
      exit: 0,
    },
    { ts: -5, type: "evidence", sessionID: "c1", event: "observed", exit: 0 },
    { ts: Number.NaN, type: "evidence", sessionID: "c1", event: "observed", exit: 0 },
    { ts: "not a stamp", type: "evidence", sessionID: "c1", event: "observed", exit: 0 },
    { type: "evidence", sessionID: "c1", event: "observed", exit: 0 },
  ])
  const ctx = bootSeeded(metricsDir)
  assert.deepEqual(ctx.evidence.snapshot(), [{ session: "c1", last: 0 }])
  assert.equal(ctx.evidence.has("c1"), true, "the hit itself still restores")
})
