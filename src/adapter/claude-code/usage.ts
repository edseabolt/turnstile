/**
 * @fileoverview Claude Code token-usage capture: the transcript JSONL harvest
 * that gives CC sessions `token-usage` journal rows under the `claude-code`
 * harness. The hook payloads carry no usage data, so the carrier is the
 * session's transcript file: each harvest (run from `runHookWithState`'s
 * `finally` on the Stop and SubagentStop surfaces) reads the transcript
 * incrementally from the session family's newest `cc-usage-cursor` byte
 * offset, maps each assistant record's `message.usage` onto the shared
 * `TokenUsageTotals` shape (absent fields journal 0; the transcript carries
 * no cost, so cost is always 0), and journals per the `tokenUsage` config
 * switch: one `session-rollup` row per harvest in `summary` mode, one row per
 * assistant message in `per-message` mode, nothing under `off`. Fail-open
 * throughout: an internal error journals an `error` row and never throws, so
 * the harvest cannot affect the verdict it runs after.
 */

import * as fs from "node:fs"

import { addTotals, num, zeroTotals, type TokenUsageTotals } from "../../dispatch/token-usage.ts"
import type { EntryRow } from "../../journal/store.ts"
import { readCcFamily } from "./db-state.ts"
import type { EnforceDeps } from "./enforce.ts"
import { deriveSessionKey, transcriptFingerprint, type TranscriptStat } from "./identity.ts"
import type { ClaudeCodePayload, CcTokenUsageRow } from "./shim.ts"

/**
 * One assistant record's usage extracted from a transcript line.
 */
export interface ExtractedTranscriptUsage {
  /** The assistant message ID (the dedup key), "" when the record names none. */
  messageID: string
  /** The model identifier, "" when the record names none. */
  modelID: string
  /** The record's token totals (cost always 0: the transcript carries none). */
  totals: TokenUsageTotals
}

/** The transcript-harvest resume point carried by a `cc-usage-cursor` row. */
interface UsageCursor {
  /** The transcript path the offset points into. */
  transcriptPath: string
  /** The byte offset just past the last harvested complete line. */
  byteOffset: number
  /** The transcript fingerprint at harvest time (path+size+mtime). */
  fingerprint: string
}

/** A complete-line transcript slice read from a byte offset. */
interface TranscriptSlice {
  /** The slice's complete newline-terminated lines. */
  text: string
  /** The offset just past the last complete line (a partial trailing line stays). */
  endOffset: number
}

/**
 * Extracts one transcript line's assistant usage: null unless the line parses
 * to an object of `type === "assistant"` carrying an object `message.usage`.
 * Fields the record does not carry (or carries non-numerically) map to 0
 * through the shared finite-number guard; `reasoning` maps honestly from
 * `output_tokens_details.thinking_tokens` (0 when the details object is
 * absent) and `cost` is always 0 (the transcript carries no cost).
 * @param line One raw transcript JSONL line.
 * @returns The extracted usage, or null when the line is not an assistant
 *     usage record.
 */
export function extractTranscriptUsage(line: string): ExtractedTranscriptUsage | null {
  const record = parseJsonRow(line)
  if (record === null || record.type !== "assistant") return null
  const message = objOf(record.message)
  const usage = message === null ? null : objOf(message.usage)
  if (message === null || usage === null) return null
  const details = objOf(usage.output_tokens_details)
  return {
    messageID: typeof message.id === "string" ? message.id : "",
    modelID: typeof message.model === "string" ? message.model : "",
    totals: {
      ...zeroTotals(),
      input: num(usage.input_tokens),
      output: num(usage.output_tokens),
      reasoning: num(details?.thinking_tokens),
      cacheRead: num(usage.cache_read_input_tokens),
      cacheWrite: num(usage.cache_creation_input_tokens),
    },
  }
}

/**
 * Parses one stored row's payload as a plain object (arrays excluded): null
 * for a non-JSON payload or any other non-object shape. The one lenient
 * parse every family-row reader goes through.
 * @param payload The stored row's canonical JSON payload (or a raw line).
 * @returns The parsed object, or null.
 */
export function parseJsonRow(payload: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(payload)
    return objOf(parsed)
  } catch {
    return null
  }
}

