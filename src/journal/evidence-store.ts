/**
 * @fileoverview The evidence writer over the storage port: the content
 * addressing and row shaping every evidence-bundle writer shares. The
 * `evidence` table's rows are content-addressed (`bundle_id` is the
 * truncated sha256 of the canonical bundle document, the migration's
 * convention), so a re-recorded identical bundle is a no-op and two
 * connections recording the same bundle never collide: the database
 * serializes on the primary key. The standalone `evidence` emitter runs
 * under plain node without type stripping and cannot import this module,
 * so `scripts/evidence.mjs` carries the plain-JS twin of the row shape;
 * tests/cli/evidence-cli.test.ts pins the two together by recomputing the
 * bundle ID through `src/journal/chain.ts`.
 */

import { canonicalJson, sha256Hex16 } from "./chain.ts"
import { now } from "../util/time.ts"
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
 * @param recordedAt The record timestamp to stamp, or null to leave it unstamped.
 * @returns The evidence row in the port's shape.
 */
export function evidenceBundleRow(
  harness: string,
  sessionID: string,
  doc: unknown,
  recordedAt: string | null,
): EvidenceRow {
  const docJson = canonicalJson(doc)
  const generatedAt = (doc as { generatedAt?: unknown } | null)?.generatedAt
  return {
    harness,
    sessionID,
    bundleID: sha256Hex16(docJson),
    createdAt: typeof generatedAt === "string" ? generatedAt : now(),
    recordedAt,
    doc: docJson,
  }
}

/**
 * Records one evidence bundle: content-addresses the document and inserts
 * the row through the port. Without a `recordedAt` the insert runs as the
 * port's standalone `recordEvidence` member (its own serialized unit); with
 * one, the insert and the `markEvidenceRecorded` stamp compose inside ONE
 * `withImmediateWrite` unit, the port's `BEGIN IMMEDIATE` serialized write
 * (the port has no atomic two-step member, so composing them is the
 * transaction wrapper's job): they commit together or not at all, and a
 * concurrent record of the same bundle from a second connection waits on
 * the write lock and then no-ops on the primary key. Re-recording an
 * already-recorded bundle re-stamps the existing row.
 * @param store The storage port to write through.
 * @param harness The harness data key the bundle belongs to.
 * @param sessionID The task's parent session ID.
 * @param doc The bundle document.
 * @param recordedAt The ISO record timestamp to stamp, or omitted to
 *   record the row unstamped.
 * @returns The recorded row, with its computed `bundleID`.
 */
export function recordEvidence(
  store: JournalStore,
  harness: string,
  sessionID: string,
  doc: unknown,
  recordedAt?: string,
): EvidenceRow {
  const row = evidenceBundleRow(harness, sessionID, doc, recordedAt ?? null)
  if (recordedAt === undefined) {
    store.recordEvidence(row)
    return row
  }
  store.withImmediateWrite((tx) => {
    tx.recordEvidence(row)
    tx.markEvidenceRecorded(harness, sessionID, row.bundleID, recordedAt)
  })
  return row
}
