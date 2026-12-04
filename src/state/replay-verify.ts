/**
 * @fileoverview Per-family replay chain verification: turns one journal file
 * family's raw replay lines into the subset whose rows chain-verify, so boot
 * replay folds only chain-verified rows when tamper evidence is enabled.
 * Pure over its inputs (no I/O); the fold math lives in `src/journal/chain.ts`.
 */

import { foldChain, type ParsedRow } from "../journal/chain.ts"

/** The verification verdict for one journal file family's replay lines. */
export interface ReplayFamilyVerdict {
  /** The lines whose rows chain-verify, oldest-first (input order kept). */
  verified: string[]
  /** True when the fold hit a broken link. */
  broken: boolean
  /** "" when not broken; the fold's broken-link detail otherwise. */
  detail: string
  /** Count of excluded rows (unchained legacy rows plus unverified rows). */
  dropped: number
}

/**
 * Parses one raw journal line into the fold's row shape. A line that does not
 * parse to a JSON object yields undefined and is excluded from verification
 * (it carries no hash, so it is inert in the fold and dropped from the
 * verified output).
 * @param line The raw journal line.
 * @returns The parsed row, or undefined when the line is not a JSON object.
 */
function parseReplayRow(line: string): ParsedRow | undefined {
  try {
    const parsed = JSON.parse(line) as unknown
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
    const { seq, prevHash, hash, ...payload } = parsed as Record<string, unknown>
    return {
      ts: typeof payload["ts"] === "string" ? payload["ts"] : "",
      payload,
      seq,
      prevHash,
      hash,
    }
  } catch {
    return undefined
  }
}

/**
 * Verifies one file family's replay lines against the journal hash chain and
 * returns the chain-verified subset. The family's first chained row folds as
 * a trust root (`chainRootAtStart`): the oldest retained generation may be
 * preceded by pruned generations, and the walk's first chained row is always
 * a legitimate trust root (its own hash is still verified). On a broken link
 * the verified prefix (rows before the broken row that carry a hash) is
 * returned with the fold detail; the broken row and everything after it in
 * the family are excluded. Unchained legacy rows (no `hash` field) are
 * excluded whenever verification runs.
 * @param lines The family's raw replay lines, oldest-first.
 * @param source The family label (the file path, for fold error detail).
 * @returns The family's verification verdict.
 */
export function verifyReplayFamily(lines: string[], source: string): ReplayFamilyVerdict {
  const rows: ParsedRow[] = []
  for (const line of lines) rows.push(parseReplayRow(line) ?? emptyRow())
  const verdict = foldChain(rows, source, { chainRootAtStart: true })
  if (verdict.status === "ok") {
    const verified = lines.filter((_, i) => typeof rows[i]!.hash === "string")
    return { verified, broken: false, detail: "", dropped: lines.length - verified.length }
  }
  const kept = rows.slice(0, verdict.index - 1)
  const verified = lines.slice(0, kept.length).filter((_, i) => typeof kept[i]!.hash === "string")
  return {
    verified,
    broken: true,
    detail: verdict.detail,
    dropped: lines.length - verified.length,
  }
}

/**
 * Builds the inert row a non-JSON line folds as: no hash field, so the fold
 * skips it and the verified-output filter drops it.
 * @returns The empty parsed row.
 */
function emptyRow(): ParsedRow {
  return { ts: "", payload: {}, seq: undefined, prevHash: undefined, hash: undefined }
}
