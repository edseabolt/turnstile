/**
 * @fileoverview Tests for the Claude Code DB state cycle: the `cc-snapshot`
 * row's seven-field payload shape, the snapshot-on-change rule, the
 * full-family replay fold (newest snapshot seeds first, ordinary entries
 * fold after, older snapshots excluded), replay-scoped eventId dedup,
 * sequence-seeded event-id allocation, row stamping, and the fail-open
 * cycle path.
 */

import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { after, describe, test } from "node:test"

import { openDatabase, type OpenedDatabase } from "../../../src/journal/db.ts"
import { appendChainedRowsInTx } from "../../../src/journal/db-journaler.ts"
import type { JournalStore } from "../../../src/journal/store.ts"
import {
  allocateEventId,
  ccEventId,
  dedupByEventId,
  foldCcEntries,
  loadCcState,
  parseOccurrence,
  runStateCycle,
} from "../../../src/adapter/claude-code/state-cycle.ts"
import type { CcRow, StateCycleOptions } from "../../../src/adapter/claude-code/state-cycle.ts"
import { CC_SINK_BOUNDS, type CcSnapshotHeader } from "../../../src/adapter/claude-code/db-state.ts"
import { deserializeCcState } from "../../../src/adapter/claude-code/state-serialize.ts"

/** Creates an isolated temp directory for one test's database. */
function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-cc-cycle-"))
}

const opened: OpenedDatabase[] = []
const tempDirs: string[] = []
after(() => {
  for (const db of opened) {
    try {
      db.close()
    } catch {
      // already closed
    }
  }
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
})

/** Opens an isolated database for one test and registers its cleanup. */
function makeStore(): JournalStore {
  const dir = makeTempDir()
  tempDirs.push(dir)
  const db = openDatabase(path.join(dir, "turnstile.db"), { busyTimeoutMs: 50 })
  opened.push(db)
  return db.store
}

/** The identity options every cycle in these tests stamps onto the snapshot. */
const OPTS: StateCycleOptions = {
  epoch: 3,
  transcriptFingerprint: "fp-1",
  capabilitiesDigest: "cap-1",
}

/**
 * Seeds a session family with raw rows through the port, chained onto the
 * family's head. Rows carry no stamps: the tests control the exact payloads.
 * @param store The storage port to seed through.
 * @param sessionKey The session family key.
 * @param rows The row objects to append, in order.
 */
function seedRows(store: JournalStore, sessionKey: string, rows: CcRow[]): void {
  store.withImmediateWrite((tx) => {
    appendChainedRowsInTx(tx, "claude-code", sessionKey, rows, Number.MAX_SAFE_INTEGER)
  })
}

/**
 * Reads a session family's stored state rows (cc-snapshot rows excluded)
 * as parsed payloads.
 * @param store The storage port to read through.
 * @param sessionKey The session family key.
 * @returns The parsed rows, oldest first.
 */
function stateRows(store: JournalStore, sessionKey: string): CcRow[] {
  return store
    .readEntries({ harness: "claude-code", family: sessionKey })
    .filter((row) => row.type !== "cc-snapshot")
    .map((row) => JSON.parse(row.payload) as CcRow)
}

/** Reads a session family's cc-snapshot rows' snapshot headers, oldest first. */
function snapshotRows(store: JournalStore, sessionKey: string): CcSnapshotHeader[] {
  return store
    .readEntries({ harness: "claude-code", family: sessionKey })
    .filter((row) => row.type === "cc-snapshot")
    .map((row) => (JSON.parse(row.payload) as { snapshot: CcSnapshotHeader }).snapshot)
}

