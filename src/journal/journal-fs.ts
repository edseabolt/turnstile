/**
 * @fileoverview The JSONL file primitives that outlive the file journaler:
 * the append/rotate helpers, the timestamp, the session-ID shape rule, the
 * torn-tail repair, and the cross-process mkdir file lock. Carved out of the
 * deleted `journal-sinks.ts` / `lockfile.ts` unchanged so their surviving
 * importers (the anchor session-state sink, the Claude Code adapter, the
 * ledger sidecar lock, and the config-error sink) keep compiling; no sink
 * routing, rotation scheduling, or journaler machinery lives here. Every
 * write stays fail-open by contract. This module is deleted with its last
 * consumers.
 */

import * as fs from "node:fs"
import * as path from "node:path"
import * as zlib from "node:zlib"

/**
 * Host session-ID alphabet, length-capped: the only shapes that may name a
 * per-session journal file (and the only shapes replay accepts as bucket
 * keys). Anything else is hostile bytes, not a session. Canonical export:
 * both the journal sink routing and the ledger replay validate against this
 * one rule.
 */
export const REPLAY_SESSION_RE = /^[A-Za-z0-9._-]{1,64}$/

/**
 * Returns the current time as an ISO-8601 timestamp.
 * @returns The current UTC timestamp, e.g. `2026-10-08T12:00:00.000Z`.
 */
export function now(): string {
  return new Date().toISOString()
}

/**
 * Rotates a journal file when it grows past the size limit, keeping at
 * most `maxGenerations` numbered generations. When `archiveGenerations` is
 * positive, the outgoing final generation is gzip-archived before the prune.
 * A symlinked journal file or generation is never renamed into the
 * generation chain (the hostile target is skipped, fail-open). Silent on
 * any failure.
 * @param file Path of the journal file to check and rotate.
 * @param maxBytes Rotation threshold in bytes.
 * @param maxGenerations Number of numbered generations to keep.
 * @param archiveGenerations Archived generations kept per family; 0 = off.
 */
export function rotateIfLarge(
  file: string,
  maxBytes: number,
  maxGenerations: number,
  archiveGenerations: number,
): void {
  try {
    const stat = fs.statSync(file)
    if (stat.size <= maxBytes) return
    // prune the oldest generation first so the shift below has a free slot
    const oldest = `${file}.${maxGenerations}`
    if (archiveGenerations > 0) archiveGeneration(oldest, archiveGenerations)
    try {
      fs.unlinkSync(oldest)
    } catch {
      // no generation at the limit yet; nothing to prune
    }
    for (let gen = maxGenerations - 1; gen >= 1; gen--) {
      try {
        // a symlinked generation is never promoted into the chain
        if (!isRegularFile(`${file}.${gen}`)) continue
        fs.renameSync(`${file}.${gen}`, `${file}.${gen + 1}`)
      } catch {
        // missing generation: skip; lower generations still shift correctly
      }
    }
    // a symlinked live file is never rotated into the generation chain
    if (!isRegularFile(file)) return
    fs.renameSync(file, `${file}.1`)
  } catch {
    // missing file or stat failure: nothing to rotate
  }
}

/**
 * Lists a family's existing archive files oldest-first.
 * @param archiveDir The family's `archive/` directory.
 * @param prefix The archive-name prefix (the journal file's basename).
 * @returns The matching `.gz` paths, lexicographically sorted.
 */
function listArchives(archiveDir: string, prefix: string): string[] {
  return fs
    .readdirSync(archiveDir)
    .filter((name) => name.startsWith(`${prefix}.`) && name.endsWith(".gz"))
    .sort()
    .map((name) => path.join(archiveDir, name))
}

/**
 * Prunes the oldest archives beyond the keep bound for one family.
 * @param archiveDir The family's `archive/` directory.
 * @param prefix The archive-name prefix (the journal file's basename).
 * @param keep Maximum number of archives to retain.
 */
