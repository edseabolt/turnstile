/**
 * @fileoverview Plan-echo reader tests: `Gates.planEchoText`, the fail-open
 * reader that concatenates a round's named plan rows for marker-echo
 * suppression. Covers the readable path, dedup and concatenation, the
 * missing-name skip (silent), the unreadable-plan-store journal row, the
 * oversize bound, and the echo cache (hit without a re-scan, re-seeded
 * content re-read).
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import * as path from "node:path"

import { createGates } from "../../src/gates/gates.ts"
import { defaultConfig } from "../../src/config/config.ts"
import type { TurnstileConfig } from "../../src/util/types.ts"
import { journalEntries, seedDraftPlans, testJournaler, tmpDir } from "../support/helpers.ts"

/** The build's approvals-table DDL, restoring a dropped table. */
const APPROVALS_DDL = `CREATE TABLE IF NOT EXISTS approvals (
  harness TEXT NOT NULL, project TEXT NOT NULL, key TEXT NOT NULL,
  name TEXT NOT NULL, scheme TEXT, updated_at TEXT NOT NULL,
  created_at TEXT, plan TEXT, provenance TEXT, PRIMARY KEY (harness, project, key))`

/** A config bound to a temp project dir and a temp home holding its plan
 *  rows (the DB-backed plan fixtures). */
function projectWithPlans(): { config: TurnstileConfig; project: string; home: string } {
  const project = tmpDir()
  const home = tmpDir()
  return { config: defaultConfig({}) as TurnstileConfig, project, home }
}

/** Readable plans concatenate in name order, deduped. */
test("planEchoText reads and concatenates the named plans, deduped", () => {
  const { config, project, home } = projectWithPlans()
  seedDraftPlans(home, project, { "a.md": "alpha\n", "b.md": "beta\n" })
  const gates = createGates(config, testJournaler(home))
  assert.equal(gates.planEchoText(project, ["a.md", "b.md", "a.md"]), "alpha\n\nbeta\n")
})

/** No names (or no readable plan) yields the empty string. */
test("planEchoText returns empty for no names", () => {
  const { config, project, home } = projectWithPlans()
  const gates = createGates(config, testJournaler(home))
  assert.equal(gates.planEchoText(project, []), "")
})

/** A named plan that does not exist is skipped silently (no error row). */
test("planEchoText skips a missing plan without journaling", () => {
  const { config, project, home } = projectWithPlans()
  seedDraftPlans(home, project, { "a.md": "alpha\n" })
  const gates = createGates(config, testJournaler(home))
  assert.equal(gates.planEchoText(project, ["missing.md", "a.md"]), "alpha\n")
  assert.equal(journalEntries(home).length, 0)
})

/** An unreadable plan store fails open and journals the error. */
test("planEchoText fails open and journals on an unreadable plan store", () => {
  const { config, project, home } = projectWithPlans()
  seedDraftPlans(home, project, { "a.md": "alpha\n" })
  const gates = createGates(config, testJournaler(home))
  // Drop the approvals table: every store read throws on the live handle.
  const raw = new DatabaseSync(path.join(home, "turnstile.db"))
  raw.exec("DROP TABLE approvals")
  assert.equal(gates.planEchoText(project, ["a.md"]), "")
  raw.exec(APPROVALS_DDL)
  raw.close()
  const errors = journalEntries(home).filter((e) => e.type === "error")
  assert.equal(errors.length, 1)
})

/** A plan over the 1 MiB bound contributes nothing. */
test("planEchoText skips an oversized plan", () => {
  const { config, project, home } = projectWithPlans()
  seedDraftPlans(home, project, {
    "big.md": "x".repeat(1024 * 1024 + 1),
    "small.md": "tiny\n",
  })
  const gates = createGates(config, testJournaler(home))
  assert.equal(gates.planEchoText(project, ["big.md", "small.md"]), "tiny\n")
})

/** A second call within the same scan signature hits the cache (same text,
 *  no error). */
test("planEchoText cache-hits an unchanged plan", () => {
  const { config, project, home } = projectWithPlans()
  seedDraftPlans(home, project, { "a.md": "alpha\n" })
  const gates = createGates(config, testJournaler(home))
  assert.equal(gates.planEchoText(project, ["a.md"]), "alpha\n")
  assert.equal(gates.planEchoText(project, ["a.md"]), "alpha\n")
  assert.equal(journalEntries(home).length, 0)
})

/** Re-seeding a plan's body (the edit analogue) is picked up on the next
 *  read: the new content is echoed. */
test("planEchoText re-reads a plan whose content was re-seeded", () => {
  const { config, project, home } = projectWithPlans()
  seedDraftPlans(home, project, { "a.md": "alpha\n" })
  const gates = createGates(config, testJournaler(home))
  assert.equal(gates.planEchoText(project, ["a.md"]), "alpha\n")
  seedDraftPlans(home, project, { "a.md": "alpha\nbeta\n" })
  assert.equal(gates.planEchoText(project, ["a.md"]), "alpha\nbeta\n")
})
