/**
 * @fileoverview The `migration:<path>` meta record (the idempotency contract
 * shared by the migration engine, the dry run, and the startup guard) and the
 * `migrate --prune` pass that deletes exactly the sources that record names,
 * after a clean verify. Each stamp carries, per recorded path, the content
 * fingerprint (size and modification time) captured when the converter read
 * the file; the engine's skip decision and the prune pass's deletion check
 * that fingerprint against a fresh stat, so a source that grew after its
 * stamp re-runs instead of being skipped and deleted. The pass deletes
 * recorded files one at a time (never a whole tree), removes only the
 * directories it emptied, and never removes the resolved turnstile home (the
 * directory holding `turnstile.db`).
 */

import * as fs from "node:fs"
import * as path from "node:path"

import type { JournalStore } from "./store.ts"

/** The detail recorded for a recorded path that is not an absolute path. */
const NOT_ABSOLUTE_DETAIL = "not an absolute path; skipped"

/** The detail recorded for a recorded path that exists but is not a regular
 * file (a directory, a socket): it is never deleted, and never recursively. */
const NOT_REGULAR_DETAIL = "not a regular file; skipped"

/**
 * Builds the meta key a migration stamp is stored under: the one spelling of
 * the key shared by the engine's stamp, the dry-run and guard reads, and the
 * prune pass.
 * @param p The path the stamp scopes to (a legacy root or the config file).
 * @returns The meta key.
 */
export function migrationMetaKey(p: string): string {
  return `migration:${p}`
}

/** The content fingerprint recorded for a stamped path at stamp time: the
 * file state the converter read, checked against a fresh stat on every later
 * skip and prune-deletion decision. */
export interface SourceFingerprint {
  /** File size in bytes. */
  size: number
  /** Modification time in ms (the stat value, JSON-exact on round-trip). */
  mtimeMs: number
}

/**
 * Stats a path for its content fingerprint, or null when it is absent or
 * unreadable (a vanished file has nothing to attest).
 * @param p The file path.
 * @returns The fingerprint, or null when the stat fails.
 */
export function sourceFingerprint(p: string): SourceFingerprint | null {
  try {
    const st = fs.statSync(p)
    return { size: st.size, mtimeMs: st.mtimeMs }
  } catch {
    return null
  }
}

/**
 * Whether a recorded source may be skipped: both sides must be present and
 * equal field for field. An undefined recorded value (a legacy path-only
 * stamp) and a null current value (the file vanished) both read as
 * unverified, so the source re-runs and the stamp is refreshed.
 * @param recorded The fingerprint the stamp recorded, or undefined when the
 *     stamp named the path without one.
 * @param current The file's fresh fingerprint, or null when it cannot be
 *     statted.
 * @returns True when both fingerprints are present and equal field for
 *     field.
 */
export function fingerprintsMatch(
  recorded: SourceFingerprint | undefined,
  current: SourceFingerprint | null,
): boolean {
  if (recorded === undefined || current === null) return false
  return recorded.size === current.size && recorded.mtimeMs === current.mtimeMs
}

/**
 * Captures fingerprints for every path that stats, skipping the rest: the
 * capture the engine takes immediately before the converter reads the files,
 * so the stamp it feeds attests the file state the conversion actually read.
 * A path the capture skipped is recorded path-only, which reads as
 * unverified on the next run.
 * @param paths The paths to stat.
 * @returns The captured fingerprints, keyed by path.
 */
export function captureFingerprints(paths: readonly string[]): Map<string, SourceFingerprint> {
  const fps = new Map<string, SourceFingerprint>()
  for (const p of paths) {
    const fp = sourceFingerprint(p)
    if (fp !== null) fps.set(p, fp)
  }
  return fps
}

/** One root's recorded migration state: the converted paths plus the
 * fingerprints taken when each path was stamped. */
export interface MigrationStamp {
  /** The recorded source paths (the current files and their generations). */
  paths: Set<string>
  /** The per-path fingerprints; a recorded path without an entry is
   * path-only (it could not be statted) and reads as unverified. */
  fps: Map<string, SourceFingerprint>
}

/**
 * Builds the empty stamp: nothing recorded, nothing attested.
 * @returns The empty stamp.
 */
export function emptyMigrationStamp(): MigrationStamp {
  return { paths: new Set(), fps: new Map() }
}

