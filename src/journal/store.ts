/**
 * @fileoverview The storage port: the narrow interface every persistence
 * consumer depends on instead of the SQLite implementation. Types only:
 * no runtime code and no engine knowledge. The one implementation is
 * `src/journal/db-store.mjs`, written over the handle `src/journal/db.ts`
 * opens; a second database engine would be a second adapter file, invisible
 * to consumers. A new operation joins this port only when a consumer needs
 * it: there is deliberately no `appendEntry` convenience (the chained append
 * is composed inside `withImmediateWrite` by the journaler, so a second
 * append path cannot appear).
 */

/** Runtime capabilities probed once at open; only the search surface reads
 * these; enforcement and replay never branch on them. */
export interface StoreCapabilities {
  /** Whether the engine's full-text search index is available. When false,
   * `searchText` degrades to a sequential scan with the same row shape. */
  fullTextSearch: boolean
}

/** Filter for entry reads. Unset fields constrain nothing; `since`/`until`
 * bound the ISO `ts` lexicographically; `limit` caps the result;
 * `tailPerFamily` keeps only the last N rows per `(harness, family)`;
 * `newest` flips which end `limit` truncates from (the newest matching rows
 * instead of the oldest, still returned in ascending id order);
 * `afterSequence` keeps only rows whose per-family chain sequence is
 * strictly greater than the given cursor, oldest first (the suffix read a
 * replay cursor resumes from). */
export interface EntryFilter {
  harness?: string
  family?: string
  sessionID?: string
  type?: string
  since?: string
  until?: string
  limit?: number
  tailPerFamily?: number
  newest?: boolean
  afterSequence?: number
}

/** A new entry row to insert. `payload` is the canonical JSON of the row's
 * data fields (the exact chain input), and `hash` covers
 * `{ prevHash, ts, payload }` over that string. `trustRoot` stamps the
 * provenance boundary (the trust-root marker): only the migration and the
 * retention cut set it; the journaler never does. */
export interface NewEntry {
  harness: string
  family: string
  ts: string
  type: string
  sessionID?: string | null
  payload: string
  prevHash: string
  hash: string
  trustRoot?: boolean
}

/** One stored entry row. `payload` is the canonical JSON string as stored
 * (parsing it is a consumer concern); `cursor` is the opaque monotonic
 * token the adapter renders: never a rowid or an integer in consumer code.
 * `trustRoot` carries the trust-root marker back to the verify fold. */
export interface EntryRow {
  harness: string
  family: string
  seq: number
  ts: string
  type: string
  sessionID: string | null
  payload: string
  prevHash: string
  hash: string
  trustRoot: boolean
  cursor: string
}

/** The result of one insert: the allocated per-family sequence number and
 * the opaque cursor token of the new row. */
export interface InsertedEntry {
  seq: number
  cursor: string
}

/** The per-`(harness, family)` chain head. `epochLeaves` holds the open
 * epoch's data-row hashes (oldest first). */
export interface ChainHead {
  harness: string
  family: string
  seq: number
  headHash: string
  epochIndex: number
  epochLeaves: string[]
  updatedAt: string
}

/** One trace event row (unchained diagnostics, separate from `entries`). */
export interface TraceRow {
  harness: string
  ts: string
  agent: string
  event: string
  detail: string
  sessionID?: string | null
}

/** One stored trace row as read back. */
export interface TraceEventRow {
  harness: string
  ts: string
  agent: string
  event: string
  detail: string
  sessionID: string | null
}

/** Filter for trace reads; unset fields constrain nothing. */
export interface TraceFilter {
  harness?: string
  sessionID?: string
  since?: string
  until?: string
  limit?: number
}

/** One published anchor reference. The `(harness, source, epoch, sink)` key
 * is the dedup identity: re-recording the same ref is a no-op. */
export interface AnchorRow {
  harness: string
  source: string
  epoch: number
  sink: string
  root: string
  head: string
  ts: string
}

/** One evidence bundle row. `bundleID` is content-addressed, so re-recording
 * the same bundle is a no-op; `doc` is the canonical JSON bundle. */
export interface EvidenceRow {
  harness: string
  sessionID: string
  bundleID: string
  createdAt: string
  recordedAt?: string | null
  doc: string
}

