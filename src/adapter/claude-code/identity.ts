/**
 * @fileoverview Claude Code session identity: the `sessionKey` derived from
 * the hook payload's session identity (stable across the hook invocations of
 * one session, and reused verbatim as the journal family rule), the identity
 * epoch bumped on the `clear`/`fork` lifecycle events (persisted in the
 * family's `cc-snapshot` entries), the transcript fingerprint whose change
 * forces a full re-replay (persisted beside it; a change resets the
 * applied-event cursor), and the pending-continuation resolver matching a
 * later stop to the stop that armed it. Pure functions over injected state:
 * the pending list is held by the caller, the snapshot by the state cycle's
 * fold.
 */

import { parseOccurrence } from "./state-cycle.ts"
import type { CcRow, StateCycleOptions } from "./state-cycle.ts"
import type { CcSnapshotHeader } from "./db-state.ts"
import type { ClaudeCodePayload } from "./shim.ts"

/** The lifecycle events that bump the identity epoch. */
export type CcLifecycleSource = "clear" | "fork"

/**
 * A pending continuation: armed by a stop that was re-prompted, resolved by
 * a later stop from the same child in the same session. A null `childKey`
 * marks a stop the payload could not attribute to a child.
 *
 * Pending continuations are caller-held in-process state: a record must be
 * epoch-scoped (a continuation armed in one identity epoch must never
 * resolve in a later one) and persisted by the session wiring, which owns
 * the durable store this list rides in.
 */
export interface CcPendingContinuation {
  /** The child identity (the child transcript path), or null when unattributed. */
  childKey: string | null
  /** The session key the stop belongs to. */
  sessionKey: string
  /** The epoch-ms timestamp the continuation was armed at. */
  recordedAt: number
}

/**
 * Derives the session key from a payload's session identity: the
 * `session_id` when present, else the `transcript_path`'s basename. The
 * result is sanitized to the shared session-key shape (hostile bytes are
 * replaced, length capped), so the same session derives the same key on
 * every hook invocation and the key is always a valid sink name.
 * @param payload The host payload (lenient at the wire).
 * @returns The session key, or `null` when the payload carries no identity.
 */
export function deriveSessionKey(payload: ClaudeCodePayload): string | null {
  const sessionId = payload.session_id
  if (typeof sessionId === "string" && sessionId !== "") return sanitizeSessionKey(sessionId)
  const transcriptPath = payload.transcript_path
  if (typeof transcriptPath === "string" && transcriptPath !== "") {
    return sanitizeSessionKey(transcriptPath.replace(/\/+$/, "").split("/").pop()!)
  }
  return null
}

/**
 * Sanitizes a raw identity string to the shared session-key shape: every
 * character outside the session-key alphabet becomes `_` and the length is
 * capped at 64. A non-empty raw string always sanitizes to a non-empty
 * key (every character maps to itself or `_`), so the shape rule holds by
 * construction.
 * @param raw The raw identity string (non-empty).
 * @returns The sanitized key.
 */
function sanitizeSessionKey(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64)
}

/**
 * Reads a payload's lifecycle source: the `source` field of a session
 * lifecycle surface. Only `clear` and `fork` are lifecycle events the
 * identity epoch responds to; anything else (including `resume`, `compact`,
 * and surfaces without a source) is not.
 * @param payload The host payload (lenient at the wire).
 * @returns The lifecycle source, or `null` when the payload carries none.
 */
export function lifecycleSourceOf(payload: ClaudeCodePayload): CcLifecycleSource | null {
  const source = payload.source
  if (source === "clear" || source === "fork") return source
  return null
}

/**
 * Computes the epoch after a lifecycle event: `clear` and `fork` bump the
 * epoch (the session's prior state is no longer authoritative); any other
 * event leaves it unchanged.
 * @param source The lifecycle source, or `null` when there is none.
 * @param currentEpoch The epoch before the event.
 * @returns The epoch after the event.
 */
export function nextEpoch(source: CcLifecycleSource | null, currentEpoch: number): number {
  return source === null ? currentEpoch : currentEpoch + 1
}

/** The transcript file facts the fingerprint is computed from. */
export interface TranscriptStat {
  /** The file size in bytes. */
  size: number
  /** The last-modified time in epoch ms. */
  mtimeMs: number
}

/**
 * Computes the transcript fingerprint: the transcript path plus the file
 * facts that change when the transcript is rewritten. A null stat (the file
 * could not be read) degrades to the path alone, still a stable identity
 * for an unchanged file.
 * @param transcriptPath The transcript file path.
 * @param stat The transcript's file facts, or `null` when unavailable.
 * @returns The fingerprint string.
 */
