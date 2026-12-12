/**
 * @fileoverview Tests for the journal follow consumer
 * (`src/journal/follow.mjs`): the cursor resumes after a restart with
 * at-least-once redelivery (a batch abandoned mid-consumption redelivers; a
 * fully consumed batch advances the resume point), the harness filter
 * and the global follow select disjointly, and a non-positive batchMs is
 * clamped to the default poll interval.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import { canonicalJson, recordHash } from "../../src/journal/chain.ts"
import { closeDatabase, openDatabase, type OpenedDatabase } from "../../src/journal/db.ts"
import { follow } from "../../src/journal/follow.mjs"
import type { CursorPage, EntryRow, JournalStore } from "../../src/journal/store.ts"

/** Creates an isolated temp directory for one test's database. */
function scratch(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-follow-test-"))
}

/** Opens a database in a fresh temp dir and returns it with its dir. */
function openedStore(): { opened: OpenedDatabase; dir: string } {
  const dir = scratch()
  return { opened: openDatabase(path.join(dir, "t.db")), dir }
}

/** Cleans up one test's opened database and temp dir. */
function cleanup(opened: OpenedDatabase, dir: string): void {
  closeDatabase(opened)
  fs.rmSync(dir, { recursive: true, force: true })
}

/**
 * Seeds one chained row per harness/family the way the journaler does.
 * @param store The store to seed through.
 * @param harness The harness data key.
 * @param family The family key.
 * @param n The row's payload marker.
 * @returns The inserted row.
 */
function seedRow(store: JournalStore, harness: string, family: string, n: number): EntryRow {
  return store.withImmediateWrite((tx) => {
    const head = tx.readChainHead(harness, family)
    const prevHash = head?.headHash ?? ""
    const ts = `2026-01-01T00:00:${String(n).padStart(2, "0")}.000Z`
    const data = { type: "dispatch", n, ts }
    const hash = recordHash(prevHash, ts, data)
    tx.insertEntry({
      harness,
      family,
      ts,
      type: "dispatch",
      payload: canonicalJson(data),
      prevHash,
      hash,
    })
    const rows = tx.readEntries({ harness, family })
    return rows[rows.length - 1]!
  })
}

/**
 * Collects every batch a `once` follow delivers (the loop runs to
 * completion, so the final resume-point persist lands).
 * @param store The store to follow through.
 * @param options The follow options (once is forced).
 * @returns The delivered batches.
 */
async function collectOnce(
  store: JournalStore,
  options: { name: string; harness?: string; batchSize?: number },
): Promise<CursorPage[]> {
  const batches: CursorPage[] = []
  for await (const page of follow(store, { ...options, batchMs: 1, once: true })) {
    batches.push(page)
  }
  return batches
}

test("cursor resumes after restart with at-least-once redelivery", async () => {
  const { opened, dir } = openedStore()
  try {
    for (let i = 0; i < 5; i++) seedRow(opened.store, "opencode", "shared", i)
    // First run: one batch of two, fully consumed (the loop closes, so the
    // resume point persists behind the delivered batch).
    const first = await collectOnce(opened.store, { name: "cli", batchSize: 2 })
    assert.equal(first.length, 1)
    assert.equal(first[0]!.nextCursor, "e:2")
    assert.equal(opened.store.getFollowCursor("cli", "")?.cursor, "e:2")
    // A restarted consumer resumes behind the persisted cursor: the first
    // two rows are never redelivered.
    const second = await collectOnce(opened.store, { name: "cli", batchSize: 2 })
    assert.deepEqual(
      second[0]!.entries.map((r) => r.seq),
      [3, 4],
    )
    // At-least-once: a consumer that abandons the generator mid-batch (a
    // crash before the closing pull) leaves the persisted cursor at the
    // previous batch's end, so the pulled batch redelivers on the next run.
    const abandoned = follow(opened.store, { name: "cli", batchMs: 1, batchSize: 2 })
    const pulled = (await abandoned.next()).value as CursorPage
    assert.deepEqual(
      pulled.entries.map((r) => r.seq),
      [5],
    )
    await abandoned.return()
    assert.equal(
      opened.store.getFollowCursor("cli", "")?.cursor,
      "e:4",
      "the abandoned batch did not advance the persisted cursor",
    )
    // Rewind the cursor to the previous batch's end and re-run: the same
    // rows come back.
    opened.store.saveFollowCursor("cli", "", "e:2", "2026-01-01T00:00:09.000Z")
    const third = await collectOnce(opened.store, { name: "cli", batchSize: 2 })
    assert.deepEqual(
      third[0]!.entries.map((r) => r.seq),
      [3, 4],
    )
  } finally {
    cleanup(opened, dir)
  }
})

