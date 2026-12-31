/**
 * @fileoverview Tests for the storage port contract in
 * `src/journal/db-store.mjs`, the one implementation of the `JournalStore`
 * port (`src/journal/store.ts`): the serialized write unit (including the
 * deterministic two-connection busy interleave and the rollback path), the
 * chained-append composition over the chain primitives, the opaque cursor
 * token, every entry-filter field, the FTS capability's both branches
 * (index search and the documented sequential-scan degradation), and each
 * single-row write and read.
 */

import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"

import { canonicalJson, recordHash } from "../../src/journal/chain.ts"
import { closeDatabase, openDatabase } from "../../src/journal/db.ts"
import type { OpenedDatabase } from "../../src/journal/db.ts"
import { createDbStore, probeFts } from "../../src/journal/db-store.mjs"
import { BASE_STATEMENTS } from "../../src/journal/schema.mjs"
import type { EntryRow, JournalStore } from "../../src/journal/store.ts"

/** Busy timeout for interleave tests: short enough to fail fast, long
 * enough for the loser's wait to be scheduled deterministically. */
const BUSY_MS = 50

/** Creates an isolated temp directory for one test's database file. */
function scratch(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-dbstore-test-"))
}

/** Opens a database in a fresh temp dir and returns it with its dir. */
function openedStore(options?: { busyTimeoutMs?: number; ftsProbe?: () => boolean }): {
  opened: OpenedDatabase
  dir: string
} {
  const dir = scratch()
  return { opened: openDatabase(path.join(dir, "t.db"), options), dir }
}

/** Cleans up one test's opened database and temp dir. */
function cleanup(opened: OpenedDatabase, dir: string): void {
  closeDatabase(opened)
  fs.rmSync(dir, { recursive: true, force: true })
}

let clock = 0

/**
 * Appends one chained row the way the journaler will: reads the head,
 * hashes `{ prevHash, ts, payload }`, inserts, and upserts the head with
 * the row's hash appended to the open epoch's leaves. Runs entirely inside
 * one `withImmediateWrite` unit.
 * @param store The store to append through.
 * @param harness The harness value.
 * @param family The family key.
 * @param data The payload data fields.
 * @returns The inserted row's seq, cursor token, hash, and ts.
 */
function appendChained(
  store: JournalStore,
  harness: string,
  family: string,
  data: Record<string, unknown>,
): { seq: number; cursor: string; hash: string; ts: string } {
  return store.withImmediateWrite((tx) => {
    clock += 1
    const ts = `2026-01-01T00:00:${String(clock).padStart(2, "0")}.000Z`
    const head = tx.readChainHead(harness, family)
    const prevHash = head?.headHash ?? ""
    const payload = canonicalJson(data)
    const hash = recordHash(prevHash, ts, data)
    const inserted = tx.insertEntry({
      harness,
      family,
      ts,
      type: "test-row",
      payload,
      prevHash,
      hash,
    })
    tx.writeChainHead({
      harness,
      family,
      seq: inserted.seq,
      headHash: hash,
      epochIndex: head?.epochIndex ?? 0,
      epochLeaves: [...(head?.epochLeaves ?? []), hash],
      updatedAt: ts,
    })
    return { seq: inserted.seq, cursor: inserted.cursor, hash, ts }
  })
}

/** Reads the chain head through a write unit (the port exposes the head
 * only inside the serialized write view). */
function headOf(store: JournalStore, harness: string, family: string) {
  return store.withImmediateWrite((tx) => tx.readChainHead(harness, family))
}

test("withImmediateWrite commits on success and rolls back and rethrows on failure", () => {
  const { opened, dir } = openedStore()
  try {
    const result = opened.store.withImmediateWrite((tx) => {
      tx.insertEntry({
        harness: "oc",
        family: "f",
        ts: "t",
        type: "x",
        payload: "{}",
        prevHash: "",
        hash: "h1",
      })
      return "value"
    })
    assert.equal(result, "value")
    assert.equal(opened.store.readEntries().length, 1)
    assert.throws(() => {
      opened.store.withImmediateWrite((tx) => {
        tx.insertEntry({
          harness: "oc",
          family: "f",
          ts: "t",
          type: "x",
          payload: "{}",
          prevHash: "h1",
          hash: "h2",
        })
        throw new Error("boom")
      })
    }, /boom/)
    // The rolled-back insert left nothing behind.
    assert.equal(opened.store.readEntries().length, 1)
  } finally {
    cleanup(opened, dir)
  }
})

test("withImmediateWrite serializes writers: the loser hits the busy wait, then lands", () => {
  const { opened: a, dir } = openedStore({ busyTimeoutMs: BUSY_MS })
  const b = openDatabase(path.join(dir, "t.db"), { busyTimeoutMs: BUSY_MS })
  try {
    // Hold A's write unit open; B's BEGIN IMMEDIATE cannot take the write
    // lock and fails after its (short) busy timeout.
    let busyCode: string | undefined
    let busyErrcode: number | undefined
    let busyMessage: string | undefined
    a.store.withImmediateWrite((tx) => {
      tx.insertEntry({
        harness: "oc",
        family: "f",
        ts: "t1",
        type: "x",
        payload: "{}",
        prevHash: "",
        hash: "h1",
      })
      try {
        b.store.withImmediateWrite((txB) => {
          txB.insertEntry({
            harness: "oc",
            family: "f",
            ts: "t2",
            type: "x",
            payload: "{}",
            prevHash: "h1",
            hash: "h2",
          })
        })
      } catch (err) {
        busyCode = (err as { code?: string }).code
        busyErrcode = (err as { errcode?: number }).errcode
        busyMessage = (err as Error).message
      }
    })
    // errcode 5 is SQLITE_BUSY: the loser failed on the write lock itself,
    // not on some unrelated error.
    assert.equal(busyCode, "ERR_SQLITE_ERROR")
    assert.equal(busyErrcode, 5)
    assert.match(busyMessage ?? "", /database is locked/)
    // After A releases, B's write lands: no lost row, one chain.
    b.store.withImmediateWrite((txB) => {
      txB.insertEntry({
        harness: "oc",
        family: "f",
        ts: "t2",
        type: "x",
        payload: "{}",
        prevHash: "h1",
        hash: "h2",
      })
    })
    const rows = a.store.readEntries()
    assert.deepEqual(
      rows.map((r) => r.seq),
      [1, 2],
    )
    assert.equal(rows[1]?.prevHash, "h1")
  } finally {
    cleanup(a, dir)
    closeDatabase(b)
  }
})

