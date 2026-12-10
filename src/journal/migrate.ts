/**
 * @fileoverview The migration engine: converts the legacy file journals into
 * the journal database through the storage port. Discovery is by explicit
 * manifest (the exact file names that hold migratable data, plus their
 * rotation and archive generations) applied to each legacy root in a fixed
 * resolution order; nothing else on disk is read. Conversion re-chains every
 * parsed row with its original timestamp and payload, stamps the trust-root
 * marker on each family's first converted row, and carries unparseable lines
 * as inert chained `migrate-skip` rows so counts reconcile. A Claude Code
 * session sink's snapshot header converts as the family's synthetic first
 * row, so the replayed state can seed from it once the header is retired.
 * The migration is
 * convert-not-move: legacy files are never deleted and existing database rows
 * are never touched. Idempotency lives in `meta` rows keyed
 * `migration:<root>`; a source recorded there is skipped on a re-run. The
 * engine refuses to run while a legacy process holds a pidfile or lock over a
 * manifest file.
 */

import * as fs from "node:fs"
import * as path from "node:path"
import * as zlib from "node:zlib"

import { readHolderPid, pidIsAlive } from "../adapter/claude-code/lock-pidfile.ts"
import { openDatabase } from "./db.ts"
import { canonicalJson, merkleRoot, recordHash, sha256Hex16 } from "./chain.ts"
import { now, REPLAY_SESSION_RE, DEFAULT_STALE_MS } from "./journal-fs.ts"
import { DATABASE_FILE_NAME } from "./journal.ts"
import { foldAllFamilies, absentAnchoredRefs } from "./verify.ts"
import { CONFIG_PATH } from "../config/config.ts"
import {
  isExplicitHome,
  legacyDefaultMetricsDir,
  loadConfigFile,
  oldDefaultMetricsDir,
  resolveHome,
} from "../../scripts/journal-read.mjs"
import type {
  AnchorRow,
  ApprovalRow,
  ChainHead,
  EvidenceRow,
  JournalStore,
  NewEntry,
  TraceRow,
  WriteTx,
} from "./store.ts"

/** The kinds of legacy data a manifest file can hold. */
export type LegacyKind = "entries" | "trace" | "anchors" | "approvals" | "evidence"

/** One discovered manifest file: its generations, and the harness and family
 * its rows attribute to (`family` is null for the non-family kinds). */
export interface LegacySource {
  /** The legacy root directory the file was found under (the `meta`
   * idempotency key scopes to this). */
  root: string
  /** Absolute path of the family's current file. */
  path: string
  /** Every file holding the family's rows, oldest-first: gzip archives,
   * rotated generations, then the current file. */
  generations: string[]
  /** The harness data key the rows convert under. */
  harness: string
  /** The family key (the session key for per-session sinks, `shared` for the
   * shared journal), or null for the non-family kinds. */
  family: string | null
  /** What the file holds. */
  kind: LegacyKind
}

/** A discovered source whose kind is one of the non-entry kinds (the
 * narrowed shape the non-entry converters take, so their kind dispatch is
 * exhaustive without an unreachable arm). */
type NonEntrySource = Omit<LegacySource, "kind"> & { kind: Exclude<LegacyKind, "entries"> }

/** The per-source conversion summary (`rows / duplicates / skip`). */
export interface SourceReport {
  /** Absolute path of the source's current file. */
  path: string
  /** The harness the source's rows convert under. */
  harness: string
  /** Display label: the family key, or the kind for non-family sources. */
  family: string
  /** What the source holds. */
  kind: LegacyKind
  /** Rows converted (for entries sources: chained data rows, `migrate-skip`
   * rows excluded). */
  rows: number
  /** Rows skipped as duplicates of a row already converted: a rebrand-era
   * copy from a previously converted source in the same run, or an existing
   * database row from an earlier run whose meta stamp was lost. */
  duplicates: number
  /** Unparseable lines (entries sources carry them as inert `migrate-skip`
   * rows; the other kinds drop them). */
  skip: number
  /** True when the source was already recorded as migrated and was not
   * re-read. */
  already: boolean
}

/** The user-level config file's conversion summary. */
export interface ConfigReport {
  /** Absolute path of the converted config file. */
  path: string
  /** Config keys written as `layer = 'migrated'` rows. */
  rows: number
  /** Keys ignored (the home-resolving keys, which never come from the DB). */
  skip: number
  /** True when the file was already migrated and was not re-read. */
  already: boolean
}

/** The migration report: per-source summaries, totals, and (live runs only)
 * the post-conversion chain verdicts. */
export interface MigrateReport {
  /** True when nothing was written (the `--dry-run` listing). */
  dryRun: boolean
  /** Per-source summaries, in discovery order. */
  sources: SourceReport[]
  /** The user config file's conversion, or null when there is none. */
  config: ConfigReport | null
  /** Sum over the per-source summaries. */
  totals: { rows: number; duplicates: number; skip: number }
  /** Post-conversion verify: ok when every family folds clean; live runs
   * only (null on a dry run). */
  verify: { ok: boolean; broken: string[] } | null
}

/** Options for {@link migrateHome}. */
export interface MigrateOptions {
  /** List what would convert without writing anything. */
  dryRun?: boolean
  /** Absolute home override (the `--home` flag); resolved from the
   * environment when unset. */
  home?: string
  /** Environment to consult; defaults to `process.env`. */
  env?: Record<string, string | undefined>
}

/** The recomputed epoch roots per converted family, keyed
 * `<harness>/<family>` then epoch index: migrated anchor rows re-point at
 * these so verify stays ok across the cut. */
type EpochRootMap = Map<string, Map<number, { root: string; head: string }>>

/** The exact file names (beside `sessions/` and the CC evidence sink) that
 * hold migratable data. The manifest is the single discovery source. */
const FAMILY_FILES: ReadonlyArray<{ name: string; kind: LegacyKind; family: string | null }> = [
  { name: "turnstile.jsonl", kind: "entries", family: "shared" },
  { name: "anchors.jsonl", kind: "anchors", family: null },
  { name: "approved-plans.jsonl", kind: "approvals", family: null },
  { name: "gate-events.log", kind: "trace", family: null },
  { name: "telemetry.jsonl", kind: "trace", family: null },
]

/**
 * Whether `p` exists as a regular file.
 * @param p The path to test.
 * @returns True when `p` is a regular file.
 */
function isRegularFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

/**
 * Lists a family's rotated generations (`.1`, `.2`, …) oldest-first.
 * @param current The family's current file path.
 * @returns The existing generation paths, oldest-first.
 */
function rotatedGenerations(current: string): string[] {
  const gens: string[] = []
  for (let n = 1; isRegularFile(`${current}.${n}`); n++) gens.push(`${current}.${n}`)
  return gens.reverse()
}

/**
 * Lists a family's gzip archives oldest-first (lexicographic order equals
 * chronological order by the archiver's timestamped naming).
 * @param current The family's current file path.
 * @returns The archive paths, oldest-first; empty when the archive
 *     directory is absent or unreadable.
 */
function archiveFiles(current: string): string[] {
  const dir = path.join(path.dirname(current), "archive")
  const base = path.basename(current)
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => n.startsWith(`${base}.`) && n.endsWith(".gz"))
      .sort()
      .map((n) => path.join(dir, n))
  } catch {
    return []
  }
}

