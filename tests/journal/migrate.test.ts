/**
 * @fileoverview Tests for the migration engine (`src/journal/migrate.ts`)
 * and the two fail-closed startup guards
 * (`src/journal/startup-guards.ts`): manifest discovery across the legacy
 * roots, convert-not-move through the storage port, the trust-root stamp
 * and the post-conversion verify, dedup of rebrand-era copies, refusal
 * while a legacy session is live, meta-row idempotency, the config-file
 * conversion, the CLI bridge, and each guard's fail-closed message, bypass,
 * dropped-writes re-announcement, and config-only trip (a config file with
 * no journal files blocks the start, and a migrated config-only install
 * never re-fires).
 */

import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as zlib from "node:zlib"
import { spawnSync } from "node:child_process"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { promisify } from "node:util"

import { openDatabase, closeDatabase } from "../../src/journal/db.ts"
import {
  discoverLegacySources,
  isAliveErrno,
  migrateHome,
  formatMigrateReport,
  pidIsAlive,
  readHolderPid,
  runMigrateCli,
} from "../../src/journal/migrate.ts"
import { applyPrune, migrationMetaKey, thrownReason } from "../../src/journal/migrate-prune.ts"
import {
  captureFingerprints,
  completedSources,
  emptyMigrationStamp,
  fingerprintsMatch,
  readMigrationStamp,
  sourceFingerprint,
  stampMigrationMeta,
} from "../../src/journal/migrate-prune.ts"
import type { SourceFingerprint } from "../../src/journal/migrate-prune.ts"
import { loadCcState } from "../../src/adapter/claude-code/state-cycle.ts"
import { runStartupGuards } from "../../src/journal/startup-guards.ts"
import { defaultConfig } from "../../src/config/config.ts"
import { foldAllFamilies } from "../../src/journal/verify.ts"
import { createTurnstile } from "../../src/hooks/setup.ts"
import { journalEntries, makeFakeHost, tmpDir, waitUntil, isolatedEnv } from "../support/helpers.ts"
import type { MigrateReport } from "../../src/journal/migrate.ts"

const execFileP = promisify(execFile)

/**
 * Creates an isolated fixture home: a temp directory with an empty config
 * file and the `opencode/` family root, with `TURNSTILE_HOME` and
 * `TURNSTILE_CONFIG` pinned to it and the legacy default trees pointed at
 * an empty XDG dir, so discovery sees only what the test writes.
 * @returns The home directory and the isolated env.
 */
function fixtureEnv(): { home: string; env: Record<string, string> } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-mig-"))
  const home = path.join(base, "home")
  const config = path.join(base, "config.json")
  fs.mkdirSync(path.join(home, "opencode"), { recursive: true })
  fs.mkdirSync(path.join(base, "xdg"), { recursive: true })
  fs.writeFileSync(config, "{}")
  return {
    home,
    env: {
      TURNSTILE_HOME: home,
      TURNSTILE_CONFIG: config,
      HOME: base,
      XDG_DATA_HOME: path.join(base, "xdg"),
    },
  }
}

/**
 * Writes one legacy file under the fixture home, creating parent dirs.
 * @param home The fixture home.
 * @param rel The path relative to the home.
 * @param lines The file lines (joined with newlines).
 * @returns The absolute file path.
 */
function writeLegacy(home: string, rel: string, lines: string[]): string {
  const p = path.join(home, rel)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, lines.join("\n") + "\n")
  return p
}
/**
 * Creates a fixture for a config-file-home install: a temp directory whose
 * config file pins an absolute home via the given key (the key the runtime
 * strips on load), with no `TURNSTILE_HOME` so the runtime home resolves to
 * `<base>/.turnstile`, and the legacy default trees pointed at an empty XDG
 * dir.
 * @param key The config key carrying the absolute home.
 * @returns The config-file home, the runtime home, and the isolated env.
 */
function configHomeFixture(key: "home" | "metricsDir" = "home"): {
  fileHome: string
  runtimeHome: string
  env: Record<string, string>
} {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-cfg-home-"))
  const fileHome = path.join(base, "file-home")
  const config = path.join(base, "config.json")
  fs.mkdirSync(fileHome, { recursive: true })
  fs.mkdirSync(path.join(base, "xdg"), { recursive: true })
  fs.writeFileSync(config, JSON.stringify({ [key]: fileHome }))
  return {
    fileHome,
    runtimeHome: path.join(base, ".turnstile"),
    env: {
      TURNSTILE_CONFIG: config,
      HOME: base,
      XDG_DATA_HOME: path.join(base, "xdg"),
    },
  }
}

/**
 * Builds one legacy journal row line with the file-world chain fields.
 * @param ts The row timestamp.
 * @param fields The row's data fields.
 * @returns The JSON line.
 */
function row(ts: string, fields: Record<string, unknown>): string {
  return JSON.stringify({ ts, ...fields })
}

/**
 * Opens the fixture home's migrated database.
 * @param home The fixture home.
 * @returns The opened database.
 */
function openMigrated(home: string): ReturnType<typeof openDatabase> {
  return openDatabase(path.join(home, "turnstile.db"))
}

/**
 * Clears a home's migration meta stamp: the state a crash between a
 * source's committed conversion and its stamp leaves behind, which the next
 * run must recover from through the dedup keys alone.
 * @param home The fixture home.
 */
function wipeMigrationMeta(home: string): void {
  const db = openMigrated(home)
  db.store.setMeta(migrationMetaKey(home), "[]")
  closeDatabase(db)
}

/**
 * Stamps the fixture config file's migration meta row: the record a real
 * `migrate` run leaves for the config source the guard discovers, so a
 * guard-exercising fixture simulates a migrated config. The fixture config
 * is `{}`, whose conversion preserves every key (zero dropped), so the stamp
 * is the counts JSON a real run writes.
 * @param env The fixture env (its `TURNSTILE_CONFIG` names the file).
 */
function stampConfigMeta(env: Record<string, string | undefined>): void {
  const db = openMigrated(env.TURNSTILE_HOME!)
  db.store.setMeta(
    migrationMetaKey(env.TURNSTILE_CONFIG!),
    JSON.stringify({ rows: 0, skip: 0, unknown: 0, failed: false }),
  )
  closeDatabase(db)
}

/**
 * Rewrites a root's migration meta row with the legacy path-only shape: the
 * stamp an engine that recorded no fingerprints leaves behind, which the
 * current engine reads as unverified.
 * @param home The fixture home (its database holds the row).
 * @param root The legacy root the row is keyed by.
 * @param paths The recorded paths to write.
 */
function setRootMeta(home: string, root: string, paths: string[]): void {
  const db = openMigrated(home)
  db.store.setMeta(migrationMetaKey(root), JSON.stringify(paths))
  closeDatabase(db)
}

/**
 * Appends paths to a root's migration meta row, keeping the paths and
 * fingerprints the engine stamped: the state a hand-edited row carrying
 * extra entries leaves behind.
 * @param home The fixture home (its database holds the row).
 * @param root The legacy root the row is keyed by.
 * @param extra The paths to append.
 */
function appendRootMeta(home: string, root: string, extra: string[]): void {
  const db = openMigrated(home)
  const stamp = readMigrationStamp(db.store, root)
  for (const p of extra) stamp.paths.add(p)
  stampMigrationMeta(db.store, root, stamp.paths, stamp.fps)
  closeDatabase(db)
}

/**
 * Reads a root's migration meta row as the recorded path set.
 * @param home The fixture home (its database holds the row).
 * @param root The legacy root the row is keyed by.
 * @returns The recorded paths (empty when unrecorded).
 */
function readRootMeta(home: string, root: string): string[] {
  const db = openMigrated(home)
  const paths = readMigrationStamp(db.store, root).paths
  closeDatabase(db)
  return [...paths]
}

/**
 * Deletes the fixture config file's migration meta row raw through SQLite:
 * the state a stamp lost after the conversion leaves behind.
 * @param home The fixture home (its database holds the row).
 * @param configPath The config file path the row is keyed by.
 */
function deleteConfigStamp(home: string, configPath: string): void {
  const raw = new DatabaseSync(path.join(home, "turnstile.db"))
  raw.prepare("DELETE FROM meta WHERE key = ?").run(migrationMetaKey(configPath))
  raw.close()
}

/**
 * Runs `fn` with `process.env` pinned to the fixture env for the duration:
 * `runMigrateCli` consults `process.env` directly, so the home, config, and
 * legacy default trees must be pinned for the call. Every touched key is
 * restored afterwards.
 * @param env The env to pin.
 * @param fn The call to make.
 * @returns Whatever `fn` returns.
 */
async function withPinnedEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const touched: Array<[string, string | undefined]> = []
  for (const [key, value] of Object.entries(env)) {
    touched.push([key, process.env[key]])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await fn()
  } finally {
    for (const [key, prev] of touched) {
      if (prev === undefined) delete process.env[key]
      else process.env[key] = prev
    }
  }
}

/**
 * Sums a report's per-source rows.
 * @param report The migration report.
 * @returns The total converted rows (config keys included).
 */
function reportRows(report: MigrateReport): number {
  return report.totals.rows
}

test("converts jsonl families, anchors, approvals, trace, and evidence into the database with counts", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1", result: "PASS" }),
    row("2026-01-01T10:01:00.000Z", { type: "error", error: "boom" }),
    "not json at all",
    row("2026-01-01T10:02:00.000Z", { type: "gate", sessionID: "p1", result: "FAIL" }),
    // A committed epoch: the migrated anchor re-points at its recomputed
    // root, which the post-conversion verify (folding the anchors too)
    // checks against the fold's refs.
    row("2026-01-01T10:03:00.000Z", {
      type: "chain-epoch",
      source: "shared",
      epoch: 0,
      count: 4,
      root: "legacyroot",
      head: "legacyhead",
    }),
  ])
  writeLegacy(home, "opencode/sessions/p1.jsonl", [
    row("2026-01-01T11:00:00.000Z", { type: "prompt", sessionID: "p1" }),
  ])
  writeLegacy(home, "opencode/anchors.jsonl", [
    row("2026-01-01T10:02:00.000Z", { source: "shared", epoch: 0, root: "r", head: "h" }),
  ])
  writeLegacy(home, "opencode/approved-plans.jsonl", [
    JSON.stringify({ name: "plan.md", key: "a".repeat(64), project: "0123456789abcdef" }),
    '{"name": "bad", "key": 4, "project": "x"}',
  ])
  writeLegacy(home, "opencode/gate-events.log", [
    "2026-01-01 10:05 | orchestrator | dispatch | did a thing | p1",
    "2026-01-01 10:06 | reviewer | verdict | approved, then | re-checked",
    "too | few",
  ])
  writeLegacy(home, "claude-code/telemetry.jsonl", [
    row("2026-01-01T12:00:00.000Z", { type: "unmatched-agent-type", agentType: "x" }),
  ])
  writeLegacy(home, "claude-code/evidence/evidence.jsonl", [
    row("2026-01-01T12:01:00.000Z", { type: "evidence", event: "emit", sessionID: "cc1" }),
    row("2026-01-01T12:02:00.000Z", { type: "evidence", event: "emit" }),
  ])
  const report = await migrateHome({ env })

  // Per-source counts: the shared family carried 3 rows and 1 skip; the
  // unparseable line rides as an inert migrate-skip row so counts reconcile.
  const shared = report.sources.find((s) => s.family === "shared")!
  assert.equal(shared.kind, "entries")
  assert.equal(shared.rows, 4)
  assert.equal(shared.skip, 1)
  const approvals = report.sources.find((s) => s.kind === "approvals")!
  assert.equal(approvals.rows, 1)
  assert.equal(approvals.skip, 1)
  const gateLog = report.sources.find((s) => s.path.endsWith("gate-events.log"))!
  assert.equal(gateLog.rows, 2)
  assert.equal(gateLog.skip, 1)
  const evidence = report.sources.find((s) => s.kind === "evidence")!
  assert.equal(evidence.rows, 1)
  assert.equal(evidence.skip, 1)
  assert.equal(report.verify?.ok, true)
  assert.equal(reportRows(report), 4 + 1 + 1 + 1 + 2 + 1 + 1)

  const db = openMigrated(home)
  try {
    assert.equal(db.store.countEntries({ harness: "opencode", family: "shared" }), 5) // 4 + skip row
    assert.equal(db.store.countEntries({ harness: "opencode", family: "p1" }), 1)
    const anchors = db.store.anchorsForVerify()
    assert.equal(anchors.length, 1)
    assert.equal(anchors[0]!.source, "opencode/shared")
    assert.equal(anchors[0]!.sink, "session-state")
    assert.equal(db.store.readTrace().length, 3)
    const bundles = db.store.evidenceBundles({})
    assert.equal(bundles.length, 1)
    assert.equal(bundles[0]!.sessionID, "cc1")
    const approval = db.store.getApproval("opencode", "0123456789abcdef", "a".repeat(64))
    assert.notEqual(approval, null)
    assert.deepEqual(
      { name: approval!.name, scheme: approval!.scheme },
      { name: "plan.md", scheme: null },
    )
    // Legacy files are never deleted (convert, not move).
    assert.equal(fs.existsSync(path.join(home, "opencode/turnstile.jsonl")), true)
  } finally {
    closeDatabase(db)
  }
})

test("converts rotated generations and gzip archives oldest-first, carrying a torn tail", async () => {
  const { home, env } = fixtureEnv()
  const dir = path.join(home, "opencode")
  // Oldest: a gzip archive; then generation .1; the current file ends in a
  // torn tail (no terminating newline, a crashed append): a parseable torn
  // row converts, and an unparseable torn fragment rides as its skip carrier.
  fs.mkdirSync(path.join(dir, "archive"))
  fs.writeFileSync(
    path.join(dir, "archive/turnstile.jsonl.000000000000001-000.gz"),
    zlib.gzipSync(row("2026-01-01T09:00:00.000Z", { type: "gate", n: 1 }) + "\n"),
  )
  fs.writeFileSync(
    path.join(dir, "turnstile.jsonl.1"),
    row("2026-01-01T09:30:00.000Z", { type: "gate", n: 2 }) + "\n",
  )
  fs.writeFileSync(
    path.join(dir, "turnstile.jsonl"),
    row("2026-01-01T10:00:00.000Z", { type: "gate", n: 3 }) +
      "\n" +
      row("2026-01-01T10:01:00.000Z", { type: "gate", n: 4 }) +
      "\n" +
      '{"ts":"2026-01-01T10:02:00.00',
  )
  // A corrupt archive is skipped (fail-open read) and counted as an
  // unreadable generation, so the summary reconciles honestly.
  fs.writeFileSync(path.join(dir, "archive/turnstile.jsonl.000000000000000-000.gz"), "junk")
  const report = await migrateHome({ env })
  const shared = report.sources.find((s) => s.family === "shared")!
  // The torn tail is carried, not dropped (the legacy writer leaves the
  // partial line in the file and the legacy readers keep it): the complete
  // parseable row converts and the torn fragment rides as its skip carrier.
  assert.equal(shared.rows, 4)
  assert.equal(shared.skip, 1)
  assert.equal(shared.unreadable, 1)

  const db = openMigrated(home)
  try {
    const entries = db.store.readEntries({ harness: "opencode", family: "shared" })
    assert.deepEqual(
      entries.map((e) => JSON.parse(e.payload).n ?? null),
      [1, 2, 3, 4, null],
    )
    assert.equal(entries[4]!.type, "migrate-skip")
    // The unreadable archive is named in the rendered report.
    assert.match(formatMigrateReport(report), /1 generations unreadable/)
  } finally {
    closeDatabase(db)
  }
})

