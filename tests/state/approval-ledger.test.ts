/**
 * @fileoverview Durable approved-plan store tests: the `approvals` table
 * records project-scoped, scheme-tagged plan identities keyed by content
 * key, the probe matches a plan under either key scheme (spec-region or
 * legacy whole-file) and transparently re-keys a content-verified legacy
 * record to the current scheme (journaled `plan-rekey`), a corrupt stored
 * record sanitizes away, and the store fails open (journaling one
 * `approval ledger:` error) when a port read or write fails.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"

import { createLedgerForConfig, type GateLedger } from "../../src/state/ledger.ts"
import { defaultConfig } from "../../src/config/config.ts"
import { journalEntries, symlinkedProjectDir, testJournaler, tmpDir } from "../support/helpers.ts"
import type { Journaler } from "../../src/journal/journal.ts"
import type { ApprovalRow } from "../../src/journal/store.ts"

/**
 * A well-shaped sha256-hex content key with a stable, readable character.
 * @param c The single character to repeat to the 64-hex-char length.
 * @returns A 64-char hex string.
 */
function keyOf(c: string): string {
  return c.repeat(64)
}

/**
 * Boots a ledger over a fresh temp metrics dir (empty journal).
 * @param metricsDir The temp metrics dir.
 * @returns The booted ledger.
 */
function boot(metricsDir: string): GateLedger {
  return createLedgerForConfig(
    { ...defaultConfig({}), home: metricsDir },
    testJournaler(metricsDir),
  )
}

/**
 * The project scope token the durable store derives for a project directory
 * (the same 16-hex sha256 truncation the ledger's project identity uses; the
 * table is keyed by it, so the tests need it for direct row reads).
 * @param projectDir The project directory.
 * @returns The 16-hex-char scope token.
 */
function scopeOf(projectDir: string): string {
  // The tests call the ledger's record and probe APIs directly, so the scope
  // mirror applies the same canonicalization the ledger's project identity
  // does (resolve, then realpath through symlinks).
  return createHash("sha256")
    .update(fs.realpathSync(path.resolve(projectDir)))
    .digest("hex")
    .slice(0, 16)
}

/**
 * Boots a ledger over an explicit journaler, so a test can inject failures
 * into the store the ledger actually reads and writes.
 * @param journaler The journaler to boot over.
 * @returns The booted ledger.
 */
function bootWith(journaler: Journaler): GateLedger {
  return createLedgerForConfig({ ...defaultConfig({}) }, journaler)
}

/**
 * Reads one stored approval row through the port (null when absent).
 * @param metricsDir The temp metrics dir the ledger's journaler lives in.
 * @param project The project scope token.
 * @param key The content key.
 * @returns The stored row, or null.
 */
function storedRecord(metricsDir: string, project: string, key: string) {
  return testJournaler(metricsDir).store.getApproval("opencode", project, key)
}

/**
 * Seeds one approval row directly through the port, the way a pre-upgrade
 * writer or another host would have left it. The row identity is the `key`
 * argument; the record object supplies the plan name, the project scope, and
 * the optional scheme tag (its `key` field is inert, kept so the call sites
 * read like the records they stand for).
 * @param metricsDir The temp metrics dir.
 * @param record The record fields to store (`name`, `project`, `scheme`).
 * @param key The content key the row is identified under.
 */
function seedRow(metricsDir: string, record: Record<string, unknown>, key: string): void {
  testJournaler(metricsDir).store.upsertApproval({
    harness: "opencode",
    project: String(record.project),
    key,
    name: String(record.name),
    scheme: typeof record.scheme === "string" ? record.scheme : null,
    provenance: typeof record.provenance === "string" ? record.provenance : null,
    names: [],
    updatedAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    plan: null,
  })
}

/**
 * The `approval ledger:` error entries a metrics dir's journal holds.
 * @param metricsDir The metrics dir to read.
 * @returns The journaled approval-ledger error entries.
 */
function approvalLedgerErrors(metricsDir: string): Array<Record<string, any>> {
  return journalEntries(metricsDir).filter(
    (e) =>
      e.type === "error" && typeof e.error === "string" && e.error.startsWith("approval ledger: "),
  )
}