test("withImmediateWrite serializes writers in the reversed order too", () => {
  const { opened: a, dir } = openedStore({ busyTimeoutMs: BUSY_MS })
  const b = openDatabase(path.join(dir, "t.db"), { busyTimeoutMs: BUSY_MS })
  try {
    let busyCode: string | undefined
    let busyErrcode: number | undefined
    b.store.withImmediateWrite((txB) => {
      txB.insertEntry({
        harness: "oc",
        family: "f",
        ts: "t1",
        type: "x",
        payload: "{}",
        prevHash: "",
        hash: "h1",
      })
      try {
        a.store.withImmediateWrite((tx) => {
          tx.insertEntry({
            harness: "oc",
            family: "f",
            ts: "t2",
            type: "x",
            payload: "{}",
            prevHash: "h1",
            hash: "h2",
          })
        })
      } catch (err) {
        busyCode = (err as { code?: string }).code
        busyErrcode = (err as { errcode?: number }).errcode
      }
    })
    assert.equal(busyCode, "ERR_SQLITE_ERROR")
    assert.equal(busyErrcode, 5)
    a.store.withImmediateWrite((tx) => {
      tx.insertEntry({
        harness: "oc",
        family: "f",
        ts: "t2",
        type: "x",
        payload: "{}",
        prevHash: "h1",
        hash: "h2",
      })
    })
    assert.deepEqual(
      b.store.readEntries().map((r) => r.seq),
      [1, 2],
    )
  } finally {
    cleanup(a, dir)
    closeDatabase(b)
  }
})

test("chained appends compose: the head advances and the fold re-derives every hash", () => {
  const { opened, dir } = openedStore()
  try {
    const first = appendChained(opened.store, "oc", "fam", { n: 1 })
    const second = appendChained(opened.store, "oc", "fam", { n: 2 })
    assert.deepEqual([first.seq, second.seq], [1, 2])
    assert.equal(second.hash, recordHash(first.hash, second.ts, { n: 2 }))
    const head = headOf(opened.store, "oc", "fam")
    assert.equal(head?.seq, 2)
    assert.equal(head?.headHash, second.hash)
    assert.deepEqual(head?.epochLeaves, [first.hash, second.hash])
  } finally {
    cleanup(opened, dir)
  }
})

test("chained appends are independent per (harness, family)", () => {
  const { opened, dir } = openedStore()
  try {
    const a = appendChained(opened.store, "oc", "fam-a", { n: 1 })
    const b = appendChained(opened.store, "cc", "fam-a", { n: 1 })
    const c = appendChained(opened.store, "oc", "fam-b", { n: 1 })
    assert.deepEqual([a.seq, b.seq, c.seq], [1, 1, 1])
    assert.equal(headOf(opened.store, "oc", "fam-a")?.headHash, a.hash)
    assert.equal(headOf(opened.store, "cc", "fam-a")?.headHash, b.hash)
    assert.equal(headOf(opened.store, "oc", "fam-b")?.headHash, c.hash)
  } finally {
    cleanup(opened, dir)
  }
})

test("readChainHead is null before the first append", () => {
  const { opened, dir } = openedStore()
  try {
    assert.equal(headOf(opened.store, "oc", "fam"), null)
  } finally {
    cleanup(opened, dir)
  }
})

test("the cursor token is opaque: a follow resumes from the token the adapter returned", () => {
  const { opened, dir } = openedStore()
  try {
    for (const n of [1, 2, 3]) appendChained(opened.store, "oc", "fam", { n })
    const page1 = opened.store.entriesAfterCursor(null)
    assert.equal(page1.entries.length, 3)
    const resume = page1.nextCursor
    assert.ok(typeof resume === "string" && resume.length > 0)
    // The token is not the rowid itself: consumers cannot derive it.
    assert.notEqual(resume, "3")
    // A second store instance over the same file resumes from the token.
    const second = openDatabase(path.join(dir, "t.db"))
    try {
      const page2 = second.store.entriesAfterCursor(resume)
      assert.equal(page2.entries.length, 0)
      assert.equal(page2.nextCursor, resume)
      // A cursor saved through the port round-trips through the token.
      second.store.saveFollowCursor("cli", "oc", resume, "2026-01-01T00:00:09.000Z")
      const saved = second.store.getFollowCursor("cli", "oc")
      assert.equal(saved?.cursor, resume)
      assert.deepEqual(
        second.store.entriesAfterCursor(saved?.cursor ?? null).entries.map((e) => e.seq),
        [],
      )
    } finally {
      closeDatabase(second)
    }
  } finally {
    cleanup(opened, dir)
  }
})

