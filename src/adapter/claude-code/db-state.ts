/**
 * @fileoverview Claude Code DB state plumbing: the storage-port wiring the
 * per-`sessionKey` state cycle runs on. The CC adapter writes under the
 * `claude-code` harness data key with the sanitized session key as the
 * family, so its rows share the one database with the OpenCode journal and
 * carry the same hash chain. This module hosts the port plumbing only: the
 * harness/family constants, the shared sink-size policy shape, and the
 * `cc-snapshot` append/read helpers. The fold and decision logic lives in
 * `state-cycle.ts`.
 */

import { appendChainedRowsInTx } from "../../journal/db-journaler.ts"
import type { ChainedAppend } from "../../journal/db-journaler.ts"
import type { EntryRow, JournalStore, WriteTx } from "../../journal/store.ts"

/** The harness data key every Claude Code journal row carries. */
export const CC_HARNESS = "claude-code"

/** Rotation threshold per Claude Code sink file, in bytes (5 MB). */
const CC_MAX_BYTES = 5 * 1024 * 1024

/** Number of rotated generations kept per Claude Code sink file. */
const CC_MAX_GENERATIONS = 5

/** Number of gzip-archived generations kept per Claude Code sink family. */
const CC_ARCHIVE_GENERATIONS = 5

/**
 * The shared sink-size policy shape the CC adapter threads through its state
 * cycle. The database store applies no per-family size bound today (size
 * control is the retention boundary's decision), so the values are carried,
 * not applied.
 */
export interface CcSinkBounds {
  /** Rotation threshold in bytes. */
  maxBytes: number
  /** Rotated generations kept. */
  maxGenerations: number
  /** Archived generations kept in the sibling `archive/` directory. */
  archiveGenerations: number
}

/** The default bounds: the shared 5 MB / 5-generation / 5-archive policy. */
export const CC_SINK_BOUNDS: CcSinkBounds = {
  maxBytes: CC_MAX_BYTES,
  maxGenerations: CC_MAX_GENERATIONS,
  archiveGenerations: CC_ARCHIVE_GENERATIONS,
}

/**
 * An epoch cadence that never closes: the CC adapter wires no anchor sinks,
 * so an epoch closed on any CC write path (the state cycle's appends or the
 * hook journaler's telemetry rows) could never publish its ref and the
 * verify fold would report it unanchored. Every CC write path therefore
 * leaves its family's epoch open (an open epoch folds ok; the leaf list
 * stays bounded by the family's row count). This constant is the canonical
 * statement of that decision; both CC write paths consume it.
 */
export const CC_EPOCH_ENTRIES = Number.MAX_SAFE_INTEGER

/**
 * The seven-field snapshot header a `cc-snapshot` row carries in its
 * payload. Four fields carry enforcement semantics (epoch,
 * transcriptFingerprint, capabilitiesDigest, lastAppliedEventId) and are the
 * only ones the replay fold reads; `lastSequence`, `journalByteOffset`, and
 * `sessionKey` keep the payload shape the migration engine synthesizes, so
 * the migration's content dedup recognizes live rows.
 */
export interface CcSnapshotHeader {
  /** The session key this family belongs to. */
  sessionKey: string
  /** Identity epoch (bumped on clear/fork by the identity boundary). */
  epoch: number
  /** Transcript fingerprint at the time the snapshot was written. */
  transcriptFingerprint: string
  /** The eventId of the last row applied to state, or "" when none. */
  lastAppliedEventId: string
  /** The highest allocated eventId occurrence component. */
  lastSequence: number
  /** Inert in the database store: no file offset exists. Always 0. */
  journalByteOffset: number
  /** Digest of the configured gate capabilities the snapshot was built under. */
  capabilitiesDigest: string
}

/**
 * Builds the journal entry for one `cc-snapshot` row: the snapshot header
 * rides chained in the payload (the same shape the migration engine
 * synthesizes), and the row is stamped with the header's session key so
 * sessionID-filtered read surfaces treat live rows and migration-synthesized
 * ones the same. The append stamps `ts`.
 * @param header The snapshot header to persist.
 * @returns The journal entry.
 */
export function ccSnapshotEntry(header: CcSnapshotHeader): Record<string, unknown> {
  return { type: "cc-snapshot", sessionID: header.sessionKey, snapshot: header }
}

/**
 * Reads one stored row's payload as a `cc-snapshot` header. The snapshot
 * object must carry the four enforcement fields with the right types and
 * name this family's session key; anything else (a corrupt payload, a
 * foreign key) is not a seed.
 * @param row The stored entry row.
 * @param sessionKey The expected session key.
 * @returns The snapshot header, or null when the row is not a usable
 *     snapshot for this family.
 */
export function ccSnapshotOf(row: EntryRow, sessionKey: string): CcSnapshotHeader | null {
  if (row.type !== "cc-snapshot") return null
  let payload: unknown
  try {
    payload = JSON.parse(row.payload)
  } catch {
    return null
  }
  if (payload === null || typeof payload !== "object") return null
  const snapshot = (payload as { snapshot?: unknown }).snapshot
  if (snapshot === null || typeof snapshot !== "object") return null
  const h = snapshot as Record<string, unknown>
  const ok =
    h.sessionKey === sessionKey &&
    typeof h.epoch === "number" &&
    typeof h.transcriptFingerprint === "string" &&
    typeof h.lastAppliedEventId === "string" &&
    typeof h.capabilitiesDigest === "string"
  return ok ? (snapshot as CcSnapshotHeader) : null
}

/**
 * Appends rows to a session family's chain inside a caller-held write unit.
 * The rows chain onto the family's head; the epoch is never closed on this
 * path (see the cadence constant above). Fail-open is the caller's concern:
 * a throwing write unit rolls back and propagates to the cycle's guard.
 * @param tx The transaction-scoped write view.
 * @param sessionKey The session family key.
 * @param entries The rows to append, in order (already stamped).
 * @returns The family's advanced head state.
 */
export function appendCcRows(
  tx: WriteTx,
  sessionKey: string,
  entries: ReadonlyArray<Record<string, unknown>>,
): ChainedAppend["state"] {
  const outcome = appendChainedRowsInTx(tx, CC_HARNESS, sessionKey, entries, CC_EPOCH_ENTRIES)
  return outcome.state
}

/**
 * Reads a session family's full stored history through the port, oldest
 * first. Read problems are the caller's fail-open concern.
 * @param store The storage port to read through.
 * @param sessionKey The session family key.
 * @returns The family's entry rows, oldest first.
 */
export function readCcFamily(store: JournalStore, sessionKey: string): EntryRow[] {
  return store.readEntries({ harness: CC_HARNESS, family: sessionKey })
}
