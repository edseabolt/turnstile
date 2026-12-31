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
 * convert-not-move: existing database rows are never touched, and legacy
 * files are deleted only by the explicit `--prune` pass (`migrate-prune.ts`),
 * which removes exactly the sources the meta rows record as converted, after
 * the same run's verify folds clean. Idempotency lives in `meta` rows keyed
 * `migration:<root>`; a source recorded there is skipped on a re-run only
 * while its content is unchanged since the stamp (the stamp carries the size
 * and mtime fingerprint captured before the converter read the file), so a
 * source that grew after its stamp re-runs and the existing rows dedup. The
 * engine refuses to run while a legacy process holds a pidfile or lock over a
 * manifest file.
 */

import * as fs from "node:fs"
import * as path from "node:path"
import * as zlib from "node:zlib"

import { openDatabase } from "./db.ts"
import { canonicalJson, merkleRoot, recordHash, sha256Hex16 } from "./chain.ts"
import { now } from "../util/time.ts"
import { REPLAY_SESSION_RE } from "./db-journaler.ts"
import { DATABASE_FILE_NAME } from "./journal.ts"
import { defaultConfigPath } from "../config/config.ts"
import { absentAnchoredRefs, familyLabel, foldAllFamilies } from "./verify.ts"
import { isKnownConfigKey } from "./config-store.ts"
import {
  applyPrune,
  captureFingerprints,
  collectPrunePlan,
  emptyMigrationStamp,
  fingerprintsMatch,
  formatPruneLines,
  migrationMetaKey,
  readMigrationStamp,
  sourceFingerprint,
  stampConfigMeta,
  stampMigrationMeta,
  thrownReason,
} from "./migrate-prune.ts"
import type {
  ConfigConversionStamp,
  MigrationStamp,
  PruneReport,
  SourceFingerprint,
} from "./migrate-prune.ts"
import {
  configFileHome,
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
  EntryRow,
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

/** A discovered user-config source: the config file as a guard-discovery
 * item, so a config-only install (config file, no journal files) trips the
 * migration guard. It never flows through the journal kind dispatch: the
 * conversion stays with the separate `configPath` dispatch
 * (`convertConfigMeta`), which stamps the same `migration:<path>` meta row
 * this source's `root` makes the guard check. */
export interface ConfigSource {
  /** The kind discriminator (distinct from every `LegacyKind`). */
  kind: "config"
  /** The idempotency root the guard checks: the config file path itself, so
   *  the guard's `migration:<root>` lookup reads the meta row the config
   *  conversion stamps (`migration:<configPath>`). */
  root: string
  /** Absolute path of the config file. */
  path: string
}

/** Anything `discoverLegacySources` can return: a journal-kind source or the
 * config-file source. */
export type DiscoveredSource = LegacySource | ConfigSource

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
  /** Generation files that could not be read (a corrupt gzip archive, a
   * vanished file): each contributes zero rows, and the count keeps the
   * summary honest about the gap. */
  unreadable: number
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
  /** Keys ignored because no config-schema key bears the name: a row the
   *  loader would silently drop, so the report counts it instead of
   *  overstating what survived. */
  unknown: number
  /** True when the file was already migrated and was not re-read. */
  already: boolean
}

/** The migration report: per-source summaries, totals, and (live runs only)
 * the post-conversion chain verdicts. */
export interface MigrateReport {
  /** True when nothing was written (the `--dry-run` listing). */
  dryRun: boolean
  /** Per-source summaries, in conversion order (entries families first,
   * then the other kinds; discovery order within each class). */
  sources: SourceReport[]
  /** The user config file's conversion, or null when there is none. */
  config: ConfigReport | null
  /** Sum over the per-source summaries. */
  totals: { rows: number; duplicates: number; skip: number; unreadable: number }
  /** Post-conversion verify: ok when every family folds clean; live runs
   * only (null on a dry run). */
  verify: { ok: boolean; broken: string[] } | null
  /** The prune section, or null when `--prune` was not passed. */
  prune: PruneReport | null
}

/** Options for {@link migrateHome}. */
export interface MigrateOptions {
  /** List what would convert without writing anything. */
  dryRun?: boolean
  /** Delete the sources the meta rows record as converted, after the verify
   * folds ok. */
  prune?: boolean
  /** Absolute home override (the `--home` flag); resolved from the
   * environment when unset. */
  home?: string
  /** Environment to consult; defaults to `process.env`. */
  env?: Record<string, string | undefined>
}

/** One converted epoch's recomputed chain values (the anchor re-point
 * target). */
type EpochRoot = { root: string; head: string }

/** The recomputed epoch roots per converted family, keyed
 * `<harness>/<family>` then epoch index: migrated anchor rows re-point at
 * these so verify stays ok across the cut. */
type EpochRootMap = Map<string, Map<number, EpochRoot>>

/** The database fallback an anchor re-point consults when the run's
 * epoch-root map holds no entry for the anchor's family: the family's
 * committed `chain-epoch` rows, read through the storage port. Null when
 * there is no store to read (the dry-run count). */
type DbEpochRootLookup = (harness: string, family: string, epoch: number) => EpochRoot | null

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
 * @returns The non-empty lines, oldest-first, or null when the file cannot
 *     be read (the caller counts the generation as unreadable).
 */
function readFileLines(file: string): string[] | null {
  try {
    const raw = fs.readFileSync(file)
    const text = file.endsWith(".gz") ? zlib.gunzipSync(raw).toString("utf8") : raw.toString("utf8")
    return text.split("\n").filter((line) => line.length > 0)
  } catch {
    return null
  }
}

/**
 * Reads a source's generation files oldest-first, appending each readable
 * generation's lines and counting the unreadable ones (a corrupt gzip
 * archive contributes zero rows; the count keeps the summary honest).
 * @param generations The generation files, oldest-first.
 * @param report The summary whose `unreadable` count to advance.
 * @returns The readable lines, oldest-first.
 */
