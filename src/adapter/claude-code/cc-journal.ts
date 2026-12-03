/**
 * @fileoverview Claude Code journal sinks: per-`sessionKey` JSONL sink files
 * under the metrics directory (`sessions/<sessionKey>.jsonl`) and the
 * rotation-bounded telemetry sink. Rotation, torn-tail repair, and the
 * session-key shape rule are reused from `src/journal/journal-sinks.ts` by
 * import (never copied), so the Claude Code journal family carries the same
 * size bound, generation count, and gzip-archive parity as the OpenCode
 * journals. Every write is fail-open: a sink failure never throws.
 */

import * as fs from "node:fs"
import * as path from "node:path"

import { REPLAY_SESSION_RE, appendLine, rotateIfLarge } from "../../journal/journal-sinks.ts"
import { withFileLock } from "../../journal/lockfile.ts"

/** Rotation threshold per Claude Code sink file, in bytes (5 MB). */
export const CC_MAX_BYTES = 5 * 1024 * 1024

/** Number of rotated generations kept per Claude Code sink file. */
export const CC_MAX_GENERATIONS = 5

/** Number of gzip-archived generations kept per Claude Code sink family. */
export const CC_ARCHIVE_GENERATIONS = 5

/** The rotation policy applied to a Claude Code sink file. */
export interface CcSinkBounds {
  /** Rotation threshold in bytes. */
  maxBytes: number
  /** Rotated generations kept. */
  maxGenerations: number
  /** Archived generations kept in the sibling `archive/` directory. */
  archiveGenerations: number
}

/** The default bounds: the shared 5 MB / 5-generation / 5-archive policy. */
export const CC_SINK_BOUNDS: CcSinkBounds = {
  maxBytes: CC_MAX_BYTES,
  maxGenerations: CC_MAX_GENERATIONS,
  archiveGenerations: CC_ARCHIVE_GENERATIONS,
}

/**
 * Resolves the per-`sessionKey` sink file under the metrics directory.
 * @param metricsDir The metrics directory.
 * @param sessionKey The Claude Code session key.
 * @returns The absolute sink path, or `null` when the key fails the shared
 *     session-key shape rule (hostile bytes are not a session).
 */
export function ccSessionSinkPath(metricsDir: string, sessionKey: string): string | null {
  if (!REPLAY_SESSION_RE.test(sessionKey)) return null
  return path.join(metricsDir, "sessions", `${sessionKey}.jsonl`)
}

/**
 * Appends one JSON row to a sink file, rotating first under the given
 * policy. The rotate-then-append pair runs under the shared `withFileLock`
 * mkdir mutex (a single attempt, `timeoutMs: 0`) so a concurrent rotation
 * rename cannot race the append; a contended lock skips the row (telemetry
 * is lossy-tolerable). Fail-open: a failed append is swallowed.
 * @param file The sink file path.
 * @param row The row to append (serialized as one JSON line).
 * @param bounds The rotation bounds (defaults to the shared policy).
 */
export function appendCcRow(
  file: string,
  row: unknown,
  bounds: CcSinkBounds = CC_SINK_BOUNDS,
): void {
  try {
    // The lock's mkdir needs the parent directory to exist; appendLine's
    // ensure happens inside the critical section, too late for the lock.
    // Note: session sinks are guarded by the pidfile protocol, not this
    // mkdir-mutex lock; never mix the two protocols on one resource.
    fs.mkdirSync(path.dirname(file), { recursive: true })
    withFileLock(file, { timeoutMs: 0 }, () => {
      rotateIfLarge(file, bounds.maxBytes, bounds.maxGenerations, bounds.archiveGenerations)
      appendLine(file, JSON.stringify(row))
    })
  } catch {
    // journaling must never break the host tool call
  }
}

/**
 * Reads one sink file into its complete lines. A torn tail (a final line
 * without a terminating newline, left by a crash mid-append) is ignored,
 * never parsed.
 * @param file The file to read.
 * @returns The complete lines, empty when the file is missing or unreadable.
 */
export function readCompleteLines(file: string): string[] {
  let text: string
  try {
    text = fs.readFileSync(file, "utf8")
  } catch {
    return [] // missing or unreadable file: nothing to replay
  }
  if (!text.endsWith("\n")) text = text.slice(0, text.lastIndexOf("\n") + 1)
  return text.split("\n").filter((line) => line.length > 0)
}

/**
 * Lists a sink family's generation files newest-first: the current file,
 * then `.1`, `.2`, …, stopping at the first missing generation. A missing
 * current file starts the walk at the first rotated generation.
 * @param file The current sink file path.
 * @param maxGenerations The rotated-generation count.
 * @returns The existing generation paths, newest-first.
 */
export function sinkGenerationsNewestFirst(file: string, maxGenerations: number): string[] {
  const gens: string[] = []
  for (let gen = fs.existsSync(file) ? 0 : 1; gen <= maxGenerations; gen++) {
    const p = gen === 0 ? file : `${file}.${gen}`
    if (gen > 0 && !fs.existsSync(p)) break
    gens.push(p)
  }
  return gens
}

/**
 * Appends one telemetry row to the Claude Code telemetry sink
 * (`<dir>/telemetry.jsonl`), rotation-bounded by the same shared policy as
 * the per-session sinks.
 * @param dir The telemetry directory.
 * @param row The telemetry row to append.
 * @param bounds The rotation bounds (defaults to the shared policy).
 */
export function appendCcTelemetryRow(
  dir: string,
  row: unknown,
  bounds: CcSinkBounds = CC_SINK_BOUNDS,
): void {
  appendCcRow(path.join(dir, "telemetry.jsonl"), row, bounds)
}
