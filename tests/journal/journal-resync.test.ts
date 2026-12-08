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

test("a same-size rewrite of the newest row is caught by the tail-line check", () => {
  const { j, metricsDir } = chainedJournaler()
  const file = journalFile(metricsDir)
  j.journal({ kind: "a" })
  // Rewrite the newest row in place with the same byte length but a foreign
  // hash: size alone cannot detect this, so the equal-size fast path must
  // verify the last line against the recorded head and fall back.
  const line = fs.readFileSync(file, "utf8").trim()
  const forkLine = line
    .replace('"kind":"a"', '"kind":"x"')
    .replace(`"hash":"${JSON.parse(line).hash}"`, `"hash":"${"f".repeat(64)}"`)
  assert.equal(forkLine.length, line.length)
  fs.writeFileSync(file, `${forkLine}\n`)
  j.journal({ kind: "b" })
  const rows = readRows(file)
  // The fallback adopts the disk tail (the fork row) instead of forking.
  assert.equal(rows[1]!.seq, 1)
  assert.equal(rows[1]!.prevHash, "f".repeat(64))
})

test("an unchanged-size append takes the delta path, verified by epoch numbering", () => {
  const { j, metricsDir } = chainedJournaler({ epochEntries: 1 })
  const file = journalFile(metricsDir)
  j.journal({ kind: "e1" })
  j.journal({ kind: "e2" })
  // Rewrite the committed epoch numbers back to 0 (same byte length): the
  // in-memory epoch index is now ahead of anything a full tail scan of the
  // file would report. A foreign row then grows the file and continues the
  // in-memory head, so the delta fold keeps the in-memory epoch index while
  // the full-scan fallback would adopt the rewritten epoch row's number.
  const before = fs.readFileSync(file, "utf8")
  fs.writeFileSync(file, before.replace('"epoch":1', '"epoch":0'))
  const rows = readRows(file)
  appendForeignRow(file, { seq: 4, hash: rows[3]!.hash }, { kind: "theirs" })
  j.journal({ kind: "e3" })
  const epochRows = readRows(file).filter((r) => r.type === "chain-epoch")
  // The next epoch closes with the in-memory index (2), not the rewritten
  // disk row's (1): only the delta path produces this.
  assert.equal(epochRows[epochRows.length - 1]!.epoch, 2)
})

test("a delta ending in a chain-epoch row resets the window for the next epoch", () => {
  const { j, metricsDir } = chainedJournaler({ epochEntries: 2 })
  const file = journalFile(metricsDir)
  j.journal({ kind: "a" })
  const first = readRows(file)[0]!
  // A second host closes epoch 0 after this writer's first data row.
  appendForeignRow(
    file,
    { seq: 1, hash: first.hash },
    {
      type: "chain-epoch",
      source: "shared",
      epoch: 0,
      count: 1,
      root: merkleRoot([first.hash]),
      head: first.hash,
    },
  )
  j.journal({ kind: "b" })
  j.journal({ kind: "c" })
  const rows = readRows(file)
  const epochRows = rows.filter((r) => r.type === "chain-epoch")
  const closed = epochRows[epochRows.length - 1]!
  // The fold reset the window at the delta's epoch row, so the next epoch
  // closes over exactly this writer's two post-fold rows.
  assert.equal(closed.epoch, 1)
  assert.equal(closed.count, 2)
  assert.equal(closed.root, merkleRoot([rows[2]!.hash, rows[3]!.hash]))
  assert.equal(closed.head, rows[3]!.hash)
})

test("a torn delta tail is separated and the append continues the chain", () => {
  const { j, metricsDir } = chainedJournaler()
  const file = journalFile(metricsDir)
  j.journal({ kind: "a" })
  const first = readRows(file)[0]!
  // A foreign writer crashed mid-append: no trailing newline. The resync
  // separates the torn tail (the per-process repair memo cannot see a
  // foreign crash) and falls back to the full tail scan.
  fs.appendFileSync(file, JSON.stringify({ ts: now(), type: "legacy" }))
  j.journal({ kind: "b" })
  j.journal({ kind: "c" })
  const rows = readRows(file)
  assert.equal(rows[2]!.seq, 1)
  assert.equal(rows[2]!.prevHash, first.hash)
  assert.equal(rows[3]!.seq, 2)
  assert.equal(rows[3]!.prevHash, rows[2]!.hash)
  assert.equal(foldChain(toParsed(rows), "shared").status, "ok")
})

test("a last line longer than the tail window still revalidates on the fast path", () => {
  const { j, metricsDir } = chainedJournaler()
  const file = journalFile(metricsDir)
  j.journal({ kind: "a", blob: "x".repeat(10_000) })
  j.journal({ kind: "b" })
  const rows = readRows(file)
  assert.equal(rows[1]!.seq, 1)
  assert.equal(rows[1]!.prevHash, rows[0]!.hash)
  assert.equal(foldChain(toParsed(rows), "shared").status, "ok")
})

test("an empty file after a failed-append episode reseeds on the next append", () => {
  const { j, metricsDir } = chainedJournaler()
  const file = journalFile(metricsDir)
  j.journal({ kind: "a" })
  // The symlink episode leaves a cached chain whose size stamp is 0 and
  // whose head row never reached disk; replacing the symlink with an empty
  // file makes the next resync an unchanged-size (0) read of an empty tail.
  fs.rmSync(file)
  fs.symlinkSync(file, file)
  j.journal({ kind: "b" })
  fs.rmSync(file)
  fs.writeFileSync(file, "")
  j.journal({ kind: "c" })
  const rows = readRows(file)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.seq, 0)
  assert.equal(rows[0]!.prevHash, "")
})
