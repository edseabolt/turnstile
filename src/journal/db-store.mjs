/**
 * @fileoverview The SQLite adapter for the storage port
 * (`src/journal/store.ts`): the one implementation of `JournalStore`,
 * written over the handle `src/journal/db.ts` opens. Plain JavaScript so
 * the plugin runtime and the plain-node scripts import the same adapter.
 * Statements are prepared once per handle (cached per SQL shape), the
 * serialized write unit renders as `BEGIN IMMEDIATE`, and the follow
 * cursor crosses the port as an opaque token, never a raw rowid.
 */

/** Column list for entry reads; `id` stays internal (it renders into the
 * cursor token and orders results). @type {string} */
const ENTRY_COLUMNS =
  "id, harness, family, seq, ts, type, session_id, payload, prev_hash, hash, trust_root"

/** Entry equality and range filters, as filter-field/SQL-predicate pairs.
 * The column names match `trace_events` and `evidence` too, so the same
 * pairs build trace and evidence predicates. @type {Array<[string, string]>} */
const ROW_FILTERS = [
  ["harness", "harness = ?"],
  ["family", "family = ?"],
  ["sessionID", "session_id = ?"],
  ["type", "type = ?"],
  ["since", "ts >= ?"],
  ["until", "ts <= ?"],
]

/** @typedef {import("node:sqlite").DatabaseSync} DatabaseSync */
/** @typedef {import("node:sqlite").StatementSync} StatementSync */
/** @typedef {(sql: string) => StatementSync} Prepare */

/**
 * Builds the WHERE predicates and bind parameters for the shared filter
 * fields. Only set fields constrain; all values are bound, never
 * interpolated.
 * @param {Record<string, unknown>} [filter] The port filter object.
 * @returns {{ where: string[], params: unknown[] }} The predicates and their
 *     bind values, in field order.
 */
function rowWhere(filter) {
  const where = []
  const params = []
  for (const [field, predicate] of ROW_FILTERS) {
    if (filter !== undefined && filter[field] !== undefined) {
      where.push(predicate)
      params.push(filter[field])
    }
  }
  return { where, params }
}

/**
 * Joins predicates into a WHERE clause fragment.
 * @param {string[]} where The predicates.
 * @returns {string} `" WHERE a AND b"`, or `""` when there are none.
 */
function whereSql(where) {
  return where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""
}

/**
 * Appends the LIMIT clause and bind value when a limit is set.
 * @param {string} sql The query so far.
 * @param {Record<string, unknown>} [filter] The filter that may carry a limit.
 * @param {unknown[]} params The bind values so far.
 * @returns {{ sql: string, params: unknown[] }} The query and bind values.
 */
function withLimit(sql, filter, params) {
  if (filter?.limit === undefined) return { sql, params }
  return { sql: `${sql} LIMIT ?`, params: [...params, filter.limit] }
}

/**
 * Renders one entries row as the port's shape, including the opaque cursor
 * token derived from the row's id inside the adapter.
 * @param {Record<string, unknown>} row The raw database row.
 * @returns {Record<string, unknown>} The camelCase entry row with its
 *     cursor token.
 */
function entryFromRow(row) {
  return {
    harness: row.harness,
    family: row.family,
    seq: row.seq,
    ts: row.ts,
    type: row.type,
    sessionID: row.session_id,
    payload: row.payload,
    prevHash: row.prev_hash,
    hash: row.hash,
    trustRoot: row.trust_root === 1,
    cursor: `e:${row.id}`,
  }
}

/**
 * Renders a chain_heads row as the port's shape, parsing the epoch-leaf
 * JSON array back into hashes.
 * @param {Record<string, unknown>} row The raw database row.
 * @returns {Record<string, unknown>} The camelCase chain head.
 */
function chainHeadFromRow(row) {
  return {
    harness: row.harness,
    family: row.family,
    seq: row.seq,
    headHash: row.head_hash,
    epochIndex: row.epoch_index,
    epochLeaves: JSON.parse(row.epoch_leaves),
    updatedAt: row.updated_at,
  }
}

/**
 * Renders a trace_events row as the port's shape.
 * @param {Record<string, unknown>} row The raw database row.
 * @returns {Record<string, unknown>} The camelCase trace row.
 */
function traceFromRow(row) {
  return {
    harness: row.harness,
    ts: row.ts,
    agent: row.agent,
    event: row.event,
    detail: row.detail,
    sessionID: row.session_id,
  }
}

/**
 * Renders an anchors row as the port's shape.
 * @param {Record<string, unknown>} row The raw database row.
 * @returns {Record<string, unknown>} The camelCase anchor row.
 */
function anchorFromRow(row) {
  return {
    harness: row.harness,
    source: row.source,
    epoch: row.epoch,
    sink: row.sink,
    root: row.root,
    head: row.head,
    ts: row.ts,
  }
}

/**
 * Renders an evidence row as the port's shape.
 * @param {Record<string, unknown>} row The raw database row.
 * @returns {Record<string, unknown>} The camelCase evidence row.
 */
