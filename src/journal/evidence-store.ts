/**
 * @fileoverview The evidence writer over the storage port: the content
 * addressing and row shaping every evidence-bundle writer shares. The
 * `evidence` table's rows are content-addressed (`bundle_id` is the
 * truncated sha256 of the canonical bundle document, the migration's
 * convention), so a re-recorded identical bundle is a no-op and two
 * connections pushing the same bundle never collide: the database
 * serializes on the primary key. The standalone `evidence` emitter runs
 * under plain node without type stripping and cannot import this module,
 * so `scripts/evidence.mjs` carries the plain-JS twin of the row shape;
 * tests/cli/evidence-cli.test.ts pins the two together by recomputing the
 * bundle ID through `src/journal/chain.ts`.
 */

import { canonicalJson, sha256Hex16 } from "./chain.ts"
import { now } from "./journal-fs.ts"
import type { EvidenceRow, JournalStore } from "./store.ts"

/**
 * Builds the content-addressed evidence row for one bundle document. The
 * `bundle_id` is the truncated sha256 of the canonical JSON, so the same
 * document always maps to the same row and a re-record is a no-op.
 * `createdAt` is the document's own `generatedAt` when it carries one as a
 * string, else the current time.
 * @param harness The harness data key the bundle belongs to.
 * @param sessionID The task's parent session ID.
 * @param doc The bundle document (any JSON-compatible value).
 * @param pushedAt The push timestamp to stamp, or null to record unpushed.
 * @returns The evidence row in the port's shape.
 */
export function evidenceBundleRow(
  harness: string,
  sessionID: string,
  doc: unknown,
  pushedAt: string | null,
): EvidenceRow {
  const docJson = canonicalJson(doc)
  const generatedAt = (doc as { generatedAt?: unknown } | null)?.generatedAt
  return {
    harness,
    sessionID,
    bundleID: sha256Hex16(docJson),
    createdAt: typeof generatedAt === "string" ? generatedAt : now(),
    committedAt: null,
    pushedAt,
    doc: docJson,
  }
}

/**
 * Records one evidence bundle: content-addresses the document and inserts
 * the row through the port's standalone `recordEvidence` member (its own
 * serialized unit; the content-addressed key makes a same-bundle re-record
 * a no-op).
 * @param store The storage port to write through.
 * @param harness The harness data key the bundle belongs to.
 * @param sessionID The task's parent session ID.
 * @param doc The bundle document.
 * @returns The recorded row, with its computed `bundleID`.
 */
export function recordEvidence(
  store: JournalStore,
  harness: string,
  sessionID: string,
  doc: unknown,
): EvidenceRow {
  const row = evidenceBundleRow(harness, sessionID, doc, null)
  store.recordEvidence(row)
  return row
}

/**
 * Records one evidence bundle and stamps its push time inside ONE
 * `withImmediateWrite` unit, the port's `BEGIN IMMEDIATE` serialized write
 * (the port has no atomic two-step member, so composing the insert and the
 * `pushed_at` update is the transaction wrapper's job): they commit together
 * or not at all, and a concurrent push of the same bundle from a second
 * connection waits on the write lock and then no-ops on the primary key.
 * Re-pushing an already-recorded bundle stamps the existing row's push time.
 * @param store The storage port to write through.
 * @param harness The harness data key the bundle belongs to.
 * @param sessionID The task's parent session ID.
 * @param doc The bundle document.
 * @param pushedAt The ISO push timestamp to stamp.
 * @returns The recorded row, with its computed `bundleID`.
 */
export function pushEvidence(
  store: JournalStore,
  harness: string,
  sessionID: string,
  doc: unknown,
  pushedAt: string,
): EvidenceRow {
  const row = evidenceBundleRow(harness, sessionID, doc, pushedAt)
  store.withImmediateWrite((tx) => {
    tx.recordEvidence(row)
    tx.markEvidencePushed(harness, sessionID, row.bundleID, pushedAt)
  })
  return row
}