test("first converted row per family carries the trust_root stamp and verify folds ok across the cut", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/turnstile.jsonl", [
    // The family's oldest generation was rotated away: the first surviving
    // row declares the provenance prevHash the stamp must carry.
    row("2026-01-01T10:00:00.000Z", {
      type: "gate",
      sessionID: "p1",
      seq: 7,
      prevHash: "legacyprovenance",
      hash: "legacyhash1",
    }),
    row("2026-01-01T10:01:00.000Z", { type: "gate", sessionID: "p1", seq: 8, hash: "legacyhash2" }),
    // Two committed legacy epochs: their declared roots are recomputed over
    // the re-chained rows so the fold and the migrated anchors agree.
    row("2026-01-01T10:02:00.000Z", {
      type: "chain-epoch",
      source: "shared",
      epoch: 0,
      count: 2,
      root: "legacyroot0",
      head: "legacyhead0",
    }),
    row("2026-01-01T10:03:00.000Z", { type: "gate", sessionID: "p1" }),
    row("2026-01-01T10:04:00.000Z", {
      type: "chain-epoch",
      source: "shared",
      epoch: 1,
      count: 1,
      root: "legacyroot1",
      head: "legacyhead1",
    }),
  ])
  writeLegacy(home, "opencode/sessions/p2.jsonl", [
    row("2026-01-01T11:00:00.000Z", { type: "prompt", sessionID: "p2" }),
  ])
  writeLegacy(home, "opencode/anchors.jsonl", [
    row("2026-01-01T10:02:00.000Z", {
      source: "shared",
      epoch: 0,
      root: "legacyroot0",
      head: "legacyhead0",
    }),
    row("2026-01-01T10:04:00.000Z", {
      source: "shared",
      epoch: 1,
      root: "legacyroot1",
      head: "legacyhead1",
    }),
  ])
  const report = await migrateHome({ env })
  assert.equal(report.verify?.ok, true)

  const db = openMigrated(home)
  try {
    const shared = db.store.readEntries({ harness: "opencode", family: "shared" })
    const first = shared[0]!
    assert.equal(first.trustRoot, true)
    assert.equal(first.prevHash, "legacyprovenance")
    // A family whose first legacy row declares no prevHash stamps "".
    const p2 = db.store.readEntries({ harness: "opencode", family: "p2" })
    assert.equal(p2[0]!.trustRoot, true)
    assert.equal(p2[0]!.prevHash, "")
    // Later rows are unstamped and chain from the stamp row.
    assert.equal(shared[1]!.trustRoot, false)
    assert.equal(shared[1]!.prevHash, first.hash)

    // The fold is ok and its epoch refs carry the recomputed roots; the
    // migrated anchors were re-pointed at those same roots.
    const folds = foldAllFamilies(db.store)
    assert.ok(
      folds.every((f) => f.verdict.status === "ok"),
      JSON.stringify(folds),
    )
    const sharedFold = folds.find((f) => f.source === "opencode/shared")!
    const anchors = db.store.anchorsForVerify()
    assert.equal(anchors.length, 2)
    for (const ref of sharedFold.verdict.status === "ok" ? sharedFold.refs : []) {
      const anchor = anchors.find((a) => a.epoch === ref.epoch)!
      assert.equal(anchor.root, ref.root)
      assert.equal(anchor.head, ref.head)
    }
  } finally {
    closeDatabase(db)
  }
})

test("an anchor whose epoch the conversion never saw is reported absent; a pruned-prefix anchor is not", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
    row("2026-01-01T10:01:00.000Z", {
      type: "chain-epoch",
      source: "shared",
      epoch: 0,
      count: 1,
      root: "r0",
      head: "h0",
    }),
  ])
  // A family whose oldest converted epoch is 2 (older generations pruned).
  writeLegacy(home, "opencode/sessions/p3.jsonl", [
    row("2026-01-01T11:00:00.000Z", { type: "gate", sessionID: "p3" }),
    row("2026-01-01T11:01:00.000Z", {
      type: "chain-epoch",
      source: "p3",
      epoch: 2,
      count: 1,
      root: "r2",
      head: "h2",
    }),
  ])
  writeLegacy(home, "opencode/anchors.jsonl", [
    // Mid-file loss: epoch 90 was never converted and sits above the
    // family's oldest converted epoch, so the verify surface reports it
    // absent on this home forever; the migration reports the same verdict.
    row("2026-01-01T10:02:00.000Z", { source: "shared", epoch: 90, root: "gone", head: "gone" }),
    // Below the family's oldest converted epoch: a pruned prefix, whose
    // absence is undetectable and never reported.
    row("2026-01-01T11:02:00.000Z", { source: "p3", epoch: 1, root: "pruned", head: "pruned" }),
  ])
  const report = await migrateHome({ env })
  assert.equal(report.verify?.ok, false)
  assert.deepEqual(report.verify?.broken, ["anchored epoch opencode/shared#90 absent from journal"])
  const db = openMigrated(home)
  try {
    // The un-re-pointable anchor keeps its declared values in the table.
    assert.equal(db.store.anchorsForVerify().find((a) => a.epoch === 90)!.root, "gone")
  } finally {
    closeDatabase(db)
  }
})

test("a re-run after a crash between the family's stamp and the anchors conversion re-points at the committed roots", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
    row("2026-01-01T10:01:00.000Z", {
      type: "chain-epoch",
      source: "shared",
      epoch: 0,
      count: 1,
      root: "legacyroot0",
      head: "legacyhead0",
    }),
    row("2026-01-01T10:02:00.000Z", { type: "gate", sessionID: "p1" }),
    row("2026-01-01T10:03:00.000Z", {
      type: "chain-epoch",
      source: "shared",
      epoch: 1,
      count: 1,
      root: "legacyroot1",
      head: "legacyhead1",
    }),
  ])
  // Run 1 converts and stamps the family but dies before the anchors source
  // exists (the crash window the entries-first ordering cannot cover: the
  // re-run records the family as already migrated, so its recomputed roots
  // are not in the re-run's map).
  const first = await migrateHome({ env })
  assert.equal(first.verify?.ok, true)
  writeLegacy(home, "opencode/anchors.jsonl", [
    row("2026-01-01T10:04:00.000Z", {
      source: "shared",
      epoch: 0,
      root: "legacyroot0",
      head: "legacyhead0",
    }),
    row("2026-01-01T10:05:00.000Z", {
      source: "shared",
      epoch: 1,
      root: "legacyroot1",
      head: "legacyhead1",
    }),
  ])
  const rerun = await migrateHome({ env })
  const anchorReport = rerun.sources.find((s) => s.kind === "anchors")!
  assert.equal(anchorReport.rows, 2)
  assert.equal(rerun.verify?.ok, true)
  const db = openMigrated(home)
  try {
    // Both anchors re-point at the family's committed recomputed roots (read
    // from the database), not at their declared legacy values.
    const folds = foldAllFamilies(db.store)
    const sharedFold = folds.find((f) => f.source === "opencode/shared")!
    assert.ok(sharedFold.verdict.status === "ok", JSON.stringify(folds))
    const anchors = db.store.anchorsForVerify()
    assert.equal(anchors.length, 2)
    for (const ref of sharedFold.refs) {
      const anchor = anchors.find((a) => a.epoch === ref.epoch)!
      assert.equal(anchor.root, ref.root)
      assert.equal(anchor.head, ref.head)
    }
  } finally {
    closeDatabase(db)
  }
})

test("committed epoch rows too damaged to read leave the anchor's declared values in place", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
    row("2026-01-01T10:01:00.000Z", {
      type: "chain-epoch",
      source: "shared",
      epoch: 0,
      count: 1,
      root: "r0",
      head: "h0",
    }),
  ])
  await migrateHome({ env })
  // Raw-database writes leave chain-epoch rows whose payloads cannot yield a
  // usable re-point (not JSON, no epoch, a non-string root, a missing head).
  const db = openMigrated(home)
  db.store.withImmediateWrite((tx) => {
    const damaged: ReadonlyArray<[string]> = [
      ["not json at all"],
      ['{"type":"chain-epoch","root":"r","head":"h"}'],
      ['{"type":"chain-epoch","epoch":2,"root":5,"head":"h"}'],
      ['{"type":"chain-epoch","epoch":3,"root":"r"}'],
    ]
    for (const [payload] of damaged) {
      tx.insertEntry({
        harness: "opencode",
        family: "shared",
        ts: "2026-01-01T11:00:00.000Z",
        type: "chain-epoch",
        sessionID: null,
        payload,
        prevHash: "",
        hash: "damaged",
      })
    }
  })
  closeDatabase(db)
  writeLegacy(home, "opencode/anchors.jsonl", [
    row("2026-01-01T10:02:00.000Z", { source: "shared", epoch: 0, root: "a0", head: "a0" }),
    row("2026-01-01T10:03:00.000Z", { source: "shared", epoch: 1, root: "a1", head: "a1" }),
    row("2026-01-01T10:04:00.000Z", { source: "shared", epoch: 2, root: "a2", head: "a2" }),
    row("2026-01-01T10:05:00.000Z", { source: "shared", epoch: 3, root: "a3", head: "a3" }),
  ])
  await migrateHome({ env })
  const reopened = openMigrated(home)
  try {
    const anchors = reopened.store.anchorsForVerify()
    assert.equal(anchors.length, 4)
    // The usable committed row still re-points its anchor; the epochs whose
    // committed rows are damaged or missing keep their declared roots
    // (recording a corrupt re-point would be worse than keeping the claim).
    const committed = reopened.store
      .readEntries({ harness: "opencode", family: "shared" })
      .find((e) => e.ts === "2026-01-01T10:01:00.000Z")!
    const recomputed = JSON.parse(committed.payload).root as string
    assert.notEqual(recomputed, "a0")
    assert.equal(anchors.find((a) => a.epoch === 0)!.root, recomputed)
    assert.equal(anchors.find((a) => a.epoch === 1)!.root, "a1")
    assert.equal(anchors.find((a) => a.epoch === 2)!.root, "a2")
    assert.equal(anchors.find((a) => a.epoch === 3)!.root, "a3")
  } finally {
    closeDatabase(reopened)
  }
})

test("a claude-code session sink's snapshot header converts as the family's synthetic first row", async () => {
  const { home, env } = fixtureEnv()
  const header = {
    sessionKey: "cc1",
    epoch: 2,
    transcriptFingerprint: "fp",
    lastAppliedEventId: "cc1:9",
    lastSequence: 9,
    journalByteOffset: 128,
    capabilitiesDigest: "cap",
  }
  writeLegacy(home, "claude-code/sessions/cc1.jsonl", [
    JSON.stringify(header),
    row("2026-01-01T12:00:00.000Z", { type: "gate", sessionID: "cc1", eventId: "cc1:10" }),
  ])
  const report = await migrateHome({ env })
  const sink = report.sources.find((s) => s.family === "cc1")!
  assert.equal(sink.kind, "entries")
  assert.equal(sink.rows, 2)
  assert.equal(sink.skip, 0)
  assert.equal(report.verify?.ok, true)
  const db = openMigrated(home)
  try {
    const entries = db.store.readEntries({ harness: "claude-code", family: "cc1" })
    // The header rides as the family's first row, carrying its seven fields
    // in the payload so the replayed state can seed from it.
    assert.equal(entries[0]!.type, "cc-snapshot")
    assert.equal(entries[0]!.trustRoot, true)
    assert.equal(entries[0]!.sessionID, "cc1")
    const payload = JSON.parse(entries[0]!.payload)
    assert.equal(payload.snapshot.sessionKey, "cc1")
    assert.equal(payload.snapshot.lastSequence, 9)
    assert.equal(payload.snapshot.journalByteOffset, 128)
    assert.equal(entries[1]!.type, "gate")
    assert.ok(foldAllFamilies(db.store).every((f) => f.verdict.status === "ok"))
  } finally {
    closeDatabase(db)
  }
})

test("a migrated CC family replays through the live state cycle identically", async () => {
  // docstring: the migration's synthetic cc-snapshot row and the re-chained
  // data rows must seed the live fold exactly as the legacy sink's header
  // and rows did: the four enforcement fields carry over and the replayed
  // row set matches, across two generations.
  const { home, env } = fixtureEnv()
  const header = {
    sessionKey: "cc2",
    epoch: 4,
    transcriptFingerprint: "fp-legacy",
    lastAppliedEventId: "cc2:3",
    lastSequence: 3,
    journalByteOffset: 100,
    capabilitiesDigest: "cap-legacy",
  }
  // Two generations: the older one holds the header and the first rows, the
  // current one the newest row (the file walk reads both, oldest last).
  writeLegacy(home, "claude-code/sessions/cc2.jsonl.1", [
    JSON.stringify(header),
    row("2026-01-01T12:00:00.000Z", { type: "gate", sessionID: "cc2", eventId: "cc2:2" }),
    row("2026-01-01T12:01:00.000Z", { type: "gate", sessionID: "cc2", eventId: "cc2:3" }),
  ])
  writeLegacy(home, "claude-code/sessions/cc2.jsonl", [
    row("2026-01-01T12:02:00.000Z", {
      type: "verdict",
      sessionID: "cc2",
      marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
    }),
  ])
  const report = await migrateHome({ env })
  assert.equal(report.verify?.ok, true)
  const db = openMigrated(home)
  try {
    const loaded = loadCcState(db.store, "cc2")
    // The snapshot seed is the legacy header's four enforcement fields.
    assert.deepEqual(
      loaded.snapshot && {
        epoch: loaded.snapshot.epoch,
        transcriptFingerprint: loaded.snapshot.transcriptFingerprint,
        lastAppliedEventId: loaded.snapshot.lastAppliedEventId,
        capabilitiesDigest: loaded.snapshot.capabilitiesDigest,
      },
      {
        epoch: 4,
        transcriptFingerprint: "fp-legacy",
        lastAppliedEventId: "cc2:3",
        capabilitiesDigest: "cap-legacy",
      },
    )
    // The replayed rows are the legacy replay set: every data row of the
    // family, chronological, with the volatile stamps dropped.
    assert.deepEqual(
      loaded.rows.map(({ ts: _t, ...rest }) => rest),
      [
        { eventId: "cc2:2", type: "gate", sessionID: "cc2" },
        { eventId: "cc2:3", type: "gate", sessionID: "cc2" },
        {
          type: "verdict",
          sessionID: "cc2",
          marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
        },
      ],
    )
  } finally {
    closeDatabase(db)
  }
})

test("refuses while a legacy pidfile or lock is live; lists blocking keys", async () => {
  const { home, env } = fixtureEnv()
  const sink = writeLegacy(home, "opencode/sessions/p1.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "prompt", sessionID: "p1" }),
  ])
  // A live holder (this process) blocks the migration, naming the key. The
  // refusal precedes everything, `--prune` included: nothing is deleted.
  fs.writeFileSync(`${sink}.pidlock`, JSON.stringify({ pid: process.pid }))
  await assert.rejects(
    () => migrateHome({ env, prune: true }),
    /refusing to migrate while legacy sessions are live: p1 \(.*p1\.jsonl\.pidlock\)/,
  )
  assert.equal(fs.existsSync(sink), true, "the live-blocked legacy file survives")
  assert.equal(fs.existsSync(env.TURNSTILE_CONFIG!), true, "the config survives")
  // A dead holder is stealable and does not block.
  const dead = spawnSync(process.execPath, ["-e", ""])
  fs.writeFileSync(`${sink}.pidlock`, JSON.stringify({ pid: dead.pid }))
  // An unparseable pidfile is stealable too, but a live .lock mutex blocks.
  fs.writeFileSync(`${sink}.pidlock`, "not json")
  fs.mkdirSync(`${sink}.lock`)
  await assert.rejects(() => migrateHome({ env }), /p1 \(.*p1\.jsonl\.lock\)/)
  // A stale .lock mutex (a crashed holder's, past the staleness bound the
  // legacy lock protocol steals by) does not block the migration.
  const stale = new Date(Date.now() - 60_000)
  fs.utimesSync(`${sink}.lock`, stale, stale)
  await assert.doesNotReject(() => migrateHome({ env }))
})

test("idempotent re-run skips meta-recorded sources and completes a partial root", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  writeLegacy(home, "opencode/sessions/p1.jsonl", [
    row("2026-01-01T11:00:00.000Z", { type: "prompt", sessionID: "p1" }),
  ])
  const first = await migrateHome({ env })
  assert.ok(first.sources.every((s) => !s.already))
  const second = await migrateHome({ env })
  assert.ok(second.sources.every((s) => s.already && s.rows === 0))
  assert.equal(second.totals.rows, 0)

  // A run interrupted between sources (the p1 sink converted and stamped,
  // the shared journal converted but not yet stamped) re-runs only the
  // unrecorded source, and the row the database already holds is skipped as
  // a duplicate rather than appended a second time.
  const p1Source = path.join(home, "opencode/sessions/p1.jsonl")
  const db = openMigrated(home)
  const interrupted = emptyMigrationStamp()
  interrupted.paths.add(p1Source)
  for (const [p, fp] of captureFingerprints([p1Source])) interrupted.fps.set(p, fp)
  stampMigrationMeta(db.store, home, interrupted.paths, interrupted.fps)
  closeDatabase(db)
  const third = await migrateHome({ env })
  assert.equal(third.sources.find((s) => s.family === "p1")!.already, true)
  const sharedThird = third.sources.find((s) => s.family === "shared")!
  assert.equal(sharedThird.already, false)
  assert.equal(sharedThird.rows, 0)
  assert.equal(sharedThird.duplicates, 1)
  const reopened = openMigrated(home)
  try {
    assert.deepEqual(
      [...readMigrationStamp(reopened.store, home).paths].sort(),
      [p1Source, path.join(home, "opencode/turnstile.jsonl")].sort(),
    )
    assert.ok(foldAllFamilies(reopened.store).every((f) => f.verdict.status === "ok"))
  } finally {
    closeDatabase(reopened)
  }
})