/**
 * Lists every file holding a family's rows, oldest-first.
 * @param current The family's current file path.
 * @returns Archives, then rotated generations, then the current file.
 */
function generationFiles(current: string): string[] {
  return [...archiveFiles(current), ...rotatedGenerations(current), current]
}

/**
 * Reads one generation's lines. A torn tail (a final line without a
 * terminating newline, left by a crash mid-append) is carried, not dropped:
 * the legacy writer separates the partial line with one newline so it stays
 * in the file, the legacy readers keep it, and conversion classifies it like
 * any other line (a parseable torn row converts; an unparseable one rides as
 * a `migrate-skip` carrier). Gzip archives are decompressed.
 * @param file The generation file to read.
 * @returns The non-empty lines, oldest-first.
 */
function readFileLines(file: string): string[] {
  try {
    const raw = fs.readFileSync(file)
    const text = file.endsWith(".gz") ? zlib.gunzipSync(raw).toString("utf8") : raw.toString("utf8")
    return text.split("\n").filter((line) => line.length > 0)
  } catch {
    return []
  }
}

/**
 * Builds the manifest sources found at one harness root directory.
 * @param dir The harness root directory to inspect.
 * @param harness The harness the directory's files attribute to.
 * @param root The legacy root the directory belongs to.
 * @returns The manifest sources whose current file exists.
 */
function manifestSourcesAt(dir: string, harness: string, root: string): LegacySource[] {
  const sources: LegacySource[] = []
  for (const f of FAMILY_FILES) {
    const p = path.join(dir, f.name)
    if (!isRegularFile(p)) continue
    sources.push({
      root,
      path: p,
      generations: generationFiles(p),
      harness,
      family: f.family,
      kind: f.kind,
    })
  }
  const evidence = path.join(dir, "evidence", "evidence.jsonl")
  if (isRegularFile(evidence)) {
    sources.push({
      root,
      path: evidence,
      generations: generationFiles(evidence),
      harness,
      family: null,
      kind: "evidence",
    })
  }
  return [...sources, ...sessionSourcesAt(dir, harness, root)]
}

/**
 * Builds the per-session sink sources under one harness root's `sessions/`
 * directory: every `*.jsonl` file is a family keyed by its file stem.
 * @param dir The harness root directory to inspect.
 * @param harness The harness the sinks attribute to.
 * @param root The legacy root the directory belongs to.
 * @returns One source per sink file whose current file exists.
 */
function sessionSourcesAt(dir: string, harness: string, root: string): LegacySource[] {
  const sessions = path.join(dir, "sessions")
  let names: string[]
  try {
    names = fs.readdirSync(sessions)
  } catch {
    return []
  }
  const sources: LegacySource[] = []
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue
    const p = path.join(sessions, name)
    if (!isRegularFile(p)) continue
    sources.push({
      root,
      path: p,
      generations: generationFiles(p),
      harness,
      family: name.replace(/\.jsonl$/, ""),
      kind: "entries",
    })
  }
  return sources
}

/**
 * Applies the manifest to one legacy root: flat files at the root attribute
 * to the OpenCode harness (they predate family nesting), and subtree files
 * attribute by directory name.
 * @param root The legacy root directory.
 * @param flatHarness The harness for root-level files, or null when the
 *     layout has no flat files.
 * @returns The manifest sources found at the root.
 */
function treeSources(root: string, flatHarness: string | null): LegacySource[] {
  const sources = flatHarness === null ? [] : manifestSourcesAt(root, flatHarness, root)
  for (const sub of ["opencode", "claude-code"]) {
    const dir = path.join(root, sub)
    if (!fs.existsSync(dir)) continue
    sources.push(...manifestSourcesAt(dir, sub, root))
  }
  return sources
}

/**
 * Discovers the migratable legacy sources: the manifest applied to each
 * legacy root in the fixed resolution order (resolved home, with the old
 * explicit flat layout only when the home is explicit; then the
 * pre-upgrade default tree; then the pre-rename default tree). A path
 * appearing as two roots is visited once.
 * @param home The resolved turnstile home.
 * @param env Environment for the legacy default trees and explicit-source
 *     detection.
 * @param explicit Whether the home came from an explicit source; defaults
 *     to the shared detection (an explicit `--home` override passes true).
 * @returns The discovered sources, in resolution order.
 */
export function discoverLegacySources(
  home: string,
  env: Record<string, string | undefined>,
  explicit: boolean = isExplicitHome(env),
): LegacySource[] {
  const roots: Array<{ root: string; flat: string | null }> = [
    { root: home, flat: explicit ? "opencode" : null },
    { root: oldDefaultMetricsDir(env), flat: "opencode" },
    { root: legacyDefaultMetricsDir(env), flat: "opencode" },
  ]
  const seen = new Set<string>()
  const sources: LegacySource[] = []
  for (const r of roots) {
    if (seen.has(r.root)) continue
    seen.add(r.root)
    sources.push(...treeSources(r.root, r.flat))
  }
  return sources
}

/**
 * Names the legacy session keys a live process is holding: a `.lock` mkdir
 * mutex over a manifest file whose mtime is inside the lock protocol's
 * staleness bound, or a `.pidlock` pidfile whose holder pid is still alive.
 * A stale mutex (a crashed holder's, stealable by the legacy protocol), a
 * dead pidfile holder, or an unparseable pidfile never blocks.
 * @param sources The discovered sources to inspect.
 * @returns One human-readable blocker per live hold, empty when none.
 */
function findLiveBlockers(sources: readonly LegacySource[]): string[] {
  const blockers: string[] = []
  for (const s of sources) {
    const label = s.family ?? s.kind
    if (isFreshLock(`${s.path}.lock`)) blockers.push(`${label} (${s.path}.lock)`)
    const pid = readHolderPid(readTextFile(`${s.path}.pidlock`))
    if (pid !== null && pidIsAlive(pid)) blockers.push(`${label} (${s.path}.pidlock)`)
  }
  return blockers
}

/**
 * Whether a `.lock` mutex is inside the staleness bound the legacy lock
 * protocol steals by: a fresher mutex may be a live holder, an older one is
 * a crashed holder's leftover (the removal remedy the protocol itself uses).
 * @param lock The mutex directory path.
 * @returns True when the mutex exists and is not yet stale.
 */
function isFreshLock(lock: string): boolean {
  try {
    return Date.now() - fs.statSync(lock).mtimeMs < DEFAULT_STALE_MS
  } catch {
    return false
  }
}

/**
 * Reads a file's text, or null when it is missing or unreadable.
 * @param file The file to read.
 * @returns The text, or null.
 */
function readTextFile(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8")
  } catch {
    return null
  }
}

/** One journal line as it enters conversion: a parsed object row with its
 * original timestamp, a Claude Code snapshot header (no timestamp of its
 * own; it converts as the family's synthetic first row), or an unparseable
 * raw line. */
type ParsedLine =
  | { kind: "row"; row: Record<string, unknown>; ts: string }
  | { kind: "cc-header"; row: Record<string, unknown> }
  | { kind: "skip"; raw: string }

/**
 * Whether a parsed object is a Claude Code session sink's snapshot header:
 * exactly the seven header fields the state cycle persists as a sink file's
 * first line (it carries no `ts`, so the shape is unambiguous).
 * @param row The parsed object.
 * @returns True when the object carries the snapshot header's seven fields.
 */
