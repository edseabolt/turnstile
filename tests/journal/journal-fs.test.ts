/**
 * @fileoverview Tests for the surviving JSONL primitives in
 * `src/journal/journal-fs.ts`: the torn-tail repair (torn, complete, empty,
 * and missing tails) and the append's symlink refusal.
 */

import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { appendLine, repairTornTail } from "../../src/journal/journal-fs.ts"

/** Creates an isolated temp directory for one test's fixtures. */
function scratch(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-journal-fs-"))
}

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

test("appendLine drops the row when the target is a symlink", () => {
  const dir = scratch()
  try {
    const target = path.join(dir, "outside.jsonl")
    fs.writeFileSync(target, "kept\n")
    const link = path.join(dir, "j.jsonl")
    fs.symlinkSync(target, link)
    appendLine(link, "hello")
    assert.equal(fs.readFileSync(target, "utf8"), "kept\n", "the symlink target is untouched")
    assert.equal(fs.existsSync(link), true, "the link itself is untouched")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