function evidenceFromRow(row) {
  return {
    harness: row.harness,
    sessionID: row.session_id,
    bundleID: row.bundle_id,
    createdAt: row.created_at,
    recordedAt: row.recorded_at,
    doc: row.doc,
  }
}

/**
 * Renders a config row as the port's shape.
 * @param {Record<string, unknown>} row The raw database row.
 * @returns {Record<string, unknown>} The camelCase config row.
 */
function configFromRow(row) {
  return {
    scope: row.scope,
    key: row.key,
    value: row.value,
    layer: row.layer,
    updatedAt: row.updated_at,
  }
}

/**
 * Parses an opaque cursor token back into the row id it renders. The token
 * format is an adapter-internal detail; consumers treat cursors as opaque.
 * @param {string} token The cursor token.
 * @returns {number} The row id the token renders.
 * @throws {Error} When the token is not one this adapter produced.
 */
function parseCursor(token) {
  const match = /^e:(\d+)$/.exec(String(token))
  if (match === null) {
    throw new Error(`db-store: invalid cursor token ${JSON.stringify(String(token))}`)
  }
  return Number(match[1])
}

/**
 * Escapes a query for a `LIKE` pattern match: wraps it in `%` wildcards and
 * escapes the wildcard characters themselves.
 * @param {string} query The raw search text.
 * @returns {string} The escaped `LIKE` pattern.
 */
function likePattern(query) {
  return `%${query.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`
}

/**
 * Builds the entries query for one filter: the shared predicates, the
 * per-family tail as a window-function rank when requested, the newest-tail
 * wrap when `newest` is set (the limit then truncates from the oldest end
 * of the newest window), and the result order (global id ascending, which
 * is per-family sequence order too).
 * @param {Record<string, unknown>} [filter] The port entry filter.
 * @returns {{ sql: string, params: unknown[] }} The query and bind values.
 */
function readEntriesQuery(filter) {
  const { where, params } = rowWhere(filter)
  // The sequence suffix predicate is entries-only: `seq` does not exist on
  // the trace_events and evidence tables the shared ROW_FILTERS also serve.
  if (filter?.afterSequence !== undefined) {
    where.push("seq > ?")
    params.push(filter.afterSequence)
  }
  const tail = filter?.tailPerFamily
  if (tail !== undefined) {
    return withLimit(
      `SELECT ${ENTRY_COLUMNS} FROM (` +
        "SELECT *, ROW_NUMBER() OVER (PARTITION BY harness, family ORDER BY id DESC) AS rn" +
        ` FROM entries${whereSql(where)}) WHERE rn <= ? ORDER BY id`,
      filter,
      [...params, tail],
    )
  }
  // The newest-tail read: a descending inner select takes the newest rows
  // (the limit binds inside it), the ascending outer select restores
  // append order, so a capped read truncates from the oldest end of the
  // window instead of dropping the newest rows entirely.
  if (filter?.newest === true) {
    const inner = withLimit(
      `SELECT ${ENTRY_COLUMNS} FROM entries${whereSql(where)} ORDER BY id DESC`,
      filter,
      params,
    )
    return { sql: `SELECT ${ENTRY_COLUMNS} FROM (${inner.sql}) ORDER BY id`, params: inner.params }
  }
  return withLimit(
    `SELECT ${ENTRY_COLUMNS} FROM entries${whereSql(where)} ORDER BY id`,
    filter,
    params,
  )
}

/**
 * Probes whether this connection's SQLite build supports FTS5 virtual
 * tables. Runs in the temp namespace so nothing in the database file is
 * touched; the probe table is dropped immediately.
 * @param {DatabaseSync} db The open database handle.
 * @returns {boolean} True when an FTS5 virtual table can be created.
 */
export function probeFts(db) {
  try {
    db.exec("CREATE VIRTUAL TABLE temp.turnstile_fts_probe USING fts5(text)")
    db.exec("DROP TABLE temp.turnstile_fts_probe")
    return true
  } catch {
    return false
  }
}

/**
 * Builds a prepare-once cache over one handle: one prepared statement per
 * SQL shape (filter combinations produce a bounded set of shapes).
 * @param {DatabaseSync} db The open database handle.
 * @returns {Prepare} The cache-backed prepare function.
 */
function prepareCache(db) {
  const cache = new Map()
  return (sql) => {
    let stmt = cache.get(sql)
    if (stmt === undefined) {
      stmt = db.prepare(sql)
      cache.set(sql, stmt)
    }
    return stmt
  }
}

/**
 * Runs `fn` in one serialized write unit: `BEGIN IMMEDIATE` takes the
 * write lock up front, `fn` runs against the transaction view, and the
 * unit commits on return or rolls back and rethrows on failure. The
 * rollback is guarded by `db.isTransaction`: the engine auto-rolls-back
 * the transaction on the SQLITE_FULL/IOERR/NOMEM/INTERRUPT/TOOBIG error
 * classes, and an unconditional ROLLBACK there would throw "no transaction
 * is active" and mask the real error.
 * @template T
 * @param {DatabaseSync} db The open database handle.
 * @param {import("./store.ts").WriteTx} txView The transaction view.
 * @param {(tx: import("./store.ts").WriteTx) => T} fn The unit body.
 * @returns {T} What `fn` returned.
 */