describe("cc-snapshot rows", () => {
  test("a fresh cycle persists exactly the nine header fields", () => {
    const store = makeStore()
    const res = runStateCycle(store, "sess-1", OPTS, () => [])
    assert.ok(res !== null)
    const snapshots = snapshotRows(store, "sess-1")
    assert.equal(snapshots.length, 1)
    const header = snapshots[0]!
    assert.deepEqual(Object.keys(header).sort(), [
      "capabilitiesDigest",
      "epoch",
      "journalByteOffset",
      "lastAppliedEventId",
      "lastSequence",
      "replayCursor",
      "sessionKey",
      "transcriptFingerprint",
    ])
    assert.equal(header.sessionKey, "sess-1")
    assert.equal(header.epoch, 3)
    assert.equal(header.transcriptFingerprint, "fp-1")
    assert.equal(header.lastAppliedEventId, "")
    assert.equal(header.journalByteOffset, 0)
    assert.equal(header.capabilitiesDigest, "cap-1")
    // No serializer ran, so the snapshot carries no state and the cursor
    // stays 0: the next load takes the full-family fold.
    assert.equal(header.replayCursor, 0)
    assert.equal("state" in header, false)
  })

  test("a cycle without identity overrides carries the prior values and writes no snapshot", () => {
    const store = makeStore()
    runStateCycle(store, "sess-1", OPTS, () => [])
    const res = runStateCycle(store, "sess-1", {}, () => [])
    assert.ok(res !== null)
    assert.equal(res.snapshot.epoch, 3)
    assert.equal(res.snapshot.transcriptFingerprint, "fp-1")
    assert.equal(res.snapshot.capabilitiesDigest, "cap-1")
    // No enforcement field changed, so no second snapshot row was written.
    assert.equal(snapshotRows(store, "sess-1").length, 1)
  })

  test("an identity override writes a new snapshot row", () => {
    const store = makeStore()
    runStateCycle(store, "sess-1", OPTS, () => [])
    runStateCycle(store, "sess-1", { epoch: 4 }, () => [])
    const snapshots = snapshotRows(store, "sess-1")
    assert.equal(snapshots.length, 2)
    assert.equal(snapshots[1]!.epoch, 4)
    // The fold seeds from the newest snapshot.
    assert.equal(loadCcState(store, "sess-1").snapshot?.epoch, 4)
  })

  test("rows returned by the modify step are appended and replayed", () => {
    const store = makeStore()
    runStateCycle(store, "sess-1", OPTS, (ctx) => [
      { eventId: ctx.allocateEventId(), kind: "gate" },
    ])
    const res = runStateCycle(store, "sess-1", OPTS, (ctx) => [
      { eventId: ctx.allocateEventId(), kind: "verdict" },
    ])
    assert.ok(res !== null)
    // The first cycle's snapshot row consumed a sequence number, so the
    // second cycle's allocation continues past it.
    assert.equal(res.snapshot.lastAppliedEventId, "sess-1:3")
    assert.deepEqual(
      res.rows.map((r) => r.kind),
      ["gate", "verdict"],
    )
    assert.deepEqual(
      stateRows(store, "sess-1").map((r) => r.kind),
      ["gate", "verdict"],
    )
  })

  test("every new row is stamped with the session key and an ISO timestamp; the snapshot is not", () => {
    const store = makeStore()
    const res = runStateCycle(store, "sess-1", OPTS, (ctx) => [
      { eventId: ctx.allocateEventId(), kind: "gate" },
      { kind: "telemetry" },
    ])
    assert.ok(res !== null)
    const header = snapshotRows(store, "sess-1")[0]!
    assert.equal("sessionID" in header, false, "the snapshot carries no stamp")
    assert.equal("ts" in header, false, "the snapshot carries no stamp")
    for (const row of stateRows(store, "sess-1")) {
      assert.equal(row.sessionID, "sess-1")
      assert.match(String(row.ts), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    }
    // The stamped rows replay identically: the stamp survives the round trip.
    assert.deepEqual(
      res.rows.map((r) => ({ sessionID: r.sessionID, kind: r.kind })),
      [
        { sessionID: "sess-1", kind: "gate" },
        { sessionID: "sess-1", kind: "telemetry" },
      ],
    )
  })

  test("lastAppliedEventId skips rows without an eventId", () => {
    const store = makeStore()
    runStateCycle(store, "sess-1", OPTS, (ctx) => [{ eventId: ctx.allocateEventId(), kind: "a" }])
    const res = runStateCycle(store, "sess-1", OPTS, () => [{ kind: "telemetry" }])
    assert.ok(res !== null)
    assert.equal(res.snapshot.lastAppliedEventId, "sess-1:1")
  })
})

describe("full-family replay fold", () => {
  test("the newest cc-snapshot seeds and older snapshots are not state rows", () => {
    const store = makeStore()
    seedRows(store, "sess-1", [
      {
        type: "cc-snapshot",
        snapshot: { ...OPTS_SNAPSHOT("sess-1", 1), lastSequence: 1 },
      },
      { eventId: "sess-1:1", kind: "old" },
      {
        type: "cc-snapshot",
        snapshot: { ...OPTS_SNAPSHOT("sess-1", 2), lastSequence: 2 },
      },
      { eventId: "sess-1:2", kind: "new" },
    ])
    const loaded = loadCcState(store, "sess-1")
    assert.ok(loaded.snapshot !== null)
    assert.equal(loaded.snapshot.epoch, 2)
    assert.deepEqual(
      loaded.rows.map((r) => r.eventId),
      ["sess-1:1", "sess-1:2"],
    )
  })

  test("a cc-snapshot naming a different session key is not a seed", () => {
    const store = makeStore()
    seedRows(store, "sess-1", [
      { type: "cc-snapshot", snapshot: OPTS_SNAPSHOT("other", 1) },
      { eventId: "sess-1:1", kind: "row" },
    ])
    const loaded = loadCcState(store, "sess-1")
    assert.equal(loaded.snapshot, null)
    // The mismatched snapshot row is inert: not seeded, not replayed as a
    // row. The seeded row's payload carries the append's ts stamp.
    assert.deepEqual(
      loaded.rows.map(({ ts: _t, ...rest }) => rest),
      [{ eventId: "sess-1:1", kind: "row" }],
    )
  })

  test("malformed row payloads are skipped, never fatal", () => {
    const store = makeStore()
    // Raw non-JSON and valid-but-non-object payloads (raw-database writes)
    // ride the entries table; the fold skips each instead of aborting.
    store.withImmediateWrite((tx) => {
      for (const [type, payload] of [
        ["gate", "not json"],
        ["gate", "null"],
        ["cc-snapshot", "not json"],
        ["cc-snapshot", "null"],
        ["cc-snapshot", '{"type":"cc-snapshot"}'],
        ["cc-snapshot", '{"type":"cc-snapshot","snapshot":"flat"}'],
      ] as const) {
        tx.insertEntry({
          harness: "claude-code",
          family: "sess-1",
          ts: "2026-01-01T00:00:00.000Z",
          type,
          sessionID: "sess-1",
          payload,
          prevHash: "",
          hash: "x",
        })
      }
    })
    const loaded = loadCcState(store, "sess-1")
    assert.deepEqual(loaded.rows, [])
    assert.equal(loaded.snapshot, null)
  })

  test("duplicate eventIds apply once, first occurrence wins", () => {
    const store = makeStore()
    seedRows(store, "sess-1", [
      { eventId: "sess-1:1", kind: "a" },
      { eventId: "sess-1:1", kind: "a-dup" },
      { eventId: "sess-1:2", kind: "b" },
    ])
    const loaded = loadCcState(store, "sess-1")
    assert.deepEqual(
      loaded.rows.map((r) => r.kind),
      ["a", "b"],
    )
  })

  test("rows without an eventId always pass through", () => {
    const rows = [{ kind: "x" }, { kind: "y" }]
    assert.deepEqual(dedupByEventId(rows), rows)
    assert.deepEqual(dedupByEventId([]), [])
  })

  test("a read failure yields fresh state instead of throwing", () => {
    const broken = {
      readEntries: () => {
        throw new Error("db down")
      },
    } as unknown as JournalStore
    assert.deepEqual(loadCcState(broken, "sess-1"), { snapshot: null, rows: [] })
  })
})

describe("epoch cadence and ref threading", () => {
  test("a cycle below the cadence closes nothing and returns no refs", () => {
    const store = makeStore()
    const res = runStateCycle(
      store,
      "sess-1",
      OPTS,
      () => [{ kind: "a" }],
      CC_SINK_BOUNDS,
      undefined,
      undefined,
      4,
    )
    assert.ok(res !== null)
    assert.deepEqual(res.epochRefs, [])
    const epochs = store
      .readEntries({ harness: "claude-code", family: "sess-1" })
      .filter((row) => row.type === "chain-epoch")
    assert.deepEqual(epochs, [])
  })

  test("a cycle crossing the cadence commits a chain-epoch row and returns its ref", () => {
    const store = makeStore()
    const res = runStateCycle(
      store,
      "sess-1",
      OPTS,
      () => [{ kind: "a" }, { kind: "b" }],
      CC_SINK_BOUNDS,
      undefined,
      undefined,
      2,
    )
    assert.ok(res !== null)
    assert.equal(res.epochRefs.length, 1)
    assert.equal(res.epochRefs[0]!.source, "claude-code/sess-1")
    assert.equal(res.epochRefs[0]!.epoch, 0)
    const epochs = store
      .readEntries({ harness: "claude-code", family: "sess-1" })
      .filter((row) => row.type === "chain-epoch")
    assert.equal(epochs.length, 1, "the epoch row landed")
  })

  test("onCommitRefs is not called when the cycle committed no epoch", () => {
    const store = makeStore()
    const refs: unknown[] = []
    runStateCycle(
      store,
      "sess-1",
      OPTS,
      () => [{ kind: "a" }],
      CC_SINK_BOUNDS,
      undefined,
      (r) => refs.push(...r),
      4,
    )
    assert.deepEqual(refs, [])
  })

  test("onCommitRefs is called after the write unit commits, with the refs", () => {
    const store = makeStore()
    const refs: unknown[] = []
    const res = runStateCycle(
      store,
      "sess-1",
      OPTS,
      () => [{ kind: "a" }, { kind: "b" }],
      CC_SINK_BOUNDS,
      undefined,
      (r) => refs.push(...r),
      2,
    )
    assert.ok(res !== null)
    assert.equal(refs.length, 1)
    assert.equal(refs[0], res.epochRefs[0])
    // The epoch row is durable before the callback fires: the callback runs
    // after withImmediateWrite resolved, so a read here sees the commit.
    const epochs = store
      .readEntries({ harness: "claude-code", family: "sess-1" })
      .filter((row) => row.type === "chain-epoch")
    assert.equal(epochs.length, 1)
  })

  test("an undefined onCommitRefs drops the refs without error", () => {
    const store = makeStore()
    const res = runStateCycle(
      store,
      "sess-1",
      OPTS,
      () => [{ kind: "a" }, { kind: "b" }],
      CC_SINK_BOUNDS,
      undefined,
      undefined,
      2,
    )
    assert.ok(res !== null)
    assert.equal(res.epochRefs.length, 1)
  })
})

describe("eventId allocation", () => {
  test("allocation continues from the family's sequence counter", () => {
    const store = makeStore()
    seedRows(store, "sess-1", [{ eventId: "sess-1:39" }, { eventId: "sess-1:40" }])
    const first = allocateEventId(store, "sess-1")
    assert.equal(first?.occurrence, 3)
    const second = allocateEventId(store, "sess-1")
    assert.equal(second?.occurrence, 4)
  })

  test("repeated allocations on a snapshot-seeded family increase strictly", () => {
    const store = makeStore()
    // One cycle seeds the snapshot with a cursor matching the last row, so
    // nothing about the later allocate-only cycles changes on its own.
    runStateCycle(store, "sess-1", OPTS, (ctx) => [{ eventId: ctx.allocateEventId(), kind: "a" }])
    const first = allocateEventId(store, "sess-1")
    const second = allocateEventId(store, "sess-1")
    const third = allocateEventId(store, "sess-1")
    assert.ok(first!.occurrence < second!.occurrence)
    assert.ok(second!.occurrence < third!.occurrence)
    // The allocated high-water mark is the snapshot's recorded counter.
    const snapshots = snapshotRows(store, "sess-1")
    assert.equal(snapshots[snapshots.length - 1]!.lastSequence, third!.occurrence)
  })

  test("multiple allocations in a rowless cycle persist past the chain sequence", () => {
    const store = makeStore()
    // A cycle that allocates two ids but appends no rows carrying them: the
    // snapshot's recorded high-water mark (not the chain sequence) must seed
    // the next cycle, or the second id would be issued again.
    runStateCycle(store, "sess-1", OPTS, (ctx) => {
      ctx.allocateEventId()
      ctx.allocateEventId()
      return []
    })
    assert.deepEqual(allocateEventId(store, "sess-1")?.occurrence, 3)
  })

  test("a fresh family allocates from one", () => {
    const store = makeStore()
    assert.deepEqual(allocateEventId(store, "sess-1"), {
      eventId: "sess-1:1",
      occurrence: 1,
    })
    // The allocation persists through the cycle's snapshot row: the family
    // holds no state rows yet, but the counter advanced.
    assert.deepEqual(stateRows(store, "sess-1"), [])
    assert.equal(snapshotRows(store, "sess-1").length, 1)
  })

  test("allocation inside a cycle is visible to the modify step and persists", () => {
    const store = makeStore()
    const seen: string[] = []
    runStateCycle(store, "sess-1", OPTS, (ctx) => {
      seen.push(ctx.allocateEventId(), ctx.allocateEventId())
      return seen.map((eventId) => ({ eventId }))
    })
    assert.deepEqual(seen, ["sess-1:1", "sess-1:2"])
    assert.equal(snapshotRows(store, "sess-1")[0]!.lastAppliedEventId, "sess-1:2")
  })

  test("a cycle that cannot run fails open with null instead of throwing", () => {
    const broken = {
      withImmediateWrite: () => {
        throw new Error("db busy")
      },
    } as unknown as JournalStore
    assert.equal(allocateEventId(broken, "sess-1"), null)
    assert.equal(
      runStateCycle(broken, "sess-1", OPTS, () => []),
      null,
    )
  })
})

describe("parsing and scanning helpers", () => {
  test("parseOccurrence extracts the occurrence component safely", () => {
    assert.equal(parseOccurrence("sess-1:42"), 42)
    assert.equal(parseOccurrence("42"), 42)
    assert.equal(parseOccurrence("sess-1:"), 0)
    assert.equal(parseOccurrence("sess-1:abc"), 0)
    assert.equal(parseOccurrence(undefined), 0)
    assert.equal(parseOccurrence(42), 0)
    assert.equal(parseOccurrence("sess-1:-3"), 0)
  })

  test("ccEventId joins the session key and occurrence", () => {
    assert.equal(ccEventId("sess-1", 7), "sess-1:7")
  })

  test("foldCcEntries dedups and folds a stored family directly", () => {
    const store = makeStore()
    seedRows(store, "sess-1", [
      { eventId: "sess-1:1", kind: "a" },
      { eventId: "sess-1:1", kind: "dup" },
    ])
    const stored = store.readEntries({ harness: "claude-code", family: "sess-1" })
    const loaded = foldCcEntries(stored, "sess-1")
    assert.equal(loaded.snapshot, null)
    assert.deepEqual(
      loaded.rows.map((r) => r.kind),
      ["a"],
    )
  })
})

/** Builds a snapshot header fixture for seeding. */
function OPTS_SNAPSHOT(sessionKey: string, epoch: number): CcSnapshotHeader {
  return {
    sessionKey,
    epoch,
    transcriptFingerprint: `fp-${epoch}`,
    lastAppliedEventId: "",
    lastSequence: epoch,
    journalByteOffset: 0,
    capabilitiesDigest: "cap-1",
    replayCursor: 0,
  }
}

/** A minimal valid serialized session state: every field at its fresh default. */
function freshSerializedState(): string {
  return JSON.stringify({
    planReviewPending: false,
    approvedPlan: "",
    approvedPlanKey: "",
    unboundApproval: false,
    hasPlanVerdict: false,
    waiverStages: null,
    policyInjected: false,
    reviewerDispatches: 0,
    planReviewCandidates: [],
    planReviewIssues: [],
    pendingApprovals: [],
    pendingPlanIngestions: [],
    creditedLegs: [],
    lastChildCredit: null,
    dispatchQueue: [],
    consumedStopLegs: [],
    stopLegEcho: [],
  })
}

describe("replay cursor", () => {
  test("afterSequence keeps only rows strictly after the cursor; absent keeps everything", () => {
    const store = makeStore()
    seedRows(store, "sess-1", [
      { eventId: "e1", kind: "a" },
      { eventId: "e2", kind: "a" },
      { eventId: "e3", kind: "a" },
    ])
    const all = store.readEntries({ harness: "claude-code", family: "sess-1" })
    assert.equal(all.length, 3)
    const suffix = store.readEntries({
      harness: "claude-code",
      family: "sess-1",
      afterSequence: 1,
    })
    assert.deepEqual(
      suffix.map((r) => r.seq),
      [2, 3],
    )
  })

  test("a cycle with a serializer persists the cursor and state; the next load takes the suffix", () => {
    const store = makeStore()
    // Cycle one folds nothing prior (headSeq 0), so its cursor is 0; cycle
    // two's snapshot carries cursor 1 and seeds the suffix path.
    runStateCycle(store, "sess-1", OPTS, (ctx) => {
      ctx.serializeState = () => freshSerializedState()
      return [{ eventId: ctx.allocateEventId(), kind: "a" }]
    })
    const res = runStateCycle(store, "sess-1", OPTS, (ctx) => {
      assert.deepEqual(
        ctx.rows.map((r) => r.kind),
        ["a"],
      )
      ctx.serializeState = () => freshSerializedState()
      return [{ eventId: ctx.allocateEventId(), kind: "a2" }]
    })
    assert.ok(res !== null)
    const snap = snapshotRows(store, "sess-1").at(-1)!
    // The cursor is the family head before cycle two's row: cycle one's
    // data row and snapshot row sit at sequences 1 and 2.
    assert.equal(snap.replayCursor, 2)
    assert.equal(snap.state, freshSerializedState())
    // The next load must see the seed state and only the suffix row.
    seedRows(store, "sess-1", [{ eventId: "e9", kind: "b" }])
    const loaded = loadCcState(store, "sess-1")
    assert.equal(loaded.snapshot?.replayCursor, 2)
    assert.deepEqual(loaded.state, deserializeCcState(freshSerializedState()))
    // The suffix holds cycle two's own row (sequence 3) and the seeded row.
    assert.deepEqual(
      loaded.rows.map((r) => r.kind),
      ["a2", "b"],
    )
  })

  test("a snapshot without a serialized state falls back to the full-family fold", () => {
    const store = makeStore()
    runStateCycle(store, "sess-1", OPTS, (ctx) => [{ eventId: ctx.allocateEventId(), kind: "a" }])
    seedRows(store, "sess-1", [{ eventId: "e9", kind: "b" }])
    const loaded = loadCcState(store, "sess-1")
    assert.equal(loaded.state, undefined)
    assert.deepEqual(
      loaded.rows.map((r) => r.kind),
      ["a", "b"],
    )
  })

  test("a corrupt serialized state falls back to the full-family fold", () => {
    const store = makeStore()
    // A pre-existing row puts the family head above zero, so the corrupt
    // snapshot carries a positive replay cursor: the seed scan accepts the
    // header and only the deserialization fails into the fallback.
    seedRows(store, "sess-1", [{ eventId: "e0", kind: "seed" }])
    runStateCycle(store, "sess-1", OPTS, (ctx) => {
      ctx.serializeState = () => "not json{"
      return [{ eventId: ctx.allocateEventId(), kind: "a" }]
    })
    seedRows(store, "sess-1", [{ eventId: "e9", kind: "b" }])
    const loaded = loadCcState(store, "sess-1")
    assert.equal(loaded.state, undefined)
    assert.deepEqual(
      loaded.rows.map((r) => r.kind),
      ["seed", "a", "b"],
    )
  })

  test("a cycle's own rows stay outside the persisted cursor so the next load replays them", () => {
    const store = makeStore()
    runStateCycle(store, "sess-1", OPTS, (ctx) => {
      ctx.serializeState = () => freshSerializedState()
      return [{ eventId: ctx.allocateEventId(), kind: "a" }]
    })
    const second = runStateCycle(store, "sess-1", OPTS, (ctx) => {
      // The suffix replay must have delivered cycle one's row.
      assert.deepEqual(
        ctx.rows.map((r) => r.kind),
        ["a"],
      )
      ctx.serializeState = () => freshSerializedState()
      return [{ eventId: ctx.allocateEventId(), kind: "b" }]
    })
    assert.ok(second !== null)
    const third = runStateCycle(store, "sess-1", OPTS, (ctx) => {
      assert.deepEqual(
        ctx.rows.map((r) => r.kind),
        ["b"],
      )
      return []
    })
    assert.ok(third !== null)
  })
})
