/**
 * @fileoverview Journal tail-delta resync tests: the incremental head
 * revalidation between chained appends (unchanged size means no read; a
 * grown file folds only the new bytes) and every fallback branch (missing
 * or shrank file, malformed delta, non-continuing delta, corrupt epoch or
 * seq fields, unstattable file) producing the same chain continuation as
 * the full tail scan.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as path from "node:path"

import { foldChain, merkleRoot, recordHash } from "../../src/journal/chain.ts"
import type { ParsedRow } from "../../src/journal/chain.ts"
import { createJournaler, now } from "../../src/journal/journal.ts"
import { tmpDir } from "../support/helpers.ts"

/** Builds a journaler bound to a temp metrics dir, writing to the shared
 *  journal file only.
 *  @param opts Optional overrides: `epochEntries` (default 8).
 *  @returns The journaler and its metrics dir. */
function chainedJournaler(opts?: { epochEntries?: number }): {
  j: ReturnType<typeof createJournaler>
  metricsDir: string
} {
  const metricsDir = tmpDir()
  const j = createJournaler({
    metricsDir: path.join(metricsDir, "opencode"),
    trace: false,
    maxBytes: 5 * 1024 * 1024,
    maxGenerations: 5,
    archiveGenerations: 0,
    rotateEveryEntries: 512,
    tamper: { enabled: true, epochEntries: opts?.epochEntries ?? 8 },
  })
  return { j, metricsDir }
}

/** The shared journal file path inside a test metrics dir.
 *  @param metricsDir The test metrics dir.
 *  @returns The absolute journal file path. */
function journalFile(metricsDir: string): string {
  return path.join(metricsDir, "opencode", "turnstile.jsonl")
}

/** Reads a JSONL file's parsed object lines, oldest-first.
 *  @param file The file to read.
 *  @returns The parsed entries ([] when the file is missing). */
function readRows(file: string): Array<Record<string, any>> {
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, any>]
      } catch {
        return [] // malformed lines are inert to these assertions
      }
    })
}

/** Converts raw journal rows into the fold's ParsedRow shape.
 *  @param rows The raw rows.
 *  @returns The rows with payload separated from the chain fields. */
function toParsed(rows: Array<Record<string, any>>): ParsedRow[] {
  return rows.map((r) => {
    const { seq, prevHash, hash, ...payload } = r
    return { ts: payload.ts, payload, seq, prevHash, hash }
  })
}

/** Appends one honestly hashed chained row to the file, exactly as a second
 *  live host sharing the metrics dir would produce it.
 *  @param file The journal file to append to.
 *  @param prev The chain head to continue (the next seq and its hash).
 *  @param data The row payload fields (a `ts` is added).
 *  @returns The appended row, chain fields included. */
function appendForeignRow(
  file: string,
  prev: { seq: number; hash: string },
  data: Record<string, unknown>,
): Record<string, unknown> {
  const ts = now()
  const payload = { ...data, ts }
  const row = {
    ...payload,
    seq: prev.seq,
    prevHash: prev.hash,
    hash: recordHash(prev.hash, ts, payload),
  }
  fs.appendFileSync(file, JSON.stringify(row) + "\n")
  return row
}

test("consecutive appends by one journaler continue the chain", () => {
  const { j, metricsDir } = chainedJournaler()
  const file = journalFile(metricsDir)
  j.journal({ kind: "a" })
  j.journal({ kind: "b" })
  const rows = readRows(file)
  assert.equal(rows.length, 2)
  assert.equal(rows[0]!.seq, 0)
  assert.equal(rows[1]!.seq, 1)
  assert.equal(rows[1]!.prevHash, rows[0]!.hash)
  assert.equal(foldChain(toParsed(rows), "shared").status, "ok")
})

test("rows appended by another host between appends are folded from the delta", () => {
  const { j, metricsDir } = chainedJournaler()
  const file = journalFile(metricsDir)
  j.journal({ kind: "mine" })
  const first = readRows(file)[0]!
  appendForeignRow(file, { seq: 1, hash: first.hash }, { kind: "theirs" })
  j.journal({ kind: "mine-2" })
  const rows = readRows(file)
  assert.equal(rows[2]!.seq, 2)
  assert.equal(rows[2]!.prevHash, rows[1]!.hash)
  assert.equal(foldChain(toParsed(rows), "shared").status, "ok")
})

test("unchained rows in the delta are skipped and never fork the chain", () => {
  const { j, metricsDir } = chainedJournaler()
  const file = journalFile(metricsDir)
  j.journal({ kind: "a" })
  const first = readRows(file)[0]!
  fs.appendFileSync(file, JSON.stringify({ ts: now(), type: "legacy" }) + "\n")
  j.journal({ kind: "b" })
  const rows = readRows(file)
  assert.equal(rows[2]!.seq, 1)
  assert.equal(rows[2]!.prevHash, first.hash)
  assert.equal(foldChain(toParsed(rows), "shared").status, "ok")
})

test("a malformed line in the delta falls back to the full tail scan", () => {
  const { j, metricsDir } = chainedJournaler()
  const file = journalFile(metricsDir)
  j.journal({ kind: "a" })
  const first = readRows(file)[0]!
  // An unchained legacy row on top of the malformed line: the fallback tail
  // scan must skip the unchained row, reject at the malformed line, and
  // reseed past both.
  fs.appendFileSync(file, "not json\n")
  fs.appendFileSync(file, JSON.stringify({ ts: now(), type: "legacy" }) + "\n")
  j.journal({ kind: "b" })
  const rows = readRows(file)
  assert.equal(rows.length, 3) // the malformed line parses to nothing
  assert.equal(rows[2]!.seq, 1)
  assert.equal(rows[2]!.prevHash, first.hash)
  assert.equal(foldChain(toParsed(rows), "shared").status, "ok")
})