/**
 * Parses one recorded fingerprint: only a well-formed `{size, mtimeMs}`
 * entry parses, so a corrupted value reads as no fingerprint.
 * @param v The parsed JSON value.
 * @returns The fingerprint, or null when malformed.
 */
function parseFingerprint(v: unknown): SourceFingerprint | null {
  if (typeof v !== "object" || v === null) return null
  const s = v as Record<string, unknown>
  if (typeof s.size !== "number" || typeof s.mtimeMs !== "number") return null
  return { size: s.size, mtimeMs: s.mtimeMs }
}

/**
 * Parses a migration stamp's value: a JSON array (the legacy path-only
 * shape) yields paths with no fingerprints; an object yields its `paths`
 * strings and its well-formed `fps` entries; anything else, including an
 * object without a `paths` array, yields empty.
 * @param v The parsed JSON value.
 * @returns The stamp.
 */
function parseStampValue(v: unknown): MigrationStamp {
  if (Array.isArray(v)) {
    return { paths: new Set(v.filter((p): p is string => typeof p === "string")), fps: new Map() }
  }
  if (typeof v !== "object" || v === null) return emptyMigrationStamp()
  const s = v as Record<string, unknown>
  if (!Array.isArray(s.paths)) return emptyMigrationStamp()
  const stamp: MigrationStamp = {
    paths: new Set(s.paths.filter((p): p is string => typeof p === "string")),
    fps: new Map(),
  }
  if (typeof s.fps === "object" && s.fps !== null) {
    for (const [p, fp] of Object.entries(s.fps)) {
      const parsed = parseFingerprint(fp)
      if (parsed !== null) stamp.fps.set(p, parsed)
    }
  }
  return stamp
}

/**
 * Reads a root's recorded migration state from its `meta` row: the converted
 * paths and the fingerprints stamped with them. A missing, corrupted, or
 * legacy-shaped row reads as unrecorded or unverified, never as an error.
 * @param store The storage port to read through.
 * @param root The legacy root.
 * @returns The root's stamp.
 */
export function readMigrationStamp(store: JournalStore, root: string): MigrationStamp {
  const raw = store.getMeta(migrationMetaKey(root))
  if (raw === null) return emptyMigrationStamp()
  try {
    return parseStampValue(JSON.parse(raw))
  } catch {
    return emptyMigrationStamp()
  }
}

/**
 * Reads a root's already-migrated source paths from its `meta` row.
 * @param store The storage port to read through.
 * @param root The legacy root.
 * @returns The recorded source paths (empty when unrecorded or corrupted).
 */
export function completedSources(store: JournalStore, root: string): Set<string> {
  return readMigrationStamp(store, root).paths
}

/**
 * Stamps a root's `migration:<root>` meta row with the full set of converted
 * source paths and the fingerprints captured for them: the current file plus
 * every rotated generation and gzip archive the source converted (the caller
 * unions `source.path` with `source.generations`), so a home with rotation
 * history prunes completely. A path without a fingerprint entry is recorded
 * path-only (it could not be statted), which reads as unverified next run.
 * @param store The storage port to write through.
 * @param root The legacy root.
 * @param paths Every source path converted for the root so far.
 * @param fps The per-path fingerprints captured when the paths were
 *     converted.
 */
export function stampMigrationMeta(
  store: JournalStore,
  root: string,
  paths: ReadonlySet<string>,
  fps: ReadonlyMap<string, SourceFingerprint>,
): void {
  store.setMeta(
    migrationMetaKey(root),
    JSON.stringify({ paths: [...paths], fps: Object.fromEntries(fps) }),
  )
}

/** What a config conversion attested: the counts of what the conversion
 * preserved and dropped, and whether the file parsed at all. The engine's
 * config conversion writes it; the prune pass reads it to decide whether the
 * config file may be deleted. */
export interface ConfigConversionStamp {
  /** Keys written as `layer = 'migrated'` rows. */
  rows: number
  /** Keys dropped because the database layer never carries them (the
   * home-resolving keys). */
  skip: number
  /** Keys dropped because no config-schema key bears the name. */
  unknown: number
  /** True when the file could not be parsed at all: nothing is attested. */
  failed: boolean
}

