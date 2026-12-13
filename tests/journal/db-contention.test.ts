/**
 * @fileoverview Deterministic two-connection contention tests for the DB
 * journaler: one connection holds the serialized write unit (the SQLite
 * `BEGIN IMMEDIATE` write lock) while the other's append runs to its busy
 * wait, the holder releases, and the loser's next append retries and lands
 * chained after the holder's row — one chain, no lost head update, no
 * prevHash fork. Both orderings are exercised.
 */

import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { openDatabase, type OpenedDatabase } from "../../src/journal/db.ts"
import {
  createDbJournaler,
  droppedWrites,
  resetDroppedWrites,
} from "../../src/journal/db-journaler.ts"
import type { Journaler } from "../../src/journal/journal.ts"

/** Busy timeout for the interleave: short enough to fail fast, long enough
 * for the loser's wait to be scheduled deterministically. */
const BUSY_MS = 50

/** Spins until the millisecond clock has advanced at least one tick past
 * whatever `now()` stamp was current when the caller last observed time,
 * so a drop recorded afterwards carries a strictly later stamp. */
function tickPastResetStamp(): void {
  const before = new Date().toISOString()
  while (new Date().toISOString() === before) {
    // busy-wait one millisecond boundary
  }
}

/** Creates an isolated temp directory for one test's database. */
function scratch(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-db-contention-"))
}

/** Cleans up one test's opened database and temp dir. */
function cleanup(opened: OpenedDatabase | undefined, dir: string): void {
  try {
    opened?.close()
  } catch {
    // already closed
  }
  fs.rmSync(dir, { recursive: true, force: true })
}

/**
 * Builds a journaler over one connection of the shared database.
 * @param opened The opened database.
 * @returns The journaler bound to that connection's storage port.
 */
function journalerOn(opened: OpenedDatabase): Journaler {
  return createDbJournaler({
    store: opened.store,
    dbPath: opened.path,
    harness: "opencode",
    trace: false,
    tamper: { enabled: true, epochEntries: 512 },
  })
}

test("the lock holder's row lands first and the loser retries into one chain", () => {
  const dir = scratch()
  const a = openDatabase(path.join(dir, "t.db"), { busyTimeoutMs: BUSY_MS })
  const b = openDatabase(path.join(dir, "t.db"), { busyTimeoutMs: BUSY_MS })
  const ja = journalerOn(a)
  const jb = journalerOn(b)
  try {
    // A's row commits first. A's connection then holds a second write unit;
    // B's append runs to its busy wait inside it and cannot take the lock.
    // When A releases, B's next append retries and chains after A's row.
    ja.journal({ type: "gate", sessionID: "p1", writer: "a" })
    a.store.withImmediateWrite(() => {
      assert.doesNotThrow(() => jb.journal({ type: "gate", sessionID: "p1", writer: "b" }))
    })
    jb.journal({ type: "gate", sessionID: "p1", writer: "b-retry" })
    const rows = a.store.readEntries({ harness: "opencode", family: "p1" })
    assert.deepEqual(
      rows.map((r) => JSON.parse(r.payload).writer),
      ["a", "b-retry"],
      "the holder's row landed and the loser retried after release",
    )
    // One chain: every row continues the previous hash.
    let prev = ""
    for (const row of rows) {
      assert.equal(row.prevHash, prev, `row ${row.seq} continues the chain`)
      prev = row.hash
    }
  } finally {
    cleanup(a, dir)
    b.close()
  }
})

test("the reversed interleave produces the same single chain", () => {
  const dir = scratch()
  const a = openDatabase(path.join(dir, "t.db"), { busyTimeoutMs: BUSY_MS })
  const b = openDatabase(path.join(dir, "t.db"), { busyTimeoutMs: BUSY_MS })
  const ja = journalerOn(a)
  const jb = journalerOn(b)
  try {
    // B's row commits first; B's connection then holds the write unit and
    // A's append is the busy loser this time.
    jb.journal({ type: "gate", sessionID: "p1", writer: "b" })
    b.store.withImmediateWrite(() => {
      assert.doesNotThrow(() => ja.journal({ type: "gate", sessionID: "p1", writer: "a" }))
    })
    ja.journal({ type: "gate", sessionID: "p1", writer: "a-retry" })
    const rows = b.store.readEntries({ harness: "opencode", family: "p1" })
    assert.deepEqual(
      rows.map((r) => JSON.parse(r.payload).writer),
      ["b", "a-retry"],
    )
    let prev = ""
    for (const row of rows) {
      assert.equal(row.prevHash, prev, `row ${row.seq} continues the chain`)
      prev = row.hash
    }
  } finally {
    cleanup(a, dir)
    b.close()
  }
})

test("reset and flush serialize: a stale flush cannot resurrect the counter", () => {
  const dir = scratch()
  const a = openDatabase(path.join(dir, "t.db"), { busyTimeoutMs: BUSY_MS })
  const b = openDatabase(path.join(dir, "t.db"), { busyTimeoutMs: BUSY_MS })
  const ja = journalerOn(a)
  try {
    // A busy-drops against a lock held on B's connection (the drop is
    // busy-classified, so it queues without latching and without
    // flushing); B (the announcing process) then resets the counter and
    // stamps the reset timestamp. When A heals, its flush runs inside one
    // serialized unit and the reset-timestamp gate discards the stale
    // pending drop: the counter stays 0 instead of being resurrected.
    b.store.withImmediateWrite(() => {
      assert.doesNotThrow(() => ja.journal({ type: "gate", sessionID: "p1", writer: "a" }))
    })
    resetDroppedWrites(b.store)
    assert.equal(droppedWrites(b.store), 0)
    // The stamps have millisecond resolution and the gate discards drops
    // stamped at or before the reset, so wait for the clock to tick past
    // the reset stamp before the post-reset drop: otherwise a drop landing
    // in the reset's own millisecond is indistinguishable from a stale one.
    tickPastResetStamp()
    ja.journal({ type: "gate", sessionID: "p1", writer: "a-retry" })
    assert.equal(droppedWrites(b.store), 0, "the stale pending drop was discarded")
    // A drop recorded after the reset still counts once its flush lands.
    b.store.withImmediateWrite(() => {
      assert.doesNotThrow(() => ja.journal({ type: "gate", sessionID: "p1", writer: "a2" }))
    })
    ja.journal({ type: "gate", sessionID: "p1", writer: "a2-retry" })
    assert.equal(droppedWrites(b.store), 1, "the post-reset drop counted")
  } finally {
    cleanup(a, dir)
    b.close()
  }
})
