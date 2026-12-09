/**
 * @fileoverview Replay chain-verification tests: with tamper evidence enabled
 * (`createLedger`'s `verifyReplay` flag, wired from
 * `config.tamperEvidence.enabled`), boot replay folds only chain-verified
 * rows — a forged unchained row, a hash-mismatch row (and its family tail),
 * and legacy unchained rows are excluded and journaled as `unverified`
 * replay drops, across rotation generations and both sinks — while the
 * switch off keeps the legacy unverified replay.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as path from "node:path"

import { createLedger } from "../../src/state/ledger.ts"
import { merkleRoot, recordHash } from "../../src/journal/chain.ts"
import { verifyReplayFamily } from "../../src/state/replay-verify.ts"
import { tmpDir } from "../support/helpers.ts"

/** The shared journal file name inside a metrics dir. */
const JOURNAL = path.join("opencode", "turnstile.jsonl")

/**
 * Appends one honest chained gate PASS row to a journal file, continuing the
 * file's chain and closing a Merkle epoch every `epochEntries` data rows
 * (the same bytes the chained write path produced).
 * @param metricsDir The temp metrics dir.
 * @param sessionID The session ID to journal the PASS for.
 * @param state The file's chain state (mutated; fresh when omitted).
 * @param file The journal file relative to the metrics dir (defaults to the
 *     shared journal).
 * @param epochEntries Data rows per Merkle epoch (default: never close).
 */
function journalPass(
  metricsDir: string,
  sessionID: string,
  state: { seq: number; prevHash: string; epochLeaves: string[]; epochIndex: number } = {
    seq: 0,
    prevHash: "",
    epochLeaves: [],
    epochIndex: 0,
  },
  file: string = JOURNAL,
  epochEntries = Number.POSITIVE_INFINITY,
): void {
  const append = (payload: Record<string, unknown>): Record<string, unknown> => {
    const ts = "2026-01-01T00:00:00.000Z"
    const data = { ...payload, ts }
    const hash = recordHash(state.prevHash, ts, data)
    const row = { ...data, seq: state.seq, prevHash: state.prevHash, hash }
    appendRawLine(metricsDir, file, JSON.stringify(row))
    state.seq++
    state.prevHash = hash
    return row
  }
  const data = append({ type: "gate", sessionID, raw: "c1", result: "PASS", tests: 3 })
  state.epochLeaves.push(data.hash as string)
  if (state.epochLeaves.length < epochEntries) return
  const source = file === JOURNAL ? "shared" : path.basename(file, ".jsonl")
  append({
    type: "chain-epoch",
    source,
    epoch: state.epochIndex,
    count: state.epochLeaves.length,
    root: merkleRoot(state.epochLeaves),
    head: state.epochLeaves[state.epochLeaves.length - 1]!,
  })
  state.epochIndex++
  state.epochLeaves = []
}

/**
 * Appends one raw line to a file inside the metrics dir.
 * @param metricsDir The temp metrics dir.
 * @param name The file name relative to the metrics dir.
 * @param line The raw JSONL line.
 */
function appendRawLine(metricsDir: string, name: string, line: string): void {
  const p = path.join(metricsDir, name)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.appendFileSync(p, line + "\n")
}

/**
 * A forged unchained gate PASS row (valid JSON, no chain fields): the issue's
 * exploit shape.
 * @param sessionID The session ID the forged row claims.
 * @returns The raw JSONL line.
 */
function forgedPass(sessionID: string): string {
  return JSON.stringify({ ts: "t", type: "gate", sessionID, raw: "c1", result: "PASS" })
}

/**
 * Reads a file's lines (missing file: empty).
 * @param p The file path.
 * @returns The non-empty lines.
 */
function readLines(p: string): string[] {
  try {
    return fs.readFileSync(p, "utf8").split("\n").filter(Boolean)
  } catch {
    return []
  }
}

test("honest chained rows restore with verification on", () => {
  const metricsDir = tmpDir()
  journalPass(metricsDir, "p1")
  const ledger = createLedger(
    path.join(metricsDir, JOURNAL),
    64,
    2000,
    undefined,
    0,
    "reviewer",
    path.join(metricsDir, "opencode", "sessions"),
    undefined,
    true,
  )
  assert.equal(ledger.peek("p1")?.hasGatePass, true, "the chained PASS restores")
})

test("forged unchained PASS row does not restore the gate and journals an unverified drop", () => {
  const metricsDir = tmpDir()
  journalPass(metricsDir, "p1")
  appendRawLine(metricsDir, JOURNAL, forgedPass("p2"))
  const ledger = createLedger(
    path.join(metricsDir, JOURNAL),
    64,
    2000,
    undefined,
    0,
    "reviewer",
    path.join(metricsDir, "opencode", "sessions"),
    undefined,
    true,
  )
  assert.equal(ledger.peek("p1")?.hasGatePass, true, "the honest chained row still restores")
  assert.equal(
    ledger.peek("p2")?.hasGatePass,
    undefined,
    "the forged unchained row never comes up green",
  )
  const journal = readLines(path.join(metricsDir, JOURNAL)).map(
    (l) => JSON.parse(l) as Record<string, unknown>,
  )
  assert.ok(
    journal.some(
      (e) => e["type"] === "suppressed" && e["kind"] === "replay" && e["reason"] === "unverified",
    ),
    "the excluded row is journaled as an unverified replay drop",
  )
})

