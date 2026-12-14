/**
 * @fileoverview Evidence-freshness check for the landing gate: decides
 * whether the task's evidence bundle is stale (a journaled gate-state change
 * after the last `event:"emit"` evidence row) and self-clears the flag when
 * a fresh emit is found. Extracted from the bash-write-guard concern so the
 * check is testable on its own; `landingGateHandles` wires it into the
 * landing-gate capability.
 */

import { entriesForSession } from "../journal/db-read.ts"
import type { Journaler } from "../journal/journal.ts"
import type { GateState } from "../util/types.ts"

/**
 * Decides whether the task's evidence bundle is stale: the gate state
 * carries an `evidenceDirtyAt` timestamp with no journaled
 * `event:"emit"` evidence row at or after it. Self-clearing: a found emit
 * clears the timestamp, so the next attempt skips the read. A read failure
 * degrades to "no emit rows found" (`entriesForSession` is fail-open and
 * returns []), which keeps the flag standing: fail-toward-strict, the same
 * direction as the landing ladder's host-reject path. The comparison is
 * same-millisecond tolerant (`>=`), like the evidence-tracker windows.
 * @param st The state whose journaler is read.
 * @param s The parent's gate-state bucket.
 * @param parent The parent session whose entries are scanned.
 * @returns True when the bundle is stale (the push must be withheld).
 */
export function evidenceStaleFor(
  st: { journaler: Journaler },
  s: GateState,
  parent: string,
): boolean {
  if (s.evidenceDirtyAt === 0) return false
  const entries = entriesForSession(st.journaler.store, st.journaler.harness, parent)
  let newest = 0
  for (const e of entries) {
    if (e.type !== "evidence" || e.event !== "emit") continue
    const ts = typeof e.ts === "string" ? Date.parse(e.ts) : NaN
    if (!Number.isNaN(ts) && ts > newest) newest = ts
  }
  if (newest >= s.evidenceDirtyAt) {
    s.evidenceDirtyAt = 0
    return false
  }
  return true
}
