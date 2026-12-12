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
import { droppedWrites } from "./db-journaler.ts"
import { discoverLegacySources } from "./migrate.ts"
import type { DiscoveredSource } from "./migrate.ts"
import { migrationMetaKey, thrownReason } from "./migrate-prune.ts"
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
function guardFreshHome(dbPath: string, sources: DiscoveredSource[]): string | null {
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
function guardExistingDb(dbPath: string, sources: DiscoveredSource[]): string | null {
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
 * fail-closed message naming the path and the errno, with advice that
 * matches the failure class (an errno failure points at permissions; a
 * failure without one, such as a foreign or too-new database file, carries
 * its own detail and points at resolving it).
 * @param dbPath The database file path.
 * @returns The opened database.
 * @throws {Error} The writability-probe message.
 */
function probeWritable(dbPath: string): ReturnType<typeof openDatabase> {
  try {
    return openDatabase(dbPath)
  } catch (e) {
    throw new Error(`${dbPath} not writable: ${errnoOf(e)}; ${writabilityAdvice(e)}`, {
      cause: e,
    })
  }
}

/**
 * Extracts an open failure's errno code, or null when the failure carries
 * none (its message is the actionable detail instead).
 * @param e The thrown error.
 * @returns The errno code, or null.
 */
function errnoCodeOf(e: unknown): string | null {
  const code = (e as NodeJS.ErrnoException).code
  return typeof code === "string" && code !== "" ? code : null
}

/**
 * Extracts the actionable errno from an open failure: the error's `code`
 * when it carries one, the thrown value's reason text otherwise.
 * @param e The thrown error.
 * @returns The errno code or reason text.
 */
function errnoOf(e: unknown): string {
  return errnoCodeOf(e) ?? thrownReason(e)
}

/**
 * Builds the writability probe's fix advice for the failure class: an
 * errno failure (bad path, permissions, read-only home) points at
 * permissions; a failure without one (a corrupted or foreign database
 * file) is not fixed by permissions, so the advice names the error detail.
 * @param e The thrown error.
 * @returns The advice sentence fragment.
 */
function writabilityAdvice(e: unknown): string {
  return errnoCodeOf(e) !== null
    ? "fix permissions or set TURNSTILE_HOME"
    : "resolve the error detail above or set TURNSTILE_HOME"
}

/**
 * Builds the migration guard's single actionable message, naming the first
 * detected source by its kind: a config-only install's blocker is the user
 * config file, not a file journal, so the message says so.
 * @param sources The discovered legacy sources.
 * @returns The message (naming the first detected file).
 */
function migrationMessage(sources: readonly DiscoveredSource[]): string {
  const first = sources[0]!
  const what = first.kind === "config" ? "existing user config" : "existing file journal"
  return (
    `turnstile: ${what} detected at ${first.path}; ` +
    'run "opencode-turnstile migrate" before starting.'
  )
}

/**
 * Whether every legacy root holding discovered sources is recorded as
 * migrated in `meta`: a completed migration with zero converted rows (all
 * legacy files empty) must not re-fire the guard forever. The config
 * source's root is the config file path, so the lookup reads the same
 * `migration:<configPath>` meta row the config conversion stamps: a
 * migrated config-only install (a database with zero `entries` rows) passes
 * on every later start.
 * @param store The storage port to read through.
 * @param sources The discovered legacy sources.
 * @returns True when every root carries its `migration:<root>` row.
 */
function allRootsMigrated(store: JournalStore, sources: readonly DiscoveredSource[]): boolean {
  const roots = new Set(sources.map((s) => s.root))
  for (const root of roots) {
    if (store.getMeta(migrationMetaKey(root)) === null) return false
  }
  return true
}

/**
 * Reads the persisted dropped-write counter and re-announces a non-zero
 * window: N is the writes dropped since the last announcement and a clean
 * window announces nothing. The counter is deliberately not reset here: the
 * surfacing side resets it after the announcement is delivered, so a crash
 * between the two repeats the announcement rather than losing it.
 * @param store The storage port to read through.
 * @returns The one-line notice, or null when the window is clean.
 */
function announceDroppedWrites(store: JournalStore): string | null {
  const n = droppedWrites(store)
  if (n <= 0) return null
  return (
    `turnstile: previous session dropped ${n} journal writes (degraded); ` +
    'see "opencode-turnstile status"'
  )
}
