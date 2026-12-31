/**
 * @fileoverview Ordered in-place schema upgrade steps. `db.ts` runs every
 * step whose `from` version is at or above the database's stamped version
 * when the stamp is below this build's `SCHEMA_VERSION`, then re-stamps and
 * continues to the shape guard; a stamp below the oldest step (or not a
 * plain integer) keeps the version guard's "Move or delete the file"
 * refusal. Each step runs inside one BEGIN IMMEDIATE transaction and is
 * idempotent (each ALTER is guarded by a `PRAGMA table_info` check), so a
 * process death mid-step leaves either the whole step applied or none of
 * it, and a torn legacy state (a column already appended, the stamp still
 * on the old version) recovers on the next open instead of failing the
 * ALTER a second time.
 */

/**
 * Reads one table's column names through the open handle.
 * @param {import("node:sqlite").DatabaseSync} db The open database handle.
 * @param {string} table The table name.
 * @returns {Set<string>} The column names.
 */
function columnsOf(db, table) {
  return new Set(
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((c) => c.name),
  )
}

/**
 * Adds one column to a table unless it is already there (the idempotence
 * guard that lets a torn pre-stamp state re-run the step).
 * @param {import("node:sqlite").DatabaseSync} db The open database handle.
 * @param {string} table The table to alter.
 * @param {string} column The column name.
 * @param {string} ddl The column's DDL fragment (name and type).
 */
function addColumnUnlessPresent(db, table, column, ddl) {
  if (columnsOf(db, table).has(column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`)
}

/**
 * The meta key the 5 → 6 step sets: the one-time notice that durable
 * approvals recorded before this upgrade may be orphaned by the project
 * scope's realpath canonicalization (see the step's doc). `status` surfaces
 * it while it is present.
 */
export const SCOPE_REKEY_NOTICE_KEY = "approvals_scope_rekey_notice"

/**
 * The human-readable notice `status` prints while the rekey flag is set.
 */
export const SCOPE_REKEY_NOTICE =
  "this journal was upgraded from schema 5: durable plan approvals recorded before the " +
  "upgrade may be keyed under a pre-realpath project scope (a directory reached through a " +
  "symlink, e.g. macOS /var -> /private/var) and no longer match; re-approve each affected " +
  "plan once to re-key it"

/**
 * One ordered upgrade step: converts a database stamped `from` into the
 * schema the next step (or the current build) expects.
 */
export const UPGRADE_STEPS = [
  {
    /** The stamped version this step upgrades. */
    from: 5,
    /**
     * 5 → 6: adds the plan-store columns to `approvals`. The columns are
     * appended (matching the v6 DDL's declaration order, which the shape
     * guard compares against), and `created_at` is backfilled from
     * `updated_at`: sidecar-migrated rows carry no separate creation time,
     * so the first write the database can prove stands in for it. The whole
     * step is one transaction: it either lands complete or not at all.
     *
     * The step also sets a one-time meta notice: rows approved before this
     * upgrade were keyed under the project scope as it was computed then,
     * and the scope now canonicalizes through realpath, so a project
     * directory reached through a symlink keeps its pre-upgrade durable
     * approvals under a scope the current reads no longer select. The
     * stored scope is a hash, so the rows cannot be re-keyed in place; the
     * notice makes the one-time re-approval visible instead (`status`
     * surfaces it). The notice is set only when the step actually added a
     * column and the table held rows before the upgrade: a fresh or empty
     * database has nothing that can be orphaned, so it never nags.
     * @param {import("node:sqlite").DatabaseSync} db The open database handle.
     */
    run: (db) => {
      db.exec("BEGIN IMMEDIATE")
      try {
        const hadColumns =
          columnsOf(db, "approvals").has("created_at") && columnsOf(db, "approvals").has("plan")
        const preUpgradeRows = db.prepare("SELECT COUNT(*) AS n FROM approvals").get().n
        addColumnUnlessPresent(db, "approvals", "created_at", "created_at TEXT")
        addColumnUnlessPresent(db, "approvals", "plan", "plan TEXT")
        db.exec("UPDATE approvals SET created_at = updated_at WHERE created_at IS NULL")
        if (!hadColumns && preUpgradeRows > 0) {
          db.prepare(
            "INSERT INTO meta (key, value) VALUES (?, '1')" +
              " ON CONFLICT(key) DO UPDATE SET value = '1'",
          ).run(SCOPE_REKEY_NOTICE_KEY)
        }
        db.exec("COMMIT")
      } catch (e) {
        try {
          db.exec("ROLLBACK")
        } catch {
          // The transaction was already rolled back or never opened.
        }
        throw e
      }
    },
  },
  {
    /** The stamped version this step upgrades. */
    from: 6,
    /**
     * 6 → 7: adds the `approvals.provenance` column (who approved the plan:
     * `"human"` or `"reviewer"`). Nullable, no backfill: every pre-upgrade
     * row reads null ("pre-provenance"), which the surfaces render as `-`.
     * The column is informational only; the gate keeps reading `scheme`.
     * The column is appended last, matching the v7 DDL's declaration order,
     * which the shape guard compares against.
     * @param {import("node:sqlite").DatabaseSync} db The open database handle.
     */
    run: (db) => {
      db.exec("BEGIN IMMEDIATE")
      try {
        addColumnUnlessPresent(db, "approvals", "provenance", "provenance TEXT")
        db.exec("COMMIT")
      } catch (e) {
        try {
          db.exec("ROLLBACK")
        } catch {
          // The transaction was already rolled back or never opened.
        }
        throw e
      }
    },
  },
  {
    /** The stamped version this step upgrades. */
    from: 7,
    /**
     * 7 → 8: adds the `approvals.names` column (a JSON array of prior row
     * names: names the row carried before a same-content re-record renamed
     * it). Nullable, no backfill: every pre-upgrade row reads null ("never
     * renamed"), which the store parses to an empty list. The column is
     * appended last, matching the v8 DDL's declaration order, which the
     * shape guard compares against.
     * @param {import("node:sqlite").DatabaseSync} db The open database handle.
     */
    run: (db) => {
      db.exec("BEGIN IMMEDIATE")
      try {
        addColumnUnlessPresent(db, "approvals", "names", "names TEXT")
        db.exec("COMMIT")
      } catch (e) {
        try {
          db.exec("ROLLBACK")
        } catch {
          // The transaction was already rolled back or never opened.
        }
        throw e
      }
    },
  },
]