test("a shared journal that grew after its stamp re-runs and converts only the new rows", async () => {
  const { home, env } = fixtureEnv()
  const shared = writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  // A still-open legacy session appends rows after the conversion stamped
  // the meta row: the next run must re-read the file, not report `already`.
  fs.appendFileSync(
    shared,
    row("2026-01-01T11:00:00.000Z", { type: "gate", sessionID: "p1" }) + "\n",
  )
  const second = await migrateHome({ env })
  const report = second.sources.find((s) => s.family === "shared")!
  assert.equal(report.already, false)
  assert.equal(report.rows, 1)
  assert.equal(report.duplicates, 1)
  const db = openMigrated(home)
  try {
    assert.equal(db.store.countEntries({ harness: "opencode", family: "shared" }), 2)
  } finally {
    closeDatabase(db)
  }
})

test("a claude-code session sink that grew after its stamp re-runs and dedups its snapshot row", async () => {
  const { home, env } = fixtureEnv()
  const header = {
    sessionKey: "cc1",
    epoch: 1,
    transcriptFingerprint: "fp",
    lastAppliedEventId: "cc1:1",
    lastSequence: 1,
    journalByteOffset: 100,
    capabilitiesDigest: "cap",
  }
  const sink = writeLegacy(home, "claude-code/sessions/cc1.jsonl", [
    JSON.stringify(header),
    row("2026-01-01T12:00:00.000Z", { type: "gate", sessionID: "cc1", eventId: "cc1:1" }),
  ])
  await migrateHome({ env })
  fs.appendFileSync(
    sink,
    row("2026-01-01T12:01:00.000Z", { type: "gate", sessionID: "cc1", eventId: "cc1:2" }) + "\n",
  )
  const second = await migrateHome({ env })
  const report = second.sources.find((s) => s.family === "cc1")!
  assert.equal(report.already, false)
  assert.equal(report.rows, 1, "only the appended data row converts")
  assert.equal(report.duplicates, 2, "the stored data row and the snapshot row dedup")
  const db = openMigrated(home)
  try {
    const entries = db.store.readEntries({ harness: "claude-code", family: "cc1" })
    assert.equal(entries.filter((e) => e.type === "gate").length, 2)
    assert.equal(entries.filter((e) => e.type === "cc-snapshot").length, 1)
  } finally {
    closeDatabase(db)
  }
})

test("a claude-code trace sink that grew after its stamp re-runs through the non-entry dedup", async () => {
  const { home, env } = fixtureEnv()
  const trace = writeLegacy(home, "claude-code/telemetry.jsonl", [
    row("2026-01-01T12:00:00.000Z", { type: "error", error: "first" }),
  ])
  await migrateHome({ env })
  fs.appendFileSync(
    trace,
    row("2026-01-01T12:01:00.000Z", { type: "error", error: "second" }) + "\n",
  )
  const second = await migrateHome({ env })
  const report = second.sources.find((s) => s.kind === "trace")!
  assert.equal(report.already, false)
  assert.equal(report.rows, 1)
  assert.equal(report.duplicates, 1)
  const db = openMigrated(home)
  try {
    assert.equal(db.store.readTrace({ harness: "claude-code" }).length, 2)
  } finally {
    closeDatabase(db)
  }
})

test("a legacy path-only stamp re-runs once and re-stamps with fingerprints", async () => {
  const { home, env } = fixtureEnv()
  const shared = writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  // The stamp an engine that recorded no fingerprints leaves behind: the
  // re-run is the recovery path, and it is a no-op for converted rows.
  setRootMeta(home, home, [shared])
  const rerun = await migrateHome({ env })
  const report = rerun.sources.find((s) => s.family === "shared")!
  assert.equal(report.already, false)
  assert.equal(report.rows, 0, "the row the database already holds dedups")
  assert.equal(report.duplicates, 1)
  const db = openMigrated(home)
  try {
    assert.deepEqual([...completedSources(db.store, home)], [shared])
    const stamp = readMigrationStamp(db.store, home)
    assert.ok(fingerprintsMatch(stamp.fps.get(shared), sourceFingerprint(shared)))
  } finally {
    closeDatabase(db)
  }
})

test("a source whose mtime changed without growing re-runs once and then skips again", async () => {
  const { home, env } = fixtureEnv()
  const shared = writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  const st = fs.statSync(shared)
  fs.utimesSync(shared, new Date(st.atimeMs), new Date(st.mtimeMs + 5_000))
  const rerun = await migrateHome({ env })
  const report = rerun.sources.find((s) => s.family === "shared")!
  assert.equal(report.already, false)
  assert.equal(report.rows, 0)
  assert.equal(report.duplicates, 1)
  // The refreshed stamp matches the touched file, so the next run skips.
  const again = await migrateHome({ env })
  assert.ok(again.sources.every((s) => s.already && s.rows === 0))
})

test("a new archive alongside an unchanged recorded source joins the stamp at skip time", async () => {
  const { home, env } = fixtureEnv()
  const shared = writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  // An empty archive appears without the current file changing: the skip
  // arm still fires, and the archive joins the stamp with its fingerprint.
  const archiveDir = path.join(home, "opencode", "archive")
  fs.mkdirSync(archiveDir)
  const archive = path.join(archiveDir, "turnstile.jsonl.20260102.gz")
  fs.writeFileSync(archive, zlib.gzipSync(Buffer.from("")))
  const second = await migrateHome({ env })
  const report = second.sources.find((s) => s.family === "shared")!
  assert.equal(report.already, true)
  const db = openMigrated(home)
  try {
    const stamp = readMigrationStamp(db.store, home)
    assert.ok(stamp.paths.has(archive))
    assert.ok(fingerprintsMatch(stamp.fps.get(archive), sourceFingerprint(archive)))
    assert.ok(fingerprintsMatch(stamp.fps.get(shared), sourceFingerprint(shared)))
  } finally {
    closeDatabase(db)
  }
})

test("the dry run predicts a grown source's re-run with the live run's counts", async () => {
  const { home, env } = fixtureEnv()
  const shared = writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  fs.appendFileSync(
    shared,
    row("2026-01-01T11:00:00.000Z", { type: "gate", sessionID: "p1" }) + "\n",
  )
  const dry = await migrateHome({ env, dryRun: true })
  const report = dry.sources.find((s) => s.family === "shared")!
  assert.equal(report.already, false)
  assert.equal(report.rows, 1)
  assert.equal(report.duplicates, 1)
  const live = await migrateHome({ env })
  assert.equal(live.totals.rows, dry.totals.rows)
  assert.equal(live.totals.duplicates, dry.totals.duplicates)
})

test("a dry-run prune keeps a source that grew after its stamp", async () => {
  const { home, env } = fixtureEnv()
  const shared = writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  fs.appendFileSync(
    shared,
    row("2026-01-01T11:00:00.000Z", { type: "gate", sessionID: "p1" }) + "\n",
  )
  // The dry run converts nothing, so the stale stamp reaches the prune
  // listing: the source predicts the re-run and the file is kept, on disk.
  const report = await migrateHome({ env, dryRun: true, prune: true })
  const listed = report.sources.find((s) => s.family === "shared")!
  assert.equal(listed.already, false)
  assert.deepEqual(report.prune!.kept, [path.resolve(shared)])
  assert.equal(report.prune!.deleted.includes(path.resolve(shared)), false)
  assert.equal(fs.existsSync(shared), true)
})

test("a live prune deletes a grown source only after the re-run converted it", async () => {
  const { home, env } = fixtureEnv()
  const shared = writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  fs.appendFileSync(
    shared,
    row("2026-01-01T11:00:00.000Z", { type: "gate", sessionID: "p1" }) + "\n",
  )
  const report = await migrateHome({ env, prune: true })
  const listed = report.sources.find((s) => s.family === "shared")!
  assert.equal(listed.already, false)
  assert.equal(listed.rows, 1)
  // The conversion pass re-stamped the pre-read fingerprint, so the prune
  // pass's deletion-time check matches: the file deletes only after every
  // row it holds is in the database.
  assert.ok(report.prune!.deleted.includes(path.resolve(shared)))
  assert.equal(fs.existsSync(shared), false)
  const db = openMigrated(home)
  try {
    assert.equal(db.store.countEntries({ harness: "opencode", family: "shared" }), 2)
  } finally {
    closeDatabase(db)
  }
})

test("a re-run whose meta stamp was lost does not duplicate the family's existing rows", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/sessions/p1.jsonl", [
    row("2026-01-01T11:00:00.000Z", { type: "prompt", sessionID: "p1" }),
    // A committed epoch row: its stored payload carries the recomputed root,
    // so the re-run must dedup it by its legacy identity (ts + epoch), not
    // by payload, or a fabricated empty-window root would overwrite it.
    row("2026-01-01T11:01:00.000Z", {
      type: "chain-epoch",
      source: "p1",
      epoch: 0,
      count: 1,
      root: "legacyroot",
      head: "legacyhead",
    }),
  ])
  await migrateHome({ env })
  // The converted source's meta stamp is lost (a crash between the family's
  // committed insert and the stamp), and the file gained an older generation.
  writeLegacy(home, "opencode/sessions/p1.jsonl.1", [
    row("2026-01-01T10:30:00.000Z", { type: "prompt", sessionID: "p1" }),
  ])
  wipeMigrationMeta(home)
  const rerun = await migrateHome({ env })
  const p1Report = rerun.sources.find((s) => s.family === "p1")!
  // The rows the database already holds are skipped as duplicates; only the
  // new generation's older row converts.
  assert.equal(p1Report.rows, 1)
  assert.equal(p1Report.duplicates, 2)
  const reopened = openMigrated(home)
  try {
    // The family holds each legacy row exactly once: the original stamp row
    // stays the family's only trust root and the fold stays ok.
    const p1 = reopened.store.readEntries({ harness: "opencode", family: "p1" })
    assert.equal(p1.length, 3)
    assert.equal(p1[0]!.trustRoot, true)
    assert.ok(p1.slice(1).every((e) => !e.trustRoot))
    assert.equal(p1.filter((e) => e.type === "chain-epoch").length, 1)
    assert.ok(foldAllFamilies(reopened.store).every((f) => f.verdict.status === "ok"))
  } finally {
    closeDatabase(reopened)
  }
})

test("a re-run whose meta stamp was lost does not re-append a claude-code sink's snapshot row or skip carrier", async () => {
  const { home, env } = fixtureEnv()
  const header = {
    sessionKey: "cc1",
    epoch: 0,
    transcriptFingerprint: "fp",
    lastAppliedEventId: "cc1:1",
    lastSequence: 1,
    journalByteOffset: 8,
    capabilitiesDigest: "cap",
  }
  writeLegacy(home, "claude-code/sessions/cc1.jsonl", [
    JSON.stringify(header),
    row("2026-01-01T12:00:00.000Z", { type: "gate", sessionID: "cc1" }),
    "garbage line",
  ])
  await migrateHome({ env })
  wipeMigrationMeta(home)
  const rerun = await migrateHome({ env })
  const cc = rerun.sources.find((s) => s.family === "cc1")!
  // Every line the database already holds dedups: the snapshot row by its
  // header identity, the gate row by payload, the skip carrier by its raw
  // line (its timestamp is the migration time, so payload would not match).
  assert.equal(cc.rows, 0)
  assert.equal(cc.duplicates, 3)
  assert.equal(cc.skip, 0)
  const reopened = openMigrated(home)
  try {
    const entries = reopened.store.readEntries({ harness: "claude-code", family: "cc1" })
    assert.equal(entries.length, 3)
    assert.equal(entries.filter((e) => e.type === "cc-snapshot").length, 1)
    assert.equal(entries.filter((e) => e.type === "migrate-skip").length, 1)
    assert.ok(foldAllFamilies(reopened.store).every((f) => f.verdict.status === "ok"))
  } finally {
    closeDatabase(reopened)
  }
})

test("a re-run whose meta stamp was lost counts the non-entry kinds' existing rows as duplicates", async () => {
  const { home, env } = fixtureEnv()
  const key = "k".repeat(64)
  writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
    row("2026-01-01T10:01:00.000Z", {
      type: "chain-epoch",
      source: "shared",
      epoch: 0,
      count: 1,
      root: "legacyroot",
      head: "legacyhead",
    }),
  ])
  writeLegacy(home, "opencode/anchors.jsonl", [
    row("2026-01-01T10:02:00.000Z", { source: "shared", epoch: 0, root: "r", head: "h" }),
  ])
  writeLegacy(home, "opencode/approved-plans.jsonl", [
    JSON.stringify({ name: "plan.md", key, project: "0".repeat(16) }),
  ])
  writeLegacy(home, "opencode/gate-events.log", [
    "2026-01-01 10:05 | orchestrator | dispatch | did a thing | p1",
  ])
  writeLegacy(home, "claude-code/evidence/evidence.jsonl", [
    row("2026-01-01T12:00:00.000Z", { type: "evidence", event: "emit", sessionID: "cc1" }),
  ])
  const first = await migrateHome({ env })
  assert.equal(first.verify?.ok, true)
  wipeMigrationMeta(home)
  // The dry run consults the existing rows read-only and lists the same
  // duplicates the live run then produces.
  const dry = await migrateHome({ env, dryRun: true })
  const rerun = await migrateHome({ env })
  for (const report of [dry, rerun]) {
    for (const kind of ["anchors", "approvals", "trace", "evidence"]) {
      const s = report.sources.find((r) => r.kind === kind)!
      assert.equal(s.rows, 0, `${report.dryRun ? "dry run" : "live run"}: ${kind} rows`)
      assert.equal(s.duplicates, 1, `${report.dryRun ? "dry run" : "live run"}: ${kind} duplicates`)
    }
  }
  const db = openMigrated(home)
  try {
    // The database holds each record exactly once: the trace row in
    // particular (its table has no unique key, so a re-append would have
    // been permanent), and the anchor keeps its recomputed root.
    assert.equal(db.store.anchorsForVerify().length, 1)
    assert.equal(db.store.readTrace().length, 1)
    assert.equal(db.store.evidenceBundles({}).length, 1)
    assert.notEqual(db.store.getApproval("opencode", "0".repeat(16), key), null)
    assert.ok(foldAllFamilies(db.store).every((f) => f.verdict.status === "ok"))
  } finally {
    closeDatabase(db)
  }
})

test("a damaged stored synthetic row falls back to its payload key instead of crashing the re-run", async () => {
  const { home, env } = fixtureEnv()
  const header = {
    sessionKey: "cc1",
    epoch: 0,
    transcriptFingerprint: "fp",
    lastAppliedEventId: "cc1:1",
    lastSequence: 1,
    journalByteOffset: 8,
    capabilitiesDigest: "cap",
  }
  writeLegacy(home, "opencode/sessions/p1.jsonl", [
    row("2026-01-01T11:00:00.000Z", { type: "prompt", sessionID: "p1" }),
    "garbage line",
  ])
  writeLegacy(home, "claude-code/sessions/cc1.jsonl", [
    JSON.stringify(header),
    row("2026-01-01T12:00:00.000Z", { type: "gate", sessionID: "cc1" }),
  ])
  await migrateHome({ env })
  // Add stored synthetic rows whose payloads are too damaged to recover
  // their stable identities from (no line, no snapshot, not even JSON).
  const db = openMigrated(home)
  db.store.withImmediateWrite((tx) => {
    for (const [harness, family, payload] of [
      ["opencode", "p1", '{"type":"migrate-skip"}'],
      ["opencode", "p1", "not json at all"],
      ["claude-code", "cc1", '{"type":"cc-snapshot"}'],
    ] as const) {
      tx.insertEntry({
        harness,
        family,
        ts: "2026-01-01T13:00:00.000Z",
        type: payload.startsWith("{") ? JSON.parse(payload).type : "migrate-skip",
        sessionID: null,
        payload,
        prevHash: "",
        hash: "damaged",
      })
    }
  })
  wipeMigrationMeta(home)
  const rerun = await migrateHome({ env })
  // The damaged rows carry no recoverable identity, so they dedup nothing;
  // every real line the database already holds still dedups by its own
  // payload or identity, and the re-run appends nothing.
  const p1 = rerun.sources.find((s) => s.family === "p1")!
  assert.equal(p1.rows, 0)
  assert.equal(p1.skip, 0)
  assert.equal(p1.duplicates, 2)
  const cc = rerun.sources.find((s) => s.family === "cc1")!
  assert.equal(cc.rows, 0)
  assert.equal(cc.duplicates, 2)
})