function isCcSnapshotHeader(row: Record<string, unknown>): boolean {
  return (
    typeof row.sessionKey === "string" &&
    typeof row.epoch === "number" &&
    typeof row.transcriptFingerprint === "string" &&
    typeof row.lastAppliedEventId === "string" &&
    typeof row.lastSequence === "number" &&
    typeof row.journalByteOffset === "number" &&
    typeof row.capabilitiesDigest === "string"
  )
}

/**
 * Parses one journal line into a conversion candidate. Only plain objects
 * carrying a string `ts` are rows; a Claude Code snapshot header (when the
 * source can hold one) converts as the family's synthetic first row;
 * everything else (arrays, scalars, non-JSON, objects without a timestamp)
 * rides as an unparseable line.
 * @param line The raw line.
 * @param ccHeaders Whether the source is a Claude Code session sink whose
 *     first line can be a snapshot header.
 * @returns The parsed row, the header, or the raw skip.
 */
function parseEntryLine(line: string, ccHeaders: boolean): ParsedLine {
  try {
    const v: unknown = JSON.parse(line)
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      const row = v as Record<string, unknown>
      if (ccHeaders && isCcSnapshotHeader(row)) return { kind: "cc-header", row }
      const ts = row["ts"]
      if (typeof ts === "string") {
        return { kind: "row", row, ts }
      }
    }
  } catch {
    // not JSON: a skip line
  }
  return { kind: "skip", raw: line }
}

/**
 * Parses a line into a JSON object, or null (arrays, scalars, non-JSON).
 * @param line The raw line.
 * @returns The object, or null when the line is not one.
 */
function parseJsonObject(line: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(line)
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      return v as Record<string, unknown>
    }
  } catch {
    // not JSON
  }
  return null
}

/** The running chain state of one family's conversion: the head hash the
 * next row chains from (null until the family's first row is planned), the
 * last allocated sequence, the epoch index, and the open epoch window's
 * data-row hashes. */
interface ChainSim {
  prevHash: string | null
  seq: number
  epochIndex: number
  windowHashes: string[]
}

/** One planned row: everything `insertEntry` needs plus the bookkeeping the
 * family's chain state advances by. */
interface PlannedRow {
  ts: string
  type: string
  sessionID: string | null
  payload: string
  payloadObj: Record<string, unknown>
  prevHash: string
  hash: string
  trustRoot: boolean
  /** True when the row is an inert `migrate-skip` carrier. */
  skip: boolean
  /** True when the row closes an epoch window (a `chain-epoch` row). */
  epoch: boolean
}

/**
 * Rewrites a legacy `chain-epoch` row's declared root and head over the
 * re-chained window: the migrated data rows carry new hashes, so the epoch
 * row must declare the recomputed Merkle root for the fold to verify.
 * @param row The legacy row.
 * @param sim The family's chain state (the open window's hashes).
 * @returns The row to convert (unchanged for data rows).
 */
function epochAdjusted(row: Record<string, unknown>, sim: ChainSim): Record<string, unknown> {
  if (row.type !== "chain-epoch") return row
  return {
    ...row,
    root: merkleRoot(sim.windowHashes),
    head: sim.windowHashes[sim.windowHashes.length - 1] ?? "",
  }
}

/**
 * Reads the legacy provenance hash a row declares: the `prevHash` field the
 * file-world chain stamped on every row. The family's first converted row
 * carries it as its own `prev_hash` so the cut's provenance stays named.
 * @param row The legacy row.
 * @returns The declared hash, or "" when the row declares none.
 */
function legacyProvenance(row: Record<string, unknown>): string {
  return typeof row.prevHash === "string" ? row.prevHash : ""
}

/**
 * Builds the dedup key for one converted row: identical `(harness, family,
 * ts, type, payload)` rows from a previously converted source in the same
 * run are rebrand-era copies, not distinct rows.
 * @param harness The harness data key.
 * @param family The family key.
 * @param ts The row timestamp.
 * @param type The row type.
 * @param payload The canonical payload string.
 * @returns The dedup key.
 */
function dedupKey(
  harness: string,
  family: string,
  ts: string,
  type: string,
  payload: string,
): string {
  return `${harness}\u0000${family}\u0000${ts}\u0000${type}\u0000${payload}`
}

/**
 * Plans one skip carrier: the unparseable line rides chained as an inert
 * `migrate-skip` row stamped at migration time, so line counts reconcile.
 * Skip rows never dedup (each source's own skips are its own record).
 * @param sim The family's chain state.
 * @param raw The raw unparseable line.
 * @returns The planned row.
 */
function planSkipRow(sim: ChainSim, raw: string): PlannedRow {
  const ts = now()
  const payloadObj = { type: "migrate-skip", line: raw, ts }
  const prevHash = sim.prevHash ?? ""
  return {
    ts,
    type: "migrate-skip",
    sessionID: null,
    payload: canonicalJson(payloadObj),
    payloadObj,
    prevHash,
    hash: recordHash(prevHash, ts, payloadObj),
    trustRoot: sim.prevHash === null,
    skip: true,
    epoch: false,
  }
}

/**
 * Plans the synthetic first row a Claude Code session sink's snapshot header
 * converts to: the header's seven fields ride chained in the payload (the
 * replayed state seeds from them once the header itself is retired). The
 * row is timestamped with the sink file's modification time (the header
 * carries no timestamp of its own; the stable file stamp keeps the row's
 * dedup key identical across re-runs).
 * @param sim The family's chain state.
 * @param header The parsed snapshot header.
 * @param ts The sink file's modification time as an ISO timestamp.
 * @returns The planned row.
 */
function planCcHeaderRow(sim: ChainSim, header: Record<string, unknown>, ts: string): PlannedRow {
  const payloadObj = { type: "cc-snapshot", ts, snapshot: header }
  const prevHash = sim.prevHash ?? ""
  return {
    ts,
    type: "cc-snapshot",
    // The header guard guaranteed sessionKey is a string.
    sessionID: String(header.sessionKey),
    payload: canonicalJson(payloadObj),
    payloadObj,
    prevHash,
    hash: recordHash(prevHash, ts, payloadObj),
    trustRoot: sim.prevHash === null,
    skip: false,
    epoch: false,
  }
}

/**
 * Plans one line's conversion against the family's chain state: re-chains
 * the row (original timestamp, payload canonicalized, epoch rows re-rooted
 * over the re-chained window), seeds a Claude Code snapshot header as the
 * family's synthetic first row, dedups rebrand-era copies against the run's
 * seen set, and stamps the trust-root marker on the family's first row.
 * Shared by the live run and the dry-run count, so both agree exactly.
 * @param sim The family's chain state (advanced only by the caller, after
 *     the row is actually converted).
 * @param harness The harness data key.
 * @param family The family key.
 * @param parsed The parsed line.
 * @param seen The run's dedup set (mutated when a row is planned).
 * @param headerTs The snapshot-header timestamp (the sink file's
 *     modification time) for Claude Code session sinks.
 * @returns The planned row, or null when the row is a duplicate.
 */
