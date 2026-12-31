/**
 * @fileoverview Journaler-backed ledger telemetry tests: every ledger boots
 * over a journaler, so its telemetry rows (the `replay` error row for a
 * broken replay chain, the `approval ledger:` error rows (approval probe and
 * persist failures), and the `plan-rekey` row) append through the chained
 * journal path (carrying `seq`/`prevHash`/`hash` under tamper evidence), so
 * a strict every-row-chained walk of a fresh journal finds no hash-less
 * rows. The legacy journaler-less ledger (and its unchained appends) and
 * the plan-approval sidecar file no longer exist: durable approvals live in
 * the `approvals` database table.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as path from "node:path"
import { createHash } from "node:crypto"

import { defaultConfig } from "../../src/config/config.ts"
import { createLedgerForConfig, type GateLedger } from "../../src/state/ledger.ts"
import { journalChainRows, symlinkedProjectDir, testJournaler, tmpDir } from "../support/helpers.ts"
import type { Journaler } from "../../src/journal/journal.ts"

/**
 * A well-shaped sha256-hex content key with a stable, readable character.
 * @param c The single character to repeat to the 64-hex-char length.
 * @returns A 64-char hex string.
 */
function keyOf(c: string): string {
  return c.repeat(64)
}

/**
 * The project scope token a plan approval is stored under (the sha256-16 of
 * the resolved project directory, matching the ledger's `projectScope`).
 * @param projectDir The project directory to scope.
 * @returns The 16-hex scope token.
 */
function scopeOf(projectDir: string): string {
  // Canonicalize symlinks first (macOS resolves /var → /private/var): the
  // ledger's project scope keys off the resolved directory.
  return createHash("sha256")
    .update(fs.realpathSync(path.resolve(projectDir)))
    .digest("hex")
    .slice(0, 16)
}

/**
 * Boots a journaler-backed ledger over a fresh temp metrics dir (the
 * production wiring shape: a journaler with tamper evidence enabled, threaded
 * into `createLedgerForConfig`).
 * @param metricsDir The temp metrics dir (the journal database lives here).
 * @param opts Optional ledger overrides (`verifyReplay` for the replay-error
 *     scenario; the config default is off).
 * @returns The booted ledger.
 */
function bootChained(metricsDir: string, opts?: { verifyReplay?: boolean }): GateLedger {
  const base = defaultConfig({})
  return createLedgerForConfig(
    { ...base, home: metricsDir },
    testJournaler(metricsDir, { epochEntries: 8 }),
    { verifyReplay: opts?.verifyReplay },
  )
}

/**
 * Replaces one store-port method with a throwing stub, modeling a database
 * failure at that operation.
 * @param journaler The ledger's journaler.
 * @param method The port method name to break.
 */
function breakStoreMethod(journaler: Journaler, method: "getApproval" | "upsertApproval"): void {
  const store = journaler.store as unknown as Record<string, unknown>
  store[method] = (): never => {
    throw new Error("db unavailable")
  }
}

/**
 * Seeds one stored row with a broken chain hash (the payload is valid JSON,
 * but the hash matches nothing), which the verified boot replay must flag.
 * @param metricsDir The temp metrics dir holding the journal database.
 */
function seedBrokenChainRow(metricsDir: string): void {
  const journaler = testJournaler(metricsDir)
  journaler.store.withImmediateWrite((tx) =>
    tx.insertEntry({
      harness: journaler.harness,
      family: "shared",
      ts: "2026-01-01T00:00:00.000Z",
      type: "gate",
      payload: JSON.stringify({ ts: "t", type: "gate", sessionID: "p1", result: "PASS" }),
      prevHash: "",
      hash: "0".repeat(64),
    }),
  )
}

/**
 * Reads every row the journaler wrote, in append order.
 * @param metricsDir The turnstile home holding the journal database.
 * @returns The parsed rows, oldest-first.
 */
function sharedRows(metricsDir: string): Array<Record<string, any>> {
  return journalChainRows(metricsDir)
}

/**
 * Asserts one row is chained: a numeric `seq` plus string `prevHash`/`hash`.
 * @param row The parsed journal row.
 * @param label The assertion message prefix.
 */
function assertChained(row: Record<string, any>, label: string): void {
  assert.equal(typeof row.seq, "number", `${label}: numeric seq`)
  assert.equal(typeof row.prevHash, "string", `${label}: string prevHash`)
  assert.equal(typeof row.hash, "string", `${label}: string hash`)
}

/** A replay-error row for a broken replay chain is chained: the verified
 *  boot replay flags the tampered row and journals its error row through the
 *  journaler, with the chain fields. */
