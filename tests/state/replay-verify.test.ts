/**
 * @fileoverview Replay chain-verification tests: with tamper evidence enabled
 * (`verifyReplay`, wired from `config.tamperEvidence.enabled`), boot replay
 * folds only chain-verified rows (a row whose declared hash does not cover
 * its content, and its family tail, are excluded and journaled as `unverified`
 * replay drops, per family, while the switch off keeps the unverified replay.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { ledgerOverJournalerRows, testJournaler, tmpDir } from "../support/helpers.ts"
import { recordHash } from "../../src/journal/chain.ts"
import { verifyReplayRows } from "../../src/state/replay-verify.ts"
import type { EntryRow } from "../../src/journal/store.ts"

/** The harness key the test journaler and the boot replay share. */
const HARNESS = "opencode"

/** Fixed timestamp for the hand-seeded rows (the fold re-derives hashes from
 *  the stored ts, so a constant keeps the seed math simple). */
const SEED_TS = "2026-01-01T00:00:00.000Z"

/**
 * Seeds one row into a family through the port inside a write unit,
 * continuing the family's chain head when one exists.
 * @param metricsDir The temp metrics home (the database lives inside it).
 * @param family The family key to seed into.
 * @param payload The row's data fields (the chain input, canonicalized).
 * @param hashOverride When set, the row stores this declared hash instead of
 *     the honest one (a forged row the fold must reject).
 * @returns The stored row (for chained-continuation fixtures).
 */
function seedRow(
  metricsDir: string,
  family: string,
  payload: Record<string, unknown>,
  hashOverride?: string,
): EntryRow {
  const journaler = testJournaler(metricsDir)
  return journaler.store.withImmediateWrite((tx) => {
    const head = tx.readChainHead(HARNESS, family)
    const prevHash = head?.headHash ?? ""
    const seq = head ? head.seq + 1 : 1
    const data = { ...payload, ts: SEED_TS }
    const hash = hashOverride ?? recordHash(prevHash, SEED_TS, data)
    tx.insertEntry({
      harness: HARNESS,
      family,
      ts: SEED_TS,
      type: typeof payload.type === "string" ? payload.type : "",
      sessionID: typeof payload.sessionID === "string" ? payload.sessionID : null,
      payload: JSON.stringify(data),
      prevHash,
      hash,
    })
    if (head !== null) {
      tx.writeChainHead({
        ...head,
        seq,
        headHash: hash,
        updatedAt: SEED_TS,
      })
    }
    const stored = tx.readEntries({ harness: HARNESS, family })
    return stored[stored.length - 1]!
  })
}

/**
 * A forged gate PASS row: valid JSON whose declared hash covers nothing (the
 * unchained-row exploit's database analog).
 * @param metricsDir The temp metrics home.
 * @param family The family key to seed into.
 * @param sessionID The session ID the forged row claims.
 */
function seedForgedPass(metricsDir: string, family: string, sessionID: string): void {
  seedRow(
    metricsDir,
    family,
    { type: "gate", sessionID, raw: "c1", result: "PASS" },
    "0".repeat(64),
  )
}

test("honest chained rows restore with verification on", () => {
  const metricsDir = tmpDir()
  const journaler = testJournaler(metricsDir)
  journaler.journal({ type: "gate", sessionID: "p1", raw: "c1", result: "PASS", tests: 3 })
  const ledger = ledgerOverJournalerRows(metricsDir, { verifyReplay: true })
  assert.equal(ledger.peek("p1")?.hasGatePass, true, "the chained PASS restores")
})

test("forged row does not restore the gate and journals an unverified drop", () => {
  const metricsDir = tmpDir()
  const journaler = testJournaler(metricsDir)
  journaler.journal({ type: "gate", sessionID: "p1", raw: "c1", result: "PASS", tests: 3 })
  seedForgedPass(metricsDir, "shared", "p2")
  const ledger = ledgerOverJournalerRows(metricsDir, { verifyReplay: true })
  assert.equal(ledger.peek("p1")?.hasGatePass, true, "the honest chained row still restores")
  assert.equal(ledger.peek("p2")?.hasGatePass, undefined, "the forged row never comes up green")
  const drops = testJournaler(metricsDir)
    .store.readEntries({})
    .filter(
      (r: EntryRow) =>
        JSON.parse(r.payload).type === "suppressed" &&
        JSON.parse(r.payload).kind === "replay" &&
        JSON.parse(r.payload).reason === "unverified",
    )
  assert.ok(drops.length > 0, "the excluded row is journaled as an unverified replay drop")
})

test("switch off keeps the unverified replay: the forged row restores", () => {
  const metricsDir = tmpDir()
  seedForgedPass(metricsDir, "shared", "p2")
  const ledger = ledgerOverJournalerRows(metricsDir)
  assert.equal(
    ledger.peek("p2")?.hasGatePass,
    true,
    "with the switch off the forged row replays (the documented opt-out)",
  )
})

