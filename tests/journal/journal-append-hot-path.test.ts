/**
 * @fileoverview Hot-path amortization tests for `appendLine`: the parent
 * directory is ensured once per process, the torn-tail repair runs once per
 * file per process, a vanished directory is re-ensured via the retry-once
 * path, unwritable paths stay silent (fail-open), and a symlinked journal
 * file is never appended to. The guarded (chained) append shares the same
 * per-process directory memo and stays silent when the parent cannot be
 * created.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as path from "node:path"

import { appendLine } from "../../src/journal/journal-sinks.ts"
import { createJournaler } from "../../src/journal/journal.ts"
import { tmpDir } from "../support/helpers.ts"

test("appendLine repairs the torn tail on the first write and not again", () => {
  const file = path.join(tmpDir(), "torn.jsonl")
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '{"ts":"t"') // torn tail, no newline
  appendLine(file, "first")
  assert.equal(fs.readFileSync(file, "utf8"), '{"ts":"t"\nfirst\n') // repaired once
  fs.appendFileSync(file, '{"torn":') // simulate a new torn tail mid-session
  appendLine(file, "second")
  // NOT repaired again: the new torn tail merges onto the appended line.
  assert.match(fs.readFileSync(file, "utf8"), /\{"torn":second\n/)
})

test("appendLine re-ensures the directory when it disappears mid-session", () => {
  const dir = path.join(tmpDir(), "vanish")
  const file = path.join(dir, "j.jsonl")
  appendLine(file, "one")
  fs.rmSync(dir, { recursive: true })
  appendLine(file, "two")
  // rmSync removed the file with the directory; the retry recreates both.
  assert.equal(fs.readFileSync(file, "utf8"), "two\n")
})

test("appendLine still swallows an unwritable path (fail-open)", () => {
  const blocker = path.join(tmpDir(), "notadir")
  fs.writeFileSync(blocker, "x")
  appendLine(path.join(blocker, "child.jsonl"), "hello")
  assert.equal(fs.existsSync(path.join(blocker, "child.jsonl")), false)
})

test("appendLine skips a symlinked journal file without throwing", () => {
  const dir = tmpDir()
  const target = path.join(dir, "target.txt")
  fs.writeFileSync(target, "")
  const file = path.join(dir, "turnstile.jsonl")
  fs.symlinkSync(target, file)
  assert.doesNotThrow(() => appendLine(file, "row"))
  assert.equal(fs.readFileSync(target, "utf8"), "", "the symlink target was never written")
  assert.equal(fs.existsSync(file), true, "the symlink itself stays in place")
})

/** The guarded (chained) append ensures the journal's parent directory at
 *  most once per process (the shared `ensuredDirs` memo). The memo is made
 *  observable by removing the directory after the first append: the second
 *  append then skips the re-ensure, so the lock mkdir fails and the append
 *  degrades through the lock-unavailable path (both rows still land,
 *  fail-open). An un-memoized ensure would silently recreate the directory
 *  before the lock and no error row would exist. */
test("the guarded append memoizes the parent-directory ensure across appends", () => {
  const dir = tmpDir()
  const journaler = createJournaler({
    metricsDir: dir,
    trace: false,
    maxBytes: 1_000_000,
    maxGenerations: 3,
    archiveGenerations: 0,
    rotateEveryEntries: 1000,
    tamper: { enabled: true, epochEntries: 100 },
  })
  const row = { type: "gate", sessionID: "p1", result: "PASS" }
  journaler.journal(row)
  fs.rmSync(dir, { recursive: true })
  journaler.journal(row)
  const lines = fs
    .readFileSync(path.join(dir, "turnstile.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>)
  assert.ok(
    lines.some(
      (e) => typeof e.error === "string" && String(e.error).includes("append lock unavailable"),
    ),
    "the memoized ensure skipped the re-ensure: the lock mkdir failed once",
  )
  assert.equal(
    lines.filter((e) => e.type === "gate").length,
    1,
    "the second row landed (fail-open via the retry path; the first was removed with the dir)",
  )
})

/** The guarded append stays silent (fail-open) when the parent directory
 *  cannot be created: the memoized ensure swallows the mkdir failure and no
 *  row is written. */
test("the guarded append swallows an uncreatable parent directory", () => {
  const blocker = path.join(tmpDir(), "notadir")
  fs.writeFileSync(blocker, "x")
  const journaler = createJournaler({
    metricsDir: blocker,
    trace: false,
    maxBytes: 1_000_000,
    maxGenerations: 3,
    archiveGenerations: 0,
    rotateEveryEntries: 1000,
    tamper: { enabled: true, epochEntries: 100 },
  })
  assert.doesNotThrow(() => journaler.journal({ type: "gate", sessionID: "p1", result: "PASS" }))
  assert.equal(fs.existsSync(`${blocker}/turnstile.jsonl`), false, "no row was written")
})