test("rebrand-era copies of an epoch-carrying family dedup to one epoch row and one root", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-epoch-dedup-"))
  const tree = path.join(base, ".local/share/turnstile")
  const lines = [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
    row("2026-01-01T10:01:00.000Z", {
      type: "chain-epoch",
      source: "shared",
      epoch: 0,
      count: 1,
      root: "legacyroot",
      head: "legacyhead",
    }),
  ]
  writeLegacy(tree, "turnstile.jsonl", lines)
  writeLegacy(tree, "opencode/turnstile.jsonl", lines)
  writeLegacy(tree, "opencode/anchors.jsonl", [
    row("2026-01-01T10:02:00.000Z", {
      source: "shared",
      epoch: 0,
      root: "legacyroot",
      head: "legacyhead",
    }),
  ])
  const env = {
    HOME: base,
    XDG_DATA_HOME: path.join(base, ".local/share"),
    TURNSTILE_CONFIG: path.join(base, "missing.json"),
  }
  const report = await migrateHome({ env })
  const flat = report.sources.find((s) => s.path.endsWith("turnstile/turnstile.jsonl"))!
  const nested = report.sources.find((s) => s.path.endsWith("turnstile/opencode/turnstile.jsonl"))!
  assert.equal(flat.rows, 2)
  assert.equal(flat.duplicates, 0)
  // The copy's data rows dedup by payload and its epoch row by legacy
  // identity: nothing of the copy converts, so no fabricated empty-window
  // epoch row can join the family.
  assert.equal(nested.rows, 0)
  assert.equal(nested.duplicates, 2)
  const db = openDatabase(path.join(base, ".turnstile", "turnstile.db"))
  try {
    const entries = db.store.readEntries({ harness: "opencode", family: "shared" })
    assert.equal(entries.filter((e) => e.type === "chain-epoch").length, 1)
    // One root: the migrated anchor re-pointed at the single recomputed
    // epoch root, and verify folds ok over the whole cut.
    const folds = foldAllFamilies(db.store)
    assert.ok(
      folds.every((f) => f.verdict.status === "ok"),
      JSON.stringify(folds),
    )
    const anchors = db.store.anchorsForVerify()
    assert.equal(anchors.length, 1)
    const shared = folds.find((f) => f.source === "opencode/shared")
    assert.ok(shared !== undefined && shared.verdict.status === "ok")
    if (shared !== undefined && shared.verdict.status === "ok") {
      assert.equal(anchors[0]!.root, shared.refs[0]!.root)
    }
  } finally {
    closeDatabase(db)
  }
})

test("an anchor for a per-session family converts after the family and re-points at the recomputed root", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/sessions/p1.jsonl", [
    row("2026-01-01T11:00:00.000Z", { type: "gate", sessionID: "p1" }),
    row("2026-01-01T11:01:00.000Z", {
      type: "chain-epoch",
      source: "p1",
      epoch: 0,
      count: 1,
      root: "legacyroot",
      head: "legacyhead",
    }),
  ])
  writeLegacy(home, "opencode/anchors.jsonl", [
    row("2026-01-01T11:02:00.000Z", {
      source: "p1",
      epoch: 0,
      root: "legacyroot",
      head: "legacyhead",
    }),
  ])
  const report = await migrateHome({ env })
  // The anchor converted after its family, so it re-pointed at the
  // recomputed root instead of keeping the legacy declaration (which the
  // re-rooted epoch row would make verify report as a reforged commit).
  assert.equal(report.verify?.ok, true)
  const db = openMigrated(home)
  try {
    const anchors = db.store.anchorsForVerify()
    assert.equal(anchors.length, 1)
    assert.equal(anchors[0]!.source, "opencode/p1")
    const folds = foldAllFamilies(db.store)
    const p1 = folds.find((f) => f.source === "opencode/p1")
    assert.ok(p1 !== undefined && p1.verdict.status === "ok")
    if (p1 !== undefined && p1.verdict.status === "ok") {
      assert.equal(anchors[0]!.root, p1.refs[0]!.root)
      assert.equal(anchors[0]!.head, p1.refs[0]!.head)
    }
  } finally {
    closeDatabase(db)
  }
})

test("an anchor converts after its family even when the family sits under a different legacy root", async () => {
  const { home, env } = fixtureEnv()
  // Discovery visits the resolved home before the pre-upgrade default tree,
  // so the anchors sidecar at the home is discovered before the family it
  // anchors, whose sink exists only under the older tree. The global
  // entries-first ordering must survive that split: the family converts
  // first, and the anchor re-points at its recomputed epoch root.
  const oldTree = path.join(env.XDG_DATA_HOME!, "turnstile")
  writeLegacy(oldTree, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
    row("2026-01-01T10:01:00.000Z", {
      type: "chain-epoch",
      source: "shared",
      epoch: 0,
      count: 1,
      root: "legacyroot",
      head: "legacyhead",
    }),
  ])
  writeLegacy(home, "opencode/anchors.jsonl", [
    row("2026-01-01T10:02:00.000Z", {
      source: "shared",
      epoch: 0,
      root: "legacyroot",
      head: "legacyhead",
    }),
  ])
  const report = await migrateHome({ env })
  assert.equal(report.verify?.ok, true)
  const db = openMigrated(home)
  try {
    const anchors = db.store.anchorsForVerify()
    assert.equal(anchors.length, 1)
    // The anchor carries the recomputed root of the family that converted
    // under the other root, not its declared legacy values.
    const epochRow = db.store
      .readEntries({ harness: "opencode", family: "shared" })
      .find((e) => e.type === "chain-epoch")!
    assert.equal(anchors[0]!.root, JSON.parse(epochRow.payload).root)
    assert.notEqual(anchors[0]!.root, "legacyroot")
    assert.ok(foldAllFamilies(db.store).every((f) => f.verdict.status === "ok"))
  } finally {
    closeDatabase(db)
  }
  // The second run finds every source meta-stamped and stays clean.
  const rerun = await migrateHome({ env })
  assert.ok(rerun.sources.every((s) => s.already && s.rows === 0))
  assert.equal(rerun.verify?.ok, true)
})

test("legacy-default mixed tree: root flat files attribute to opencode, subtrees by directory", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-mixed-"))
  const legacyTree = path.join(base, ".local/share/turnstile")
  writeLegacy(legacyTree, "turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", flat: true }),
  ])
  writeLegacy(legacyTree, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:01:00.000Z", { type: "gate", subtree: "opencode" }),
  ])
  writeLegacy(legacyTree, "claude-code/telemetry.jsonl", [
    row("2026-01-01T10:02:00.000Z", { type: "error", error: "cc" }),
  ])
  const env = {
    HOME: base,
    XDG_DATA_HOME: path.join(base, ".local/share"),
    TURNSTILE_CONFIG: path.join(base, "missing-config.json"),
  }
  const report = await migrateHome({ env })
  const flat = report.sources.find((s) => s.path.endsWith(`${legacyTree}/turnstile.jsonl`))!
  assert.equal(flat.harness, "opencode")
  const cc = report.sources.find((s) => s.path.includes("claude-code"))!
  assert.equal(cc.harness, "claude-code")

  const db = openDatabase(path.join(path.join(base, ".turnstile"), "turnstile.db"))
  try {
    assert.equal(db.store.countEntries({ harness: "opencode", family: "shared" }), 2)
    assert.equal(db.store.readTrace({ harness: "claude-code" }).length, 1)
  } finally {
    closeDatabase(db)
  }
})

test("discovery touches only manifest files; unknown files in legacy trees are ignored", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/turnstile.jsonl", [row("2026-01-01T10:00:00.000Z", { type: "gate" })])
  writeLegacy(home, "opencode/notes.txt", ["scratch"])
  writeLegacy(home, "opencode/random.jsonl", [row("2026-01-01T10:01:00.000Z", { type: "gate" })])
  writeLegacy(home, "opencode/sessions/readme.md", ["not a sink"])
  fs.mkdirSync(path.join(home, "opencode/sessions/dir.jsonl"))
  const report = await migrateHome({ env })
  assert.equal(report.sources.length, 1)
  assert.equal(report.sources[0]!.family, "shared")
  const db = openMigrated(home)
  try {
    assert.deepEqual(db.store.listFamilies(), [{ harness: "opencode", family: "shared" }])
  } finally {
    closeDatabase(db)
  }
})

test("duplicate (ts,type,payload) rows across root and subtree sources are skipped and reported", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-dedup-"))
  const legacyTree = path.join(base, ".local/share/turnstile")
  const line = row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" })
  writeLegacy(legacyTree, "turnstile.jsonl", [line])
  writeLegacy(legacyTree, "opencode/turnstile.jsonl", [line, line])
  const env = {
    HOME: base,
    XDG_DATA_HOME: path.join(base, ".local/share"),
    TURNSTILE_CONFIG: path.join(base, "missing-config.json"),
  }
  const report = await migrateHome({ env })
  const flat = report.sources.find((s) => s.path.endsWith("turnstile/turnstile.jsonl"))!
  const nested = report.sources.find((s) => s.path.endsWith("turnstile/opencode/turnstile.jsonl"))!
  assert.equal(flat.rows, 1)
  assert.equal(flat.duplicates, 0)
  assert.equal(nested.rows, 0)
  assert.equal(nested.duplicates, 2)
  const db = openDatabase(path.join(base, ".turnstile", "turnstile.db"))
  try {
    assert.equal(db.store.countEntries({ harness: "opencode", family: "shared" }), 1)
  } finally {
    closeDatabase(db)
  }
})

test("claude-code telemetry.jsonl becomes trace_events rows, never entries", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "claude-code/telemetry.jsonl", [
    row("2026-01-01T12:00:00.000Z", { type: "unmatched-agent-type", agentType: "x" }),
    "broken json",
  ])
  const report = await migrateHome({ env })
  const telemetry = report.sources.find((s) => s.path.endsWith("telemetry.jsonl"))!
  assert.equal(telemetry.harness, "claude-code")
  assert.equal(telemetry.rows, 1)
  assert.equal(telemetry.skip, 1)
  const db = openMigrated(home)
  try {
    assert.equal(db.store.countEntries(), 0)
    const traces = db.store.readTrace({ harness: "claude-code" })
    assert.equal(traces.length, 1)
    assert.equal(traces[0]!.event, "unmatched-agent-type")
    assert.equal(traces[0]!.sessionID, null)
  } finally {
    closeDatabase(db)
  }
})

test("startup guard: legacy files plus an empty database fail closed with the migrate message", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/turnstile.jsonl", [row("2026-01-01T10:00:00.000Z", { type: "gate" })])
  const config = defaultConfig(env)
  // Database absent: the guard names the detected file and the fix.
  assert.throws(
    () => runStartupGuards(config, env),
    (e: Error) =>
      e.message.includes("existing file journal detected at") &&
      e.message.includes(path.join(home, "opencode/turnstile.jsonl")) &&
      e.message.includes('run "opencode-turnstile migrate" before starting.'),
  )
  // Database present but empty: the same guard fires.
  closeDatabase(openMigrated(home))
  assert.throws(() => runStartupGuards(config, env), /existing file journal detected/)
  // A completed migration (the meta rows: the legacy root's and the config
  // file's) with zero converted rows stays quiet.
  wipeMigrationMeta(home)
  stampConfigMeta(env)
  assert.equal(runStartupGuards(config, env), null)
  // A database that already holds entries stays quiet (the guard fires only
  // on its empty-database condition).
  const seeded = openMigrated(home)
  seeded.store.withImmediateWrite((tx) => {
    tx.insertEntry({
      harness: "opencode",
      family: "shared",
      ts: "2026-01-01T10:00:00.000Z",
      type: "gate",
      sessionID: null,
      payload: "{}",
      prevHash: "",
      hash: "h",
    })
  })
  closeDatabase(seeded)
  assert.equal(runStartupGuards(config, env), null)
})

test("startup guard: a fresh install with no legacy files starts normally", () => {
  const { home, env } = fixtureEnv()
  // No legacy files means no config file either: the fixture's empty config
  // file is a discovered source, so it is removed to simulate an install
  // that never configured turnstile.
  fs.rmSync(env.TURNSTILE_CONFIG!)
  const notice = runStartupGuards(defaultConfig(env), env)
  assert.equal(notice, null)
  // The probe created the database a fresh install runs on.
  assert.equal(fs.existsSync(path.join(home, "turnstile.db")), true)
})

test("startup guard: a config-only install trips, and a migrated one never re-fires", async () => {
  const { home, env } = fixtureEnv()
  const configPath = env.TURNSTILE_CONFIG!
  // Discovery carries the config file as a distinct config source whose root
  // is the file path itself (the meta row the conversion stamps).
  const discovered = discoverLegacySources(home, env)
  const configSource = discovered.find((s) => s.kind === "config")
  assert.notEqual(configSource, undefined)
  assert.equal(configSource!.path, configPath)
  assert.equal(configSource!.root, configPath)
  const config = defaultConfig(env)
  // Database absent: the config file alone trips the guard, naming it as
  // the user config (not a file journal).
  assert.throws(
    () => runStartupGuards(config, env),
    (e: Error) =>
      e.message.includes("existing user config detected at") &&
      e.message.includes(configPath) &&
      e.message.includes('run "opencode-turnstile migrate" before starting.'),
  )
  // A real migration converts the config file and stamps its meta row.
  fs.writeFileSync(configPath, JSON.stringify({ trace: false, waiverMarker: "kept" }))
  const report = await migrateHome({ env })
  assert.equal(report.config!.rows, 2)
  // No re-fire on any later start: the migrated config-only install (a
  // database with zero entries rows) passes the guard.
  assert.equal(runStartupGuards(config, env), null)
  // The converted rows are the migration's, keyed (scope, key).
  const db = openMigrated(home)
  try {
    assert.equal(db.store.countEntries(), 0)
    assert.deepEqual(
      db.store.configRows("user").map((r) => [r.key, r.layer]),
      [
        ["trace", "migrated"],
        ["waiverMarker", "migrated"],
      ],
    )
  } finally {
    closeDatabase(db)
  }
})

test("startup guard: an unwritable database fails startup naming the path and errno", () => {
  const { home, env } = fixtureEnv()
  // The database path is a directory: opening fails with an errno code.
  fs.mkdirSync(path.join(home, "turnstile.db"))
  assert.throws(
    () => runStartupGuards(defaultConfig(env), env),
    (e: Error) =>
      e.message.includes(path.join(home, "turnstile.db")) &&
      e.message.includes("not writable:") &&
      e.message.includes("fix permissions or set TURNSTILE_HOME"),
  )
  // A database this build cannot read (no errno code) surfaces its message,
  // and the advice names the error detail instead of permissions.
  const dbPath = path.join(home, "turnstile.db")
  fs.rmdirSync(dbPath)
  const raw = new DatabaseSync(dbPath)
  raw.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
  raw.prepare("INSERT INTO meta VALUES ('schema_version', '9999')").run()
  raw.close()
  assert.throws(
    () => runStartupGuards(defaultConfig(env), env),
    (e: Error) =>
      e.message.includes("not writable:") &&
      e.message.includes("newer than this build") &&
      e.message.includes("resolve the error detail above or set TURNSTILE_HOME"),
  )
})

