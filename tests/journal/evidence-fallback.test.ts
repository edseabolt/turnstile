/**
 * @fileoverview Decision-time journal evidence fallback tests: the fold
 * helper reads the journaled `child-edge` rows naming the parent (last-wins
 * per child, hostile keys and agents degraded) and the in-window exit-0
 * `evidence` rows for the parent or those edge children, and fails open (a
 * throwing store or a hostile parent folds nothing). A real-store test pins
 * the newest-tail read: rows past the fold caps never hide the current
 * parent's rows.
 */

import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import {
  journalEvidenceFor,
  MAX_EDGE_ROWS,
  MAX_EVIDENCE_ROWS,
} from "../../src/journal/evidence-fallback.ts"
import { openDatabase } from "../../src/journal/db.ts"
import type { EntryFilter, EntryRow, JournalStore } from "../../src/journal/store.ts"

/** An ISO stamp comfortably after the epoch-bound windows the tests use. */
const TS = "2026-12-26T00:00:00.000Z"

/**
 * Builds one stored entry row over a payload object.
 * @param type The row's entry type.
 * @param sessionID The row's session family key (null for a shared row).
 * @param payload The payload fields (the `ts` stamp is added).
 * @param seq The append-order sequence number.
 * @returns The stored row.
 */
function row(
  type: string,
  sessionID: string | null,
  payload: Record<string, unknown>,
  seq: number,
): EntryRow {
  return {
    harness: "opencode",
    family: sessionID ?? "shared",
    seq,
    ts: TS,
    type,
    sessionID,
    payload: JSON.stringify({ ...payload, ts: TS }),
    prevHash: "",
    hash: "",
    trustRoot: false,
    cursor: `c${seq}`,
  }
}

/**
 * Builds a storage-port stub over canned rows, honoring the filter fields
 * the fold helper passes (`harness`, `type`, `since`, `limit`, `newest`) the
 * same way the SQLite port does (lexicographic ISO `since`, append order;
 * `limit` keeps the OLDEST rows unless `newest` is set, which keeps the
 * newest).
 * @param rows The canned rows, oldest-first.
 * @returns The stub store.
 */
function storeWith(rows: EntryRow[]): JournalStore {
  return {
    readEntries: (filter?: EntryFilter): EntryRow[] => {
      const matched = rows.filter(
        (r) =>
          (filter?.harness === undefined || r.harness === filter.harness) &&
          (filter?.type === undefined || r.type === filter.type) &&
          (filter?.since === undefined || r.ts >= filter.since),
      )
      if (filter?.limit === undefined) return matched
      return filter.newest === true ? matched.slice(-filter.limit) : matched.slice(0, filter.limit)
    },
  } as unknown as JournalStore
}

/** A well-shaped `child-edge` payload row. */
function edgeRow(child: string, parent: string, agent: unknown, seq: number): EntryRow {
  return row(
    "child-edge",
    child,
    { type: "child-edge", sessionID: child, parent, ...(agent !== undefined ? { agent } : {}) },
    seq,
  )
}

/** A well-shaped `evidence` payload row. */
function evidenceRow(session: string, exit: number, seq: number, ts?: unknown): EntryRow {
  const built = row(
    "evidence",
    session,
    { type: "evidence", sessionID: session, event: "observed", exit },
    seq,
  )
  if (ts !== undefined)
    built.payload = JSON.stringify({ ts, type: "evidence", event: "observed", exit })
  return built
}

test("journalEvidenceFor folds last-wins edges naming the parent and in-window exit-0 hits", () => {
  const store = storeWith([
    edgeRow("c1", "p1", "test-runner", 1),
    edgeRow("c1", "p1", "reviewer", 2),
    edgeRow("c2", "p1", undefined, 3),
    evidenceRow("c1", 0, 4),
    evidenceRow("p1", 0, 5),
  ])
  const folded = journalEvidenceFor(store, "opencode", "p1", 0)
  assert.deepEqual(folded.edges, [
    { child: "c1", agent: "reviewer" },
    { child: "c2", agent: "" },
  ])
  assert.deepEqual(folded.hits, [
    { session: "c1", ts: Date.parse(TS) },
    { session: "p1", ts: Date.parse(TS) },
  ])
})

test("journalEvidenceFor drops a hostile parent without reading", () => {
  const reads: EntryFilter[] = []
  const store = storeWith([])
  const wrapped: JournalStore = {
    readEntries: (filter?: EntryFilter) => {
      reads.push(filter ?? {})
      return store.readEntries(filter)
    },
  } as unknown as JournalStore
  const folded = journalEvidenceFor(wrapped, "opencode", "BAD PARENT!", 0)
  assert.deepEqual(folded, { edges: [], hits: [] })
  assert.equal(reads.length, 0, "a hostile parent reads nothing")
})