function planConvertedRow(
  sim: ChainSim,
  harness: string,
  family: string,
  parsed: ParsedLine,
  seen: Set<string>,
  headerTs: string,
): PlannedRow | null {
  if (parsed.kind === "skip") return planSkipRow(sim, parsed.raw)
  if (parsed.kind === "cc-header") return planCcHeaderRow(sim, parsed.row, headerTs)
  const payloadObj = epochAdjusted(parsed.row, sim)
  const payload = canonicalJson(payloadObj)
  const type = typeof parsed.row.type === "string" ? parsed.row.type : ""
  const key = dedupKey(harness, family, parsed.ts, type, payload)
  if (seen.has(key)) return null
  seen.add(key)
  const prevHash = sim.prevHash ?? legacyProvenance(parsed.row)
  return {
    ts: parsed.ts,
    type,
    sessionID: typeof parsed.row.sessionID === "string" ? parsed.row.sessionID : null,
    payload,
    payloadObj,
    prevHash,
    hash: recordHash(prevHash, parsed.ts, payloadObj),
    trustRoot: sim.prevHash === null,
    skip: false,
    epoch: type === "chain-epoch",
  }
}

/**
 * Advances the family's chain state after a planned row is converted: data
 * rows accumulate into the open epoch window; an epoch row records its
 * recomputed root for the anchor re-point and closes the window.
 * @param sim The family's chain state (mutated).
 * @param planned The converted row.
 * @param harness The harness data key.
 * @param family The family key.
 * @param epochRoots The run's epoch-root map (mutated).
 */
function advanceChain(
  sim: ChainSim,
  planned: PlannedRow,
  harness: string,
  family: string,
  epochRoots: EpochRootMap,
): void {
  if (planned.epoch) {
    const epoch =
      typeof planned.payloadObj.epoch === "number" ? planned.payloadObj.epoch : sim.epochIndex
    recordEpochRoot(harness, family, epoch, planned.payloadObj, epochRoots)
    sim.epochIndex = epoch + 1
    sim.windowHashes = []
  } else {
    sim.windowHashes.push(planned.hash)
  }
  sim.prevHash = planned.hash
}

/**
 * Records one converted epoch's recomputed root and head so the family's
 * migrated anchor rows re-point at the new chain values.
 * @param harness The harness data key.
 * @param family The family key.
 * @param epoch The epoch index the row declares.
 * @param payloadObj The converted epoch row (carrying the recomputed root
 *     and head).
 * @param epochRoots The run's epoch-root map (mutated).
 */
function recordEpochRoot(
  harness: string,
  family: string,
  epoch: number,
  payloadObj: Record<string, unknown>,
  epochRoots: EpochRootMap,
): void {
  const key = `${harness}/${family}`
  let roots = epochRoots.get(key)
  if (roots === undefined) {
    roots = new Map()
    epochRoots.set(key, roots)
  }
  // epochAdjusted guarantees both fields are recomputed strings on every
  // chain-epoch row this function receives.
  roots.set(epoch, { root: payloadObj.root as string, head: payloadObj.head as string })
}

/**
 * Reads a file's modification time as an ISO timestamp, falling back to the
 * current time when the file cannot be stat'ed (a source file vanishing
 * mid-run: conversion then fails open with a migration-time stamp).
 * Exported because both arms are part of the conversion's behavior and the
 * fallback arm needs a direct test.
 * @param file The file to stamp from.
 * @returns The modification time as an ISO string.
 */
export function mtimeIso(file: string): string {
  try {
    return new Date(fs.statSync(file).mtimeMs).toISOString()
  } catch {
    return now()
  }
}

/**
 * Seeds the family's chain simulation from its existing database head, so a
 * conversion continues the family's chain instead of restarting it.
 * @param head The family's existing chain head, or null when it has none.
 * @returns The chain state to plan rows against.
 */
function chainSimFromHead(head: ChainHead | null): ChainSim {
  return {
    prevHash: head?.headHash ?? null,
    seq: head?.seq ?? 0,
    epochIndex: head?.epochIndex ?? 0,
    windowHashes: [...(head?.epochLeaves ?? [])],
  }
}

/**
 * Converts one entries family: reads every generation oldest-first and
 * re-chains the rows inside one serialized write unit (the per-family
 * transaction boundary). The family's existing database chain, when one is
 * present, is continued, never touched.
 * @param store The storage port to write through.
 * @param source The entries source to convert.
 * @param seen The run's dedup set.
 * @param epochRoots The run's epoch-root map.
 * @returns The source's conversion summary.
 */
function convertEntriesSource(
  store: JournalStore,
  source: LegacySource,
  seen: Set<string>,
  epochRoots: EpochRootMap,
): SourceReport {
  const report = emptyReport(source)
  const harness = source.harness
  // Entries sources always carry the family key (the shared journal or the
  // session sink's key); only the non-family kinds leave it null.
  const family = source.family as string
  const lines = source.generations.flatMap(readFileLines)
  const headerTs = mtimeIso(source.path)
  store.withImmediateWrite((tx) => {
    convertEntriesInTx(tx, harness, family, lines, seen, epochRoots, report, headerTs)
  })
  return report
}

/**
 * Runs one entries family's conversion inside the caller's write unit:
 * seeds the chain simulation from the family's existing head, marks the
 * family's existing rows so a re-run after a lost meta stamp skips them,
 * then converts each line in order and writes the advanced head back.
 * @param tx The transaction-scoped write view.
 * @param harness The harness data key.
 * @param family The family key.
 * @param lines The family's raw lines, oldest-first.
 * @param seen The run's dedup set.
 * @param epochRoots The run's epoch-root map.
 * @param report The summary to mutate.
 * @param headerTs The snapshot-header timestamp for Claude Code sinks.
 */
function convertEntriesInTx(
  tx: WriteTx,
  harness: string,
  family: string,
  lines: readonly string[],
  seen: Set<string>,
  epochRoots: EpochRootMap,
  report: SourceReport,
  headerTs: string,
): void {
  const sim = chainSimFromHead(tx.readChainHead(harness, family))
  markExistingRows(tx, harness, family, seen)
  convertEntryLines(tx, harness, family, lines, sim, seen, epochRoots, report, headerTs)
}

/**
 * Marks the family's existing database rows in the run's dedup set: a row
 * the database already holds (an earlier run whose meta stamp was lost) is
 * skipped as a duplicate instead of appended a second time.
 * @param tx The transaction-scoped write view.
 * @param harness The harness data key.
 * @param family The family key.
 * @param seen The run's dedup set (mutated).
 */
function markExistingRows(tx: WriteTx, harness: string, family: string, seen: Set<string>): void {
  for (const existing of tx.readEntries({ harness, family })) {
    seen.add(dedupKey(harness, family, existing.ts, existing.type, existing.payload))
  }
}

/**
 * Converts each line in order inside the caller's write unit and writes the
 * family's advanced chain head back when anything landed (a no-op
 * conversion leaves the head untouched).
 * @param tx The transaction-scoped write view.
 * @param harness The harness data key.
 * @param family The family key.
 * @param lines The family's raw lines, oldest-first.
 * @param sim The family's chain state (advanced as rows convert).
 * @param seen The run's dedup set.
 * @param epochRoots The run's epoch-root map.
 * @param report The summary to mutate.
 * @param headerTs The snapshot-header timestamp for Claude Code sinks.
 */