function pruneArchives(archiveDir: string, prefix: string, keep: number): void {
  const archives = listArchives(archiveDir, prefix)
  for (const stale of archives.slice(0, Math.max(0, archives.length - keep))) {
    try {
      fs.unlinkSync(stale)
    } catch {
      // already gone: nothing to prune
    }
  }
}

/**
 * Gzip-archives one outgoing generation into `<dir>/archive/` next to its
 * journal, then prunes archives beyond the keep bound. The archive name
 * embeds a zero-padded epoch-ms timestamp plus a collision-bumped sequence
 * (`-001`, `-002`, … within one millisecond), so lexicographic order equals
 * chronological order and no archive is ever silently overwritten. A
 * symlinked generation is never read into the archive. Runs under the
 * caller's rotation lock. Silent on any failure: an archive problem never
 * breaks rotation or journaling.
 * @param gen Path of the outgoing generation file.
 * @param keep Maximum number of archives to retain for the family.
 */
function archiveGeneration(gen: string, keep: number): void {
  try {
    // a symlinked generation is never read into the archive
    if (!isRegularFile(gen)) return
    const text = fs.readFileSync(gen, "utf8")
    const dir = path.join(path.dirname(gen), "archive")
    const base = path.basename(gen)
    fs.mkdirSync(dir, { recursive: true })
    const ts = String(Date.now()).padStart(15, "0")
    let seq = 0
    let target = path.join(dir, `${base}.${ts}-${String(seq).padStart(3, "0")}.gz`)
    while (fs.existsSync(target)) {
      seq++
      target = path.join(dir, `${base}.${ts}-${String(seq).padStart(3, "0")}.gz`)
    }
    fs.writeFileSync(target, zlib.gzipSync(text))
    pruneArchives(dir, base, keep)
  } catch {
    // archiving must never break rotation
  }
}

/**
 * Repairs a torn tail before appending: a crash mid-append can leave the
 * file's last line without a trailing newline, and appending directly would
 * concatenate the next row onto it (an unparseable merged line that breaks
 * the chain fold forever). One `\n` separates the partial line; it stays
 * as an inert row the fold and chain seeding already skip (malformed JSON
 * or a row without a `hash` field).
 * @param file The file to inspect and repair.
 */
export function repairTornTail(file: string): void {
  let fd: number
  try {
    fd = fs.openSync(file, "r")
  } catch {
    return // missing file: nothing to repair
  }
  try {
    const size = fs.fstatSync(fd).size
    if (size === 0) return
    const last = Buffer.alloc(1)
    fs.readSync(fd, last, 0, 1, size - 1)
    if (last[0] !== 0x0a) fs.appendFileSync(file, "\n")
  } finally {
    fs.closeSync(fd)
  }
}

/** Directories this process has already ensured exist (per-process memo:
 * mkdir is an open-time cost, not a per-row cost). Invalidated by the
 * retry-once path when an append fails. */
const ensuredDirs = new Set<string>()
/** Journal files this process has already torn-tail-repaired (the first
 * write by this process; a torn tail can only be left by a prior
 * process's crash, which the next process's first write repairs). */
const repairedFiles = new Set<string>()
/** Journal files this process has verified as regular files via `lstat`
 * (per-process memo: one extra syscall per write is a hot-path cost).
 * Only a positive `lstat` result is memoized; a missing file is re-checked
 * on every append. Invalidated by the retry-once path when an append
 * fails. */
const verifiedRegular = new Set<string>()

/**
 * Returns true when a file exists as a regular file (not a symlink); a
 * missing file counts as regular because the subsequent append creates it.
 * A verified result is memoized per file per process.
 * @param file The file to check.
 * @returns False only when the path exists and is not a regular file.
 */
function isRegularFile(file: string): boolean {
  if (verifiedRegular.has(file)) return true
  try {
    if (!fs.lstatSync(file).isFile()) return false
  } catch {
    return true // missing file: not a symlink; the append creates it
  }
  verifiedRegular.add(file)
  return true
}

