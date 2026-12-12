/**
 * @fileoverview Tests for the DB journaler in `src/journal/db-journaler.ts`:
 * the chained append continues the family head across journaler instances,
 * the epoch closes at the configured cadence with a chained `chain-epoch`
 * row, family routing follows the session-key shape rule, trace rows carry
 * the field contract, and the fail-open degradation drops the write, latches,
 * counts the loss in `meta`, and never throws.
 */

import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { openDatabase, type OpenedDatabase } from "../../src/journal/db.ts"
import { createDbJournaler, droppedWrites } from "../../src/journal/db-journaler.ts"
import { createJournalerForConfig, DATABASE_FILE_NAME } from "../../src/journal/journal.ts"
import { defaultConfig } from "../../src/config/config.ts"
import type { JournalStore, WriteTx } from "../../src/journal/store.ts"
import type { AnchorSink } from "../../src/util/types.ts"

/** Creates an isolated temp directory for one test's database. */
function scratch(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-db-journaler-"))
}

/** The database file path inside a temp home. */
function dbPath(home: string): string {
  return path.join(home, DATABASE_FILE_NAME)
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

/** Journaler options over an opened store: trace on, epoch cadence 2. */
function journalerOptions(store: JournalStore, dbPathValue: string) {
  return {
    store,
    dbPath: dbPathValue,
    harness: "opencode",
    trace: true,
    tamper: { enabled: true, epochEntries: 2 },
  }
}

test("chained append continues the head across journaler instances", () => {
  const dir = scratch()
  const a = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const ja = createDbJournaler(journalerOptions(a.store, a.path))
  ja.journal({ type: "gate", sessionID: "p1", n: 0 })
  ja.journal({ type: "gate", sessionID: "p1", n: 1 })
  // A second journaler instance (a restarted host) continues the same
  // family chain instead of forking it: the head lives in the database.
  const b = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const jb = createDbJournaler(journalerOptions(b.store, b.path))
  jb.journal({ type: "gate", sessionID: "p1", n: 2 })
  jb.journal({ type: "gate", sessionID: "p1", n: 3 })
  try {
    const rows = a.store
      .readEntries({ harness: "opencode", family: "p1" })
      .filter((r) => r.type !== "chain-epoch")
    assert.deepEqual(
      rows.map((r) => r.seq),
      [1, 2, 4, 5],
    )
    // Every row's prevHash is the previous row's hash: one chain (epoch
    // commits included).
    let prev = ""
    for (const row of a.store.readEntries({ harness: "opencode", family: "p1" })) {
      assert.equal(row.prevHash, prev, `row ${row.seq} continues the chain`)
      prev = row.hash
    }
  } finally {
    cleanup(a, dir)
    b.close()
  }
})

test("epoch closes at epochEntries with a chained chain-epoch row", () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const j = createDbJournaler(journalerOptions(opened.store, opened.path))
  try {
    j.journal({ type: "gate", n: 0 })
    j.journal({ type: "gate", n: 1 })
    // Two data rows fill the epoch (cadence 2): the next append closes it
    // with a chained chain-epoch row carrying the Merkle root and head.
    j.journal({ type: "gate", n: 2 })
    const rows = opened.store.readEntries({ harness: "opencode", family: "shared" })
    const epochRow = rows.find((r) => r.type === "chain-epoch")
    assert.ok(epochRow, "the epoch row landed")
    const payload = JSON.parse(epochRow!.payload) as {
      source: string
      epoch: number
      count: number
      root: string
      head: string
    }
    assert.equal(payload.source, "shared")
    assert.equal(payload.epoch, 0)
    assert.equal(payload.count, 2)
    assert.equal(payload.head, rows[1]!.hash, "the epoch head is the second data row's hash")
    assert.equal(epochRow!.prevHash, rows[1]!.hash, "the epoch row is chained")
    // The epoch row is not a data leaf of the next epoch: each close resets
    // the window, so six data rows at cadence 2 commit epochs 0, 1, and 2.
    j.journal({ type: "gate", n: 3 })
    j.journal({ type: "gate", n: 4 })
    j.journal({ type: "gate", n: 5 })
    const epochs = opened.store
      .readEntries({ harness: "opencode", family: "shared" })
      .filter((r) => r.type === "chain-epoch")
      .map((r) => (JSON.parse(r.payload) as { epoch: number }).epoch)
    assert.deepEqual(epochs, [0, 1, 2])
    // The full row sequence chains through every epoch commit.
    assert.deepEqual(
      opened.store.readEntries({ harness: "opencode", family: "shared" }).map((r) => r.seq),
      [1, 2, 3, 4, 5, 6, 7, 8, 9],
    )
  } finally {
    cleanup(opened, dir)
  }
})