test("harness filter and global follow select disjointly", async () => {
  const { opened, dir } = openedStore()
  try {
    seedRow(opened.store, "opencode", "shared", 0)
    seedRow(opened.store, "claude-code", "shared", 1)
    seedRow(opened.store, "opencode", "shared", 2)
    const oc = await collectOnce(opened.store, { name: "oc", harness: "opencode" })
    assert.deepEqual(
      oc[0]!.entries.map((r) => r.harness),
      ["opencode", "opencode"],
    )
    // `seq` allocates per family, so the payload markers identify rows.
    assert.deepEqual(
      oc[0]!.entries.map((r) => (JSON.parse(r.payload) as { n: number }).n),
      [0, 2],
    )
    const global = await collectOnce(opened.store, { name: "all" })
    assert.equal(global[0]!.entries.length, 3)
    assert.deepEqual(
      global[0]!.entries.map((r) => r.harness),
      ["opencode", "claude-code", "opencode"],
    )
    // The two cursors persist independently (the name is the identity).
    assert.equal(opened.store.getFollowCursor("oc", "opencode")?.cursor, "e:3")
    assert.equal(opened.store.getFollowCursor("all", "")?.cursor, "e:3")
  } finally {
    cleanup(opened, dir)
  }
})

test("an empty journal delivers no batch under --once and persists nothing", async () => {
  const { opened, dir } = openedStore()
  try {
    const batches = await collectOnce(opened.store, { name: "cli" })
    assert.deepEqual(batches, [])
    assert.equal(opened.store.getFollowCursor("cli", ""), null)
  } finally {
    cleanup(opened, dir)
  }
})

test("a streaming follow polls until a new entry arrives", async () => {
  const { opened, dir } = openedStore()
  try {
    seedRow(opened.store, "opencode", "shared", 0)
    // The first pull delivers the seeded row immediately; the second pull
    // polls the empty journal until the timed row lands.
    const stream = follow(opened.store, { name: "cli", batchMs: 5 })
    const first = (await stream.next()).value as CursorPage
    assert.equal(first.entries.length, 1)
    // The next pull polls the empty journal (the wait branch) and then
    // delivers the row that arrived meanwhile.
    setTimeout(() => seedRow(opened.store, "opencode", "shared", 1), 15)
    const second = (await stream.next()).value as CursorPage
    assert.deepEqual(
      second.entries.map((r) => r.seq),
      [2],
    )
    await stream.return()
  } finally {
    cleanup(opened, dir)
  }
})

test("a zero batchMs is clamped to the default poll interval", async () => {
  const { opened, dir } = openedStore()
  try {
    seedRow(opened.store, "opencode", "shared", 0)
    // batchMs 0 would busy-spin the empty-poll branch with wait(0); the
    // clamp falls back to the default 1000ms, so a row seeded 100ms in is
    // found by the poll a full default interval after the first batch, not
    // by an immediate busy re-poll.
    const stream = follow(opened.store, { name: "cli", batchMs: 0 })
    const first = (await stream.next()).value as CursorPage
    assert.equal(first.entries.length, 1)
    setTimeout(() => seedRow(opened.store, "opencode", "shared", 1), 100)
    const startedAt = Date.now()
    const second = (await stream.next()).value as CursorPage
    const elapsed = Date.now() - startedAt
    assert.deepEqual(
      second.entries.map((r) => r.seq),
      [2],
    )
    assert.ok(
      elapsed >= 500,
      `the clamped poll waited a default-length interval (took ${elapsed}ms)`,
    )
    await stream.return()
  } finally {
    cleanup(opened, dir)
  }
})
