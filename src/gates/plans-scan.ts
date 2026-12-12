/**
 * @fileoverview Plans-dir content scan: the cached scan both plan gates build
 * on: sorted `.md` names, per-file spec-region and whole-file sha256 keys,
 * and the `## Decomposition` set: keyed by the dir's path-free content
 * signature. Extracted from `src/gates-plan.ts`; the cache is owned by one
 * object (`createPlansScanCache`), not a closure `let`, so each `createGates`
 * instance gets its own rescan cache and multi-instance consumers never share
 * fail-open journaling. Any fs error throws to the caller's fail-open.
 */

import * as fs from "node:fs"
import { createHash } from "node:crypto"
import * as path from "node:path"

import type { Journaler } from "../journal/journal.ts"
import type { TurnstileConfig } from "../util/types.ts"
import { planSpecRegion } from "./plan-region.ts"

/** What one plans-dir scan establishes for both plan gates. */
export interface PlansScan {
  /**
   * Content signature of the plans dir: `name:sha256hex,…`. Two scans
   * with different keys mean the plans dir _content_ changed (an add,
   * delete, rename, or same-size/content edit); a utimes-only or dir touch
   * leaves it identical: dir mtime is deliberately not hashed. The key is
   * path-free so an approval issued against one checkout survives a
   * same-content move; the empty dir maps to the `"empty"` sentinel (never
   * `""`, which would collide with the accept-once stamp).
   */
  key: string
  /** Sorted plan file names (empty when the dir holds no plans). */
  names: string[]
  /**
   * First (sorted) plan carrying a `## Decomposition` block, or null.
   * Derived from `decomp` for the legacy no-ledger rule; superseded by
   * active-plan resolution when a plan is bound or named.
   */
  decompFile: string | null
  /** Every plan name whose bytes carry a `## Decomposition` block. */
  decomp: Set<string>
  /**
   * Every plan name → sha256 hex of its spec-region bytes (the
   * bound-staleness key; `# Progress` content is excluded: see
   * `src/plan-region.ts`).
   */
  fileKeys: Map<string, string>
  /**
   * Every plan name → sha256 hex of its whole-file bytes (the legacy
   * pre-spec-region approval key). The durable store matches a record
   * under either scheme, so a pre-spec-region record whose bytes are
   * unchanged still covers the plan.
   */
  wholeFileKeys: Map<string, string>
}

/**
 * Sorted `.md` names in the plans dir, one readdir. The fast path stops
 * here; only a signature miss reads the bytes.
 * @param dir Absolute plans directory path.
 * @returns Sorted `.md` names (empty when the dir holds none).
 */
function readNames(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
}

/**
 * Cheap per-file identity for the cache fast path: `name:size:mtimeNs`
 * joined per entry. Any add, remove, rename, resize, or rewrite changes
 * it; a utimes-only touch changes it too (a miss, never a stale hit).
 * The access check keeps the fail-open contract: `stat` succeeds on a
 * file the process cannot read, so without it an unreadable plan would
 * produce a false signature hit instead of throwing to the caller's
 * fail-open catch.
 * @param dir Absolute plans directory path.
 * @param names Sorted `.md` names from the readdir.
 * @returns The joined stat signature (`""` for an empty dir).
 */
function statSignature(dir: string, names: string[]): string {
  return names
    .map((name) => {
      const file = path.join(dir, name)
      fs.accessSync(file, fs.constants.R_OK)
      const st = fs.statSync(file, { bigint: true })
      return `${name}:${st.size}:${st.mtimeNs}`
    })
    .join(",")
}

/**
 * Sorted `.md` names with per-file content buffers, one read each; the
 * buffers feed the digest so the scan never re-reads a file.
 * @param dir Absolute plans directory path.
 * @param names Sorted `.md` names from the readdir.
 * @returns Sorted `{ name, bytes }` for every `.md` entry (empty when none).
 */
function readEntries(dir: string, names: string[]): Array<{ name: string; bytes: Buffer }> {
  return names.map((name) => ({ name, bytes: fs.readFileSync(path.join(dir, name)) }))
}

/**
 * sha256 hex of one plan file's spec region (`planSpecRegion`): the per-file
 * content identity that both the dir key and a bound approval's key are
 * built from: one hash per file per scan, never recomputed.
 * @param bytes The plan file bytes.
 * @returns The hex digest.
 */
function hashEntry(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex")
}

/**
 * Content signature of the plans dir: `name:sha256hex,…`, path-free so a
 * same-content move survives an approval. Identical iff the plans dir's
 * content is identical: an add, delete, rename, or same-size/content edit
 * changes it; a utimes-only or dir touch does not. The empty dir emits the
 * literal sentinel `"empty"` (never `""`, which collides with the accept-once
 * stamp: an approval stamped on an empty dir must mismatch once a plan file
 * appears, journaling STALE loudly rather than silently re-stamping green).
 * @param pairs The plan name + per-file sha256 hex pairs from the scan.
 * @returns The path-free content signature, or `"empty"` when there are none.
 */
function plansKey(pairs: Array<{ name: string; hash: string }>): string {
  if (pairs.length === 0) return "empty"
  return pairs.map((p) => `${p.name}:${p.hash}`).join(",")
}

/**
 * Builds the decomposition set of one scan: every plan name whose bytes
 * carry a `## Decomposition` block.
 * @param entries The plan name + bytes entries.
 * @returns The decomposed plan names.
 */
function collectDecomp(entries: Array<{ name: string; bytes: Buffer }>): Set<string> {
  const decomp = new Set<string>()
  for (const e of entries) {
    if (e.bytes.toString("utf8").includes("## Decomposition")) decomp.add(e.name)
  }
  return decomp
}