test("family routing: a session-keyed entry owns its family, everything else is shared", () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const j = createDbJournaler(journalerOptions(opened.store, opened.path))
  try {
    j.journal({ type: "gate", sessionID: "p1" })
    j.journal({ type: "marker" })
    j.journal({ type: "gate", sessionID: "../evil" })
    const families = opened.store.listFamilies().filter((f) => f.harness === "opencode")
    assert.deepEqual(
      families.map((f) => f.family).sort(),
      ["p1", "shared"],
      "a hostile session id routes to the shared family",
    )
  } finally {
    cleanup(opened, dir)
  }
})

test("trace rows carry the field contract and honor the trace switch", () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const j = createDbJournaler(journalerOptions(opened.store, opened.path))
  try {
    j.traceEvent("orchestrator", "dispatch", "task -> executor", "p1")
    j.traceEvent("reviewer", "verdict", "x".repeat(500))
    const rows = opened.store.readTrace({ harness: "opencode" })
    assert.equal(rows.length, 2)
    assert.deepEqual(
      { agent: rows[0]!.agent, event: rows[0]!.event, detail: rows[0]!.detail },
      { agent: "orchestrator", event: "dispatch", detail: "task -> executor" },
    )
    assert.equal(rows[0]!.sessionID, "p1")
    assert.equal(rows[1]!.detail.length, 200, "the detail is truncated to the contract bound")
    // The trace-off switch writes nothing.
    const quiet = createDbJournaler({
      ...journalerOptions(opened.store, opened.path),
      trace: false,
    })
    quiet.traceEvent("agent", "event", "d")
    assert.equal(opened.store.readTrace({ harness: "opencode" }).length, 2)
  } finally {
    cleanup(opened, dir)
  }
})

test("anchor closes the partial epoch and publishes refs to the bound sinks", async () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const j = createDbJournaler(journalerOptions(opened.store, opened.path))
  const published: Array<Record<string, unknown>> = []
  j.bindAnchorSinks([
    {
      id: "test-sink",
      trustDomain: "host",
      publish: (ref) => {
        published.push({ ...ref })
      },
      verify: () => ({ status: "ok" as const, anchoredAt: "t" }),
    },
  ])
  try {
    j.journal({ type: "gate", n: 0 })
    // One data row leaves a partial epoch; the anchor closes it and the
    // publish fan-out delivers the ref.
    j.anchor("task-complete", "p1")
    await new Promise((resolve) => setTimeout(resolve, 10))
    const epochs = opened.store
      .readEntries({ harness: "opencode", family: "shared" })
      .filter((r) => r.type === "chain-epoch")
    assert.equal(epochs.length, 1, "the partial epoch closed")
    assert.equal(published.length, 1)
    assert.equal(published[0]!["source"], "opencode/shared")
    // With tamper evidence off the anchor is a no-op.
    const off = createDbJournaler({
      ...journalerOptions(opened.store, opened.path),
      tamper: { enabled: false, epochEntries: 2 },
    })
    off.journal({ type: "gate", n: 1 })
    off.anchor("task-complete")
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(published.length, 1, "no ref published while tamper evidence is off")
  } finally {
    cleanup(opened, dir)
  }
})

