/**
 * @fileoverview The `config` table read/write layer over the storage port:
 * the user-level plugin config that replaces the legacy config file. Rows
 * are keyed `(scope, key)` with layer provenance (`'migrated'` for rows the
 * migration wrote, `'db'` for later edits) and JSON-serialized values. The
 * write path validates the no-secret invariant: only known config-schema
 * keys are stored, and the schema has no secret-bearing keys, so a stored
 * row can never carry one. Also holds the store-construction helper callers
 * use to inject the DB config layer into `loadConfig`.
 */

import * as fs from "node:fs"
import * as path from "node:path"

import { openDatabase, type OpenedDatabase } from "./db.ts"
import { now } from "../util/time.ts"
import { DATABASE_FILE_NAME } from "./journal.ts"
import { defaultConfig } from "../config/config.ts"
import { thrownReason } from "./migrate-prune.ts"
import { homeLayerWarning } from "../config/config-validate.ts"
import type { ConfigRow, JournalStore } from "./store.ts"

/** The scope all user-level config rows live under. */
export const CONFIG_SCOPE = "user"

/**
 * The retired file-journal config keys a stale user-scope database row
 * carries: the session-end maintenance step deletes such rows so the key's
 * "removed" config warning stops repeating once the row is gone. Keys with
 * a replacement (like `metricsDir`) are deliberately absent: their rows
 * keep warning until the user acts on the named replacement.
 */
export const PRUNED_CONFIG_KEYS: readonly string[] = [
  "journalPerSession",
  "journalMaxBytes",
  "journalMaxGenerations",
  "journalArchiveGenerations",
  "journalRotateEveryEntries",
]

/**
 * The read side of the config table: the structural slice of the storage
 * port `loadConfig`'s DB layer needs. A full `JournalStore` satisfies it;
 * tests can pass a bare object.
 */
export interface ConfigStoreReader {
  configRows(scope: string): ConfigRow[]
}

/**
 * Whether `p` exists as a regular file (not a directory or other
 * non-file entry). Shared with the loader's stale-file notice so both
 * classify the same path identically.
 * @param p The path to test.
 * @returns True when `p` is a regular file.
 */
export function isRegularFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

/**
 * Constructs the config store for one home: a read-only connection when the
 * database file exists, `null` when it does not (a fresh home has no config
 * table to read; the DB config layer resolves empty). The write path uses
 * {@link openWritableConfigStore}.
 * @param home The resolved turnstile home (the database lives at its root).
 * @returns The opened database, or null for a read on a home without one.
 */
export function openConfigStore(home: string): OpenedDatabase | null {
  const dbPath = path.join(home, DATABASE_FILE_NAME)
  if (!isRegularFile(dbPath)) return null
  return openDatabase(dbPath, { readOnly: true })
}

/**
 * Opens the config store for writing (`config set`): the database is
 * created when absent, so an explicit write on a fresh home seeds it.
 * @param home The resolved turnstile home (the database lives at its root).
 * @returns The opened database.
 */
export function openWritableConfigStore(home: string): OpenedDatabase {
  return openDatabase(path.join(home, DATABASE_FILE_NAME))
}

/**
 * Reads the user-scope config rows as a patch object: one parsed JSON value
 * per row, keyed by the row key. A row whose value does not parse is skipped
 * with a warning; the row still counts as present (the table holds user
 * rows, so the file layer stays replaced).
 * @param store The storage port (or reader) to read through.
 * @returns The patch, one warning per unparseable row, and the row count.
 */
export function readUserConfigLayer(store: ConfigStoreReader): {
  patch: Record<string, unknown>
  warnings: string[]
  rowCount: number
} {
  const rows = store.configRows(CONFIG_SCOPE)
  const patch: Record<string, unknown> = {}
  const warnings: string[] = []
  for (const row of rows) {
    try {
      patch[row.key] = JSON.parse(row.value) as unknown
    } catch {
      warnings.push(`config table row "${row.key}" holds an unparseable value; ignored`)
    }
  }
  return { patch, warnings, rowCount: rows.length }
}

/**
 * Whether the key is a known top-level config key: the config schema has no
 * secret-bearing keys, so a schema-known key is the no-secret invariant's
 * allowlist.
 * @param key The candidate config key.
 * @returns True when `defaultConfig()` carries the key.
 */