/**
 * Creates the parent directory for a journal file, at most once per
 * directory per process.
 * @param dir The directory to ensure exists.
 */
function ensureDirOnce(dir: string): void {
  if (ensuredDirs.has(dir)) return
  fs.mkdirSync(dir, { recursive: true })
  ensuredDirs.add(dir)
}

/**
 * Runs the torn-tail repair for a journal file, at most once per file per
 * process (the first write by this process).
 * @param file The file to repair before its first append in this process.
 */
function repairOnce(file: string): void {
  if (repairedFiles.has(file)) return
  repairTornTail(file)
  repairedFiles.add(file)
}

/**
 * Appends one line to a file, creating the parent directory once per process
 * and running the torn-tail repair once per file per process (a torn tail can
 * only be left by a prior process's crash, which the next process's first
 * write repairs); a failed append drops both memos for the path and retries
 * once. A torn final line (no trailing newline, left by a crash mid-append)
 * is separated with one `\n` first so the new line always parses on its own.
 * A symlinked journal file is never appended to: the row is dropped
 * (fail-open, no throw). Silent on any failure: journaling must never break
 * execution.
 * @param file Path of the file to append to.
 * @param text The line to append (a trailing newline is added).
 */
export function appendLine(file: string, text: string): void {
  if (tryAppend(file, text)) return
  // A failure usually means a memo is stale (the directory was removed
  // mid-session). Drop the memos for this path and retry exactly once.
  ensuredDirs.delete(path.dirname(file))
  repairedFiles.delete(file)
  verifiedRegular.delete(file)
  tryAppend(file, text)
}

/**
 * Performs one append attempt with the memoized directory-ensure and
 * torn-tail repair, refusing a symlinked target, and swallowing any I/O
 * error.
 * @param file Path of the file to append to.
 * @param text The line to append (a trailing newline is added).
 * @returns True when the append succeeded.
 */
function tryAppend(file: string, text: string): boolean {
  try {
    // a symlinked journal file is never appended to; the row is dropped
    if (!isRegularFile(file)) return false
    ensureDirOnce(path.dirname(file))
    repairOnce(file)
    fs.appendFileSync(file, text + "\n")
    return true
  } catch {
    return false // journaling must never break execution
  }
}

/** Options for the cross-process file lock. */
export interface FileLockOptions {
  /** Max milliseconds to retry acquiring before degrading (default 1000;
   *  `0` makes a single attempt). */
  timeoutMs?: number
  /** A lock whose mtime is older than this is stale and stolen once
   *  (default 10_000; rotation passes 60_000). */
  staleMs?: number
  /** Called with the lock held, before `fn` runs. Production callers omit
   *  it; tests inject it to force deterministic critical-section
   *  interleaving. */
  onAcquired?: () => void
  /** Called after a stale lock was successfully stolen, before the retry
   *  mkdir. Rotation journals its `rotation-lock-stale:` row here so the
   *  row lands before the rotation rename (inside the rotated generation). */
  onStaleSteal?: () => void
}

/** The lock outcome: whether `fn` ran under the lock and whether a stale
 *  lock had to be stolen to acquire it. */
export interface FileLockResult {
  /** True when the lock was held and `fn` ran inside it. */
  held: boolean
  /** True when a stale lock was stolen on the way to acquiring. */
  stoleStale: boolean
}

/** Default retry bound: milliseconds-wide critical sections never wait
 *  longer than this before degrading. */
const DEFAULT_TIMEOUT_MS = 1_000

/** Default staleness bound: a lock older than this marks a crashed holder
 *  (the guarded critical sections are far shorter). Exported for the
 *  migration's live-blocker probe, which applies the same bound: a mutex
 *  past it is stealable by this protocol and never blocks a migration. */
export const DEFAULT_STALE_MS = 10_000

/** Sleep between acquisition retries. */
const RETRY_BACKOFF_MS = 25

