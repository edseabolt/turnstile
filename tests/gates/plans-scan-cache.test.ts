/**
 * @fileoverview Plans-scan cache tests: the stat-signature fast path (a hit
 * returns the cached scan object without rereading), every invalidation
 * branch (spec edit, add/remove, utimes-only touch, progress-only append),
 * the empty-dir sentinel key, and the fail-open throw on a chmod-unreadable
 * plan file.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import { createPlansScanCache } from "../../src/gates/plans-scan.ts"
import { PROGRESS_HEADER } from "../../src/gates/plan-region.ts"
import type { TurnstileConfig } from "../../src/util/types.ts"

const PLAN = [
  PROGRESS_HEADER,
  "",
  "- chunk-1 — DONE",
  "",
  "# Objective",
  "",
  "Close the gates.",
  "",
  "## Decomposition",
  "",
  "- chunk-1: do it",
  "",
].join("\n")

/** Creates a scratch plans dir with one plan file written. */
function scratchDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "plans-scan-cache-"))
}

/** Builds a minimal config whose plansDir is used directly. */
function config(): TurnstileConfig {
  return { plansDir: "." } as unknown as TurnstileConfig
}

test("plans-scan-cache: a signature hit returns the cached scan without rereading", () => {
  const dir = scratchDir()
  fs.writeFileSync(path.join(dir, "plan.md"), PLAN)
  const cache = createPlansScanCache(config())
  const s1 = cache.get(dir)
  const s2 = cache.get(dir)
  assert.equal(s2, s1)
})

test("plans-scan-cache: a spec edit invalidates and rebuilds the scan", () => {
  const dir = scratchDir()
  fs.writeFileSync(path.join(dir, "plan.md"), PLAN)
  const cache = createPlansScanCache(config())
  const s1 = cache.get(dir)
  fs.writeFileSync(path.join(dir, "plan.md"), PLAN.replace("Close the gates.", "Shut the gates."))
  const s2 = cache.get(dir)
  assert.notEqual(s2, s1)
  assert.notEqual(s2.key, s1.key)
  assert.notEqual(s2.fileKeys.get("plan.md"), s1.fileKeys.get("plan.md"))
})

test("plans-scan-cache: adding and removing a plan changes names and key", () => {
  const dir = scratchDir()
  fs.writeFileSync(path.join(dir, "plan.md"), PLAN)
  fs.writeFileSync(path.join(dir, "notes.txt"), "not a plan")
  const cache = createPlansScanCache(config())
  const s1 = cache.get(dir)
  assert.deepEqual(s1.names, ["plan.md"])
  fs.writeFileSync(path.join(dir, "second.md"), PLAN)
  const s2 = cache.get(dir)
  assert.deepEqual(s2.names, ["plan.md", "second.md"])
  assert.notEqual(s2.key, s1.key)
  fs.rmSync(path.join(dir, "second.md"))
  const s3 = cache.get(dir)
  assert.deepEqual(s3.names, ["plan.md"])
  assert.equal(s3.key, s1.key)
})

test("plans-scan-cache: a utimes-only touch rescans but keeps the key", () => {
  const dir = scratchDir()
  fs.writeFileSync(path.join(dir, "plan.md"), PLAN)
  const cache = createPlansScanCache(config())
  const s1 = cache.get(dir)
  const past = new Date(Date.now() - 60_000)
  fs.utimesSync(path.join(dir, "plan.md"), past, past)
  const s2 = cache.get(dir)
  assert.notEqual(s2, s1)
  assert.equal(s2.key, s1.key)
})

test("plans-scan-cache: a progress-only append rebuilds with fresh wholeFileKeys and an unchanged key", () => {
  const dir = scratchDir()
  fs.writeFileSync(path.join(dir, "plan.md"), PLAN)
  const cache = createPlansScanCache(config())
  const s1 = cache.get(dir)
  fs.writeFileSync(
    path.join(dir, "plan.md"),
    PLAN.replace("- chunk-1 — DONE", "- chunk-1 — DONE\n- chunk-2 — DONE"),
  )
  const s2 = cache.get(dir)
  assert.notEqual(s2, s1)
  assert.equal(s2.key, s1.key)
  assert.notEqual(s2.wholeFileKeys.get("plan.md"), s1.wholeFileKeys.get("plan.md"))
})

test("plans-scan-cache: an empty dir keys on the empty sentinel", () => {
  const dir = scratchDir()
  const cache = createPlansScanCache(config())
  const scan = cache.get(dir)
  assert.equal(scan.key, "empty")
  assert.equal(scan.names.length, 0)
  assert.equal(scan.decompFile, null)
})

test("plans-scan-cache: a chmod-unreadable plan throws instead of serving a stale hit", () => {
  if (process.getuid?.() === 0) return
  const dir = scratchDir()
  const file = path.join(dir, "plan.md")
  fs.writeFileSync(file, PLAN)
  const cache = createPlansScanCache(config())
  cache.get(dir)
  fs.chmodSync(file, 0o000)
  try {
    assert.throws(() => cache.get(dir))
  } finally {
    fs.chmodSync(file, 0o644)
  }
})

test("plans-scan-cache: a shared cell never serves one dir's scan for another", () => {
  // Two dirs whose files share a name, a byte size, and one explicit mtime
  // have identical stat signatures; the cache identity must still tell the
  // dirs apart, or the second dir receives the first dir's scan (its
  // decomposition content included).
  const stamp = new Date(1_700_000_000_000)
  const dirA = scratchDir()
  const dirB = scratchDir()
  fs.writeFileSync(path.join(dirA, "plan.md"), "## Decomposition")
  fs.writeFileSync(path.join(dirB, "plan.md"), "# Not Decomp    ")
  fs.utimesSync(path.join(dirA, "plan.md"), stamp, stamp)
  fs.utimesSync(path.join(dirB, "plan.md"), stamp, stamp)
  const cache = createPlansScanCache(config())
  const scanA = cache.get(dirA)
  const scanB = cache.get(dirB)
  assert.deepEqual([...scanA.decomp], ["plan.md"])
  assert.deepEqual([...scanB.decomp], [])
  assert.notEqual(scanB, scanA)
  // Returning to dir A still reports A's own content (the single-entry cell
  // rebuilds after a dir switch, but never serves B's scan for A).
  const scanAAgain = cache.get(dirA)
  assert.deepEqual([...scanAAgain.decomp], ["plan.md"])
  assert.equal(scanAAgain.key, scanA.key)
  assert.notEqual(scanAAgain, scanB)
})
