/**
 * @fileoverview The open-path table-shape guard, shared by the plugin's
 * open boundary (`src/journal/db.ts`) and the scripts twin
 * (`scripts/db.mjs`): after the version guard passes, every core table's
 * actual columns must match the DDL this build ships.
 */
import { CORE_TABLE_COLUMNS, SCHEMA_VERSION } from "./schema.mjs"

/**
 * Refuses a database whose version stamp matches this build but whose
 * table shapes do not: such a file was written by a source tree whose
 * version stamp and DDL disagreed (a mid-implementation open), by a mixed
 * version install, or by a hand edit, and no open can reconcile it. A
 * missing core table is also a mismatch (its column list reads empty).
 * @param {import("node:sqlite").DatabaseSync} db The open database handle.
 * @param {string} filePath The database path, for the error message.
 * @throws {Error} When any core table's columns differ from the DDL.
 */
export function assertTableShapes(db, filePath) {
  for (const [table, expected] of Object.entries(CORE_TABLE_COLUMNS)) {
    const actual = db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((column) => column.name)
    if (actual.join(", ") !== expected.join(", ")) {
      throw new Error(
        `turnstile: database at ${filePath} is stamped schema version ${SCHEMA_VERSION}, ` +
          `but its ${table} table has columns (${actual.join(", ")}) where this build ` +
          `declares (${expected.join(", ")}). The stamp and the tables disagree. ` +
          `Move or delete the file and re-run setup.`,
      )
    }
  }
}
