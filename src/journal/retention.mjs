/**
 * Journal retention: the maintenance step applying the configured
 * `journal.retention.maxRows` / `maxAgeDays` bounds per `(harness, family)`.
 * Both bounds default to `0` (unbounded), which makes the step a no-op.
 *
 * A cut is a prefix delete: the step computes the boundary cursor (from the
 * row count, the age cutoff, or the more aggressive of the two), clamps it
 * for the approval/evidence carve-out, then deletes the expired prefix
 * through the port's `WriteTx.deleteEntriesThrough` and re-stamps the
 * trust-root marker on the oldest survivor through
 * `WriteTx.stampTrustRoot` in the same serialized write unit.
 *
 * The carve-out keeps rows that durable approval and
 * evidence state still references: a row inside the cut window is referenced
 * when it is a journaled evidence row other than the emitter's `event:"emit"`
 * emit row, a journaled plan approval (`type:"plan"` with
 * `result:"APPROVE"`), or a gate/verdict row an evidence bundle cites (the
 * bundle document's `journal.head` names the truncated sha256 of the cited
 * row's chain hash). An emit row is deliberately not protected: it is
 * replay-inert (the replay fold reads only `event:"observed"` evidence
 * rows), and the freshness signal needs only an emit row at or after the
 * dirty stamp, which re-running the prescribed emit re-appends. The boundary clamps to
 * before the oldest referenced row in the window; rows behind the clamp
 * survive until a later cut finds them unreferenced. The delete decision
 * re-reads the citations inside the cut's write unit (where the write lock
 * serializes against concurrent appends), so a bundle journaled between
 * the plan-time snapshot and the delete cannot lose its cited row.
 *
 * The family's newest committed `chain-epoch` row is referenced too: a cut
 * on a path with no anchor sinks (the CLI) must not delete the epoch row
 * whose ref the bound anchors vouch for, because with no committed epoch
 * row left the verify fold reports every anchored index as a positive
 * mismatch. Older epoch rows stay deletable: their anchored indexes sit
 * below the family's lowest retained epoch, which verify treats as a
 * pruned prefix.
 *
 * A citation removed between the plan and the apply relaxes the clamp only
 * to the plan's boundary: the cut then deletes through the plan's clamped
 * boundary, a conservative under-delete relative to the raw bound (never
 * an over-delete).
 *
 * Epoch handling: a caller that can anchor the closed epoch's ref (the
 * session-end sequence, which injects the shared epoch-close primitive and
 * queues the ref into the journaler's fan-out) has the cut close the open
 * epoch inside the cut's write unit. A caller with no anchor sinks (the
 * CLI) passes no closer: an epoch closed on a path that cannot publish its
 * ref would fold verify red forever, so the CLI cut deletes and stamps but
 * leaves the open epoch for the plugin's next anchor run to close and
 * publish.
 *
 * Plain JS with JSDoc types (the `schema.mjs`/`db-store.mjs` pattern): the
 * inline CLI subcommand runs under plain node without type stripping, so
 * the shared cut logic cannot sit in a `.ts` module. Fail-open by contract:
 * the session-end caller journals internal errors and never throws from the
 * hook path.
 */

import { createHash } from "node:crypto"

/** The evidence document's journal-head citation shape (`sha256:` plus 12
 * hex chars; the same shape the evidence artifact contract pins). */
const HEAD_SHAPE = /^sha256:([0-9a-f]{12})$/

/** One family's retention cut plan (and, after an apply, its outcome). */
export class FamilyCut {
  /**
   * @param {string} harness The harness data key.
   * @param {string} family The family key.
   * @param {string | null} rawBoundary The boundary cursor before the
   *     carve-out clamp (null when no count/age cut applies).
   * @param {string | null} boundary The final boundary cursor after the
   *     clamp (null when nothing would be deleted).
   * @param {string | null} clampCursor The oldest referenced row's cursor
   *     that clamped the boundary (null when the cut is unclamped).
   * @param {number} wouldDelete Rows the final boundary deletes.
   * @param {number} survivors Rows the family keeps after the cut.
   */
  constructor(harness, family, rawBoundary, boundary, clampCursor, wouldDelete, survivors) {
    this.harness = harness
    this.family = family
    this.rawBoundary = rawBoundary
    this.boundary = boundary
    this.clampCursor = clampCursor
    this.wouldDelete = wouldDelete
    this.survivors = survivors
    /** Rows actually deleted (0 for a dry run). */
    this.deleted = 0
    /** Whether the cut closed the family's open epoch. */
    this.closedEpoch = false
  }
}