/**
 * Reads a value as a plain object (arrays excluded): null otherwise.
 * @param value The raw field value.
 * @returns The object, or null.
 */
function objOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * The harvest entry point: runs the guarded harvest behind the fail-open
 * tail. An internal error journals one `error` row (prefixed
 * `claude-code usage harvest:`) through the telemetry seam, and a seam that
 * itself throws is swallowed, so the harvest never breaks the hook that runs
 * it and never affects the verdict it follows.
 * @param payload The host payload (lenient at the wire).
 * @param deps The enforcement deps.
 */
export function harvestTokenUsage(payload: ClaudeCodePayload, deps: EnforceDeps): void {
  try {
    harvestGuarded(payload, deps)
  } catch (e) {
    journalHarvestError(deps, e)
  }
}

/**
 * Journals the harvest's internal error through the telemetry seam, guarding
 * the seam itself: a dead sink is swallowed (the error row is best-effort
 * telemetry, never worth crashing a hook tail over).
 * @param deps The enforcement deps (the telemetry seam).
 * @param error The caught error.
 */
function journalHarvestError(deps: EnforceDeps, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error)
  try {
    deps.journalTelemetry({ type: "error", error: `claude-code usage harvest: ${detail}` })
  } catch {
    // fail-open: a dead telemetry sink never breaks the harvest tail
  }
}

/**
 * The guarded harvest body: each guard is a plain return, so a payload the
 * harvest does not apply to journals nothing. The shared `tokenUsage` switch
 * disables CC capture too; only the two turn-end surfaces harvest; the
 * transcript channel is surface-scoped (the session transcript for a Stop,
 * the child transcript for a SubagentStop, the same rule as the review
 * capture); and a payload with no session identity has no family to journal
 * into.
 * @param payload The host payload (lenient at the wire).
 * @param deps The enforcement deps.
 */
function harvestGuarded(payload: ClaudeCodePayload, deps: EnforceDeps): void {
  if (deps.config.tokenUsage === "off") return
  const path = transcriptPathOf(payload)
  if (path === null) return
  const sessionKey = deriveSessionKey(payload)
  if (sessionKey === null) return
  const stat = deps.transcriptStat(path)
  harvestSession(deps, sessionKey, path, transcriptFingerprint(path, stat), stat)
}

/**
 * Reads the harvest's transcript path: the session transcript for a Stop,
 * the child transcript for a SubagentStop; any other surface (or a missing
 * or empty path value) harvests nothing.
 * @param payload The host payload (lenient at the wire).
 * @returns The transcript path, or null.
 */
function transcriptPathOf(payload: ClaudeCodePayload): string | null {
  const surface = payload.hook_event_name
  if (surface !== "Stop" && surface !== "SubagentStop") return null
  const p = surface === "Stop" ? payload.transcript_path : payload.agent_transcript_path
  return typeof p === "string" && p !== "" ? p : null
}

/**
 * Harvests one session's transcript slice: reads the family once (the newest
 * cursor row sets the resume point and, in per-message mode, the already-
 * journaled message IDs), journals the extracted usage per the mode, and
 * advances the cursor. An unreadable transcript is a normal condition (the
 * file may not exist yet) and returns silently, leaving no rows.
 * @param deps The enforcement deps.
 * @param sessionKey The session family key (also the row's sessionID/parentID).
 * @param path The transcript path.
 * @param fingerprint The transcript's current fingerprint.
 * @param stat The transcript's current stat, or null when unreadable.
 */
function harvestSession(
  deps: EnforceDeps,
  sessionKey: string,
  path: string,
  fingerprint: string,
  stat: TranscriptStat | null,
): void {
  const family = readCcFamily(deps.store, sessionKey)
  const slice = readTranscriptSlice(
    path,
    cursorStartOffset(usageCursorOf(family, path), fingerprint, stat),
  )
  if (slice === null) return
  const knownIDs = deps.config.tokenUsage === "per-message" ? familyMessageIDs(family) : null
  journalUsageRows(deps, sessionKey, extractedFromSlice(slice.text, knownIDs))
  deps.journalTelemetry({
    type: "cc-usage-cursor",
    sessionID: sessionKey,
    transcriptPath: path,
    byteOffset: slice.endOffset,
    fingerprint,
  })
}