function runImmediateWrite(db, txView, fn) {
  db.exec("BEGIN IMMEDIATE")
  let committed = false
  try {
    const result = fn(txView)
    db.exec("COMMIT")
    committed = true
    return result
  } finally {
    if (!committed && db.isTransaction) db.exec("ROLLBACK")
  }
}

/**
 * Reads the chain head for one family, or null before the first append.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {string} harness The harness value.
 * @param {string} family The family key.
 * @returns {Record<string, unknown> | null} The chain head, or null.
 */
function readChainHead(prepare, harness, family) {
  const row = preparedGet(
    prepare,
    "SELECT harness, family, seq, head_hash, epoch_index, epoch_leaves, updated_at" +
      " FROM chain_heads WHERE harness = ? AND family = ?",
    [harness, family],
  )
  return row === undefined ? null : chainHeadFromRow(row)
}

/**
 * Gets the first row of a prepared query.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {string} sql The SQL text.
 * @param {unknown[]} params The bind values.
 * @returns {Record<string, unknown> | undefined} The first row, if any.
 */
function preparedGet(prepare, sql, params) {
  return /** @type {Record<string, unknown> | undefined} */ (prepare(sql).get(...params))
}

/**
 * Inserts one entry row, allocating the next per-family sequence number
 * inside the caller's write unit, and returns the insertion record. The
 * allocation reads `MAX(seq) + 1` from `entries` rather than the caller's
 * just-read chain head on purpose: migration re-chaining inserts rows
 * without maintaining `chain_heads` per row, so the entries table is the
 * one authoritative source, and the `(harness, family, seq)` UNIQUE
 * constraint backstops any concurrent-allocation mistake.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {Record<string, unknown>} row The new entry (port shape).
 * @returns {{ seq: number, cursor: string }} The allocated seq and the
 *     new row's opaque cursor token.
 */
function insertEntry(prepare, row) {
  const head = preparedGet(
    prepare,
    "SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM entries WHERE harness = ? AND family = ?",
    [row.harness, row.family],
  )
  const seq = /** @type {{ next: number }} */ (head).next
  const result = prepare(
    "INSERT INTO entries (harness, family, seq, ts, type, session_id, payload, prev_hash, hash, trust_root)" +
      " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    row.harness,
    row.family,
    seq,
    row.ts,
    row.type,
    row.sessionID === undefined ? null : row.sessionID,
    row.payload,
    row.prevHash,
    row.hash,
    row.trustRoot === true ? 1 : 0,
  )
  return { seq, cursor: `e:${result.lastInsertRowid}` }
}

/**
 * Stamps the trust-root marker on the family's oldest surviving row (its
 * lowest `id`). Idempotent: the stamp column is simply set again.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {string} harness The harness value.
 * @param {string} family The family key.
 * @returns {void}
 */
function stampTrustRoot(prepare, harness, family) {
  prepare(
    "UPDATE entries SET trust_root = 1" +
      " WHERE id = (SELECT MIN(id) FROM entries WHERE harness = ? AND family = ?)",
  ).run(harness, family)
}

/**
 * Deletes the family's expired prefix: every entry up to and including the
 * boundary cursor. The FTS delete trigger maintains the search index in the
 * same statement. The boundary token is validated against the family: a
 * token that still resolves to a row of another `(harness, family)` is
 * rejected instead of deleting that family's prefix (a token whose row is
 * already deleted is accepted, so a re-run stays idempotent). The boundary
 * must leave a survivor: a delete that would empty the family is rejected,
 * because the cut could not re-stamp an oldest survivor afterwards and the
 * family's next append would chain from the surviving head as an unstamped
 * row that verify permanently rejects.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {string} harness The harness value.
 * @param {string} family The family key.
 * @param {string} through The opaque boundary cursor token.
 * @returns {void}
 * @throws {Error} When the token resolves to a row of another family, or
 *     when the delete would leave the family empty.
 */
function deleteEntriesThrough(prepare, harness, family, through) {
  const id = parseCursor(through)
  const owner = preparedGet(prepare, "SELECT harness, family FROM entries WHERE id = ?", [id])
  if (owner !== undefined && (owner.harness !== harness || owner.family !== family)) {
    throw new Error(
      `db-store: cursor ${JSON.stringify(String(through))} does not belong to ` +
        `${harness}/${family}`,
    )
  }
  const survivor = preparedGet(
    prepare,
    "SELECT id FROM entries WHERE harness = ? AND family = ? AND id > ? LIMIT 1",
    [harness, family, id],
  )
  if (survivor === undefined) {
    throw new Error(
      `db-store: deleting ${harness}/${family} through ` +
        `${JSON.stringify(String(through))} would leave no survivor to stamp` +
        " as the trust root",
    )
  }
  prepare("DELETE FROM entries WHERE harness = ? AND family = ? AND id <= ?").run(
    harness,
    family,
    id,
  )
}