/**
 * Stamps the config file's `migration:<configPath>` meta row with the
 * conversion's attestation (the counts JSON). The startup guard reads only
 * the row's existence, so any value keeps a migrated config-only install
 * passing; the prune pass reads the counts to gate the deletion.
 * @param store The storage port to write through.
 * @param configPath The config file path.
 * @param stamp What the conversion attested.
 */
export function stampConfigMeta(
  store: JournalStore,
  configPath: string,
  stamp: ConfigConversionStamp,
): void {
  store.setMeta(migrationMetaKey(configPath), JSON.stringify(stamp))
}

/**
 * Whether a config stamp attests full preservation: the file parsed, and
 * every key it held survived the conversion (nothing skipped as a
 * home-resolving key, nothing unknown). A legacy `"1"` stamp (written before
 * the counts were recorded) and a corrupted row attest nothing, so both read
 * as not preserved and the prune pass keeps the file.
 * @param raw The meta row's raw value, or null when absent.
 * @returns True when the stamp attests full preservation.
 */
export function configStampPreserved(raw: string | null): boolean {
  if (raw === null) return false
  try {
    const v: unknown = JSON.parse(raw)
    if (typeof v !== "object" || v === null) return false
    const s = v as Record<string, unknown>
    if (s.failed === true) return false
    return s.skip === 0 && s.unknown === 0
  } catch {
    return false
  }
}

/** The prune section of the migration report: what the pass deleted (or
 * would delete), what it left, and every per-path error. */
export interface PruneReport {
  /** True when the section lists, not deletes (the `--dry-run` listing). */
  dryRun: boolean
  /** Why nothing ran (a broken verify); null when the pass ran or listed. */
  skipped: string | null
  /** Recorded paths deleted (the would-delete set on a dry run). */
  deleted: string[]
  /** Recorded paths already absent. */
  gone: string[]
  /** Discovered paths that survive: no stamp, a config stamp that does not
   * attest full preservation, or a journal source whose content changed
   * after its stamp. */
  kept: string[]
  /** Emptied directories removed, bottom-up. */
  dirs: string[]
  /** Per-path failures: the path and what went wrong. */
  errors: Array<{ path: string; detail: string }>
}

/** The prune candidate plan {@link collectPrunePlan} builds and
 * {@link applyPrune} consumes. */
export interface PrunePlan {
  /** Recorded absolute paths to delete (deduped). */
  candidates: string[]
  /** Per-candidate fingerprints: the deletion-time check compares each
   * against a fresh stat; a candidate without an entry (the config file) is
   * checked exactly as before fingerprints existed. */
  fps: Map<string, SourceFingerprint>
  /** Discovered paths that survive: no stamp, or a config stamp that does
   * not attest full preservation. */
  kept: string[]
  /** Recorded paths that are not absolute: reported, never deleted. */
  invalid: Array<{ path: string; detail: string }>
}

/**
 * Accumulates every root's recorded paths and their stamps' fingerprints into
 * the collector's accumulators. A path recorded by two roots keeps the last
 * stamp's fingerprint: both stamps attest the same file's converted state.
 * @param store The storage port to read the stamps through.
 * @param roots The discovered legacy roots.
 * @param recorded The path accumulator (mutated).
 * @param fps The fingerprint accumulator (mutated).
 */
function collectRootStamps(
  store: JournalStore,
  roots: readonly string[],
  recorded: Set<string>,
  fps: Map<string, SourceFingerprint>,
): void {
  for (const root of roots) {
    const stamp = readMigrationStamp(store, root)
    for (const p of stamp.paths) recorded.add(p)
    for (const [p, fp] of stamp.fps) fps.set(p, fp)
  }
}

/**
 * Collects the prune candidates: the deduped union of every discovered
 * root's recorded paths, plus the config path when its stamp attests full
 * preservation (a config that lost keys in the conversion, or failed to
 * parse, is never deleted). A recorded path that is not an absolute path
 * (checked on the raw recorded string, before any normalization) is routed
 * to the error list, never the candidate set, so a corrupted meta row cannot
 * delete a cwd-relative file.
 * @param store The storage port to read the stamps through, or null when
 *     there is no database to consult (a dry run on a fresh home).
 * @param roots The discovered legacy roots.
 * @param configPath The config file path, or null when absent.
 * @param discoveredPaths The discovered source paths plus the config path.
 * @returns The candidate plan.
 */