/**
 * Extracts the journal-head citations from one evidence bundle document:
 * the 12-hex truncated sha256 values its `journal.head` fields carry.
 * @param {unknown} doc The parsed bundle document.
 * @param {Set<string>} into The citation set to add to.
 * @returns {void}
 */
function collectHeadCitations(doc, into) {
  if (doc === null || typeof doc !== "object") return
  const head = /** @type {{ journal?: { head?: unknown } }} */ (doc).journal?.head
  if (typeof head !== "string") return
  const match = HEAD_SHAPE.exec(head)
  if (match !== null) into.add(match[1])
}

/**
 * Builds the set of journal-head citations every evidence bundle of one
 * harness carries: the truncated sha256 values that identify the gate and
 * verdict rows the bundles cite. Fail-open: an unparseable document
 * contributes nothing.
 * @param {import("./store.ts").JournalStore} store The storage port.
 * @param {string} harness The harness data key.
 * @returns {Set<string>} The cited 12-hex head digests.
 */
export function citedHeads(store, harness) {
  const citations = new Set()
  for (const bundle of store.evidenceBundles({ harness })) {
    try {
      collectHeadCitations(JSON.parse(bundle.doc), citations)
    } catch {
      // An unparseable bundle document cites nothing.
    }
  }
  return citations
}

/**
 * Computes the truncated sha256 digest a bundle's `journal.head` carries
 * for one entry row's chain hash.
 * @param {string} hash The row's chain hash.
 * @returns {string} The 12-hex digest.
 */
function headDigest(hash) {
  return createHash("sha256").update(hash).digest("hex").slice(0, 12)
}

/**
 * Parses one entry row's payload into an object, or null when the payload
 * does not parse to one (unparseable, a literal, an array).
 * @param {import("./store.ts").EntryRow} row The row to read.
 * @returns {Record<string, unknown> | null} The payload object, or null.
 */
function payloadObject(row) {
  try {
    const payload = JSON.parse(row.payload)
    return payload !== null && typeof payload === "object" ? payload : null
  } catch {
    return null
  }
}

/**
 * Decides whether one entry row inside a cut window is referenced by
 * durable approval/evidence state and must survive the cut (the
 * approval/evidence carve-out). See the module doc comment for the reference rule.
 * @param {import("./store.ts").EntryRow} row The candidate row.
 * @param {Set<string>} citations The harness's cited head digests.
 * @returns {boolean} True when the row is referenced.
 */
export function rowIsReferenced(row, citations) {
  if (row.type === "evidence") return payloadObject(row)?.event !== "emit"
  if (row.type === "plan") {
    return payloadObject(row)?.result === "APPROVE"
  }
  if (row.type === "gate" || row.type === "verdict") return citations.has(headDigest(row.hash))
  return false
}

/**
 * Computes one family's cut plan: the raw count/age boundary, the
 * carve-out clamp, and the final boundary. Pure read; writes nothing.
 * @param {import("./store.ts").JournalStore} store The storage port.
 * @param {string} harness The harness data key.
 * @param {string} family The family key.
 * @param {{ maxRows: number, maxAgeDays: number }} bounds The configured
 *     retention bounds (0 = unbounded).
 * @param {Set<string>} citations The harness's cited head digests.
 * @param {number} nowMs The current wall clock (age cutoff base).
 * @returns {FamilyCut | null} The cut plan, or null when nothing would be
 *     deleted.
 */
export function planFamilyCut(store, harness, family, bounds, citations, nowMs) {
  const rows = store.readEntries({ harness, family })
  const count = rows.length
  if (count < 2) return null // a cut must leave a survivor
  const rawIndex = rawBoundaryIndex(rows, bounds, nowMs)
  if (rawIndex === null) return null
  const clampIndex = survivalClampIndex(rows, rawIndex, citations)
  const finalIndex = clampIndex === null ? rawIndex : clampIndex - 1
  if (finalIndex < 0) return null // the oldest referenced row is the family's first
  // rawIndex and finalIndex are family indexes below the row count, so the
  // rows exist (rawIndex is at most count - 2).
  return new FamilyCut(
    harness,
    family,
    rows[rawIndex].cursor,
    rows[finalIndex].cursor,
    clampIndex === null ? null : rows[clampIndex].cursor,
    finalIndex + 1,
    count - finalIndex - 1,
  )
}