export function isKnownConfigKey(key: string): boolean {
  return key in defaultConfig({})
}

/**
 * Deletes every user-scope config row whose key is a retired file-journal
 * key ({@link PRUNED_CONFIG_KEYS}). Serves the session-end maintenance step:
 * without the prune, a stale row re-warns on every config build forever.
 * Fail-open is the caller's contract: this function propagates store
 * errors, and the session-end wrapper journals them without blocking.
 * @param store The storage port slice the prune needs.
 * @returns The keys actually deleted (a stale row absent from the table is
 *     never listed).
 */
export function pruneStaleConfigRows(
  store: Pick<JournalStore, "configRows" | "deleteConfigRow">,
): string[] {
  const pruned: string[] = []
  for (const row of store.configRows(CONFIG_SCOPE)) {
    if (PRUNED_CONFIG_KEYS.includes(row.key)) {
      store.deleteConfigRow(CONFIG_SCOPE, row.key)
      pruned.push(row.key)
    }
  }
  return pruned
}

/**
 * Runs the stale-row prune under the maintenance fail-open contract: a store
 * failure journals one `config-prune:` error row through the injected
 * journaler and never throws, so the caller's hook or session-end path
 * always completes. Both hosts' maintenance call sites delegate here.
 * @param store The storage port slice the prune needs.
 * @param journaler The journal append seam carrying the error row on
 *     failure (a full journaler satisfies it; tests can pass a bare
 *     object).
 */
export function pruneStaleConfigRowsFailOpen(
  store: Pick<JournalStore, "configRows" | "deleteConfigRow">,
  journaler: { journal(entry: Record<string, unknown>): void },
): void {
  try {
    pruneStaleConfigRows(store)
  } catch (e) {
    journaler.journal({ type: "error", error: `config-prune: ${String(e)}` })
  }
}

/**
 * Validates a config-store write key: the pinned `home` key is rejected
 * (the bootstrap-circularity pin keeps home resolvable from the defaults
 * and `TURNSTILE_HOME` only), and an unknown key is rejected (the
 * no-secret invariant stores schema keys only).
 * @param key The candidate config key.
 * @returns The rejection message, or null when the key is writable.
 */
export function configStoreKeyError(key: string): string | null {
  if (key === "home") return homeLayerWarning("db")
  if (!isKnownConfigKey(key)) {
    return (
      `config store: refusing to write "${key}": not a config schema key ` +
      "(the store writes schema keys only, and none of them bear secrets)"
    )
  }
  return null
}

/**
 * Upserts one user-scope config row stamped `layer = 'db'`, validating the
 * write key first (throws the {@link configStoreKeyError} message). The
 * value is stored as its JSON serialization; the caller decides the scalar
 * shape (the CLI stores a parse failure as a JSON string).
 * @param store The storage port to write through.
 * @param key The config key (a known schema key, never `home`).
 * @param value The value to serialize.
 * @throws {Error} The key-validation message.
 */
export function writeUserConfigRow(
  store: Pick<JournalStore, "putConfigRow">,
  key: string,
  value: unknown,
): void {
  const error = configStoreKeyError(key)
  if (error !== null) throw new Error(error)
  store.putConfigRow({
    scope: CONFIG_SCOPE,
    key,
    value: JSON.stringify(value),
    layer: "db",
    updatedAt: now(),
  })
}

/**
 * Opens the config-table store for a runtime config build: the store for
 * the resolved home (defaults ⊕ env, per the bootstrap-circularity pin, so
 * this is safe before the journaler exists), or null when the home has no
 * database yet. Fail-open: an open failure (a corrupt or unreadable
 * database file) surfaces as a warning the caller journals and resolves
 * null, so the DB config layer resolves empty and the load proceeds.
 * Shared by both hosts' config builds (the OpenCode plugin core and the
 * Claude Code shim's config resolution).
 * @param env Environment the config resolves against.
 * @returns The opened read-only store (null when absent or failed) plus the
 *     open-failure warning, when one fired.
 */
export function openRuntimeConfigStore(env: Record<string, string | undefined>): {
  store: OpenedDatabase | null
  warning: string | undefined
} {
  try {
    return { store: openConfigStore(defaultConfig(env).home), warning: undefined }
  } catch (e) {
    return {
      store: null,
      warning: `config table open failed: ${thrownReason(e)}; the DB config layer resolves empty`,
    }
  }
}