test("a null cursor reads from the beginning and an invalid token is rejected", () => {
  const { opened, dir } = openedStore()
  try {
    // Before the first entry exists, a null cursor yields a null resume point.
    assert.deepEqual(opened.store.entriesAfterCursor(null), { entries: [], nextCursor: null })
    appendChained(opened.store, "oc", "fam", { n: 1 })
    assert.equal(opened.store.entriesAfterCursor(null).entries.length, 1)
    assert.throws(() => opened.store.entriesAfterCursor("bogus"), /invalid cursor token/)
    assert.throws(() => opened.store.saveFollowCursor("n", "oc", "bogus", "t"), /invalid cursor/)
  } finally {
    cleanup(opened, dir)
  }
})

test("entriesAfterCursor honors the harness scope and limit", () => {
  const { opened, dir } = openedStore()
  try {
    appendChained(opened.store, "oc", "fam", { n: 1 })
    appendChained(opened.store, "cc", "fam", { n: 2 })
    appendChained(opened.store, "oc", "fam", { n: 3 })
    const oc = opened.store.entriesAfterCursor(null, { harness: "oc" })
    assert.deepEqual(
      oc.entries.map((e) => e.harness),
      ["oc", "oc"],
    )
    const limited = opened.store.entriesAfterCursor(null, { limit: 2 })
    assert.equal(limited.entries.length, 2)
    assert.equal(limited.nextCursor, limited.entries[1]?.cursor)
    const after = opened.store.entriesAfterCursor(limited.nextCursor, { limit: 2 })
    assert.equal(after.entries.length, 1)
  } finally {
    cleanup(opened, dir)
  }
})

/** Seeds one entry directly through a write unit (no chain composition). */
function seedEntry(
  store: JournalStore,
  fields: {
    harness: string
    family: string
    ts: string
    type: string
    sessionID?: string
    payload?: string
  },
): EntryRow {
  return store.withImmediateWrite((tx) => {
    const inserted = tx.insertEntry({
      harness: fields.harness,
      family: fields.family,
      ts: fields.ts,
      type: fields.type,
      sessionID: fields.sessionID ?? null,
      payload: fields.payload ?? "{}",
      prevHash: "",
      hash: "h",
    })
    return tx.readEntries().find((r) => r.cursor === inserted.cursor) as EntryRow
  })
}

test("readEntries filters by each field: harness, family, sessionID, type", () => {
  const { opened, dir } = openedStore()
  try {
    seedEntry(opened.store, {
      harness: "oc",
      family: "fam-a",
      ts: "2026-01-01T00:00:01.000Z",
      type: "gate",
      sessionID: "s1",
    })
    seedEntry(opened.store, {
      harness: "cc",
      family: "fam-b",
      ts: "2026-01-01T00:00:02.000Z",
      type: "verdict",
      sessionID: "s2",
    })
    assert.equal(opened.store.readEntries({ harness: "oc" }).length, 1)
    assert.equal(opened.store.readEntries({ family: "fam-b" }).length, 1)
    assert.equal(opened.store.readEntries({ sessionID: "s2" }).length, 1)
    assert.equal(opened.store.readEntries({ type: "gate" }).length, 1)
    assert.equal(opened.store.readEntries({ harness: "oc", type: "gate" }).length, 1)
    assert.equal(opened.store.readEntries({ harness: "oc", type: "verdict" }).length, 0)
  } finally {
    cleanup(opened, dir)
  }
})

test("readEntries since and until bound the timestamp window", () => {
  const { opened, dir } = openedStore()
  try {
    seedEntry(opened.store, {
      harness: "oc",
      family: "f",
      ts: "2026-01-01T00:00:01.000Z",
      type: "x",
    })
    seedEntry(opened.store, {
      harness: "oc",
      family: "f",
      ts: "2026-01-02T00:00:00.000Z",
      type: "x",
    })
    seedEntry(opened.store, {
      harness: "oc",
      family: "f",
      ts: "2026-01-03T00:00:00.000Z",
      type: "x",
    })
    assert.equal(opened.store.readEntries({ since: "2026-01-02T00:00:00.000Z" }).length, 2)
    assert.equal(opened.store.readEntries({ until: "2026-01-02T00:00:00.000Z" }).length, 2)
    assert.equal(
      opened.store.readEntries({
        since: "2026-01-02T00:00:00.000Z",
        until: "2026-01-02T00:00:00.000Z",
      }).length,
      1,
    )
  } finally {
    cleanup(opened, dir)
  }
})

test("readEntries limit caps the result and tailPerFamily keeps the last N per family", () => {
  const { opened, dir } = openedStore()
  try {
    for (const [family, n] of [
      ["fam-a", 1],
      ["fam-a", 2],
      ["fam-a", 3],
      ["fam-b", 4],
      ["fam-b", 5],
    ] as const) {
      seedEntry(opened.store, {
        harness: "oc",
        family,
        ts: `2026-01-0${n}T00:00:00.000Z`,
        type: "x",
        payload: JSON.stringify({ n }),
      })
    }
    assert.equal(opened.store.readEntries({ limit: 3 }).length, 3)
    const tail = opened.store.readEntries({ tailPerFamily: 2 })
    assert.deepEqual(
      tail.map((r) => JSON.parse(r.payload).n as number),
      [2, 3, 4, 5],
    )
    const tailOne = opened.store.readEntries({ tailPerFamily: 1 })
    assert.deepEqual(
      tailOne.map((r) => JSON.parse(r.payload).n as number),
      [3, 5],
    )
  } finally {
    cleanup(opened, dir)
  }
})