/**
 * Upserts the chain head for one family inside the caller's write unit.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {Record<string, unknown>} head The chain head (port shape).
 * @returns {void}
 */
function writeChainHead(prepare, head) {
  prepare(
    "INSERT INTO chain_heads (harness, family, seq, head_hash, epoch_index, epoch_leaves, updated_at)" +
      " VALUES (?, ?, ?, ?, ?, ?, ?)" +
      " ON CONFLICT(harness, family) DO UPDATE SET seq = excluded.seq," +
      " head_hash = excluded.head_hash, epoch_index = excluded.epoch_index," +
      " epoch_leaves = excluded.epoch_leaves, updated_at = excluded.updated_at",
  ).run(
    head.harness,
    head.family,
    head.seq,
    head.headHash,
    head.epochIndex,
    JSON.stringify(head.epochLeaves),
    head.updatedAt,
  )
}

/**
 * Reads entries matching a filter, oldest first.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {Record<string, unknown>} [filter] The port entry filter.
 * @returns {Array<Record<string, unknown>>} The matching rows.
 */
function readEntries(prepare, filter) {
  const { sql, params } = readEntriesQuery(filter)
  return prepare(sql)
    .all(...params)
    .map(entryFromRow)
}

/**
 * Counts entries matching a filter.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {Record<string, unknown>} [filter] The port entry filter.
 * @returns {number} The matching row count.
 */
function countEntries(prepare, filter) {
  const { where, params } = rowWhere(filter)
  const row = preparedGet(prepare, `SELECT COUNT(*) AS n FROM entries${whereSql(where)}`, params)
  return /** @type {{ n: number }} */ (row).n
}

/**
 * Appends one trace event row.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {Record<string, unknown>} row The trace row (port shape).
 * @returns {void}
 */
function appendTrace(prepare, row) {
  prepare(
    "INSERT INTO trace_events (harness, ts, agent, event, detail, session_id)" +
      " VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    row.harness,
    row.ts,
    row.agent,
    row.event,
    row.detail,
    row.sessionID === undefined ? null : row.sessionID,
  )
}

/**
 * Reads trace rows matching a filter, chronological order.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {Record<string, unknown>} [filter] The port trace filter.
 * @returns {Array<Record<string, unknown>>} The matching rows.
 */
function readTrace(prepare, filter) {
  const { where, params } = rowWhere(filter)
  const base =
    "SELECT harness, ts, agent, event, detail, session_id FROM trace_events" +
    `${whereSql(where)} ORDER BY id`
  const { sql, params: all } = withLimit(base, filter ?? {}, params)
  return prepare(sql)
    .all(...all)
    .map(traceFromRow)
}

/**
 * Records one anchor reference; the `(harness, source, epoch, sink)` key
 * makes a re-recorded ref a no-op.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {Record<string, unknown>} ref The anchor row (port shape).
 * @returns {void}
 */
function recordAnchor(prepare, ref) {
  prepare(
    "INSERT OR IGNORE INTO anchors (harness, source, epoch, sink, root, head, ts)" +
      " VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(ref.harness, ref.source, ref.epoch, ref.sink, ref.root, ref.head, ref.ts)
}

/**
 * Reads all anchor references for the verify fold.
 * @param {Prepare} prepare The prepare-once cache.
 * @returns {Array<Record<string, unknown>>} Every anchor row, key order.
 */
function anchorsForVerify(prepare) {
  return prepare(
    "SELECT harness, source, epoch, sink, root, head, ts FROM anchors" +
      " ORDER BY harness, source, epoch, sink",
  )
    .all()
    .map(anchorFromRow)
}

/**
 * Records one evidence bundle; the content-addressed
 * `(harness, session_id, bundle_id)` key makes a re-record no-op.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {Record<string, unknown>} bundle The evidence row (port shape).
 * @returns {void}
 */
function recordEvidence(prepare, bundle) {
  prepare(
    "INSERT OR IGNORE INTO evidence (harness, session_id, bundle_id, created_at, recorded_at, doc)" +
      " VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    bundle.harness,
    bundle.sessionID,
    bundle.bundleID,
    bundle.createdAt,
    bundle.recordedAt === undefined ? null : bundle.recordedAt,
    bundle.doc,
  )
}

/**
 * Stamps the record time on one evidence bundle.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {string} harness The harness value.
 * @param {string} sessionID The session ID.
 * @param {string} bundleID The content-addressed bundle ID.
 * @param {string} recordedAt The ISO record timestamp.
 * @returns {void}
 */
function markEvidenceRecorded(prepare, harness, sessionID, bundleID, recordedAt) {
  prepare(
    "UPDATE evidence SET recorded_at = ? WHERE harness = ? AND session_id = ? AND bundle_id = ?",
  ).run(recordedAt, harness, sessionID, bundleID)
}

/**
 * Reads evidence bundles matching a filter.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {Record<string, unknown>} [filter] The port evidence filter.
 * @returns {Array<Record<string, unknown>>} The matching rows.
 */
function evidenceBundles(prepare, filter) {
  const { where, params } = rowWhere(filter)
  return prepare(
    "SELECT harness, session_id, bundle_id, created_at, recorded_at, doc" +
      ` FROM evidence${whereSql(where)} ORDER BY created_at, bundle_id`,
  )
    .all(...params)
    .map(evidenceFromRow)
}

/**
 * Parses one stored `names` value into the row's prior-name list: a JSON
 * array of strings passes through; null, a non-array, or unparseable text
 * reads as an empty list (a hostile value must not break the read).
 * @param {unknown} raw The stored column value.
 * @returns {string[]} The prior names.
 */
function namesOf(raw) {
  if (typeof raw !== "string") return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((n) => typeof n === "string") : []
  } catch {
    return []
  }
}
/**
 * Upserts one durable approved-plan record. The identity is
 * `(harness, project, key)`: the legacy sidecar keys a record per
 * `(project, plan)`, so the same content key under two projects is two
 * records, and a re-upsert under one identity is last-wins.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {Record<string, unknown>} row The approval row (port shape).
 * @returns {void}
 */