test("startup guard: TURNSTILE_SKIP_STARTUP_GUARDS=1 bypasses both guards", () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/turnstile.jsonl", [row("2026-01-01T10:00:00.000Z", { type: "gate" })])
  fs.mkdirSync(path.join(home, "turnstile.db")) // unwritable database too
  const bypass = { ...env, TURNSTILE_SKIP_STARTUP_GUARDS: "1" }
  assert.equal(runStartupGuards(defaultConfig(bypass), bypass), null)
})
test("migrate with a config-file home targets the runtime home, not the file home", async () => {
  const { fileHome, runtimeHome, env } = configHomeFixture()
  writeLegacy(path.join(env.XDG_DATA_HOME!, "opencode", "metrics"), "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate" }),
  ])
  const report = await migrateHome({ env })
  assert.ok(report.sources.length > 0)
  assert.equal(fs.existsSync(path.join(runtimeHome, "turnstile.db")), true)
  assert.equal(fs.existsSync(path.join(fileHome, "turnstile.db")), false)
  const db = openMigrated(runtimeHome)
  try {
    assert.ok(db.store.countEntries() > 0)
  } finally {
    closeDatabase(db)
  }
})
test("a config-file home's legacy journals trip the guard and convert for both harnesses", async () => {
  const { fileHome, runtimeHome, env } = configHomeFixture()
  writeLegacy(fileHome, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate" }),
  ])
  writeLegacy(fileHome, "claude-code/turnstile.jsonl", [
    row("2026-01-01T11:00:00.000Z", { type: "gate" }),
  ])
  assert.throws(() => runStartupGuards(defaultConfig(env), env), /existing file journal detected/)
  await migrateHome({ env })
  assert.equal(runStartupGuards(defaultConfig(env), env), null)
  const db = openMigrated(runtimeHome)
  try {
    const harnesses = new Set(db.store.readEntries().map((e) => e.harness))
    assert.deepEqual([...harnesses].sort(), ["claude-code", "opencode"])
  } finally {
    closeDatabase(db)
  }
})
test("a config metricsDir home's legacy journals trip the guard and convert for both harnesses", async () => {
  const { fileHome, runtimeHome, env } = configHomeFixture("metricsDir")
  writeLegacy(fileHome, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate" }),
  ])
  writeLegacy(fileHome, "claude-code/turnstile.jsonl", [
    row("2026-01-01T11:00:00.000Z", { type: "gate" }),
  ])
  assert.throws(() => runStartupGuards(defaultConfig(env), env), /existing file journal detected/)
  await migrateHome({ env })
  assert.equal(runStartupGuards(defaultConfig(env), env), null)
  const db = openMigrated(runtimeHome)
  try {
    const harnesses = new Set(db.store.readEntries().map((e) => e.harness))
    assert.deepEqual([...harnesses].sort(), ["claude-code", "opencode"])
  } finally {
    closeDatabase(db)
  }
})
test("a config home equal to the runtime home is visited once", () => {
  const { home, env } = fixtureEnv()
  fs.writeFileSync(env.TURNSTILE_CONFIG!, JSON.stringify({ home }))
  writeLegacy(home, "opencode/turnstile.jsonl", [row("2026-01-01T10:00:00.000Z", { type: "gate" })])
  const discovered = discoverLegacySources(home, env)
  const journals = discovered.filter((s) => s.kind !== "config")
  assert.equal(journals.length, 1)
  assert.equal(journals[0]!.path, path.join(home, "opencode", "turnstile.jsonl"))
})
test("prune lists config-file-home legacy files for deletion", async () => {
  const { fileHome, env } = configHomeFixture()
  writeLegacy(fileHome, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate" }),
  ])
  writeLegacy(fileHome, "claude-code/turnstile.jsonl", [
    row("2026-01-01T11:00:00.000Z", { type: "gate" }),
  ])
  await migrateHome({ env })
  const report = await migrateHome({ env, dryRun: true, prune: true })
  assert.ok(report.prune!.deleted.some((f) => f.startsWith(fileHome)))
  assert.equal(
    fs.existsSync(path.join(fileHome, "opencode", "turnstile.jsonl")),
    true,
    "a dry run deletes nothing",
  )
})

test("degraded session re-announcement leaves the counter reset to the surfacing side", () => {
  const { home, env } = fixtureEnv()
  const db = openMigrated(home)
  db.store.setMeta("droppedWrites", "5")
  closeDatabase(db)
  // The fixture simulates a migrated install: the config source's meta row
  // is stamped, so the migration guard stays quiet.
  stampConfigMeta(env)
  const config = defaultConfig(env)
  const notice = runStartupGuards(config, env)
  assert.match(notice ?? "", /previous session dropped 5 journal writes \(degraded\)/)
  assert.match(notice ?? "", /opencode-turnstile status/)
  // The counter survives the guards: the surfacing side resets it after the
  // announcement is delivered, so a crash in between repeats the
  // announcement at the next start rather than losing it.
  const reopened = openMigrated(home)
  assert.equal(reopened.store.getMeta("droppedWrites"), "5")
  closeDatabase(reopened)
  assert.match(runStartupGuards(config, env) ?? "", /dropped 5 journal writes/)
})

test("migration writes layer='migrated' config rows for schema keys only, skipping the home and unknown keys", async () => {
  const { home, env } = fixtureEnv()
  const configPath = path.join(path.dirname(home), "user-config.json")
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      trace: true,
      home: "/elsewhere",
      metricsDir: "/legacy",
      notAConfigKey: { a: 1 },
    }),
  )
  const report = await migrateHome({ env: { ...env, TURNSTILE_CONFIG: configPath } })
  assert.equal(report.config!.path, configPath)
  assert.equal(report.config!.rows, 1)
  assert.equal(report.config!.skip, 2)
  assert.equal(report.config!.unknown, 1, "the schema-unknown key is counted, not converted")
  assert.match(
    formatMigrateReport(report),
    /1 unknown keys ignored/,
    "the report names the unknown keys",
  )

  const db = openMigrated(home)
  try {
    const rows = db.store.configRows("user")
    assert.deepEqual(
      rows.map((r) => [r.key, r.layer]),
      [["trace", "migrated"]],
    )
  } finally {
    closeDatabase(db)
  }

  // A re-run skips the already-converted file; an unreadable file converts
  // nothing but is still recorded.
  const rerun = await migrateHome({ env: { ...env, TURNSTILE_CONFIG: configPath } })
  assert.equal(rerun.config!.already, true)
  const broken = path.join(path.dirname(home), "broken.json")
  fs.writeFileSync(broken, "{not json")
  const brokenReport = await migrateHome({ env: { ...env, TURNSTILE_CONFIG: broken } })
  assert.equal(brokenReport.config!.rows, 0)
})

test("the default config path applies when TURNSTILE_CONFIG is unset", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-cfgpath-"))
  // The default config path resolves under the environment's absolute HOME:
  // seed the file there and discovery must find (and convert) exactly it.
  const configPath = path.join(base, ".config", "opencode", "turnstile.json")
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  fs.writeFileSync(configPath, JSON.stringify({ trace: false }))
  const env = {
    HOME: base,
    XDG_DATA_HOME: path.join(base, "xdg"),
    TURNSTILE_HOME: path.join(base, "home"),
  }
  fs.mkdirSync(path.join(base, "home", "opencode"), { recursive: true })
  const report = await migrateHome({ env })
  assert.equal(report.config!.path, configPath)
  assert.equal(report.config!.rows, 1, "the seeded default-path config converted")
})

test("a tampered converted family is reported broken by the post-conversion verify", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  const raw = new DatabaseSync(path.join(home, "turnstile.db"))
  raw.exec('UPDATE entries SET payload = \'{"type":"gate","ts":"x"}\'')
  raw.close()
  const report = await migrateHome({ env })
  assert.equal(report.verify!.ok, false)
  assert.ok(report.verify!.broken[0]!.includes("opencode/shared"))
  // The CLI exits with the distinct converted-but-broken code so a broken
  // post-conversion verify never looks like a clean run. process.env is
  // pinned to the fixture for the call (runMigrateCli consults it directly).
  await withPinnedEnv(env, async () => {
    assert.equal(await runMigrateCli(["--home", home]), 3)
  })
})

test("the dry-run listing matches what a live run converts and writes nothing", async () => {
  const { home, env } = fixtureEnv()
  const line = row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" })
  writeLegacy(home, "opencode/turnstile.jsonl", [line, "garbage"])
  writeLegacy(home, "opencode/gate-events.log", ["2026-01-01 10:05 | a | e | d"])
  writeLegacy(home, "claude-code/evidence/evidence.jsonl", [
    row("2026-01-01T12:00:00.000Z", { type: "evidence", sessionID: "cc1" }),
  ])
  const configPath = path.join(path.dirname(home), "cfg.json")
  fs.writeFileSync(configPath, JSON.stringify({ trace: true, home: "/x" }))
  const dry = await migrateHome({ env: { ...env, TURNSTILE_CONFIG: configPath }, dryRun: true })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.verify, null)
  assert.equal(fs.existsSync(path.join(home, "turnstile.db")), false)
  const shared = dry.sources.find((s) => s.family === "shared")!
  assert.equal(shared.rows, 1)
  assert.equal(shared.skip, 1)
  assert.equal(dry.sources.find((s) => s.kind === "trace")!.rows, 1)
  assert.equal(dry.sources.find((s) => s.kind === "evidence")!.rows, 1)
  assert.equal(dry.config!.rows, 1)
  assert.equal(dry.config!.skip, 1)

  // The live run converts exactly what the dry run listed.
  const live = await migrateHome({ env: { ...env, TURNSTILE_CONFIG: configPath } })
  assert.equal(live.totals.rows, dry.totals.rows)
  assert.equal(live.totals.skip, dry.totals.skip)
  assert.equal(live.totals.duplicates, dry.totals.duplicates)
  // The dry-run report renders with its own header line.
  assert.match(formatMigrateReport(dry), /dry run: nothing written/)
})

test("the dry run consults the meta stamps and existing rows like the live run", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  // An already-migrated home's dry run reports the sources as already
  // migrated (the meta stamps are consulted read-only), not as pending rows.
  const dry = await migrateHome({ env, dryRun: true })
  assert.ok(dry.sources.every((s) => s.already && s.rows === 0))
  assert.equal(dry.totals.rows, 0)

  // With the stamp lost, the dry run reports the dedup the live run
  // produces (the existing rows seed the dedup set), and the live run then
  // converts exactly what the dry run listed.
  wipeMigrationMeta(home)
  const dry2 = await migrateHome({ env, dryRun: true })
  const shared = dry2.sources.find((s) => s.family === "shared")!
  assert.equal(shared.already, false)
  assert.equal(shared.rows, 0)
  assert.equal(shared.duplicates, 1)
  const live = await migrateHome({ env })
  assert.equal(live.totals.rows, dry2.totals.rows)
  assert.equal(live.totals.duplicates, dry2.totals.duplicates)
})

test("rebrand-era copies of the non-family sources dedup, and malformed rows skip", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-dedup2-"))
  const tree = path.join(base, ".local/share/turnstile")
  const anchorLine = JSON.stringify({
    source: "shared",
    epoch: 0,
    root: "r",
    head: "h",
    ts: "2026-01-01T10:00:00.000Z",
  })
  const evidenceLine = JSON.stringify({
    ts: "2026-01-01T12:00:00.000Z",
    type: "evidence",
    sessionID: "cc1",
  })
  const approvalLine = JSON.stringify({
    name: "p.md",
    key: "k".repeat(64),
    project: "0".repeat(16),
  })
  // The same anchor, evidence, and approval rows at the tree root and in the
  // opencode subtree (rebrand-era copies): the first converts, the copies
  // dedup; malformed lines skip.
  writeLegacy(tree, "anchors.jsonl", [anchorLine, "{broken"])
  writeLegacy(tree, "opencode/anchors.jsonl", [anchorLine])
  writeLegacy(tree, "claude-code/evidence/evidence.jsonl", [evidenceLine])
  writeLegacy(tree, "evidence/evidence.jsonl", [evidenceLine])
  writeLegacy(tree, "opencode/evidence/evidence.jsonl", [evidenceLine])
  writeLegacy(tree, "approved-plans.jsonl", [approvalLine])
  writeLegacy(tree, "opencode/approved-plans.jsonl", [approvalLine])
  const gateLine = "2026-01-01 10:05 | a | e | d"
  writeLegacy(tree, "gate-events.log", [gateLine])
  writeLegacy(tree, "opencode/gate-events.log", [gateLine])
  const env = {
    HOME: base,
    XDG_DATA_HOME: path.join(base, ".local/share"),
    TURNSTILE_CONFIG: path.join(base, "missing.json"),
  }
  const report = await migrateHome({ env })
  const anchorReports = report.sources.filter((s) => s.kind === "anchors")
  assert.equal(anchorReports[0]!.rows, 1)
  assert.equal(anchorReports[0]!.skip, 1)
  assert.equal(anchorReports[1]!.rows, 0)
  assert.equal(anchorReports[1]!.duplicates, 1)
  const evidenceReports = report.sources.filter((s) => s.kind === "evidence")
  assert.equal(evidenceReports[0]!.rows, 1)
  assert.equal(evidenceReports[1]!.duplicates, 1)
  assert.equal(evidenceReports[2]!.rows, 1) // the claude-code copy: its own harness key
  const approvalReports = report.sources.filter((s) => s.kind === "approvals")
  assert.equal(approvalReports[0]!.rows, 1)
  assert.equal(approvalReports[1]!.duplicates, 1)
  const gateReports = report.sources.filter((s) => s.kind === "trace")
  assert.equal(gateReports[0]!.rows, 1)
  assert.equal(gateReports[1]!.duplicates, 1)

  const db = openDatabase(path.join(base, ".turnstile", "turnstile.db"))
  try {
    assert.equal(db.store.anchorsForVerify().length, 1)
    // One opencode bundle (the copy deduped) plus the claude-code one.
    assert.equal(db.store.evidenceBundles({}).length, 2)
  } finally {
    closeDatabase(db)
  }

  // A corrupted meta value (valid JSON, not an array) reads as unrecorded:
  // the run re-converts, and the port's own dedup keys keep the counts.
  const reopened = openDatabase(path.join(base, ".turnstile", "turnstile.db"))
  reopened.store.setMeta(`migration:${tree}`, '{"not":"an array"}')
  closeDatabase(reopened)
  const rerun = await migrateHome({ env })
  // Nothing was recorded, so every source re-converts; the anchors table's
  // primary key keeps the re-recorded row a no-op.
  assert.ok(rerun.sources.every((s) => !s.already))
  const reopenedAfter = openDatabase(path.join(base, ".turnstile", "turnstile.db"))
  try {
    assert.equal(reopenedAfter.store.anchorsForVerify().length, 1)
  } finally {
    closeDatabase(reopenedAfter)
  }

  // An unparseable meta value reads as unrecorded the same way.
  const corrupted = openDatabase(path.join(base, ".turnstile", "turnstile.db"))
  corrupted.store.setMeta(`migration:${tree}`, "not json at all")
  closeDatabase(corrupted)
  const rerun2 = await migrateHome({ env })
  assert.ok(rerun2.sources.every((s) => !s.already))
})

test("the dry-run listing reports duplicates and skips for the non-family sources too", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-dryrun2-"))
  const tree = path.join(base, ".local/share/turnstile")
  const anchorLine = JSON.stringify({ source: "shared", epoch: 0, root: "r", head: "h" })
  writeLegacy(tree, "turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate" }),
    "garbage",
  ])
  writeLegacy(tree, "opencode/turnstile.jsonl", [row("2026-01-01T10:00:00.000Z", { type: "gate" })])
  writeLegacy(tree, "anchors.jsonl", [anchorLine])
  writeLegacy(tree, "opencode/anchors.jsonl", [anchorLine, "{broken"])
  writeLegacy(tree, "gate-events.log", ["too | few", "2026-01-01 10:05 | a | e | d"])
  const env = {
    HOME: base,
    XDG_DATA_HOME: path.join(base, ".local/share"),
    TURNSTILE_CONFIG: path.join(base, "missing.json"),
  }
  const report = await migrateHome({ env, dryRun: true })
  // Entries duplicates (the subtree copy) and the shared skip line.
  const flat = report.sources.find((s) => s.path.endsWith("turnstile/turnstile.jsonl"))!
  const nested = report.sources.find((s) => s.path.endsWith("turnstile/opencode/turnstile.jsonl"))!
  assert.equal(flat.rows, 1)
  assert.equal(flat.skip, 1)
  assert.equal(nested.duplicates, 1)
  // Anchor duplicates and the malformed anchor skip.
  const anchorReports = report.sources.filter((s) => s.kind === "anchors")
  assert.equal(anchorReports[1]!.duplicates, 1)
  assert.equal(anchorReports[1]!.skip, 1)
  // The gate-events log counts its parseable line and skips the short one.
  const gate = report.sources.find((s) => s.path.endsWith("gate-events.log"))!
  assert.equal(gate.rows, 1)
  assert.equal(gate.skip, 1)
})

