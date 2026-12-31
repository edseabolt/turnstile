/**
 * @fileoverview The single DDL source for the turnstile SQLite database.
 * Plain JavaScript, not TypeScript, so both the plugin runtime (which runs
 * the real source through type stripping) and the plain-node scripts import
 * the same statements: there is no scripts-side mirror to keep in sync.
 * `src/journal/db.ts` applies the core and FTS statements when it opens a
 * database that has no schema version yet; the pragmas run on every open.
 */

/**
 * The schema version this module defines. `db.ts` stamps it into the `meta`
 * table after a fresh init and refuses to open a database stamped with any
 * other version: there is no file fallback to degrade into, so a foreign or
 * mismatched database is a hard stop with an actionable message. Version 2
 * adds the `entries.trust_root` column, version 3 widens the `approvals`
 * identity with the project scope (the legacy sidecar keys a record per
 * `(project, plan)`, so a same-key approval from a second project must not
 * collapse into the first project's row), and version 4 drops the
 * never-written `evidence.committed_at` column and renames
 * `evidence.pushed_at` to `recorded_at` (the stamp records the
 * artifact-write time, not a git push), and version 5 replaces the
 * `approvals.record` JSON column with first-class `name` and `scheme`
 * columns (the JSON duplicated the plan name and scheme tag beside a
 * primary key that already carried the key and project), and version 6
 * adds the `approvals.created_at` and `approvals.plan` columns (the plan
 * store: plans live in the database, so the table carries the plan text
 * and its creation time beside the approval state), and version 7 adds the
 * `approvals.provenance` column (who approved the plan: `"human"` or
 * `"reviewer"`, null on rows written before the column or never approved;
 * informational only, the gate reads the `scheme` column exactly as
 * before), and version 8 adds the `approvals.names` column (a JSON array
 * of prior row names: names the row carried before a same-content
 * re-record renamed it; null for rows never renamed, so the bound-approval
 * reconciliation can rebind a renamed plan whose content is unchanged).
 * `CREATE TABLE IF NOT EXISTS` never
 * adds a column or a primary-key part to an existing table, so a database
 * stamped with a version below the oldest upgrade step is discarded on the
 * version guard's "Move or delete the file" path; versions at or above the
 * oldest step are upgraded in place by `schema-upgrade.mjs` (no release
 * has shipped a database yet, so pre-release databases carry no data worth
 * preserving beyond what the upgrade steps convert).
 * @type {number}
 */
export const SCHEMA_VERSION = 8

/**
 * Upper bound on a stored trace detail, matching the file trace contract.
 * Shared here (not in `db-journaler.ts`) because the standalone CLI's
 * `trace` subcommand appends through the same store and must truncate to the
 * same bound: one constant, both writers.
 * @type {number}
 */
export const TRACE_DETAIL_BOUND = 200

/**
 * Connection pragmas, applied on every open before any other statement,
 * in this order: the busy timeout and sync level are set before the WAL
 * switch so a first-open `journal_mode = WAL` under contention waits for
 * the current writer instead of failing fast.
 *
 * WAL keeps readers off the writer's lock; NORMAL sync is the recommended
 * pairing for WAL; the busy timeout lets a second writer wait for the
 * current `BEGIN IMMEDIATE` window instead of failing immediately.
 * @type {string[]}
 */
export const PRAGMA_STATEMENTS = [
  "PRAGMA busy_timeout = 5000",
  "PRAGMA synchronous = NORMAL",
  "PRAGMA journal_mode = WAL",
]

/**
 * Core tables and indexes, applied once at fresh init.
 *
 * Invariants:
 * - `harness` is vendor data, not schema. The valid set ('opencode',
 *   'claude-code', and future harness names) is validated at the config
 *   layer; a new harness inserts rows and never changes these statements.
 *   A database-level check would be a third, weaker copy of that rule.
 * - `entries.payload` is the canonical JSON of the row's data fields and is
 *   the chain input: `hash` covers `{ prevHash, ts, payload }` exactly as
 *   stored, so a fold over the rows re-derives every hash.
 * - `chain_heads` holds the per-`(harness, family)` chain head so a chained
 *   append is a read-modify-write inside one serialized write transaction;
 *   `epoch_leaves` is a JSON array of the open epoch's data-row hashes
 *   (epochs are bounded, so the array stays small).
 * - `trace_events` is deliberately separate from `entries`: trace rows are
 *   unchained, higher-volume, and on a different retention profile.
 * - `approvals` is keyed per `(harness, project, key)`, the content key the
 *   legacy sidecar stores per plan. The sidecar's own identity is
 *   `(project, plan name)`, and two same-project records whose plan content
 *   shares one content key (one plan content approved under two names)
 *   intentionally collapse, last write wins: the approval read path
 *   verifies a plan by its content key, so a name-keyed identity would
 *   split records the read path cannot tell apart.
 * - `entries.trust_root` is the trust-root marker: `1` on the first
 *   converted row of a migrated family or the oldest survivor after a
 *   retention cut, whose stored `prev_hash` carries out-of-database
 *   provenance. The verify fold waives the prevHash-continuity and
 *   expected-seq checks there; an unstamped first row with a non-empty
 *   `prev_hash` folds broken, so a prefix deletion without a stamped
 *   boundary is detected. The stamp sits outside the hash: the journaler
 *   never sets it.
 * @type {string[]}
 */
