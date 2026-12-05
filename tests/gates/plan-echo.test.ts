/**
 * @fileoverview Plan-echo reader tests: `Gates.planEchoText`, the fail-open
 * reader that concatenates a round's named plan files for marker-echo
 * suppression. Covers the readable path, dedup and concatenation, the
 * missing-file skip (silent), the unreadable-plans-dir journal row, the
 * oversize bound, and the echo cache (hit without re-read, stat-mismatch
 * re-read).
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as path from "node:path"

import { createGates } from "../../src/gates/gates.ts"
import { defaultConfig } from "../../src/config/config.ts"
import type { Journaler } from "../../src/journal/journal.ts"
import type { TurnstileConfig } from "../../src/util/types.ts"
import { tmpDir } from "../support/helpers.ts"

/** A journaler stub collecting journal rows for asserts. */
function journalStub(): { journaler: Journaler; rows: Array<Record<string, unknown>> } {
  const rows: Array<Record<string, unknown>> = []
  return {
    journaler: {
      journal: (e: Record<string, unknown>): void => {
        rows.push(e)
      },
      traceEvent: (): void => {},
    } as unknown as Journaler,
    rows,
  }
}

/** A config bound to a temp project dir with a `.opencode/plans` directory. */
function projectWithPlans(): { config: TurnstileConfig; project: string; plans: string } {
  const project = tmpDir()
  const plans = path.join(project, ".opencode", "plans")
  fs.mkdirSync(plans, { recursive: true })
  return { config: defaultConfig({}) as TurnstileConfig, project, plans }
}

/** Readable plans concatenate in name order, deduped. */
test("planEchoText reads and concatenates the named plans, deduped", () => {
  const { config, project, plans } = projectWithPlans()
  fs.writeFileSync(path.join(plans, "a.md"), "alpha\n")
  fs.writeFileSync(path.join(plans, "b.md"), "beta\n")
  const { journaler } = journalStub()
  const gates = createGates(config, journaler)
  assert.equal(gates.planEchoText(project, ["a.md", "b.md", "a.md"]), "alpha\n\nbeta\n")
})

/** No names (or no readable plan) yields the empty string. */
test("planEchoText returns empty for no names", () => {
  const { config, project } = projectWithPlans()
  const { journaler } = journalStub()
  const gates = createGates(config, journaler)
  assert.equal(gates.planEchoText(project, []), "")
})

/** A named plan that does not exist is skipped silently (no error row). */
test("planEchoText skips a missing plan without journaling", () => {
  const { config, project, plans } = projectWithPlans()
  fs.writeFileSync(path.join(plans, "a.md"), "alpha\n")
  const { journaler, rows } = journalStub()
  const gates = createGates(config, journaler)
  assert.equal(gates.planEchoText(project, ["missing.md", "a.md"]), "alpha\n")
  assert.equal(rows.length, 0)
})

/** An unreadable plans dir fails open and journals the error. */
test("planEchoText fails open and journals on an unreadable plans dir", () => {
  const { config, project } = projectWithPlans()
  // Replace the plans dir with a regular file: every stat fails non-ENOENT.
  const plans = path.join(project, ".opencode", "plans")
  fs.rmdirSync(plans)
  fs.writeFileSync(plans, "not a dir")
  const { journaler, rows } = journalStub()
  const gates = createGates(config, journaler)
  assert.equal(gates.planEchoText(project, ["a.md"]), "")
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.type, "error")
})

/** A plan over the 1 MiB bound contributes nothing. */
test("planEchoText skips an oversized plan", () => {
  const { config, project, plans } = projectWithPlans()
  fs.writeFileSync(path.join(plans, "big.md"), "x".repeat(1024 * 1024 + 1))
  fs.writeFileSync(path.join(plans, "small.md"), "tiny\n")
  const { journaler } = journalStub()
  const gates = createGates(config, journaler)
  assert.equal(gates.planEchoText(project, ["big.md", "small.md"]), "tiny\n")
})

/** A second call within the same mtime hits the cache (same text, no error). */
test("planEchoText cache-hits an unchanged plan", () => {
  const { config, project, plans } = projectWithPlans()
  const file = path.join(plans, "a.md")
  fs.writeFileSync(file, "alpha\n")
  const { journaler, rows } = journalStub()
  const gates = createGates(config, journaler)
  assert.equal(gates.planEchoText(project, ["a.md"]), "alpha\n")
  assert.equal(gates.planEchoText(project, ["a.md"]), "alpha\n")
  assert.equal(rows.length, 0)
})

/** A stat mismatch (edited file) re-reads the new content. */
test("planEchoText re-reads a plan whose stat changed", () => {
  const { config, project, plans } = projectWithPlans()
  const file = path.join(plans, "a.md")
  fs.writeFileSync(file, "alpha\n")
  const { journaler } = journalStub()
  const gates = createGates(config, journaler)
  assert.equal(gates.planEchoText(project, ["a.md"]), "alpha\n")
  fs.writeFileSync(file, "alpha\nbeta\n")
  assert.equal(gates.planEchoText(project, ["a.md"]), "alpha\nbeta\n")
})