/**
 * Computes the raw boundary index (the 0-based position of the last row to
 * delete) from the count and age bounds: whichever cut reaches further
 * into the family. The result never targets the family's last row (a cut
 * must leave a survivor).
 * @param {ReadonlyArray<import("./store.ts").EntryRow>} rows The family's
 *     rows, oldest first.
 * @param {{ maxRows: number, maxAgeDays: number }} bounds The bounds.
 * @param {number} nowMs The current wall clock.
 * @returns {number | null} The raw boundary index, or null when no bound
 *     cuts anything.
 */
function rawBoundaryIndex(rows, bounds, nowMs) {
  const count = rows.length
  const candidates = []
  if (bounds.maxRows > 0 && count > bounds.maxRows) candidates.push(count - bounds.maxRows - 1)
  if (bounds.maxAgeDays > 0) {
    const cutoff = new Date(nowMs - bounds.maxAgeDays * 86_400_000).toISOString()
    let lastExpired = -1
    for (let i = 0; i < count; i++) {
      if (rows[i].ts < cutoff) lastExpired = i
    }
    if (lastExpired >= 0) candidates.push(lastExpired)
  }
  if (candidates.length === 0) return null
  // A cut must leave a survivor, so never target the last row.
  return Math.min(Math.max(...candidates), count - 2)
}

/**
 * Finds the family's newest committed `chain-epoch` row's cursor (the last
 * such row, rows being oldest-first), or null when the family has none.
 * @param {ReadonlyArray<import("./store.ts").EntryRow>} rows The family's
 *     rows, oldest first.
 * @returns {string | null} The newest epoch row's cursor, or null.
 */
function newestEpochCursor(rows) {
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].type === "chain-epoch") return rows[i].cursor
  }
  return null
}
/**
 * Reads one `cc-snapshot` row's replay cursor: the family chain sequence its
 * serialized state folded through. Returns null when the payload is not a
 * snapshot header shaped the way the replay-cursor load seeds from (a
 * positive integer cursor beside a serialized state).
 * @param {import("./store.ts").EntryRow} row The candidate row.
 * @returns {number | null} The replay cursor, or null.
 */
function snapshotReplayCursor(row) {
  const snapshot = payloadObject(row)?.snapshot
  if (snapshot === null || typeof snapshot !== "object") return null
  const cursor = snapshot.replayCursor
  if (typeof cursor !== "number" || !Number.isInteger(cursor) || cursor <= 0) return null
  return typeof snapshot.state === "string" ? cursor : null
}
/**
 * Finds the oldest row a replay cursor protects: the rows the family's
 * newest `cc-snapshot` state has not folded yet (sequence above its replay
 * cursor, the snapshot row itself included) must survive a cut, or the next
 * load seeds from that snapshot and silently misses the pruned rows' effects.
 * The newest snapshot row decides (an older snapshot never seeds the
 * replay-cursor load); a family with no usable snapshot clamps nothing, the
 * same rule the load's full-family-fold fallback follows.
 * @param {ReadonlyArray<import("./store.ts").EntryRow>} rows The family's
 *     rows, oldest first.
 * @returns {number | null} The oldest protected row's index, or null.
 */
function replayCursorClampIndex(rows) {
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].type !== "cc-snapshot") continue
    const cursor = snapshotReplayCursor(rows[i])
    if (cursor === null) return null
    for (let j = 0; j < rows.length; j++) {
      if (rows[j].seq > cursor) return j
    }
    return null
  }
  return null
}

/**
 * Finds the oldest referenced row inside a cut window: a row the
 * approval/evidence carve-out names (see {@link rowIsReferenced}) or the
 * family's newest committed `chain-epoch` row (deleting it would leave the
 * family with no committed epoch row, folding verify red on every anchored
 * index; see the module doc comment).
 * @param {ReadonlyArray<import("./store.ts").EntryRow>} rows The family's
 *     rows, oldest first.
 * @param {number} endIndex The window's last index (inclusive).
 * @param {Set<string>} citations The harness's cited head digests.
 * @param {string | null} newestEpoch The family's newest committed
 *     chain-epoch cursor.
 * @returns {number | null} The oldest referenced row's index, or null when
 *     the window holds none.
 */