/**
 * The `plan-rekey` journal rows a metrics dir's journal holds.
 * @param metricsDir The metrics dir to read.
 * @returns The journaled plan-rekey entries.
 */
function rekeyRows(metricsDir: string): Array<Record<string, any>> {
  return journalEntries(metricsDir).filter((e) => e.type === "plan-rekey")
}

/** A recorded approval persists as a project-scoped, scheme-tagged table row
 *  and matches back by content key and project. */
test("a recorded approval persists as a project-scoped table record", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const ledger = boot(metricsDir)
  const name = "issue-plan.md"
  const key = keyOf("a")
  ledger.recordPlanApprovalDurable(name, key, project)
  assert.equal(
    ledger.planApprovalState(name, key, keyOf("b"), project),
    "live",
    "the record matches back",
  )
  const row = storedRecord(metricsDir, scopeOf(project), key)
  assert.ok(row, "one table row per record")
  assert.equal(row!.name, name, "the record keeps the plan name")
  assert.equal(row!.key, key, "the record keeps the content key")
  assert.match(row!.project, /^[0-9a-f]{16}$/, "the record carries the 16-hex project scope")
  assert.equal(row!.scheme, "spec", "the record carries the current key-scheme tag")
  assert.equal(journalEntries(metricsDir).length, 0, "a successful record journals nothing")
})

/** Durable lookups classify on a different content key, an unrecorded name,
 *  and bad-shaped arguments. */
test("durable lookups classify a different key, an unrecorded name, or a bad shape", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const ledger = boot(metricsDir)
  const name = "plan.md"
  const key = keyOf("a")
  ledger.recordPlanApprovalDurable(name, key, project)
  assert.equal(
    ledger.planApprovalState(name, keyOf("b"), keyOf("c"), project),
    "stale-key",
    "a different content key leaves the in-process record stale",
  )
  assert.equal(
    ledger.planApprovalState("other.md", key, keyOf("b"), project),
    "live",
    "the table matches by content key, so a same-content plan under another name is live",
  )
  assert.equal(
    ledger.planApprovalState("a/b.md", key, keyOf("b"), project),
    "absent",
    "a bad-shaped name is absent",
  )
  assert.equal(
    ledger.planApprovalState(name, "zz", keyOf("b"), project),
    "absent",
    "a bad-shaped key is absent",
  )
})

/** Bad-shaped record arguments are dropped before any port write: no table
 *  row appears and nothing is journaled. */
test("bad-shaped record arguments are dropped without any table write", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const ledger = boot(metricsDir)
  ledger.recordPlanApprovalDurable("a/b.md", keyOf("a"), project)
  ledger.recordPlanApprovalDurable("plan.md", "zz", project)
  const journaler = testJournaler(metricsDir)
  assert.equal(
    journaler.store.getApproval("opencode", scopeOf(project), keyOf("a")),
    null,
    "no row is created",
  )
  assert.equal(journalEntries(metricsDir).length, 0, "a dropped record journals nothing")
})

/** A durable approval is scoped to the project it was recorded under: the
 *  same name and content under another project do not match. */
test("a durable approval is scoped to the project it was recorded under", () => {
  const metricsDir = tmpDir()
  const projectA = tmpDir()
  const projectB = tmpDir()
  const ledger = boot(metricsDir)
  const name = "plan.md"
  const key = keyOf("a")
  ledger.recordPlanApprovalDurable(name, key, projectA)
  assert.equal(
    ledger.planApprovalState(name, key, keyOf("b"), projectA),
    "live",
    "the recording project matches",
  )
  assert.equal(
    ledger.planApprovalState(name, key, keyOf("b"), projectB),
    "absent",
    "the same bytes under another project are absent",
  )
})

/** The durable store has no sidecar cap: every record persists in the table
 *  and matches back, however many records were written (the probe cache cap
 *  bounds only the in-process stale-key memory). */