function convertEntryLines(
  tx: WriteTx,
  harness: string,
  family: string,
  lines: readonly string[],
  sim: ChainSim,
  seen: Set<string>,
  epochRoots: EpochRootMap,
  report: SourceReport,
  headerTs: string,
): void {
  let inserted = 0
  let headHash = ""
  for (const line of lines) {
    const planned = planConvertedRow(
      sim,
      harness,
      family,
      parseEntryLine(line, harness === "claude-code"),
      seen,
      headerTs,
    )
    if (planned === null) {
      report.duplicates += 1
      continue
    }
    advanceChain(sim, planned, harness, family, epochRoots)
    sim.seq = tx.insertEntry({ harness, family, ...plannedEntry(planned) }).seq
    headHash = planned.hash
    inserted += 1
    if (planned.skip) report.skip += 1
    else report.rows += 1
  }
  writeAdvancedHead(tx, harness, family, sim, headHash, inserted)
}

/**
 * Writes the family's advanced chain head back when the conversion inserted
 * rows (a no-op conversion leaves the head untouched).
 * @param tx The transaction-scoped write view.
 * @param harness The harness data key.
 * @param family The family key.
 * @param sim The family's advanced chain state.
 * @param headHash The last inserted row's hash.
 * @param inserted How many rows landed.
 */
function writeAdvancedHead(
  tx: WriteTx,
  harness: string,
  family: string,
  sim: ChainSim,
  headHash: string,
  inserted: number,
): void {
  if (inserted === 0) return
  tx.writeChainHead({
    harness,
    family,
    seq: sim.seq,
    headHash,
    epochIndex: sim.epochIndex,
    epochLeaves: sim.windowHashes,
    updatedAt: now(),
  })
}

/**
 * Extracts the `NewEntry` fields from a planned row.
 * @param planned The planned row.
 * @returns The port's entry shape (trustRoot only when stamped).
 */
function plannedEntry(planned: PlannedRow): Omit<NewEntry, "harness" | "family"> {
  return {
    ts: planned.ts,
    type: planned.type,
    sessionID: planned.sessionID,
    payload: planned.payload,
    prevHash: planned.prevHash,
    hash: planned.hash,
    ...(planned.trustRoot ? { trustRoot: true } : {}),
  }
}

/**
 * Builds a zeroed per-source summary.
 * @param source The source the summary describes.
 * @returns The summary.
 */
function emptyReport(source: LegacySource): SourceReport {
  return {
    path: source.path,
    harness: source.harness,
    family: source.family ?? source.kind,
    kind: source.kind,
    rows: 0,
    duplicates: 0,
    skip: 0,
    already: false,
  }
}

/** One non-entry line parsed and keyed for conversion: the dedup key and
 * the record the port's write method takes. Shared by the live run and the
 * dry-run count, so both compute the same keys. */
interface PreparedLine<T> {
  /** The run's dedup key for the record. */
  key: string
  /** The record to write (or, on a dry run, to count). */
  record: T
}

/** One parsed non-entry record, tagged with the port method that writes it. */
type PreparedRecord =
  | { kind: "anchors"; row: AnchorRow }
  | { kind: "trace"; row: TraceRow }
  | { kind: "evidence"; row: EvidenceRow }
  | { kind: "approvals"; row: ApprovalRow }

/**
 * Builds the trace dedup key: the harness plus the row's structured fields.
 * The harness is part of the key so the same telemetry line under two
 * harness attributions converts twice (once per harness), matching the
 * other converters.
 * @param harness The harness data key.
 * @param row The trace row (without its harness field).
 * @returns The dedup key.
 */
function traceKey(harness: string, row: Omit<TraceRow, "harness">): string {
  return [harness, row.ts, row.agent, row.event, row.detail, row.sessionID ?? ""].join("\u0000")
}

/**
 * Parses one anchors line into its dedup key and anchor row: the composite
 * source label, the session-state sink the file-world store published to,
 * and the converted family's recomputed epoch root and head when available.
 * @param source The anchors source the line belongs to.
 * @param line The raw line.
 * @param epochRoots The run's epoch-root map.
 * @returns The prepared record, or null when the line is not a usable
 *     anchor row.
 */
function prepareAnchorLine(
  source: LegacySource,
  line: string,
  epochRoots: EpochRootMap,
): PreparedLine<PreparedRecord> | null {
  const row = parseJsonObject(line)
  if (
    row === null ||
    typeof row.source !== "string" ||
    typeof row.epoch !== "number" ||
    !Number.isInteger(row.epoch)
  ) {
    return null
  }
  const ref = anchorRefOf(source.harness, row, epochRoots)
  return {
    key: `${ref.harness}\u0000${ref.source}\u0000${ref.epoch}\u0000${ref.sink}`,
    record: { kind: "anchors", row: ref },
  }
}

/**
 * Parses one trace line into its dedup key and trace row: the gate-events
 * log by its pipe-delimited line format, the Claude Code telemetry sink as
 * JSON rows.
 * @param source The trace source the line belongs to.
 * @param line The raw line.
 * @returns The prepared record, or null when the line is not a usable
 *     trace row.
 */
function prepareTraceLine(source: LegacySource, line: string): PreparedLine<PreparedRecord> | null {
  const parsed = source.path.endsWith("gate-events.log")
    ? parseGateEventLine(line)
    : telemetryTraceRow(source.harness, parseJsonObject(line))
  if (parsed === null) return null
  return {
    key: traceKey(source.harness, parsed),
    record: { kind: "trace", row: { ...parsed, harness: source.harness } },
  }
}

/**
 * Parses one evidence line into its dedup key and bundle row: the bundle
 * document is content-addressed, so the key is the recomputed `bundle_id`.
 * @param source The evidence source the line belongs to.
 * @param line The raw line.
 * @returns The prepared record, or null when the line is not a usable
 *     bundle row.
 */
function prepareEvidenceLine(
  source: LegacySource,
  line: string,
): PreparedLine<PreparedRecord> | null {
  const row = parseJsonObject(line)
  if (row === null || typeof row.sessionID !== "string" || row.sessionID === "") return null
  const doc = canonicalJson(row)
  return {
    key: `${source.harness}\u0000${row.sessionID}\u0000${sha256Hex16(doc)}`,
    record: {
      kind: "evidence",
      row: {
        harness: source.harness,
        sessionID: row.sessionID,
        bundleID: sha256Hex16(doc),
        createdAt: typeof row.ts === "string" ? row.ts : now(),
        committedAt: null,
        pushedAt: null,
        doc,
      },
    },
  }
}

/**
 * Parses one approval sidecar line into its dedup key and approval row. The
 * key is the full canonical record: identical re-copies of an already
 * converted record (rebrand-era copies) dedup, while two different records
 * under one content key both convert, and the database's upsert makes the
 * last one win, matching the sidecar's last-wins fold.
 * @param source The approvals source the line belongs to.
 * @param line The raw line.
 * @returns The prepared record, or null when the line is not a usable
 *     approval record.
 */
function prepareApprovalLine(
  source: LegacySource,
  line: string,
): PreparedLine<PreparedRecord> | null {
  const row = parseApprovalRow(line)
  if (row === null) return null
  const record = canonicalJson(row)
  return {
    key: `${source.harness}\u0000${record}`,
    record: {
      kind: "approvals",
      row: {
        harness: source.harness,
        key: String(row.key),
        record,
        updatedAt: now(),
      },
    },
  }
}

/**
 * Dispatches one non-entry line to its kind's prepare function.
 * @param source The source the line belongs to.
 * @param line The raw line.
 * @param epochRoots The run's epoch-root map (anchor re-pointing).
 * @returns The prepared record, or null when the line is not usable.
 */