function firstReferencedIndex(rows, endIndex, citations, newestEpoch) {
  for (let i = 0; i <= endIndex; i++) {
    if (rowIsReferenced(rows[i], citations) || rows[i].cursor === newestEpoch) return i
  }
  return null
}
/**
 * Finds the oldest row inside a cut window that must survive: a row the
 * approval/evidence carve-out names, the family's newest committed
 * `chain-epoch` row (see {@link firstReferencedIndex}), or a row the
 * claude-code replay cursor protects (see {@link replayCursorClampIndex}).
 * @param {ReadonlyArray<import("./store.ts").EntryRow>} rows The family's
 *     rows, oldest first.
 * @param {number} endIndex The window's last index (inclusive).
 * @param {Set<string>} citations The harness's cited head digests.
 * @returns {number | null} The oldest protected row's index inside the
 *     window, or null when the window holds none.
 */
function survivalClampIndex(rows, endIndex, citations) {
  const referenced = firstReferencedIndex(rows, endIndex, citations, newestEpochCursor(rows))
  const replay = replayCursorClampIndex(rows)
  const replayInWindow = replay !== null && replay <= endIndex ? replay : null
  if (referenced === null) return replayInWindow
  if (replayInWindow === null) return referenced
  return Math.min(referenced, replayInWindow)
}

/**
 * Computes the cut plans for every family of one harness. Pure read; the
 * dry-run surface reports these without deleting.
 * @param {import("./store.ts").JournalStore} store The storage port.
 * @param {string} harness The harness data key.
 * @param {{ maxRows: number, maxAgeDays: number }} bounds The bounds.
 * @param {{ nowMs?: number }} [options] The wall clock override (tests).
 * @returns {FamilyCut[]} One plan per family with a cut, oldest family
 *     first.
 */
export function planRetention(store, harness, bounds, options = {}) {
  if (bounds.maxRows <= 0 && bounds.maxAgeDays <= 0) return []
  const nowMs = options.nowMs ?? Date.now()
  const citations = citedHeads(store, harness)
  const plans = []
  for (const key of store.listFamilies()) {
    if (key.harness !== harness) continue
    const plan = planFamilyCut(store, harness, key.family, bounds, citations, nowMs)
    if (plan !== null) plans.push(plan)
  }
  return plans
}

/**
 * Re-checks the carve-out inside the cut's write unit: the citation set is
 * re-read from the evidence bundles under the same write lock the delete
 * runs in, so a bundle journaled between the plan-time snapshot and the
 * write cannot lose its cited row. Returns null when nothing can be
 * deleted: the plan's boundary row is already gone (a concurrent cut won
 * the race) or the re-read citations reference the family's first row.
 * @param {import("./store.ts").WriteTx} tx The write unit's transaction
 *     view.
 * @param {import("./store.ts").JournalStore} store The storage port (its
 *     evidence-bundle read shares the write unit's connection, so it sees
 *     the serialized state).
 * @param {FamilyCut} plan The cut plan.
 * @returns {{ boundary: string, deleted: number, survivors: number } | null}
 *     The re-clamped boundary with the actual deletion counts, or null
 *     when nothing can be deleted.
 */
function reclampedCut(tx, store, plan) {
  const citations = citedHeads(store, plan.harness)
  const rows = tx.readEntries({ harness: plan.harness, family: plan.family })
  const boundaryIndex = rows.findIndex((row) => row.cursor === plan.boundary)
  if (boundaryIndex < 0) return null
  const clampIndex = survivalClampIndex(rows, boundaryIndex, citations)
  if (clampIndex === 0) return null // the oldest referenced row is the family's first
  const boundary = clampIndex === null ? plan.boundary : rows[clampIndex - 1].cursor
  const deleted = clampIndex === null ? boundaryIndex + 1 : clampIndex
  return { boundary, deleted, survivors: rows.length - deleted }
}

/**
 * Closes the family's open epoch inside the cut's write unit: the injected
 * epoch-close primitive appends the chained `chain-epoch` row and advances
 * the chain head. A family with no open epoch rows (no head, or the open
 * epoch holds no leaves) closes nothing.
 * @param {import("./store.ts").WriteTx} tx The write unit's transaction
 *     view.
 * @param {FamilyCut} plan The cut plan (names the harness and family).
 * @param {((tx: import("./store.ts").WriteTx, harness: string, family: string, open: { seq: number, headHash: string, epochIndex: number, epochLeaves: readonly string[] }) => { ref: unknown, state: { seq: number, headHash: string, epochIndex: number, epochLeaves: string[] } })} closeEpoch
 *     The shared epoch-close primitive.
 * @param {string} ts The timestamp stamped on the epoch close.
 * @returns {unknown | null} The closed epoch's anchor ref, or null when no
 *     epoch was closed.
 */
