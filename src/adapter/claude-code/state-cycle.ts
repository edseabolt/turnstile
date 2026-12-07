/**
 * @fileoverview Claude Code per-`sessionKey` state cycle: the snapshot header
 * persisted as a sink file's first line, the locked read-replay-modify-write
 * cycle, and the `lastSequence` event-id allocation. The lock is the
 * Claude Code pidfile lock (`lock-acquire.ts`), budget-bounded and fail-open.
 * Replay
 * walks the sink family newest-first, ignores a torn tail, dedups rows by
 * eventId within the replay scope, and seeds the sequence counter by a
 * max-scan over all sink rows on first load — never from row count.
 * Fail-open: read problems yield fresh state, write problems are swallowed,
 * and a lock that cannot be held yields `null` instead of blocking.
 */

import * as fs from "node:fs"
import * as path from "node:path"

import { now, rotateIfLarge } from "../../journal/journal-sinks.ts"
import { withCcLock } from "./lock-acquire.ts"
import type { CcLockOptions } from "./lock-acquire.ts"
import {
  CC_MAX_GENERATIONS,
  CC_SINK_BOUNDS,
  readCompleteLines,
  sinkGenerationsNewestFirst,
} from "./cc-journal.ts"
import type { CcSinkBounds } from "./cc-journal.ts"

/**
 * The snapshot header persisted as a sink file's first line: the session
 * identity, the replay cursor, and the event-id sequence counter. Exactly
 * these seven fields, so the header round-trips byte-stably.
 */
export interface CcSnapshotHeader {
  /** The session key this sink belongs to. */
  sessionKey: string
  /** Identity epoch (bumped on clear/fork by the identity boundary). */
  epoch: number
  /** Transcript fingerprint at the time the header was written. */
  transcriptFingerprint: string
  /** The eventId of the last row applied to state, or "" when none. */
  lastAppliedEventId: string
  /** The highest allocated eventId occurrence component. */
  lastSequence: number
  /** Byte offset in the sink file where the first replay row begins. */
  journalByteOffset: number
  /** Digest of the configured gate capabilities the snapshot was built under. */
  capabilitiesDigest: string
}

/** One replayable sink row: opaque except the optional eventId. */
export interface CcRow {
  /** The row's event identity, `<sessionKey>:<occurrence>`, when allocated. */
  eventId?: string
  [key: string]: unknown
}

/** The loaded state: the newest snapshot header (null on first load) and the replayed rows. */
export interface CcLoadedState {
  /** The newest valid snapshot header, or null when the family has none. */
  snapshot: CcSnapshotHeader | null
  /** The rows newer than that header, chronological, deduped by eventId. */
  rows: CcRow[]
}

/** Identity fields a cycle can stamp onto a fresh or refreshed header. */
export interface StateCycleOptions {
  /** Overrides the header's epoch (a fresh snapshot defaults it to 0). */
  epoch?: number
  /** Overrides the header's transcript fingerprint (default: carried). */
  transcriptFingerprint?: string
  /** Overrides the header's capabilities digest (default: carried). */
  capabilitiesDigest?: string
}

/** The context a cycle's modify step receives, inside the state lock. */
export interface CycleContext {
  /** The current snapshot header (freshly seeded on first load). */
  snapshot: CcSnapshotHeader
  /** The replayed rows newer than the previous header, deduped. */
  rows: CcRow[]
  /** Allocates the next eventId occurrence inside the lock. */
  allocateEventId: () => string
}

/** The outcome of one state cycle. */
export interface StateCycleResult {
  /** The header persisted by the cycle. */
  snapshot: CcSnapshotHeader
  /** The replayed rows plus the rows the modify step returned. */
  rows: CcRow[]
  /** The rows the modify step returned (newly appended). */
  newRows: CcRow[]
}

/** An allocated event id: the compound string and its occurrence component. */
export interface AllocatedEventId {
  /** The compound eventId, `<sessionKey>:<occurrence>`. */
  eventId: string
  /** The occurrence component just allocated. */
  occurrence: number
}

/**
 * Parses one sink line into a snapshot header, rejecting anything that is
 * not a complete seven-field header record (or whose session key does not
 * match the expected one).
 * @param line The sink line to parse.
 * @param sessionKey When given, a header naming a different key is rejected.
 * @returns The parsed header, or `null` when the line is not a valid header.
 */
