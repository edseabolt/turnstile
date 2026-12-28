// Migration-discovery helpers for the SQLite journal migration: the legacy
// home/tree resolvers `src/journal/migrate.ts` imports directly (strip-types
// passes `.mjs` imports through; scripts cannot import TS source, so this
// plain-JS module is the one script-side implementation).
//
// The runtime read paths no longer walk journal files: they read the journal
// database through scripts/db.mjs, and the pure entry folds they share live
// in scripts/journal-fold.mjs, which imports this module's config-file and
// home resolvers. Everything that only served the file-sink walks
// (generation/archive readers, sink-path listing, line dedupe) was deleted
// with the walk itself.
//
// Plain ESM, outside the 100% coverage gate (bin/ and scripts/ never are).

import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

/**
 * The database file name inside the turnstile home (mirrors
 * `DATABASE_FILE_NAME` in src/journal/journal.ts; scripts cannot import TS).
 * One script-side copy: scripts/db.mjs and the config-layer read in
 * scripts/journal-fold.mjs both import it.
 */
export const DATABASE_FILE_NAME = "turnstile.db"

/**
 * Canonical default turnstile home (standalone one-line copy of
 * `defaultTurnstileHome` in src/journal/journal.ts, the canonical source;
 * the pair is checked by test). The home is the parent directory shared by
 * both harnesses and the location of the journal database. Honors an
 * absolute HOME; anything relative falls back to the OS-provided home.
 * XDG_DATA_HOME no longer influences the default.
 * @param {Record<string, string | undefined>} env Environment to consult.
 * @returns {string} The absolute default turnstile home.
 */
export function defaultMetricsDir(env) {
  const abs = (v) => (typeof v === "string" && path.isAbsolute(v) ? v : undefined)
  const home = abs(env.HOME) ?? os.homedir()
  return path.join(home, ".turnstile")
}

/**
 * Resolves the pre-rename default metrics root (standalone one-line copy of
 * `legacyDefaultMetricsDir` in src/journal/journal.ts, the canonical source;
 * the pair is checked by test). Migration-discovery source only: the
 * migration engine walks this tree so journals written by an older install
 * are converted into the database; nothing writes here and no read surface
 * opens it.
 * @param {Record<string, string | undefined>} env Environment to consult.
 * @returns {string} The absolute legacy default metrics directory.
 */
export function legacyDefaultMetricsDir(env) {
  const abs = (v) => (typeof v === "string" && path.isAbsolute(v) ? v : undefined)
  const home = abs(env.HOME) ?? os.homedir()
  const base = abs(env.XDG_DATA_HOME) ?? path.join(home, ".local/share")
  return path.join(base, "opencode", "metrics")
}

/**
 * Resolves the pre-upgrade default metrics tree (the default home before the
 * turnstile home moved to `~/.turnstile`): `$XDG_DATA_HOME/turnstile`, or
 * `~/.local/share/turnstile` without XDG. Migration-discovery read fallback
 * only: the migration engine walks this tree so a pre-upgrade default
 * install's journals are converted; nothing writes here.
 * @param {Record<string, string | undefined>} env Environment to consult.
 * @returns {string} The absolute pre-upgrade default metrics directory.
 */
export function oldDefaultMetricsDir(env) {
  const abs = (v) => (typeof v === "string" && path.isAbsolute(v) ? v : undefined)
  const home = abs(env.HOME) ?? os.homedir()
  const base = abs(env.XDG_DATA_HOME) ?? path.join(home, ".local/share")
  return path.join(base, "turnstile")
}

/**
 * Reads and parses the config file the config layer uses, silently tolerating
 * a missing or malformed file (fail-open). Standalone copy of the config
 * loader (scripts cannot import TS source). The default path resolves under
 * the environment's absolute `HOME` (the OS home otherwise), the same rule
 * the migration engine's config discovery applies.
 * @param {NodeJS.ProcessEnv} env The process environment.
 * @returns {Record<string, unknown> | null} The parsed config object, or null.
 */
export function loadConfigFile(env) {
  const home = typeof env.HOME === "string" && path.isAbsolute(env.HOME) ? env.HOME : os.homedir()
  const configPath =
    env.TURNSTILE_CONFIG ?? path.join(home, ".config", "opencode", "turnstile.json")
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"))
    return cfg && typeof cfg === "object" && !Array.isArray(cfg) ? cfg : null
  } catch {
    return null // missing/unreadable/malformed config: fall through to the default.
  }
}

/**
 * Whether the turnstile home came from an explicit source (an absolute
 * `TURNSTILE_HOME`, the deprecated absolute `TURNSTILE_METRICS_DIR`, or an
 * absolute config `home`/`metricsDir`): the migration engine's discovery
 * scope signal, formerly also the read surfaces' flat-layout fallback flag.
 * @param {Record<string, string | undefined>} env Environment to consult.
 * @returns {boolean} True when the home is explicitly configured.
 */
export function isExplicitHome(env) {
  const abs = (v) => (typeof v === "string" && path.isAbsolute(v) && v ? v : undefined)
  if (abs(env.TURNSTILE_HOME) || abs(env.TURNSTILE_METRICS_DIR)) return true
  const config = loadConfigFile(env)
  return !!(config && (abs(config.home) || abs(config.metricsDir)))
}

/**
 * Resolves the turnstile home the journal database lives in, env-only: an
 * absolute `TURNSTILE_HOME` wins, then the deprecated absolute
 * `TURNSTILE_METRICS_DIR`, then the default home. The chain never consults
 * the config file because a config `home` is a validation error the runtime
 * strips on load (dropPinnedHome in src/config/config.ts), so honoring it
 * here once sent a config-file-home upgrader's history into a database the
 * plugin never opens. Exported for the migration engine and for
 * scripts/db.mjs's open, which resolve the same home.
 * @param {Record<string, string | undefined>} env The process environment.
 * @returns {string} The absolute turnstile home.
 */
export function resolveHome(env) {
  const abs = (v) => (typeof v === "string" && path.isAbsolute(v) ? v : undefined)
  return abs(env.TURNSTILE_HOME) ?? abs(env.TURNSTILE_METRICS_DIR) ?? defaultMetricsDir(env)
}

/**
 * The config-file home the runtime refuses to honor, exposed as a
 * migration-discovery root only: legacy journals written there by a
 * pre-0.20 install must convert into the runtime home's database. An
 * absolute config `home` wins, then an absolute config `metricsDir`;
 * relative values and absent keys yield null.
 * @param {Record<string, string | undefined>} env The process environment.
 * @returns {string | null} The absolute config-file home, or null.
 */
export function configFileHome(env) {
  const abs = (v) => (typeof v === "string" && path.isAbsolute(v) && v ? v : undefined)
  const config = loadConfigFile(env)
  if (config === null) return null
  return abs(config.home) ?? abs(config.metricsDir) ?? null
}