/**
 * Resolves the harvest's start offset from the transcript path's newest
 * cursor row: 0 without a cursor; the recorded offset when the fingerprint
 * is unchanged; and on a fingerprint change the recorded offset only while
 * the file still reaches it (an append keeps the recorded history live). A
 * rewrite that left the offset past the file's end resets to 0 (the offset
 * points into dead history).
 * @param cursor The transcript path's newest cursor row, or null.
 * @param fingerprint The transcript's current fingerprint.
 * @param stat The transcript's current stat, or null when unreadable.
 * @returns The byte offset to read from.
 */
function cursorStartOffset(
  cursor: UsageCursor | null,
  fingerprint: string,
  stat: TranscriptStat | null,
): number {
  if (cursor === null) return 0
  if (cursor.fingerprint === fingerprint) return cursor.byteOffset
  if (stat === null || stat.size < cursor.byteOffset) return 0
  return cursor.byteOffset
}

/**
 * Reads the transcript path's newest `cc-usage-cursor` row (newest wins: the
 * family is oldest-first, so the scan runs from the tail). Cursor rows for
 * other transcript paths are skipped, so alternating surfaces (a parent
 * Stop and a child SubagentStop harvesting into one family) each resume
 * from their own cursor instead of resetting on every path switch. A corrupt
 * row that names the path is no cursor (the next harvest starts from 0);
 * a row whose payload does not name a parseable path is skipped, so another
 * path's corrupt row cannot reset this path's resume.
 * @param family The session family's entry rows, oldest first.
 * @param path The transcript path whose cursor to read.
 * @returns The parsed cursor, or null when the family carries none for the
 *     path.
 */
function usageCursorOf(family: EntryRow[], path: string): UsageCursor | null {
  for (let i = family.length - 1; i >= 0; i -= 1) {
    const row = family[i]!
    if (row.type !== "cc-usage-cursor") continue
    const parsed = parseJsonRow(row.payload)
    if (parsed === null || typeof parsed.transcriptPath !== "string") continue
    if (parsed.transcriptPath !== path) continue
    if (typeof parsed.byteOffset !== "number" || typeof parsed.fingerprint !== "string") {
      return null
    }
    return {
      transcriptPath: parsed.transcriptPath,
      byteOffset: parsed.byteOffset,
      fingerprint: parsed.fingerprint,
    }
  }
  return null
}

/**
 * Collects the message IDs already present in the family's `token-usage`
 * rows (the per-message mode's second dedup layer, so a re-read after a
 * cursor loss cannot double-journal a message).
 * @param family The session family's entry rows, oldest first.
 * @returns The set of journaled message IDs.
 */
function familyMessageIDs(family: EntryRow[]): Set<string> {
  const ids = new Set<string>()
  for (const row of family) {
    if (row.type !== "token-usage") continue
    const parsed = parseJsonRow(row.payload)
    if (parsed === null) continue
    const id = parsed.messageID
    if (typeof id === "string" && id !== "") ids.add(id)
  }
  return ids
}

/**
 * Extracts the slice's assistant usage records: one per complete line,
 * skipping non-usage lines. A non-empty message ID dedups first-wins within
 * the slice and, in per-message mode, against the family's journaled IDs; a
 * record without an ID is never deduped (there is no key to dedup on).
 * @param text The slice's complete lines.
 * @param knownIDs The family's journaled message IDs, or null in summary mode.
 * @returns The extracted records, in transcript order.
 */
function extractedFromSlice(
  text: string,
  knownIDs: Set<string> | null,
): ExtractedTranscriptUsage[] {
  const records: ExtractedTranscriptUsage[] = []
  const seen = new Set<string>()
  for (const line of text.split("\n")) {
    const record = extractTranscriptUsage(line)
    if (record === null) continue
    if (record.messageID !== "") {
      if (seen.has(record.messageID)) continue
      if (knownIDs !== null && knownIDs.has(record.messageID)) continue
      seen.add(record.messageID)
    }
    records.push(record)
  }
  return records
}