test("an explicit home discovers the old flat layout, visiting an equal root once", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-flat-"))
  const flatHome = path.join(base, ".local/share/turnstile")
  writeLegacy(flatHome, "turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", flat: true }),
  ])
  writeLegacy(flatHome, "sessions/p9.jsonl", [
    row("2026-01-01T10:01:00.000Z", { type: "prompt", sessionID: "p9" }),
  ])
  // TURNSTILE_HOME pinned at the pre-upgrade default tree: the resolved home
  // and the legacy default root are the same path, visited once.
  const env = {
    HOME: base,
    XDG_DATA_HOME: path.join(base, ".local/share"),
    TURNSTILE_HOME: flatHome,
    TURNSTILE_CONFIG: path.join(base, "missing.json"),
  }
  const report = await migrateHome({ env })
  const paths = report.sources.map((s) => s.path)
  assert.equal(new Set(paths).size, paths.length)
  assert.ok(paths.includes(path.join(flatHome, "turnstile.jsonl")))
  assert.ok(paths.includes(path.join(flatHome, "sessions/p9.jsonl")))
  const db = openDatabase(path.join(flatHome, "turnstile.db"))
  try {
    assert.equal(db.store.countEntries({ harness: "opencode", family: "shared" }), 1)
    assert.equal(db.store.countEntries({ harness: "opencode", family: "p9" }), 1)
  } finally {
    closeDatabase(db)
  }
})

test("migrate CLI bridge: scripts/migrate.mjs spawns the TS engine and forwards --dry-run/--home", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  const script = path.join(
    path.dirname(new URL(import.meta.url).pathname),
    "../../scripts/migrate.mjs",
  )
  const cliEnv = { ...env, TURNSTILE_SKIP_STARTUP_GUARDS: undefined } as NodeJS.ProcessEnv

  // --dry-run lists without creating the database.
  const dry = await execFileP(process.execPath, [script, "--dry-run", "--home", home], {
    env: cliEnv,
  })
  assert.match(dry.stdout, /dry run: nothing written/)
  assert.equal(fs.existsSync(path.join(home, "turnstile.db")), false)

  // The live form converts; the --home=<dir> form is accepted too.
  await execFileP(process.execPath, [script, `--home=${home}`], { env: cliEnv })
  assert.equal(fs.existsSync(path.join(home, "turnstile.db")), true)

  // A relative --home is a usage failure (exit 1 through the engine's guard).
  await assert.rejects(
    execFileP(process.execPath, [script, "--home", "relative/path"], { env: cliEnv }),
    (e: Error & { code?: number }) => e.code === 1,
  )
  // Unknown arguments are a usage error (exit 2).
  await assert.rejects(
    execFileP(process.execPath, [script, "--bogus"], { env: cliEnv }),
    (e: Error & { code?: number }) => e.code === 2,
  )
  // A missing --home value is a usage error (exit 2).
  await assert.rejects(
    execFileP(process.execPath, [script, "--home"], { env: cliEnv }),
    (e: Error & { code?: number }) => e.code === 2,
  )
})

test("plugin setup surfaces the dropped-writes re-announcement through journal and toast", async () => {
  const dir = tmpDir()
  const db = openDatabase(path.join(dir, "turnstile.db"))
  db.store.setMeta("droppedWrites", "3")
  // The fixture simulates a migrated install: the config source's meta row
  // is stamped, so the migration guard stays quiet.
  db.store.setMeta(`migration:${path.join(dir, "empty-config.json")}`, "1")
  closeDatabase(db)
  // The guards run (no bypass): the setup body journals the notice and
  // delivers it as a warning toast.
  // The guards run (no bypass), and the legacy default trees are pointed at
  // empty temp dirs so only this fixture's database is in scope.
  const env: Record<string, string | undefined> = {
    ...isolatedEnv(dir),
    HOME: dir,
    XDG_DATA_HOME: path.join(dir, "xdg"),
  }
  delete env.TURNSTILE_SKIP_STARTUP_GUARDS
  const { host, toasts } = makeFakeHost({ tui: true })
  const setup = createTurnstile(undefined, { env })
  const dispose = await setup(host)
  await waitUntil(() => toasts.length === 1)
  assert.match(toasts[0]!.message, /previous session dropped 3 journal writes \(degraded\)/)
  assert.equal(toasts[0]!.variant, "warning")
  const errors = journalEntries(dir).filter((e) => e.type === "error")
  assert.ok(errors.some((e) => String(e.error).includes("dropped 3 journal writes")))
  // The counter was reset after the announcement was delivered: the next
  // session start announces nothing.
  const afterSurface = openDatabase(path.join(dir, "turnstile.db"))
  assert.equal(afterSurface.store.getMeta("droppedWrites"), "0")
  closeDatabase(afterSurface)
  dispose?.()
})

test("plugin setup journals a rejected notice toast and never blocks setup", async () => {
  const dir = tmpDir()
  const db = openDatabase(path.join(dir, "turnstile.db"))
  db.store.setMeta("droppedWrites", "2")
  // The fixture simulates a migrated install: the config source's meta row
  // is stamped, so the migration guard stays quiet.
  db.store.setMeta(`migration:${path.join(dir, "empty-config.json")}`, "1")
  closeDatabase(db)
  // The guards run (no bypass), and the legacy default trees are pointed at
  // empty temp dirs so only this fixture's database is in scope.
  const env: Record<string, string | undefined> = {
    ...isolatedEnv(dir),
    HOME: dir,
    XDG_DATA_HOME: path.join(dir, "xdg"),
  }
  delete env.TURNSTILE_SKIP_STARTUP_GUARDS
  const { host } = makeFakeHost({ tui: true, toastReject: true })
  const setup = createTurnstile(undefined, { env })
  const dispose = await setup(host)
  const errors = journalEntries(dir).filter((e) => e.type === "error")
  assert.ok(errors.some((e) => String(e.error).startsWith("startup notice toast:")))
  dispose?.()
})

test("the CLI parses arguments and reports failures in-process", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  // runMigrateCli consults process.env: pin the home and the legacy default
  // trees to the fixture's paths for the duration, so discovery sees only
  // what this test wrote, then restore every touched key.
  await withPinnedEnv(env, async () => {
    // Unknown argument and a missing --home value are usage errors (exit 2).
    assert.equal(await runMigrateCli(["--bogus"]), 2)
    assert.equal(await runMigrateCli(["--home"]), 2)
    // A relative --home fails through the engine's guard (exit 1).
    assert.equal(await runMigrateCli(["--home", "relative/path"]), 1)
    // The success path prints the report and exits 0; the --home=<dir> form
    // and the --dry-run flag both parse.
    assert.equal(await runMigrateCli(["--dry-run", `--home=${home}`]), 0)
    assert.equal(await runMigrateCli(["--home", home]), 0)
    assert.equal(fs.existsSync(path.join(home, "turnstile.db")), true)
  })
})

test("migrateHome falls back to process.env and the dry run tolerates an unreadable config", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-defaults-"))
  const home = path.join(base, "home")
  fs.mkdirSync(path.join(home, "opencode"), { recursive: true })
  const brokenConfig = path.join(base, "broken.json")
  fs.writeFileSync(brokenConfig, "{not json")
  // The options.env fallback arm: swap process.env for the isolated fixture
  // for the duration of the call, then restore every touched key.
  const touched: Array<[string, string | undefined]> = []
  const swap = (key: string, value: string | undefined): void => {
    touched.push([key, process.env[key]])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  swap("TURNSTILE_HOME", home)
  swap("TURNSTILE_CONFIG", brokenConfig)
  swap("HOME", base)
  swap("XDG_DATA_HOME", path.join(base, "xdg"))
  try {
    const report = await migrateHome({ dryRun: true })
    assert.equal(report.dryRun, true)
    // The config file exists but does not parse: no config conversion.
    assert.equal(report.config, null)
    assert.equal(report.sources.length, 0)
  } finally {
    for (const [key, prev] of touched) {
      if (prev === undefined) delete process.env[key]
      else process.env[key] = prev
    }
  }
})

test("edge rows convert through their fallback arms", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/sessions/empty-window.jsonl", [
    // A family whose first parseable row is an epoch row: the recomputed
    // root is the empty-window root and the head is "".
    JSON.stringify({ ts: "2026-01-01T10:00:00.000Z", type: "chain-epoch", epoch: 0 }),
  ])
  writeLegacy(home, "opencode/turnstile.jsonl", [
    // A first line that is garbage: the skip carrier becomes the family's
    // trust-root row (prevHash "").
    "garbage first",
    // A parseable row without a type field and without a session ID.
    JSON.stringify({ ts: "2026-01-01T10:00:00.000Z", n: 1 }),
    // An epoch row without a numeric epoch field and with an empty window
    // behind it (the family has one data row): the fold's epoch index and
    // the empty-window root apply.
    JSON.stringify({ ts: "2026-01-01T10:01:00.000Z", type: "chain-epoch", root: "x", head: "y" }),
  ])
  writeLegacy(home, "opencode/anchors.jsonl", [
    // An anchor for an epoch the run never converted, declared without
    // root, head, or ts: the values degrade to "" and the stamp falls to
    // the migration time.
    JSON.stringify({ source: "shared", epoch: 7 }),
  ])
  writeLegacy(home, "claude-code/telemetry.jsonl", [
    // A telemetry row with agent and session but no type: the columns seed
    // from the row where present and fall back where not.
    JSON.stringify({ ts: "2026-01-01T12:00:00.000Z", agent: "shim", sessionID: "cc1" }),
    // A telemetry row without a ts: the stamp falls to the migration time.
    JSON.stringify({ type: "capture-fallback", reason: "oversized" }),
  ])
  writeLegacy(home, "claude-code/evidence/evidence.jsonl", [
    // An evidence row without a ts: createdAt falls to the migration time.
    JSON.stringify({ type: "evidence", sessionID: "cc2" }),
  ])
  const report = await migrateHome({ env })
  // The anchor for the never-converted epoch 7 is reported absent, the same
  // verdict the verify surface will carry on this home.
  assert.equal(report.verify?.ok, false)
  assert.deepEqual(report.verify?.broken, ["anchored epoch opencode/shared#7 absent from journal"])
  const db = openMigrated(home)
  try {
    const shared = db.store.readEntries({ harness: "opencode", family: "shared" })
    assert.equal(shared[0]!.type, "migrate-skip")
    assert.equal(shared[0]!.trustRoot, true)
    assert.equal(shared[1]!.type, "")
    assert.equal(shared[2]!.type, "chain-epoch")
    const anchor = db.store.anchorsForVerify()[0]!
    assert.equal(anchor.root, "")
    assert.equal(anchor.head, "")
    const traces = db.store.readTrace({ harness: "claude-code" })
    assert.equal(traces[0]!.agent, "shim")
    assert.equal(traces[0]!.event, "telemetry")
    assert.equal(traces[0]!.sessionID, "cc1")
    assert.equal(traces[1]!.event, "capture-fallback")
    assert.equal(db.store.evidenceBundles({}).length, 1)
  } finally {
    closeDatabase(db)
  }
})

test("approval conversion keeps same-key records apart per project, last-wins within one", async () => {
  const { home, env } = fixtureEnv()
  const key = "k".repeat(64)
  writeLegacy(home, "opencode/approved-plans.jsonl", [
    // Two projects' approvals of the same plan content: the sidecar's
    // identity is (project, plan), so both records must survive the cut.
    JSON.stringify({ name: "plan.md", key, project: "0".repeat(16) }),
    JSON.stringify({ name: "plan.md", key, project: "1".repeat(16) }),
    // A re-approval within one project: the database's upsert makes the
    // last record win, matching the sidecar's last-wins fold.
    JSON.stringify({ name: "plan.md", key, project: "0".repeat(16), scheme: "spec" }),
  ])
  const report = await migrateHome({ env })
  const approvals = report.sources.find((s) => s.kind === "approvals")!
  assert.equal(approvals.rows, 3)
  assert.equal(approvals.duplicates, 0)
  const db = openMigrated(home)
  try {
    const specRow = db.store.getApproval("opencode", "0".repeat(16), key)!
    assert.deepEqual(
      { name: specRow.name, scheme: specRow.scheme },
      { name: "plan.md", scheme: "spec" },
    )
    const legacyRow = db.store.getApproval("opencode", "1".repeat(16), key)!
    assert.deepEqual(
      { name: legacyRow.name, scheme: legacyRow.scheme },
      { name: "plan.md", scheme: null },
    )
  } finally {
    closeDatabase(db)
  }
})

test("one sidecar run converts same-key lines whose names differ (in-run tuple dedup)", async () => {
  const { home, env } = fixtureEnv()
  const key = "k".repeat(64)
  writeLegacy(home, "opencode/approved-plans.jsonl", [
    JSON.stringify({ name: "a.md", key, project: "0".repeat(16) }),
    // Same content key, different name: the dedup key (the record's field
    // tuple) differs, so the line converts too instead of deduping, and the
    // database's last-wins upsert leaves the later file order's name.
    JSON.stringify({ name: "b.md", key, project: "0".repeat(16) }),
  ])
  const report = await migrateHome({ env })
  const approvals = report.sources.find((s) => s.kind === "approvals")!
  assert.equal(approvals.rows, 2, "both lines convert: the names differ")
  assert.equal(approvals.duplicates, 0)
  const db = openMigrated(home)
  try {
    assert.equal(db.store.getApproval("opencode", "0".repeat(16), key)!.name, "b.md")
  } finally {
    closeDatabase(db)
  }
})

test("a re-run with the same key but a different plan name converts, not dedups", async () => {
  const { home, env } = fixtureEnv()
  const key = "k".repeat(64)
  writeLegacy(home, "opencode/approved-plans.jsonl", [
    JSON.stringify({ name: "a.md", key, project: "0".repeat(16) }),
  ])
  const first = await migrateHome({ env })
  const firstApprovals = first.sources.find((s) => s.kind === "approvals")!
  assert.equal(firstApprovals.rows, 1)
  // The sidecar gains a same-key record under a new name after the first
  // run: the stored row's name differs, so the stored-record comparison
  // must convert the line (the upsert's last-wins then renames the row),
  // not count it a duplicate.
  fs.appendFileSync(
    path.join(home, "opencode/approved-plans.jsonl"),
    JSON.stringify({ name: "b.md", key, project: "0".repeat(16) }) + "\n",
  )
  const rerun = await migrateHome({ env })
  const rerunApprovals = rerun.sources.find((s) => s.kind === "approvals")!
  assert.equal(rerunApprovals.rows, 1, "the new-name record converts")
  assert.equal(rerunApprovals.duplicates, 1, "the unchanged first record dedups")
  const db = openMigrated(home)
  try {
    assert.equal(
      db.store.getApproval("opencode", "0".repeat(16), key)!.name,
      "b.md",
      "the converted row carries the new name",
    )
  } finally {
    closeDatabase(db)
  }
})

test("a re-run converts approval records the sidecar gained after its meta stamp", async () => {
  const { home, env } = fixtureEnv()
  const key = "k".repeat(64)
  writeLegacy(home, "opencode/approved-plans.jsonl", [
    JSON.stringify({ name: "plan.md", key, project: "0".repeat(16) }),
  ])
  const first = await migrateHome({ env })
  const approvals = first.sources.find((s) => s.kind === "approvals")!
  assert.equal(approvals.rows, 1)
  // The sidecar gains a record after the migration ran: a ledger version
  // that still wrote the sidecar while entries lived in the database leaves
  // exactly this window, so the meta-recorded source must not be skipped on
  // a re-run (the per-record dedup keeps the conversion idempotent).
  const sidecar = path.join(home, "opencode/approved-plans.jsonl")
  fs.appendFileSync(
    sidecar,
    JSON.stringify({ name: "later.md", key: "a".repeat(64), project: "0".repeat(16) }) + "\n",
  )
  const rerun = await migrateHome({ env })
  const rerunApprovals = rerun.sources.find((s) => s.kind === "approvals")!
  assert.equal(rerunApprovals.already, false, "the approvals sidecar re-runs")
  assert.equal(rerunApprovals.rows, 1, "the new record converts")
  assert.equal(rerunApprovals.duplicates, 1, "the already-stored record dedups")
  const db = openMigrated(home)
  try {
    assert.notEqual(
      db.store.getApproval("opencode", "0".repeat(16), "a".repeat(64)),
      null,
      "the post-migration record is readable",
    )
    assert.notEqual(db.store.getApproval("opencode", "0".repeat(16), key), null)
  } finally {
    closeDatabase(db)
  }
  // The dry run lists the same shape read-only.
  const dry = await migrateHome({ env, dryRun: true })
  const dryApprovals = dry.sources.find((s) => s.kind === "approvals")!
  assert.equal(dryApprovals.rows, 0)
  assert.equal(dryApprovals.duplicates, 2)
})