test("records beyond the probe-cache cap still match through the table", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const ledger = boot(metricsDir)
  const key = keyOf("a")
  for (let i = 0; i < 300; i++) ledger.recordPlanApprovalDurable(`p-${i}.md`, key, project)
  assert.equal(
    ledger.planApprovalState("p-0.md", key, keyOf("b"), project),
    "live",
    "the oldest record still matches through the table",
  )
  assert.equal(
    ledger.planApprovalState("p-299.md", key, keyOf("b"), project),
    "live",
    "the newest record matches",
  )
})

/** A stored row whose name fails its shape check sanitizes away: the probe
 *  reads absent and nothing is journaled (the row is untrusted input). */
test("a corrupt stored record sanitizes away while a well-shaped one matches", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const scope = scopeOf(project)
  const key = keyOf("a")
  seedRow(metricsDir, { name: "good.md", key, project: scope, scheme: "spec" }, key)
  seedRow(metricsDir, { name: "sub/bad.md", key: keyOf("z"), project: scope }, keyOf("z"))
  const ledger = boot(metricsDir)
  assert.equal(
    ledger.planApprovalState("good.md", key, keyOf("b"), project),
    "live",
    "a well-shaped record matches",
  )
  assert.equal(
    ledger.planApprovalState("bad.md", keyOf("z"), keyOf("b"), project),
    "absent",
    "a record whose name fails its shape check sanitizes away",
  )
  assert.equal(approvalLedgerErrors(metricsDir).length, 0, "sanitization journals nothing")
})

/** A hostile row whose key or project column fails its shape check sanitizes
 *  away: the port's row is untrusted input, so a row that does not match its
 *  lookup identity (only reachable from a store that returns arbitrary rows)
 *  reads as absent and journals nothing. */
test("hostile key and project columns sanitize away", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const scope = scopeOf(project)
  const journaler = testJournaler(metricsDir)
  const realGet = journaler.store.getApproval.bind(journaler.store)
  const hostile = (row: Partial<ApprovalRow>) => (): ApprovalRow => ({
    harness: "opencode",
    project: scope,
    key: keyOf("a"),
    name: "plan.md",
    scheme: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    plan: null,
    provenance: null,
    names: [],
    ...row,
  })
  const ledger = bootWith(journaler)
  for (const [label, row] of [
    ["key", { key: "zz" }],
    ["project", { project: "zz" }],
  ] as const) {
    ;(journaler.store as { getApproval: unknown }).getApproval = hostile(row)
    assert.equal(
      ledger.planApprovalState("plan.md", keyOf("a"), keyOf("b"), project),
      "absent",
      `a row whose ${label} column fails its shape check reads as absent`,
    )
  }
  ;(journaler.store as { getApproval: unknown }).getApproval = realGet
  assert.equal(approvalLedgerErrors(metricsDir).length, 0, "sanitization journals nothing")
})

/** A non-"spec" non-null scheme column (a hand-edited or future-build value)
 *  degrades to the legacy whole-file scheme: the dual-key match still
 *  applies, so the record is honored and re-keyed to the tagged shape. */
test("a hostile scheme value is treated as legacy", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const scope = scopeOf(project)
  const specKey = keyOf("a")
  const wholeKey = keyOf("b")
  seedRow(metricsDir, { name: "plan.md", key: wholeKey, project: scope, scheme: "spec2" }, wholeKey)
  const ledger = boot(metricsDir)
  assert.equal(
    ledger.planApprovalState("plan.md", specKey, wholeKey, project, "p1"),
    "live",
    "the hostile scheme behaves as legacy",
  )
  assert.deepEqual(
    {
      name: storedRecord(metricsDir, scope, specKey)!.name,
      scheme: storedRecord(metricsDir, scope, specKey)!.scheme,
    },
    { name: "plan.md", scheme: "spec" },
    "the record was re-keyed to the tagged spec shape",
  )
})

/** A fresh install has an empty store: nothing is durable, no row is
 *  created, and nothing is journaled. */