/**
 * Journals the extracted usage per the `tokenUsage` mode: one row per record
 * in `per-message` mode; in `summary` mode one `session-rollup` row covering
 * the slice, and only when the slice carries non-zero usage (a zero-usage
 * slice journals no token row, the cursor still advances).
 * @param deps The enforcement deps (the telemetry seam).
 * @param sessionKey The session family key (also the row's sessionID/parentID).
 * @param records The slice's extracted usage records.
 */
function journalUsageRows(
  deps: EnforceDeps,
  sessionKey: string,
  records: ExtractedTranscriptUsage[],
): void {
  if (deps.config.tokenUsage === "per-message") {
    for (const record of records) deps.journalTelemetry(perMessageRow(sessionKey, record))
    return
  }
  const sliceTotals = records.reduce((sum, r) => addTotals(sum, r.totals), zeroTotals())
  if (hasUsage(sliceTotals)) {
    deps.journalTelemetry({
      type: "token-usage",
      event: "session-rollup",
      sessionID: sessionKey,
      parentID: sessionKey,
      tokens: tokensOf(sliceTotals),
      cost: 0,
    })
  }
}

/**
 * Builds one per-message token-usage row: `parentID` is the session key
 * itself (CC has no childToParent ledger; own ID is the parent-session
 * same-case semantics), `providerID` is empty (the transcript names none).
 * @param sessionKey The session family key.
 * @param record The extracted usage record.
 * @returns The row to journal.
 */
function perMessageRow(sessionKey: string, record: ExtractedTranscriptUsage): CcTokenUsageRow {
  return {
    type: "token-usage",
    sessionID: sessionKey,
    parentID: sessionKey,
    messageID: record.messageID,
    modelID: record.modelID,
    providerID: "",
    tokens: tokensOf(record.totals),
    cost: 0,
  }
}

/**
 * Strips the cost component from shared totals into the row's token block
 * (CC rows carry cost as the separate always-0 scalar).
 * @param totals The totals to strip.
 * @returns The five token components.
 */
function tokensOf(totals: TokenUsageTotals): {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
} {
  return {
    input: totals.input,
    output: totals.output,
    reasoning: totals.reasoning,
    cacheRead: totals.cacheRead,
    cacheWrite: totals.cacheWrite,
  }
}

/**
 * True when any token component is non-zero (cost is always 0 on the CC
 * path, so it takes no part in the decision).
 * @param totals The slice totals to test.
 * @returns True when the slice carries usage.
 */
function hasUsage(totals: TokenUsageTotals): boolean {
  return (
    totals.input !== 0 ||
    totals.output !== 0 ||
    totals.reasoning !== 0 ||
    totals.cacheRead !== 0 ||
    totals.cacheWrite !== 0
  )
}

/**
 * Reads a transcript slice from a byte offset: only complete
 * newline-terminated lines are returned, so a partial trailing line (a
 * record still being written) stays for the next harvest. An unreadable file
 * returns null silently: a missing transcript is a normal condition, not an
 * error row.
 * @param transcriptPath The transcript file path.
 * @param offset The byte offset to read from.
 * @returns The slice, or null when the file cannot be read.
 */
function readTranscriptSlice(transcriptPath: string, offset: number): TranscriptSlice | null {
  try {
    const fd = fs.openSync(transcriptPath, "r")
    try {
      const size = fs.fstatSync(fd).size
      if (size <= offset) return { text: "", endOffset: offset }
      const buffer = Buffer.alloc(size - offset)
      const read = fs.readSync(fd, buffer, 0, buffer.length, offset)
      return completeLines(buffer.toString("utf8", 0, read), offset)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

/**
 * Trims a raw slice to its complete lines: text past the last newline is a
 * partial record and stays unread (the offset stops just past the last
 * complete line). The advanced offset is a byte offset (the cursor resumes
 * by byte), so the consumed text's UTF-8 byte length is measured, not its
 * character count: a multi-byte record must not leave the next harvest
 * resuming mid-record.
 * @param text The raw bytes read, decoded.
 * @param offset The byte offset the slice was read from.
 * @returns The complete-line slice.
 */
function completeLines(text: string, offset: number): TranscriptSlice {
  const lastNewline = text.lastIndexOf("\n")
  if (lastNewline === -1) return { text: "", endOffset: offset }
  const consumed = text.slice(0, lastNewline + 1)
  return { text: consumed, endOffset: offset + Buffer.byteLength(consumed, "utf8") }
}
