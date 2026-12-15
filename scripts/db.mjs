// Plain-JS open bootstrap for the standalone CLI scripts: the scripts-side
// twin of `src/journal/db.ts`'s open (scripts run under plain node without
// type stripping, so they cannot import the TS module). The DDL is imported
// from the shared `src/journal/schema.mjs` (one source, no mirror) and the
// storage port is the same `src/journal/db-store.mjs` adapter the TS side
// uses, so scripts and plugin share one query implementation.
//
// Beyond the open, this module carries the read shapes the CLI surfaces
// share: payload-to-entry shaping, the per-family tail read (the database
// counterpart of the file readers' replay-tail walk), and the chained
// append the evidence surface's emit row writes through.
//
// Plain ESM, outside the 100% coverage gate (bin/ and scripts/ never are);
// the open path is pinned by tests/cli/script-defaults.test.ts.

import * as fs from "node:fs"
import * as path from "node:path"
import { DatabaseSync } from "node:sqlite"

import { createDbStore, probeFts } from "../src/journal/db-store.mjs"
import { assertTableShapes } from "../src/journal/shape-guard.mjs"
import {
  BASE_STATEMENTS,
  FTS_BACKFILL_STATEMENTS,
  FTS_STATEMENTS,
  FTS_TRIGGERS,
  OWN_TABLES,
  PRAGMA_STATEMENTS,
  SCHEMA_VERSION,
} from "../src/journal/schema.mjs"
import { canonicalJson, merkleRoot, recordHash } from "./chain-read.mjs"
import { DATABASE_FILE_NAME, resolveHome } from "./journal-read.mjs"
import {
  DEFAULT_EPOCH_ENTRIES,
  childIDsOf,
  skippedCarriesApproval,
  tsKey,
} from "./journal-fold.mjs"

/**
 * Resolves the database path for a turnstile home: one shared database per
 * home, with the harness carried as a data key on every row.
 * @param {Record<string, string | undefined>} env Environment for the home
 *     resolution chain.
 * @param {string} [home] Pre-resolved turnstile home (the caller's resolved
 *     home wins; resolved from the environment when omitted).
 * @returns {string} The absolute database file path.
 */
export function dbPathFor(env, home = resolveHome(env)) {
  return path.join(home, DATABASE_FILE_NAME)
}

/**
 * Resolves the search mode a storage port serves: the full-text index when
 * the FTS capability probe passed at open, the documented sequential-scan
 * degradation otherwise. The status surface reports the degraded mode so a
 * runtime without FTS5 is visible in the CLI.
 * @param {object} store The storage port.
 * @returns {"full-text" | "sequential-scan"} The search mode.
 */
export function searchMode(store) {
  return store.capabilities?.fullTextSearch === true ? "full-text" : "sequential-scan"
}

/**
 * The actionable open-failure message for a read surface: the thrown message
 * when a database file exists but could not be opened (a schema-version
 * mismatch, a foreign database), and null when the database is absent, where
 * "nothing recorded yet" is the honest output. The read surfaces keep their
 * fail-open exit codes either way; this only decides whether the error's
 * guidance reaches the user instead of a misleading no-journal note.
 * @param {Record<string, string | undefined>} env Environment for the home
 *     resolution chain.
 * @param {string} home The resolved turnstile home.
 * @param {unknown} err The error openScriptsDatabase threw.
 * @returns {string | null} The message to surface on stderr, or null for an
 *     absent database.
 */
export function unopenableDatabaseMessage(env, home, err) {
  if (!fs.existsSync(dbPathFor(env, home))) return null
  return err instanceof Error ? err.message : String(err)
}

/**
 * Reads the schema version stamped in the `meta` table, tolerating a
 * database file that has no tables yet.
 * @param {DatabaseSync} db The open database handle.
 * @returns {string | null} The stamped version string, or null when absent.
 */
function readSchemaVersion(db) {
  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
    .get()
  if (table === undefined) return null
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()
  return row?.value ?? null
}

/**
 * Refuses a database stamped with a version this build does not support (the
 * scripts-side twin of db.ts's guard; there is no file fallback to degrade
 * into, so either direction is a hard stop with an actionable message).
 * @param {string} version The stamped version string.
 * @param {string} filePath The database path, for the error message.
 * @throws {Error} When the version is not exactly this build's version.
 */