test("readEntries newest flips the limit to keep the newest rows in append order", () => {
  const { opened, dir } = openedStore()
  try {
    for (const n of [1, 2, 3, 4, 5]) {
      seedEntry(opened.store, {
        harness: "oc",
        family: "f",
        ts: `2026-01-0${n}T00:00:00.000Z`,
        type: "x",
        payload: JSON.stringify({ n }),
      })
    }
    // Without `newest` the limit keeps the oldest rows; with it the newest
    // survive, still returned oldest-first.
    assert.deepEqual(
      opened.store.readEntries({ limit: 2 }).map((r) => JSON.parse(r.payload).n as number),
      [1, 2],
    )
    assert.deepEqual(
      opened.store
        .readEntries({ limit: 2, newest: true })
        .map((r) => JSON.parse(r.payload).n as number),
      [4, 5],
    )
    // `newest` without a limit bounds nothing, like `limit` alone.
    assert.equal(opened.store.readEntries({ newest: true }).length, 5)
  } finally {
    cleanup(opened, dir)
  }
})

test("countEntries counts all rows and rows matching a type filter", () => {
  const { opened, dir } = openedStore()
  try {
    seedEntry(opened.store, {
      harness: "oc",
      family: "f",
      ts: "t1",
      type: "gate",
    })
    seedEntry(opened.store, {
      harness: "oc",
      family: "f",
      ts: "t2",
      type: "verdict",
    })
    assert.equal(opened.store.countEntries(), 2)
    assert.equal(opened.store.countEntries({ type: "gate" }), 1)
    assert.equal(opened.store.countEntries({ harness: "cc" }), 0)
  } finally {
    cleanup(opened, dir)
  }
})

test("listFamilies returns the distinct (harness, family) pairs", () => {
  const { opened, dir } = openedStore()
  try {
    seedEntry(opened.store, { harness: "oc", family: "fam-a", ts: "t", type: "x" })
    seedEntry(opened.store, { harness: "oc", family: "fam-a", ts: "t2", type: "x" })
    seedEntry(opened.store, { harness: "cc", family: "fam-b", ts: "t", type: "x" })
    assert.deepEqual(opened.store.listFamilies(), [
      { harness: "cc", family: "fam-b" },
      { harness: "oc", family: "fam-a" },
    ])
  } finally {
    cleanup(opened, dir)
  }
})

test("appendTrace and readTrace round-trip with filters", () => {
  const { opened, dir } = openedStore()
  try {
    opened.store.appendTrace({
      harness: "oc",
      ts: "2026-01-01T00:00:01.000Z",
      agent: "orchestrator",
      event: "dispatch",
      detail: "planner",
      sessionID: "s1",
    })
    opened.store.appendTrace({
      harness: "cc",
      ts: "2026-01-01T00:00:02.000Z",
      agent: "reviewer",
      event: "verdict",
      detail: "approved",
    })
    assert.equal(opened.store.readTrace().length, 2)
    assert.equal(opened.store.readTrace({ harness: "oc" }).length, 1)
    assert.equal(opened.store.readTrace({ sessionID: "s1" }).length, 1)
    assert.equal(opened.store.readTrace({ since: "2026-01-01T00:00:02.000Z" }).length, 1)
    assert.equal(opened.store.readTrace({ until: "2026-01-01T00:00:01.000Z" }).length, 1)
    assert.equal(opened.store.readTrace({ limit: 1 }).length, 1)
    const first = opened.store.readTrace()[0]
    assert.equal(first?.agent, "orchestrator")
    assert.equal(first?.sessionID, "s1")
  } finally {
    cleanup(opened, dir)
  }
})

test("recordAnchor dedups on the (harness, source, epoch, sink) key", () => {
  const { opened, dir } = openedStore()
  try {
    const ref = {
      harness: "oc",
      source: "repo",
      epoch: 3,
      sink: "git-note",
      root: "r",
      head: "h",
      ts: "t",
    }
    opened.store.recordAnchor(ref)
    opened.store.recordAnchor({ ...ref, head: "h2" })
    const anchors = opened.store.anchorsForVerify()
    assert.equal(anchors.length, 1)
    assert.equal(anchors[0]?.head, "h")
    opened.store.recordAnchor({ ...ref, epoch: 4 })
    assert.equal(opened.store.anchorsForVerify().length, 2)
  } finally {
    cleanup(opened, dir)
  }
})

test("recordEvidence dedups on the content-addressed bundle_id and record stamping works", () => {
  const { opened, dir } = openedStore()
  try {
    const bundle = {
      harness: "cc",
      sessionID: "s1",
      bundleID: "abc123",
      createdAt: "2026-01-01T00:00:01.000Z",
      doc: '{"task":"t"}',
    }
    opened.store.recordEvidence(bundle)
    opened.store.recordEvidence({ ...bundle, doc: '{"task":"rewritten"}' })
    const bundles = opened.store.evidenceBundles()
    assert.equal(bundles.length, 1)
    assert.equal(bundles[0]?.doc, '{"task":"t"}')
    assert.equal(bundles[0]?.recordedAt, null)
    opened.store.markEvidenceRecorded("cc", "s1", "abc123", "2026-01-02T00:00:00.000Z")
    assert.equal(opened.store.evidenceBundles()[0]?.recordedAt, "2026-01-02T00:00:00.000Z")
    opened.store.recordEvidence({ ...bundle, bundleID: "def456" })
    assert.equal(opened.store.evidenceBundles({ harness: "cc" }).length, 2)
    assert.equal(opened.store.evidenceBundles({ sessionID: "s1" }).length, 2)
    assert.equal(opened.store.evidenceBundles({ harness: "oc" }).length, 0)
    // A record time supplied by the caller is stored verbatim.
    opened.store.recordEvidence({
      ...bundle,
      bundleID: "ghi789",
      recordedAt: "2026-01-01T00:00:03.000Z",
    })
    const stamped = opened.store.evidenceBundles()[2]
    assert.equal(stamped?.recordedAt, "2026-01-01T00:00:03.000Z")
  } finally {
    cleanup(opened, dir)
  }
})