function upsertApproval(prepare, row) {
  const names = Array.isArray(row.names) ? row.names : []
  prepare(
    "INSERT INTO approvals (harness, project, key, name, scheme, updated_at, created_at, plan, provenance, names)" +
      " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)" +
      " ON CONFLICT(harness, project, key) DO UPDATE SET name = excluded.name," +
      " scheme = excluded.scheme, updated_at = excluded.updated_at, plan = excluded.plan," +
      " provenance = excluded.provenance, names = excluded.names",
  ).run(
    row.harness,
    row.project,
    row.key,
    row.name,
    row.scheme,
    row.updatedAt,
    row.createdAt,
    row.plan,
    row.provenance,
    names.length > 0 ? JSON.stringify(names) : null,
  )
}

/**
 * Deletes one approved-plan record.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {string} harness The harness value.
 * @param {string} project The record's project scope.
 * @param {string} key The approval key.
 * @returns {void}
 */
function deleteApproval(prepare, harness, project, key) {
  prepare("DELETE FROM approvals WHERE harness = ? AND project = ? AND key = ?").run(
    harness,
    project,
    key,
  )
}

/**
 * Reads one approved-plan record, or null when absent.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {string} harness The harness value.
 * @param {string} project The record's project scope.
 * @param {string} key The approval key.
 * @returns {Record<string, unknown> | null} The approval row, or null.
 */
function getApproval(prepare, harness, project, key) {
  const row = preparedGet(
    prepare,
    "SELECT harness, project, key, name, scheme, updated_at, created_at, plan, provenance, names FROM approvals" +
      " WHERE harness = ? AND project = ? AND key = ?",
    [harness, project, key],
  )
  return row === undefined
    ? null
    : {
        harness: row.harness,
        project: row.project,
        key: row.key,
        name: row.name,
        scheme: row.scheme,
        updatedAt: row.updated_at,
        createdAt: row.created_at,
        plan: row.plan,
        provenance: row.provenance,
        names: namesOf(row.names),
      }
}
/**
 * Full-text searches the approvals table's plan text through the
 * `approvals_fts` index, joining back to the source rows on rowid. A
 * missing or stale FTS table (a probe-failing runtime) yields no hits
 * rather than an error: search is a derived surface. Ordered by rank.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {string} query The FTS5 MATCH query.
 * @returns {Array<Record<string, unknown>>} The matching rows with
 *     snippets.
 */
function searchApprovals(prepare, query) {
  let rows
  try {
    rows = prepare(
      "SELECT a.harness, a.project, a.key, a.name, a.scheme, a.updated_at, a.created_at, a.plan, a.provenance, a.names," +
        " snippet(approvals_fts, 0, '[', ']', '…', 12) AS snippet" +
        " FROM approvals_fts f JOIN approvals a ON a.rowid = f.rowid" +
        " WHERE approvals_fts MATCH ? ORDER BY rank",
    ).all(query)
  } catch {
    return []
  }
  return rows.map((row) => ({
    harness: row.harness,
    project: row.project,
    key: row.key,
    name: row.name,
    scheme: row.scheme,
    updatedAt: row.updated_at,
    createdAt: row.created_at,
    plan: row.plan,
    provenance: row.provenance,
    names: namesOf(row.names),
    snippet: row.snippet,
  }))
}
/**
 * Reads every approval row in one project scope, `updated_at` order.
 * Serves the plan store's per-project surfaces.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {string} harness The harness value.
 * @param {string} project The project scope.
 * @returns {Array<Record<string, unknown>>} The project's rows.
 */