test("a fresh install probes absent without journaling", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const ledger = boot(metricsDir)
  assert.equal(
    ledger.planApprovalState("plan.md", keyOf("a"), keyOf("b"), project),
    "absent",
    "nothing is durable on a fresh install",
  )
  assert.equal(journalEntries(metricsDir).length, 0, "a fresh install journals nothing")
})

/** A port read failure fails open: the probe reads absent and exactly one
 *  error is journaled per failed read (each candidate key probes every scope
 *  token the project covers: two keys across the two tokens a symlinked temp
 *  dir yields). */
test("a failed probe read fails open with one journaled error", () => {
  const metricsDir = tmpDir()
  const project = symlinkedProjectDir()
  const journaler = testJournaler(metricsDir)
  const ledger = bootWith(journaler)
  const realGet = journaler.store.getApproval.bind(journaler.store)
  ;(journaler.store as { getApproval: unknown }).getApproval = () => {
    throw new Error("disk gone")
  }
  assert.equal(
    ledger.planApprovalState("plan.md", keyOf("a"), keyOf("b"), project),
    "absent",
    "the store reads empty",
  )
  ;(journaler.store as { getApproval: unknown }).getApproval = realGet
  const errors = approvalLedgerErrors(metricsDir)
  assert.equal(errors.length, 4, "one error per candidate key read across both scope tokens")
  assert.match(errors[0]!.error, /^approval ledger: probe failed: /)
})

/** An unwritable store never throws: the failed persist journals one error
 *  and the record is not remembered, so the approval does not exempt
 *  in-process. */
test("a failed persist rolls the record back and journals one error", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const journaler = testJournaler(metricsDir)
  const ledger = bootWith(journaler)
  const realUpsert = journaler.store.upsertApproval.bind(journaler.store)
  ;(journaler.store as { upsertApproval: unknown }).upsertApproval = () => {
    throw new Error("disk full")
  }
  ledger.recordPlanApprovalDurable("plan.md", keyOf("a"), project) // must not throw
  ;(journaler.store as { upsertApproval: unknown }).upsertApproval = realUpsert
  assert.equal(
    ledger.planApprovalState("plan.md", keyOf("a"), keyOf("b"), project),
    "absent",
    "an unpersisted record does not exempt in-process",
  )
  const errors = approvalLedgerErrors(metricsDir)
  assert.equal(errors.length, 1, "the failed persist journals one error")
  assert.match(errors[0]!.error, /^approval ledger: persist failed: /)
})

/** A legacy whole-file-keyed record (untagged) whose plan bytes are unchanged
 *  is honored live and transparently re-keyed: the table gains the tagged
 *  spec row, the superseded legacy row is deleted, and the journal gains one
 *  plan-rekey row naming the plan, the reason, and both keys. */
test("a legacy whole-file record matching unchanged bytes is honored and re-keyed", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const scope = scopeOf(project)
  const specKey = keyOf("a")
  const wholeKey = keyOf("b")
  seedRow(metricsDir, { name: "plan.md", key: wholeKey, project: scope }, wholeKey)
  const ledger = boot(metricsDir)
  assert.equal(
    ledger.planApprovalState("plan.md", specKey, wholeKey, project, "p1"),
    "live",
    "the whole-file match proves the bytes unchanged",
  )
  const journaler = testJournaler(metricsDir)
  assert.deepEqual(
    {
      name: journaler.store.getApproval("opencode", scope, specKey)!.name,
      scheme: journaler.store.getApproval("opencode", scope, specKey)!.scheme,
    },
    { name: "plan.md", scheme: "spec" },
    "the re-key stores the tagged record under the spec key",
  )
  assert.equal(
    journaler.store.getApproval("opencode", scope, wholeKey),
    null,
    "the superseded legacy row is deleted",
  )
  const rekeys = rekeyRows(metricsDir)
  assert.equal(rekeys.length, 1, "one plan-rekey row")
  assert.equal(rekeys[0]!.sessionID, "p1", "the row carries the probing session")
  assert.equal(rekeys[0]!.plan, "plan.md")
  assert.equal(rekeys[0]!.reason, "durable-key-scheme")
  assert.equal(rekeys[0]!.from, wholeKey)
  assert.equal(rekeys[0]!.to, specKey)
})

