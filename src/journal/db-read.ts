/**
 * @fileoverview Read surface over the storage port: typed shaping of stored
 * entry rows into the parsed-entry shapes the file reader used to return.
 * Members land one-for-one with their consumers; there is deliberately no
 * general-purpose query escape hatch (the port's `readEntries` filter is the
 * one entry query). Read-only and fail-open throughout: a database read
 * failure or a corrupt payload yields the entries read so far, never a throw.
 */

import type { JournalEntry } from "./journal.ts"
import type { JournalStore } from "./store.ts"

/**
 * Reads one session's journal entries, oldest-first, shaped as the parsed
 * entry objects the JSONL file reader returned (the payload's data fields,
 * `ts` included). The read selects the session's rows through the port's
 * session filter, so the count covers every family the session's rows live
 * in. Fail-open: a database read failure yields [] and a corrupt payload
 * (a raw-database write) is skipped while the rest still parse.
 * @param store The storage port to read through.
 * @param harness The harness data key naming the rows to read.
 * @param sessionID The session whose entries are read.
 * @returns The parsed entries, oldest-first.
 */
export function entriesForSession(
  store: JournalStore,
  harness: string,
  sessionID: string,
): JournalEntry[] {
  let rows
  try {
    rows = store.readEntries({ harness, sessionID })
  } catch {
    // unreadable database: nothing to count
    return []
  }
  const entries: JournalEntry[] = []
  for (const row of rows) {
    try {
      const parsed: unknown = JSON.parse(row.payload)
      // Plain objects only: arrays and JSON scalars are not entry shapes.
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        entries.push(parsed as JournalEntry)
      }
    } catch {
      // corrupt payload: skip, keep the rest
    }
  }
  return entries
}
