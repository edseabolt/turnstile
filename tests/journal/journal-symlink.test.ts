/**
 * @fileoverview Symlink-rejection tests for rotation and archiving: a
 * symlinked journal file or generation is never renamed into the generation
 * chain and never read into the archive; the hostile target is skipped
 * (fail-open) and its content stays untouched.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as path from "node:path"

import { rotateIfLarge } from "../../src/journal/journal-sinks.ts"
import { tmpDir } from "../support/helpers.ts"

test("rotation skips a symlinked live file", () => {
  const dir = tmpDir()
  const target = path.join(dir, "target.txt")
  fs.writeFileSync(target, "x".repeat(100))
  const file = path.join(dir, "turnstile.jsonl")
  fs.symlinkSync(target, file)
  assert.doesNotThrow(() => rotateIfLarge(file, 10, 2, 0))
  assert.equal(fs.existsSync(`${file}.1`), false, "the symlink was never promoted to a generation")
  assert.equal(fs.readFileSync(target, "utf8").length, 100, "the target content is untouched")
})

test("rotation skips a symlinked generation", () => {
  const dir = tmpDir()
  const file = path.join(dir, "j.jsonl")
  fs.writeFileSync(file, "x".repeat(100))
  const victim = path.join(dir, "victim.txt")
  fs.writeFileSync(victim, "victim")
  fs.symlinkSync(victim, `${file}.1`)
  assert.doesNotThrow(() => rotateIfLarge(file, 10, 2, 0))
  assert.equal(fs.existsSync(`${file}.2`), false, "the symlinked generation was never shifted")
  assert.equal(fs.readFileSync(victim, "utf8"), "victim", "the target content is untouched")
})

test("archiving skips a symlinked generation", () => {
  const dir = tmpDir()
  const file = path.join(dir, "j.jsonl")
  fs.writeFileSync(file, "x".repeat(100))
  const victim = path.join(dir, "victim.txt")
  fs.writeFileSync(victim, "secret")
  fs.symlinkSync(victim, `${file}.2`)
  assert.doesNotThrow(() => rotateIfLarge(file, 10, 2, 5))
  assert.equal(fs.existsSync(path.join(dir, "archive")), false, "nothing was archived")
  assert.equal(fs.readFileSync(victim, "utf8"), "secret", "the target was never read")
})