test("switch off keeps today's replay: the forged row restores", () => {
  const metricsDir = tmpDir()
  appendRawLine(metricsDir, JOURNAL, forgedPass("p2"))
  const ledger = createLedger(path.join(metricsDir, JOURNAL), 64, 2000)
  assert.equal(
    ledger.peek("p2")?.hasGatePass,
    true,
    "with the switch off the unchained row replays (the documented opt-in)",
  )
})

test("legacy unchained rows are excluded when verification runs", () => {
  const metricsDir = tmpDir()
  appendRawLine(metricsDir, JOURNAL, forgedPass("pLegacy"))
  const ledger = createLedger(
    path.join(metricsDir, JOURNAL),
    64,
    2000,
    undefined,
    0,
    "reviewer",
    path.join(metricsDir, "opencode", "sessions"),
    undefined,
    true,
  )
  assert.equal(
    ledger.peek("pLegacy")?.hasGatePass,
    undefined,
    "a pre-chain row predates the chain and is excluded",
  )
})

test("broken chain excludes the tail of its family and journals the fold detail", () => {
  const metricsDir = tmpDir()
  journalPass(metricsDir, "p1")
  // A chained-looking row whose declared hash covers a different payload:
  // the fold breaks exactly there.
  const lines = readLines(path.join(metricsDir, JOURNAL))
  const last = JSON.parse(lines[lines.length - 1]!) as Record<string, unknown>
  appendRawLine(
    metricsDir,
    JOURNAL,
    JSON.stringify({
      ts: "t",
      type: "gate",
      sessionID: "p2",
      raw: "c1",
      result: "PASS",
      seq: (last["seq"] as number) + 1,
      prevHash: last["hash"],
      hash: "0".repeat(64),
    }),
  )
  const ledger = createLedger(
    path.join(metricsDir, JOURNAL),
    64,
    2000,
    undefined,
    0,
    "reviewer",
    path.join(metricsDir, "opencode", "sessions"),
    undefined,
    true,
  )
  assert.equal(ledger.peek("p1")?.hasGatePass, true, "the verified prefix still restores")
  assert.equal(
    ledger.peek("p2")?.hasGatePass,
    undefined,
    "the broken row and its tail are excluded",
  )
  const journal = readLines(path.join(metricsDir, JOURNAL)).map(
    (l) => JSON.parse(l) as Record<string, unknown>,
  )
  const replayError = journal.find((e) => e["type"] === "replay" && e["error"] === true)
  assert.ok(replayError, "one replay error row is journaled for the broken family")
  assert.match(String(replayError!["detail"]), /hash mismatch/)
})

test("chain verification spans rotation generations", () => {
  const metricsDir = tmpDir()
  const state = { seq: 0, prevHash: "", epochLeaves: [], epochIndex: 0 }
  journalPass(metricsDir, "p1", state, `${JOURNAL}.1`)
  journalPass(metricsDir, "p2", state, `${JOURNAL}.1`)
  journalPass(metricsDir, "p3", state)
  assert.ok(fs.existsSync(path.join(metricsDir, `${JOURNAL}.1`)), "the fixture rotated")
  const ledger = createLedger(
    path.join(metricsDir, JOURNAL),
    64,
    2000,
    undefined,
    0,
    "reviewer",
    path.join(metricsDir, "opencode", "sessions"),
    undefined,
    true,
  )
  for (const sid of ["p1", "p2", "p3"]) {
    assert.equal(
      ledger.peek(sid)?.hasGatePass,
      true,
      `${sid}'s chained row restores across generations`,
    )
  }
})

test("forged row in a session sink is excluded; the shared file still replays", () => {
  const metricsDir = tmpDir()
  journalPass(metricsDir, "pShared")
  const sinkFile = path.join("opencode", "sessions", "pSink.jsonl")
  journalPass(metricsDir, "pSink", undefined, sinkFile)
  appendRawLine(metricsDir, sinkFile, forgedPass("pForged"))
  const ledger = createLedger(
    path.join(metricsDir, JOURNAL),
    64,
    2000,
    undefined,
    0,
    "reviewer",
    path.join(metricsDir, "opencode", "sessions"),
    undefined,
    true,
  )
  assert.equal(ledger.peek("pShared")?.hasGatePass, true, "the shared file's honest row restores")
  assert.equal(ledger.peek("pSink")?.hasGatePass, true, "the sink's honest row restores")
  assert.equal(ledger.peek("pForged")?.hasGatePass, undefined, "the sink's forged row is excluded")
})

