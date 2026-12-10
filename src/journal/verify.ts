/**
 * @fileoverview Full-chain verify orchestration: folds every journal family
 * (the distinct `(harness, family)` pairs in the database) oldest-first
 * through the storage port, checks the committed epoch roots, verifies the
 * collected epoch refs against the bound anchor sinks, and reports the
 * weakest vouching trust domain. Used by the session-end verify hook; the
 * CLI mirrors the file-world fold in `scripts/chain-read.mjs` until the
 * scripts port to the database.
 */

import { foldChain } from "./chain.ts"
import type { ChainVerdict, EpochSummary, FoldOptions, ParsedRow } from "./chain.ts"
import { verifyAnchors } from "./anchor.ts"
import type { AnchorRef, AnchorSink } from "../util/types.ts"
import type { EntryRow, JournalStore } from "./store.ts"

/** Options for a full-chain verify over the journal database. */
export interface VerifyOptions {
  /** The storage port over the opened journal database. */
  store: JournalStore
  /** The bound anchor sinks to verify refs against. */
  sinks: readonly AnchorSink[]
}

/** The full verify report: per-family chain verdicts, per-ref anchor
 *  verdicts, the weakest vouching trust domain (null when unanchored), and
 *  any anchored epoch the surviving journal no longer contains. */
export interface VerifyReport {
  /** True when every family folded ok, every ref is anchored ok, and no
   *  anchored epoch is absent from the journal. */
  ok: boolean
  /** Per-family chain verdicts, keyed by the composite family label. */
  families: Array<{ source: string; verdict: ChainVerdict }>
  /** The epoch refs collected from the committed `chain-epoch` rows. */
  refs: AnchorRef[]
  /** Per-ref weakest vouching domain (null when unanchored). */
  weakest: Array<{ ref: AnchorRef; domain: string | null }>
  /** One detail per anchored ref whose epoch is absent from the journal. */
  absentAnchored: string[]
}

/**
 * Renders the composite family label a report, a published ref, an anchor
 * row, and the migration's epoch-root map carry as their `source`:
 * `<harness>/<family>` (for example `opencode/shared`). Two harnesses
 * sharing a family name then cannot collide in the report, in the
 * absent-anchored-ref maps, or in the map keys. The label is only injective
 * while harness values contain no `/`; all producers pin slash-free harness
 * names.
 * @param harness The harness data key.
 * @param family The family key.
 * @returns The composite source label.
 */
export function familyLabel(harness: string, family: string): string {
  return `${harness}/${family}`
}

/**
 * Converts one stored entry row into the fold's row shape, or undefined
 * when the stored payload is not JSON (a raw-database write only): the
 * caller folds that family broken instead of aborting the whole verify.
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
  return {
    ts: row.ts,
    payload,
    seq: row.seq,
    prevHash: row.prevHash,
    hash: row.hash,
  }
}

/**
 * Builds the fold options for one family from its first row. A stamped row
 * is the family's trust root: its `prev_hash` carries out-of-database
 * provenance (a migrated family's first converted row or a retention cut's
 * oldest survivor), so the continuity and exact-seq checks are waived and
 * the epoch window in progress there is incomplete until the next committed
 * epoch. An unstamped first row is a genuine chain start when its
 * `prev_hash` is empty: continuity holds naturally, the expected seq is the
 * adapter's first allocation (the port allocates per-family `seq` from 1),
 * and the first epoch window is root-verified like any complete window. Any
 * other unstamped first row folds broken, so deleting a prefix of rows
 * without leaving a stamped boundary is detected.
 * @param rows The family's rows, oldest-first (never empty: a family exists
 *     only when it has rows).
 * @returns The fold options for the family.
 */
function foldOptionsFor(rows: readonly EntryRow[]): FoldOptions {
  const first = rows[0]!
  if (first.trustRoot) return { chainRootAtStart: true }
  return { seqBase: 1 }
}

/**
 * Converts an epoch summary into the publishable anchor ref shape.
 * @param epoch The epoch summary from the fold.
 * @returns The anchor ref (sink field empty until published).
 */
function epochRef(epoch: EpochSummary): AnchorRef {
  return {
    sink: "",
    source: epoch.source,
    epoch: epoch.epoch,
    root: epoch.root,
    head: epoch.head,
    ts: epoch.ts,
  }
}

/**
 * Folds one family's rows oldest-first and collects the epoch refs its
 * committed `chain-epoch` rows carry.
 * @param store The storage port to read through.
 * @param harness The harness data key.
 * @param family The family key.
 * @returns The composite source label, the chain verdict, and the family's
 *     epoch refs.
 */
