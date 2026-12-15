/**
 * @fileoverview The database open boundary: the only module above the
 * adapter that touches `node:sqlite`. `openDatabase` creates the parent
 * directory, applies the connection pragmas, applies the shared DDL from
 * `schema.mjs` when the database has no schema version yet, refuses a
 * foreign file or a database stamped with a different version (there is no
 * file fallback to degrade into, so either is a hard stop with an
 * actionable message), refuses a stamped file whose table shapes disagree
 * with the DDL this build ships (the shared shape guard in
 * `shape-guard.mjs`), keeps the FTS tables, triggers, and backfill in step
 * with the capability probe on every open, and hands the opened handle to
 * the storage-port adapter in `db-store.mjs`. Nothing above this module
 * sees the raw handle.
 */

import * as fs from "node:fs"
import * as path from "node:path"
import { DatabaseSync } from "node:sqlite"

import { createDbStore, probeFts } from "./db-store.mjs"
import { assertTableShapes } from "./shape-guard.mjs"
import {
  BASE_STATEMENTS,
  FTS_BACKFILL_STATEMENTS,
  FTS_STATEMENTS,
  FTS_TRIGGERS,
  OWN_TABLES,
  PRAGMA_STATEMENTS,
  SCHEMA_VERSION,
} from "./schema.mjs"
import type { JournalStore } from "./store.ts"

/** Options for {@link openDatabase}. */
export interface OpenDatabaseOptions {
  /**
   * Overrides the `busy_timeout` pragma (milliseconds). Must be a positive
   * integer; the schema default is 5000.
   */
  busyTimeoutMs?: number
  /**
   * Overrides the FTS5 capability probe (tests inject a failing probe to
   * exercise the degraded path). Defaults to the adapter's probe.
   */
  ftsProbe?: (db: DatabaseSync) => boolean
  /**
   * Opens the file read-only: no pragmas (the journal-mode switch is a
   * write), no schema creation or version stamp, no FTS maintenance. The
   * file must already exist and carry this build's schema version; the
   * returned store is for reads only. Serves the migration dry run's peek
   * at an already-migrated home's meta and rows.
   */
  readOnly?: boolean
}

/** An opened turnstile database: the storage port plus its close handle. */
export interface OpenedDatabase {
  /** Absolute path of the database file. */
  path: string
  /** The storage port over the opened handle. */
  store: JournalStore
  /** Closes the underlying engine handle. */
  close(): void
}

/**
 * Reads the schema version stamped in the `meta` table, tolerating a
 * database file that has no tables yet.
 * @param db The open database handle.
 * @returns The stamped version string, or null when absent (no `meta`
 *     table, or no version row yet).
 */
function readSchemaVersion(db: DatabaseSync): string | null {
  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
    .get()
  if (table === undefined) return null
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
    { value: string } | undefined
  return row?.value ?? null
}

/**
 * Applies the FTS virtual tables, their triggers, and the idempotent
 * backfill that indexes source rows the tables do not cover yet. Every
 * statement is safe to re-run, so this both completes a fresh init and
 * repairs a database first created under a probe-failing runtime (or
 * otherwise missing or stale FTS tables) when it is reopened under a
 * probe-passing one.
 * @param db The open database handle.
 */
function applyFtsSchema(db: DatabaseSync): void {
  for (const sql of FTS_STATEMENTS) db.exec(sql)
  for (const sql of FTS_TRIGGERS) db.exec(sql)
  for (const sql of FTS_BACKFILL_STATEMENTS) db.exec(sql)
}

/**
 * Applies the core DDL, plus the FTS schema when the capability probe
 * passed. Statements are idempotent so an init interrupted between
 * statements recovers on the next open.
 * @param db The open database handle.
 * @param fts Whether the FTS5 capability probe passed.
 */
function applySchema(db: DatabaseSync, fts: boolean): void {
  for (const sql of BASE_STATEMENTS) db.exec(sql)
  if (fts) applyFtsSchema(db)
}

/**
 * Stamps the schema version into the `meta` table after a fresh init.
 * @param db The open database handle.
 */