export function parseCcSnapshotHeader(line: string, sessionKey?: string): CcSnapshotHeader | null {
  let v: unknown
  try {
    v = JSON.parse(line)
  } catch {
    return null // not JSON: not a header
  }
  if (typeof v !== "object" || v === null) return null
  const h = v as Record<string, unknown>
  const ok =
    typeof h.sessionKey === "string" &&
    (sessionKey === undefined || h.sessionKey === sessionKey) &&
    typeof h.epoch === "number" &&
    typeof h.transcriptFingerprint === "string" &&
    typeof h.lastAppliedEventId === "string" &&
    typeof h.lastSequence === "number" &&
    typeof h.journalByteOffset === "number" &&
    typeof h.capabilitiesDigest === "string"
  return ok ? (v as CcSnapshotHeader) : null
}

/**
 * Serializes a snapshot header to its single-line JSON form.
 * @param header The header to serialize.
 * @returns The JSON line (no trailing newline).
 */
export function serializeCcSnapshotHeader(header: CcSnapshotHeader): string {
  return JSON.stringify(header)
}

/**
 * Dedups rows by eventId within the replay scope: the first occurrence of an
 * eventId is applied, later duplicates are skipped. Rows without an eventId
 * always pass through.
 * @param rows The replayed rows, chronological.
 * @returns The deduped rows, order preserved.
 */
export function dedupByEventId(rows: CcRow[]): CcRow[] {
  const seen = new Set<string>()
  return rows.filter((row) => {
    if (typeof row.eventId !== "string") return true
    if (seen.has(row.eventId)) return false
    seen.add(row.eventId)
    return true
  })
}

/**
 * Builds the compound eventId for an occurrence: `<sessionKey>:<occurrence>`.
 * @param sessionKey The session key the event belongs to.
 * @param occurrence The occurrence component.
 * @returns The compound eventId.
 */
export function ccEventId(sessionKey: string, occurrence: number): string {
  return `${sessionKey}:${occurrence}`
}

/**
 * Extracts the occurrence component from an eventId (the number after the
 * final `:`). Anything unparsable yields 0, never an error.
 * @param eventId The eventId to parse.
 * @returns The occurrence component, or 0 when absent or malformed.
 */
export function parseOccurrence(eventId: unknown): number {
  if (typeof eventId !== "string") return 0
  const n = Number(eventId.slice(eventId.lastIndexOf(":") + 1))
  return Number.isInteger(n) && n > 0 ? n : 0
}

/**
 * Scans rows for the largest eventId occurrence component, seeding the
 * sequence counter on first load. Never derives anything from row count.
 * @param rows The rows to scan.
 * @returns The largest occurrence found, 0 when none.
 */
export function maxScanSequence(rows: CcRow[]): number {
  let max = 0
  for (const row of rows) {
    const n = parseOccurrence(row.eventId)
    if (n > max) max = n
  }
  return max
}

/**
 * Parses one sink line into a row, skipping anything that is not a JSON
 * object (a malformed row is never applied, never fatal).
 * @param line The sink line to parse.
 * @returns The parsed row, or `null` when the line is not a JSON object.
 */
function parseCcRow(line: string): CcRow | null {
  try {
    const v: unknown = JSON.parse(line)
    return typeof v === "object" && v !== null ? (v as CcRow) : null
  } catch {
    return null
  }
}

/**
 * Parses a list of sink lines into rows, dropping malformed lines.
 * @param lines The complete sink lines, chronological.
 * @returns The parsed rows.
 */
function parseRows(lines: string[]): CcRow[] {
  return lines.map(parseCcRow).filter((row): row is CcRow => row !== null)
}

/**
 * Loads the state for a sink family: walks the generations newest-first,
 * takes the newest generation whose first line is a valid snapshot header
 * for the session, and replays every row newer than that header (all rows
 * on first load), in chronological order, deduped by eventId.
 * @param file The current sink file path.
 * @param sessionKey The expected session key.
 * @returns The loaded snapshot (null on first load) and the replayed rows.
 */