function approvalsForProject(prepare, harness, project) {
  return prepare(
    "SELECT harness, project, key, name, scheme, updated_at, created_at, plan, provenance, names FROM approvals" +
      " WHERE harness = ? AND project = ? ORDER BY updated_at, key",
  )
    .all(harness, project)
    .map((row) => ({
      harness: row.harness,
      project: row.project,
      key: row.key,
      name: row.name,
      scheme: row.scheme,
      updatedAt: row.updated_at,
      createdAt: row.created_at,
      plan: row.plan,
      provenance: row.provenance,
      names: namesOf(row.names),
    }))
}

/**
 * Reads every draft (recorded-but-unapproved) approval row across all
 * projects, `updated_at` order. Serves the plan store's draft reconciliation
 * surface (`plans --drafts`).
 * @param {Prepare} prepare The prepare-once cache.
 * @returns {Array<Record<string, unknown>>} The draft rows.
 */
function draftApprovals(prepare) {
  return prepare(
    "SELECT harness, project, key, name, scheme, updated_at, created_at, plan, provenance, names FROM approvals" +
      " WHERE scheme = 'draft' ORDER BY updated_at, key",
  )
    .all()
    .map((row) => ({
      harness: row.harness,
      project: row.project,
      key: row.key,
      name: row.name,
      scheme: row.scheme,
      updatedAt: row.updated_at,
      createdAt: row.created_at,
      plan: row.plan,
      provenance: row.provenance,
      names: namesOf(row.names),
    }))
}

/**
 * Reads every approval row across all harnesses and project scopes,
 * `updated_at` order. Serves the plan store's maintenance surface
 * (`plans-prune`), which selects across projects.
 * @param {Prepare} prepare The prepare-once cache.
 * @returns {Array<Record<string, unknown>>} Every approval row.
 */
function allApprovals(prepare) {
  return prepare(
    "SELECT harness, project, key, name, scheme, updated_at, created_at, plan, provenance, names FROM approvals" +
      " ORDER BY updated_at, key",
  )
    .all()
    .map((row) => ({
      harness: row.harness,
      project: row.project,
      key: row.key,
      name: row.name,
      scheme: row.scheme,
      updatedAt: row.updated_at,
      createdAt: row.created_at,
      plan: row.plan,
      provenance: row.provenance,
      names: namesOf(row.names),
    }))
}

/**
 * Upserts one user-level config row.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {Record<string, unknown>} row The config row (port shape).
 * @returns {void}
 */
function putConfigRow(prepare, row) {
  prepare(
    "INSERT INTO config (scope, key, value, layer, updated_at) VALUES (?, ?, ?, ?, ?)" +
      " ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value," +
      " layer = excluded.layer, updated_at = excluded.updated_at",
  ).run(row.scope, row.key, row.value, row.layer, row.updatedAt)
}

/**
 * Deletes one config row in a scope; a no-op when the row does not exist.
 * Serves the session-end maintenance step's stale-row prune.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {string} scope The config scope ('user').
 * @param {string} key The row key.
 * @returns {void}
 */
function deleteConfigRow(prepare, scope, key) {
  prepare("DELETE FROM config WHERE scope = ? AND key = ?").run(scope, key)
}

/**
 * Reads every config row in one scope, key order.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {string} scope The config scope ('user').
 * @returns {Array<Record<string, unknown>>} The matching rows.
 */
function configRows(prepare, scope) {
  return prepare(
    "SELECT scope, key, value, layer, updated_at FROM config WHERE scope = ? ORDER BY key",
  )
    .all(scope)
    .map(configFromRow)
}

/**
 * Upserts one meta row.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {string} key The meta key.
 * @param {string} value The meta value.
 * @returns {void}
 */
function setMeta(prepare, key, value) {
  prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?)" +
      " ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value)
}

/**
 * Reads one meta value, or null when absent.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {string} key The meta key.
 * @returns {string | null} The value, or null.
 */
function getMeta(prepare, key) {
  const row = preparedGet(prepare, "SELECT value FROM meta WHERE key = ?", [key])
  return row === undefined ? null : /** @type {{ value: string }} */ (row).value
}

/**
 * Persists one follow cursor, parsing the opaque token back to the row id
 * it renders.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {string} name The cursor name.
 * @param {string} harness The harness scope ('' for global follow).
 * @param {string} cursor The opaque cursor token to resume from.
 * @param {string} updatedAt The ISO persist timestamp.
 * @returns {void}
 */
function saveFollowCursor(prepare, name, harness, cursor, updatedAt) {
  prepare(
    "INSERT INTO follow_cursors (name, harness, last_id, updated_at) VALUES (?, ?, ?, ?)" +
      " ON CONFLICT(name, harness) DO UPDATE SET last_id = excluded.last_id," +
      " updated_at = excluded.updated_at",
  ).run(name, harness, parseCursor(cursor), updatedAt)
}

