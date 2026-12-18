// The shared schema-version admission and in-place upgrade logic: one
// decision used by both open paths, `src/journal/db.ts` (the plugin) and
// `scripts/db.mjs` (the standalone CLI). Plain ESM so the scripts side can
// import it without type stripping; the TS side imports it through the same
// strip-types path it already uses for the other `.mjs` DDL modules.

import { SCHEMA_VERSION } from "./schema.mjs"
import { UPGRADE_STEPS } from "./schema-upgrade.mjs"

/**
 * The oldest stamped version an in-place upgrade can start from: the first
 * upgrade step's `from` version. A database stamped below this (or with an
 * unparseable stamp) keeps the version guard's refusal.
 */
export const OLDEST_UPGRADEABLE_VERSION = UPGRADE_STEPS[0].from

/**
 * Parses a stamped schema version strictly: only all-digit stamps parse, so
 * a corrupted stamp like "1abc" cannot prefix-parse into a passing version.
 * @param {string} version The stamped version string.
 * @returns {number} The parsed version, or NaN when the stamp is not all
 *     digits.
 */
export function parseStoredVersion(version) {
  return /^\d+$/.test(version) ? Number.parseInt(version, 10) : Number.NaN
}

/**
 * The one admission decision for a stamped schema version, shared by the
 * read-write and read-only opens. A version at or above the oldest upgrade
 * step but below this build's version is admitted for an in-place upgrade
 * when `allowUpgrade` is true (the caller runs the upgrade steps); the same
 * version on a read-only open is refused with guidance to trigger the
 * one-time upgrade elsewhere, never with move-or-delete (the file is
 * healthy and the plugin upgrades it transparently). A version below the
 * oldest step, an unparseable one, or a newer one stays a hard stop with an
 * actionable message; there is no fallback.
 * @param {string} version The stamped version string.
 * @param {string} filePath The database path, for the error message.
 * @param {boolean} allowUpgrade When true, a version at or above the oldest
 *     upgrade step is returned for the caller's in-place upgrade.
 * @returns {number} The parsed stored version (exact match, or upgradeable
 *     when `allowUpgrade`).
 * @throws {Error} When the version is newer than this build supports, below
 *     the oldest upgrade step (or unparseable), or upgradeable but this
 *     open cannot run the upgrade writes (`allowUpgrade` false).
 */
export function assertSupportedVersion(version, filePath, allowUpgrade) {
  const stored = parseStoredVersion(version)
  const upgradeable = allowUpgrade && stored >= OLDEST_UPGRADEABLE_VERSION
  if (stored === SCHEMA_VERSION || (upgradeable && stored < SCHEMA_VERSION)) {
    return stored
  }
  if (Number.isNaN(stored) || stored < OLDEST_UPGRADEABLE_VERSION) {
    throw new Error(
      `turnstile: database at ${filePath} has schema version '${version}', which this build ` +
        `(version ${SCHEMA_VERSION}) cannot read. Move or delete the file and re-run setup ` +
        `(the "opencode-turnstile migrate" command arrives with the migration feature).`,
    )
  }
  if (stored < SCHEMA_VERSION) {
    throw new Error(
      `turnstile: database at ${filePath} has schema version ${stored}, which this build ` +
        `(version ${SCHEMA_VERSION}) upgrades in place, but this open is read-only and ` +
        `cannot run the upgrade writes. Run any turnstile session or command once ` +
        `(a read-write open upgrades the database in place), then retry.`,
    )
  }
  throw new Error(
    `turnstile: database at ${filePath} has schema version ${stored}, newer than this build ` +
      `(version ${SCHEMA_VERSION}) supports. Upgrade the opencode-turnstile package to open it.`,
  )
}

/**
 * Stamps the schema version into the `meta` table after a fresh init or an
 * in-place upgrade.
 * @param {DatabaseSync} db The open database handle.
 * @returns {void}
 */
export function stampSchemaVersion(db) {
  db.prepare(
    "INSERT INTO meta (key, value) VALUES ('schema_version', ?)" +
      " ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(String(SCHEMA_VERSION))
}

/**
 * Applies every shipped upgrade step whose `from` version is at or above
 * the database's stored version, in order, then re-stamps the schema
 * version. Steps are transactional and idempotent (see
 * `schema-upgrade.mjs`), so an interrupted upgrade recovers on the next
 * open.
 * @param {DatabaseSync} db The open database handle.
 * @param {number} stored The database's stamped version (a supported,
 *     in-place upgradeable one; `assertSupportedVersion` admits it).
 * @param {Array<{ from: number, run: (db: DatabaseSync) => void }>} steps
 *     The ordered upgrade steps (defaults to the shipped list).
 * @returns {void}
 */
export function upgradeSchema(db, stored, steps = UPGRADE_STEPS) {
  for (const step of steps) {
    if (step.from < stored) continue
    step.run(db)
  }
  stampSchemaVersion(db)
}