/** A post-3.5 untagged spec-key record (the deployed shape) is live via the
 *  spec arm and normalized to the tagged shape on first touch. */
test("an untagged spec-key record is live and re-keyed to the tagged shape", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const scope = scopeOf(project)
  const specKey = keyOf("a")
  seedRow(metricsDir, { name: "plan.md", key: specKey, project: scope }, specKey)
  const ledger = boot(metricsDir)
  assert.equal(
    ledger.planApprovalState("plan.md", specKey, keyOf("b"), project, "p1"),
    "live",
    "the untagged spec key still matches",
  )
  const journaler = testJournaler(metricsDir)
  const rekeyed = journaler.store.getApproval("opencode", scope, specKey)!
  assert.deepEqual(
    { name: rekeyed.name, scheme: rekeyed.scheme },
    { name: "plan.md", scheme: "spec" },
  )
  const rekeys = rekeyRows(metricsDir)
  assert.equal(rekeys.length, 1, "one plan-rekey row")
  assert.equal(rekeys[0]!.from, specKey, "the row records the unchanged key")
  assert.equal(rekeys[0]!.to, specKey)
})

/** An already-tagged spec match is a no-op: the stored record is unchanged
 *  and no journal row lands. */
test("an already-tagged spec match re-keys nothing", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const scope = scopeOf(project)
  const specKey = keyOf("a")
  seedRow(metricsDir, { name: "plan.md", key: specKey, project: scope, scheme: "spec" }, specKey)
  const ledger = boot(metricsDir)
  assert.equal(ledger.planApprovalState("plan.md", specKey, keyOf("b"), project, "p1"), "live")
  assert.deepEqual(
    {
      name: storedRecord(metricsDir, scope, specKey)!.name,
      scheme: storedRecord(metricsDir, scope, specKey)!.scheme,
    },
    { name: "plan.md", scheme: "spec" },
    "the stored record is unchanged",
  )
  assert.equal(rekeyRows(metricsDir).length, 0, "no plan-rekey row")
  assert.equal(journalEntries(metricsDir).length, 0, "nothing journaled at all")
})

/** A legacy record whose plan was edited (neither key matches) reads absent
 *  through the table probe (the record is keyed by the old content, which
 *  the edited plan no longer carries), writes nothing, and journals no row.
 *  Within the process that recorded it the probe cache still classifies the
 *  edit as stale-key. */
test("a record matching neither key reads absent without writes", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const scope = scopeOf(project)
  seedRow(metricsDir, { name: "plan.md", key: keyOf("b"), project: scope }, keyOf("b"))
  const ledger = boot(metricsDir)
  assert.equal(
    ledger.planApprovalState("plan.md", keyOf("a"), keyOf("c"), project, "p1"),
    "absent",
    "neither scheme proves the spec region unchanged",
  )
  assert.deepEqual(
    {
      name: storedRecord(metricsDir, scope, keyOf("b"))!.name,
      key: storedRecord(metricsDir, scope, keyOf("b"))!.key,
      project: storedRecord(metricsDir, scope, keyOf("b"))!.project,
      scheme: storedRecord(metricsDir, scope, keyOf("b"))!.scheme,
    },
    { name: "plan.md", key: keyOf("b"), project: scope, scheme: null },
    "a stale probe writes nothing",
  )
  assert.equal(rekeyRows(metricsDir).length, 0, "no plan-rekey row")
})

/** A bad-shaped whole key skips the legacy arm: a legacy record is not
 *  honored through an unsanitized key. */
test("a bad-shaped whole key skips the legacy arm", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const scope = scopeOf(project)
  seedRow(metricsDir, { name: "plan.md", key: keyOf("b"), project: scope }, keyOf("b"))
  const ledger = boot(metricsDir)
  assert.equal(
    ledger.planApprovalState("plan.md", keyOf("a"), "zz", project),
    "absent",
    "the legacy arm never sees the bad shape",
  )
})