export function transcriptFingerprint(transcriptPath: string, stat: TranscriptStat | null): string {
  if (stat === null) return transcriptPath
  return `${transcriptPath}:${stat.size}:${stat.mtimeMs}`
}

/**
 * Decides whether the applied-event cursor must reset: a fingerprint that
 * differs from the folded snapshot's forces a full re-replay (the transcript
 * was rewritten, so the recorded cursor points into a history that no
 * longer exists). No snapshot (first load) is not a reset.
 *
 * The reset must also fire on an epoch bump without a transcript rewrite
 * (the fingerprint is unchanged, because the fingerprint is path plus size
 * plus mtime): the wiring passes the bumped epoch's reset through this same
 * decision, so rows from the old epoch never replay into the new one.
 *
 * @param header The folded snapshot, or `null` on first load.
 * @param fingerprint The current transcript fingerprint.
 * @returns True when the cursor must reset to the empty eventId.
 */
export function replayCursorReset(header: CcSnapshotHeader | null, fingerprint: string): boolean {
  return header !== null && header.transcriptFingerprint !== fingerprint
}

/**
 * Counts the rows the applied-event cursor marks as applied: every row
 * whose eventId occurrence is at or before the cursor's occurrence. An
 * empty cursor (the reset state) counts nothing, so a fingerprint change is
 * observable as the applied-event count dropping to zero. Occurrence
 * ordering holds only within the seq-allocated era: a migrated family whose
 * legacy `lastSequence` exceeded its retained row count restarts occurrence
 * numbering at the chain sequence, so its legacy cursor can miscount rows
 * from the seam.
 * @param rows The replayed rows, chronological.
 * @param lastAppliedEventId The cursor eventId, or "" when reset.
 * @returns The number of applied rows.
 */
export function appliedEventCount(rows: CcRow[], lastAppliedEventId: string): number {
  const cursor = parseOccurrence(lastAppliedEventId)
  if (cursor === 0) return 0
  return rows.filter((row) => {
    const occurrence = parseOccurrence(row.eventId)
    return occurrence > 0 && occurrence <= cursor
  }).length
}

/**
 * Builds the identity overrides a state cycle stamps onto the snapshot it
 * persists: the epoch after the payload's lifecycle event and the current
 * transcript fingerprint. This is the wiring point where the identity
 * boundary meets the state cycle's persistence.
 * @param header The folded snapshot, or `null` on first load.
 * @param source The payload's lifecycle source, or `null`.
 * @param fingerprint The current transcript fingerprint.
 * @returns The cycle options carrying the identity overrides.
 */
export function identityCycleOpts(
  header: CcSnapshotHeader | null,
  source: CcLifecycleSource | null,
  fingerprint: string,
): StateCycleOptions {
  return {
    epoch: nextEpoch(source, header?.epoch ?? 0),
    transcriptFingerprint: fingerprint,
  }
}

/**
 * Extracts a stop payload's child identity: the `agent_transcript_path`
 * when the payload carries one, else null (the stop is unattributed).
 * @param payload The host payload (lenient at the wire).
 * @returns The child key, or `null` when unattributed.
 */
export function childKeyOf(payload: ClaudeCodePayload): string | null {
  const p = payload.agent_transcript_path
  return typeof p === "string" && p !== "" ? p : null
}

/**
 * Records a pending continuation, enforcing the null-key rule: at most one
 * null-key pending per session, so a second unattributed stop replaces the
 * first (two unattributed stops cannot both be resolved by one later stop).
 * Attributed pendings accumulate. The input list is never mutated.
 * @param list The current pending continuations.
 * @param entry The continuation to record.
 * @returns The new pending list.
 */
export function recordPendingContinuation(
  list: CcPendingContinuation[],
  entry: CcPendingContinuation,
): CcPendingContinuation[] {
  if (entry.childKey !== null) return [...list, entry]
  return [...list.filter((p) => !(p.childKey === null && p.sessionKey === entry.sessionKey)), entry]
}

/**
 * Resolves the pending continuation a later stop matches: the newest
 * pending whose session key and child key both match. A null child key
 * matches only a null-key pending (an unattributed stop resolves the
 * session's single unattributed continuation, never an attributed one).
 * @param list The current pending continuations.
 * @param sessionKey The later stop's session key.
 * @param childKey The later stop's child key, or `null` when unattributed.
 * @returns The matching pending, or `null` when none matches.
 */
export function resolvePendingContinuation(
  list: CcPendingContinuation[],
  sessionKey: string,
  childKey: string | null,
): CcPendingContinuation | null {
  let match: CcPendingContinuation | null = null
  for (const pending of list) {
    if (pending.sessionKey === sessionKey && pending.childKey === childKey) match = pending
  }
  return match
}