function foldFamily(
  store: JournalStore,
  harness: string,
  family: string,
): { source: string; verdict: ChainVerdict; refs: AnchorRef[] } {
  const source = familyLabel(harness, family)
  const entries = store.readEntries({ harness, family })
  const rows: ParsedRow[] = []
  for (let i = 0; i < entries.length; i++) {
    const parsed = toParsedRow(entries[i]!)
    if (parsed === null) {
      // Row-level fail-open, matching the file fold: one corrupt payload (a
      // raw-database write) breaks that family at that row instead of
      // aborting the whole verify.
      return {
        source,
        verdict: {
          status: "broken",
          detail: `${source}: corrupt payload JSON at seq ${entries[i]!.seq}`,
          index: i + 1,
        },
        refs: [],
      }
    }
    rows.push(parsed)
  }
  const verdict = foldChain(rows, source, foldOptionsFor(entries))
  const refs: AnchorRef[] = []
  if (verdict.status === "ok") {
    for (const epoch of verdict.epochs) refs.push(epochRef(epoch))
  }
  return { source, verdict, refs }
}

/**
 * Names the anchored refs the surviving journal positively fails to vouch
 * for. The committed root is the identity that survives retention: an
 * anchored ref is satisfied when a retained epoch carries its root, or when
 * its epoch index lies below the family's lowest retained index (that
 * prefix was pruned, so absence is undetectable). It is reported absent
 * only when the root matches nothing AND the index is at or above the
 * lowest retained index (a gap within, or truncation of, retained history).
 * Exported for the migration's post-conversion check, which reports the
 * same verdict the verify surface will.
 * @param store The storage port to read the anchor rows through.
 * @param refs The epoch refs collected from the journal's chain-epoch rows.
 * @returns One detail string per absent anchored epoch.
 */
export function absentAnchoredRefs(store: JournalStore, refs: readonly AnchorRef[]): string[] {
  const roots = new Set(refs.map((r) => r.root))
  const retained = new Set(refs.map((r) => `${r.source}#${r.epoch}`))
  const lowest = new Map<string, number>()
  for (const r of refs) {
    const cur = lowest.get(r.source)
    if (cur === undefined || r.epoch < cur) lowest.set(r.source, r.epoch)
  }
  return store
    .anchorsForVerify()
    .filter((a) => {
      if (roots.has(a.root)) return false
      // No retained epoch for the source at all: any anchored index is a
      // positive mismatch (the same signal as whole-journal deletion).
      return a.epoch >= (lowest.get(a.source) ?? 0)
    })
    .map((a) =>
      retained.has(`${a.source}#${a.epoch}`)
        ? `anchored epoch ${a.source}#${a.epoch} root mismatch (reforged commit?)`
        : `anchored epoch ${a.source}#${a.epoch} absent from journal`,
    )
}

/**
 * Folds every family in the database oldest-first and collects the epoch
 * refs its committed `chain-epoch` rows carry. Shared by the full verify
 * and the migration's post-conversion check.
 * @param store The storage port to read through.
 * @returns One fold per `(harness, family)`.
 */
export function foldAllFamilies(
  store: JournalStore,
): Array<{ source: string; verdict: ChainVerdict; refs: AnchorRef[] }> {
  return Array.from(store.listFamilies(), ({ harness, family }) =>
    foldFamily(store, harness, family),
  )
}

/**
 * Runs the full verify over the journal database: every `(harness, family)`
 * folds oldest-first, the committed epoch refs verify against the bound
 * sinks, and the report carries the weakest vouching trust domain plus any
 * anchored epoch the journal no longer contains. Read-only.
 * @param options The storage port and the bound sinks.
 * @returns The verify report.
 */
export async function verifyJournalChain(options: VerifyOptions): Promise<VerifyReport> {
  const folded = foldAllFamilies(options.store)
  const families = folded.map(({ source, verdict }) => ({ source, verdict }))
  const refs = folded.flatMap((f) => f.refs)
  const chainOk = families.every((f) => f.verdict.status === "ok")
  const { weakest } = await verifyAnchors(options.sinks, refs)
  const anchorsOk = weakest.every((w) => w.domain !== null)
  const absentAnchored = absentAnchoredRefs(options.store, refs)
  return {
    ok: chainOk && anchorsOk && absentAnchored.length === 0,
    families,
    refs,
    weakest,
    absentAnchored,
  }
}