test("busy timeout drops the write, latches, counts in meta, never throws", () => {
  const dir = scratch()
  const jOpened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const j = createDbJournaler(journalerOptions(jOpened.store, jOpened.path))
  const holder = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  try {
    // Hold the write lock on a second connection; the journaler's write unit
    // cannot take the lock and fails after its busy timeout. While the lock
    // is held nothing can be written, so the drop count stays pending.
    holder.store.withImmediateWrite(() => {
      assert.doesNotThrow(() => j.journal({ type: "gate", sessionID: "p1" }))
      assert.doesNotThrow(() => j.journal({ type: "gate", sessionID: "p1", n: 1 }))
    })
    assert.equal(jOpened.store.readEntries({ harness: "opencode" }).length, 0)
    // With the lock released the next append lands, flushes the counted
    // drops, and clears the latch: the loss is counted, never thrown.
    j.journal({ type: "gate", sessionID: "p1", n: 2 })
    assert.deepEqual(
      jOpened.store
        .readEntries({ harness: "opencode" })
        .filter((r) => r.type !== "chain-epoch")
        .map((r) => JSON.parse(r.payload).n),
      [2],
    )
    assert.equal(droppedWrites(jOpened.store), 2)
    assert.equal(jOpened.store.getMeta("degraded"), "0")
  } finally {
    cleanup(jOpened, dir)
    holder.close()
  }
})

test("an insert failure persists the latch and counter immediately", () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  // A port whose write unit always fails while its meta writes still work
  // (the constraint-failure shape: the entry is lost, the counters land).
  const store: JournalStore = {
    ...opened.store,
    withImmediateWrite: () => {
      throw new Error("insert failed")
    },
  }
  const j = createDbJournaler(journalerOptions(store, opened.path))
  try {
    j.journal({ type: "gate", sessionID: "p1" })
    assert.equal(opened.store.getMeta("degraded"), "1")
    assert.equal(droppedWrites(opened.store), 1)
    // Every further write drops and keeps counting while latched.
    j.journal({ type: "gate", sessionID: "p1", n: 1 })
    assert.equal(droppedWrites(opened.store), 2)
  } finally {
    cleanup(opened, dir)
  }
})