/** An unknown scheme value in a stored record degrades to the legacy shape:
 *  the dual-key match still applies, so the record is honored and re-keyed. */
test("an unknown scheme value is treated as legacy", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const scope = scopeOf(project)
  const specKey = keyOf("a")
  const wholeKey = keyOf("b")
  seedRow(metricsDir, { name: "plan.md", key: wholeKey, project: scope, scheme: "whole" }, wholeKey)
  const ledger = boot(metricsDir)
  assert.equal(
    ledger.planApprovalState("plan.md", specKey, wholeKey, project, "p1"),
    "live",
    "the unknown scheme behaves as legacy",
  )
  const rekeyed = storedRecord(metricsDir, scope, specKey)!
  assert.deepEqual(
    { name: rekeyed.name, scheme: rekeyed.scheme },
    { name: "plan.md", scheme: "spec" },
  )
})

/** A re-key persist failure fails open: the verdict keeps the content match
 *  (live), the legacy row stays in place (the next probe retries), exactly
 *  one persist error is journaled per attempt, and no plan-rekey row lands. */
test("a re-key persist failure keeps the verdict live and retries", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const scope = scopeOf(project)
  const specKey = keyOf("a")
  const wholeKey = keyOf("b")
  seedRow(metricsDir, { name: "plan.md", key: wholeKey, project: scope }, wholeKey)
  const journaler = testJournaler(metricsDir)
  const ledger = bootWith(journaler)
  ;(journaler.store as { upsertApproval: unknown }).upsertApproval = () => {
    throw new Error("disk full")
  }
  assert.equal(
    ledger.planApprovalState("plan.md", specKey, wholeKey, project, "p1"),
    "live",
    "the content match survives the failed persist",
  )
  assert.equal(rekeyRows(metricsDir).length, 0, "no plan-rekey row on failure")
  assert.equal(
    ledger.planApprovalState("plan.md", specKey, wholeKey, project, "p1"),
    "live",
    "the legacy row is still in place (the re-key retries)",
  )
  const errors = approvalLedgerErrors(metricsDir)
  assert.equal(errors.length, 2, "one persist error per attempt")
  assert.match(errors[0]!.error, /^approval ledger: persist failed: /)
  assert.match(errors[1]!.error, /^approval ledger: persist failed: /)
})

/** A failed delete of the superseded legacy row does not fail the re-key:
 *  the spec-keyed row is authoritative, the error is journaled, and the
 *  verdict stays live. */
test("a failed legacy-row delete journals one error and keeps the verdict live", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const scope = scopeOf(project)
  const specKey = keyOf("a")
  const wholeKey = keyOf("b")
  seedRow(metricsDir, { name: "plan.md", key: wholeKey, project: scope }, wholeKey)
  const journaler = testJournaler(metricsDir)
  const ledger = bootWith(journaler)
  const realDelete = journaler.store.deleteApproval.bind(journaler.store)
  ;(journaler.store as { deleteApproval: unknown }).deleteApproval = () => {
    throw new Error("disk gone")
  }
  assert.equal(
    ledger.planApprovalState("plan.md", specKey, wholeKey, project, "p1"),
    "live",
    "the content match survives the failed delete",
  )
  ;(journaler.store as { deleteApproval: unknown }).deleteApproval = realDelete
  const errors = approvalLedgerErrors(metricsDir)
  assert.equal(errors.length, 1, "the failed delete journals one error")
  assert.match(errors[0]!.error, /^approval ledger: delete failed: /)
})

/** A session-less (or replay-invalid) re-key row omits the sessionID field:
 *  the row stays replay-inert either way. */