test("approvals upsert, get, and delete per (harness, project, key)", () => {
  const { opened, dir } = openedStore()
  try {
    assert.equal(opened.store.getApproval("oc", "p1", "plan-1"), null)
    opened.store.upsertApproval({
      harness: "oc",
      project: "p1",
      key: "plan-1",
      name: "plan.md",
      scheme: "spec",
      updatedAt: "t1",
      createdAt: "t1",
      plan: null,
      provenance: null,
      names: [],
    })
    assert.deepEqual(opened.store.getApproval("oc", "p1", "plan-1"), {
      harness: "oc",
      project: "p1",
      key: "plan-1",
      name: "plan.md",
      scheme: "spec",
      updatedAt: "t1",
      createdAt: "t1",
      plan: null,
      provenance: null,
      names: [],
    })
    // Re-upsert under one identity is last-wins on name, scheme, and
    // updated_at; a null scheme (the legacy whole-file scheme) round-trips.
    opened.store.upsertApproval({
      harness: "oc",
      project: "p1",
      key: "plan-1",
      name: "renamed.md",
      scheme: null,
      updatedAt: "t2",
      createdAt: "t1",
      plan: null,
      provenance: null,
      names: [],
    })
    assert.equal(opened.store.getApproval("oc", "p1", "plan-1")?.name, "renamed.md")
    assert.equal(opened.store.getApproval("oc", "p1", "plan-1")?.scheme, null)
    // The same content key under a second project is its own record.
    opened.store.upsertApproval({
      harness: "oc",
      project: "p2",
      key: "plan-1",
      name: "plan.md",
      scheme: "spec",
      updatedAt: "t3",
      createdAt: "t3",
      plan: null,
      provenance: null,
      names: [],
    })
    assert.equal(opened.store.getApproval("oc", "p2", "plan-1")?.name, "plan.md")
    assert.equal(opened.store.getApproval("oc", "p1", "plan-1")?.name, "renamed.md")
    opened.store.deleteApproval("oc", "p1", "plan-1")
    assert.equal(opened.store.getApproval("oc", "p1", "plan-1"), null)
    assert.equal(opened.store.getApproval("oc", "p2", "plan-1")?.scheme, "spec")
    opened.store.deleteApproval("oc", "p2", "plan-1")
  } finally {
    cleanup(opened, dir)
  }
})

test("approval names history round-trips and hostile stored values read as empty", () => {
  const { opened, dir } = openedStore()
  try {
    opened.store.upsertApproval({
      harness: "oc",
      project: "p1",
      key: "plan-1",
      name: "b.md",
      scheme: "spec",
      updatedAt: "t1",
      createdAt: "t1",
      plan: null,
      provenance: null,
      names: ["a.md"],
    })
    assert.deepEqual(opened.store.getApproval("oc", "p1", "plan-1")?.names, ["a.md"])
    // A non-empty history is stored as its JSON text; an empty one as null.
    const raw = new DatabaseSync(path.join(dir, "t.db"))
    const stored = raw.prepare("SELECT names FROM approvals").get() as { names: string | null }
    assert.equal(stored.names, JSON.stringify(["a.md"]))
    // Hostile stored values (a non-array, unparseable text, a non-string
    // element) read as an empty or filtered list, never an error.
    raw.exec("UPDATE approvals SET names = 'not-json'")
    assert.deepEqual(opened.store.getApproval("oc", "p1", "plan-1")?.names, [])
    raw.exec("UPDATE approvals SET names = '{\"a\":1}'")
    assert.deepEqual(opened.store.getApproval("oc", "p1", "plan-1")?.names, [])
    raw.exec('UPDATE approvals SET names = \'["a.md", 3, "c.md"]\'')
    assert.deepEqual(opened.store.getApproval("oc", "p1", "plan-1")?.names, ["a.md", "c.md"])
    raw.exec("UPDATE approvals SET names = NULL")
    assert.deepEqual(opened.store.getApproval("oc", "p1", "plan-1")?.names, [])
    raw.close()
    // An empty history writes null and reads back empty.
    opened.store.upsertApproval({
      harness: "oc",
      project: "p1",
      key: "plan-1",
      name: "b.md",
      scheme: "spec",
      updatedAt: "t2",
      createdAt: "t1",
      plan: null,
      provenance: null,
      names: [],
    })
    assert.deepEqual(opened.store.getApproval("oc", "p1", "plan-1")?.names, [])
    // A hostile port row whose names field is not an array stores null.
    opened.store.upsertApproval({
      harness: "oc",
      project: "p1",
      key: "plan-1",
      name: "b.md",
      scheme: "spec",
      updatedAt: "t3",
      createdAt: "t1",
      plan: null,
      provenance: null,
      names: "bogus" as unknown as string[],
    })
    assert.deepEqual(opened.store.getApproval("oc", "p1", "plan-1")?.names, [])
  } finally {
    cleanup(opened, dir)
  }
})

test("config rows upsert per (scope, key) and read back per scope", () => {
  const { opened, dir } = openedStore()
  try {
    opened.store.putConfigRow({
      scope: "user",
      key: "trace",
      value: "true",
      layer: "migrated",
      updatedAt: "t1",
    })
    opened.store.putConfigRow({
      scope: "user",
      key: "trace",
      value: "false",
      layer: "db",
      updatedAt: "t2",
    })
    opened.store.putConfigRow({
      scope: "project",
      key: "trace",
      value: "true",
      layer: "db",
      updatedAt: "t3",
    })
    const user = opened.store.configRows("user")
    assert.equal(user.length, 1)
    assert.deepEqual(user[0], {
      scope: "user",
      key: "trace",
      value: "false",
      layer: "db",
      updatedAt: "t2",
    })
    assert.equal(opened.store.configRows("project").length, 1)
    assert.equal(opened.store.configRows("missing").length, 0)
  } finally {
    cleanup(opened, dir)
  }
})