function assertSupportedVersion(version, filePath) {
  // Strict digits: a corrupted stamp like "1abc" must not prefix-parse
  // into a passing version.
  const stored = /^\d+$/.test(version) ? Number.parseInt(version, 10) : Number.NaN
  if (stored === SCHEMA_VERSION) return
  if (Number.isNaN(stored) || stored < SCHEMA_VERSION) {
    throw new Error(
      `turnstile: database at ${filePath} has schema version '${version}', which this build ` +
        `(version ${SCHEMA_VERSION}) cannot read. Move or delete the file and re-run setup.`,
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
 * would corrupt foreign data. The `sqlite_%` and FTS shadow names are
 * engine-internal or turnstile-owned and never count as foreign.
 * @param {DatabaseSync} db The open database handle.
 * @param {string} filePath The database path, for the error message.
 * @throws {Error} When the file holds foreign tables.
 */
function assertNoForeignTables(db, filePath) {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
  const foreign = rows.filter((row) => !OWN_TABLES.has(row.name))
  if (foreign.length === 0) return
  const names = foreign.map((row) => row.name).join(", ")
  throw new Error(
    `turnstile: ${filePath} is not a turnstile database (it holds table(s) ${names}). ` +
      `Move or delete the file, or point TURNSTILE_HOME at a different directory.`,
  )
}

/**
 * Applies the FTS virtual tables, their triggers, and the idempotent backfill
 * (the scripts-side twin of db.ts's repair path: every statement is safe to
 * re-run, so an open under a probe-passing runtime completes or repairs the
 * index).
 * @param {DatabaseSync} db The open database handle.
 * @returns {void}
 */
function applyFtsSchema(db) {
  for (const sql of FTS_STATEMENTS) db.exec(sql)
  for (const sql of FTS_TRIGGERS) db.exec(sql)
  for (const sql of FTS_BACKFILL_STATEMENTS) db.exec(sql)
}

/**
 * Stamps the schema version into the `meta` table after a fresh init.
 * @param {DatabaseSync} db The open database handle.
 * @returns {void}
 */
function stampSchemaVersion(db) {
  db.prepare(
    "INSERT INTO meta (key, value) VALUES ('schema_version', ?)" +
      " ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(String(SCHEMA_VERSION))
}

/**
 * Opens (creating if needed) the turnstile database for the resolved home
 * and returns the shared storage port over it. Fresh databases get the
 * shared DDL from `src/journal/schema.mjs` and a stamped schema version;
 * existing databases must carry exactly this build's schema version. On
 * every open where the FTS probe passes, the FTS schema is (re)applied
 * idempotently. The open is read-write: the CLI surfaces create the database
 * on first use and the `trace` subcommand appends regardless of plugin
 * state.
 * @param {Record<string, string | undefined>} env Environment for the home
 *     resolution chain.
 * @param {string} [home] Pre-resolved turnstile home (the caller's resolved
 *     home wins; resolved from the environment when omitted).
 * @returns {{ dbPath: string, store: object, close: () => void }} The opened
 *     database: path, storage port, and close handle.
 * @throws {Error} When the path is not creatable, the file is a foreign
 *     database, the schema version is unsupported, or a stamped file's
 *     table shapes disagree with the DDL this build ships (hard stop).
 */
export function openScriptsDatabase(env, home = resolveHome(env)) {
  const dbPath = path.join(home, DATABASE_FILE_NAME)
  fs.mkdirSync(home, { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    for (const pragma of PRAGMA_STATEMENTS) db.exec(pragma)
    const fts = probeFts(db)
    const version = readSchemaVersion(db)
    if (version === null) {
      assertNoForeignTables(db, dbPath)
      for (const sql of BASE_STATEMENTS) db.exec(sql)
      if (fts) applyFtsSchema(db)
      stampSchemaVersion(db)
    } else {
      assertSupportedVersion(version, dbPath)
      assertTableShapes(db, dbPath)
      if (fts) applyFtsSchema(db)
    }
    const store = createDbStore(db, { fullTextSearch: fts })
    return { dbPath, store, close: () => db.close() }
  } catch (err) {
    db.close()
    throw err
  }
}

/**
 * Shapes stored rows into the parsed entry objects the JSONL readers used to
 * return: the payload's data fields (`ts`, `type`, `sessionID` included).
 * Fail-open: a corrupt payload (a raw-database write) is skipped while the
 * rest still parse.
 * @param {Array<Record<string, unknown>>} rows Stored rows from the port.
 * @returns {Record<string, unknown>[]} The parsed entries, row order.
 */
export function entriesFromRows(rows) {
  const entries = []
  for (const row of rows) {
    const parsed = parsePayload(row.payload)
    if (parsed !== null) entries.push(parsed)
  }
  return entries
}

/**
 * Parses one stored payload into an entry object, or null when it is not a
 * plain JSON object (a corrupt payload or a JSON scalar/array is not an
 * entry shape).
 * @param {string} payload The stored payload JSON.
 * @returns {Record<string, unknown> | null} The parsed entry, or null.
 */
function parsePayload(payload) {
  try {
    const parsed = JSON.parse(payload)
    // Plain objects only: arrays and JSON scalars are not entry shapes.
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed
    return null
  } catch {
    return null // corrupt payload: skip, keep the rest
  }
}

/**
 * Probe for a per-family tail bound: whether the family holds rows older
 * than the kept window and any of them carried approval state. Parity
 * counterpart of `familySkipsApproval` in `src/state/ledger.ts` (the CLI
 * surfaces mirror the ledger's probe by the documented parity-duplication
 * precedent).
 * @param {object} store The storage port to read through.
 * @param {{ harness: string, family: string }} key The family's data keys.
 * @param {Array<Record<string, unknown>>} familyRows The family's kept rows
 *     (the tail window), oldest-first.
 * @returns {boolean} True when the bound skipped an approval-carrying row.
 */
function familySkipsApproval(store, key, familyRows) {
  const boundary = familyRows[0]
  try {
    if (store.countEntries({ harness: key.harness, family: key.family }) <= familyRows.length) {
      return false
    }
    const older = store.readEntries({ harness: key.harness, family: key.family })
    return older.some((r) => r.seq < boundary.seq && skippedCarriesApproval(entriesFromRows([r])))
  } catch {
    return false // unreadable database: no truncation signal
  }
}

/**
 * Reads the journal tail across every harness and family: the last
 * `tailLines` rows of each family (the per-family tail the runtime replay
 * uses, with no per-tree walks), merged ts-ordered and bounded by the global
 * tail. Also probes each cut family for skipped approval-carrying rows, the
 * replay-parity truncation signal the status surface reports.
 * @param {object} store The storage port to read through.
 * @param {number} tailLines The per-family tail bound in rows (non-positive
 *     reads nothing).
 * @returns {{ entries: Record<string, unknown>[], truncated: number | false,
 *     headHash: string | null }} The tail-bounded entries oldest-first, the
 *     truncation signal (`false` when no bound evicted an approval-carrying
 *     row, otherwise the walked bound), and the last kept row's chain hash.
 */
export function readTailEntries(store, tailLines) {
  if (tailLines <= 0) return { entries: [], truncated: false, headHash: null }
  const rows = store.readEntries({ tailPerFamily: tailLines })
  const truncated = tailTruncated(store, rows, tailLines)
  const pairs = entryPairsFromRows(rows).sort((a, b) => {
    const ka = tsKey(a.entry)
    const kb = tsKey(b.entry)
    return ka === kb ? 0 : ka < kb ? -1 : 1
  })
  const kept = pairs.slice(-tailLines)
  const last = kept[kept.length - 1]
  return { entries: kept.map((p) => p.entry), truncated, headHash: last?.hash ?? null }
}

/**
 * Reads one session's tree: the session's rows in every family and harness
 * that holds them, plus the rows of the child sessions its `child-edge` rows
 * name (child-edge rows are journaled with the child's session key, so the
 * tree read discovers them by type). The session filter selects the rows
 * wherever they live, so a quiet session's rows are never evicted by a hot
 * tail. The database counterpart of the file readers' session-tree walk: the
 * one canonical tree read the evidence and review surfaces scope through.
 * @param {object} store The storage port to read through.
 * @param {string} sessionID The requested parent session ID.
 * @param {number} [tailLines] Optional tail bound applied to the tree's own
 *     merged rows (the review surface's `--tail`); omitted reads the whole
 *     tree.
 * @returns {{ entries: Record<string, unknown>[], headHash: string | null }}
 *     The tree's entries oldest-first (tail-bounded when requested) and its
 *     last row's chain hash.
 */
export function readSessionTreeEntries(store, sessionID, tailLines) {
  const edges = entriesFromRows(store.readEntries({ type: "child-edge" }))
  const keep = childIDsOf(edges, sessionID)
  keep.add(sessionID)
  const pairs = []
  for (const id of keep) {
    pairs.push(...entryPairsFromRows(store.readEntries({ sessionID: id })))
  }
  pairs.sort((a, b) => {
    const ka = tsKey(a.entry)
    const kb = tsKey(b.entry)
    return ka === kb ? 0 : ka < kb ? -1 : 1
  })
  const kept = typeof tailLines === "number" && tailLines > 0 ? pairs.slice(-tailLines) : pairs
  const last = kept[kept.length - 1]
  return { entries: kept.map((p) => p.entry), headHash: last?.hash ?? null }
}

/**
 * Shapes stored rows into entry/hash pairs (the entry object plus the row's
 * chain hash, which the tail and tree reads surface as the journal head).
 * Fail-open: a corrupt payload is skipped while the rest still parse.
 * @param {Array<Record<string, unknown>>} rows Stored rows from the port.
 * @returns {Array<{ entry: Record<string, unknown>, hash: string }>} The
 *     pairs, row order.
 */
function entryPairsFromRows(rows) {
  const pairs = []
  for (const row of rows) {
    const parsed = parsePayload(row.payload)
    if (parsed !== null)
      pairs.push({ entry: parsed, hash: typeof row.hash === "string" ? row.hash : "" })
  }
  return pairs
}

/**
 * Probes every cut family of a per-family tail read for skipped
 * approval-carrying rows (see {@link familySkipsApproval}).
 * @param {object} store The storage port to read through.
 * @param {Array<Record<string, unknown>>} rows The kept rows, keyed by
 *     `harness` and `family`.
 * @param {number} tailLines The walked tail bound (the returned signal).
 * @returns {number | false} The bound when a skipped row carried approval
 *     state, else `false`.
 */
function tailTruncated(store, rows, tailLines) {
  const byKey = new Map()
  for (const row of rows) {
    const key = `${row.harness}\u0000${row.family}`
    const list = byKey.get(key)
    if (list === undefined) byKey.set(key, [row])
    else list.push(row)
  }
  for (const [key, familyRows] of byKey) {
    const [harness, family] = key.split("\u0000")
    if (familySkipsApproval(store, { harness, family }, familyRows)) return tailLines
  }
  return false
}

/**
 * Appends one chained journal row for a family inside one serialized write
 * unit, maintaining the family's open Merkle epoch (the scripts-side twin of
 * the DB journaler's append: read the chain head, hash the canonical
 * payload, insert, push the row hash onto the epoch leaves, close the epoch
 * at the cadence). The epoch-close anchor ref is deliberately not published:
 * the CLI has no anchor sinks bound, so a script-closed epoch stays
 * unanchored until the plugin's next anchor run.
 * @param {object} store The storage port to write through.
 * @param {string} harness The harness data key to stamp.
 * @param {string} family The family key to append to.
 * @param {Record<string, unknown>} entry The journal entry (a `ts` field is
 *     stamped with the append time, overriding any entry-supplied value).
 * @param {number} [epochEntries] The data-row cadence that closes a Merkle
 *     epoch per family; defaults to the canonical `tamperEvidence.epochEntries`
 *     config default (the caller resolves the configured value, the same key
 *     the plugin's journaler reads).
 * @returns {{ ts: string, seq: number } | null} The appended row's timestamp
 *     and sequence number, or null when the write failed (fail-open).
 */
export function appendChainedEntry(store, harness, family, entry, epochEntries) {
  const cadence =
    Number.isInteger(epochEntries) && epochEntries > 0 ? epochEntries : DEFAULT_EPOCH_ENTRIES
  try {
    return store.withImmediateWrite((tx) => appendInTx(tx, harness, family, entry, cadence))
  } catch {
    return null // fail-open: the emit row is diagnostics, never a gate input
  }
}

/**
 * The write-unit body of {@link appendChainedEntry}: chain the row over the
 * family's head, maintain the epoch leaves, and close the epoch at the
 * cadence.
 * @param {object} tx The transaction-scoped write view.
 * @param {string} harness The harness data key.
 * @param {string} family The family key.
 * @param {Record<string, unknown>} entry The journal entry.
 * @param {number} epochEntries The validated epoch-close cadence.
 * @returns {{ ts: string, seq: number }} The appended row's timestamp and
 *     sequence number.
 */
function appendInTx(tx, harness, family, entry, epochEntries) {
  const ts = new Date().toISOString()
  const head = tx.readChainHead(harness, family)
  const data = { ...entry, ts }
  const prevHash = head?.headHash ?? ""
  const hash = recordHash(prevHash, ts, data)
  const inserted = tx.insertEntry({
    harness,
    family,
    ts,
    type: typeof entry.type === "string" ? entry.type : "",
    sessionID: typeof entry.sessionID === "string" ? entry.sessionID : null,
    payload: canonicalJson(data),
    prevHash,
    hash,
  })
  const state = advanceEpoch(tx, harness, family, head, inserted, hash, epochEntries)
  tx.writeChainHead({ harness, family, ...state, updatedAt: ts })
  return { ts, seq: inserted.seq }
}

/**
 * Advances the epoch state after one appended row: the row's hash joins the
 * open epoch's leaves, and a full epoch closes with a chained `chain-epoch`
 * row (the scripts-side twin of the DB journaler's epoch close).
 * @param {object} tx The transaction-scoped write view.
 * @param {string} harness The harness data key.
 * @param {string} family The family key.
 * @param {Record<string, unknown> | null} head The family's prior chain head.
 * @param {{ seq: number }} inserted The inserted row.
 * @param {string} hash The inserted row's hash.
 * @param {number} epochEntries The validated epoch-close cadence.
 * @returns {{ seq: number, headHash: string, epochIndex: number, epochLeaves: string[] }}
 *     The advanced head state.
 */
function advanceEpoch(tx, harness, family, head, inserted, hash, epochEntries) {
  const leaves = [...(head?.epochLeaves ?? []), hash]
  if (leaves.length < epochEntries) {
    return {
      seq: inserted.seq,
      headHash: hash,
      epochIndex: head?.epochIndex ?? 0,
      epochLeaves: leaves,
    }
  }
  return closeEpochInTx(tx, harness, family, {
    seq: inserted.seq,
    headHash: hash,
    epochIndex: head?.epochIndex ?? 0,
    epochLeaves: leaves,
  })
}

/**
 * Closes one family's full epoch inside the caller's write unit: appends a
 * chained `chain-epoch` row carrying the Merkle root and head, and returns
 * the advanced head state (the scripts-side twin of the DB journaler's
 * closeEpochInTx, without the anchor ref: the CLI publishes no anchors).
 * @param {object} tx The transaction-scoped write view.
 * @param {string} harness The harness data key.
 * @param {string} family The family key.
 * @param {{ seq: number, headHash: string, epochIndex: number, epochLeaves: string[] }} open
 *     The open epoch to close.
 * @returns {{ seq: number, headHash: string, epochIndex: number, epochLeaves: string[] }}
 *     The advanced head state.
 */
function closeEpochInTx(tx, harness, family, open) {
  const ts = new Date().toISOString()
  const count = open.epochLeaves.length
  const root = merkleRoot([...open.epochLeaves])
  const head = open.epochLeaves[count - 1]
  const data = { type: "chain-epoch", source: family, epoch: open.epochIndex, count, root, head }
  const hash = recordHash(open.headHash, ts, data)
  tx.insertEntry({
    harness,
    family,
    ts,
    type: "chain-epoch",
    sessionID: null,
    payload: canonicalJson(data),
    prevHash: open.headHash,
    hash,
  })
  // The head hash is the close row's own hash, computed above: the port's
  // insertEntry returns only { seq, cursor }, so there is no row.hash to read.
  return {
    seq: open.seq + 1,
    headHash: hash,
    epochIndex: open.epochIndex + 1,
    epochLeaves: [],
  }
}