test("a session-less re-key row omits the sessionID", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const scope = scopeOf(project)
  const specKey = keyOf("a")
  const wholeKey = keyOf("b")
  seedRow(metricsDir, { name: "a.md", key: wholeKey, project: scope }, wholeKey)
  seedRow(metricsDir, { name: "b.md", key: keyOf("c"), project: scope }, keyOf("c"))
  const ledger = boot(metricsDir)
  assert.equal(ledger.planApprovalState("a.md", specKey, wholeKey, project), "live")
  assert.equal(
    ledger.planApprovalState("b.md", keyOf("d"), keyOf("c"), project, "bad sid!"),
    "live",
    "the second record re-keys under its own spec key",
  )
  const rekeys = rekeyRows(metricsDir)
  assert.equal(rekeys.length, 2, "one row per re-keyed record")
  assert.ok(!("sessionID" in rekeys[0]!), "the session-less row omits sessionID")
  assert.ok(!("sessionID" in rekeys[1]!), "the replay-invalid row omits sessionID")
})

/** A record written by another host (or a previous process) after this
 *  process booted is visible to the probe immediately: the table is the
 *  shared store, so no boot-load or fold step stands between the write and
 *  the read. */
test("a record another host wrote is visible to the probe", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const scope = scopeOf(project)
  const ledger = boot(metricsDir)
  // The other host writes after this process booted.
  seedRow(
    metricsDir,
    { name: "concurrent.md", key: keyOf("c"), project: scope, scheme: "spec" },
    keyOf("c"),
  )
  assert.equal(
    ledger.planApprovalState("concurrent.md", keyOf("c"), keyOf("b"), project),
    "live",
    "the concurrent record is visible",
  )
})

/** Re-approving a plan refreshes its stored record: the table row under the
 *  plan's content key carries the newest approval, and the probe matches. */
test("a re-approval refreshes the stored record and the probe cache", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const scope = scopeOf(project)
  const ledger = boot(metricsDir)
  const key = keyOf("a")
  ledger.recordPlanApprovalDurable("plan.md", key, project)
  // The plan is edited and re-approved under a new content key.
  const newKey = keyOf("c")
  ledger.recordPlanApprovalDurable("plan.md", newKey, project)
  assert.equal(
    ledger.planApprovalState("plan.md", newKey, keyOf("b"), project),
    "live",
    "the re-approval matches under the new key",
  )
  assert.ok(storedRecord(metricsDir, scope, newKey), "the new key's row is stored")
})

/** The read-only probe mode (`rekey: false`) finds a legacy whole-file
 *  record live without re-keying: no spec-keyed row is written, the legacy
 *  row stays in place, and no plan-rekey row lands. */
test("a read-only probe finds a legacy record live without re-keying", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const scope = scopeOf(project)
  const specKey = keyOf("a")
  const wholeKey = keyOf("b")
  seedRow(metricsDir, { name: "plan.md", key: wholeKey, project: scope }, wholeKey)
  const ledger = boot(metricsDir)
  assert.equal(
    ledger.planApprovalState("plan.md", specKey, wholeKey, project, "p1", { rekey: false }),
    "live",
    "the whole-file match proves the bytes unchanged",
  )
  assert.equal(storedRecord(metricsDir, scope, specKey), null, "no spec-keyed row was written")
  assert.ok(storedRecord(metricsDir, scope, wholeKey), "the legacy row stays in place")
  assert.equal(rekeyRows(metricsDir).length, 0, "no plan-rekey row")
})

/** The read-only probe mode finds an untagged record under the spec key live
 *  without normalizing it to the tagged shape: the stored record is
 *  unchanged and no plan-rekey row lands. */
test("a read-only probe finds an untagged spec-key record live without normalizing", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const scope = scopeOf(project)
  const specKey = keyOf("a")
  seedRow(metricsDir, { name: "plan.md", key: specKey, project: scope }, specKey)
  const ledger = boot(metricsDir)
  assert.equal(
    ledger.planApprovalState("plan.md", specKey, keyOf("b"), project, "p1", { rekey: false }),
    "live",
    "the untagged spec key still matches",
  )
  const raw = storedRecord(metricsDir, scope, specKey)
  assert.ok(raw)
  assert.equal(raw!.scheme, null, "no scheme written")
  assert.equal(rekeyRows(metricsDir).length, 0, "no plan-rekey row")
})

/** Without the read-only opt the probe still re-keys both record shapes: a
 *  legacy whole-file row gains the tagged spec row (and a plan-rekey row),
 *  and an untagged spec-key row normalizes to the tagged shape. */
