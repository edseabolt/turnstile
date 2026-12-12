/**
 * @fileoverview The JSONL-era helpers that outlive the file journaler: the
 * timestamp, the session-ID shape rule, and the legacy lock staleness bound.
 * The append and the torn-tail repair died with their last consumer (the
 * pre-journaler config-error sink); nothing in src/ writes a journal file
 * anymore. This module is deleted with its last consumers.
 */

/**
 * Host session-ID alphabet, length-capped: the only shapes that may name a
 * per-session journal family (and the only shapes replay accepts as bucket
 * keys). Anything else is hostile bytes, not a session. Canonical export:
 * both the journaler's family routing and the ledger replay validate against
 * this one rule.
 */
export const REPLAY_SESSION_RE = /^[A-Za-z0-9._-]{1,64}$/

/**
 * Returns the current time as an ISO-8601 timestamp.
 * @returns The current UTC timestamp, e.g. `2026-10-08T12:00:00.000Z`.
 */
export function now(): string {
  return new Date().toISOString()
}

/** Default staleness bound for the legacy `.lock` mkdir mutex: a mutex older
 *  than this marks a crashed holder the legacy protocol steals by. Exported
 *  for the migration's live-blocker probe, which applies the same bound: a
 *  mutex past it is stealable by the legacy protocol and never blocks a
 *  migration. */
export const DEFAULT_STALE_MS = 10_000