export function collectPrunePlan(
  store: JournalStore | null,
  roots: readonly string[],
  configPath: string | null,
  discoveredPaths: readonly string[],
): PrunePlan {
  const recorded = new Set<string>()
  const fps = new Map<string, SourceFingerprint>()
  if (store !== null) collectRootStamps(store, roots, recorded, fps)
  if (
    store !== null &&
    configPath !== null &&
    configStampPreserved(store.getMeta(migrationMetaKey(configPath)))
  ) {
    recorded.add(configPath)
  }
  const candidates: string[] = []
  const invalid: PrunePlan["invalid"] = []
  for (const p of recorded) {
    if (path.isAbsolute(p)) candidates.push(p)
    else invalid.push({ path: p, detail: NOT_ABSOLUTE_DETAIL })
  }
  const candidateSet = new Set(candidates)
  return { candidates, fps, kept: discoveredPaths.filter((p) => !candidateSet.has(p)), invalid }
}

/**
 * Renders a thrown value as a one-line reason: an Error's message, or its
 * string form for anything else. The one reason formatter for the migration
 * surfaces: the prune report's per-path errors and the migrate CLI's failure
 * line both render through it. Exported because both surfaces are part of
 * the rendered output (the contract test exercises each).
 * @param e The thrown value.
 * @returns The reason text.
 */
