/**
 * @fileoverview Per-family replay chain verification: turns one journal
 * family's stored tail rows into the subset whose rows chain-verify, so boot
 * replay folds only chain-verified rows when tamper evidence is enabled.
 * Pure over its inputs (no I/O); the fold math lives in `src/journal/chain.ts`.
 */

import { foldChain, type ParsedRow } from "../journal/chain.ts"
import type { EntryRow } from "../journal/store.ts"

/** The verification verdict for one journal family's replay tail rows. */
export interface ReplayFamilyVerdict {
  /** The rows whose payloads chain-verify, oldest-first (input order kept). */
  verified: EntryRow[]
  /** True when the fold hit a broken link (or a corrupt payload). */
  broken: boolean
  /** "" when not broken; the fold's broken-link detail otherwise. */
  detail: string
  /** Count of excluded rows (the broken row and everything after it). */
  dropped: number
}

/**
 * Converts one stored entry row into the fold's row shape, or null when the
 * stored payload is not JSON (a raw-database write only): the caller folds
 * that family broken at that row instead of aborting the whole replay.
 * @param row The stored entry row.
 * @returns The parsed row for the chain fold, or null on a corrupt payload.
 */
function toParsedRow(row: EntryRow): ParsedRow | null {
  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(row.payload) as Record<string, unknown>
  } catch {
    return null
  }
  return { ts: row.ts, payload, seq: row.seq, prevHash: row.prevHash, hash: row.hash }
}

/**
 * Verifies one family's replay tail rows against the journal hash chain and
 * returns the chain-verified subset. The tail's first row folds as a trust
 * root (`chainRootAtStart`): the tail window may start below the family's
 * oldest surviving row, and the window's first chained row is always a
 * legitimate trust root (its own hash is still verified). On a broken link
 * the verified prefix (the rows before the broken row) is returned with the
 * fold detail; the broken row and everything after it in the family are
 * excluded.
 * @param rows The family's tail rows, oldest-first.
 * @param source The family label (the composite `<harness>/<family>`, for
 *     fold error detail).
 * @returns The family's verification verdict.
 */
export function verifyReplayRows(rows: EntryRow[], source: string): ReplayFamilyVerdict {
  const parsed: ParsedRow[] = []
  for (const row of rows) {
    const converted = toParsedRow(row)
    if (converted === null) {
      return {
        verified: rows.slice(0, parsed.length),
        broken: true,
        detail: `${source}: corrupt payload JSON at seq ${row.seq}`,
        dropped: rows.length - parsed.length,
      }
    }
    parsed.push(converted)
  }
  const verdict = foldChain(parsed, source, { chainRootAtStart: true })
  if (verdict.status === "ok") {
    return { verified: [...rows], broken: false, detail: "", dropped: 0 }
  }
  const verified = rows.slice(0, verdict.index - 1)
  return { verified, broken: true, detail: verdict.detail, dropped: rows.length - verified.length }
}