/**
 * Reads one follow cursor, or null when never saved.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {string} name The cursor name.
 * @param {string} harness The harness scope ('' for global follow).
 * @returns {Record<string, unknown> | null} The cursor row, or null.
 */
function getFollowCursor(prepare, name, harness) {
  const row = preparedGet(
    prepare,
    "SELECT name, harness, last_id, updated_at FROM follow_cursors WHERE name = ? AND harness = ?",
    [name, harness],
  )
  return row === undefined
    ? null
    : {
        name: row.name,
        harness: row.harness,
        cursor: `e:${row.last_id}`,
        updatedAt: row.updated_at,
      }
}

/**
 * Lists the distinct `(harness, family)` journal families.
 * @param {Prepare} prepare The prepare-once cache.
 * @returns {Array<Record<string, unknown>>} The family keys.
 */
function listFamilies(prepare) {
  return prepare("SELECT DISTINCT harness, family FROM entries ORDER BY harness, family")
    .all()
    .map((row) => ({ harness: row.harness, family: row.family }))
}

/**
 * Reads the follow batch after one cursor: entries beyond the cursor
 * (optionally harness-scoped), oldest first, with the cursor to persist.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {string | null} cursor The token to resume from; null reads from
 *     the beginning.
 * @param {{ harness?: string, limit?: number }} [options] The batch scope.
 * @returns {{ entries: Array<Record<string, unknown>>, nextCursor: string | null }}
 *     The batch and the token to persist: the last delivered entry's token,
 *     the input token when nothing was delivered, and null only when
 *     nothing was delivered and the input cursor was null.
 */
function entriesAfterCursor(prepare, cursor, options) {
  const conditions = []
  const params = []
  if (typeof cursor === "string") {
    conditions.push("id > ?")
    params.push(parseCursor(cursor))
  }
  if (options?.harness !== undefined) {
    conditions.push("harness = ?")
    params.push(options.harness)
  }
  const base = `SELECT ${ENTRY_COLUMNS} FROM entries${whereSql(conditions)} ORDER BY id`
  const { sql, params: all } = withLimit(base, options ?? {}, params)
  const entries = prepare(sql)
    .all(...all)
    .map(entryFromRow)
  const last = entries[entries.length - 1]
  return { entries, nextCursor: last === undefined ? (cursor ?? null) : last.cursor }
}

/**
 * Renders a search query as an FTS5 phrase: the trimmed text wrapped in
 * double quotes with embedded quotes doubled. Punctuation and operator
 * characters in the query (marker shapes like `GATE: PASS`, `tests=3`) then
 * match as text instead of parsing as FTS5 query syntax, which would throw.
 * @param {string} query The raw search text.
 * @returns {string} The quoted FTS5 phrase.
 */
function matchPhrase(query) {
  return `"${query.trim().replace(/"/g, '""')}"`
}

/**
 * Searches entries through the FTS index: tokenized phrase match on the
 * indexed payload text, joined back to the source rows, with the shared
 * filters.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {string} query The raw search text.
 * @param {Record<string, unknown>} [filter] The port entry filter.
 * @returns {Array<Record<string, unknown>>} The matching rows.
 */
function searchByIndex(prepare, query, filter) {
  const { where, params } = rowWhere(filter)
  const base =
    `SELECT ${ENTRY_COLUMNS} FROM entries JOIN entries_fts ON entries_fts.rowid = entries.id` +
    ` WHERE entries_fts MATCH ?${where.length > 0 ? ` AND ${where.join(" AND ")}` : ""}` +
    " ORDER BY entries.id"
  const { sql, params: all } = withLimit(base, filter, [matchPhrase(query), ...params])
  return prepare(sql)
    .all(...all)
    .map(entryFromRow)
}

/**
 * Searches entries by sequential scan, the documented degradation when the
 * FTS capability is absent: a case-insensitive substring match over the
 * same stored payload text, returning the same row shape (the match
 * semantics are substring, not tokenized).
 * @param {Prepare} prepare The prepare-once cache.
 * @param {string} query The raw search text.
 * @param {Record<string, unknown>} [filter] The port entry filter.
 * @returns {Array<Record<string, unknown>>} The matching rows.
 */
function searchByScan(prepare, query, filter) {
  const { where, params } = rowWhere(filter)
  const base =
    `SELECT ${ENTRY_COLUMNS} FROM entries${whereSql(where)}` +
    `${where.length > 0 ? " AND" : " WHERE"} payload LIKE ? ESCAPE '\\' ORDER BY id`
  const { sql, params: all } = withLimit(base, filter, [...params, likePattern(query)])
  return prepare(sql)
    .all(...all)
    .map(entryFromRow)
}

/**
 * Searches journal entries, the port's one search operation. Uses the FTS
 * index when the capability probe passed; otherwise, or when a query still
 * cannot be parsed as a phrase (e.g. an unbalanced quote), degrades to the
 * documented sequential scan over the same column with the same row shape.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {boolean} fullTextSearch The probed FTS capability.
 * @param {string} query The raw search text.
 * @param {Record<string, unknown>} [filter] The port entry filter.
 * @returns {Array<Record<string, unknown>>} The matching rows.
 */