export function loadCcState(file: string, sessionKey: string): CcLoadedState {
  const perGen = sinkGenerationsNewestFirst(file, CC_MAX_GENERATIONS).map((gen) =>
    readCompleteLines(gen),
  )
  let snapshot: CcSnapshotHeader | null = null
  let headerGen: string[] = []
  let headerIdx = 0
  let i = 0
  for (const lines of perGen) {
    const header = parseCcSnapshotHeader(lines[0] ?? "", sessionKey)
    if (header !== null) {
      snapshot = header
      headerGen = lines
      headerIdx = i
      break
    }
    i++
  }
  if (snapshot === null) {
    // No valid header anywhere: replay every row. The generations are walked
    // newest-first, so reverse before flattening to keep rows chronological.
    return { snapshot: null, rows: dedupByEventId(parseRows(perGen.slice().reverse().flat())) }
  }
  // Chronological order: the header generation's post-header rows are the
  // oldest applied rows; each newer generation follows, newest-last.
  const rows = [
    ...parseRows(headerGen.slice(1)),
    ...parseRows(perGen.slice(0, headerIdx).reverse().flat()),
  ]
  return { snapshot, rows: dedupByEventId(rows) }
}

/**
 * Builds a fresh snapshot header for a first load, seeded with the
 * max-scanned sequence over all sink rows.
 * @param sessionKey The session key.
 * @param opts The cycle options (identity overrides).
 * @param lastSequence The max-scanned starting sequence.
 * @returns The fresh header.
 */
function freshCcSnapshot(
  sessionKey: string,
  opts: StateCycleOptions,
  lastSequence: number,
): CcSnapshotHeader {
  return {
    sessionKey,
    epoch: opts.epoch ?? 0,
    transcriptFingerprint: opts.transcriptFingerprint ?? "",
    lastAppliedEventId: "",
    lastSequence,
    journalByteOffset: 0,
    capabilitiesDigest: opts.capabilitiesDigest ?? "",
  }
}

/**
 * Finds the eventId of the last row in a list, falling back to the carried
 * value when no row carries one.
 * @param rows The rows to scan, chronological.
 * @param fallback The value to return when no row has an eventId.
 * @returns The last eventId, or the fallback.
 */
function lastAppliedEventId(rows: CcRow[], fallback: string): string {
  for (let i = rows.length - 1; i >= 0; i--) {
    const eventId = rows[i]?.eventId
    if (typeof eventId === "string") return eventId
  }
  return fallback
}

/**
 * Resolves the byte offset where the first replay row begins: the byte
 * length of the final serialized header line plus its newline. The offset
 * is part of the line it measures, so the value is iterated to its
 * fixed point (digit-count growth converges in at most a few passes).
 * @param header The header about to be persisted.
 * @returns The fixed-point byte offset of the first row.
 */
function resolveJournalByteOffset(header: CcSnapshotHeader): number {
  let offset = Buffer.byteLength(serializeCcSnapshotHeader(header), "utf8") + 1
  for (;;) {
    const line = serializeCcSnapshotHeader({ ...header, journalByteOffset: offset })
    const next = Buffer.byteLength(line, "utf8") + 1
    if (next === offset) return offset
    offset = next
  }
}

/**
 * Persists the cycle result: rotates the current file under the shared
 * policy, then rewrites it with the updated snapshot header as the first
 * line followed by the replayed rows. Fail-open: a failed write is swallowed.
 * @param file The current sink file path.
 * @param header The updated snapshot header.
 * @param rows The rows newer than the previous header (the replay scope).
 * @param bounds The rotation bounds (defaults to the shared policy).
 */
function persistCcSnapshot(
  file: string,
  header: CcSnapshotHeader,
  rows: CcRow[],
  bounds: CcSinkBounds,
): void {
  try {
    rotateIfLarge(file, bounds.maxBytes, bounds.maxGenerations, bounds.archiveGenerations)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const offset = resolveJournalByteOffset(header)
    const line = serializeCcSnapshotHeader({ ...header, journalByteOffset: offset })
    const body = rows.map((row) => JSON.stringify(row)).join("\n")
    fs.writeFileSync(file, `${line}\n${body.length > 0 ? `${body}\n` : ""}`)
  } catch {
    // a failed persist must never break the host tool call
  }
}