test("deleteConfigRow removes one scoped row and no-ops on a missing key", () => {
  const { opened, dir } = openedStore()
  try {
    opened.store.putConfigRow({
      scope: "user",
      key: "journalPerSession",
      value: "false",
      layer: "migrated",
      updatedAt: "t1",
    })
    opened.store.putConfigRow({
      scope: "user",
      key: "trace",
      value: "true",
      layer: "db",
      updatedAt: "t2",
    })
    opened.store.putConfigRow({
      scope: "project",
      key: "journalPerSession",
      value: "false",
      layer: "migrated",
      updatedAt: "t3",
    })
    opened.store.deleteConfigRow("user", "journalPerSession")
    assert.deepEqual(
      opened.store.configRows("user").map((r) => r.key),
      ["trace"],
      "only the targeted user row is gone",
    )
    assert.equal(opened.store.configRows("project").length, 1, "other scopes survive")
    opened.store.deleteConfigRow("user", "absent")
    assert.equal(opened.store.configRows("user").length, 1, "a missing key is a no-op")
  } finally {
    cleanup(opened, dir)
  }
})

test("meta set and get, with null before the first set", () => {
  const { opened, dir } = openedStore()
  try {
    assert.equal(opened.store.getMeta("droppedWrites"), null)
    opened.store.setMeta("droppedWrites", "3")
    opened.store.setMeta("droppedWrites", "4")
    assert.equal(opened.store.getMeta("droppedWrites"), "4")
  } finally {
    cleanup(opened, dir)
  }
})

test("the write unit's tx view reads and writes meta rows", () => {
  const { opened, dir } = openedStore()
  try {
    opened.store.withImmediateWrite((tx) => {
      assert.equal(tx.getMeta("k"), null)
      tx.setMeta("k", "v1")
      assert.equal(tx.getMeta("k"), "v1", "the tx read sees its own write")
    })
    assert.equal(opened.store.getMeta("k"), "v1", "the unit committed the meta row")
  } finally {
    cleanup(opened, dir)
  }
})

test("follow cursors save, update, and read per (name, harness)", () => {
  const { opened, dir } = openedStore()
  try {
    assert.equal(opened.store.getFollowCursor("cli", "oc"), null)
    appendChained(opened.store, "oc", "fam", { n: 1 })
    const token = opened.store.readEntries()[0]?.cursor ?? ""
    opened.store.saveFollowCursor("cli", "oc", token, "t1")
    opened.store.saveFollowCursor("cli", "oc", token, "t2")
    assert.deepEqual(opened.store.getFollowCursor("cli", "oc"), {
      name: "cli",
      harness: "oc",
      cursor: token,
      updatedAt: "t2",
    })
    assert.equal(opened.store.getFollowCursor("cli", ""), null)
  } finally {
    cleanup(opened, dir)
  }
})

test("searchText uses the FTS index when the capability is present", () => {
  const { opened, dir } = openedStore()
  try {
    seedEntry(opened.store, {
      harness: "oc",
      family: "f",
      ts: "t1",
      type: "gate",
      payload: JSON.stringify({ body: "the planner dispatched a reviewer" }),
    })
    seedEntry(opened.store, {
      harness: "cc",
      family: "f",
      ts: "t2",
      type: "verdict",
      payload: JSON.stringify({ body: "the executor ran tests" }),
    })
    assert.equal(opened.store.searchText("reviewer").length, 1)
    assert.equal(opened.store.searchText("executor").length, 1)
    assert.equal(opened.store.searchText("reviewer", { harness: "cc" }).length, 0)
    assert.equal(opened.store.searchText("reviewer", { type: "gate" }).length, 1)
    assert.equal(opened.store.searchText("the").length, 2)
    assert.equal(opened.store.searchText("reviewer", { limit: 1 }).length, 1)
    // An empty query matches nothing in either mode.
    assert.equal(opened.store.searchText("").length, 0)
    assert.equal(opened.store.searchText("   ").length, 0)
  } finally {
    cleanup(opened, dir)
  }
})

test("searchText degrades to a sequential scan with the same row shape when FTS is absent", () => {
  const { opened, dir } = openedStore({ ftsProbe: () => false })
  try {
    seedEntry(opened.store, {
      harness: "oc",
      family: "f",
      ts: "t1",
      type: "gate",
      payload: JSON.stringify({ body: "the planner dispatched a reviewer" }),
    })
    seedEntry(opened.store, {
      harness: "cc",
      family: "f",
      ts: "t2",
      type: "verdict",
      payload: JSON.stringify({ body: "the executor ran tests" }),
    })
    assert.equal(opened.store.capabilities.fullTextSearch, false)
    const hits = opened.store.searchText("dispatched a reviewer")
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.cursor, opened.store.readEntries()[0]?.cursor)
    assert.equal(opened.store.searchText("executor", { harness: "cc" }).length, 1)
    assert.equal(opened.store.searchText("executor", { limit: 1 }).length, 1)
    assert.equal(opened.store.searchText("").length, 0)
    // LIKE wildcards in the query are matched literally.
    seedEntry(opened.store, {
      harness: "oc",
      family: "f",
      ts: "t3",
      type: "x",
      payload: JSON.stringify({ body: "100% done" }),
    })
    assert.equal(opened.store.searchText("% done").length, 1)
  } finally {
    cleanup(opened, dir)
  }
})