function searchText(prepare, fullTextSearch, query, filter) {
  if (query.trim() === "") return []
  if (!fullTextSearch) return searchByScan(prepare, query, filter)
  try {
    return searchByIndex(prepare, query, filter)
  } catch {
    return searchByScan(prepare, query, filter)
  }
}

/**
 * The port's single-row write members over one prepare-once cache.
 * @param {Prepare} prepare The prepare-once cache.
 * @returns {Record<string, (...args: unknown[]) => unknown>} The write
 *     member implementations, bound to the cache.
 */
function writeMembers(prepare) {
  return {
    appendTrace: (row) => appendTrace(prepare, row),
    recordAnchor: (ref) => recordAnchor(prepare, ref),
    recordEvidence: (bundle) => recordEvidence(prepare, bundle),
    markEvidenceRecorded: (harness, sessionID, bundleID, recordedAt) =>
      markEvidenceRecorded(prepare, harness, sessionID, bundleID, recordedAt),
    upsertApproval: (row) => upsertApproval(prepare, row),
    deleteApproval: (harness, project, key) => deleteApproval(prepare, harness, project, key),
    putConfigRow: (row) => putConfigRow(prepare, row),
    deleteConfigRow: (scope, key) => deleteConfigRow(prepare, scope, key),
    setMeta: (key, value) => setMeta(prepare, key, value),
    saveFollowCursor: (name, harness, cursor, updatedAt) =>
      saveFollowCursor(prepare, name, harness, cursor, updatedAt),
  }
}

/**
 * The port's read members over one prepare-once cache.
 * @param {Prepare} prepare The prepare-once cache.
 * @param {boolean} fullTextSearch The probed FTS capability.
 * @returns {Record<string, (...args: unknown[]) => unknown>} The read
 *     member implementations, bound to the cache.
 */
function readMembers(prepare, fullTextSearch) {
  return {
    readEntries: (filter) => readEntries(prepare, filter),
    countEntries: (filter) => countEntries(prepare, filter),
    readTrace: (filter) => readTrace(prepare, filter),
    listFamilies: () => listFamilies(prepare),
    entriesAfterCursor: (cursor, options) => entriesAfterCursor(prepare, cursor, options),
    searchText: (query, filter) => searchText(prepare, fullTextSearch, query, filter),
    anchorsForVerify: () => anchorsForVerify(prepare),
    evidenceBundles: (filter) => evidenceBundles(prepare, filter),
    getApproval: (harness, project, key) => getApproval(prepare, harness, project, key),
    searchApprovals: (query) => searchApprovals(prepare, query),
    approvalsForProject: (harness, project) => approvalsForProject(prepare, harness, project),
    draftApprovals: () => draftApprovals(prepare),
    allApprovals: () => allApprovals(prepare),
    configRows: (scope) => configRows(prepare, scope),
    getMeta: (key) => getMeta(prepare, key),
    getFollowCursor: (name, harness) => getFollowCursor(prepare, name, harness),
  }
}

/**
 * Creates the storage port implementation over one open handle.
 * @param {DatabaseSync} db The open database handle (pragmas and DDL
 *     already applied by `db.ts`).
 * @param {{ fullTextSearch?: boolean }} [options] The probed FTS capability;
 *     when omitted, the adapter probes the handle itself.
 * @returns {import("./store.ts").JournalStore} The port implementation.
 */
export function createDbStore(db, options) {
  const prepare = prepareCache(db)
  const fullTextSearch = options?.fullTextSearch ?? probeFts(db)
  /** @type {import("./store.ts").WriteTx} */
  const txView = {
    readChainHead: (harness, family) => readChainHead(prepare, harness, family),
    insertEntry: (row) => insertEntry(prepare, row),
    writeChainHead: (head) => writeChainHead(prepare, head),
    readEntries: (filter) => readEntries(prepare, filter),
    stampTrustRoot: (harness, family) => stampTrustRoot(prepare, harness, family),
    deleteEntriesThrough: (harness, family, through) =>
      deleteEntriesThrough(prepare, harness, family, through),
    recordEvidence: (bundle) => recordEvidence(prepare, bundle),
    markEvidenceRecorded: (harness, sessionID, bundleID, recordedAt) =>
      markEvidenceRecorded(prepare, harness, sessionID, bundleID, recordedAt),
    getMeta: (key) => getMeta(prepare, key),
    setMeta: (key, value) => setMeta(prepare, key, value),
    upsertApproval: (row) => upsertApproval(prepare, row),
    deleteApproval: (harness, project, key) => deleteApproval(prepare, harness, project, key),
  }
  return {
    capabilities: { fullTextSearch },
    withImmediateWrite: (fn) => runImmediateWrite(db, txView, fn),
    ...writeMembers(prepare),
    ...readMembers(prepare, fullTextSearch),
  }
}