function prepareNonEntryLine(
  source: NonEntrySource,
  line: string,
  epochRoots: EpochRootMap,
): PreparedLine<PreparedRecord> | null {
  switch (source.kind) {
    case "anchors":
      return prepareAnchorLine(source, line, epochRoots)
    case "trace":
      return prepareTraceLine(source, line)
    case "evidence":
      return prepareEvidenceLine(source, line)
    case "approvals":
      return prepareApprovalLine(source, line)
  }
}

/**
 * Converts one non-entry source: parses and keys every line through the
 * shared prepare functions, dedups against the run's seen set, and writes
 * each new record through its kind's port method.
 * @param store The storage port to write through.
 * @param source The source to convert.
 * @param seen The run's dedup set.
 * @param epochRoots The run's epoch-root map.
 * @returns The source's conversion summary.
 */
function convertNonEntrySource(
  store: JournalStore,
  source: NonEntrySource,
  seen: Set<string>,
  epochRoots: EpochRootMap,
): SourceReport {
  const report = emptyReport(source)
  for (const line of source.generations.flatMap(readFileLines)) {
    const prepared = prepareNonEntryLine(source, line, epochRoots)
    if (prepared === null) {
      report.skip += 1
      continue
    }
    if (seen.has(prepared.key)) {
      report.duplicates += 1
      continue
    }
    seen.add(prepared.key)
    writePreparedRecord(store, prepared.record)
    report.rows += 1
  }
  return report
}

/**
 * Writes one prepared non-entry record through its kind's port method.
 * @param store The storage port to write through.
 * @param prepared The prepared record (its kind selects the port method).
 */
function writePreparedRecord(store: JournalStore, prepared: PreparedRecord): void {
  switch (prepared.kind) {
    case "anchors":
      store.recordAnchor(prepared.row)
      return
    case "trace":
      store.appendTrace(prepared.row)
      return
    case "evidence":
      store.recordEvidence(prepared.row)
      return
    case "approvals":
      store.upsertApproval(prepared.row)
      return
  }
}

/**
 * Builds one migrated anchor row: the composite source label, the
 * session-state sink the file-world store published to, and the converted
 * family's recomputed epoch root and head when available.
 * @param harness The harness data key.
 * @param row The parsed legacy anchor row.
 * @param epochRoots The run's epoch-root map.
 * @returns The anchor row to record.
 */
function anchorRefOf(
  harness: string,
  row: Record<string, unknown>,
  epochRoots: EpochRootMap,
): AnchorRow {
  const converted = epochRoots.get(`${harness}/${row.source}`)?.get(row.epoch as number)
  return {
    harness,
    source: `${harness}/${String(row.source)}`,
    epoch: row.epoch as number,
    sink: "session-state",
    root: converted?.root ?? (typeof row.root === "string" ? row.root : ""),
    head: converted?.head ?? (typeof row.head === "string" ? row.head : ""),
    ts: typeof row.ts === "string" ? row.ts : now(),
  }
}

/**
 * Parses one gate-events log line (`YYYY-MM-DD HH:MM | agent | event |
 * detail [| sessionID]`). The detail keeps any embedded separators; a
 * trailing session-shaped segment is the session ID.
 * @param line The raw log line.
 * @returns The trace row (without harness), or null when the line does not
 *     carry the four required segments.
 */
function parseGateEventLine(line: string): Omit<TraceRow, "harness"> | null {
  const parts = line.split(" | ")
  if (parts.length < 4) return null
  const last = parts[parts.length - 1]!
  const hasSession = parts.length >= 5 && REPLAY_SESSION_RE.test(last)
  return {
    ts: parts[0]!,
    agent: parts[1]!,
    event: parts[2]!,
    detail: (hasSession ? parts.slice(3, -1) : parts.slice(3)).join(" | "),
    sessionID: hasSession ? last : null,
  }
}

/**
 * Converts one Claude Code telemetry row into a trace row: the row's own
 * fields seed the trace columns and the canonical JSON keeps the rest.
 * @param harness The harness data key.
 * @param row The parsed telemetry row, or null when the line is not JSON.
 * @returns The trace row, or null when the line is not an object.
 */
function telemetryTraceRow(harness: string, row: Record<string, unknown> | null): TraceRow | null {
  if (row === null) return null
  return {
    harness,
    ts: typeof row.ts === "string" ? row.ts : now(),
    agent: typeof row.agent === "string" ? row.agent : "",
    event: typeof row.type === "string" ? row.type : "telemetry",
    detail: canonicalJson(row),
    sessionID: typeof row.sessionID === "string" ? row.sessionID : null,
  }
}

/**
 * Parses one sidecar line into an approval record row: the record's three
 * identity fields (plan name, content key, project scope) must all be
 * non-empty strings.
 * @param line The raw sidecar line.
 * @returns The record row, or null when the line is not a usable record.
 */
function parseApprovalRow(line: string): Record<string, unknown> | null {
  const row = parseJsonObject(line)
  const usable =
    row !== null &&
    typeof row.name === "string" &&
    row.name !== "" &&
    typeof row.key === "string" &&
    row.key !== "" &&
    typeof row.project === "string" &&
    row.project !== ""
  return usable ? row : null
}

/**
 * Converts the user-level config file into `config` rows stamped
 * `layer = 'migrated'`, one row per top-level key. The home-resolving keys
 * are ignored: the database layer never carries the home (the bootstrap
 * circularity pin).
 * @param store The storage port to write through.
 * @param env Environment providing `TURNSTILE_CONFIG`.
 * @returns The conversion summary, or null when the file is absent,
 *     unreadable, or not a JSON object.
 */
function convertConfigFile(
  store: JournalStore,
  env: Record<string, string | undefined>,
): { rows: number; skip: number } | null {
  const cfg = loadConfigFile(env)
  if (cfg === null) return null
  let rows = 0
  let skip = 0
  for (const [key, value] of Object.entries(cfg)) {
    if (key === "home" || key === "metricsDir") {
      skip += 1
      continue
    }
    store.putConfigRow({
      scope: "user",
      key,
      value: JSON.stringify(value),
      layer: "migrated",
      updatedAt: now(),
    })
    rows += 1
  }
  return { rows, skip }
}

/**
 * Dispatches one source to its kind's converter.
 * @param store The storage port to write through.
 * @param source The source to convert.
 * @param seen The run's dedup set.
 * @param epochRoots The run's epoch-root map.
 * @returns The source's conversion summary.
 */
function convertSource(
  store: JournalStore,
  source: LegacySource,
  seen: Set<string>,
  epochRoots: EpochRootMap,
): SourceReport {
  if (source.kind === "entries") return convertEntriesSource(store, source, seen, epochRoots)
  // The early return above narrows the kind to the non-entry union; the
  // destructure carries the narrowed kind into the non-entry shape.
  const { kind, ...rest } = source
  return convertNonEntrySource(store, { ...rest, kind }, seen, epochRoots)
}

/**
 * Reads a root's already-migrated source paths from its `meta` row.
 * @param store The storage port to read through.
 * @param root The legacy root.
 * @returns The recorded source paths (empty when unrecorded or corrupted).
 */
function completedSources(store: JournalStore, root: string): Set<string> {
  const raw = store.getMeta(`migration:${root}`)
  if (raw === null) return new Set()
  try {
    const v: unknown = JSON.parse(raw)
    return Array.isArray(v)
      ? new Set(v.filter((p): p is string => typeof p === "string"))
      : new Set()
  } catch {
    return new Set()
  }
}

