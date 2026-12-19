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
import {
  createDbJournaler,
  droppedWrites,
  isTransientBusy,
  resetDroppedWrites,
} from "../../src/journal/db-journaler.ts"
import { createJournalerForConfig, DATABASE_FILE_NAME } from "../../src/journal/journal.ts"
import { defaultConfig } from "../../src/config/config.ts"
import { createLedgerForConfig } from "../../src/state/ledger.ts"
import type { JournalStore, WriteTx } from "../../src/journal/store.ts"
import { SESSION_STATE_SINK_ID, sessionStateSink } from "../../src/journal/anchor.ts"
import type { AnchorRef, AnchorSink } from "../../src/util/types.ts"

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

/** A counting `session-state` sink over the real port-backed sink: the id
 *  keeps the fan-out's heal armed, the count exposes what published. */
function spySessionStateSink(store: JournalStore, dir: string, published: AnchorRef[]): AnchorSink {
  const inner = sessionStateSink({ store, harness: "opencode", projectDir: dir })
  return {
    id: SESSION_STATE_SINK_ID,
    trustDomain: "host",
    publish: (ref) => {
      published.push({ ...ref })
      inner.publish(ref)
    },
    verify: (ref) => inner.verify(ref),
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

test("busy contention counts the drop without latching", () => {
  const dir = scratch()
  const jOpened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const j = createDbJournaler(journalerOptions(jOpened.store, jOpened.path))
  const holder = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  try {
    // Hold the write lock on a second connection; the journaler's write unit
    // cannot take the lock and fails after its busy timeout. A busy failure
    // counts the drop but never latches: no `degraded` row is written while
    // the lock is held.
    holder.store.withImmediateWrite(() => {
      assert.doesNotThrow(() => j.journal({ type: "gate", sessionID: "p1" }))
      assert.doesNotThrow(() => j.journal({ type: "gate", sessionID: "p1", n: 1 }))
      assert.equal(jOpened.store.getMeta("degraded"), null, "busy never latches")
    })
    assert.equal(jOpened.store.readEntries({ harness: "opencode" }).length, 0)
    // With the lock released the next append lands without a probe
    // round-trip and flushes the counted drops: the loss is counted, the
    // latch row never existed.
    j.journal({ type: "gate", sessionID: "p1", n: 2 })
    assert.deepEqual(
      jOpened.store
        .readEntries({ harness: "opencode" })
        .filter((r) => r.type !== "chain-epoch")
        .map((r) => JSON.parse(r.payload).n),
      [2],
    )
    assert.equal(droppedWrites(jOpened.store), 2)
    assert.equal(jOpened.store.getMeta("degraded"), null)
  } finally {
    cleanup(jOpened, dir)
    holder.close()
  }
})

test("an insert failure persists the latch and counter immediately", () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  // A port whose insert always fails while the unit machinery (and its meta
  // writes, including the counter flush) still work: the entry is lost, the
  // counters land.
  const store: JournalStore = {
    ...opened.store,
    withImmediateWrite: <T>(fn: (tx: WriteTx) => T): T =>
      opened.store.withImmediateWrite((tx) =>
        fn({
          ...tx,
          insertEntry: () => {
            throw new Error("insert failed")
          },
        }),
      ),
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

test("createJournalerForConfig keys an omitted harness to TURNSTILE_HARNESS=claude-code", () => {
  const dir = scratch()
  try {
    const base = defaultConfig({})
    const j = createJournalerForConfig(
      { ...base, home: dir, trace: false },
      { TURNSTILE_HARNESS: "claude-code" },
    )
    assert.equal(j.harness, "claude-code")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("createJournalerForConfig throws on an unknown TURNSTILE_HARNESS value", () => {
  const dir = scratch()
  try {
    const base = defaultConfig({})
    assert.throws(
      () =>
        createJournalerForConfig(
          { ...base, home: dir, trace: false },
          { TURNSTILE_HARNESS: "vscode" },
        ),
      /unknown harness "vscode": must be one of: opencode, claude-code/,
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("createJournalerForConfig throws on a whitespace-padded TURNSTILE_HARNESS value", () => {
  const dir = scratch()
  try {
    const base = defaultConfig({})
    assert.throws(
      () =>
        createJournalerForConfig(
          { ...base, home: dir, trace: false },
          { TURNSTILE_HARNESS: " claude-code" },
        ),
      /unknown harness " claude-code"/,
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("createJournalerForConfig throws on a case-mismatched TURNSTILE_HARNESS value", () => {
  const dir = scratch()
  try {
    const base = defaultConfig({})
    assert.throws(
      () =>
        createJournalerForConfig(
          { ...base, home: dir, trace: false },
          { TURNSTILE_HARNESS: "Claude-Code" },
        ),
      /unknown harness "Claude-Code"/,
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("createJournalerForConfig throws on an explicit near-miss harness argument", () => {
  const dir = scratch()
  try {
    const base = defaultConfig({})
    assert.throws(
      () => createJournalerForConfig({ ...base, home: dir, trace: false }, {}, "claude_code"),
      /unknown harness "claude_code": must be one of: opencode, claude-code/,
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("createJournalerForConfig defaults an omitted harness to opencode when TURNSTILE_HARNESS is unset or empty", () => {
  const dir = scratch()
  try {
    const base = defaultConfig({})
    const unset = createJournalerForConfig({ ...base, home: dir, trace: false }, {})
    assert.equal(unset.harness, "opencode")
    const empty = createJournalerForConfig(
      { ...base, home: dir, trace: false },
      { TURNSTILE_HARNESS: "" },
    )
    assert.equal(empty.harness, "opencode")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("createJournalerForConfig lets an explicit harness argument win over TURNSTILE_HARNESS", () => {
  const dir = scratch()
  try {
    const base = defaultConfig({})
    const j = createJournalerForConfig(
      { ...base, home: dir, trace: false },
      { TURNSTILE_HARNESS: "claude-code" },
      "opencode",
    )
    assert.equal(j.harness, "opencode")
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
  let failUnits = 0
  let failClears = 0
  const store: JournalStore = {
    ...opened.store,
    withImmediateWrite: <T>(fn: (tx: WriteTx) => T): T => {
      if (failUnits > 0) {
        failUnits -= 1
        throw new Error("db down")
      }
      return opened.store.withImmediateWrite(fn)
    },
    setMeta(key: string, value: string): void {
      if (key === "degraded" && value === "0" && failClears > 0) throw new Error("meta down")
      opened.store.setMeta(key, value)
    },
  }
  const j = createDbJournaler(journalerOptions(store, opened.path))
  try {
    // A non-busy write-unit failure drops the write, latches, and flushes
    // the counter (the flush unit succeeds: the one failing unit is spent).
    failUnits = 1
    j.journal({ type: "gate" })
    assert.equal(droppedWrites(opened.store), 1)
    assert.equal(opened.store.getMeta("degraded"), "1")
    // The next success's probe heals (the latch row re-stamps), the append
    // lands, and the latch reset's meta write fails once and is swallowed
    // (the append itself landed, and the drop counter still flushed).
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
    // The first failure latches (its counter flush also runs a unit and
    // fails); the second journal and the trace event are latched no-ops:
    // no write unit is attempted while the probe fails.
    j.journal({ type: "gate", n: 0 })
    j.journal({ type: "gate", n: 1 })
    j.traceEvent("agent", "gate", "d")
    assert.equal(writeAttempts, 2, "the latched writes never reached the write unit")
    // Once the database heals, the probe succeeds and the append lands.
    healthy = true
    j.journal({ type: "gate", n: 2 })
    assert.equal(writeAttempts, 2, "the healing append went through the real write unit")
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

test("isTransientBusy classifies by errcode first, message fallback second", () => {
  // A real node:sqlite busy failure shape: errcode 5 decides, regardless of
  // the message.
  assert.equal(
    isTransientBusy(Object.assign(new Error("db"), { code: "ERR_SQLITE_ERROR", errcode: 5 })),
    true,
  )
  assert.equal(
    isTransientBusy(Object.assign(new Error("db"), { code: "ERR_SQLITE_ERROR", errcode: 6 })),
    true,
  )
  // The message fallback covers engines that do not stamp errcode.
  assert.equal(isTransientBusy(new Error("database is locked")), true)
  assert.equal(isTransientBusy(new Error("database table is busy")), true)
  // A non-busy node:sqlite error stays non-busy even when its message
  // mentions busy or locked: the errcode check outranks the message
  // fallback, so the failure still latches.
  assert.equal(
    isTransientBusy(
      Object.assign(new Error("database is busy"), { code: "ERR_SQLITE_ERROR", errcode: 19 }),
    ),
    false,
  )
  assert.equal(isTransientBusy(new Error("insert failed")), false)
})

test("a message-only busy failure counts the drop without latching", () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  let fail = true
  const store: JournalStore = {
    ...opened.store,
    withImmediateWrite: <T>(fn: (tx: WriteTx) => T): T => {
      if (fail) throw new Error("database is locked")
      return opened.store.withImmediateWrite(fn)
    },
  }
  const j = createDbJournaler(journalerOptions(store, opened.path))
  try {
    // The synthetic busy-shaped error counts the drop (queued, flushed on
    // the next success); no latch row is ever written, and the next write
    // after the failure clears runs unguarded.
    j.journal({ type: "gate", sessionID: "p1" })
    assert.equal(opened.store.getMeta("degraded"), null, "busy never latches")
    fail = false
    j.journal({ type: "gate", sessionID: "p1", n: 1 })
    assert.equal(droppedWrites(opened.store), 1)
    assert.equal(opened.store.getMeta("degraded"), null)
  } finally {
    cleanup(opened, dir)
  }
})

test("a non-busy errcode with a busy message still latches", () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  let fail = true
  const store: JournalStore = {
    ...opened.store,
    withImmediateWrite: <T>(fn: (tx: WriteTx) => T): T => {
      if (fail) {
        throw Object.assign(new Error("database is busy"), {
          code: "ERR_SQLITE_ERROR",
          errcode: 19,
        })
      }
      return opened.store.withImmediateWrite(fn)
    },
  }
  const j = createDbJournaler(journalerOptions(store, opened.path))
  try {
    // The message fallback must not override the errcode ordering: a
    // non-busy node:sqlite error latches like any other failure (its
    // counter flush stays pending until the port heals).
    j.journal({ type: "gate", sessionID: "p1" })
    assert.equal(opened.store.getMeta("degraded"), "1", "non-busy errcode latches")
    fail = false
    j.journal({ type: "gate", sessionID: "p1", n: 1 })
    assert.equal(droppedWrites(opened.store), 1)
  } finally {
    cleanup(opened, dir)
  }
})

/** A journaler over a port whose write units fail with a plain (non-busy)
 * error until `healthy` flips, so drops stay pending unflushed. */
function failingUntilHealthy(opened: OpenedDatabase, healthy: { value: boolean }) {
  const store: JournalStore = {
    ...opened.store,
    withImmediateWrite: <T>(fn: (tx: WriteTx) => T): T => {
      if (!healthy.value) throw new Error("db down")
      return opened.store.withImmediateWrite(fn)
    },
  }
  return createDbJournaler(journalerOptions(store, opened.path))
}

test("a reset discards pending drops from the announced window", () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const healthy = { value: false }
  const j = failingUntilHealthy(opened, healthy)
  try {
    // The drop stays pending (the flush unit fails with the write unit).
    j.journal({ type: "gate", sessionID: "p1" })
    assert.equal(droppedWrites(opened.store), 0)
    // The startup reset stamps the reset timestamp after the drop was
    // queued, so the pending drop belongs to the announced window.
    resetDroppedWrites(opened.store)
    // Healing flushes the pending drop: the reset-timestamp gate discards
    // it, so the counter stays at zero and the next start announces nothing.
    healthy.value = true
    j.journal({ type: "gate", sessionID: "p1", n: 1 })
    assert.equal(droppedWrites(opened.store), 0, "the stale pending drop was discarded")
    assert.equal(opened.store.getMeta("degraded"), "0")
  } finally {
    cleanup(opened, dir)
  }
})

test("flush after the reset still counts new drops", async () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const healthy = { value: false }
  const j = failingUntilHealthy(opened, healthy)
  try {
    // A drop queued before the reset (stale) and one queued after it (must
    // count): the flush keeps only the post-reset drop. The sleep separates
    // the stamps beyond `now()`'s millisecond precision, since a same-
    // millisecond post-reset drop would be discarded by the strict gate
    // (an accepted under-count, never a resurrection).
    j.journal({ type: "gate", sessionID: "p1" })
    resetDroppedWrites(opened.store)
    await new Promise((resolve) => setTimeout(resolve, 5))
    j.journal({ type: "gate", sessionID: "p1", n: 1 })
    healthy.value = true
    j.journal({ type: "gate", sessionID: "p1", n: 2 })
    assert.equal(droppedWrites(opened.store), 1, "only the post-reset drop counted")
  } finally {
    cleanup(opened, dir)
  }
})

/**
 * A gate ledger over the test journaler's database, the listener's stamp
 * target: the listener marks the parent bucket dirty through it.
 * @param home The temp turnstile home holding the database.
 * @param journaler The journaler whose store backs the ledger.
 * @returns The ledger.
 */
function ledgerFor(home: string, journaler: ReturnType<typeof createJournalerForConfig>) {
  return createLedgerForConfig({ ...defaultConfig({}), home }, journaler)
}

/** The journaler's state-change listener stamps the parent bucket dirty for
 *  each state-changing family (gate, plan, verdict): one append, one stamp. */
test("journaler state-change listener stamps the parent bucket dirty", () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const j = createDbJournaler(journalerOptions(opened.store, opened.path))
  const ledger = ledgerFor(dir, j)
  j.onStateChange = (sid) => ledger.markEvidenceDirty(sid)
  try {
    for (const type of ["gate", "plan", "verdict"]) {
      j.journal({ type, sessionID: "p1" })
      assert.ok(
        (ledger.peek("p1")?.evidenceDirtyAt ?? 0) > 0,
        `${type} row stamps the bucket dirty`,
      )
    }
  } finally {
    cleanup(opened, dir)
  }
})

/** Count-only telemetry rows never fire the listener, and a journaler with
 *  no listener registered appends unchanged: the flag is untouched. */
test("journaler listener ignores telemetry rows and missing listeners", () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const j = createDbJournaler(journalerOptions(opened.store, opened.path))
  const ledger = ledgerFor(dir, j)
  try {
    // No listener registered: the gate append must not throw and stamps
    // nothing (the branch the wiring fills in production).
    j.journal({ type: "gate", sessionID: "p1" })
    assert.equal(ledger.peek("p1")?.evidenceDirtyAt ?? 0, 0)
    // A non-state-change type with a listener registered: no stamp.
    j.onStateChange = (sid) => ledger.markEvidenceDirty(sid)
    j.journal({ type: "tool", sessionID: "p1", tool: "bash" })
    assert.equal(ledger.peek("p1")?.evidenceDirtyAt ?? 0, 0)
  } finally {
    cleanup(opened, dir)
  }
})

/** Rows without a usable session ID (a non-string or an empty string) and
 *  rows without a string type never reach the listener: nothing to key a
 *  bucket with. A well-formed row right after proves the listener itself
 *  still fires. */
test("journaler listener skips rows without a string sessionID or type", () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const j = createDbJournaler(journalerOptions(opened.store, opened.path))
  const ledger = ledgerFor(dir, j)
  const seen: string[] = []
  j.onStateChange = (sid) => {
    seen.push(sid)
    ledger.markEvidenceDirty(sid)
  }
  try {
    j.journal({ type: "gate", sessionID: 42 })
    j.journal({ type: "gate", sessionID: "" })
    j.journal({ type: 7, sessionID: "p1" })
    assert.deepEqual(seen, [], "no listener fire without a usable shape")
    assert.equal(ledger.peek("p1"), undefined, "no bucket minted for shapeless rows")
    j.journal({ type: "gate", sessionID: "p1" })
    assert.deepEqual(seen, ["p1"], "the well-formed row fires the listener")
  } finally {
    cleanup(opened, dir)
  }
})

/** A throwing listener is contained: the append itself is never lost, and
 *  the failure is journaled as one `error` row naming the extension point
 *  (the same containment the posture wrap applies to its arm). */
test("journaler contains a throwing state-change listener", () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const j = createDbJournaler(journalerOptions(opened.store, opened.path))
  j.onStateChange = () => {
    throw new Error("listener boom")
  }
  try {
    assert.doesNotThrow(() => j.journal({ type: "gate", sessionID: "p1" }))
    const rows = opened.store.readEntries({ harness: "opencode", family: "p1" })
    assert.ok(
      rows.some((r) => r.type === "gate"),
      "the append that fired the listener is not lost",
    )
    // The error entry carries no session ID, so it routes to the shared
    // family (the same routing the posture wrap's arm-failure row takes).
    const errors = opened.store
      .readEntries({ harness: "opencode", family: "shared" })
      .filter((r) => r.type === "error")
    assert.equal(errors.length, 1, "exactly one error row for the failed notification")
    const payload = JSON.parse(errors[0]!.payload) as { error: string }
    assert.match(payload.error, /^state-change listener: .*listener boom/)
  } finally {
    cleanup(opened, dir)
  }
})

/** A well-behaved listener journals nothing extra: the happy path stays
 *  silent (the error row is reserved for the failure it names). */
test("journaler journals no error row when the state-change listener succeeds", () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const j = createDbJournaler(journalerOptions(opened.store, opened.path))
  j.onStateChange = () => {}
  try {
    j.journal({ type: "gate", sessionID: "p1" })
    const rows = opened.store.readEntries({ harness: "opencode", family: "p1" })
    assert.deepEqual(
      rows.filter((r) => r.type === "error"),
      [],
      "a successful notification adds no error row",
    )
  } finally {
    cleanup(opened, dir)
  }
})

/** The publish-only drain publishes queued refs to the bound sinks without
 *  closing the partial epoch: the cadence (not the drain) commits epochs, so
 *  a short-lived writer draining per invocation anchors per cadence, not per
 *  event. Covers the pending-refs and no-pending-refs branches. */
test("drainAnchorsAsync publishes pending refs without closing the partial epoch", async () => {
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
  const epochsIn = (): unknown[] =>
    opened.store
      .readEntries({ harness: "opencode", family: "p1" })
      .filter((r) => r.type === "chain-epoch")
  try {
    // One data row leaves the epoch open and nothing pending: the drain
    // resolves without publishing and without closing anything.
    j.journal({ type: "gate", sessionID: "p1", n: 0 })
    await j.drainAnchorsAsync((e) => j.journal(e))
    assert.equal(published.length, 0, "nothing pending, nothing published")
    assert.equal(epochsIn().length, 0, "the partial epoch stays open")
    // The second row crosses the cadence (epochEntries 2): the close is
    // inline, its ref is pending, and the drain publishes it without
    // committing any further epoch.
    j.journal({ type: "gate", sessionID: "p1", n: 1 })
    await j.drainAnchorsAsync((e) => j.journal(e))
    assert.equal(published.length, 1, "the closed epoch's ref published")
    assert.equal(published[0]!["source"], "opencode/p1")
    assert.equal(epochsIn().length, 1, "exactly the inline close, no partial close")
    // A drain with the queue empty again resolves without publishing.
    await j.drainAnchorsAsync((e) => j.journal(e))
    assert.equal(published.length, 1, "an empty drain publishes nothing")
  } finally {
    cleanup(opened, dir)
  }
})

/** With tamper evidence off the drain is a no-op (mirroring `anchor`): no
 *  publish fires even when refs are pending. */
test("drainAnchorsAsync is a no-op while tamper evidence is off", async () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const off = createDbJournaler({
    ...journalerOptions(opened.store, opened.path),
    tamper: { enabled: false, epochEntries: 2 },
  })
  const published: Array<Record<string, unknown>> = []
  off.bindAnchorSinks([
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
    off.journal({ type: "gate", sessionID: "p1", n: 0 })
    off.journal({ type: "gate", sessionID: "p1", n: 1 })
    await off.drainAnchorsAsync((e) => off.journal(e))
    assert.equal(published.length, 0, "no ref published while tamper evidence is off")
  } finally {
    cleanup(opened, dir)
  }
})

/** A drain with pending refs but no bound sink resolves and keeps the refs
 *  pending: a later `anchor` publishes them (the queue is the drain's
 *  memory, not a loss). */
test("drainAnchorsAsync with no bound sinks keeps the refs pending", async () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const j = createDbJournaler(journalerOptions(opened.store, opened.path))
  const published: Array<Record<string, unknown>> = []
  try {
    j.journal({ type: "gate", sessionID: "p1", n: 0 })
    j.journal({ type: "gate", sessionID: "p1", n: 1 })
    await j.drainAnchorsAsync((e) => j.journal(e))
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
    j.anchor("task-complete")
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(published.length, 1, "the pending ref survived for the next anchor")
  } finally {
    cleanup(opened, dir)
  }
})

/** A failing sink publish is contained by the drain the same way `anchor`
 *  contains it: the rejection journals one `anchor-publish:` error row
 *  through the drain's journal callback, and the drain resolves. */
test("drainAnchorsAsync journals a failed publish and resolves", async () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const j = createDbJournaler(journalerOptions(opened.store, opened.path))
  j.bindAnchorSinks([
    {
      id: "failing-sink",
      trustDomain: "host",
      publish: () => {
        throw new Error("sink boom")
      },
      verify: () => ({ status: "ok" as const, anchoredAt: "t" }),
    },
  ])
  try {
    j.journal({ type: "gate", sessionID: "p1", n: 0 })
    j.journal({ type: "gate", sessionID: "p1", n: 1 })
    await assert.doesNotReject(() => j.drainAnchorsAsync((e) => j.journal(e)))
    const errors = opened.store
      .readEntries({ harness: "opencode", family: "shared" })
      .filter((r) => r.type === "error")
    assert.equal(errors.length, 1, "the failed publish journaled its error row")
    const payload = JSON.parse(errors[0]!.payload) as { error: string }
    assert.match(payload.error, /^anchor-publish: .*sink boom/)
  } finally {
    cleanup(opened, dir)
  }
})

/** Seeds a stranded epoch through a writer that never drains: the cadence
 *  closes the epoch inline and the ref stays in the dead writer's in-memory
 *  pending list, the exact state a kill between close and publish leaves. */
function strandEpoch(opened: OpenedDatabase): void {
  const killed = createDbJournaler(journalerOptions(opened.store, opened.path))
  killed.journal({ type: "gate", sessionID: "p1", n: 0 })
  killed.journal({ type: "gate", sessionID: "p1", n: 1 })
}

/** The stranded-ref heal: a writer killed between its inline epoch close and
 *  its drain leaves a committed `chain-epoch` ref no sink received. The next
 *  invocation's drain re-queues committed-but-unanchored refs from the
 *  committed rows and publishes them, so the stranded epoch anchors. */
test("drainAnchorsAsync heals a ref stranded by a killed writer", async () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  try {
    strandEpoch(opened)
    const published: AnchorRef[] = []
    const next = createDbJournaler(journalerOptions(opened.store, opened.path))
    next.bindAnchorSinks([spySessionStateSink(opened.store, dir, published)])
    await next.drainAnchorsAsync((e) => next.journal(e))
    assert.equal(published.length, 1, "the stranded ref was re-queued and published")
    assert.equal(published[0]!.source, "opencode/p1")
    assert.equal(published[0]!.epoch, 0)
    assert.equal(opened.store.anchorsForVerify().length, 1, "the ref landed in the anchors table")
  } finally {
    cleanup(opened, dir)
  }
})

/** The heal dedups against the pending list (an epoch closed this invocation
 *  is pending, not stranded) and skips epochs the anchors table already
 *  witnesses, so repeated drains never re-publish an anchored epoch. */
test("the heal dedups pending refs and skips anchored epochs", async () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  try {
    const j = createDbJournaler(journalerOptions(opened.store, opened.path))
    const published: AnchorRef[] = []
    j.bindAnchorSinks([spySessionStateSink(opened.store, dir, published)])
    j.journal({ type: "gate", sessionID: "p1", n: 0 })
    j.journal({ type: "gate", sessionID: "p1", n: 1 })
    await j.drainAnchorsAsync((e) => j.journal(e))
    assert.equal(published.length, 1, "the pending ref published exactly once")
    await j.drainAnchorsAsync((e) => j.journal(e))
    assert.equal(published.length, 1, "an anchored epoch is not re-published")
  } finally {
    cleanup(opened, dir)
  }
})

/** Without a bound `session-state` sink the anchors table cannot witness
 *  what was anchored, so the heal is skipped: a stranded ref stays
 *  unanchored rather than being re-published on every drain. */
test("the heal is skipped without a bound session-state sink", async () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  try {
    strandEpoch(opened)
    const published: AnchorRef[] = []
    const next = createDbJournaler(journalerOptions(opened.store, opened.path))
    next.bindAnchorSinks([
      {
        id: "test-sink",
        trustDomain: "host",
        publish: (ref) => {
          published.push({ ...ref })
        },
        verify: () => ({ status: "ok" as const, anchoredAt: "t" }),
      },
    ])
    await next.drainAnchorsAsync((e) => next.journal(e))
    assert.equal(published.length, 0, "no witness, no re-publish")
  } finally {
    cleanup(opened, dir)
  }
})

/** The heal is fail-open: a read problem journals one `anchor-heal:` error
 *  row and the drain still resolves. */
test("a failing heal read journals an anchor-heal error row and resolves", async () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  const failing: JournalStore = {
    ...opened.store,
    anchorsForVerify: () => {
      throw new Error("read boom")
    },
  }
  try {
    const j = createDbJournaler(journalerOptions(failing, opened.path))
    const published: AnchorRef[] = []
    j.bindAnchorSinks([spySessionStateSink(failing, dir, published)])
    j.journal({ type: "gate", sessionID: "p1", n: 0 })
    await assert.doesNotReject(() => j.drainAnchorsAsync((e) => j.journal(e)))
    assert.equal(published.length, 0, "nothing published when the heal read fails")
    const errors = opened.store
      .readEntries({ harness: "opencode", family: "shared" })
      .filter((r) => r.type === "error")
    assert.equal(errors.length, 1, "the failed heal journaled its error row")
    const payload = JSON.parse(errors[0]!.payload) as { error: string }
    assert.match(payload.error, /^anchor-heal: .*read boom/)
  } finally {
    cleanup(opened, dir)
  }
})

/** Unusable `chain-epoch` rows (a corrupt or foreign payload) are skipped by
 *  the heal, never fatal; usable ones around them still publish. */
test("the heal skips unusable chain-epoch rows", async () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  try {
    opened.store.withImmediateWrite((tx) => {
      const bogus = (payload: string) =>
        tx.insertEntry({
          harness: "opencode",
          family: "p1",
          ts: "2026-01-01T00:00:00.000Z",
          type: "chain-epoch",
          payload,
          prevHash: "x",
          hash: "y",
        })
      bogus("not-json")
      bogus(JSON.stringify({ type: "chain-epoch" }))
      bogus(JSON.stringify({ type: "chain-epoch", epoch: 0 }))
      bogus(JSON.stringify({ type: "chain-epoch", epoch: 0, root: "r" }))
      bogus(JSON.stringify({ type: "chain-epoch", epoch: 9, root: "r", head: "h" }))
    })
    strandEpoch(opened)
    const published: AnchorRef[] = []
    const next = createDbJournaler(journalerOptions(opened.store, opened.path))
    next.bindAnchorSinks([spySessionStateSink(opened.store, dir, published)])
    await next.drainAnchorsAsync((e) => next.journal(e))
    assert.deepEqual(
      published.map((r) => r.epoch).sort(),
      [0, 9],
      "only the usable epoch refs published",
    )
  } finally {
    cleanup(opened, dir)
  }
})

/** A sink whose `id` getter throws (hostile or half-broken) cannot break
 *  the bind, and it cannot witness anchoring, so the heal stays off. */
test("a throwing id getter is contained and does not arm the heal", async () => {
  const dir = scratch()
  const opened = openDatabase(dbPath(dir), { busyTimeoutMs: 50 })
  try {
    strandEpoch(opened)
    const published: AnchorRef[] = []
    const next = createDbJournaler(journalerOptions(opened.store, opened.path))
    next.bindAnchorSinks([
      {
        get id(): string {
          throw new Error("hostile id")
        },
        trustDomain: "host",
        publish: (ref) => {
          published.push({ ...ref })
        },
        verify: () => ({ status: "ok" as const, anchoredAt: "t" }),
      },
    ])
    await next.drainAnchorsAsync((e) => next.journal(e))
    assert.equal(published.length, 0, "no witness, no re-publish")
  } finally {
    cleanup(opened, dir)
  }
})
