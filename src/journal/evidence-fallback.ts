/**
 * @fileoverview Decision-time journal evidence fallback: the fail-open read
 * that folds journaled `child-edge` rows and in-window `evidence` rows for
 * the reviewer-dispatch gate's repair. When the deciding plugin instance's
 * in-memory evidence tracker holds neither a child's execution nor its
 * child→parent edge (another plugin instance or a reload journaled them after
 * this instance booted), the promotion path reads the shared journal database
 * once per refused dispatch attempt and restores what it finds into the
 * existing in-memory maps. Fail-open: a database failure repairs nothing and
 * the refusal stands.
 */

import { REPLAY_SESSION_RE } from "./db-journaler.ts"
import { sanitizeReplayAgent, sanitizeReplayEvidenceTs } from "../state/ledger.ts"
import type { EntryRow, JournalStore } from "./store.ts"

/** Upper bound on the `child-edge` rows one fallback read folds. The read
 * takes the NEWEST rows matching the filter (the `newest` filter flag) and
 * truncates from their oldest end, so a journal holding more rows than the
 * bound still folds the current parent's recent rows; the bound only keeps
 * a hostile tail from ballooning the read. */
export const MAX_EDGE_ROWS = 1000

/** Upper bound on the `evidence` rows one fallback read folds (the same
 * newest-tail semantics as {@link MAX_EDGE_ROWS}). */
export const MAX_EVIDENCE_ROWS = 500

/** The journaled state one fallback read folded, ready to restore into the
 * ledger's edge map and the evidence tracker. */
export interface JournalEvidence {
  /**
   * Journaled child→parent edges naming the parent, last-wins per child, as
   * `{ child, agent }` records (the parent is the caller's and is not
   * repeated).
   */
  edges: Array<{ child: string; agent: string }>
  /**
   * In-window `event:"observed"` `exit === 0` execution rows for the parent
   * or one of the folded edge children, as `{ session, ts }` records.
   */
  hits: Array<{ session: string; ts: number }>
}

/**
 * Parses one stored row's payload. A corrupt payload (a raw-database write)
 * yields null and the row is skipped, never fatal.
 * @param row The stored entry row.
 * @returns The parsed payload object, or null when unusable.
 */
function payloadOf(row: EntryRow): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(row.payload)
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * Folds the journaled `child-edge` rows naming `parent` (last-wins per child
 * over the read window, append order). A row whose child or parent fails the
 * shared session-key shape is skipped (hostile bytes never enter the edge
 * map); a hostile agent degrades to "" via {@link sanitizeReplayAgent}
 * without dropping the edge.
 * @param store The storage port to read through.
 * @param harness The harness data key the read selects.
 * @param parent The parent session ID (already shape-validated).
 * @returns The folded edges, last-wins per child.
 */
function foldEdges(
  store: JournalStore,
  harness: string,
  parent: string,
): Array<{ child: string; agent: string }> {
  const agents = new Map<string, string>()
  for (const row of store.readEntries({
    harness,
    type: "child-edge",
    limit: MAX_EDGE_ROWS,
    newest: true,
  })) {
    if (row.sessionID === null || !REPLAY_SESSION_RE.test(row.sessionID)) continue
    const entry = payloadOf(row)
    if (entry === null || entry.parent !== parent) continue
    agents.set(row.sessionID, sanitizeReplayAgent(entry.agent))
  }
  return [...agents].map(([child, agent]) => ({ child, agent }))
}

/**
 * Folds the in-window journaled `evidence` rows whose session is the parent
 * or one of the folded edge children: only `event:"observed"` rows with
 * `exit === 0` fold (exactly the shape a recorded hit journals); the row's
 * payload timestamp is sanitized through {@link sanitizeReplayEvidenceTs}
 * (a hostile payload timestamp degrades to 0, which the tracker's max-merge
 * treats as no advance).
 * @param store The storage port to read through.
 * @param harness The harness data key the read selects.
 * @param sinceIso The inclusive ISO lower bound (the task window).
 * @param sessions The session IDs whose hits fold (the parent and the edge
 *     children; membership implies a validated key).
 * @returns The folded hits in append order.
 */
function foldHits(
  store: JournalStore,
  harness: string,
  sinceIso: string,
  sessions: ReadonlySet<string>,
): Array<{ session: string; ts: number }> {
  const hits: Array<{ session: string; ts: number }> = []
  for (const row of store.readEntries({
    harness,
    type: "evidence",
    since: sinceIso,
    limit: MAX_EVIDENCE_ROWS,
    newest: true,
  })) {
    const entry = payloadOf(row)
    if (entry === null || entry.event !== "observed" || entry.exit !== 0) continue
    if (row.sessionID === null || !sessions.has(row.sessionID)) continue
    hits.push({ session: row.sessionID, ts: sanitizeReplayEvidenceTs(entry.ts) })
  }
  return hits
}

/**
 * Reads the journaled evidence state one decision-time repair needs: the
 * `child-edge` rows naming `parent` and the in-window exit-0 `evidence` rows
 * for the parent or those edges' children. Fail-open: any read or parse
 * failure returns the empty fold (the repair repairs nothing and the
 * refusal stands), and a parent that fails the shared session-key shape
 * returns the empty fold without reading.
 * @param store The storage port to read through.
 * @param harness The harness data key the read selects.
 * @param parent The parent session ID whose dispatch is being decided.
 * @param sinceMs The inclusive lower bound in epoch ms (the task window; 0
 *     bounds nothing).
 * @returns The folded edges and hits (empty when nothing folded).
 */
export function journalEvidenceFor(
  store: JournalStore,
  harness: string,
  parent: string,
  sinceMs: number,
): JournalEvidence {
  try {
    if (!REPLAY_SESSION_RE.test(parent)) return { edges: [], hits: [] }
    const edges = foldEdges(store, harness, parent)
    const sessions = new Set<string>([parent, ...edges.map((e) => e.child)])
    const hits = foldHits(store, harness, new Date(sinceMs).toISOString(), sessions)
    return { edges, hits }
  } catch {
    return { edges: [], hits: [] }
  }
}