/**
 * Builds the scan record from one read of the plans dir: the pieces are
 * derived from the same entries so the key and the per-file maps can never
 * disagree.
 * @param key The dir's path-free content signature.
 * @param entries The plan name + bytes entries.
 * @param pairs The plan name + spec-region sha256 hex pairs.
 * @returns The scan record.
 */
function buildScan(
  key: string,
  entries: Array<{ name: string; bytes: Buffer }>,
  pairs: Array<{ name: string; hash: string }>,
): PlansScan {
  const names = entries.map((e) => e.name)
  const decomp = collectDecomp(entries)
  return {
    key,
    names,
    decomp,
    fileKeys: new Map(pairs.map((p) => [p.name, p.hash])),
    wholeFileKeys: new Map(entries.map((e) => [e.name, hashEntry(e.bytes)])),
    decompFile: names.find((n) => decomp.has(n)) ?? null,
  }
}

/**
 * The mutable cache cell owned by one `createPlansScanCache` instance: the
 * last scan keyed by its directory, stat signature, and content signature,
 * or null before the first scan. The directory is part of the cache
 * identity: a stat signature alone cannot distinguish two same-named,
 * same-sized files in different directories whose mtimes collide, so a hit
 * also requires the cached scan to belong to the requested dir.
 */
interface PlansCacheCell {
  entry: { dir: string; statSig: string; key: string; scan: PlansScan } | null
}

/**
 * Returns the current scan for the plans dir, caching by the directory plus
 * a per-file stat signature in the caller's cell. A hit (same dir, same
 * stat signature) returns the cached scan without reading or hashing any
 * file bytes: the cost of a hit is one readdir plus an access check and a
 * stat per `.md` entry. The directory is part of the identity, so a shared
 * cell serving several dirs always rescans on a dir switch and never
 * serves one dir's scan for another. A signature miss reads and hashes
 * every file and replaces the cached scan; either way the returned scan
 * reports the dir's current content. The key inside the scan stays
 * path-free, so a same-content move re-resolves through a miss (different
 * stats) and stays correct.
 * @param cell The instance's cache cell (read and replaced in place).
 * @param dir Absolute plans directory path.
 * @returns The current scan; `scan.key` is the dir's content signature.
 */
function cachedScan(cell: PlansCacheCell, dir: string): PlansScan {
  const names = readNames(dir)
  const statSig = statSignature(dir, names)
  const cached = cell.entry
  // Accepted caveat: the stat signature proves size and mtime, not
  // content. A rewrite that restores identical bytes (edit-then-revert)
  // is a miss and costs one rescan; a rewrite that lands in the same
  // nanosecond slot with the same size would be a false hit. Real
  // filesystems give rewrites a fresh mtime, so the window is
  // theoretical; a false hit returns a scan whose bytes are the last
  // read, fail-toward-strict for approvals, and self-heals on the next
  // signature change.
  if (cached !== null && cached.dir === dir && cached.statSig === statSig) return cached.scan
  const entries = readEntries(dir, names)
  // The per-file key hashes the spec region (src/plan-region.ts), not the
  // whole file: the leading `# Progress` section is pipeline-maintained by
  // design, so a progress-only edit must not invalidate a bound approval.
  // Capture (planApprovalBinding), reconcile (reconcileBoundStamp), and the
  // durable approval store compare all read this one map: one shared
  // extractor, one key shape everywhere.
  const pairs = entries.map((e) => ({ name: e.name, hash: hashEntry(planSpecRegion(e.bytes)) }))
  const key = plansKey(pairs)
  const scan = buildScan(key, entries, pairs)
  cell.entry = { dir, statSig, key, scan }
  return scan
}

/**
 * Single source for the plans-dir location: a relative value (the default)
 * joins the per-dispatch project dir; an absolute value is honored as-is
 * (validateResolved journaled a warning at load).
 * @param config The resolved plugin configuration.
 * @param projectDir The current project directory.
 * @returns The absolute plans directory path.
 */
export function resolvePlansDir(config: TurnstileConfig, projectDir: string): string {
  return path.isAbsolute(config.plansDir) ? config.plansDir : path.join(projectDir, config.plansDir)
}

/**
 * Creates the instance-local plans-dir scan cache. A stat-signature hit
 * returns the cached scan and skips every file read, hash, utf8 decode,
 * and `## Decomposition` search; a miss recomputes the scan (key,
 * fileKeys, wholeFileKeys, decomp, decompFile). Any fs error throws to
 * the caller's fail-open.
 * @param config The resolved plugin configuration (the plans-dir location).
 * @returns `get(dir)` (the cached scan) and `resolvePlansDir(projectDir)`
 *     (the single plans-dir location resolution).
 */
export function createPlansScanCache(config: TurnstileConfig): {
  get(dir: string): PlansScan
  resolvePlansDir(projectDir: string): string
} {
  const cell: PlansCacheCell = { entry: null }
  return {
    get: (dir) => cachedScan(cell, dir),
    resolvePlansDir: (projectDir) => resolvePlansDir(config, projectDir),
  }
}

/**
 * Journals the fail-open for an unreadable plans dir so it stays observable.
 * Shared shape for every plan-gate consumer's catch arm.
 * @param journaler The telemetry writer.
 * @param e The caught error.
 */
export function journalPlansUnreadable(journaler: Journaler, e: unknown): void {
  journaler.journal({ type: "error", error: `plans dir unreadable: ${e}` })
}