/**
 * Runs one locked read-replay-modify-write cycle against a sink: loads the
 * state, hands the modify step the replayed rows and an in-lock event-id
 * allocator, then persists the updated header and rows. The lock is the
 * Claude Code pidfile lock, budget-bounded and fail-open. Fail-open: when
 * the lock cannot be held, the cycle is skipped and `null` is returned.
 * @param file The current sink file path.
 * @param sessionKey The session key.
 * @param opts The identity overrides to stamp onto the header.
 * @param apply The modify step: receives the cycle context, returns the new
 *     rows to append.
 * @param bounds The rotation bounds (defaults to the shared policy).
 * @param lock The lock tuning (budget, platform, deps, telemetry seams).
 * @returns The cycle result, or `null` when the lock was not held.
 */
export function runStateCycle(
  file: string,
  sessionKey: string,
  opts: StateCycleOptions,
  apply: (ctx: CycleContext) => CcRow[],
  bounds: CcSinkBounds = CC_SINK_BOUNDS,
  lock: CcLockOptions = {},
): StateCycleResult | null {
  let result: StateCycleResult | null = null
  const lockResult = withCcLock(file, lock, () => {
    result = cycleLocked(file, sessionKey, opts, apply, bounds)
  })
  return lockResult.held ? result : null
}

/**
 * The cycle body, run under the held lock: load, seed, modify, persist.
 * @param file The current sink file path.
 * @param sessionKey The session key.
 * @param opts The identity overrides to stamp onto the header.
 * @param apply The modify step.
 * @param bounds The rotation bounds.
 * @returns The cycle result.
 */
function cycleLocked(
  file: string,
  sessionKey: string,
  opts: StateCycleOptions,
  apply: (ctx: CycleContext) => CcRow[],
  bounds: CcSinkBounds,
): StateCycleResult {
  const loaded = loadCcState(file, sessionKey)
  const seeded = loaded.snapshot ?? freshCcSnapshot(sessionKey, opts, maxScanSequence(loaded.rows))
  const counter = { next: Math.max(seeded.lastSequence, maxScanSequence(loaded.rows)) }
  const ctx: CycleContext = {
    snapshot: seeded,
    rows: loaded.rows,
    allocateEventId(): string {
      counter.next += 1
      return ccEventId(sessionKey, counter.next)
    },
  }
  // Every new row is stamped with the cycle's session key and wall-clock time
  // at one choke point, so CLI read surfaces can tree-filter CC rows the same
  // way they filter OpenCode rows. Header lines stay unstamped.
  const newRows = apply(ctx).map((row) => ({ ...row, sessionID: sessionKey, ts: now() }))
  const allRows = [...loaded.rows, ...newRows]
  const header: CcSnapshotHeader = {
    sessionKey,
    epoch: opts.epoch ?? seeded.epoch,
    transcriptFingerprint: opts.transcriptFingerprint ?? seeded.transcriptFingerprint,
    lastAppliedEventId: lastAppliedEventId(allRows, seeded.lastAppliedEventId),
    lastSequence: counter.next,
    journalByteOffset: 0,
    capabilitiesDigest: opts.capabilitiesDigest ?? seeded.capabilitiesDigest,
  }
  persistCcSnapshot(file, header, allRows, bounds)
  return { snapshot: header, rows: allRows, newRows }
}

/**
 * Allocates the next eventId occurrence for a session under the state lock:
 * seeded from the snapshot-persisted counter (max-scanned against all sink
 * rows on first load), never from row count. The allocation persists even
 * when no row carries it yet, so a pruned sink still allocates monotonically.
 * @param file The current sink file path.
 * @param sessionKey The session key.
 * @param lock The lock tuning (budget, platform, deps, telemetry seams).
 * @returns The allocated id, or `null` when the lock was not held.
 */
export function allocateEventId(
  file: string,
  sessionKey: string,
  lock: CcLockOptions = {},
): AllocatedEventId | null {
  let out: AllocatedEventId | null = null
  const result = runStateCycle(
    file,
    sessionKey,
    {},
    (ctx) => {
      const eventId = ctx.allocateEventId()
      out = { eventId, occurrence: parseOccurrence(eventId) }
      return []
    },
    CC_SINK_BOUNDS,
    lock,
  )
  return result === null ? null : out
}