function closeEpochIfOpen(tx, plan, closeEpoch, ts) {
  const head = tx.readChainHead(plan.harness, plan.family)
  if (head === null || head.epochLeaves.length === 0) return null
  const closed = closeEpoch(tx, plan.harness, plan.family, {
    seq: head.seq + 1,
    headHash: head.headHash,
    epochIndex: head.epochIndex,
    epochLeaves: head.epochLeaves,
  })
  tx.writeChainHead({
    harness: plan.harness,
    family: plan.family,
    ...closed.state,
    updatedAt: ts,
  })
  return closed.ref
}

/**
 * Applies one family's cut inside a single serialized write unit: the
 * injected epoch close (when the caller can anchor the ref), the prefix
 * delete, and the trust-root re-stamp on the oldest survivor. The delete
 * boundary is re-clamped inside the unit (see {@link reclampedCut}), so
 * the plan's counts are overwritten with the actual outcome.
 * @param {import("./store.ts").JournalStore} store The storage port.
 * @param {FamilyCut} plan The cut plan to apply.
 * @param {((tx: import("./store.ts").WriteTx, harness: string, family: string, open: { seq: number, headHash: string, epochIndex: number, epochLeaves: readonly string[] }) => { ref: unknown, state: { seq: number, headHash: string, epochIndex: number, epochLeaves: string[] } }) | undefined} closeEpoch
 *     The shared epoch-close primitive, injected by callers that can anchor
 *     the ref; undefined leaves the open epoch alone.
 * @param {string} ts The timestamp stamped on the epoch close.
 * @returns {unknown[]} The closed epoch's anchor refs (empty when the cut
 *     closed no epoch).
 */
function applyCut(store, plan, closeEpoch, ts) {
  const refs = []
  store.withImmediateWrite((tx) => {
    if (closeEpoch !== undefined) {
      const ref = closeEpochIfOpen(tx, plan, closeEpoch, ts)
      if (ref !== null) refs.push(ref)
    }
    const cut = reclampedCut(tx, store, plan)
    if (cut === null) {
      plan.deleted = 0
      return
    }
    tx.deleteEntriesThrough(plan.harness, plan.family, cut.boundary)
    tx.stampTrustRoot(plan.harness, plan.family)
    plan.boundary = cut.boundary
    plan.deleted = cut.deleted
    plan.survivors = cut.survivors
  })
  return refs
}

/**
 * Runs the retention step for one harness: computes the cut plans, applies
 * each inside its write unit, and reports the outcomes. The caller that can
 * anchor epoch refs injects the shared epoch-close primitive and a ref
 * queue (the session-end sequence queues into the journaler's fan-out, so
 * the following anchor publishes the cut's refs); the CLI injects neither.
 * Fail-open is the caller's contract: this function throws on a port error
 * and the hook path journals the failure.
 * @param {import("./store.ts").JournalStore} store The storage port.
 * @param {string} harness The harness data key.
 * @param {{ maxRows: number, maxAgeDays: number }} bounds The bounds.
 * @param {{ nowMs?: number, closeEpoch?: (tx: import("./store.ts").WriteTx, harness: string, family: string, open: { seq: number, headHash: string, epochIndex: number, epochLeaves: readonly string[] }) => { ref: unknown, state: { seq: number, headHash: string, epochIndex: number, epochLeaves: string[] } }, queueRefs?: (refs: ReadonlyArray<unknown>) => void }} [options]
 *     The wall-clock override (tests), the injected epoch close, and the
 *     ref queue for the closed epochs.
 * @returns {FamilyCut[]} The applied cuts with their outcomes (empty when
 *     the bounds are unbounded or no family cuts).
 */
export function applyRetention(store, harness, bounds, options = {}) {
  const plans = planRetention(store, harness, bounds, options)
  const closeEpoch = options.closeEpoch
  const ts = new Date(options.nowMs ?? Date.now()).toISOString()
  const queued = []
  for (const plan of plans) {
    const refs = applyCut(store, plan, closeEpoch, ts)
    plan.closedEpoch = refs.length > 0
    queued.push(...refs)
  }
  if (queued.length > 0 && options.queueRefs !== undefined) options.queueRefs(queued)
  return plans
}