test("a stamp's non-string path entries and malformed fingerprints are filtered, and a legacy array re-runs once", async () => {
  const { home, env } = fixtureEnv()
  const shared = writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  // An object stamp carrying a non-string path entry and a malformed
  // fingerprint entry: both are filtered rather than poisoning the record,
  // and a well-formed entry for an unrecorded path is kept without effect.
  const db = openMigrated(home)
  db.store.setMeta(
    migrationMetaKey(home),
    JSON.stringify({
      paths: [shared, 5],
      fps: { [shared]: { size: "big" }, extra: { size: 1, mtimeMs: 2 } },
    }),
  )
  closeDatabase(db)
  const parsed = openMigrated(home)
  const stamp = readMigrationStamp(parsed.store, home)
  closeDatabase(parsed)
  assert.deepEqual([...stamp.paths], [shared])
  assert.deepEqual([...stamp.fps.keys()], ["extra"])
  // The path is recorded but carries no usable fingerprint, so the source
  // re-runs and converts its row.
  const report = await migrateHome({ env })
  assert.equal(report.sources[0]!.already, false)
  assert.equal(report.sources[0]!.rows, 1)
  const restamped = openMigrated(home)
  try {
    const after = readMigrationStamp(restamped.store, home)
    assert.ok(fingerprintsMatch(after.fps.get(shared), sourceFingerprint(shared)))
  } finally {
    closeDatabase(restamped)
  }

  // A legacy path-only array stamp reads as unverified the same way: the
  // source re-runs once (the row the database already holds dedups) and the
  // re-stamp carries fingerprints.
  setRootMeta(home, home, [shared])
  const healed = await migrateHome({ env })
  assert.equal(healed.sources[0]!.already, false)
  assert.equal(healed.sources[0]!.rows, 0)
  assert.equal(healed.sources[0]!.duplicates, 1)
  // The refreshed stamp matches, so the following run skips again.
  const third = await migrateHome({ env })
  assert.ok(third.sources.every((s) => s.already))
})

test("stamp values that are no object, and fps maps that are missing, null, or primitive, read as unverified", async () => {
  const { home, env } = fixtureEnv()
  const shared = writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  const db = openMigrated(home)
  try {
    // A bare JSON primitive is neither array nor object: unrecorded.
    db.store.setMeta(migrationMetaKey(home), "7")
    let stamp = readMigrationStamp(db.store, home)
    assert.equal(stamp.paths.size, 0)
    assert.equal(stamp.fps.size, 0)
    // An object stamp without an fps block parses its paths only, so the
    // paths it names read as unverified.
    db.store.setMeta(migrationMetaKey(home), JSON.stringify({ paths: [shared] }))
    stamp = readMigrationStamp(db.store, home)
    assert.deepEqual([...stamp.paths], [shared])
    assert.equal(stamp.fps.size, 0)
    // A null fps block and a primitive fps entry are filtered the same way.
    db.store.setMeta(migrationMetaKey(home), JSON.stringify({ paths: [shared], fps: null }))
    stamp = readMigrationStamp(db.store, home)
    assert.deepEqual([...stamp.paths], [shared])
    assert.equal(stamp.fps.size, 0)
    db.store.setMeta(
      migrationMetaKey(home),
      JSON.stringify({ paths: [shared], fps: { [shared]: null } }),
    )
    stamp = readMigrationStamp(db.store, home)
    assert.deepEqual([...stamp.paths], [shared])
    assert.equal(stamp.fps.size, 0)
  } finally {
    closeDatabase(db)
  }
})

test("fingerprint matching requires both sides present and equal, and a vanished file stats null", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-fp-"))
  const present = path.join(home, "a.jsonl")
  fs.writeFileSync(present, "x")
  const fp = sourceFingerprint(present)!
  assert.equal(sourceFingerprint(path.join(home, "absent.jsonl")), null)
  assert.equal(fingerprintsMatch(fp, fp), true)
  assert.equal(fingerprintsMatch(undefined, fp), false, "a path-only stamp is unverified")
  assert.equal(fingerprintsMatch(fp, null), false, "a vanished file is unverified")
  assert.equal(fingerprintsMatch({ size: fp.size + 1, mtimeMs: fp.mtimeMs }, fp), false)
  assert.equal(fingerprintsMatch({ size: fp.size, mtimeMs: fp.mtimeMs + 1 }, fp), false)
  // The engine's pre-read capture skips paths that cannot be statted, so a
  // vanished file is recorded path-only rather than poisoning the stamp.
  const captured = captureFingerprints([present, path.join(home, "absent.jsonl")])
  assert.deepEqual([...captured.keys()], [present])
})

test("applyPrune keeps a recorded file whose content no longer matches its stamp fingerprint", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-prune-fp-"))
  const changed = path.join(home, "opencode/turnstile.jsonl")
  fs.mkdirSync(path.dirname(changed), { recursive: true })
  fs.writeFileSync(changed, row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }))
  // A plan whose recorded fingerprint no longer matches the file on disk:
  // the state an append between the conversion and prune passes leaves.
  const stale: SourceFingerprint = { size: 1, mtimeMs: 1 }
  const report = applyPrune(
    { candidates: [changed], fps: new Map([[changed, stale]]), kept: [], invalid: [] },
    { dryRun: false, home, roots: [home] },
  )
  assert.deepEqual(report.kept, [changed])
  assert.equal(report.deleted.length, 0)
  assert.equal(fs.existsSync(changed), true, "the changed file survives")
})

test("thrownReason renders an Error's message and a non-Error's string form", () => {
  assert.equal(thrownReason(new Error("boom")), "boom")
  assert.equal(thrownReason("plain failure"), "plain failure")
})

test("the snapshot-header timestamp falls back to the migration time when the file cannot be stat'ed", async () => {
  const { mtimeIso } = await import("../../src/journal/migrate.ts")
  const existing = path.join(os.tmpdir(), `turnstile-mtime-${process.pid}-${Date.now()}.jsonl`)
  fs.writeFileSync(existing, "x\n")
  try {
    assert.match(mtimeIso(existing), /^\d{4}-\d{2}-\d{2}T/)
  } finally {
    fs.unlinkSync(existing)
  }
  // The fallback arm: a missing file stamps with the current time.
  const before = Date.now()
  const fallback = mtimeIso(path.join(os.tmpdir(), `turnstile-missing-${process.pid}`))
  assert.match(fallback, /^\d{4}-\d{2}-\d{2}T/)
  assert.ok(Math.abs(new Date(fallback).getTime() - before) < 60_000)
})

test("a failed dropped-writes reset is journaled and never blocks the surface", async () => {
  const { surfaceStartupNotice } = await import("../../src/hooks/setup.ts")
  const journaled: Array<Record<string, unknown>> = []
  const ctx = {
    journaler: {
      journal: (entry: Record<string, unknown>) => journaled.push(entry),
      store: {
        withImmediateWrite: () => {
          throw new Error("db wedged")
        },
      },
    },
    toast: async () => {},
  }
  await surfaceStartupNotice(ctx as never, "turnstile: previous session dropped 1 journal writes")
  // The announcement was journaled, the toast error path was not hit, and
  // the reset failure was journaled in its own row instead of throwing.
  assert.ok(journaled[0]!.error === "turnstile: previous session dropped 1 journal writes")
  assert.equal(journaled.length, 2)
  assert.match(String(journaled[1]!.error), /startup notice reset: .*db wedged/)
})

test("the report renders already-migrated sources, config lines, and broken verifies", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  const first = await migrateHome({ env })
  assert.match(formatMigrateReport(first), /^migrated .*turnstile\.jsonl/)
  // A re-run renders the already-migrated arms for the source and config.
  const second = await migrateHome({ env })
  const rendered = formatMigrateReport(second)
  assert.match(rendered, /already migrated .*turnstile\.jsonl/)
  // A tampered database renders the broken-verify line with the family.
  const raw = new DatabaseSync(path.join(home, "turnstile.db"))
  raw.exec("UPDATE entries SET payload = '{}'")
  raw.close()
  const tampered = await migrateHome({ env })
  assert.match(formatMigrateReport(tampered), /verify: not ok: opencode\/shared/)
})

test("the legacy pidfile probe parses only a positive integer holder pid", () => {
  assert.equal(readHolderPid(JSON.stringify({ pid: 5 })), 5)
  assert.equal(readHolderPid(JSON.stringify({ pid: 0 })), null)
  assert.equal(readHolderPid(JSON.stringify({ pid: -3 })), null)
  assert.equal(readHolderPid(JSON.stringify({ pid: "5" })), null)
  assert.equal(readHolderPid(JSON.stringify({ pid: 1.5 })), null)
  assert.equal(readHolderPid(JSON.stringify({})), null)
  assert.equal(readHolderPid("null"), null)
  assert.equal(readHolderPid("[1]"), null)
  assert.equal(readHolderPid("not json"), null)
  assert.equal(readHolderPid(null), null)
})

test("the legacy liveness probe reports this process alive and a dead pid gone", () => {
  assert.equal(pidIsAlive(process.pid), true)
  const dead = spawnSync(process.execPath, ["-e", ""])
  assert.equal(pidIsAlive(dead.pid ?? 999_999_999), false)
})

test("an EPERM kill failure still implies a live process", () => {
  assert.equal(isAliveErrno({ code: "EPERM" }), true)
  assert.equal(isAliveErrno({ code: "ESRCH" }), false)
  assert.equal(isAliveErrno({}), false)
})

// --- The `--prune` pass (migrate-prune.ts): gated deletion of the
// --- meta-recorded sources.

test("prune deletes exactly the meta-recorded sources and leaves foreign files", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  writeLegacy(home, "opencode/sessions/p1.jsonl", [
    row("2026-01-01T11:00:00.000Z", { type: "prompt", sessionID: "p1" }),
  ])
  // A foreign file the manifest never discovers: invisible to the pass and
  // still on disk afterwards. It lives in a sibling subtree so the emptied
  // `opencode/` tree can be removed around it.
  const foreign = writeLegacy(home, "claude-code/notes.txt", ["keep me"])
  const report = await migrateHome({ env, prune: true })
  assert.equal(report.prune!.skipped, null)
  assert.ok(report.prune!.deleted.some((p) => p.endsWith("opencode/turnstile.jsonl")))
  assert.ok(report.prune!.deleted.some((p) => p.endsWith("sessions/p1.jsonl")))
  assert.ok(report.prune!.deleted.includes(path.resolve(env.TURNSTILE_CONFIG!)))
  assert.equal(fs.existsSync(foreign), true)
  assert.ok(fs.existsSync(home), "the resolved home is never removed")
  assert.equal(fs.existsSync(path.join(home, "opencode")), false, "emptied subtree removed")
  assert.equal(fs.existsSync(env.TURNSTILE_CONFIG!), false, "stamped config deleted")
  assert.equal(report.prune!.kept.length, 0)
  // Bottom-up removal: the session sink's directory goes before its parent.
  assert.deepEqual(report.prune!.dirs, [
    path.join(home, "opencode", "sessions"),
    path.join(home, "opencode"),
  ])
  // The walk for the first deleted file fails silently (the session sink is
  // still on disk), so the failure arm leaves no entry in dirs.
  assert.match(formatMigrateReport(report), /prune: deleted 3 files, removed 2 empty directories/)
})

test("a broken verify prunes nothing and the CLI exits 3", async () => {
  const { home, env } = fixtureEnv()
  const legacy = writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  const raw = new DatabaseSync(path.join(home, "turnstile.db"))
  raw.exec('UPDATE entries SET payload = \'{"type":"gate","ts":"x"}\'')
  raw.close()
  const report = await migrateHome({ env, prune: true })
  assert.equal(report.verify!.ok, false)
  assert.match(report.prune!.skipped!, /verify not ok/)
  assert.equal(report.prune!.deleted.length, 0)
  assert.equal(fs.existsSync(legacy), true)
  assert.match(formatMigrateReport(report), /prune: skipped \(verify not ok; nothing deleted\)/)
  await withPinnedEnv(env, async () => {
    assert.equal(await runMigrateCli(["--prune", "--home", home]), 3)
  })
})

test("a prune with per-path errors exits 4 and keeps the failed path", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  // A directory stamped into the meta row raw: the pass reports it per path
  // and never deletes it recursively.
  const stampedDir = path.join(home, "opencode", "sessions")
  fs.mkdirSync(stampedDir)
  appendRootMeta(home, home, [stampedDir])
  const report = await migrateHome({ env, prune: true })
  assert.deepEqual(report.prune!.errors, [
    { path: stampedDir, detail: "not a regular file; skipped" },
  ])
  assert.equal(fs.existsSync(stampedDir), true)
  assert.match(formatMigrateReport(report), /prune error .*not a regular file/)
  await withPinnedEnv(env, async () => {
    assert.equal(await runMigrateCli(["--prune", "--home", home]), 4)
  })
})

test("prune after a prior verified run prunes the recorded paths, and a re-run reports them gone", async () => {
  const { home, env } = fixtureEnv()
  const legacy = writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  const report = await migrateHome({ env, prune: true })
  assert.ok(report.sources.every((s) => s.already))
  assert.ok(report.prune!.deleted.length > 0)
  assert.equal(fs.existsSync(legacy), false)
  // A second prune run: every recorded path is already absent, reported as
  // gone (never an error), and the run stays clean. The deleted config file
  // is not rediscovered (its file gate is the file's existence), so gone
  // carries the journal root's recorded paths.
  const again = await migrateHome({ env, prune: true })
  assert.deepEqual(again.prune!.deleted, [])
  assert.deepEqual(again.prune!.gone, [path.resolve(legacy)])
  assert.equal(again.prune!.errors.length, 0)
  assert.match(formatMigrateReport(again), /prune: deleted 0 files$/)
  await withPinnedEnv(env, async () => {
    assert.equal(await runMigrateCli(["--prune", "--home", home]), 0)
  })
})

test("a rotated generation and a gzip archive are recorded and pruned", async () => {
  const { home, env } = fixtureEnv()
  // Two family files under one root, each with a `.1` rotation and a gzip
  // archive: a later source's stamp must not drop the earlier source's
  // generation paths, so the meta row has to carry all six.
  const shared = writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  fs.writeFileSync(
    `${shared}.1`,
    row("2026-01-01T09:00:00.000Z", { type: "gate", sessionID: "p1" }),
  )
  const sink = writeLegacy(home, "opencode/sessions/p1.jsonl", [
    row("2026-01-01T11:00:00.000Z", { type: "prompt", sessionID: "p1" }),
  ])
  fs.writeFileSync(
    `${sink}.1`,
    row("2026-01-01T10:30:00.000Z", { type: "prompt", sessionID: "p1" }),
  )
  const archive = path.join(home, "opencode", "archive")
  fs.mkdirSync(archive)
  const sinkArchive = path.join(home, "opencode", "sessions", "archive")
  fs.mkdirSync(sinkArchive)
  const sharedGz = path.join(archive, "turnstile.jsonl.20260101.gz")
  const sinkGz = path.join(sinkArchive, "p1.jsonl.20260101.gz")
  fs.writeFileSync(
    sharedGz,
    zlib.gzipSync(Buffer.from(row("2026-01-01T08:00:00.000Z", { type: "gate", sessionID: "p1" }))),
  )
  fs.writeFileSync(
    sinkGz,
    zlib.gzipSync(
      Buffer.from(row("2026-01-01T10:15:00.000Z", { type: "prompt", sessionID: "p1" })),
    ),
  )
  await migrateHome({ env })
  const recorded = readRootMeta(home, home)
  assert.equal(recorded.length, 6)
  assert.ok(recorded.includes(`${shared}.1`))
  assert.ok(recorded.includes(sharedGz))
  assert.ok(recorded.includes(`${sink}.1`))
  assert.ok(recorded.includes(sinkGz))
  const report = await migrateHome({ env, prune: true })
  // The six recorded generation paths plus the stamped config file.
  assert.equal(report.prune!.deleted.length, 7)
  for (const p of recorded) assert.equal(fs.existsSync(p), false, `${p} pruned`)
  assert.equal(fs.existsSync(path.join(home, "opencode")), false, "emptied tree removed")
  assert.ok(fs.existsSync(home), "the resolved home is never removed")
})