/** The outcome of one acquisition attempt. */
type Attempt = "acquired" | "stale-stolen" | "busy"

/**
 * Blocks synchronously for `ms` milliseconds. The lock protocol is
 * synchronous (callers append with `fs.appendFileSync`), so the retry wait
 * parks the thread via `Atomics.wait` instead of a timer.
 * @param ms The milliseconds to wait.
 */
function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Resolves the lock directory path guarding a file.
 * @param file The guarded file path.
 * @returns The `<file>.lock` directory path.
 */
function lockPath(file: string): string {
  return `${file}.lock`
}

/**
 * Makes one acquisition attempt: mkdir the mutex; on `EEXIST` steal a stale
 * lock (mtime past `staleMs`) once (rmdir, notify, one mkdir retry) and
 * report a fresh contention as busy. Unexpected lock-state errors (a
 * non-EEXIST mkdir failure, an unstealable stale lock, a vanished lock, a
 * lost re-acquire race) throw to the caller's fail-open catch, mirroring
 * the rotation path's outer catch: a lock in an unexpected state is never
 * forced open.
 * @param file The guarded file path.
 * @param staleMs The staleness bound for stealing.
 * @param onStaleSteal Optional steal notification (see {@link FileLockOptions}).
 * @returns The attempt outcome.
 */
function attemptAcquire(file: string, staleMs: number, onStaleSteal?: () => void): Attempt {
  try {
    fs.mkdirSync(lockPath(file))
    return "acquired"
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e
  }
  if (Date.now() - fs.statSync(lockPath(file)).mtimeMs < staleMs) return "busy"
  fs.rmdirSync(lockPath(file))
  onStaleSteal?.()
  fs.mkdirSync(lockPath(file)) // raced again: the throw fails the acquire
  return "stale-stolen"
}

/**
 * Runs `fn` under the held lock and releases it. Release failure is
 * swallowed (the rotation path's finally contract): a lock that cannot be
 * removed is left for the stale steal, never turned into a caller error.
 * An exception from `fn` propagates after release: the caller owns its
 * body's error handling, and swallowing it here would make the caller
 * re-run work that already (partially) happened.
 * @param file The guarded file path.
 * @param opts The lock options (the `onAcquired` seam).
 * @param fn The critical-section body.
 * @param outcome The acquisition outcome (distinguishes a stale steal).
 * @returns The lock result (always `held: true`).
 */
function runLocked(
  file: string,
  opts: FileLockOptions,
  fn: () => void,
  outcome: Attempt,
): FileLockResult {
  try {
    opts.onAcquired?.()
    fn()
  } finally {
    try {
      fs.rmdirSync(lockPath(file))
    } catch {
      // a failed release cannot break the caller
    }
  }
  return { held: true, stoleStale: outcome === "stale-stolen" }
}

/**
 * Runs `fn` while holding an atomic mkdir mutex at `<file>.lock`. Fails
 * open: after the retry bound (or on any unexpected lock-state error) it
 * returns `{ held: false }` instead of throwing, and `fn` never ran: the
 * caller degrades to its unlocked path. A stale lock (mtime past
 * `staleMs`) is stolen once, mirroring the rotation protocol's single
 * retry. An exception from `fn` propagates after release (see
 * {@link runLocked}).
 * @param file The guarded file path.
 * @param opts The lock options (bounds, seams).
 * @param fn The critical-section body.
 * @returns Whether the lock was held and whether a stale lock was stolen.
 */
export function withFileLock(file: string, opts: FileLockOptions, fn: () => void): FileLockResult {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let outcome: Attempt
    try {
      outcome = attemptAcquire(file, staleMs, opts.onStaleSteal)
    } catch {
      // unexpected lock state: fail open, fn never ran
      return { held: false, stoleStale: false }
    }
    if (outcome !== "busy") return runLocked(file, opts, fn, outcome)
    if (Date.now() >= deadline) return { held: false, stoleStale: false }
    sleep(RETRY_BACKOFF_MS)
  }
}
