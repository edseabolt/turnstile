/**
 * @fileoverview Ordered in-place schema upgrade steps. `db.ts` runs every
 * step whose `from` version is at or above the database's stamped version
 * when the stamp is below this build's `SCHEMA_VERSION`, then re-stamps and
 * continues to the shape guard; a stamp below the oldest step (or not a
 * plain integer) keeps the version guard's "Move or delete the file"
 * refusal. Each step is idempotent-tolerant only in the sense that it runs
 * once per version transition: a step that throws aborts the open (the
 * database is left stamped at its old version, so the next open retries the
 * upgrade from the same point).
 */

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
     * so the first write the database can prove stands in for it.
     * @param {import("node:sqlite").DatabaseSync} db The open database handle.
     */
    run: (db) => {
      db.exec("ALTER TABLE approvals ADD COLUMN created_at TEXT")
      db.exec("ALTER TABLE approvals ADD COLUMN plan TEXT")
      db.exec("UPDATE approvals SET created_at = updated_at WHERE created_at IS NULL")
    },
  },
]