test("journalEvidenceFor skips rows failing the session shape or the parent match", () => {
  const corrupt = edgeRow("c4", "p1", "test-runner", 4)
  corrupt.payload = "{not json"
  const array = edgeRow("c5", "p1", "test-runner", 5)
  array.payload = "[1,2]"
  const store = storeWith([
    edgeRow("BAD CHILD!", "p1", "test-runner", 1),
    edgeRow("c1", "p2", "test-runner", 2),
    row("child-edge", "c3", { type: "child-edge", parent: 42 }, 3),
    corrupt,
    array,
  ])
  const folded = journalEvidenceFor(store, "opencode", "p1", 0)
  assert.deepEqual(folded.edges, [])
  assert.deepEqual(folded.hits, [])
})

test("journalEvidenceFor folds only observed exit-0 rows inside the window for known sessions", () => {
  const store = storeWith([
    edgeRow("c1", "p1", "test-runner", 0),
    evidenceRow("c1", 1, 1),
    evidenceRow("c1", 0, 2),
    row("evidence", "c1", { type: "evidence", event: "recorded", exit: 0 }, 3),
    evidenceRow("c9", 0, 4),
    evidenceRow("c1", 0, 5, "not-a-stamp"),
  ])
  const folded = journalEvidenceFor(store, "opencode", "p1", Date.parse(TS))
  // Row 2 (exit 0, in window, c1 known) folds; row 1 (non-zero exit), row 3
  // (non-observed event), and row 4 (unknown session) fold nothing; row 5
  // folds with a degraded 0 timestamp (hostile payload stamp).
  assert.deepEqual(folded.hits, [
    { session: "c1", ts: Date.parse(TS) },
    { session: "c1", ts: 0 },
  ])
})

test("journalEvidenceFor returns the empty fold when the store throws", () => {
  const store = {
    readEntries: () => {
      throw new Error("db gone")
    },
  } as unknown as JournalStore
  assert.deepEqual(journalEvidenceFor(store, "opencode", "p1", 0), { edges: [], hits: [] })
})

/**
 * Appends rows through the real SQLite store in one write unit. Rows are
 * plain inserts (the fold parses payloads and never verifies the chain).
 * @param store The real store to insert through.
 * @param rows The rows to append, in append order.
 */
function seedRealRows(
  store: JournalStore,
  rows: Array<{ type: string; sessionID: string; payload: Record<string, unknown> }>,
): void {
  store.withImmediateWrite((tx) => {
    for (const r of rows) {
      tx.insertEntry({
        harness: "opencode",
        family: r.sessionID,
        ts: TS,
        type: r.type,
        sessionID: r.sessionID,
        payload: JSON.stringify({ ...r.payload, ts: TS }),
        prevHash: "",
        hash: "",
      })
    }
  })
}

test("journalEvidenceFor reads the newest tail: rows past the caps never hide the current parent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-fallback-tail-"))
  const opened = openDatabase(path.join(dir, "t.db"))
  try {
    const store = opened.store
    const rows = []
    for (let i = 0; i < MAX_EDGE_ROWS; i++) {
      rows.push({
        type: "child-edge",
        sessionID: `old-child-${i}`,
        payload: { type: "child-edge", sessionID: `old-child-${i}`, parent: `old-parent-${i}` },
      })
    }
    for (let i = 0; i < MAX_EVIDENCE_ROWS; i++) {
      rows.push({
        type: "evidence",
        sessionID: `old-child-${i}`,
        payload: { type: "evidence", sessionID: `old-child-${i}`, event: "observed", exit: 0 },
      })
    }
    rows.push(
      {
        type: "child-edge",
        sessionID: "c1",
        payload: { type: "child-edge", sessionID: "c1", parent: "p1", agent: "reviewer" },
      },
      {
        type: "evidence",
        sessionID: "c1",
        payload: { type: "evidence", sessionID: "c1", event: "observed", exit: 0 },
      },
    )
    seedRealRows(store, rows)
    const folded = journalEvidenceFor(store, "opencode", "p1", 0)
    assert.deepEqual(folded.edges, [{ child: "c1", agent: "reviewer" }])
    assert.deepEqual(folded.hits, [{ session: "c1", ts: Date.parse(TS) }])
  } finally {
    opened.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
