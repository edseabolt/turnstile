/**
 * @fileoverview The `migration:<path>` meta record (the idempotency contract
 * shared by the migration engine, the dry run, and the startup guard) and the
 * `migrate --prune` pass that deletes exactly the sources that record names,
 * after a clean verify. The pass deletes recorded files one at a time (never
 * a whole tree), removes only the directories it emptied, and never removes
 * the resolved turnstile home (the directory holding `turnstile.db`).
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

/**
 * Reads a root's already-migrated source paths from its `meta` row.
 * @param store The storage port to read through.
 * @param root The legacy root.
 * @returns The recorded source paths (empty when unrecorded or corrupted).
 */
export function completedSources(store: JournalStore, root: string): Set<string> {
  const raw = store.getMeta(migrationMetaKey(root))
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
 * Stamps a root's `migration:<root>` meta row with the full set of converted
 * source paths: the current file plus every rotated generation and gzip
 * archive the source converted (the caller unions `source.path` with
 * `source.generations`), so a home with rotation history prunes completely.
 * @param store The storage port to write through.
 * @param root The legacy root.
 * @param paths Every source path converted for the root so far.
 */
export function stampMigrationMeta(
  store: JournalStore,
  root: string,
  paths: ReadonlySet<string>,
): void {
  store.setMeta(migrationMetaKey(root), JSON.stringify([...paths]))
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
  /** Discovered paths that survive: no stamp, or a config stamp that does
   * not attest full preservation. */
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
  /** Discovered paths that survive: no stamp, or a config stamp that does
   * not attest full preservation. */
  kept: string[]
  /** Recorded paths that are not absolute: reported, never deleted. */
  invalid: Array<{ path: string; detail: string }>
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
  if (store !== null) {
    for (const root of roots) {
      for (const p of completedSources(store, root)) recorded.add(p)
    }
  }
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
  return { candidates, kept: discoveredPaths.filter((p) => !candidateSet.has(p)), invalid }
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
  | { arm: "error"; path: string; detail: string }

/**
 * Stats one candidate and takes the outcome arm: a regular file is deleted
 * (`rmSync`, never recursive), an absent path is gone, a non-regular
 * existing path is an error, and any other failure is an error carrying the
 * thrown detail. On a dry run nothing is touched: an existing regular file
 * lands in the would-delete set, and the other arms report the same way a
 * live run would.
 * @param raw The recorded candidate path (normalized here for reporting).
 * @param dryRun True when the pass lists instead of deletes.
 * @returns The outcome.
 */
function classifyCandidate(raw: string, dryRun: boolean): CandidateOutcome {
  // Re-checked here, not only in the collector: the invariant travels with
  // the deletion, so a hand-built plan cannot delete a cwd-relative path.
  if (!path.isAbsolute(raw)) return { arm: "error", path: raw, detail: NOT_ABSOLUTE_DETAIL }
  const p = path.resolve(raw)
  let st: fs.Stats
  try {
    st = fs.statSync(p)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { arm: "gone", path: p }
    return { arm: "error", path: p, detail: thrownReason(e) }
  }
  if (!st.isFile()) return { arm: "error", path: p, detail: NOT_REGULAR_DETAIL }
  if (dryRun) return { arm: "deleted", path: p }
  try {
    fs.rmSync(p, { force: true })
  } catch (e) {
    return { arm: "error", path: p, detail: thrownReason(e) }
  }
  return { arm: "deleted", path: p }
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
  const dirs: string[] = []
  const errors: PruneReport["errors"] = [...plan.invalid]
  for (const raw of plan.candidates) {
    const outcome = classifyCandidate(raw, options.dryRun)
    if (outcome.arm === "deleted") deleted.push(outcome.path)
    else if (outcome.arm === "gone") gone.push(outcome.path)
    else errors.push({ path: outcome.path, detail: outcome.detail })
  }
  if (!options.dryRun) {
    for (const p of deleted) removeEmptiedAncestors(p, roots, home, dirs)
  }
  return { dryRun: options.dryRun, skipped: null, deleted, gone, kept: plan.kept, dirs, errors }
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