export function thrownReason(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** One candidate's stat-and-delete outcome. */
type CandidateOutcome =
  | { arm: "deleted"; path: string }
  | { arm: "gone"; path: string }
  | { arm: "kept-changed"; path: string }
  | { arm: "error"; path: string; detail: string }

/**
 * Stats one candidate and classifies it: an absent path is gone, a
 * non-regular existing path is an error, and a regular file whose recorded
 * fingerprint no longer matches the stat just taken is kept (the stamp
 * attests what the converter read, so a mismatch means the file holds rows
 * the database has not seen; the check reuses that stat, so one stat
 * decides). A regular unchanged file is deleted (`rmSync`, never
 * recursive). On a dry run nothing is touched: an existing regular file
 * lands in the would-delete set, and the other arms report the same way a
 * live run would.
 * @param p The resolved candidate path.
 * @param dryRun True when the pass lists instead of deletes.
 * @param expected The fingerprint the stamp recorded for the path, or
 *     undefined when the path carries none (the config file).
 * @returns The outcome.
 */
function classifyRegularFile(
  p: string,
  dryRun: boolean,
  expected: SourceFingerprint | undefined,
): CandidateOutcome {
  let st: fs.Stats
  try {
    st = fs.statSync(p)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { arm: "gone", path: p }
    return { arm: "error", path: p, detail: thrownReason(e) }
  }
  if (!st.isFile()) return { arm: "error", path: p, detail: NOT_REGULAR_DETAIL }
  if (
    expected !== undefined &&
    !fingerprintsMatch(expected, { size: st.size, mtimeMs: st.mtimeMs })
  ) {
    return { arm: "kept-changed", path: p }
  }
  if (dryRun) return { arm: "deleted", path: p }
  try {
    fs.rmSync(p, { force: true })
  } catch (e) {
    return { arm: "error", path: p, detail: thrownReason(e) }
  }
  return { arm: "deleted", path: p }
}

/**
 * Classifies one recorded candidate: the absolute-path invariant is
 * re-checked here, not only in the collector, because it travels with the
 * deletion (a hand-built plan cannot delete a cwd-relative path); the
 * stat-and-classify core then decides the arm.
 * @param raw The recorded candidate path (normalized here for reporting).
 * @param dryRun True when the pass lists instead of deletes.
 * @param expected The fingerprint the stamp recorded for the path, or
 *     undefined when the path carries none.
 * @returns The outcome.
 */
function classifyCandidate(
  raw: string,
  dryRun: boolean,
  expected: SourceFingerprint | undefined,
): CandidateOutcome {
  if (!path.isAbsolute(raw)) return { arm: "error", path: raw, detail: NOT_ABSOLUTE_DETAIL }
  return classifyRegularFile(path.resolve(raw), dryRun, expected)
}

/**
 * Whether `p` is `root` itself or lies inside it. The comparison is
 * `path.relative`-based, never a prefix match, so a sibling directory whose
 * name extends the root's (`<root>-evil`) is not inside.
 * @param root The bounding directory.
 * @param p The path to test.
 * @returns True when `p` is inside or equal to `root`.
 */
function isInside(root: string, p: string): boolean {
  const rel = path.relative(root, p)
  return !path.isAbsolute(rel) && !rel.startsWith("..")
}

/**
 * Removes a deleted file's emptied ancestor directories bottom-up with
 * `rmdirSync` (empty-only semantics: a directory still holding anything,
 * including foreign content, fails the call and stops the walk silently),
 * from the file's parent up to and including the file's legacy root, and
 * never the resolved home.
 * @param dir The directory to start the walk at.
 * @param root The legacy root the walk may remove.
 * @param home The resolved home (never removed).
 * @param dirs The accumulator the removed directories are recorded in.
 */
function walkEmptiedAncestors(dir: string, root: string, home: string, dirs: string[]): void {
  let cur = dir
  while (cur !== home && isInside(root, cur)) {
    try {
      fs.rmdirSync(cur)
    } catch {
      return
    }
    dirs.push(cur)
    cur = path.dirname(cur)
  }
}

/**
 * Removes the emptied ancestors of one deleted file, bounded by the legacy
 * root that contains it (a candidate outside every root, such as the config
 * file, gets no walk).
 * @param file The deleted file's path.
 * @param roots The resolved legacy roots.
 * @param home The resolved home (never removed).
 * @param dirs The accumulator the removed directories are recorded in.
 */
function removeEmptiedAncestors(
  file: string,
  roots: readonly string[],
  home: string,
  dirs: string[],
): void {
  const p = path.resolve(file)
  for (const root of roots) {
    if (!isInside(root, p)) continue
    walkEmptiedAncestors(path.dirname(p), root, home, dirs)
    return
  }
}

/**
 * Runs the prune pass over a collected plan (or, on a dry run, builds the
 * same run's listing without touching anything). Every path is normalized
 * with `path.resolve` for reporting and comparison; the deletion itself
 * never reaches a path the plan did not record.
 * @param plan The candidate plan to consume.
 * @param options The run mode (`dryRun`), the resolved home, and the
 *     resolved legacy roots bounding the empty-dir walk.
 * @returns The prune report.
 */
export function applyPrune(
  plan: PrunePlan,
  options: { dryRun: boolean; home: string; roots: readonly string[] },
): PruneReport {
  const home = path.resolve(options.home)
  const roots = options.roots.map((r) => path.resolve(r))
  const deleted: string[] = []
  const gone: string[] = []
  const kept: string[] = [...plan.kept]
  const dirs: string[] = []
  const errors: PruneReport["errors"] = [...plan.invalid]
  for (const raw of plan.candidates) {
    const outcome = classifyCandidate(raw, options.dryRun, plan.fps.get(raw))
    if (outcome.arm === "deleted") deleted.push(outcome.path)
    else if (outcome.arm === "gone") gone.push(outcome.path)
    else if (outcome.arm === "kept-changed") kept.push(outcome.path)
    else errors.push({ path: outcome.path, detail: outcome.detail })
  }
  if (!options.dryRun) {
    for (const p of deleted) removeEmptiedAncestors(p, roots, home, dirs)
  }
  return { dryRun: options.dryRun, skipped: null, deleted, gone, kept, dirs, errors }
}

/**
 * Renders one prune error line.
 * @param e The per-path error.
 * @returns The line.
 */
function pruneErrorLine(e: { path: string; detail: string }): string {
  return `prune error ${e.path}: ${e.detail}`
}

/**
 * Renders the prune section's human-readable lines: one summary line (the
 * skipped reason, the dry-run would-delete count, or the deletion counts)
 * plus one line per per-path error.
 * @param prune The prune section to render.
 * @returns The lines.
 */
export function formatPruneLines(prune: PruneReport): string[] {
  if (prune.skipped !== null) return [`prune: skipped (${prune.skipped})`]
  if (prune.dryRun) {
    return [
      `prune (dry run): would delete ${prune.deleted.length} files`,
      ...prune.errors.map(pruneErrorLine),
    ]
  }
  const dirs = prune.dirs.length > 0 ? `, removed ${prune.dirs.length} empty directories` : ""
  return [
    `prune: deleted ${prune.deleted.length} files${dirs}`,
    ...prune.errors.map(pruneErrorLine),
  ]
}
