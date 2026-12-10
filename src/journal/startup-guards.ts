/**
 * @fileoverview The two deliberate fail-closed startup guards, run once per
 * process at plugin setup before the journaler is constructed. The
 * migration guard blocks a session start while an unmigrated legacy file
 * journal sits beside an empty database; the writability probe blocks a
 * start whose database cannot take writes, so a session never runs with
 * silently dropping journal writes. Both share one environment bypass
 (`TURNSTILE_SKIP_STARTUP_GUARDS=1`, the documented escape hatch for CI
 * containers that intentionally start empty or read-only). These are the
 * only fail-closed paths in the plugin: the fail-open contract governs hook
 * bodies and still holds everywhere else.
 */

import * as fs from "node:fs"
import * as path from "node:path"

import { openDatabase } from "./db.ts"
import { droppedWrites, resetDroppedWrites } from "./db-journaler.ts"
import { discoverLegacySources, thrownReason } from "./migrate.ts"
import type { LegacySource } from "./migrate.ts"
import { DATABASE_FILE_NAME, resolveDbHome } from "./journal.ts"
import type { JournalStore } from "./store.ts"
import type { TurnstileConfig } from "../util/types.ts"

/** The environment variable that bypasses both startup guards. */
export const SKIP_STARTUP_GUARDS_ENV = "TURNSTILE_SKIP_STARTUP_GUARDS"

/**
 * Runs both startup guards for one session start. Throws the deliberate
 * fail-closed messages (migration needed, database not writable); returns
 * the one-line dropped-writes re-announcement when the previous session
 * degraded, or null when there is nothing to announce.
 * @param config The resolved plugin configuration.
 * @param env Environment consulted for the home, the bypass, and the
 *     legacy-root resolution.
 * @returns The dropped-writes notice, or null.
 * @throws {Error} The migration-guard or writability-probe message.
 */
export function runStartupGuards(
  config: TurnstileConfig,
  env: Record<string, string | undefined>,
): string | null {
  if (env[SKIP_STARTUP_GUARDS_ENV] === "1") return null
  const dbPath = path.join(resolveDbHome(config, env), DATABASE_FILE_NAME)
  const sources = discoverLegacySources(path.dirname(dbPath), env)
  if (!fs.existsSync(dbPath)) return guardFreshHome(dbPath, sources)
  return guardExistingDb(dbPath, sources)
}

/**
 * Guards a home whose database does not exist yet: legacy files mean an
 * unmigrated install (fail closed); a truly fresh home is probed for
 * writability (the probe creates the database a fresh install runs on).
 * @param dbPath The database file path.
 * @param sources The discovered legacy sources.
 * @returns Null (a fresh install proceeds).
 * @throws {Error} The migration-guard or writability-probe message.
 */
function guardFreshHome(dbPath: string, sources: LegacySource[]): string | null {
  if (sources.length > 0) throw new Error(migrationMessage(sources))
  probeWritable(dbPath)
  return null
}

/**
 * Guards a home with an existing database: opens it (the writability
 * probe), fails closed when it is empty while unmigrated legacy files
 * exist, then re-announces a persisted dropped-writes window.
 * @param dbPath The database file path.
 * @param sources The discovered legacy sources.
 * @returns The dropped-writes notice, or null.
 * @throws {Error} The migration-guard or writability-probe message.
 */
function guardExistingDb(dbPath: string, sources: LegacySource[]): string | null {
  const opened = probeWritable(dbPath)
  try {
    const empty = opened.store.countEntries() === 0
    if (empty && sources.length > 0 && !allRootsMigrated(opened.store, sources)) {
      throw new Error(migrationMessage(sources))
    }
    return announceDroppedWrites(opened.store)
  } finally {
    opened.close()
  }
}

/**
 * Opens the database as the writability probe: any open failure (bad path,
 * permissions, read-only home, corrupted file) is the deliberate
 * fail-closed message naming the path and the errno.
 * @param dbPath The database file path.
 * @returns The opened database.
 * @throws {Error} The writability-probe message.
 */
function probeWritable(dbPath: string): ReturnType<typeof openDatabase> {
  try {
    return openDatabase(dbPath)
  } catch (e) {
    throw new Error(
      `${dbPath} not writable: ${errnoOf(e)}; fix permissions or set TURNSTILE_HOME`,
      { cause: e },
    )
  }
}

/**
 * Extracts the actionable errno from an open failure: the error's `code`
 * when it carries one, the thrown value's reason text otherwise.
 * @param e The thrown error.
 * @returns The errno code or reason text.
 */
function errnoOf(e: unknown): string {
  const code = (e as NodeJS.ErrnoException).code
  if (typeof code === "string" && code !== "") return code
  return thrownReason(e)
}

/**
 * Builds the migration guard's single actionable message.
 * @param sources The discovered legacy sources.
 * @returns The message (naming the first detected file).
 */
function migrationMessage(sources: readonly LegacySource[]): string {
  return (
    `turnstile: existing file journal detected at ${sources[0]!.path}; ` +
    'run "opencode-turnstile migrate" before starting.'
  )
}

/**
 * Whether every legacy root holding discovered sources is recorded as
 * migrated in `meta`: a completed migration with zero converted rows (all
 * legacy files empty) must not re-fire the guard forever.
 * @param store The storage port to read through.
 * @param sources The discovered legacy sources.
 * @returns True when every root carries its `migration:<root>` row.
 */
function allRootsMigrated(store: JournalStore, sources: readonly LegacySource[]): boolean {
  const roots = new Set(sources.map((s) => s.root))
  for (const root of roots) {
    if (store.getMeta(`migration:${root}`) === null) return false
  }
  return true
}

/**
 * Reads the persisted dropped-write counter and re-announces a non-zero
 * window: the counter is read and then reset, so N is the writes dropped
 * since the last announcement and a clean window announces nothing.
 * @param store The storage port to read and reset through.
 * @returns The one-line notice, or null when the window is clean.
 */
function announceDroppedWrites(store: JournalStore): string | null {
  const n = droppedWrites(store)
  if (n <= 0) return null
  resetDroppedWrites(store)
  return (
    `turnstile: previous session dropped ${n} journal writes (degraded); ` +
    'see "opencode-turnstile status"'
  )
}