test("searchText matches marker-shaped queries in both modes with the same rows", () => {
  const fts = openedStore()
  const scan = openedStore({ ftsProbe: () => false })
  try {
    for (const opened of [fts.opened, scan.opened]) {
      seedEntry(opened.store, {
        harness: "oc",
        family: "f",
        ts: "t1",
        type: "gate",
        payload: JSON.stringify({ marker: "GATE: PASS tests=3 passed=3 failed=0" }),
      })
      seedEntry(opened.store, {
        harness: "cc",
        family: "f",
        ts: "t2",
        type: "verdict",
        payload: JSON.stringify({ marker: "VERDICT: APPROVE crit=0", note: "ensemble" }),
      })
    }
    // These query shapes are FTS5 query syntax when passed raw (columns,
    // operators); quoted as phrases they match as text, so both modes
    // return the same rows for the same query.
    for (const query of ["GATE: PASS", "tests=3", "VERDICT: APPROVE"]) {
      const indexed = fts.opened.store.searchText(query)
      const scanned = scan.opened.store.searchText(query)
      assert.deepEqual(
        indexed.map((r) => r.cursor),
        scanned.map((r) => r.cursor),
        `modes disagree on query ${query}`,
      )
    }
    assert.equal(fts.opened.store.searchText("GATE: PASS").length, 1)
    assert.equal(fts.opened.store.searchText("tests=3").length, 1)
    // A hyphenated query never throws, but the modes may legitimately
    // disagree: the index tokenizes the hyphen as a separator, the scan
    // matches it literally.
    assert.doesNotThrow(() => fts.opened.store.searchText("gate-pass"))
    assert.doesNotThrow(() => scan.opened.store.searchText("gate-pass"))
  } finally {
    cleanup(fts.opened, fts.dir)
    cleanup(scan.opened, scan.dir)
  }
})

test("a quote-bearing query never throws, in either mode", () => {
  const fts = openedStore()
  const scan = openedStore({ ftsProbe: () => false })
  try {
    for (const opened of [fts.opened, scan.opened]) {
      seedEntry(opened.store, {
        harness: "oc",
        family: "f",
        ts: "t1",
        type: "gate",
        payload: JSON.stringify({ body: 'an unmatched "quote inside' }),
      })
    }
    // Quote-bearing queries are quoted as FTS5 phrases; neither mode throws
    // (the modes may disagree on whether the escaped quote splits a token).
    for (const query of ['unmatched "quote', '"', 'abc"', "a OR b", "NEAR(a b)"]) {
      assert.doesNotThrow(() => fts.opened.store.searchText(query))
      assert.doesNotThrow(() => scan.opened.store.searchText(query))
    }
    assert.equal(scan.opened.store.searchText("unmatched").length, 1)
  } finally {
    cleanup(fts.opened, fts.dir)
    cleanup(scan.opened, scan.dir)
  }
})