test("verifyReplayFamily returns the verified prefix and detail on a broken fold", () => {
  const chained = JSON.stringify({
    ts: "t",
    type: "gate",
    sessionID: "p1",
    result: "PASS",
    seq: 0,
    prevHash: "",
    hash: "0".repeat(64),
  })
  const verdict = verifyReplayFamily([chained, forgedPass("p2")], "f")
  assert.equal(verdict.broken, true, "the self-declared hash does not verify")
  assert.match(verdict.detail, /hash mismatch/)
  assert.deepEqual(verdict.verified, [], "nothing verifies, so the prefix is empty")
  assert.equal(verdict.dropped, 2)
})

test("a broken chain without a journaler journals the detail on the legacy fallback", () => {
  const metricsDir = tmpDir()
  appendRawLine(
    metricsDir,
    JOURNAL,
    JSON.stringify({
      ts: "t",
      type: "gate",
      sessionID: "p1",
      result: "PASS",
      seq: 0,
      prevHash: "",
      hash: "0".repeat(64),
    }),
  )
  appendRawLine(metricsDir, JOURNAL, forgedPass("p2"))
  const ledger = createLedger(
    path.join(metricsDir, JOURNAL),
    64,
    2000,
    undefined,
    0,
    "reviewer",
    path.join(metricsDir, "opencode", "sessions"),
    undefined,
    true,
  )
  assert.equal(
    ledger.peek("p2")?.hasGatePass,
    undefined,
    "the unchained row after a chained row is excluded",
  )
  const journal = readLines(path.join(metricsDir, JOURNAL)).map(
    (l) => JSON.parse(l) as Record<string, unknown>,
  )
  const replayError = journal.find((e) => e["type"] === "replay" && e["error"] === true)
  assert.ok(replayError, "the legacy fallback journals the replay error row")
})

test("an epoch root/head mismatch cuts at the epoch row, not before it", () => {
  const metricsDir = tmpDir()
  // Six honest rows at epochEntries 2: p1,p2,epoch0,p3,p4,epoch1,p5,p6.
  const state = { seq: 0, prevHash: "", epochLeaves: [], epochIndex: 0 }
  for (const sid of ["p1", "p2", "p3", "p4", "p5", "p6"]) {
    journalPass(metricsDir, sid, state, JOURNAL, 2)
  }
  const lines = readLines(path.join(metricsDir, JOURNAL))
  // Corrupt the LAST epoch row's declared root and recompute its record hash
  // (and the tail's), so the per-record chain stays intact and the fold
  // breaks exactly on the epoch root/head check: the honest rows after the
  // broken epoch row must not verify either.
  const epochIdx = lines.map((l) => l.includes("chain-epoch")).lastIndexOf(true)
  assert.ok(epochIdx >= 0, "the fixture carries an epoch row")
  const tampered = [...lines]
  const epochRow = JSON.parse(tampered[epochIdx]!) as {
    seq: number
    prevHash: string
    hash: string
    ts: string
    [k: string]: unknown
  }
  const { seq: _s, prevHash: _p, hash: _h, ...epochPayload } = epochRow
  epochPayload["root"] = "not-the-root"
  const epochHash = recordHash(epochRow.prevHash, epochRow.ts, epochPayload)
  tampered[epochIdx] = JSON.stringify({
    ...epochPayload,
    seq: epochRow.seq,
    prevHash: epochRow.prevHash,
    hash: epochHash,
  })
  let prev = epochHash
  for (let i = epochIdx + 1; i < tampered.length; i++) {
    const row = JSON.parse(tampered[i]!) as {
      seq: number
      prevHash: string
      hash: string
      ts: string
      [k: string]: unknown
    }
    const { seq: s2, prevHash: _p2, hash: _h2, ...payload } = row
    const h = recordHash(prev, row.ts, payload)
    tampered[i] = JSON.stringify({ ...payload, seq: s2, prevHash: prev, hash: h })
    prev = h
  }
  const verdict = verifyReplayFamily(tampered, path.join(metricsDir, JOURNAL))
  assert.equal(verdict.broken, true)
  assert.match(verdict.detail, /epoch root\/head mismatch/)
  assert.deepEqual(
    verdict.verified,
    lines.slice(0, epochIdx),
    "only the rows before the broken epoch row verify",
  )
  assert.equal(verdict.dropped, tampered.length - epochIdx)
})

test("verifyReplayFamily folds an honest family ok and drops malformed lines", () => {
  const metricsDir = tmpDir()
  journalPass(metricsDir, "p1")
  const family = readLines(path.join(metricsDir, JOURNAL))
  const verdict = verifyReplayFamily(
    [...family, "{not json", "[1,2]", '{"x":1}'],
    path.join(metricsDir, JOURNAL),
  )
  assert.equal(verdict.broken, false)
  assert.deepEqual(verdict.verified, family, "only the chained rows verify")
  assert.equal(verdict.dropped, 3, "the malformed and ts-less lines are dropped")
})