test("broken row excludes the tail of its family and journals the fold detail", () => {
  const metricsDir = tmpDir()
  const journaler = testJournaler(metricsDir)
  journaler.journal({ type: "gate", sessionID: "p1", raw: "c1", result: "PASS" })
  // A chained-looking row whose declared hash covers a different payload:
  // the fold breaks exactly there.
  seedRow(
    metricsDir,
    "shared",
    { type: "gate", sessionID: "p2", raw: "c1", result: "PASS" },
    "0".repeat(64),
  )
  const ledger = ledgerOverJournalerRows(metricsDir, { verifyReplay: true })
  assert.equal(ledger.peek("p1")?.hasGatePass, true, "the verified prefix still restores")
  assert.equal(
    ledger.peek("p2")?.hasGatePass,
    undefined,
    "the broken row and its tail are excluded",
  )
  const replayError = testJournaler(metricsDir)
    .store.readEntries({})
    .map((r: EntryRow) => JSON.parse(r.payload))
    .find((e) => e.type === "replay" && e.error === true)
  assert.ok(replayError, "one replay error row is journaled for the broken family")
  assert.match(String(replayError.detail), /hash mismatch/)
})

test("a forged row in one family is excluded; another family still replays", () => {
  const metricsDir = tmpDir()
  const journaler = testJournaler(metricsDir)
  journaler.journal({ type: "gate", sessionID: "pShared", raw: "c1", result: "PASS" })
  journaler.journal({ type: "gate", sessionID: "pSink", raw: "c1", result: "PASS" })
  seedForgedPass(metricsDir, "pSink", "pForged")
  const ledger = ledgerOverJournalerRows(metricsDir, { verifyReplay: true })
  assert.equal(ledger.peek("pShared")?.hasGatePass, true, "the honest shared row restores")
  assert.equal(ledger.peek("pSink")?.hasGatePass, true, "the sink family's honest row restores")
  assert.equal(
    ledger.peek("pForged")?.hasGatePass,
    undefined,
    "the family's forged row is excluded",
  )
})

test("a corrupt-payload row breaks its family at that row", () => {
  const metricsDir = tmpDir()
  const journaler = testJournaler(metricsDir)
  journaler.journal({ type: "gate", sessionID: "p1", result: "PASS" })
  // A raw-database write with a non-JSON payload: the fold breaks there.
  journaler.store.withImmediateWrite((tx) =>
    tx.insertEntry({
      harness: "opencode",
      family: "shared",
      ts: "2026-01-01T00:00:00.000Z",
      type: "",
      payload: "{not json",
      prevHash: "0".repeat(64),
      hash: "1".repeat(64),
    }),
  )
  const ledger = ledgerOverJournalerRows(metricsDir, { verifyReplay: true })
  assert.equal(ledger.peek("p1")?.hasGatePass, true, "the verified prefix still restores")
  const replayError = testJournaler(metricsDir)
    .store.readEntries({})
    .map((r: EntryRow) => {
      try {
        return JSON.parse(r.payload)
      } catch {
        return null
      }
    })
    .find((e) => e !== null && e.type === "replay" && e.error === true)
  assert.ok(replayError, "one replay error row is journaled for the corrupt payload")
  assert.match(String(replayError.detail), /corrupt payload JSON/)
})

test("verifyReplayRows returns the verified prefix and detail on a broken fold", () => {
  const honest = seedRowShaped({ type: "gate", sessionID: "p1", result: "PASS" }, "", 1)
  const broken = seedRowShaped(
    { type: "gate", sessionID: "p2", result: "PASS" },
    honest.hash,
    2,
    "0".repeat(64),
  )
  const verdict = verifyReplayRows([honest, broken], "opencode/shared")
  assert.equal(verdict.broken, true, "the self-declared hash does not verify")
  assert.match(verdict.detail, /hash mismatch/)
  assert.deepEqual(verdict.verified, [honest], "only the honest prefix verifies")
  assert.equal(verdict.dropped, 1)
})

/**
 * Builds one in-memory entry row (no database): the shape
 * `verifyReplayRows` folds.
 * @param payload The row's data fields.
 * @param prevHash The declared previous hash.
 * @param seq The declared sequence number.
 * @param hashOverride When set, the declared hash (a forged row).
 * @returns The entry row.
 */
function seedRowShaped(
  payload: Record<string, unknown>,
  prevHash: string,
  seq: number,
  hashOverride?: string,
): EntryRow {
  const data = { ...payload, ts: SEED_TS }
  return {
    harness: HARNESS,
    family: "shared",
    seq,
    ts: SEED_TS,
    type: typeof payload.type === "string" ? payload.type : "",
    sessionID: typeof payload.sessionID === "string" ? payload.sessionID : null,
    payload: JSON.stringify(data),
    prevHash,
    hash: hashOverride ?? recordHash(prevHash, SEED_TS, data),
    trustRoot: false,
    cursor: `e:${seq}`,
  }
}