test("createJournalerForConfig opens the database inside the resolved home", () => {
  const dir = scratch()
  try {
    const base = defaultConfig({})
    const j = createJournalerForConfig({ ...base, home: dir, trace: false }, {}, "opencode")
    j.journal({ type: "gate", sessionID: "p1" })
    assert.ok(fs.existsSync(dbPath(dir)), "the database file was created in the home")
    assert.equal(j.journalPath, dbPath(dir))
    // A relative config home falls back to the env-resolved default home.
    const envHome = scratch()
    try {
      const j2 = createJournalerForConfig(
        { ...base, home: "relative/home", trace: false },
        { TURNSTILE_HOME: envHome },
        "opencode",
      )
      assert.equal(j2.journalPath, dbPath(envHome))
    } finally {
      fs.rmSync(envHome, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("anchor with no pending refs or no bound sinks is a no-op", async () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const j = createDbJournaler(journalerOptions(opened.store, opened.path))
  try {
    // No refs pending: the fan-out returns before publishing.
    j.anchor("task-complete")
    await new Promise((resolve) => setTimeout(resolve, 10))
    // Refs pending but no sinks bound: the refs stay pending.
    j.journal({ type: "gate", n: 0 })
    j.anchor("task-complete")
    await new Promise((resolve) => setTimeout(resolve, 10))
    const epochs = opened.store
      .readEntries({ harness: "opencode", family: "shared" })
      .filter((r) => r.type === "chain-epoch")
    assert.equal(epochs.length, 1, "the partial epoch still closed")
    // Entries without a string type or sessionID store the empty/none shape.
    j.journal({ n: 1 })
    const row = opened.store
      .readEntries({ harness: "opencode", family: "shared" })
      .filter((r) => r.type !== "chain-epoch")
      .at(-1)!
    assert.equal(row.type, "")
    assert.equal(row.sessionID, null)
  } finally {
    cleanup(opened, dir)
  }
})

test("a degraded anchor epoch close drops and counts without throwing", () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const j = createDbJournaler(journalerOptions(opened.store, opened.path))
  const holder = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  try {
    j.journal({ type: "gate", n: 0 })
    // The anchor's epoch-close write unit runs into the held lock: the drop
    // is counted, never thrown.
    holder.store.withImmediateWrite(() => {
      assert.doesNotThrow(() => j.anchor("task-complete"))
    })
    j.journal({ type: "gate", n: 1 })
    assert.equal(droppedWrites(opened.store), 1)
  } finally {
    cleanup(opened, dir)
    holder.close()
  }
})

test("a trace insert during a busy window drops and counts without throwing", () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const j = createDbJournaler(journalerOptions(opened.store, opened.path))
  const holder = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  try {
    holder.store.withImmediateWrite(() => {
      assert.doesNotThrow(() => j.traceEvent("agent", "gate", "d"))
    })
    assert.equal(opened.store.readTrace({ harness: "opencode" }).length, 0)
    j.traceEvent("agent", "gate", "d2")
    assert.equal(opened.store.readTrace({ harness: "opencode" }).length, 1)
    assert.equal(droppedWrites(opened.store), 1)
  } finally {
    cleanup(opened, dir)
    holder.close()
  }
})

test("the latch reset survives a failing meta write", () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  let failClears = 0
  const store: JournalStore = {
    ...opened.store,
    setMeta(key: string, value: string): void {
      if (key === "degraded" && value === "0" && failClears > 0) throw new Error("meta down")
      opened.store.setMeta(key, value)
    },
  }
  const j = createDbJournaler(journalerOptions(store, opened.path))
  const holder = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  try {
    // The busy window drops the write and latches; the next success's probe
    // heals (the latch row re-stamps), the append lands, and the latch
    // reset's meta write fails once and is swallowed (the append itself
    // landed, and the drop counter still flushed).
    holder.store.withImmediateWrite(() => {
      j.journal({ type: "gate" })
    })
    failClears = 1
    j.journal({ type: "gate", n: 1 })
    assert.equal(droppedWrites(opened.store), 1)
    // The in-memory latch is clear despite the failed reset write: the next
    // append runs unguarded and retries the persisted reset.
    failClears = 0
    j.journal({ type: "gate", n: 2 })
    assert.equal(opened.store.getMeta("degraded"), "0")
    assert.deepEqual(
      opened.store
        .readEntries({ harness: "opencode", family: "shared" })
        .filter((r) => r.type !== "chain-epoch")
        .map((r) => JSON.parse(r.payload).n),
      [1, 2],
    )
  } finally {
    cleanup(opened, dir)
    holder.close()
  }
})

test("a failed epoch-close unit leaves no ref and no epoch row behind", async () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  // The head upsert fails after the epoch row inserted: the unit rolls back,
  // so neither the epoch row nor the head exists.
  const store: JournalStore = {
    ...opened.store,
    withImmediateWrite: <T>(fn: (tx: WriteTx) => T): T =>
      opened.store.withImmediateWrite((tx) =>
        fn({
          ...tx,
          writeChainHead: () => {
            throw new Error("head write failed")
          },
        }),
      ),
  }
  const j = createDbJournaler(journalerOptions(store, opened.path))
  const published: Array<Record<string, unknown>> = []
  j.bindAnchorSinks([
    {
      id: "test-sink",
      trustDomain: "host",
      publish: (ref) => {
        published.push({ ...ref })
      },
      verify: () => ({ status: "ok" as const, anchoredAt: "t" }),
    },
  ])
  try {
    // Two data rows fill the epoch (cadence 2): the second append closes it
    // inside a unit whose head upsert then fails. The ref must not publish.
    j.journal({ type: "gate", n: 0 })
    j.journal({ type: "gate", n: 1 })
    j.anchor("task-complete")
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(published.length, 0, "no ref published for the rolled-back epoch")
    assert.equal(
      opened.store.readEntries({ harness: "opencode", family: "shared" }).length,
      0,
      "the epoch row and both data rows rolled back",
    )
    // A healthy journaler on the same database appends and anchors normally.
    const jb = createDbJournaler(journalerOptions(opened.store, opened.path))
    jb.bindAnchorSinks(journalerSinks(published))
    jb.journal({ type: "gate", n: 2 })
    jb.journal({ type: "gate", n: 3 })
    jb.anchor("task-complete")
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(published.length, 1, "the healthy append's epoch ref published")
    assert.equal(published[0]!["source"], "opencode/shared")
  } finally {
    cleanup(opened, dir)
  }
})