test("an unusable index degrades the search to the scan instead of throwing", () => {
  const dir = scratch()
  const file = path.join(dir, "t.db")
  // A handle whose FTS tables are missing while the store reports the
  // capability (the shape of a database created under a probe-failing
  // runtime before the reopen repair existed): the MATCH throws and the
  // search must fall back to the scan.
  const raw = new DatabaseSync(file)
  for (const sql of BASE_STATEMENTS) raw.exec(sql)
  const store = createDbStore(raw, { fullTextSearch: true })
  try {
    store.withImmediateWrite((tx) => {
      tx.insertEntry({
        harness: "oc",
        family: "f",
        ts: "t1",
        type: "gate",
        payload: JSON.stringify({ body: "the planner dispatched a reviewer" }),
        prevHash: "",
        hash: "h",
      })
    })
    assert.equal(store.capabilities.fullTextSearch, true)
    const hits = store.searchText("dispatched a reviewer")
    assert.equal(hits.length, 1)
  } finally {
    raw.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("an error that auto-rolls-back the transaction surfaces the original error", () => {
  const dir = scratch()
  const file = path.join(dir, "t.db")
  // SQLITE_FULL (via a tight max_page_count) makes the engine roll the
  // transaction back itself; the write unit must not mask it with a
  // "cannot rollback - no transaction is active" error.
  const raw = new DatabaseSync(file)
  for (const sql of BASE_STATEMENTS) raw.exec(sql)
  raw.exec("PRAGMA max_page_count = 60")
  const store = createDbStore(raw, { fullTextSearch: false })
  try {
    store.withImmediateWrite((tx) => {
      tx.insertEntry({
        harness: "oc",
        family: "f",
        ts: "t1",
        type: "x",
        payload: JSON.stringify({ pad: "x".repeat(100) }),
        prevHash: "",
        hash: "h1",
      })
    })
    assert.throws(
      () =>
        store.withImmediateWrite((tx) => {
          tx.insertEntry({
            harness: "oc",
            family: "f",
            ts: "t2",
            type: "x",
            payload: JSON.stringify({ pad: "y".repeat(500000) }),
            prevHash: "h1",
            hash: "h2",
          })
        }),
      (err: Error & { errcode?: number }) => {
        assert.equal(err.errcode, 13)
        assert.match(err.message, /database or disk is full/)
        return true
      },
    )
    // The unit that fit before the failure is intact.
    assert.equal(store.readEntries().length, 1)
  } finally {
    raw.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("probeFts reports true on a working handle and false when FTS5 is unavailable", () => {
  assert.equal(probeFts({ exec: () => {} } as never), true)
  assert.equal(
    probeFts({
      exec: () => {
        throw new Error("no fts5")
      },
    } as never),
    false,
  )
})

test("createDbStore probes the handle itself when no capability is passed", () => {
  const probed = createDbStore({ exec: () => {} } as never)
  assert.equal(probed.capabilities.fullTextSearch, true)
  const degraded = createDbStore({
    exec: () => {
      throw new Error("no fts5")
    },
  } as never)
  assert.equal(degraded.capabilities.fullTextSearch, false)
})

test("stampTrustRoot stamps the family's oldest surviving row only", () => {
  const { opened, dir } = openedStore()
  try {
    const a1 = appendChained(opened.store, "oc", "f", { n: 1 })
    appendChained(opened.store, "oc", "f", { n: 2 })
    appendChained(opened.store, "oc", "g", { n: 3 })
    appendChained(opened.store, "other", "f", { n: 4 })
    opened.store.withImmediateWrite((tx) => {
      tx.stampTrustRoot("oc", "f")
    })
    const rows = opened.store.readEntries()
    const stamped = rows.filter((r) => r.trustRoot)
    assert.equal(stamped.length, 1, "exactly one row stamped")
    assert.equal(stamped[0]!.cursor, a1.cursor, "the family's oldest row is stamped")
    // Idempotent: a second stamp changes nothing.
    opened.store.withImmediateWrite((tx) => {
      tx.stampTrustRoot("oc", "f")
    })
    assert.equal(opened.store.readEntries().filter((r) => r.trustRoot).length, 1)
  } finally {
    cleanup(opened, dir)
  }
})

test("stampTrustRoot after a prefix delete stamps the new oldest survivor", () => {
  const { opened, dir } = openedStore()
  try {
    appendChained(opened.store, "oc", "f", { n: 1 })
    const second = appendChained(opened.store, "oc", "f", { n: 2 })
    appendChained(opened.store, "oc", "f", { n: 3 })
    opened.store.withImmediateWrite((tx) => {
      tx.deleteEntriesThrough("oc", "f", second.cursor)
      tx.stampTrustRoot("oc", "f")
    })
    const rows = opened.store.readEntries({ harness: "oc", family: "f" })
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.trustRoot, true, "the oldest survivor carries the stamp")
    assert.equal(rows[0]!.seq, 3, "the survivor keeps its allocated sequence number")
  } finally {
    cleanup(opened, dir)
  }
})

test("deleteEntriesThrough deletes the prefix through the cursor token", () => {
  const { opened, dir } = openedStore()
  try {
    const first = appendChained(opened.store, "oc", "f", { needle: "one" })
    const second = appendChained(opened.store, "oc", "f", { needle: "two" })
    appendChained(opened.store, "oc", "f", { needle: "three" })
    opened.store.withImmediateWrite((tx) => {
      tx.deleteEntriesThrough("oc", "f", second.cursor)
    })
    const rows = opened.store.readEntries({ harness: "oc", family: "f" })
    assert.deepEqual(
      rows.map((r) => r.seq),
      [3],
      "only rows after the boundary cursor survive",
    )
    // The FTS delete trigger maintained the index: the deleted payloads no
    // longer match, the survivor still does.
    assert.deepEqual(opened.store.searchText("one"), [])
    assert.equal(opened.store.searchText("three").length, 1)
    // Other families are untouched, and the boundary token of a deleted row
    // is simply a no-op on a second run.
    assert.equal(opened.store.countEntries({ harness: "oc", family: "g" }), 0)
    opened.store.withImmediateWrite((tx) => {
      tx.deleteEntriesThrough("oc", "f", first.cursor)
    })
    assert.equal(opened.store.readEntries({ harness: "oc", family: "f" }).length, 1)
    // A token this adapter never produced is rejected, not partially applied.
    assert.throws(() =>
      opened.store.withImmediateWrite((tx) => {
        tx.deleteEntriesThrough("oc", "f", "row:7")
      }),
    )
  } finally {
    cleanup(opened, dir)
  }
})

test("deleteEntriesThrough rejects a foreign-family boundary token", () => {
  const { opened, dir } = openedStore()
  try {
    appendChained(opened.store, "oc", "f", { n: 1 })
    appendChained(opened.store, "oc", "f", { n: 2 })
    appendChained(opened.store, "oc", "g", { n: 3 })
    const g2 = appendChained(opened.store, "oc", "g", { n: 4 })
    const g3 = appendChained(opened.store, "oc", "g", { n: 5 })
    // Family g's boundary token must not delete family f's prefix, and the
    // mismatched unit rolls back without deleting anything.
    assert.throws(() =>
      opened.store.withImmediateWrite((tx) => {
        tx.deleteEntriesThrough("oc", "f", g2.cursor)
      }),
    )
    assert.equal(opened.store.countEntries({ harness: "oc", family: "f" }), 2)
    assert.equal(opened.store.countEntries({ harness: "oc", family: "g" }), 3)
    // A boundary that would empty the family is rejected: the cut could not
    // re-stamp an oldest survivor, and the next append would chain from the
    // surviving head as an unstamped row verify permanently rejects.
    assert.throws(
      () =>
        opened.store.withImmediateWrite((tx) => {
          tx.deleteEntriesThrough("oc", "g", g3.cursor)
        }),
      /would leave no survivor/,
    )
    assert.equal(opened.store.countEntries({ harness: "oc", family: "g" }), 3)
    // A mid-family boundary leaves a survivor and is idempotent on re-run
    // (the boundary row is already deleted, so the owner check passes).
    opened.store.withImmediateWrite((tx) => {
      tx.deleteEntriesThrough("oc", "g", g2.cursor)
    })
    opened.store.withImmediateWrite((tx) => {
      tx.deleteEntriesThrough("oc", "g", g2.cursor)
    })
    assert.equal(opened.store.countEntries({ harness: "oc", family: "g" }), 1)
  } finally {
    cleanup(opened, dir)
  }
})