function stampSchemaVersion(db: DatabaseSync): void {
  db.prepare(
    "INSERT INTO meta (key, value) VALUES ('schema_version', ?)" +
      " ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(String(SCHEMA_VERSION))
}

/**
 * Refuses a database stamped with a version this build does not support.
 * A newer version means this build is older than the database; an older or
 * unparseable version means the file was not written by a compatible
 * build. Either way there is no fallback: the caller must upgrade, or move
 * or delete the file and re-run migration.
 * @param version The stamped version string.
 * @param filePath The database path, for the error message.
 * @throws {Error} When the version is not exactly this build's version.
 */
function assertSupportedVersion(version: string, filePath: string): void {
  // Strict digits: a corrupted stamp like "1abc" must not prefix-parse
  // into a passing version.
  const stored = /^\d+$/.test(version) ? Number.parseInt(version, 10) : Number.NaN
  if (stored === SCHEMA_VERSION) return
  if (Number.isNaN(stored) || stored < SCHEMA_VERSION) {
    throw new Error(
      `turnstile: database at ${filePath} has schema version '${version}', which this build ` +
        `(version ${SCHEMA_VERSION}) cannot read. Move or delete the file and re-run setup ` +
        `(the "opencode-turnstile migrate" command arrives with the migration feature).`,
    )
  }
  throw new Error(
    `turnstile: database at ${filePath} has schema version ${stored}, newer than this build ` +
      `(version ${SCHEMA_VERSION}) supports. Upgrade the opencode-turnstile package to open it.`,
  )
}

/**
 * Refuses a versionless database file that already holds tables this init
 * does not create: such a file is someone else's database, and adopting it
 * (creating turnstile tables inside it, stamping a version) would corrupt
 * foreign data. The `sqlite_%` and FTS shadow names are engine-internal or
 * turnstile-owned and never count as foreign.
 * @param db The open database handle.
 * @param filePath The database path, for the error message.
 * @throws {Error} When the file holds foreign tables.
 */
function assertNoForeignTables(db: DatabaseSync, filePath: string): void {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[]
  const foreign = rows.filter((row) => !OWN_TABLES.has(row.name))
  if (foreign.length === 0) return
  const names = foreign.map((row) => row.name).join(", ")
  throw new Error(
    `turnstile: ${filePath} is not a turnstile database (it holds table(s) ${names}). ` +
      `Move or delete the file, or point TURNSTILE_HOME at a different directory.`,
  )
}

/**
 * Opens an existing turnstile database read-only and returns the storage
 * port over it. No pragma, DDL, or stamp runs (every one of them writes);
 * a file with no stamped version is refused the same way an unsupported
 * one is, because this open cannot initialize it. Search capability is
 * reported off: the read-only store serves reads only, and probing would
 * add nothing a read needs.
 * @param filePath Absolute path of the existing database file.
 * @returns The opened database: storage port, path, and close handle.
 * @throws {Error} When the file cannot be opened read-only, carries no or
 *     an unsupported schema version, or its table shapes disagree with the
 *     DDL this build ships.
 */
function openReadOnly(filePath: string): OpenedDatabase {
  const db = new DatabaseSync(filePath, { readOnly: true })
  try {
    const version = readSchemaVersion(db)
    if (version === null) {
      throw new Error(
        `turnstile: database at ${filePath} has no schema version, which this build ` +
          `(version ${SCHEMA_VERSION}) cannot read. Move or delete the file and re-run setup.`,
      )
    }
    assertSupportedVersion(version, filePath)
    assertTableShapes(db, filePath)
    const store: JournalStore = createDbStore(db, { fullTextSearch: false })
    return { path: filePath, store, close: () => db.close() }
  } catch (err) {
    db.close()
    throw err
  }
}

/**
 * Opens (creating if needed) the turnstile database at `filePath` and
 * returns the storage port over it. Fresh databases get the shared DDL
 * from `schema.mjs` and a stamped schema version; existing databases must
 * carry exactly this build's schema version. On every open where the FTS
 * probe passes, the FTS schema is (re)applied idempotently so a database
 * created under a probe-failing runtime gains the index on reopen.
 * @param filePath Absolute path of the database file.
 * @param options Open options (busy-timeout override, probe override,
 *     read-only peek).
 * @returns The opened database: storage port, path, and close handle.
 * @throws {Error} When the path is not creatable, the busy-timeout option
 *     is invalid, the file is a foreign database, the schema version is
 *     unsupported, or a stamped file's table shapes disagree with the DDL
 *     this build ships (hard stop).
 */
/**
 * Refuses a busy-timeout override that is not a positive integer, before
 * any file is touched.
 * @param busyTimeoutMs The override value from the open options.
 * @throws {Error} When the value is defined but not a positive integer.
 */
function assertBusyTimeout(busyTimeoutMs: number | undefined): void {
  if (busyTimeoutMs !== undefined && (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs <= 0)) {
    throw new Error(
      `turnstile: busyTimeoutMs must be a positive integer, got ${String(busyTimeoutMs)}`,
    )
  }
}

/**
 * Opens (creating if needed) the turnstile database at `filePath` and
 * returns the storage port over it. Fresh databases get the shared DDL
 * from `schema.mjs` and a stamped schema version; existing databases must
 * carry exactly this build's schema version. On every open where the FTS
 * probe passes, the FTS schema is (re)applied idempotently so a database
 * created under a probe-failing runtime gains the index on reopen.
 * @param filePath Absolute path of the database file.
 * @param options Open options (busy-timeout override, probe override,
 *     read-only peek).
 * @returns The opened database: storage port, path, and close handle.
 * @throws {Error} When the path is not creatable, the busy-timeout option
 *     is invalid, the file is a foreign database, the schema version is
 *     unsupported, or a stamped file's table shapes disagree with the DDL
 *     this build ships (hard stop).
 */
export function openDatabase(filePath: string, options: OpenDatabaseOptions = {}): OpenedDatabase {
  assertBusyTimeout(options.busyTimeoutMs)
  if (options.readOnly === true) return openReadOnly(filePath)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const db = new DatabaseSync(filePath)
  try {
    for (const pragma of PRAGMA_STATEMENTS) db.exec(pragma)
    if (options.busyTimeoutMs !== undefined) {
      db.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs}`)
    }
    const fts = (options.ftsProbe ?? probeFts)(db)
    const version = readSchemaVersion(db)
    if (version === null) {
      assertNoForeignTables(db, filePath)
      applySchema(db, fts)
      stampSchemaVersion(db)
    } else {
      assertSupportedVersion(version, filePath)
      assertTableShapes(db, filePath)
      if (fts) applyFtsSchema(db)
    }
    const store: JournalStore = createDbStore(db, { fullTextSearch: fts })
    return { path: filePath, store, close: () => db.close() }
  } catch (err) {
    db.close()
    throw err
  }
}

/**
 * Closes an opened database. Convenience wrapper so callers never reach for
 * the underlying handle to end a session with the store.
 * @param opened The opened database to close.
 */
export function closeDatabase(opened: OpenedDatabase): void {
  opened.close()
}