test("a non-absolute recorded path is an error, never a deletion", async () => {
  const { home, env } = fixtureEnv()
  const legacy = writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  // A valid-JSON row holding a relative path alongside the recorded absolute
  // one: the raw string is rejected before any normalization, so nothing is
  // resolved against the working directory and deleted.
  appendRootMeta(home, home, ["relative/path"])
  const report = await migrateHome({ env, prune: true })
  assert.deepEqual(report.prune!.errors, [
    { path: "relative/path", detail: "not an absolute path; skipped" },
  ])
  assert.equal(fs.existsSync(legacy), false, "the absolute recorded paths still pruned")
  assert.equal(fs.existsSync(path.resolve(process.cwd(), "relative/path")), false)
  await withPinnedEnv(env, async () => {
    assert.equal(await runMigrateCli(["--prune", "--home", home]), 4)
  })
})

test("an un-normalized --home (trailing slash) still bounds the dir walk", async () => {
  const { home, env } = fixtureEnv()
  const legacy = writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  const slashed = `${home}${path.sep}`
  await migrateHome({ env, home: slashed })
  const report = await migrateHome({ env, home: slashed, prune: true })
  assert.ok(report.prune!.deleted.includes(path.resolve(legacy)))
  assert.equal(fs.existsSync(legacy), false)
  assert.equal(fs.existsSync(path.join(home, "opencode")), false)
  assert.ok(fs.existsSync(home), "the resolved home is never removed")
  assert.equal(report.prune!.dirs.includes(home), false)
  assert.ok(report.prune!.dirs.every((d) => d === home || d.startsWith(home + path.sep)))
})

test("dry-run prune on a home with no database lists nothing and exits clean", async () => {
  const { home, env } = fixtureEnv()
  const legacy = writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  // No config file either: the null-config arm of the prune input builder.
  const noConfig = { ...env, TURNSTILE_CONFIG: `${env.TURNSTILE_CONFIG}.missing` }
  const report = await migrateHome({ env: noConfig, dryRun: true, prune: true })
  assert.deepEqual(report.prune!.deleted, [])
  assert.deepEqual(report.prune!.kept, [legacy])
  assert.equal(fs.existsSync(legacy), true)
  assert.equal(fs.existsSync(path.join(home, "turnstile.db")), false)
  await withPinnedEnv(noConfig, async () => {
    assert.equal(await runMigrateCli(["--dry-run", "--prune", "--home", home]), 0)
  })
})

test("dry-run prune lists what a live prune would delete and deletes nothing", async () => {
  const { home, env } = fixtureEnv()
  const legacy = writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  const dry = await migrateHome({ env, dryRun: true, prune: true })
  assert.equal(dry.prune!.dryRun, true)
  assert.deepEqual(dry.prune!.deleted, [path.resolve(legacy), path.resolve(env.TURNSTILE_CONFIG!)])
  assert.equal(fs.existsSync(legacy), true)
  assert.equal(fs.existsSync(env.TURNSTILE_CONFIG!), true)
  assert.match(formatMigrateReport(dry), /prune \(dry run\): would delete 2 files$/)
  const live = await migrateHome({ env, prune: true })
  assert.deepEqual(dry.prune!.deleted, live.prune!.deleted)
  assert.equal(fs.existsSync(legacy), false)
})

test("the config file is deleted only when its stamp is present", async () => {
  // A clean migrate stamps the config even at zero converted keys, so the
  // prune deletes it.
  const stamped = fixtureEnv()
  writeLegacy(stamped.home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env: stamped.env })
  const stampedReport = await migrateHome({ env: stamped.env, prune: true })
  assert.ok(stampedReport.prune!.deleted.includes(path.resolve(stamped.env.TURNSTILE_CONFIG!)))
  assert.equal(fs.existsSync(stamped.env.TURNSTILE_CONFIG!), false)
  // A fixture whose config stamp row is deleted raw: a dry run re-stamps
  // nothing, so the config has no stamp, survives, and is listed as kept.
  const unstamped = fixtureEnv()
  writeLegacy(unstamped.home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env: unstamped.env })
  deleteConfigStamp(unstamped.home, unstamped.env.TURNSTILE_CONFIG!)
  const unstampedReport = await migrateHome({ env: unstamped.env, dryRun: true, prune: true })
  assert.equal(fs.existsSync(unstamped.env.TURNSTILE_CONFIG!), true)
  assert.deepEqual(unstampedReport.prune!.kept, [path.resolve(unstamped.env.TURNSTILE_CONFIG!)])
  assert.equal(
    unstampedReport.prune!.deleted.includes(path.resolve(unstamped.env.TURNSTILE_CONFIG!)),
    false,
  )
})

test("a config that declares home survives prune and is listed as kept", async () => {
  const { home, env } = fixtureEnv()
  // The home-resolving key never converts (the database layer never carries
  // it), so the stamp records the drop and the prune keeps the file.
  fs.writeFileSync(env.TURNSTILE_CONFIG!, JSON.stringify({ home }))
  writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  const report = await migrateHome({ env, prune: true })
  assert.equal(
    report.prune!.deleted.includes(path.resolve(env.TURNSTILE_CONFIG!)),
    false,
    "the config is never a candidate",
  )
  assert.deepEqual(report.prune!.kept, [path.resolve(env.TURNSTILE_CONFIG!)])
  assert.equal(fs.existsSync(env.TURNSTILE_CONFIG!), true, "the config survives on disk")
})

test("a config that fails to parse survives prune", async () => {
  const { home, env } = fixtureEnv()
  fs.writeFileSync(env.TURNSTILE_CONFIG!, "{not json")
  writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  const report = await migrateHome({ env, prune: true })
  assert.equal(report.prune!.deleted.includes(path.resolve(env.TURNSTILE_CONFIG!)), false)
  assert.deepEqual(report.prune!.kept, [path.resolve(env.TURNSTILE_CONFIG!)])
  assert.equal(fs.existsSync(env.TURNSTILE_CONFIG!), true, "the config survives on disk")
})

test("a config carrying an unknown key survives prune", async () => {
  const { home, env } = fixtureEnv()
  // A key no config-schema key bears is dropped by the conversion, so the
  // stamp does not attest full preservation.
  fs.writeFileSync(env.TURNSTILE_CONFIG!, JSON.stringify({ noSuchKey: true }))
  writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  const report = await migrateHome({ env, prune: true })
  assert.equal(report.prune!.deleted.includes(path.resolve(env.TURNSTILE_CONFIG!)), false)
  assert.deepEqual(report.prune!.kept, [path.resolve(env.TURNSTILE_CONFIG!)])
  assert.equal(fs.existsSync(env.TURNSTILE_CONFIG!), true, "the config survives on disk")
})

test("a config stamp that does not attest preservation keeps the config", async () => {
  // Stamps a real run never writes for a preserved conversion: the legacy
  // `"1"` (the pre-counts format), a JSON null, and a corrupt row. The
  // already-migrated guard arm never re-stamps, so each raw value survives
  // the run and the prune reads it as not preserved.
  for (const raw of ["1", "null", "not json"]) {
    const { home, env } = fixtureEnv()
    writeLegacy(home, "opencode/turnstile.jsonl", [
      row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
    ])
    const db = openMigrated(home)
    db.store.setMeta(migrationMetaKey(env.TURNSTILE_CONFIG!), raw)
    closeDatabase(db)
    const report = await migrateHome({ env, prune: true })
    assert.equal(
      report.prune!.deleted.includes(path.resolve(env.TURNSTILE_CONFIG!)),
      false,
      `stamp ${raw}: the config is never a candidate`,
    )
    assert.equal(fs.existsSync(env.TURNSTILE_CONFIG!), true, `stamp ${raw}: config survives`)
  }
})

test("a legacy path-only meta stamp re-runs once, re-stamps fingerprinted, and prunes", async () => {
  const { home, env } = fixtureEnv()
  const legacy = writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  // A rotated generation on disk that the old-format stamp does not name.
  const gen = writeLegacy(home, "opencode/turnstile.jsonl.1", [
    row("2026-01-01T09:00:00.000Z", { type: "gate", sessionID: "p0" }),
  ])
  await migrateHome({ env })
  setRootMeta(home, home, [legacy])
  // The path-only stamp reads as unverified, so the source re-runs (the rows
  // the database already holds dedup) and the convert path records the
  // generation with its fingerprint.
  const rerun = await migrateHome({ env })
  const shared = rerun.sources.find((s) => s.family === "shared")!
  assert.equal(shared.already, false)
  assert.equal(shared.rows, 0)
  assert.equal(shared.duplicates, 2)
  const db = openMigrated(home)
  try {
    const stamp = readMigrationStamp(db.store, home)
    assert.deepEqual([...stamp.paths].sort(), [legacy, gen].sort())
    assert.ok(fingerprintsMatch(stamp.fps.get(legacy), sourceFingerprint(legacy)))
    assert.ok(fingerprintsMatch(stamp.fps.get(gen), sourceFingerprint(gen)))
  } finally {
    closeDatabase(db)
  }
  // The refreshed stamp matches, so the next run skips.
  const second = await migrateHome({ env })
  assert.ok(second.sources.every((s) => s.already))
  await migrateHome({ env, prune: true })
  assert.equal(fs.existsSync(legacy), false, "the current file pruned")
  assert.equal(fs.existsSync(gen), false, "the generation pruned")
})

test("a recorded path in a sibling directory never empties that sibling", async () => {
  const { home, env } = fixtureEnv()
  // A sibling directory whose name extends the home root's, holding a
  // recorded file (deleted: the record names it) and a ghost recorded path
  // beside a foreign file (already absent). Neither sibling lies inside the
  // real root, so no emptied-dir walk may touch either.
  const evilDir = `${home}-evil`
  const evilFile = path.join(evilDir, "turnstile.jsonl")
  fs.mkdirSync(evilDir, { recursive: true })
  fs.writeFileSync(evilFile, row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }))
  const ghostDir = `${home}-ghost`
  const ghost = path.join(ghostDir, "nested", "ghost.jsonl")
  fs.mkdirSync(path.dirname(ghost), { recursive: true })
  const foreign = path.join(ghostDir, "keep.txt")
  fs.writeFileSync(foreign, "foreign content")
  setRootMeta(home, home, [evilFile, ghost])
  const report = await migrateHome({ env, prune: true })
  assert.ok(report.prune!.deleted.includes(evilFile), "the recorded file is deleted")
  assert.ok(report.prune!.gone.includes(ghost), "the ghost path is reported gone")
  assert.deepEqual(
    report.prune!.dirs,
    [],
    "nothing outside the real root appears in the removed dirs",
  )
  assert.equal(fs.existsSync(evilDir), true, "the empty sibling directory survives")
  assert.equal(fs.existsSync(foreign), true, "the foreign file survives")
  assert.equal(fs.existsSync(path.join(ghostDir, "nested")), true, "the ghost's directory survives")
})

test("applyPrune routes a relative candidate to the error arm, never a deletion", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-prune-"))
  // A hand-built plan (the collector routes non-absolute paths to invalid,
  // so only a plan built by hand can carry one as a candidate).
  const report = applyPrune(
    { candidates: ["relative/never-created.jsonl"], fps: new Map(), kept: [], invalid: [] },
    { dryRun: false, home, roots: [home] },
  )
  assert.deepEqual(report.errors, [
    { path: "relative/never-created.jsonl", detail: "not an absolute path; skipped" },
  ])
  assert.equal(report.deleted.length, 0)
  assert.equal(fs.existsSync("relative/never-created.jsonl"), false)
})

test("prune keeps a source the dry-run listing has no stamp for", async () => {
  const { home, env } = fixtureEnv()
  const legacy = writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  // A source added after the migration: a dry run stamps nothing, so the
  // new file has no meta record and lands in kept, on disk.
  const fresh = writeLegacy(home, "opencode/sessions/p2.jsonl", [
    row("2026-01-01T11:00:00.000Z", { type: "prompt", sessionID: "p2" }),
  ])
  const report = await migrateHome({ env, dryRun: true, prune: true })
  assert.deepEqual(report.prune!.kept, [fresh])
  assert.equal(fs.existsSync(fresh), true)
  assert.ok(report.prune!.deleted.includes(path.resolve(legacy)))
})

test("a failed deletion is a per-path error and the run never throws", async () => {
  const { home, env } = fixtureEnv()
  const legacy = writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  // A read-only parent directory makes the delete fail (EPERM) without
  // touching the file: the pass reports the failure per path and carries on.
  // The directory stays read-only through the CLI run so its delete fails
  // the same way, and is restored afterwards.
  fs.chmodSync(path.join(home, "opencode"), 0o555)
  try {
    const report = await migrateHome({ env, prune: true })
    assert.equal(report.prune!.errors.length, 1)
    assert.equal(report.prune!.errors[0]!.path, path.resolve(legacy))
    assert.equal(fs.existsSync(legacy), true)
    await withPinnedEnv(env, async () => {
      assert.equal(await runMigrateCli(["--prune", "--home", home]), 4)
    })
  } finally {
    fs.chmodSync(path.join(home, "opencode"), 0o755)
  }
})

test("a recorded path whose stat fails with a non-ENOENT error is a per-path error", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  // A path whose parent component is a regular file: the stat fails with
  // ENOTDIR (not ENOENT), so the path is an error, not a gone entry. The
  // parent is a foreign file the pass never deletes, so the failure does not
  // depend on the deletion order.
  const foreign = writeLegacy(home, "opencode/notes.txt", ["keep me"])
  const blocked = path.join(foreign, "nested.jsonl")
  appendRootMeta(home, home, [blocked])
  const report = await migrateHome({ env, prune: true })
  assert.equal(report.prune!.errors.length, 1)
  assert.equal(report.prune!.errors[0]!.path, blocked)
  assert.match(report.prune!.errors[0]!.detail, /ENOTDIR/)
  assert.equal(report.prune!.gone.length, 0)
  await withPinnedEnv(env, async () => {
    assert.equal(await runMigrateCli(["--prune", "--home", home]), 4)
  })
})

test("a dry-run prune lists a non-regular candidate as an error and still exits clean", async () => {
  const { home, env } = fixtureEnv()
  writeLegacy(home, "opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  const stampedDir = path.join(home, "opencode", "sessions")
  fs.mkdirSync(stampedDir)
  appendRootMeta(home, home, [stampedDir])
  const report = await migrateHome({ env, dryRun: true, prune: true })
  assert.equal(report.prune!.errors.length, 1)
  assert.equal(report.prune!.errors[0]!.detail, "not a regular file; skipped")
  assert.equal(fs.existsSync(stampedDir), true)
  // A dry run never exits 4: its listing is ungated and per-path errors do
  // not affect the exit code.
  await withPinnedEnv(env, async () => {
    assert.equal(await runMigrateCli(["--dry-run", "--prune", "--home", home]), 0)
  })
})

test("the emptied legacy root itself is removed when it is not the home", async () => {
  const { home, env } = fixtureEnv()
  // The pre-upgrade default tree ($XDG_DATA_HOME/turnstile) is a legacy root
  // distinct from the home, so the walk may remove the root itself and must
  // stop above it.
  const xdgRoot = path.join(env.XDG_DATA_HOME!, "turnstile")
  const legacy = writeLegacy(home, "../xdg/turnstile/opencode/turnstile.jsonl", [
    row("2026-01-01T10:00:00.000Z", { type: "gate", sessionID: "p1" }),
  ])
  await migrateHome({ env })
  const report = await migrateHome({ env, prune: true })
  assert.ok(report.prune!.deleted.includes(path.resolve(legacy)))
  assert.equal(fs.existsSync(legacy), false)
  assert.deepEqual(report.prune!.dirs, [path.join(xdgRoot, "opencode"), xdgRoot])
  assert.equal(fs.existsSync(xdgRoot), false, "the non-home legacy root is removed")
  assert.equal(fs.existsSync(env.XDG_DATA_HOME!), true, "nothing above the root is removed")
  assert.ok(fs.existsSync(home), "the resolved home is never removed")
})