/**
 * Stamps a root's `migration:<root>` meta row with the full set of
 * converted source paths (the idempotency record a re-run skips by).
 * @param store The storage port to write through.
 * @param root The legacy root.
 * @param paths Every source path converted for the root so far.
 */
function stampMigrationMeta(store: JournalStore, root: string, paths: ReadonlySet<string>): void {
  store.setMeta(`migration:${root}`, JSON.stringify([...paths]))
}

/**
 * Folds every family in the database after conversion and checks the
 * migrated anchors the same way the verify surface does: a broken family
 * fold or an anchored epoch the surviving journal cannot vouch for is
 * reported, so the migration's verdict matches what the verify surface will
 * say on that home.
 * @param store The storage port to read through.
 * @returns The verify summary: ok when every family folds clean and every
 *     anchored ref is vouched for.
 */
function verifyConverted(store: JournalStore): { ok: boolean; broken: string[] } {
  const folded = foldAllFamilies(store)
  const broken = folded
    .filter((f): f is FamilyFoldBroken => f.verdict.status === "broken")
    .map((f) => `${f.source}: ${f.verdict.detail}`)
  const absent = absentAnchoredRefs(
    store,
    folded.flatMap((f) => f.refs),
  )
  return { ok: broken.length === 0 && absent.length === 0, broken: [...broken, ...absent] }
}

/** A family fold whose verdict is the broken arm (the type guard's target). */
type FamilyFoldBroken = ReturnType<typeof foldAllFamilies>[number] & {
  verdict: { status: "broken"; detail: string }
}

/**
 * Sums the per-source summaries into the report totals.
 * @param sources The per-source summaries.
 * @param config The config conversion summary.
 * @returns The totals.
 */
function totalsOf(
  sources: readonly SourceReport[],
  config: ConfigReport | null,
): MigrateReport["totals"] {
  const totals = { rows: 0, duplicates: 0, skip: 0 }
  for (const s of sources) {
    totals.rows += s.rows
    totals.duplicates += s.duplicates
    totals.skip += s.skip
  }
  if (config !== null) {
    totals.rows += config.rows
    totals.skip += config.skip
  }
  return totals
}

/**
 * Resolves the home the migration converts: an explicit `--home` override
 * (absolute-only), else the shared read-side resolution chain.
 * @param home The `--home` override, when given.
 * @param env Environment for the default resolution.
 * @returns The absolute home directory.
 */
function resolveMigrateHome(
  home: string | undefined,
  env: Record<string, string | undefined>,
): string {
  if (home !== undefined) {
    if (!path.isAbsolute(home)) {
      throw new Error(`migrate: --home must be an absolute path, got "${home}"`)
    }
    return home
  }
  return resolveHome(env)
}

/**
 * Resolves the user-level config file path, or null when it does not exist.
 * @param env Environment providing `TURNSTILE_CONFIG`.
 * @returns The absolute path, or null.
 */
function configFilePath(env: Record<string, string | undefined>): string | null {
  const p = env.TURNSTILE_CONFIG ?? CONFIG_PATH
  return isRegularFile(p) ? p : null
}

/**
 * Runs the live migration against one opened database: converts every
 * unrecorded source, converts the config file once, and verifies the
 * converted chains.
 * @param home The resolved home (the database lives at its root).
 * @param sources The discovered sources.
 * @param configPath The config file path, or null when absent.
 * @param env Environment for the config read.
 * @returns The migration report.
 */
function liveMigrate(
  home: string,
  sources: LegacySource[],
  configPath: string | null,
  env: Record<string, string | undefined>,
): MigrateReport {
  const opened = openDatabase(path.join(home, DATABASE_FILE_NAME))
  try {
    const reports = migrateAllRoots(opened.store, sources)
    const config = convertConfigMeta(opened.store, configPath, env)
    return {
      dryRun: false,
      sources: reports,
      config,
      totals: totalsOf(reports, config),
      verify: verifyConverted(opened.store),
    }
  } finally {
    opened.close()
  }
}

/**
 * Converts every unrecorded source, grouped per legacy root: a source
 * recorded in its root's `meta` row is skipped, and the meta stamp lands
 * after each source so a run interrupted between sources re-runs only the
 * unrecorded ones.
 * @param store The storage port to write through.
 * @param sources The discovered sources.
 * @returns The per-source summaries, in discovery order.
 */
function migrateAllRoots(store: JournalStore, sources: LegacySource[]): SourceReport[] {
  const seen = new Set<string>()
  const epochRoots: EpochRootMap = new Map()
  const reports: SourceReport[] = []
  for (const [root, rootSources] of groupByRoot(sources)) {
    const completed = completedSources(store, root)
    for (const source of rootSources) {
      if (completed.has(source.path)) {
        reports.push({ ...emptyReport(source), already: true })
        continue
      }
      reports.push(convertSource(store, source, seen, epochRoots))
      completed.add(source.path)
      stampMigrationMeta(store, root, completed)
    }
  }
  return reports
}

/**
 * Groups the discovered sources by root, preserving discovery order.
 * @param sources The discovered sources.
 * @returns The per-root source lists.
 */
function groupByRoot(sources: readonly LegacySource[]): Map<string, LegacySource[]> {
  const byRoot = new Map<string, LegacySource[]>()
  for (const s of sources) {
    const list = byRoot.get(s.root)
    if (list === undefined) byRoot.set(s.root, [s])
    else list.push(s)
  }
  return byRoot
}

/**
 * Converts the config file once, guarding with its own `meta` row.
 * @param store The storage port to write through.
 * @param configPath The config file path, or null when absent.
 * @param env Environment for the config read.
 * @returns The config conversion summary, or null when there is no file.
 */
function convertConfigMeta(
  store: JournalStore,
  configPath: string | null,
  env: Record<string, string | undefined>,
): ConfigReport | null {
  if (configPath === null) return null
  if (store.getMeta(`migration:${configPath}`) !== null) {
    return { path: configPath, rows: 0, skip: 0, already: true }
  }
  const converted = convertConfigFile(store, env)
  store.setMeta(`migration:${configPath}`, "1")
  return converted === null
    ? { path: configPath, rows: 0, skip: 0, already: false }
    : { path: configPath, rows: converted.rows, skip: converted.skip, already: false }
}

/**
 * Counts what a dry run would convert, without opening or writing the
 * database: the same planning path as the live run (including the dedup
 * set), so the listing is exactly what a live run converts.
 * @param sources The discovered sources.
 * @param configPath The config file path, or null when absent.
 * @param env Environment for the config read.
 * @returns The dry-run report.
 */
function dryRunReport(
  sources: LegacySource[],
  configPath: string | null,
  env: Record<string, string | undefined>,
): MigrateReport {
  const seen = new Set<string>()
  const reports = sources.map((s) => dryRunSource(s, seen))
  const config = configPath === null ? null : dryRunConfig(configPath, env)
  return { dryRun: true, sources: reports, config, totals: totalsOf(reports, config), verify: null }
}

/**
 * Counts the config file's convertible keys without writing.
 * @param configPath The config file path.
 * @param env Environment for the config read.
 * @returns The would-be config summary, or null when the file holds no
 *     JSON object.
 */