/** One stored evidence bundle as read back. */
export interface EvidenceBundleRow {
  harness: string
  sessionID: string
  bundleID: string
  createdAt: string
  recordedAt: string | null
  doc: string
}

/** Filter for evidence reads. */
export interface EvidenceFilter {
  harness?: string
  sessionID?: string
}

/** One durable approved-plan record. `project` is the record's project
 * scope (part of the identity: the legacy sidecar keys a record per
 * `(project, plan)`, so the same content key under two projects is two
 * records). `name` is the plan name; `scheme` is `"spec"` for a
 * spec-region-keyed record, `"draft"` for a recorded-but-unapproved plan,
 * or null for the legacy whole-file scheme or an unknown scheme. `plan` is
 * the plan's text (null on rows written before the plan store existed,
 * until the plan is re-recorded); `createdAt` is the row's first-insert
 * time, absent from updates. `provenance` is who approved the plan
 * (`"human"` or `"reviewer"`), null on draft rows and rows written before
 * the column existed; informational only (the gate reads `scheme`).
 * `names` is the row's prior-name history: the names the row carried
 * before a same-content re-record renamed it (the current name excluded,
 * deduplicated); empty on rows never renamed. */
export interface ApprovalRow {
  harness: string
  project: string
  key: string
  name: string
  scheme: string | null
  updatedAt: string
  createdAt: string
  plan: string | null
  provenance: string | null
  names: string[]
}
/** One FTS search hit over the approvals table: the row plus the matched
 * snippet (`[`/`]` around terms, `…` at the window edges). */
export type ApprovalSearchHit = ApprovalRow & { snippet: string }

/** One user-level config row. `value` is the JSON scalar/object for the key
 * and `layer` records provenance ('migrated' or 'db'). */
export interface ConfigRow {
  scope: string
  key: string
  value: string
  layer: string
  updatedAt: string
}

/** One persisted follow cursor. `cursor` is the opaque token to resume from. */
export interface FollowCursorRow {
  name: string
  harness: string
  cursor: string
  updatedAt: string
}

/** A distinct `(harness, family)` journal family. */
export interface FamilyKey {
  harness: string
  family: string
}

/** One follow batch: the delivered entries and the cursor to persist for
 * at-least-once resume. `nextCursor` is the last delivered entry's token;
 * when nothing was delivered it is the input cursor, and it is null only
 * when nothing was delivered and the input cursor was null (nothing
 * matches yet, e.g. before the first entry or a filter matching nothing).
 * Persist a non-null `nextCursor` only after the batch is handed off; a
 * null result means the previous cursor (or a null start) stays current. */
export interface CursorPage {
  entries: EntryRow[]
  nextCursor: string | null
}

/** The transaction-scoped view handed to a `withImmediateWrite` unit: the
 * chain primitives plus entry reads, so a decision that reads then writes
 * stays inside one serialized unit. */
export interface WriteTx {
  readChainHead(harness: string, family: string): ChainHead | null
  insertEntry(row: NewEntry): InsertedEntry
  writeChainHead(head: ChainHead): void
  readEntries(filter?: EntryFilter): EntryRow[]
  /** Stamps the trust-root marker on the family's oldest surviving row
   * (its lowest id). The retention cut stamps after its prefix delete, so
   * the survivor's stored `prev_hash` keeps naming the deleted predecessor
   * while the fold waives continuity there. */
  stampTrustRoot(harness: string, family: string): void
  /** Deletes the family's expired prefix: every entry up to and including
   * the boundary cursor `through` (the opaque token `insertEntry` returned).
   * The cut computes the boundary outside the port; the port owns only the
   * prefix delete. Two constraints the cut must honor: the boundary must
   * leave a survivor (a delete that would empty the family is rejected:
   * the cut could not re-stamp an oldest survivor, and the family's next
   * append would chain from the surviving head as an unstamped row that
   * verify permanently rejects), and the delete can remove a stamped
   * trust-root row, so the cut must re-stamp the oldest survivor
   * afterwards (`stampTrustRoot`) in the same write unit. */
  deleteEntriesThrough(harness: string, family: string, through: string): void
  /** Records one evidence bundle inside the caller's write unit: the same
   * insert the standalone `recordEvidence` member runs (the content-addressed
   * `(harness, session, bundle_id)` key makes a re-record a no-op). The
   * evidence writer composes this with `markEvidenceRecorded` so a bundle's
   * insert and its record stamp commit in one unit. */
  recordEvidence(bundle: EvidenceRow): void
  /** Stamps the record time on one evidence bundle inside the caller's write
   * unit: the same update the standalone `markEvidenceRecorded` member runs. */
  markEvidenceRecorded(
    harness: string,
    sessionID: string,
    bundleID: string,
    recordedAt: string,
  ): void
  /** Reads one `meta` row inside the caller's write unit (null when
   * absent): the same read the standalone `getMeta` member runs, scoped so
   * a read-decide-write over a meta value stays inside one serialized
   * unit. */
  getMeta(key: string): string | null
  /** Upserts one `meta` row inside the caller's write unit: the same write
   * the standalone `setMeta` member runs. */
  setMeta(key: string, value: string): void
  /** Upserts one approval row inside the caller's write unit: the same
   * insert the standalone `upsertApproval` member runs, so a plan row's
   * supersede (delete the old rows, then upsert) commits in one unit. */
  upsertApproval(row: ApprovalRow): void
  /** Deletes one approval row inside the caller's write unit: the same
   * delete the standalone `deleteApproval` member runs. */
  deleteApproval(harness: string, project: string, key: string): void
}