test("the default probe still re-keys both record shapes", () => {
  const legacyDir = tmpDir()
  const legacyProject = tmpDir()
  const legacyScope = scopeOf(legacyProject)
  const specKey = keyOf("a")
  const wholeKey = keyOf("b")
  seedRow(legacyDir, { name: "plan.md", key: wholeKey, project: legacyScope }, wholeKey)
  const legacyLedger = boot(legacyDir)
  assert.equal(
    legacyLedger.planApprovalState("plan.md", specKey, wholeKey, legacyProject, "p1"),
    "live",
  )
  assert.ok(storedRecord(legacyDir, legacyScope, specKey), "the legacy row was re-keyed")
  assert.equal(rekeyRows(legacyDir).length, 1, "the re-key journals one plan-rekey row")

  const untaggedDir = tmpDir()
  const untaggedProject = tmpDir()
  const untaggedScope = scopeOf(untaggedProject)
  seedRow(untaggedDir, { name: "plan.md", key: specKey, project: untaggedScope }, specKey)
  const untaggedLedger = boot(untaggedDir)
  assert.equal(
    untaggedLedger.planApprovalState("plan.md", specKey, keyOf("b"), untaggedProject, "p1"),
    "live",
  )
  const raw = storedRecord(untaggedDir, untaggedScope, specKey)
  assert.ok(raw)
  assert.equal(raw!.scheme, "spec", "the untagged row normalized to the tagged shape")
})

/** Provenance is persisted with the record: a reviewer approval writes
 *  "reviewer", a later human approval overwrites it last-wins, and the
 *  probe stays live across both (provenance never affects the verdict). */
test("a re-approval overwrites the provenance label last-wins", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const scope = scopeOf(project)
  const ledger = boot(metricsDir)
  const key = keyOf("a")
  ledger.recordPlanApprovalDurable("plan.md", key, project, "reviewer")
  assert.equal(storedRecord(metricsDir, scope, key)?.provenance, "reviewer")
  assert.equal(ledger.planApprovalState("plan.md", key, keyOf("b"), project), "live")
  ledger.recordPlanApprovalDurable("plan.md", key, project, "human")
  assert.equal(
    storedRecord(metricsDir, scope, key)?.provenance,
    "human",
    "the newest approval's provenance wins",
  )
  assert.equal(ledger.planApprovalState("plan.md", key, keyOf("b"), project), "live")
})

/** A re-key is not a new approval: the re-keyed row carries the original
 *  record's provenance through to the spec-keyed shape. */
test("a re-key preserves the record's provenance", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const scope = scopeOf(project)
  const specKey = keyOf("a")
  const wholeKey = keyOf("b")
  seedRow(
    metricsDir,
    { name: "plan.md", project: scope, scheme: "spec", provenance: "reviewer" },
    wholeKey,
  )
  const ledger = boot(metricsDir)
  assert.equal(ledger.planApprovalState("plan.md", specKey, wholeKey, project), "live")
  const raw = storedRecord(metricsDir, scope, specKey)
  assert.ok(raw, "the re-keyed row is stored under the spec key")
  assert.equal(raw!.provenance, "reviewer", "the re-key carries the provenance through")
})

/** Provenance is untrusted stored input: a hostile label degrades to null
 *  on read (the surfaces render null as "-"), and the verdict is unchanged. */
test("a hostile provenance label reads back as absent", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const scope = scopeOf(project)
  const key = keyOf("a")
  seedRow(
    metricsDir,
    { name: "plan.md", project: scope, scheme: "spec", provenance: "forged" },
    key,
  )
  const ledger = boot(metricsDir)
  assert.equal(ledger.planApprovalState("plan.md", key, keyOf("b"), project), "live")
  // The stored row keeps the hostile bytes (the store is not the validator);
  // the validated record drops them, observable through a re-approval that
  // overwrites the label with a known one.
  ledger.recordPlanApprovalDurable("plan.md", key, project)
  assert.equal(storedRecord(metricsDir, scope, key)?.provenance, null)
})