function dryRunConfig(
  configPath: string,
  env: Record<string, string | undefined>,
): ConfigReport | null {
  const cfg = loadConfigFile(env)
  if (cfg === null) return null
  const keys = Object.keys(cfg)
  return {
    path: configPath,
    rows: keys.filter((k) => k !== "home" && k !== "metricsDir").length,
    skip: keys.filter((k) => k === "home" || k === "metricsDir").length,
    already: false,
  }
}

/**
 * Counts one source's convertible rows without writing: the entries kinds
 * plan through the chain simulation the live run uses, the other kinds
 * through the same prepare functions the live run writes through.
 * @param source The source to count.
 * @param seen The run's dedup set.
 * @returns The source's would-be summary.
 */
function dryRunSource(source: LegacySource, seen: Set<string>): SourceReport {
  if (source.kind === "entries") return dryRunEntriesSource(source, seen)
  // The early return above narrows the kind to the non-entry union; the
  // destructure carries the narrowed kind into the non-entry shape.
  const { kind, ...rest } = source
  return dryRunNonEntrySource({ ...rest, kind }, seen)
}

/**
 * Counts one entries source's convertible rows without writing, planning
 * through the same chain simulation and dedup keys as the live run.
 * @param source The entries source to count.
 * @param seen The run's dedup set.
 * @returns The source's would-be summary.
 */
function dryRunEntriesSource(source: LegacySource, seen: Set<string>): SourceReport {
  const report = emptyReport(source)
  const harness = source.harness
  // Entries sources always carry the family key (see convertEntriesSource).
  const family = source.family as string
  const sim: ChainSim = { prevHash: null, seq: 0, epochIndex: 0, windowHashes: [] }
  const epochRoots: EpochRootMap = new Map()
  const headerTs = mtimeIso(source.path)
  for (const line of source.generations.flatMap(readFileLines)) {
    const parsed = parseEntryLine(line, harness === "claude-code")
    const planned = planConvertedRow(sim, harness, family, parsed, seen, headerTs)
    if (planned === null) {
      report.duplicates += 1
      continue
    }
    advanceChain(sim, planned, harness, family, epochRoots)
    if (planned.skip) report.skip += 1
    else report.rows += 1
  }
  return report
}

/**
 * Counts one non-entry source's convertible rows without writing, keying
 * through the same prepare functions the live run writes through, so the
 * listing's keys are exactly the live run's.
 * @param source The non-entry source to count.
 * @param seen The run's dedup set.
 * @returns The source's would-be summary.
 */
function dryRunNonEntrySource(source: NonEntrySource, seen: Set<string>): SourceReport {
  const report = emptyReport(source)
  const epochRoots: EpochRootMap = new Map()
  for (const line of source.generations.flatMap(readFileLines)) {
    const prepared = prepareNonEntryLine(source, line, epochRoots)
    if (prepared === null) {
      report.skip += 1
      continue
    }
    if (seen.has(prepared.key)) {
      report.duplicates += 1
      continue
    }
    seen.add(prepared.key)
    report.rows += 1
  }
  return report
}

/**
 * Runs the migration for one home: discovers the manifest sources across
 * the legacy roots, refuses while a legacy process holds a lock or live
 * pidfile, then either lists what would convert (dry run) or converts
 * through the storage port and verifies the result.
 * @param options The migration options (dry run, home override, env).
 * @returns The migration report.
 * @throws {Error} When a legacy session is live (the message lists the
 *     blocking keys), or the `--home` override is relative.
 */
export async function migrateHome(options: MigrateOptions = {}): Promise<MigrateReport> {
  const env = options.env ?? process.env
  const home = resolveMigrateHome(options.home, env)
  const explicit = options.home !== undefined || isExplicitHome(env)
  const sources = discoverLegacySources(home, env, explicit)
  const blockers = findLiveBlockers(sources)
  if (blockers.length > 0) {
    throw new Error(
      `turnstile: refusing to migrate while legacy sessions are live: ${blockers.join(", ")}`,
    )
  }
  const configPath = configFilePath(env)
  return options.dryRun === true
    ? dryRunReport(sources, configPath, env)
    : liveMigrate(home, sources, configPath, env)
}

/**
 * Renders the migration report as plain-language lines.
 * @param report The report to render.
 * @returns The human-readable report text (no trailing newline).
 */
export function formatMigrateReport(report: MigrateReport): string {
  const lines: string[] = []
  if (report.dryRun) lines.push("dry run: nothing written; the listing below is what converts")
  for (const s of report.sources) {
    lines.push(
      `${s.already ? "already migrated" : "migrated"} ${s.path} ` +
        `(harness=${s.harness}, family=${s.family}): ` +
        `${s.rows} rows, ${s.duplicates} duplicates, ${s.skip} skipped`,
    )
  }
  if (report.config !== null) {
    lines.push(
      `${report.config.already ? "already migrated" : "migrated"} config ${report.config.path}: ` +
        `${report.config.rows} keys, ${report.config.skip} skipped`,
    )
  }
  lines.push(
    `totals: ${report.totals.rows} rows, ${report.totals.duplicates} duplicates, ` +
      `${report.totals.skip} skipped`,
  )
  if (report.verify !== null) {
    lines.push(
      report.verify.ok
        ? "verify: ok (every converted family folds clean)"
        : `verify: broken families: ${report.verify.broken.join("; ")}`,
    )
  }
  return lines.join("\n")
}

/**
 * Renders a thrown value as a one-line failure reason: an Error's message,
 * or its string form for anything else. Exported because both arms are part
 * of the CLI's rendered output (the contract test exercises each).
 * @param e The thrown value.
 * @returns The reason text.
 */
export function thrownReason(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/**
 * The migrate CLI entry: parses `--dry-run` and `--home`, runs the engine,
 * prints the report to stdout, and maps failures to a stderr line plus
 * exit 1. The exit code is 3 when the conversion landed but the
 * post-conversion verify folded broken (the report on stdout names the
 * broken families). Unknown arguments are a usage error (exit 2).
 * @param argv The arguments after the program name.
 * @returns The process exit code.
 */
export async function runMigrateCli(argv: readonly string[]): Promise<number> {
  const parsed = parseMigrateArgs(argv)
  if (typeof parsed === "number") return parsed
  try {
    const report = await migrateHome(parsed)
    process.stdout.write(`${formatMigrateReport(report)}\n`)
    return report.verify !== null && !report.verify.ok ? 3 : 0
  } catch (e) {
    process.stderr.write(`migrate: ${thrownReason(e)}\n`)
    return 1
  }
}

/**
 * Parses the migrate CLI arguments.
 * @param argv The arguments after the program name.
 * @returns The options, or the exit code for a usage error.
 */
function parseMigrateArgs(argv: readonly string[]): MigrateOptions | number {
  const options: MigrateOptions = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--dry-run") {
      options.dryRun = true
    } else if (arg === "--home") {
      const value = argv[i + 1]
      if (value === undefined) return usageError("--home expects a directory argument")
      options.home = value
      i += 1
    } else if (arg.startsWith("--home=")) {
      options.home = arg.slice("--home=".length)
    } else {
      return usageError(`unknown argument "${arg}"`)
    }
  }
  return options
}

/**
 * Builds a migrate usage error (exit 2).
 * @param reason The problem with the arguments.
 * @returns The exit code.
 */
function usageError(reason: string): number {
  process.stderr.write(
    `migrate: ${reason}\nusage: opencode-turnstile migrate [--dry-run] [--home <dir>]\n`,
  )
  return 2
}