/** The storage port. Every persistence consumer depends on this type only;
 * nothing above `db.ts` sees the raw engine handle. */
export interface JournalStore {
  readonly capabilities: StoreCapabilities
  /** Runs `fn(tx)` in one serialized write unit (SQLite renders it as
   * `BEGIN IMMEDIATE`): the chain-head read-modify-write stays atomic.
   * Rolls back and rethrows when `fn` throws. */
  withImmediateWrite<T>(fn: (tx: WriteTx) => T): T

  // Single-row writes; each is its own serialized unit.
  appendTrace(row: TraceRow): void
  recordAnchor(ref: AnchorRow): void
  recordEvidence(bundle: EvidenceRow): void
  markEvidenceRecorded(
    harness: string,
    sessionID: string,
    bundleID: string,
    recordedAt: string,
  ): void
  upsertApproval(row: ApprovalRow): void
  deleteApproval(harness: string, project: string, key: string): void
  /**
   * Full-text search over the approvals table's plan text (the
   * `approvals_fts` index). Rows whose `plan` is null are never hits.
   * @param query The FTS5 MATCH query.
   * @returns The matching rows with snippets, ordered by rank.
   */
  searchApprovals(query: string): ApprovalSearchHit[]
  /**
   * Reads every approval row in one project scope, `updated_at` order.
   * Serves the plan store's per-project surfaces (active plan, plan text by
   * name, signature).
   * @param harness The harness value.
   * @param project The project scope.
   * @returns The project's rows (empty when none).
   */
  approvalsForProject(harness: string, project: string): ApprovalRow[]
  /**
   * Reads every approval row across all harnesses and project scopes,
   * `updated_at` order. Serves the plan store's maintenance surface
   * (`plans-prune`), which selects across projects.
   * @returns Every approval row (empty when none).
   */
  allApprovals(): ApprovalRow[]
  putConfigRow(row: ConfigRow): void
  /**
   * Deletes one config row in a scope. Serves the session-end maintenance
   * step's stale-row prune; a no-op when the row does not exist.
   * @param scope The config scope.
   * @param key The row key.
   */
  deleteConfigRow(scope: string, key: string): void
  setMeta(key: string, value: string): void
  saveFollowCursor(name: string, harness: string, cursor: string, updatedAt: string): void

  // Reads.
  readEntries(filter?: EntryFilter): EntryRow[]
  countEntries(filter?: EntryFilter): number
  readTrace(filter?: TraceFilter): TraceEventRow[]
  listFamilies(): FamilyKey[]
  entriesAfterCursor(
    cursor: string | null,
    options?: { harness?: string; limit?: number },
  ): CursorPage
  searchText(query: string, filter?: EntryFilter): EntryRow[]
  anchorsForVerify(): AnchorRow[]
  evidenceBundles(filter?: EvidenceFilter): EvidenceBundleRow[]
  getApproval(harness: string, project: string, key: string): ApprovalRow | null
  configRows(scope: string): ConfigRow[]
  getMeta(key: string): string | null
  getFollowCursor(name: string, harness: string): FollowCursorRow | null
}