function readGenerationLines(generations: readonly string[], report: SourceReport): string[] {
  const lines: string[] = []
  for (const file of generations) {
    const read = readFileLines(file)
    if (read === null) report.unreadable += 1
    else lines.push(...read)
  }
  return lines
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
 * Builds the legacy discovery roots in the fixed resolution order: the
 * resolved home (with the old explicit flat layout only when the home is
 * explicit), the config-file home the runtime refuses to honor (a
 * pre-0.20 install's journals live there; it is explicit by construction),
 * the pre-upgrade default tree, and the pre-rename default tree. The one
 * root list discovery walks and the prune pass consumes.
 * @param home The resolved turnstile home.
 * @param env Environment for the config-file home and the legacy default
 *     trees.
 * @param explicit Whether the home came from an explicit source.
 * @returns The roots, each with the harness for its flat files (null when
 *     the layout has none).
 */
function legacyDiscoveryRoots(
  home: string,
  env: Record<string, string | undefined>,
  explicit: boolean,
): Array<{ root: string; flat: string | null }> {
  const fileHome = configFileHome(env)
  return [
    { root: home, flat: explicit ? "opencode" : null },
    ...(fileHome !== null ? [{ root: fileHome, flat: "opencode" }] : []),
    { root: oldDefaultMetricsDir(env), flat: "opencode" },
    { root: legacyDefaultMetricsDir(env), flat: "opencode" },
  ]
}

/**
 * Discovers the migratable legacy sources: the manifest applied to each
 * legacy root in the fixed resolution order (resolved home, with the old
 * explicit flat layout only when the home is explicit; then the config-file
 * home the runtime refuses to honor; then the pre-upgrade default tree;
 * then the pre-rename default tree), plus the user config file as a
 * {@link ConfigSource} when it exists, so a config-only install trips the
 * migration guard. A path appearing as two roots is visited once.
 * @param home The resolved turnstile home.
 * @param env Environment for the legacy default trees, explicit-source
 *     detection, and the config file path.
 * @param explicit Whether the home came from an explicit source; defaults
 *     to the shared detection (an explicit `--home` override passes true).
 * @returns The discovered sources, in resolution order (the config source
 *     last).
 */
export function discoverLegacySources(
  home: string,
  env: Record<string, string | undefined>,
  explicit: boolean = isExplicitHome(env),
): DiscoveredSource[] {
  const seen = new Set<string>()
  const sources: DiscoveredSource[] = []
  for (const r of legacyDiscoveryRoots(home, env, explicit)) {
    if (seen.has(r.root)) continue
    seen.add(r.root)
    sources.push(...treeSources(r.root, r.flat))
  }
  const configPath = configFilePath(env)
  if (configPath !== null) sources.push({ kind: "config", root: configPath, path: configPath })
  return sources
}

/**
 * Classifies a `kill(pid, 0)` failure: `EPERM` means the process exists but
 * the caller may not signal it (the Windows case), so it is alive; anything
 * else (notably `ESRCH`) means dead.
 * @param e The thrown error.
 * @returns Whether the failed probe still implies a live process.
 */
export function isAliveErrno(e: unknown): boolean {
  return (e as NodeJS.ErrnoException).code === "EPERM"
}

/**
 * The liveness probe over `kill(pid, 0)`: signals nothing but reports
 * reachability, so the migration can tell a live legacy holder from a
 * crashed one's leftover pidfile.
 * @param pid The pid to probe.
 * @returns Whether the pid belongs to a live process.
 */
export function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return isAliveErrno(e)
  }
}

/**
 * Parses a legacy pidfile's text into its holder pid. Anything that is not a
 * JSON object carrying a positive integer pid is unparseable (and so
 * stealable: it never blocks the migration).
 * @param text The pidfile text (may be `null` when unreadable).
 * @returns The holder pid, or `null` when unparseable.
 */