/** One bound sink collecting published refs (shared by a test's journalers). */
function journalerSinks(published: Array<Record<string, unknown>>): AnchorSink[] {
  return [
    {
      id: "test-sink",
      trustDomain: "host",
      publish: (ref) => {
        published.push({ ...ref })
      },
      verify: () => ({ status: "ok" as const, anchoredAt: "t" }),
    },
  ]
}

test("a restart seeds the latch from the persisted value and clears it on success", () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  // A journaler over a port whose write unit always fails (its meta writes
  // still work): the first drop latches and persists the latch row.
  const store: JournalStore = {
    ...opened.store,
    withImmediateWrite: () => {
      throw new Error("insert failed")
    },
  }
  const j = createDbJournaler(journalerOptions(store, opened.path))
  j.journal({ type: "gate", sessionID: "p1" })
  assert.equal(opened.store.getMeta("degraded"), "1")
  // A new journaler instance (a restarted host) on the same database seeds
  // its latch from the persisted value: the first successful operation
  // clears it, and the clear is persisted.
  const j2 = createDbJournaler(journalerOptions(opened.store, opened.path))
  j2.journal({ type: "gate", sessionID: "p1", n: 1 })
  assert.equal(opened.store.getMeta("degraded"), "0")
  assert.equal(
    opened.store
      .readEntries({ harness: "opencode", family: "p1" })
      .filter((r) => r.type !== "chain-epoch").length,
    1,
    "the restarted journaler's first append landed",
  )
  cleanup(opened, dir)
})

test("a latched journaler skips the write unit until the probe heals", () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  let healthy = false
  let writeAttempts = 0
  const store: JournalStore = {
    ...opened.store,
    withImmediateWrite: <T>(fn: (tx: WriteTx) => T): T => {
      if (!healthy) {
        writeAttempts += 1
        throw new Error("db down")
      }
      return opened.store.withImmediateWrite(fn)
    },
    setMeta(key: string, value: string): void {
      if (!healthy) throw new Error("db down")
      opened.store.setMeta(key, value)
    },
  }
  const j = createDbJournaler(journalerOptions(store, opened.path))
  try {
    // The first failure latches; the second journal and the trace event are
    // latched no-ops: no write unit is attempted while the probe fails.
    j.journal({ type: "gate", n: 0 })
    j.journal({ type: "gate", n: 1 })
    j.traceEvent("agent", "gate", "d")
    assert.equal(writeAttempts, 1, "the latched writes never reached the write unit")
    // Once the database heals, the probe succeeds and the append lands.
    healthy = true
    j.journal({ type: "gate", n: 2 })
    assert.equal(writeAttempts, 1, "the healing append went through the real write unit")
    assert.equal(opened.store.getMeta("degraded"), "0")
    assert.equal(droppedWrites(opened.store), 3, "the latched no-ops were counted")
    assert.equal(
      opened.store
        .readEntries({ harness: "opencode", family: "shared" })
        .filter((r) => r.type !== "chain-epoch").length,
      1,
    )
  } finally {
    cleanup(opened, dir)
  }
})
