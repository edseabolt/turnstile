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
import { CLAUDE_CODE_HARNESS } from "../../journal/journal.ts"
import type { EntryRow, JournalStore, WriteTx } from "../../journal/store.ts"

/** The harness data key every Claude Code journal row carries. */
export const CC_HARNESS = CLAUDE_CODE_HARNESS

/** Per-sink byte threshold (5 MB); carried in the bounds shape, not applied. */
const CC_MAX_BYTES = 5 * 1024 * 1024

/** Per-sink generation count; carried in the bounds shape, not applied. */
const CC_MAX_GENERATIONS = 5

/** Per-family archived-generation count; carried in the bounds shape, not applied. */
const CC_ARCHIVE_GENERATIONS = 5

/**
 * The shared sink-size policy shape the CC adapter threads through its state
 * cycle. The database store applies no per-family size bound today (size
 * control is the retention boundary's decision), so the values are carried,
 * not applied.
 */
export interface CcSinkBounds {
  /** Per-sink byte threshold. */
  maxBytes: number
  /** Per-sink generation count. */
  maxGenerations: number
  /** Per-family archived-generation count; carried in the bounds shape, not applied. */
  archiveGenerations: number
}

/** The default bounds: the shared 5 MB / 5-generation / 5-archive policy. */
export const CC_SINK_BOUNDS: CcSinkBounds = {
  maxBytes: CC_MAX_BYTES,
  maxGenerations: CC_MAX_GENERATIONS,
  archiveGenerations: CC_ARCHIVE_GENERATIONS,
}

/**
 * The snapshot header a `cc-snapshot` row carries in its payload. Four
 * fields carry enforcement semantics (epoch, transcriptFingerprint,
 * capabilitiesDigest, lastAppliedEventId) and are the only ones the replay
 * fold reads; `lastSequence`, `journalByteOffset`, and `sessionKey` keep the
 * payload shape the migration engine synthesizes, so the migration's content
 * dedup recognizes live rows. `replayCursor` and `state` carry the replay
 * cursor: the chain sequence the snapshot's state was folded through and the
 * serialized session state at that point, so the next cycle replays only the
 * suffix. Both are absent on migration-synthesized rows and restore leniently
 * (cursor 0, no state: the full-family fold).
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
  /** The chain sequence the snapshot's serialized state was folded through;
   * rows after it are the suffix the next cycle replays. 0 when absent. */
  replayCursor: number
  /** The serialized session state at the replay cursor, when the cycle that
   * wrote the snapshot carries a serializer. Absent restores as no state. */
  state?: string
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
  if (!ok) return null
  const header = snapshot as CcSnapshotHeader
  header.replayCursor =
    typeof h.replayCursor === "number" && Number.isInteger(h.replayCursor) && h.replayCursor > 0
      ? h.replayCursor
      : 0
  if (typeof h.state === "string") header.state = h.state
  else delete header.state
  return header
}

/**
 * Appends rows to a session family's chain inside a caller-held write unit.
 * The rows chain onto the family's head and the epoch closes at the caller's
 * cadence: both CC write paths take `tamperEvidence.epochEntries` and hand
 * the committed refs to the journaler's anchor fan-out (the shim drains them
 * per invocation). An open tail epoch folds ok until it fills. Fail-open is
 * the caller's concern: a throwing write unit rolls back and propagates to
 * the cycle's guard.
 * @param tx The transaction-scoped write view.
 * @param sessionKey The session family key.
 * @param entries The rows to append, in order (already stamped).
 * @param epochEntries The data-row cadence that closes an epoch.
 * @returns The advanced head state and the committed epoch-close refs.
 */
export function appendCcRows(
  tx: WriteTx,
  sessionKey: string,
  entries: ReadonlyArray<Record<string, unknown>>,
  epochEntries: number,
): ChainedAppend {
  return appendChainedRowsInTx(tx, CC_HARNESS, sessionKey, entries, epochEntries)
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