test("a delta that does not continue the in-memory head falls back", () => {
  const { j, metricsDir } = chainedJournaler()
  const file = journalFile(metricsDir)
  j.journal({ kind: "a" })
  // A foreign fork row: chained shape, but it continues nothing this
  // writer knows. The delta rejects it; the fallback adopts the disk tail.
  fs.appendFileSync(
    file,
    JSON.stringify({ ts: now(), kind: "fork", seq: 99, prevHash: "x", hash: "y" }) + "\n",
  )
  j.journal({ kind: "b" })
  const rows = readRows(file)
  assert.equal(rows[2]!.seq, 100)
  assert.equal(rows[2]!.prevHash, "y")
})

test("a corrupt epoch field in the delta falls back", () => {
  const { j, metricsDir } = chainedJournaler()
  const file = journalFile(metricsDir)
  j.journal({ kind: "a" })
  const first = readRows(file)[0]!
  const ts = now()
  const payload = { ts, type: "chain-epoch", source: "shared", epoch: "zero" }
  appendForeignRow(file, { seq: 1, hash: first.hash }, payload)
  j.journal({ kind: "b" })
  const rows = readRows(file)
  assert.equal(rows[2]!.seq, 2)
  assert.equal(rows[2]!.prevHash, rows[1]!.hash)
})

test("a chain-epoch row in the delta advances the epoch index", () => {
  const { j, metricsDir } = chainedJournaler({ epochEntries: 8 })
  const file = journalFile(metricsDir)
  j.journal({ kind: "a" })
  const first = readRows(file)[0]!
  // A second host closes epoch 0 with an honestly hashed commit row.
  const ts = now()
  const payload = {
    ts,
    type: "chain-epoch",
    source: "shared",
    epoch: 0,
    count: 1,
    root: merkleRoot([first.hash]),
    head: first.hash,
  }
  const epochRow = appendForeignRow(file, { seq: 1, hash: first.hash }, payload)
  j.journal({ kind: "b" })
  const rows = readRows(file)
  assert.equal(rows[2]!.seq, 2)
  assert.equal(rows[2]!.prevHash, epochRow.hash)
  assert.equal(foldChain(toParsed(rows), "shared").status, "ok")
})

test("a chained delta row without a numeric seq falls back", () => {
  const { j, metricsDir } = chainedJournaler()
  const file = journalFile(metricsDir)
  j.journal({ kind: "a" })
  // A chained row whose seq is not a number: the full tail scan rejects the
  // whole file, so the delta path must reject identically and reseed. The
  // bad row stays on disk (nothing rewrites it), so the observable fallback
  // behavior is the reseed adopting its hash with the seq unchanged.
  fs.appendFileSync(
    file,
    JSON.stringify({ ts: now(), kind: "x", hash: "deadbeef", seq: "one" }) + "\n",
  )
  j.journal({ kind: "b" })
  const rows = readRows(file)
  assert.equal(rows[2]!.seq, 1)
  assert.equal(rows[2]!.prevHash, "deadbeef")
  assert.doesNotThrow(() => j.journal({ kind: "c" }))
})

test("a replaced-or-rotated file falls back to the full tail scan", () => {
  const { j, metricsDir } = chainedJournaler()
  const file = journalFile(metricsDir)
  j.journal({ kind: "a" })
  const first = readRows(file)[0]!
  fs.renameSync(file, `${file}.1`)
  j.journal({ kind: "b" })
  const rows = readRows(file)
  assert.equal(rows[0]!.seq, 1)
  assert.equal(rows[0]!.prevHash, first.hash)
})

test("a vanished journal file reseeds and the append still lands", () => {
  const { j, metricsDir } = chainedJournaler()
  const file = journalFile(metricsDir)
  j.journal({ kind: "a" })
  fs.rmSync(file)
  j.journal({ kind: "b" })
  const rows = readRows(file)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.seq, 0)
  assert.equal(rows[0]!.prevHash, "")
})

test("a file truncated back to the chain head revalidates without reseeding", () => {
  const { j, metricsDir } = chainedJournaler()
  const file = journalFile(metricsDir)
  j.journal({ kind: "a" })
  j.journal({ kind: "b" })
  // Shrink the file to its newest row alone: smaller than the recorded
  // size (delta undecided), but the tail still equals the in-memory head.
  const lines = fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
  fs.writeFileSync(file, `${lines[lines.length - 1]!}\n`)
  j.journal({ kind: "c" })
  const rows = readRows(file)
  assert.equal(rows.length, 2)
  assert.equal(rows[0]!.seq, 1)
  assert.equal(rows[1]!.seq, 2)
  assert.equal(rows[1]!.prevHash, rows[0]!.hash)
  // The file lost its genesis row, so the surviving pair folds as a trust
  // root, the same verdict a pruned rotation family gets.
  assert.equal(foldChain(toParsed(rows), "shared", { chainRootAtStart: true }).status, "ok")
})

test("an unstattable journal file keeps the append fail-open and the next resync on the fallback path", () => {
  const { j, metricsDir } = chainedJournaler()
  const file = journalFile(metricsDir)
  j.journal({ kind: "a" })
  // Self-referential symlink: stat and open both fail, so the size stamp
  // records nothing and every read path falls back; the append must still
  // land fail-open without following or replacing the symlink.
  fs.rmSync(file)
  fs.symlinkSync(file, file)
  assert.doesNotThrow(() => j.journal({ kind: "b" }))
  assert.equal(fs.readlinkSync(file), file)
})