export const BASE_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    harness TEXT NOT NULL,
    family TEXT NOT NULL,
    seq INTEGER NOT NULL,
    ts TEXT NOT NULL,
    type TEXT NOT NULL,
    session_id TEXT,
    payload TEXT NOT NULL,
    prev_hash TEXT NOT NULL,
    hash TEXT NOT NULL,
    trust_root INTEGER NOT NULL DEFAULT 0,
    UNIQUE (harness, family, seq)
  )`,
  "CREATE INDEX IF NOT EXISTS entries_ts ON entries (harness, ts)",
  "CREATE INDEX IF NOT EXISTS entries_session ON entries (harness, session_id, ts)",
  "CREATE INDEX IF NOT EXISTS entries_type ON entries (harness, type, ts)",
  `CREATE TABLE IF NOT EXISTS chain_heads (
    harness TEXT NOT NULL,
    family TEXT NOT NULL,
    seq INTEGER NOT NULL,
    head_hash TEXT NOT NULL,
    epoch_index INTEGER NOT NULL,
    epoch_leaves TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (harness, family)
  )`,
  `CREATE TABLE IF NOT EXISTS anchors (
    harness TEXT NOT NULL,
    source TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    sink TEXT NOT NULL,
    root TEXT NOT NULL,
    head TEXT NOT NULL,
    ts TEXT NOT NULL,
    PRIMARY KEY (harness, source, epoch, sink)
  )`,
  `CREATE TABLE IF NOT EXISTS evidence (
    harness TEXT NOT NULL,
    session_id TEXT NOT NULL,
    bundle_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    recorded_at TEXT,
    doc TEXT NOT NULL,
    PRIMARY KEY (harness, session_id, bundle_id)
  )`,
  `CREATE TABLE IF NOT EXISTS trace_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    harness TEXT NOT NULL,
    ts TEXT NOT NULL,
    agent TEXT NOT NULL,
    event TEXT NOT NULL,
    detail TEXT NOT NULL,
    session_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS approvals (
    harness TEXT NOT NULL,
    project TEXT NOT NULL,
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    scheme TEXT,
    updated_at TEXT NOT NULL,
    created_at TEXT,
    plan TEXT,
    provenance TEXT,
    names TEXT,
    PRIMARY KEY (harness, project, key)
  )`,
  `CREATE TABLE IF NOT EXISTS follow_cursors (
    name TEXT NOT NULL,
    harness TEXT NOT NULL,
    last_id INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (name, harness)
  )`,
  `CREATE TABLE IF NOT EXISTS config (
    scope TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    layer TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (scope, key)
  )`,
]

/**
 * Full-text search virtual tables, applied at fresh init only when the
 * runtime's FTS5 capability probe passes. Invariant: these tables are
 * derived, rebuildable indexes, not records. They are unchained (excluded
 * from the hash chain, from verify, and from retention carve-outs) and can
 * be dropped and rebuilt from their source tables at any time. Each rowid
 * mirrors its source table's `id` and each is maintained by the triggers
 * below inside the same transaction as the source insert or delete.
 * @type {string[]}
 */
export const FTS_STATEMENTS = [
  "CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(text, tokenize='porter unicode61')",
  "CREATE VIRTUAL TABLE IF NOT EXISTS trace_fts USING fts5(text, tokenize='porter unicode61')",
  "CREATE VIRTUAL TABLE IF NOT EXISTS evidence_fts USING fts5(text, tokenize='porter unicode61')",
  "CREATE VIRTUAL TABLE IF NOT EXISTS approvals_fts USING fts5(text, tokenize='porter unicode61')",
]

/**
 * Insert/update/delete triggers that keep the FTS tables in step with their
 * source tables. The indexed text is `entries.payload`, `trace_events.detail`,
 * `evidence.doc`, and `approvals.plan`. Applied together with the virtual
 * tables, never without them. The approvals update trigger deletes the old
 * rowid entry and inserts the new text, since approvals upsert in place.
 * @type {string[]}
 */
export const FTS_TRIGGERS = [
  `CREATE TRIGGER IF NOT EXISTS entries_fts_insert AFTER INSERT ON entries BEGIN
    INSERT INTO entries_fts (rowid, text) VALUES (new.id, new.payload);
  END;`,
  `CREATE TRIGGER IF NOT EXISTS entries_fts_delete AFTER DELETE ON entries BEGIN
    DELETE FROM entries_fts WHERE rowid = old.id;
  END;`,
  `CREATE TRIGGER IF NOT EXISTS trace_fts_insert AFTER INSERT ON trace_events BEGIN
    INSERT INTO trace_fts (rowid, text) VALUES (new.id, new.detail);
  END;`,
  `CREATE TRIGGER IF NOT EXISTS trace_fts_delete AFTER DELETE ON trace_events BEGIN
    DELETE FROM trace_fts WHERE rowid = old.id;
  END;`,
  `CREATE TRIGGER IF NOT EXISTS evidence_fts_insert AFTER INSERT ON evidence BEGIN
    INSERT INTO evidence_fts (rowid, text) VALUES (new.rowid, new.doc);
  END;`,
  `CREATE TRIGGER IF NOT EXISTS evidence_fts_delete AFTER DELETE ON evidence BEGIN
    DELETE FROM evidence_fts WHERE rowid = old.rowid;
  END;`,
  `CREATE TRIGGER IF NOT EXISTS approvals_fts_insert AFTER INSERT ON approvals BEGIN
    INSERT INTO approvals_fts (rowid, text)
      SELECT new.rowid, new.plan WHERE new.plan IS NOT NULL;
  END;`,
  `CREATE TRIGGER IF NOT EXISTS approvals_fts_update AFTER UPDATE ON approvals BEGIN
    DELETE FROM approvals_fts WHERE rowid = old.rowid;
    INSERT INTO approvals_fts (rowid, text)
      SELECT new.rowid, new.plan WHERE new.plan IS NOT NULL;
  END;`,
  `CREATE TRIGGER IF NOT EXISTS approvals_fts_delete AFTER DELETE ON approvals BEGIN
    DELETE FROM approvals_fts WHERE rowid = old.rowid;
  END;`,
]

/**
 * Backfill statements that index source rows the FTS tables do not cover
 * yet. Applying them is idempotent (the NOT IN guard skips indexed rows),
 * so an open under a probe-passing runtime repairs a database whose FTS
 * tables are missing or stale, and the same statements are the rebuild
 * path. @type {string[]}
 */
export const FTS_BACKFILL_STATEMENTS = [
  "INSERT INTO entries_fts (rowid, text)" +
    " SELECT id, payload FROM entries WHERE id NOT IN (SELECT rowid FROM entries_fts)",
  "INSERT INTO trace_fts (rowid, text)" +
    " SELECT id, detail FROM trace_events WHERE id NOT IN (SELECT rowid FROM trace_fts)",
  "INSERT INTO evidence_fts (rowid, text)" +
    " SELECT rowid, doc FROM evidence WHERE rowid NOT IN (SELECT rowid FROM evidence_fts)",
  "INSERT INTO approvals_fts (rowid, text)" +
    " SELECT rowid, plan FROM approvals" +
    " WHERE plan IS NOT NULL AND rowid NOT IN (SELECT rowid FROM approvals_fts)",
]

/**
 * The core table names, derived from the DDL above so the list cannot
 * drift from the statements: the index statements yield nothing, the table
 * statements yield their names.
 * @type {string[]}
 */
export const CORE_TABLES = BASE_STATEMENTS.flatMap((sql) => {
  const match = /^CREATE TABLE IF NOT EXISTS (\w+)/.exec(sql)
  return match === null ? [] : [match[1]]
})

/**
 * Each core table's ordered column names, derived from the DDL above so the
 * map cannot drift from the statements: the table statements yield their
 * columns in declaration order (constraint lines are skipped), the index
 * statements yield nothing. The open-path shape guard compares a database's
 * actual `PRAGMA table_info` columns against this map.
 * @type {Record<string, string[]>}
 */
export const CORE_TABLE_COLUMNS = Object.fromEntries(
  BASE_STATEMENTS.flatMap((sql) => {
    const table = /^CREATE TABLE IF NOT EXISTS (\w+) \(/.exec(sql)
    if (table === null) return []
    const body = sql.slice(sql.indexOf("(") + 1, sql.lastIndexOf(")"))
    const columns = body
      .split("\n")
      .map((line) => line.trim().split(/\s+/)[0])
      .filter((word) => word !== "" && !/^(PRIMARY|UNIQUE|FOREIGN|CHECK|CONSTRAINT)$/.test(word))
    return [[table[1], columns]]
  }),
)

/**
 * Every table name a turnstile init may create: the core tables, the FTS
 * virtual tables, and their shadow tables (`<name>_data`, `_idx`,
 * `_content`, `_docsize`, `_config`). The database-open guard uses this to
 * refuse a foreign SQLite file instead of silently adopting it.
 * @type {Set<string>}
 */
export const OWN_TABLES = new Set([
  ...CORE_TABLES,
  ...FTS_STATEMENTS.map(
    (sql) => /CREATE VIRTUAL TABLE IF NOT EXISTS (\w+) USING fts5/.exec(sql)[1],
  ).flatMap((name) => [
    name,
    `${name}_data`,
    `${name}_idx`,
    `${name}_content`,
    `${name}_docsize`,
    `${name}_config`,
  ]),
])
