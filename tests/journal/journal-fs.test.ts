/**
 * @fileoverview Tests for the JSONL primitives in `src/journal/journal-fs.ts`
 * whose dedicated suites were deleted with the file journaler: the archive
 * prune's fail-open unlink path (the rotation-parity and lock suites cover
 * the rest).
 */

import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { repairTornTail, rotateIfLarge } from "../../src/journal/journal-fs.ts"

/** Creates an isolated temp directory for one test's fixtures. */
function scratch(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-journal-fs-"))
}

test("the archive prune tolerates an unremovable archive entry", () => {
  const dir = scratch()
  try {
    const file = path.join(dir, "j.jsonl")
    // An over-max file rotates; the outgoing oldest generation is archived.
    fs.writeFileSync(file, "x".repeat(40))
    fs.writeFileSync(`${file}.2`, "gen2")
    rotateIfLarge(file, 10, 2, 1)
    const archiveDir = path.join(dir, "archive")
    assert.ok(fs.existsSync(archiveDir), "the outgoing generation was archived")
    // An archive entry that cannot be unlinked (a directory in its place)
    // degrades the prune to a no-op instead of breaking rotation.
    const stale = fs
      .readdirSync(archiveDir)
      .filter((name) => name.endsWith(".gz"))
      .map((name) => path.join(archiveDir, name))[0]!
    fs.rmSync(stale)
    fs.mkdirSync(stale)
    fs.writeFileSync(file, "x".repeat(40))
    fs.writeFileSync(`${file}.2`, "gen2")
    assert.doesNotThrow(() => rotateIfLarge(file, 10, 2, 1))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("rotation skips symlinked generations and never rotates a symlinked live file", () => {
  const dir = scratch()
  try {
    // A symlinked generation is never promoted into the chain.
    const file = path.join(dir, "j.jsonl")
    const target = path.join(dir, "outside.jsonl")
    fs.writeFileSync(target, "outside")
    fs.writeFileSync(file, "x".repeat(40))
    fs.writeFileSync(`${file}.1`, "gen1")
    fs.unlinkSync(`${file}.1`)
    fs.symlinkSync(target, `${file}.1`)
    rotateIfLarge(file, 10, 2, 0)
    assert.equal(fs.existsSync(`${file}.2`), false, "the symlink was not promoted")
    // A symlinked live file is never renamed into the generation chain.
    const linked = path.join(dir, "k.jsonl")
    fs.symlinkSync(target, linked)
    rotateIfLarge(linked, 10, 2, 0)
    assert.equal(fs.readlinkSync(linked), target, "the live symlink was not renamed")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("the archive step skips a symlinked outgoing generation", () => {
  const dir = scratch()
  try {
    const file = path.join(dir, "j.jsonl")
    const target = path.join(dir, "outside.jsonl")
    fs.writeFileSync(target, "outside")
    fs.writeFileSync(file, "x".repeat(40))
    fs.writeFileSync(`${file}.2`, "gen2")
    fs.unlinkSync(`${file}.2`)
    fs.symlinkSync(target, `${file}.2`)
    rotateIfLarge(file, 10, 2, 1)
    assert.equal(fs.existsSync(path.join(dir, "archive")), false, "nothing was archived")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("the torn-tail repair separates a torn last line and no-ops otherwise", () => {
  const dir = scratch()
  try {
    const file = path.join(dir, "j.jsonl")
    // A torn last line gains one separating newline.
    fs.writeFileSync(file, '{"a":1')
    repairTornTail(file)
    assert.equal(fs.readFileSync(file, "utf8"), '{"a":1\n')
    // A complete tail is untouched.
    repairTornTail(file)
    assert.equal(fs.readFileSync(file, "utf8"), '{"a":1\n')
    // An empty file and a missing file are both no-ops.
    fs.writeFileSync(file, "")
    repairTornTail(file)
    assert.equal(fs.readFileSync(file, "utf8"), "")
    repairTornTail(path.join(dir, "missing.jsonl"))
    assert.equal(fs.existsSync(path.join(dir, "missing.jsonl")), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