export function readHolderPid(text: string | null): number | null {
  if (text === null) return null
  try {
    const v: unknown = JSON.parse(text)
    if (typeof v !== "object" || v === null) return null
    const pid = (v as Record<string, unknown>)["pid"]
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

/**
 * Names the legacy session keys a live process is holding: a `.lock` mkdir
 * mutex over a manifest file whose mtime is inside the lock protocol's
 * staleness bound, or a `.pidlock` pidfile whose holder pid is still alive.
 * A stale mutex (a crashed holder's, stealable by the legacy protocol), a
 * dead pidfile holder, or an unparseable pidfile never blocks. Config
 * sources carry no legacy locks and are skipped.
 * @param sources The discovered sources to inspect.
 * @returns One human-readable blocker per live hold, empty when none.
 */
function findLiveBlockers(sources: readonly DiscoveredSource[]): string[] {
  const blockers: string[] = []
  for (const s of sources) {
    if (s.kind === "config") continue
    const label = s.family ?? s.kind
    if (isFreshLock(`${s.path}.lock`)) blockers.push(`${label} (${s.path}.lock)`)
    const pid = readHolderPid(readTextFile(`${s.path}.pidlock`))
    if (pid !== null && pidIsAlive(pid)) blockers.push(`${label} (${s.path}.pidlock)`)
  }
  return blockers
}

/**
 * Staleness bound for the legacy `.lock` mkdir mutex: a mutex older than
 * this marks a crashed holder the legacy protocol steals by, so it never
 * blocks a migration.
 */
const LEGACY_LOCK_STALE_MS = 10_000

/**
 * Whether a `.lock` mutex is inside the staleness bound the legacy lock
 * protocol steals by: a fresher mutex may be a live holder, an older one is
 * a crashed holder's leftover (the removal remedy the protocol itself uses).
 * @param lock The mutex directory path.
 * @returns True when the mutex exists and is not yet stale.
 */
function isFreshLock(lock: string): boolean {
  try {
    return Date.now() - fs.statSync(lock).mtimeMs < LEGACY_LOCK_STALE_MS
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
 * Builds the stable dedup identity key of a `migrate-skip` carrier: the raw
 * unparseable line. The carrier's timestamp is the migration time, so the
 * line is the only stable identity; keying on it makes a re-run after a
 * lost meta stamp dedup the carrier instead of appending it a second time.
 * @param harness The harness data key.
 * @param family The family key.
 * @param raw The raw unparseable line.
 * @returns The dedup key.
 */
function skipCarrierKey(harness: string, family: string, raw: string): string {
  return dedupKey(harness, family, "", "migrate-skip", raw)
}

/**
 * Builds the stable dedup identity key of a `cc-snapshot` synthetic row: the
 * snapshot header's seven fields. The row's timestamp is the sink file's
 * modification time, which a later touch would change, so the header content
 * is the stable identity a re-run dedups by.
 * @param harness The harness data key.
 * @param family The family key.
 * @param header The parsed snapshot header.
 * @returns The dedup key.
 */
function ccSnapshotKey(harness: string, family: string, header: Record<string, unknown>): string {
  return dedupKey(harness, family, "", "cc-snapshot", canonicalJson(header))
}

/**
 * Builds the stable dedup identity key of a `chain-epoch` row: the row's
 * timestamp plus the epoch it declares. The row's root and head cannot be
 * part of the identity: conversion recomputes both over the re-chained
 * window, so they differ between a source and its rebrand-era copy (whose
 * data rows dedup, leaving an empty window behind). Two legacy epoch rows
 * that close the same epoch at the same timestamp are the same row, and the
 * anchors table is likewise keyed per epoch, so one surviving row per
 * `(family, ts, epoch)` matches what the database can hold.
 * @param harness The harness data key.
 * @param family The family key.
 * @param ts The row timestamp.
 * @param epoch The epoch the row declares (non-numeric degrades to "").
 * @returns The dedup key.
 */
function epochRowKey(harness: string, family: string, ts: string, epoch: unknown): string {
  return dedupKey(
    harness,
    family,
    ts,
    "chain-epoch",
    typeof epoch === "number" ? `epoch=${epoch}` : "",
  )
}

/**
 * Plans one skip carrier: the unparseable line rides chained as an inert
 * `migrate-skip` row stamped at migration time, so line counts reconcile.
 * The carrier dedups by its raw line (see {@link skipCarrierKey}), so a
 * re-run after a lost meta stamp does not append it twice.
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
 * Claims a dedup key in the run's seen set: the first claim is a row to
 * convert, a repeated claim (a rebrand-era copy, or a re-run after a lost
 * meta stamp) is a duplicate.
 * @param seen The run's dedup set (mutated on a first claim).
 * @param key The dedup key.
 * @returns True when the key was newly claimed.
 */
function claimDedupKey(seen: Set<string>, key: string): boolean {
  if (seen.has(key)) return false
  seen.add(key)
  return true
}

/**
 * Plans one skip carrier's conversion: claims the raw line's stable identity
 * key, then builds the inert chained row (see {@link planSkipRow}).
 * @param sim The family's chain state.
 * @param harness The harness data key.
 * @param family The family key.
 * @param raw The raw unparseable line.
 * @param seen The run's dedup set (mutated when the carrier is planned).
 * @returns The planned row, or null when the carrier is a duplicate.
 */
function planSkipCarrier(
  sim: ChainSim,
  harness: string,
  family: string,
  raw: string,
  seen: Set<string>,
): PlannedRow | null {
  if (!claimDedupKey(seen, skipCarrierKey(harness, family, raw))) return null
  return planSkipRow(sim, raw)
}

/**
 * Plans one snapshot header's conversion: claims the header's stable
 * identity key, then builds the family's synthetic first row (see
 * {@link planCcHeaderRow}).
 * @param sim The family's chain state.
 * @param harness The harness data key.
 * @param family The family key.
 * @param header The parsed snapshot header.
 * @param seen The run's dedup set (mutated when the row is planned).
 * @param headerTs The snapshot-header timestamp (the sink file's
 *     modification time).
 * @returns The planned row, or null when the header is a duplicate.
 */
function planSnapshotCarrier(
  sim: ChainSim,
  harness: string,
  family: string,
  header: Record<string, unknown>,
  seen: Set<string>,
  headerTs: string,
): PlannedRow | null {
  if (!claimDedupKey(seen, ccSnapshotKey(harness, family, header))) return null
  return planCcHeaderRow(sim, header, headerTs)
}

/**
 * Plans one data row's conversion: re-chains the payload (epoch rows
 * re-rooted over the open window), claims the row's dedup key (epoch rows by
 * their legacy identity, data rows by payload), and stamps the legacy
 * provenance hash on the family's first row.
 * @param sim The family's chain state.
 * @param harness The harness data key.
 * @param family The family key.
 * @param parsed The parsed row with its original timestamp.
 * @param seen The run's dedup set (mutated when the row is planned).
 * @returns The planned row, or null when the row is a duplicate.
 */
function planDataRow(
  sim: ChainSim,
  harness: string,
  family: string,
  parsed: { row: Record<string, unknown>; ts: string },
  seen: Set<string>,
): PlannedRow | null {
  const type = typeof parsed.row.type === "string" ? parsed.row.type : ""
  const payloadObj = epochAdjusted(parsed.row, sim)
  const payload = canonicalJson(payloadObj)
  const key =
    type === "chain-epoch"
      ? epochRowKey(harness, family, parsed.ts, parsed.row.epoch)
      : dedupKey(harness, family, parsed.ts, type, payload)
  if (!claimDedupKey(seen, key)) return null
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
 * Plans one line's conversion against the family's chain state: re-chains
 * the row (original timestamp, payload canonicalized, epoch rows re-rooted
 * over the re-chained window), seeds a Claude Code snapshot header as the
 * family's synthetic first row, dedups rebrand-era copies against the run's
 * seen set, and stamps the trust-root marker on the family's first row.
 * Every planned shape dedups through the `seen` set: data rows by payload,
 * epoch rows by their legacy identity (see {@link epochRowKey}), and the
 * skip carriers and snapshot rows by their stable content identities, so a
 * re-run after a lost meta stamp re-appends none of them.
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
  if (parsed.kind === "skip") return planSkipCarrier(sim, harness, family, parsed.raw, seen)
  if (parsed.kind === "cc-header") {
    return planSnapshotCarrier(sim, harness, family, parsed.row, seen, headerTs)
  }
  return planDataRow(sim, harness, family, parsed, seen)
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
  const key = familyLabel(harness, family)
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
  const lines = readGenerationLines(source.generations, report)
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
 * Marks a family's existing database rows in the run's dedup set: a row the
 * database already holds (an earlier run whose meta stamp was lost) is
 * skipped as a duplicate instead of appended a second time. Besides each
 * row's payload key, the row types whose conversion payload is not stable
 * across runs (the skip carriers, the snapshot rows, and the re-rooted epoch
 * rows) also mark their stable identity key, which is what a re-run's
 * planning computes (see {@link existingRowIdentityKey}).
 * @param rows The family's existing rows.
 * @param harness The harness data key.
 * @param family The family key.
 * @param seen The run's dedup set (mutated).
 */
function markRowsSeen(
  rows: readonly EntryRow[],
  harness: string,
  family: string,
  seen: Set<string>,
): void {
  for (const existing of rows) {
    seen.add(dedupKey(harness, family, existing.ts, existing.type, existing.payload))
    const identity = existingRowIdentityKey(existing, harness, family)
    if (identity !== null) seen.add(identity)
  }
}

/**
 * Marks the family's existing database rows in the run's dedup set, reading
 * them inside the caller's write unit.
 * @param tx The transaction-scoped write view.
 * @param harness The harness data key.
 * @param family The family key.
 * @param seen The run's dedup set (mutated).
 */
function markExistingRows(tx: WriteTx, harness: string, family: string, seen: Set<string>): void {
  markRowsSeen(tx.readEntries({ harness, family }), harness, family, seen)
}

/**
 * Builds the stable identity key an existing row must dedup against, when
 * the row's conversion payload is not stable across runs: a `migrate-skip`
 * carrier by its raw line, a `cc-snapshot` row by its snapshot header, and a
 * `chain-epoch` row by its declared epoch (the stored payload carries the
 * recomputed root and head, which a re-run recomputes again). Other types
 * convert byte-identically, so their payload key already matches.
 * @param existing The stored row.
 * @param harness The harness data key.
 * @param family The family key.
 * @returns The identity key, or null when the type needs none (or the
 *     stored payload is too damaged to recover its identity from).
 */
function existingRowIdentityKey(
  existing: EntryRow,
  harness: string,
  family: string,
): string | null {
  const row = parseJsonObject(existing.payload)
  if (row === null) return null
  if (existing.type === "migrate-skip") {
    return typeof row.line === "string" ? skipCarrierKey(harness, family, row.line) : null
  }
  if (existing.type === "cc-snapshot") {
    const snapshot = row.snapshot
    return snapshot !== null && typeof snapshot === "object" && !Array.isArray(snapshot)
      ? ccSnapshotKey(harness, family, snapshot as Record<string, unknown>)
      : null
  }
  if (existing.type === "chain-epoch") return epochRowKey(harness, family, existing.ts, row.epoch)
  return null
}

/** A family's conversion head after its lines: how many rows landed and
 * the last inserted row's hash. */
interface EntryHead {
  /** How many rows landed. */
  inserted: number
  /** The last inserted row's hash (empty when none landed). */
  headHash: string
}

/**
 * Converts each line in order inside the caller's write unit and returns
 * the family's conversion head.
 * @param lines The family's raw lines, oldest-first.
 * @param convertLine Converts one line inside the caller's write unit and
 *     returns the inserted row's hash, or null when it was a duplicate.
 * @returns The head after the last landed row.
 */
function convertEntryHead(
  lines: readonly string[],
  convertLine: (line: string) => string | null,
): EntryHead {
  const head: EntryHead = { inserted: 0, headHash: "" }
  for (const line of lines) {
    const hash = convertLine(line)
    if (hash === null) continue
    head.inserted += 1
    head.headHash = hash
  }
  return head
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
  const head = convertEntryHead(lines, (line) =>
    convertOneEntryLine(tx, harness, family, line, sim, seen, epochRoots, report, headerTs),
  )
  writeAdvancedHead(tx, harness, family, sim, head.headHash, head.inserted)
}

/**
 * Converts one line inside the caller's write unit: plans it, counts a
 * duplicate, or inserts it and advances the family's chain state.
 * @param tx The transaction-scoped write view.
 * @param harness The harness data key.
 * @param family The family key.
 * @param line The raw line.
 * @param sim The family's chain state (advanced when the row lands).
 * @param seen The run's dedup set.
 * @param epochRoots The run's epoch-root map.
 * @param report The summary to mutate.
 * @param headerTs The snapshot-header timestamp for Claude Code sinks.
 * @returns The inserted row's hash, or null when the line was a duplicate.
 */
function convertOneEntryLine(
  tx: WriteTx,
  harness: string,
  family: string,
  line: string,
  sim: ChainSim,
  seen: Set<string>,
  epochRoots: EpochRootMap,
  report: SourceReport,
  headerTs: string,
): string | null {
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
    return null
  }
  advanceChain(sim, planned, harness, family, epochRoots)
  sim.seq = tx.insertEntry({ harness, family, ...plannedEntry(planned) }).seq
  if (planned.skip) report.skip += 1
  else report.rows += 1
  return planned.hash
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
    unreadable: 0,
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
 * Builds the dedup key of one anchor record: the database's natural
 * `(harness, source, epoch, sink)` identity, the key `recordAnchor` no-ops
 * on. Shared by the prepare step and the existing-row marking, so a re-run
 * after a lost meta stamp dedups the anchor instead of re-recording it.
 * @param ref The anchor row (the converted shape the port writes).
 * @returns The dedup key.
 */
function anchorRefKey(ref: AnchorRow): string {
  return [ref.harness, ref.source, ref.epoch, ref.sink].join("\u0000")
}

/**
 * Builds the dedup key of one evidence bundle: the content-addressed
 * `(harness, session, bundle_id)` identity the port's `recordEvidence`
 * no-ops on. Shared by the prepare step and the existing-row marking.
 * @param harness The harness data key.
 * @param sessionID The bundle's session ID.
 * @param bundleID The recomputed content-addressed bundle ID.
 * @returns The dedup key.
 */
function evidenceBundleKey(harness: string, sessionID: string, bundleID: string): string {
  return [harness, sessionID, bundleID].join("\u0000")
}

/**
 * Parses one anchors line into its dedup key and anchor row: the composite
 * source label, the session-state sink the file-world store published to,
 * and the converted family's recomputed epoch root and head when available.
 * @param source The anchors source the line belongs to.
 * @param line The raw line.
 * @param epochRoots The run's epoch-root map.
 * @param fromDb The database fallback lookup, or null when there is no
 *     store to read (the dry-run count).
 * @returns The prepared record, or null when the line is not a usable
 *     anchor row.
 */
function prepareAnchorLine(
  source: LegacySource,
  line: string,
  epochRoots: EpochRootMap,
  fromDb: DbEpochRootLookup | null,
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
  const ref = anchorRefOf(source.harness, row, epochRoots, fromDb)
  return { key: anchorRefKey(ref), record: { kind: "anchors", row: ref } }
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
  const bundleID = sha256Hex16(doc)
  return {
    key: evidenceBundleKey(source.harness, row.sessionID, bundleID),
    record: {
      kind: "evidence",
      row: {
        harness: source.harness,
        sessionID: row.sessionID,
        bundleID,
        createdAt: typeof row.ts === "string" ? row.ts : now(),
        recordedAt: null,
        doc,
      },
    },
  }
}

/**
 * Parses one approval sidecar line into its dedup key and approval row. The
 * key is the record's field tuple: identical re-copies of an already
 * converted record (rebrand-era copies) dedup, while two different records
 * under one content key both convert, and the database's upsert (keyed per
 * `(harness, project, key)`, the sidecar's `(project, plan)` identity plus
 * the content key) makes the last one win within one identity. The tuple
 * joins the raw sidecar values with NUL separators without escaping, so a
 * NUL-bearing sidecar value could in principle collide two tuples (a
 * property new to the field tuple; the old canonical-JSON key's JSON
 * escaping prevented it). The fields are shape-validated downstream, and a
 * collision keeps the first line and drops the second as a duplicate, where
 * the old key let the upsert's last-wins decide, so the values are joined
 * as-is.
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
  const scheme = row.scheme === "spec" ? "spec" : null
  return {
    key: `${source.harness}\u0000${String(row.project)}\u0000${String(row.key)}\u0000${String(row.name)}\u0000${scheme ?? ""}`,
    record: {
      kind: "approvals",
      row: {
        harness: source.harness,
        project: String(row.project),
        key: String(row.key),
        name: String(row.name),
        scheme,
        updatedAt: now(),
        // Sidecars carry no creation time and no plan text: the first
        // write the database can prove stands in for the former, and the
        // plan stays null until the plan is re-recorded. No provenance:
        // a sidecar record predates the column.
        createdAt: now(),
        plan: null,
        provenance: null,
        names: [],
      },
    },
  }
}

/**
 * Dispatches one non-entry line to its kind's prepare function.
 * @param source The source the line belongs to.
 * @param line The raw line.
 * @param epochRoots The run's epoch-root map (anchor re-pointing).
 * @param fromDb The database fallback lookup for anchor re-pointing, or
 *     null when there is no store to read (the dry-run count).
 * @returns The prepared record, or null when the line is not usable.
 */
function prepareNonEntryLine(
  source: NonEntrySource,
  line: string,
  epochRoots: EpochRootMap,
  fromDb: DbEpochRootLookup | null,
): PreparedLine<PreparedRecord> | null {
  switch (source.kind) {
    case "anchors":
      return prepareAnchorLine(source, line, epochRoots, fromDb)
    case "trace":
      return prepareTraceLine(source, line)
    case "evidence":
      return prepareEvidenceLine(source, line)
    case "approvals":
      return prepareApprovalLine(source, line)
  }
}

/**
 * Marks a non-entry kind's existing database rows in the run's dedup set: a
 * row the database already holds (an earlier run whose meta stamp was lost)
 * is counted as a duplicate instead of written a second time. For trace rows
 * the re-append would be permanent (the table has no unique key); for the
 * anchor and evidence kinds the store would silently no-op while the summary
 * counted a converted row. The approvals kind has no port enumeration; its
 * records are compared per record at write time (see
 * {@link approvalRecordStored}).
 * @param store The storage port to read through.
 * @param kind The non-entry kind to mark.
 * @param seen The run's dedup set (mutated).
 */
function markExistingNonEntryRows(
  store: JournalStore,
  kind: NonEntrySource["kind"],
  seen: Set<string>,
): void {
  if (kind === "anchors") {
    for (const ref of store.anchorsForVerify()) seen.add(anchorRefKey(ref))
  } else if (kind === "evidence") {
    for (const b of store.evidenceBundles()) {
      seen.add(evidenceBundleKey(b.harness, b.sessionID, b.bundleID))
    }
  } else if (kind === "trace") {
    for (const t of store.readTrace()) seen.add(traceKey(t.harness, t))
  }
}

/**
 * Whether the database already holds the approval record a prepared line
 * converts to: the upsert is last-wins, so re-writing an identical record
 * would be a silent no-op the summary would count as a converted row. The
 * comparison is the record's name and scheme (project and key are the lookup
 * identity and already equal), so a re-run after a lost meta stamp counts
 * the record a duplicate instead of re-upserting it.
 * @param store The storage port to read through.
 * @param row The approval row the line converts to.
 * @returns True when a record with the same name and scheme is already
 *     stored under the row's `(harness, project, key)` identity.
 */
function approvalRecordStored(store: JournalStore, row: ApprovalRow): boolean {
  const stored = store.getApproval(row.harness, row.project, row.key)
  return stored !== null && stored.name === row.name && stored.scheme === row.scheme
}

/** What one non-entry line's claim decided: the line was unusable, the
 * record was already present, or the record landed. */
type ClaimVerdict = "skip" | "duplicate" | "row"

/**
 * Claims one prepared non-entry line in the run's dedup set: the shared
 * skip/duplicate decision behind the live conversion and the dry-run count,
 * so both paths apply the same per-line rules. A first claim marks the key
 * seen, and an approval whose identical record is already stored counts as
 * a duplicate (the upsert would be a silent no-op).
 * @param store The storage port to read through, or null when the home has
 *     no database yet.
 * @param write The live path's write, or null on a dry run (nothing lands).
 * @param prepared The prepared line, or null when the line is not a usable
 *     record.
 * @param seen The run's dedup set (mutated on a first claim).
 * @returns "skip" for an unusable line, "duplicate" when the record is
 *     already present, "row" when the record landed (live) or would land
 *     (dry run).
 */
function claimPreparedRecord(
  store: JournalStore | null,
  write: ((record: PreparedRecord) => void) | null,
  prepared: PreparedLine<PreparedRecord> | null,
  seen: Set<string>,
): ClaimVerdict {
  if (prepared === null) return "skip"
  if (seen.has(prepared.key)) return "duplicate"
  seen.add(prepared.key)
  if (
    store !== null &&
    prepared.record.kind === "approvals" &&
    approvalRecordStored(store, prepared.record.row)
  ) {
    return "duplicate"
  }
  if (write !== null) write(prepared.record)
  return "row"
}

/**
 * Adds one line's claim verdict to the source's summary.
 * @param report The summary to mutate.
 * @param verdict The verdict claimed for one line.
 */
function countClaimVerdict(report: SourceReport, verdict: ClaimVerdict): void {
  if (verdict === "row") report.rows += 1
  else if (verdict === "skip") report.skip += 1
  else report.duplicates += 1
}

/**
 * Converts one non-entry source: parses and keys every line through the
 * shared prepare functions, marks the kind's existing database rows so a
 * re-run after a lost meta stamp counts them as duplicates, and claims and
 * writes each new record through the shared claim path.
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
  const fromDb = dbEpochRootLookup(store)
  markExistingNonEntryRows(store, source.kind, seen)
  const write = (record: PreparedRecord): void => writePreparedRecord(store, record)
  for (const line of readGenerationLines(source.generations, report)) {
    const prepared = prepareNonEntryLine(source, line, epochRoots, fromDb)
    countClaimVerdict(report, claimPreparedRecord(store, write, prepared, seen))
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
 * family's recomputed epoch root and head when available. The re-point
 * consults the run's epoch-root map first; when the map holds no entry for
 * the anchor's family (a re-run after a crash between the family's
 * conversion and the anchors source's conversion: the family is already
 * recorded, so this run did not recompute its roots), the fallback reads
 * the family's committed `chain-epoch` rows from the database instead. The
 * anchor keeps its declared values only when neither source knows the
 * epoch, so a stale legacy root never persists on a re-run.
 * @param harness The harness data key.
 * @param row The parsed legacy anchor row.
 * @param epochRoots The run's epoch-root map.
 * @param fromDb The database fallback lookup, or null when there is no
 *     store to read (the dry-run count).
 * @returns The anchor row to record.
 */
function anchorRefOf(
  harness: string,
  row: Record<string, unknown>,
  epochRoots: EpochRootMap,
  fromDb: DbEpochRootLookup | null,
): AnchorRow {
  const family = String(row.source)
  const epoch = row.epoch as number
  const converted =
    epochRoots.get(familyLabel(harness, family))?.get(epoch) ??
    (fromDb === null ? null : fromDb(harness, family, epoch))
  return {
    harness,
    source: familyLabel(harness, family),
    epoch,
    sink: "session-state",
    root: converted?.root ?? (typeof row.root === "string" ? row.root : ""),
    head: converted?.head ?? (typeof row.head === "string" ? row.head : ""),
    ts: typeof row.ts === "string" ? row.ts : now(),
  }
}

/**
 * Reads a family's committed `chain-epoch` rows from the database and
 * indexes their recomputed roots and heads by the epoch each payload
 * declares. A row whose payload is too damaged to recover the three fields
 * from contributes nothing, so the anchors for such an epoch keep their
 * declared values instead of recording a corrupt re-point.
 * @param store The storage port to read through.
 * @param harness The harness data key.
 * @param family The family key.
 * @returns The epoch-root index (empty when the family holds no usable
 *     `chain-epoch` rows).
 */
function epochRootsFromDb(
  store: JournalStore,
  harness: string,
  family: string,
): Map<number, EpochRoot> {
  const roots = new Map<number, EpochRoot>()
  for (const existing of store.readEntries({ harness, family })) {
    const payload = parseJsonObject(existing.payload)
    if (
      existing.type !== "chain-epoch" ||
      payload === null ||
      typeof payload.epoch !== "number" ||
      typeof payload.root !== "string" ||
      typeof payload.head !== "string"
    ) {
      continue
    }
    roots.set(payload.epoch, { root: payload.root, head: payload.head })
  }
  return roots
}

/**
 * Builds the database fallback lookup for one anchors source's conversion:
 * each family's committed epoch rows are read once and memoized, so every
 * anchor line for the family reuses the index instead of re-reading it.
 * @param store The storage port to read through.
 * @returns The lookup: the family's committed epoch root, or null when the
 *     database holds no usable `chain-epoch` row for the epoch.
 */
function dbEpochRootLookup(store: JournalStore): DbEpochRootLookup {
  const cache = new Map<string, Map<number, EpochRoot>>()
  return (harness, family, epoch) => {
    const key = familyLabel(harness, family)
    let roots = cache.get(key)
    if (roots === undefined) {
      roots = epochRootsFromDb(store, harness, family)
      cache.set(key, roots)
    }
    return roots.get(epoch) ?? null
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
 * are ignored: the database layer never carries the home. Keys no config
 * schema key bears are skipped too (counted as unknown): a converted typo
 * key would be a row the loader silently drops, so the migration refuses it
 * and the report says what did not survive.
 * @param store The storage port to write through.
 * @param env Environment providing `TURNSTILE_CONFIG`.
 * @returns The conversion summary, or null when the file is absent,
 *     unreadable, or not a JSON object.
 */
function convertConfigFile(
  store: JournalStore,
  env: Record<string, string | undefined>,
): { rows: number; skip: number; unknown: number } | null {
  const cfg = loadConfigFile(env)
  if (cfg === null) return null
  let rows = 0
  let skip = 0
  let unknown = 0
  for (const [key, value] of Object.entries(cfg)) {
    if (key === "home" || key === "metricsDir") {
      skip += 1
      continue
    }
    if (!isKnownConfigKey(key)) {
      unknown += 1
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
  return { rows, skip, unknown }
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
  const totals = { rows: 0, duplicates: 0, skip: 0, unreadable: 0 }
  for (const s of sources) {
    totals.rows += s.rows
    totals.duplicates += s.duplicates
    totals.skip += s.skip
    totals.unreadable += s.unreadable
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
 * `TURNSTILE_CONFIG` wins when set; the default comes from
 * `defaultConfigPath`, the same env-derived derivation the config loader's
 * file layer uses, so discovery and the loader agree on one default.
 * @param env Environment providing `TURNSTILE_CONFIG` and `HOME`.
 * @returns The absolute path, or null.
 */
function configFilePath(env: Record<string, string | undefined>): string | null {
  const p = env.TURNSTILE_CONFIG ?? defaultConfigPath(env)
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
 * @param prune Whether the `--prune` pass runs after a clean verify.
 * @param explicit Whether the home was set explicitly (an explicit `--home`
 *     override or an explicit home env var), as discovery resolved it.
 * @returns The migration report.
 */
function liveMigrate(
  home: string,
  sources: LegacySource[],
  configPath: string | null,
  env: Record<string, string | undefined>,
  prune: boolean,
  explicit: boolean,
): MigrateReport {
  const opened = openDatabase(path.join(home, DATABASE_FILE_NAME))
  try {
    const reports = migrateAllRoots(opened.store, sources)
    const config = convertConfigMeta(opened.store, configPath, env)
    const verify = verifyConverted(opened.store)
    return {
      dryRun: false,
      sources: reports,
      config,
      totals: totalsOf(reports, config),
      verify,
      prune: livePruneSection(
        opened.store,
        home,
        env,
        sources,
        configPath,
        prune,
        verify,
        explicit,
      ),
    }
  } finally {
    opened.close()
  }
}

/**
 * Builds the live run's prune section: null when `--prune` was not passed, a
 * skipped section when the verify folded broken (nothing is deleted), and
 * otherwise the deletion pass over the meta-recorded candidates.
 * @param store The storage port to read the stamps through.
 * @param home The resolved home.
 * @param env Environment for the legacy root resolution.
 * @param sources The discovered journal sources.
 * @param configPath The config file path, or null when absent.
 * @param enabled Whether `--prune` was passed.
 * @param verify The run's post-conversion verify summary.
 * @param explicit Whether the home was set explicitly (an explicit `--home`
 *     override or an explicit home env var), as discovery resolved it.
 * @returns The prune section, or null.
 */
function livePruneSection(
  store: JournalStore,
  home: string,
  env: Record<string, string | undefined>,
  sources: readonly LegacySource[],
  configPath: string | null,
  enabled: boolean,
  verify: { ok: boolean; broken: string[] },
  explicit: boolean,
): PruneReport | null {
  if (!enabled) return null
  if (!verify.ok) {
    return {
      dryRun: false,
      skipped: "verify not ok; nothing deleted",
      deleted: [],
      gone: [],
      kept: [],
      dirs: [],
      errors: [],
    }
  }
  return runPrunePass(store, home, env, sources, configPath, false, explicit)
}

/**
 * Builds the prune inputs both run modes share: the legacy roots in the same
 * resolution order discovery walks (the full list, not just the roots that
 * still hold files, so a re-run after a prune reads the rows of roots whose
 * files are already gone), and the discovered source paths plus the config
 * path.
 * @param home The resolved home.
 * @param env Environment for the config-file home and the legacy default
 *     trees.
 * @param sources The discovered journal sources.
 * @param configPath The config file path, or null when absent.
 * @param explicit Whether the home was set explicitly (an explicit `--home`
 *     override or an explicit home env var), as discovery resolved it.
 * @returns The roots and the discovered paths.
 */
function pruneInputs(
  home: string,
  env: Record<string, string | undefined>,
  sources: readonly LegacySource[],
  configPath: string | null,
  explicit: boolean,
): { roots: string[]; discoveredPaths: string[] } {
  const roots = [...new Set(legacyDiscoveryRoots(home, env, explicit).map((r) => r.root))]
  const discoveredPaths = new Set(sources.map((s) => s.path))
  if (configPath !== null) discoveredPaths.add(configPath)
  return { roots, discoveredPaths: [...discoveredPaths] }
}

/**
 * Collects the prune plan from the meta stamps and runs the pass over it.
 * @param store The storage port to read the stamps through, or null when
 *     there is no database to consult.
 * @param home The resolved home.
 * @param env Environment for the legacy root resolution.
 * @param sources The discovered journal sources.
 * @param configPath The config file path, or null when absent.
 * @param dryRun True when the pass lists instead of deletes.
 * @param explicit Whether the home was set explicitly (an explicit `--home`
 *     override or an explicit home env var), as discovery resolved it.
 * @returns The prune report.
 */
function runPrunePass(
  store: JournalStore | null,
  home: string,
  env: Record<string, string | undefined>,
  sources: readonly LegacySource[],
  configPath: string | null,
  dryRun: boolean,
  explicit: boolean,
): PruneReport {
  const { roots, discoveredPaths } = pruneInputs(home, env, sources, configPath, explicit)
  const plan = collectPrunePlan(store, roots, configPath, discoveredPaths)
  return applyPrune(plan, { dryRun, home, roots })
}

/**
 * Reads a root's recorded migration stamp once per run: the returned stamp is
 * cached and accumulates the paths and fingerprints this run converts, so the
 * meta stamp is rewritten with the full state after each source (see
 * {@link stampMigrationMeta}).
 * @param store The storage port to read through.
 * @param cache The run's per-root cache (mutated on a first read).
 * @param root The legacy root.
 * @returns The root's cached stamp.
 */
function migrationStampCached(
  store: JournalStore,
  cache: Map<string, MigrationStamp>,
  root: string,
): MigrationStamp {
  let stamp = cache.get(root)
  if (stamp === undefined) {
    stamp = readMigrationStamp(store, root)
    cache.set(root, stamp)
  }
  return stamp
}

/**
 * Whether a meta-recorded source is skipped on a re-run: every kind but
 * approvals, and only when the file's content is unchanged since the stamp.
 * The approvals sidecar re-runs because its per-record dedup (a stored row
 * with the same name and scheme counts as a duplicate, see
 * {@link approvalRecordStored}) makes the conversion idempotent, and skipping
 * it would strand records the sidecar gained after its home's migration run
 * (a ledger version that still wrote the sidecar while entries lived in the
 * database leaves exactly that window): the meta stamp would hide them from
 * every later run and the plan gate would re-block them as never approved.
 * The content check compares the stamp's fingerprint against a fresh stat, so
 * a source that grew after its stamp (a still-open legacy session appended
 * rows) re-runs and the database's existing rows dedup; a legacy path-only
 * stamp reads as unverified and re-runs once, which is the recovery path for
 * a home whose rows were appended after an older engine's conversion.
 * @param source The candidate source.
 * @param stamp The root's recorded migration stamp.
 * @returns True when the source is recorded, its kind skips on a re-run, and
 *     its content is unchanged since the stamp.
 */
function recordedAndSkippable(source: LegacySource, stamp: MigrationStamp): boolean {
  if (source.kind === "approvals") return false
  if (!stamp.paths.has(source.path)) return false
  return fingerprintsMatch(stamp.fps.get(source.path), sourceFingerprint(source.path))
}

/**
 * Converts every unrecorded source in the given list, preserving its order:
 * the list arrives entries-first ordered (see {@link orderForConversion}),
 * and no per-root regrouping may re-interleave it, or an anchor would
 * convert before a family that sits under a different legacy root and keep
 * a stale legacy root the verify fold then reports as reforged. A source
 * recorded in its root's `meta` row is skipped (the approvals sidecar
 * excepted, see {@link recordedAndSkippable}), and the meta stamp lands
 * after each source so a run interrupted between sources re-runs only the
 * unrecorded ones.
 * @param store The storage port to write through.
 * @param sources The discovered sources, entries-first ordered.
 * @returns The per-source summaries, in conversion order.
 */
function migrateAllRoots(store: JournalStore, sources: LegacySource[]): SourceReport[] {
  const seen = new Set<string>()
  const epochRoots: EpochRootMap = new Map()
  const stamps = new Map<string, MigrationStamp>()
  const reports: SourceReport[] = []
  for (const source of sources) {
    const stamp = migrationStampCached(store, stamps, source.root)
    if (recordedAndSkippable(source, stamp)) {
      reports.push({ ...emptyReport(source), already: true })
      // A stamp written before generations were recorded names only the
      // current file: union the generations in and re-stamp (purely
      // additive, idempotent) so a later prune deletes them too.
      if (unionGenerations(stamp, source.generations)) {
        stampMigrationMeta(store, source.root, stamp.paths, stamp.fps)
      }
      continue
    }
    // The fingerprints are captured BEFORE the converter reads the files, so
    // the stamp attests the file state the conversion actually read: an
    // append landing in any later window leaves the recorded size below the
    // file's current size, and the next skip or prune decision mismatches.
    const fps = captureFingerprints([source.path, ...source.generations])
    reports.push(convertSource(store, source, seen, epochRoots))
    stampConvertedSource(stamp, source, fps)
    stampMigrationMeta(store, source.root, stamp.paths, stamp.fps)
  }
  return reports
}

/**
 * Records a converted source's paths and their pre-read fingerprints in its
 * root's cached stamp: the current file plus every generation path (the row
 * is rewritten from the cache per source, so every generation path must join
 * the cache before the stamp, or a later source's stamp would drop the
 * earlier sources' generation paths). A path whose capture failed stays
 * path-only, which reads as unverified next run.
 * @param stamp The root's cached stamp (mutated).
 * @param source The converted source.
 * @param fps The pre-read fingerprints captured for the source's files.
 */
function stampConvertedSource(
  stamp: MigrationStamp,
  source: LegacySource,
  fps: ReadonlyMap<string, SourceFingerprint>,
): void {
  stamp.paths.add(source.path)
  for (const g of source.generations) stamp.paths.add(g)
  for (const [p, fp] of fps) stamp.fps.set(p, fp)
}

/**
 * Unions a source's generation paths into a root's cached stamp, capturing
 * each newly added path's fingerprint at skip time (nothing reads the file
 * there, so the stat is safe; a path that cannot be statted stays
 * path-only).
 * @param stamp The root's cached stamp (mutated).
 * @param generations The source's generation paths.
 * @returns True when the stamp gained at least one path (a legacy stamp that
 *     recorded only the current file), false when everything was already
 *     recorded.
 */
function unionGenerations(stamp: MigrationStamp, generations: readonly string[]): boolean {
  const fresh = generations.filter((g) => !stamp.paths.has(g))
  if (fresh.length === 0) return false
  for (const g of fresh) stamp.paths.add(g)
  for (const [p, fp] of captureFingerprints(fresh)) stamp.fps.set(p, fp)
  return true
}

/**
 * Orders the discovered sources for conversion: every entries family first,
 * then the non-entry kinds, each class in discovery order. The partition is
 * global, not per root: an anchors source can reference a family converted
 * under a different legacy root (a rebrand-era copy), and an anchor row
 * re-points at the recomputed epoch root only when the family's epoch rows
 * have already converted in the same run. Without the ordering, an anchor
 * converting ahead of its family keeps its legacy root while the family's
 * epoch row is re-rooted, and verify permanently reports the family
 * reforged.
 * @param sources The discovered sources.
 * @returns The sources ordered entries-first.
 */
function orderForConversion(sources: readonly LegacySource[]): LegacySource[] {
  return [
    ...sources.filter((s) => s.kind === "entries"),
    ...sources.filter((s) => s.kind !== "entries"),
  ]
}

/**
 * Converts the config file once, guarding with its own `meta` row. The stamp
 * records what the conversion attested (the counts of what survived and what
 * was dropped, or a failed parse), not merely that it ran: the prune pass
 * deletes the config file only when the counts show every key survived.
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
  if (store.getMeta(migrationMetaKey(configPath)) !== null) {
    return { path: configPath, rows: 0, skip: 0, unknown: 0, already: true }
  }
  const converted = convertConfigFile(store, env)
  const stamp: ConfigConversionStamp =
    converted === null
      ? { rows: 0, skip: 0, unknown: 0, failed: true }
      : { rows: converted.rows, skip: converted.skip, unknown: converted.unknown, failed: false }
  stampConfigMeta(store, configPath, stamp)
  return converted === null
    ? { path: configPath, rows: 0, skip: 0, unknown: 0, already: false }
    : {
        path: configPath,
        rows: converted.rows,
        skip: converted.skip,
        unknown: converted.unknown,
        already: false,
      }
}

/**
 * Counts what a dry run would convert, without writing the database: the
 * same planning path as the live run (including the dedup set), so the
 * listing is exactly what a live run converts. When the home's database
 * already exists, it is opened read-only (never created, never written) to
 * consult the migration meta stamps and the existing rows, so an
 * already-migrated home's dry run reports `already` and the dedup counts
 * the live run would produce.
 * @param home The resolved home (the database lives at its root).
 * @param sources The discovered sources.
 * @param configPath The config file path, or null when absent.
 * @param env Environment for the config read.
 * @param prune Whether the `--prune` listing is built.
 * @param explicit Whether the home was set explicitly (an explicit `--home`
 *     override or an explicit home env var), as discovery resolved it.
 * @returns The dry-run report.
 */
function dryRunReport(
  home: string,
  sources: LegacySource[],
  configPath: string | null,
  env: Record<string, string | undefined>,
  prune: boolean,
  explicit: boolean,
): MigrateReport {
  const dbPath = path.join(home, DATABASE_FILE_NAME)
  const opened = isRegularFile(dbPath) ? openDatabase(dbPath, { readOnly: true }) : null
  try {
    const store = opened?.store ?? null
    const pruneSection = prune
      ? runPrunePass(store, home, env, sources, configPath, true, explicit)
      : null
    return dryRunAgainst(sources, configPath, env, store, pruneSection)
  } finally {
    opened?.close()
  }
}

/**
 * Builds the dry-run report against an optional read-only store: sources
 * recorded as migrated report `already` with zero counts (the approvals
 * sidecar excepted, see {@link recordedAndSkippable}: it re-runs and its
 * already-stored records count as duplicates), and the sources seed the
 * dedup set from the rows the database already holds, exactly as the live
 * run's conversions mark them. The listing follows the same entries-first
 * order the live run converts in (no per-root regrouping), so an anchor's
 * listing reflects its family's conversion either way.
 * @param sources The discovered sources, entries-first ordered.
 * @param configPath The config file path, or null when absent.
 * @param env Environment for the config read.
 * @param store The read-only store to consult, or null when the home has
 *     no database yet (a fresh install's dry run).
 * @param pruneSection The run's prune listing, or null when `--prune` was
 *     not passed.
 * @returns The dry-run report.
 */
function dryRunAgainst(
  sources: LegacySource[],
  configPath: string | null,
  env: Record<string, string | undefined>,
  store: JournalStore | null,
  pruneSection: PruneReport | null,
): MigrateReport {
  const seen = new Set<string>()
  const reports: SourceReport[] = []
  const stamps = new Map<string, MigrationStamp>()
  for (const source of sources) {
    const stamp =
      store === null ? emptyMigrationStamp() : migrationStampCached(store, stamps, source.root)
    if (recordedAndSkippable(source, stamp)) {
      reports.push({ ...emptyReport(source), already: true })
      continue
    }
    reports.push(dryRunSource(store, source, seen))
  }
  const config = configPath === null ? null : dryRunConfig(configPath, env, store)
  return {
    dryRun: true,
    sources: reports,
    config,
    totals: totalsOf(reports, config),
    verify: null,
    prune: pruneSection,
  }
}

/**
 * Counts the config file's convertible keys without writing. An
 * already-migrated file (its meta stamp is present) reports `already` with
 * zero counts, like the live run's guarded conversion.
 * @param configPath The config file path.
 * @param env Environment for the config read.
 * @param store The read-only store to consult, or null when the home has
 *     no database yet.
 * @returns The would-be config summary, or null when the file holds no
 *     JSON object.
 */
function dryRunConfig(
  configPath: string,
  env: Record<string, string | undefined>,
  store: JournalStore | null,
): ConfigReport | null {
  if (store !== null && store.getMeta(migrationMetaKey(configPath)) !== null) {
    return { path: configPath, rows: 0, skip: 0, unknown: 0, already: true }
  }
  const cfg = loadConfigFile(env)
  if (cfg === null) return null
  const keys = Object.keys(cfg)
  return {
    path: configPath,
    rows: keys.filter((k) => isKnownConfigKey(k) && k !== "home" && k !== "metricsDir").length,
    skip: keys.filter((k) => k === "home" || k === "metricsDir").length,
    unknown: keys.filter((k) => !isKnownConfigKey(k)).length,
    already: false,
  }
}

/**
 * Counts one source's convertible rows without writing: the entries kinds
 * plan through the chain simulation the live run uses, the other kinds
 * through the same prepare functions the live run writes through.
 * @param store The read-only store to consult for existing rows, or null
 *     when the home has no database yet.
 * @param source The source to count.
 * @param seen The run's dedup set.
 * @returns The source's would-be summary.
 */
function dryRunSource(
  store: JournalStore | null,
  source: LegacySource,
  seen: Set<string>,
): SourceReport {
  if (source.kind === "entries") return dryRunEntriesSource(store, source, seen)
  // The early return above narrows the kind to the non-entry union; the
  // destructure carries the narrowed kind into the non-entry shape.
  const { kind, ...rest } = source
  return dryRunNonEntrySource(store, { ...rest, kind }, seen)
}

/**
 * Counts one entries source's convertible rows without writing, planning
 * through the same chain simulation and dedup keys as the live run. The
 * rows the database already holds for the family seed the dedup set first,
 * exactly as the live run's conversion marks them.
 * @param store The read-only store to consult for existing rows, or null
 *     when the home has no database yet.
 * @param source The entries source to count.
 * @param seen The run's dedup set.
 * @returns The source's would-be summary.
 */
function dryRunEntriesSource(
  store: JournalStore | null,
  source: LegacySource,
  seen: Set<string>,
): SourceReport {
  const report = emptyReport(source)
  const harness = source.harness
  // Entries sources always carry the family key (see convertEntriesSource).
  const family = source.family as string
  if (store !== null) {
    markRowsSeen(store.readEntries({ harness, family }), harness, family, seen)
  }
  const sim: ChainSim = { prevHash: null, seq: 0, epochIndex: 0, windowHashes: [] }
  const epochRoots: EpochRootMap = new Map()
  const headerTs = mtimeIso(source.path)
  for (const line of readGenerationLines(source.generations, report)) {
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
 * Counts one non-entry source's convertible rows without writing, claiming
 * each line through the same shared path the live run writes through, so
 * the listing's counts are exactly the live run's. The kind's existing
 * database rows seed the dedup set first, exactly as the live run's
 * conversion marks them, and an approval whose identical record is already
 * stored counts as a duplicate the same way.
 * @param store The read-only store to consult for existing rows, or null
 *     when the home has no database yet.
 * @param source The non-entry source to count.
 * @param seen The run's dedup set.
 * @returns The source's would-be summary.
 */
function dryRunNonEntrySource(
  store: JournalStore | null,
  source: NonEntrySource,
  seen: Set<string>,
): SourceReport {
  const report = emptyReport(source)
  const epochRoots: EpochRootMap = new Map()
  if (store !== null) markExistingNonEntryRows(store, source.kind, seen)
  for (const line of readGenerationLines(source.generations, report)) {
    // The dry run writes nothing, so the anchor re-point has no database
    // fallback to consult (the dedup key excludes the root and head, so the
    // counts match the live run's either way).
    const prepared = prepareNonEntryLine(source, line, epochRoots, null)
    countClaimVerdict(report, claimPreparedRecord(store, null, prepared, seen))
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
  // The config source converts through the separate configPath dispatch
  // (convertConfigMeta), never the journal kind dispatch: it is filtered out
  // here so orderForConversion and the converters see journal sources only.
  const journalSources = sources.filter((s): s is LegacySource => s.kind !== "config")
  const ordered = orderForConversion(journalSources)
  return options.dryRun === true
    ? dryRunReport(home, ordered, configPath, env, options.prune === true, explicit)
    : liveMigrate(home, ordered, configPath, env, options.prune === true, explicit)
}

/**
 * Renders one source's summary line.
 * @param s The source summary to render.
 * @returns The line.
 */
function formatSourceReportLine(s: SourceReport): string {
  return (
    `${s.already ? "already migrated" : "migrated"} ${s.path} ` +
    `(harness=${s.harness}, family=${s.family}): ` +
    `${s.rows} rows, ${s.duplicates} duplicates, ${s.skip} skipped` +
    (s.unreadable > 0 ? `, ${s.unreadable} generations unreadable` : "")
  )
}

/**
 * Renders the migration report as plain-language lines.
 * @param report The report to render.
 * @returns The human-readable report text (no trailing newline).
 */
export function formatMigrateReport(report: MigrateReport): string {
  const lines: string[] = []
  if (report.dryRun) lines.push("dry run: nothing written; the listing below is what converts")
  for (const s of report.sources) lines.push(formatSourceReportLine(s))
  if (report.config !== null) {
    lines.push(
      `${report.config.already ? "already migrated" : "migrated"} config ${report.config.path}: ` +
        `${report.config.rows} keys, ${report.config.skip} skipped` +
        (report.config.unknown > 0 ? `, ${report.config.unknown} unknown keys ignored` : ""),
    )
  }
  lines.push(
    `totals: ${report.totals.rows} rows, ${report.totals.duplicates} duplicates, ` +
      `${report.totals.skip} skipped` +
      (report.totals.unreadable > 0 ? `, ${report.totals.unreadable} generations unreadable` : ""),
  )
  if (report.verify !== null) {
    lines.push(
      report.verify.ok
        ? "verify: ok (every converted family folds clean)"
        : `verify: not ok: ${report.verify.broken.join("; ")}`,
    )
  }
  if (report.prune !== null) lines.push(...formatPruneLines(report.prune))
  return lines.join("\n")
}

/**
 * The migrate CLI entry: parses `--dry-run`, `--prune`, and `--home`, runs
 * the engine, prints the report to stdout, and maps failures to a stderr
 * line plus exit 1. The exit code is 3 when the conversion landed but the
 * post-conversion verify folded broken (the report on stdout names the
 * broken families), and 4 when `--prune` ran and recorded per-path deletion
 * errors (the deleted paths are named in the report). Unknown arguments are
 * a usage error (exit 2).
 * @param argv The arguments after the program name.
 * @returns The process exit code.
 */
export async function runMigrateCli(argv: readonly string[]): Promise<number> {
  const parsed = parseMigrateArgs(argv)
  if (typeof parsed === "number") return parsed
  try {
    const report = await migrateHome(parsed)
    process.stdout.write(`${formatMigrateReport(report)}\n`)
    if (report.verify !== null && !report.verify.ok) return 3
    if (report.prune !== null && !report.prune.dryRun && report.prune.errors.length > 0) return 4
    return 0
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
    } else if (arg === "--prune") {
      options.prune = true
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
    `migrate: ${reason}\nusage: opencode-turnstile migrate [--dry-run] [--prune] [--home <dir>]\n`,
  )
  return 2
}
