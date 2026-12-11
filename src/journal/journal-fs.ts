/**
 * @fileoverview The JSONL file primitives that outlive the file journaler:
 * the timestamp, the session-ID shape rule, the torn-tail repair, and the
 * append used by the config-error sink. The rotation, archive, and mkdir
 * lock machinery died with their last consumers (the file journaler and the
 * Claude Code adapter's file sinks); what remains serves fail-open,
 * append-only writers that predate the database. This module is deleted with
 * its last consumers.
 */

import * as fs from "node:fs"
import * as path from "node:path"

/**
 * Host session-ID alphabet, length-capped: the only shapes that may name a
 * per-session journal family (and the only shapes replay accepts as bucket
 * keys). Anything else is hostile bytes, not a session. Canonical export:
 * both the journaler's family routing and the ledger replay validate against
 * this one rule.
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

/** Default staleness bound for the legacy `.lock` mkdir mutex: a mutex older
 *  than this marks a crashed holder the legacy protocol steals by. Exported
 *  for the migration's live-blocker probe, which applies the same bound: a
 *  mutex past it is stealable by the legacy protocol and never blocks a
 *  migration. */
export const DEFAULT_STALE_MS = 10_000