test("replay-error rows are chained", () => {
  const metricsDir = tmpDir()
  seedBrokenChainRow(metricsDir)
  const ledger = bootChained(metricsDir, { verifyReplay: true })
  assert.ok(ledger, "the boot replay survives the broken chain")
  const errors = sharedRows(metricsDir).filter((e) => e.type === "replay" && e.error === true)
  assert.equal(errors.length, 1, "one replay-error row")
  assertChained(errors[0]!, "replay-error row")
})

/** An approval probe read failure journals its `approval ledger:` error row
 *  through the journaler, so the row is chained, and the probe reads as
 *  absent (the non-durable wall then applies). */
test("the approval-ledger probe-failed row is chained", () => {
  const metricsDir = tmpDir()
  const project = symlinkedProjectDir()
  const journaler = testJournaler(metricsDir, { epochEntries: 8 })
  breakStoreMethod(journaler, "getApproval")
  const base = defaultConfig({})
  const ledger = createLedgerForConfig({ ...base, home: metricsDir }, journaler)
  const verdict = ledger.planApprovalState("plan.md", keyOf("a"), keyOf("b"), project, "p1")
  assert.equal(verdict, "absent", "the unreadable store reads as absent")
  const errors = sharedRows(metricsDir).filter(
    (e) => e.type === "error" && String(e.error).startsWith("approval ledger: probe failed"),
  )
  // The probe tries both candidate content keys (spec key, then legacy
  // whole-file key), each across every scope token the project covers (the
  // symlinked temp dir yields two); each read failure journals its own row.
  assert.equal(errors.length, 4, "one probe-failed row per candidate key per scope token")
  assertChained(errors[0]!, "probe-failed row")
})

/** An approval persist failure journals its `approval ledger:` error row
 *  through the journaler, so the row is chained, and the record is not
 *  remembered (the caller fails toward the non-durable wall). */
test("the approval-ledger persist-failed row is chained", () => {
  const metricsDir = tmpDir()
  const journaler = testJournaler(metricsDir, { epochEntries: 8 })
  breakStoreMethod(journaler, "upsertApproval")
  const base = defaultConfig({})
  const ledger = createLedgerForConfig({ ...base, home: metricsDir }, journaler)
  ledger.recordPlanApprovalDurable("plan.md", keyOf("a"), metricsDir)
  const errors = sharedRows(metricsDir).filter(
    (e) => e.type === "error" && String(e.error).startsWith("approval ledger: persist failed"),
  )
  assert.equal(errors.length, 1, "one persist-failed row")
  assertChained(errors[0]!, "persist-failed row")
})

/** A transparent re-key of a legacy durable approval journals its
 *  `plan-rekey` row through the journaler, so the row is chained. */
test("the plan-rekey row is chained", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  // Seed a legacy whole-file-keyed approval row through the port (a null
  // `scheme` column: the legacy untagged form).
  const journaler = testJournaler(metricsDir)
  journaler.store.upsertApproval({
    harness: journaler.harness,
    project: scopeOf(project),
    key: keyOf("b"),
    name: "plan.md",
    scheme: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    plan: null,
    provenance: null,
    names: [],
  })
  const ledger = bootChained(metricsDir)
  assert.equal(
    ledger.planApprovalState("plan.md", keyOf("a"), keyOf("b"), project, "p1"),
    "live",
    "the whole-file match proves the bytes unchanged",
  )
  const rekeys = sharedRows(metricsDir).filter((e) => e.type === "plan-rekey")
  assert.equal(rekeys.length, 1, "one plan-rekey row")
  assertChained(rekeys[0]!, "plan-rekey row")
  assert.equal(rekeys[0]!.sessionID, "p1")
})

/** The strict-verifier property: after a mix of journaler-backed telemetry
 *  rows, every row in the fresh chained journal carries a hash — no
 *  hash-less row short of the sanctioned unchained class (which no longer
 *  exists: every ledger is journaler-backed). */
test("every row in a fresh journaler-backed journal carries a hash", () => {
  const metricsDir = tmpDir()
  const project = tmpDir()
  const journaler = testJournaler(metricsDir, { epochEntries: 8 })
  breakStoreMethod(journaler, "upsertApproval")
  const base = defaultConfig({})
  const ledger = createLedgerForConfig({ ...base, home: metricsDir }, journaler)
  // One failed durable record (a persist-failed row) and one successful
  // probe (a plan-rekey row against the seeded legacy record) produce the
  // telemetry mix the strict walk covers.
  ledger.recordPlanApprovalDurable("plan.md", keyOf("a"), project)
  breakStoreMethod(journaler, "getApproval")
  assert.equal(ledger.planApprovalState("plan.md", keyOf("a"), keyOf("b"), project, "p1"), "absent")
  const rows = sharedRows(metricsDir)
  assert.ok(rows.length >= 2, "the scenario produced rows")
  for (const row of rows) assertChained(row, `row type ${row.type}`)
})
