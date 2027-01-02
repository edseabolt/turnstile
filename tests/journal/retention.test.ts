/**
 * @fileoverview Tests for the journal retention step
 * (`src/journal/retention.mjs`): the maxRows and maxAgeDays cut boundaries,
 * the approval/evidence carve-out that clamps the boundary before the oldest
 * referenced row, the epoch close and trust-root re-stamp inside the cut's
 * write unit (including the clamp that protects the family's newest
 * committed chain-epoch row on the ref-free CLI path), the unbounded 0/0
 * no-op, the session-end wiring order
 * (retention before the anchor fan-out), and the `retention` CLI
 * subcommand including `--dry-run`, the unknown-`--harness` rejection, and
 * the mid-run failure report.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { canonicalJson, recordHash } from "../../src/journal/chain.ts"
import { closeDatabase, openDatabase, type OpenedDatabase } from "../../src/journal/db.ts"
import { closeEpochInTx, createDbJournaler } from "../../src/journal/db-journaler.ts"
import { sessionStateSink } from "../../src/journal/anchor.ts"
import { verifyJournalChain } from "../../src/journal/verify.ts"
import { applyRetention, planRetention, rowIsReferenced } from "../../src/journal/retention.mjs"
import { loadConfig } from "../../src/config/config.ts"
import { createHooksCore, type TurnstileContext } from "../../src/hooks/hooks-core.ts"
import { createEventHandlers } from "../../src/hooks/event-stream-handlers.ts"
import type { EntryRow, JournalStore, WriteTx } from "../../src/journal/store.ts"
import type { AnchorRef, AnchorSink } from "../../src/util/types.ts"
import { isolatedEnv, tmpDir, waitUntil, crippleEntriesTable } from "../support/helpers.ts"

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const cli = path.join(repoRoot, "bin", "cli.mjs")

/** Creates an isolated temp directory for one test's database. */
function scratch(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-retention-test-"))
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

/** The fixed base timestamp the seeder's minute-spaced offsets build on. */
const BASE_MS = Date.parse("2026-01-01T00:00:00.000Z")

/**
 * Seeds one chained row with an explicit timestamp, advancing the family
 * head the way the journaler's append does (all inside one write unit).
 * @param store The store to seed through.
 * @param harness The harness data key.
 * @param family The family key.
 * @param state The running head state (prevHash, mutated).
 * @param ts The row's ISO timestamp.
 * @param entry The entry's data fields (its `type` names the row).
 * @returns The inserted row.
 */
function seedRow(
  store: JournalStore,
  harness: string,
  family: string,
  state: { prevHash: string },
  ts: string,
  entry: Record<string, unknown>,
): EntryRow {
  return store.withImmediateWrite((tx) => {
    const data = { ...entry, ts }
    const hash = recordHash(state.prevHash, ts, data)
    tx.insertEntry({
      harness,
      family,
      ts,
      type: typeof entry.type === "string" ? entry.type : "",
      payload: canonicalJson(data),
      prevHash: state.prevHash,
      hash,
    })
    state.prevHash = hash
    const rows = tx.readEntries({ harness, family })
    return rows[rows.length - 1]!
  })
}

/**
 * Seeds a family of chained rows with timestamps starting at the base,
 * spaced by the given interval.
 * @param store The store to seed through.
 * @param family The family key.
 * @param entries The per-row entry data (a `type` field names the row; an
 *     entry without one defaults to `dispatch`).
 * @param harness The harness data key (default "opencode").
 * @param spacingMs The timestamp spacing between rows (default one minute).
 * @returns The seeded rows, oldest first.
 */
function seedFamily(
  store: JournalStore,
  family: string,
  entries: Array<Record<string, unknown>>,
  harness = "opencode",
  spacingMs = 60_000,
): EntryRow[] {
  const state = { prevHash: "" }
  const rows: EntryRow[] = []
  entries.forEach((entry, i) => {
    const ts = new Date(BASE_MS + i * spacingMs).toISOString()
    rows.push(seedRow(store, harness, family, state, ts, { type: "dispatch", ...entry }))
  })
  return rows
}

/**
 * Records one evidence bundle whose document cites a row's chain hash the
 * way the evidence artifact does (`journal.head` = truncated sha256 of the
 * row hash).
 * @param store The store to record through.
 * @param harness The harness data key.
 * @param citedHash The cited row's chain hash.
 */
function seedEvidenceCitation(store: JournalStore, harness: string, citedHash: string): void {
  const head = `sha256:${createHash("sha256").update(citedHash).digest("hex").slice(0, 12)}`
  store.recordEvidence({
    harness,
    sessionID: "p1",
    bundleID: head.slice(7),
    createdAt: "2026-01-01T00:00:00.000Z",
    recordedAt: null,
    doc: canonicalJson({ journal: { head } }),
  })
}

/** The truncated sha256 digest a bundle's journal.head carries for a hash. */
function headDigest(hash: string): string {
  return createHash("sha256").update(hash).digest("hex").slice(0, 12)
}

/** Builds a minimal entry row of one type for the reference-rule probes. */
function rowOf(type: string, payload = "{}", hash = "a"): EntryRow {
  return {
    harness: "opencode",
    family: "shared",
    seq: 1,
    ts: "t",
    type,
    sessionID: null,
    payload,
    prevHash: "",
    hash,
    trustRoot: false,
    cursor: "e:1",
  }
}

test("the referenced-row rule names non-emit evidence rows, plan approvals, and cited gate/verdict rows", () => {
  const citations = new Set([headDigest("a")])
  assert.equal(rowIsReferenced(rowOf("evidence"), citations), true)
  assert.equal(
    rowIsReferenced(rowOf("evidence", canonicalJson({ event: "observed", exit: 0 })), citations),
    true,
    "an observed hit row replays into the evidence tracker and stays protected",
  )
  assert.equal(
    rowIsReferenced(rowOf("evidence", canonicalJson({ event: "emit" })), citations),
    false,
    "an emit row is replay-inert and deletable",
  )
  assert.equal(
    rowIsReferenced(rowOf("evidence", "not json"), citations),
    true,
    "an unparseable evidence payload keeps the conservative protection",
  )
  assert.equal(
    rowIsReferenced(rowOf("evidence", "null"), citations),
    true,
    "a payload that parses to a non-object keeps the conservative protection",
  )
  assert.equal(
    rowIsReferenced(rowOf("plan", canonicalJson({ result: "APPROVE" })), citations),
    true,
  )
  assert.equal(rowIsReferenced(rowOf("plan", canonicalJson({ result: "BLOCK" })), citations), false)
  assert.equal(rowIsReferenced(rowOf("plan", "not json"), citations), false)
  assert.equal(rowIsReferenced(rowOf("gate"), citations), true)
  assert.equal(rowIsReferenced(rowOf("verdict"), citations), true)
  assert.equal(rowIsReferenced(rowOf("gate", "{}", "b"), citations), false)
  assert.equal(rowIsReferenced(rowOf("dispatch"), citations), false)
})

test("maxRows cut deletes the expired prefix and keeps the newest maxRows rows", () => {
  const { opened, dir } = openedStore()
  try {
    const rows = seedFamily(
      opened.store,
      "shared",
      Array.from({ length: 8 }, (_, i) => ({ n: i })),
    )
    const cuts = applyRetention(opened.store, "opencode", { maxRows: 5, maxAgeDays: 0 })
    assert.equal(cuts.length, 1)
    assert.equal(cuts[0]!.family, "shared")
    assert.equal(cuts[0]!.deleted, 3)
    assert.equal(cuts[0]!.boundary, rows[2]!.cursor)
    assert.equal(cuts[0]!.clampCursor, null)
    assert.equal(cuts[0]!.rawBoundary, rows[2]!.cursor)
    const kept = opened.store.readEntries({ harness: "opencode", family: "shared" })
    assert.equal(kept.length, 5)
    assert.deepEqual(
      kept.map((r) => r.seq),
      [4, 5, 6, 7, 8],
    )
  } finally {
    cleanup(opened, dir)
  }
})

test("maxAgeDays cut deletes rows older than the age boundary", () => {
  const { opened, dir } = openedStore()
  try {
    // Day-spaced rows: ts_i = base + i days.
    const rows = seedFamily(
      opened.store,
      "shared",
      Array.from({ length: 6 }, (_, i) => ({ n: i })),
      "opencode",
      86_400_000,
    )
    // The cutoff sits between row 3 and row 4 (rows 0-3 are older than 2
    // days before the now point at base + 5.5 days).
    const nowMs = BASE_MS + 5.5 * 86_400_000
    const cuts = applyRetention(opened.store, "opencode", { maxRows: 0, maxAgeDays: 2 }, { nowMs })
    assert.equal(cuts.length, 1)
    assert.equal(cuts[0]!.deleted, 4)
    assert.equal(cuts[0]!.boundary, rows[3]!.cursor)
    assert.equal(opened.store.readEntries({ harness: "opencode", family: "shared" }).length, 2)
  } finally {
    cleanup(opened, dir)
  }
})

test("both bounds together cut at whichever reaches further into the family", () => {
  const { opened, dir } = openedStore()
  try {
    seedFamily(
      opened.store,
      "shared",
      Array.from({ length: 8 }, (_, i) => ({ n: i })),
    )
    // maxRows reaches row index 2 (delete 3, indexes 0-2); the age cutoff
    // (one day back from now) reaches nothing: the count bound governs.
    const nowMs = BASE_MS + 1.5 * 60_000
    const cuts = applyRetention(opened.store, "opencode", { maxRows: 5, maxAgeDays: 1 }, { nowMs })
    assert.equal(cuts.length, 1)
    assert.equal(cuts[0]!.deleted, 3)
    assert.equal(opened.store.readEntries({ harness: "opencode", family: "shared" }).length, 5)
  } finally {
    cleanup(opened, dir)
  }
})

test("carve-out clamps the boundary before the oldest referenced row", () => {
  const { opened, dir } = openedStore()
  try {
    // Row 1 (0-based) is a plan approval; the maxRows cut would delete it.
    const rows = seedFamily(opened.store, "shared", [
      { n: 0 },
      { type: "plan", result: "APPROVE", n: 1 },
      { n: 2 },
      { n: 3 },
      { n: 4 },
      { n: 5 },
      { n: 6 },
      { n: 7 },
    ])
    const cuts = applyRetention(opened.store, "opencode", { maxRows: 5, maxAgeDays: 0 })
    assert.equal(cuts.length, 1)
    assert.equal(cuts[0]!.clampCursor, rows[1]!.cursor)
    assert.equal(cuts[0]!.rawBoundary, rows[2]!.cursor)
    assert.equal(cuts[0]!.boundary, rows[0]!.cursor)
    assert.equal(cuts[0]!.deleted, 1)
    const kept = opened.store.readEntries({ harness: "opencode", family: "shared" })
    assert.equal(kept.length, 7)
    assert.equal(kept[0]!.seq, 2, "the referenced approval row survives")
  } finally {
    cleanup(opened, dir)
  }
})

/** Builds a `cc-snapshot` entry whose header carries the given fields. */
function ccSnapshotEntry(entries: Record<string, unknown>): Record<string, unknown> {
  return { type: "cc-snapshot", snapshot: { sessionKey: "f", ...entries } }
}
test("a cut above the replay cursor clamps so the un-folded rows survive", () => {
  const { opened, dir } = openedStore()
  try {
    // The snapshot at index 4 folded rows 0-3 (cursor 4): rows 4-7 are the
    // un-folded suffix the next load replays, so the cut must stop before
    // index 4 even though maxRows reaches further.
    const rows = seedFamily(
      opened.store,
      "f",
      [
        { n: 0 },
        { n: 1 },
        { n: 2 },
        { n: 3 },
        ccSnapshotEntry({ replayCursor: 4, state: "{}" }),
        { n: 5 },
        { n: 6 },
        { n: 7 },
      ],
      "claude-code",
    )
    const cuts = applyRetention(opened.store, "claude-code", { maxRows: 3, maxAgeDays: 0 })
    assert.equal(cuts.length, 1)
    assert.equal(cuts[0]!.clampCursor, rows[4]!.cursor)
    assert.equal(cuts[0]!.rawBoundary, rows[4]!.cursor)
    assert.equal(cuts[0]!.boundary, rows[3]!.cursor)
    assert.equal(cuts[0]!.deleted, 4)
    const kept = opened.store.readEntries({ harness: "claude-code", family: "f" })
    assert.deepEqual(
      kept.map((r) => r.seq),
      [5, 6, 7, 8],
    )
  } finally {
    cleanup(opened, dir)
  }
})
test("a cut below the replay cursor deletes the folded prefix normally", () => {
  const { opened, dir } = openedStore()
  try {
    // The same family with a smaller cut: the window holds only rows the
    // snapshot state already folded, so the replay cursor clamps nothing.
    seedFamily(
      opened.store,
      "f",
      [
        { n: 0 },
        { n: 1 },
        { n: 2 },
        { n: 3 },
        ccSnapshotEntry({ replayCursor: 4, state: "{}" }),
        { n: 5 },
        { n: 6 },
        { n: 7 },
      ],
      "claude-code",
    )
    const cuts = applyRetention(opened.store, "claude-code", { maxRows: 5, maxAgeDays: 0 })
    assert.equal(cuts.length, 1)
    assert.equal(cuts[0]!.clampCursor, null)
    assert.equal(cuts[0]!.deleted, 3)
    const kept = opened.store.readEntries({ harness: "claude-code", family: "f" })
    assert.deepEqual(
      kept.map((r) => r.seq),
      [4, 5, 6, 7, 8],
    )
  } finally {
    cleanup(opened, dir)
  }
})
test("an unusable newest snapshot leaves the cut unclamped", () => {
  const { opened, dir } = openedStore()
  try {
    // A snapshot whose header cannot seed the replay-cursor load (cursor 0,
    // a missing state, a non-integer cursor, no header at all) takes the
    // full-family fold, so retention's ordinary lossy cut applies.
    const cases: Array<Record<string, unknown>> = [
      { replayCursor: 0, state: "{}" },
      { replayCursor: 3 },
      { replayCursor: "3", state: "{}" },
      { replayCursor: 3.5, state: "{}" },
      { snapshot: null },
      {},
    ]
    for (const [i, snapshot] of cases.entries()) {
      const family = `snap-${i}`
      seedFamily(
        opened.store,
        family,
        [{ n: 0 }, { n: 1 }, { type: "cc-snapshot", snapshot }, { n: 3 }, { n: 4 }, { n: 5 }],
        "claude-code",
      )
      const cuts = applyRetention(opened.store, "claude-code", { maxRows: 3, maxAgeDays: 0 })
      assert.equal(cuts.length, 1, family)
      assert.equal(cuts[0]!.family, family)
      assert.equal(cuts[0]!.clampCursor, null, family)
      assert.equal(cuts[0]!.deleted, 3, family)
    }
  } finally {
    cleanup(opened, dir)
  }
})
test("an unparseable snapshot payload clamps nothing", () => {
  const { opened, dir } = openedStore()
  try {
    seedFamily(
      opened.store,
      "f",
      [{ n: 0 }, { n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }],
      "claude-code",
    )
    opened.store.withImmediateWrite((tx) => {
      tx.insertEntry({
        harness: "claude-code",
        family: "f",
        ts: new Date(BASE_MS + 6 * 60_000).toISOString(),
        type: "cc-snapshot",
        payload: "{not json",
        prevHash: "",
        hash: "broken",
      })
    })
    const cuts = applyRetention(opened.store, "claude-code", { maxRows: 3, maxAgeDays: 0 })
    assert.equal(cuts.length, 1)
    assert.equal(cuts[0]!.clampCursor, null)
    assert.equal(cuts[0]!.deleted, 4)
  } finally {
    cleanup(opened, dir)
  }
})
test("a snapshot covering every row clamps nothing", () => {
  const { opened, dir } = openedStore()
  try {
    // The newest snapshot folded the whole family (its cursor sits at the
    // last row's sequence), so no row is protected and the cut runs raw.
    seedFamily(
      opened.store,
      "f",
      [
        { n: 0 },
        { n: 1 },
        { n: 2 },
        { n: 3 },
        { n: 4 },
        ccSnapshotEntry({ replayCursor: 6, state: "{}" }),
      ],
      "claude-code",
    )
    const cuts = applyRetention(opened.store, "claude-code", { maxRows: 3, maxAgeDays: 0 })
    assert.equal(cuts.length, 1)
    assert.equal(cuts[0]!.clampCursor, null)
    assert.equal(cuts[0]!.deleted, 3)
  } finally {
    cleanup(opened, dir)
  }
})
test("the replay cursor and the carve-out clamp to whichever protects the older row", () => {
  const { opened, dir } = openedStore()
  try {
    // The snapshot at index 1 folded row 0 only, so row 1 is the oldest
    // protected row; the referenced approval at index 2 would clamp later.
    // The cut takes the older of the two (the replay cursor's row).
    const rows = seedFamily(
      opened.store,
      "f",
      [
        { n: 0 },
        ccSnapshotEntry({ replayCursor: 1, state: "{}" }),
        { type: "plan", result: "APPROVE", n: 2 },
        { n: 3 },
        { n: 4 },
        { n: 5 },
        { n: 6 },
        { n: 7 },
      ],
      "claude-code",
    )
    const cuts = applyRetention(opened.store, "claude-code", { maxRows: 4, maxAgeDays: 0 })
    assert.equal(cuts.length, 1)
    assert.equal(cuts[0]!.clampCursor, rows[1]!.cursor)
    assert.equal(cuts[0]!.boundary, rows[0]!.cursor)
    assert.equal(cuts[0]!.deleted, 1)
  } finally {
    cleanup(opened, dir)
  }
})
test("a cut deletes emit rows in its window instead of halting on them", () => {
  // docstring: the shipped post-commit hook journals one emit row per run,
  // so a family that kept every emit row protected would clamp every cut at
  // its oldest emit row and never shrink (the clamp-halt the retention doc
  // warns about). Emit rows are replay-inert, so the cut deletes them like
  // any other unreferenced row.
  const { opened, dir } = openedStore()
  try {
    seedFamily(opened.store, "shared", [
      { type: "evidence", event: "emit", sessionID: "p1" },
      { type: "evidence", event: "emit", sessionID: "p1" },
      { n: 2 },
      { n: 3 },
      { n: 4 },
    ])
    const cuts = applyRetention(opened.store, "opencode", { maxRows: 3, maxAgeDays: 0 })
    assert.equal(cuts.length, 1, "the cut proceeds past the emit rows")
    assert.equal(cuts[0]!.clampCursor, null, "no emit row clamps the boundary")
    assert.equal(cuts[0]!.deleted, 2)
    const kept = opened.store.readEntries({ harness: "opencode", family: "shared" })
    assert.equal(kept.length, 3)
    assert.equal(
      kept.some((r) => JSON.parse(r.payload).event === "emit"),
      false,
      "the old emit rows are gone",
    )
  } finally {
    cleanup(opened, dir)
  }
})

test("a cut leaves the family's newest emit row in place", () => {
  // docstring: the freshness signal is the newest emit row, and a cut never
  // targets the family's last row, so an emit row sitting at the top of the
  // family survives while it is the clear signal.
  const { opened, dir } = openedStore()
  try {
    const rows = seedFamily(opened.store, "shared", [
      { n: 0 },
      { n: 1 },
      { n: 2 },
      { type: "evidence", event: "emit", sessionID: "p1" },
    ])
    const cuts = applyRetention(opened.store, "opencode", { maxRows: 2, maxAgeDays: 0 })
    assert.equal(cuts.length, 1)
    assert.equal(cuts[0]!.deleted, 2)
    const kept = opened.store.readEntries({ harness: "opencode", family: "shared" })
    assert.deepEqual(
      kept.map((r) => r.cursor),
      [rows[2]!.cursor, rows[3]!.cursor],
    )
    assert.equal(JSON.parse(kept[1]!.payload).event, "emit", "the newest emit row survives the cut")
  } finally {
    cleanup(opened, dir)
  }
})

test("a cited gate row clamps the boundary the same way an approval does", () => {
  const { opened, dir } = openedStore()
  try {
    const rows = seedFamily(opened.store, "shared", [
      { n: 0 },
      { n: 1 },
      { type: "gate", marker: "GATE: PASS tests=1", n: 2 },
      { n: 3 },
      { n: 4 },
      { n: 5 },
      { n: 6 },
      { n: 7 },
    ])
    seedEvidenceCitation(opened.store, "opencode", rows[2]!.hash)
    const cuts = applyRetention(opened.store, "opencode", { maxRows: 5, maxAgeDays: 0 })
    assert.equal(cuts.length, 1)
    assert.equal(cuts[0]!.clampCursor, rows[2]!.cursor)
    assert.equal(cuts[0]!.deleted, 2)
    assert.equal(opened.store.readEntries({ harness: "opencode", family: "shared" }).length, 6)
  } finally {
    cleanup(opened, dir)
  }
})

test("the delete decision re-reads citations inside the cut's write unit", () => {
  const { opened, dir } = openedStore()
  try {
    const rows = seedFamily(opened.store, "shared", [
      { n: 0 },
      { n: 1 },
      { type: "gate", marker: "GATE: PASS tests=1", n: 2 },
      { n: 3 },
      { n: 4 },
      { n: 5 },
      { n: 6 },
      { n: 7 },
    ])
    // The bundle lands "between" the plan-time citation snapshot and the
    // delete: the first evidenceBundles call (the plan) sees no bundles,
    // every later call (the re-read inside the write unit) sees the
    // citing bundle. The delete must honor the in-unit re-read, not the
    // stale snapshot.
    let calls = 0
    const real = opened.store.evidenceBundles.bind(opened.store)
    opened.store.evidenceBundles = ((filter?: Record<string, unknown>) => {
      calls++
      return calls === 1 ? [] : real(filter)
    }) as typeof opened.store.evidenceBundles
    seedEvidenceCitation(opened.store, "opencode", rows[2]!.hash)
    const cuts = applyRetention(opened.store, "opencode", { maxRows: 5, maxAgeDays: 0 })
    assert.equal(calls >= 2, true, "the citations were re-read inside the write unit")
    assert.equal(cuts.length, 1)
    assert.equal(cuts[0]!.deleted, 2, "the in-unit citation clamped the delete")
    assert.equal(cuts[0]!.boundary, rows[1]!.cursor)
    const kept = opened.store.readEntries({ harness: "opencode", family: "shared" })
    assert.equal(kept.length, 6, "the cited gate row survived the cut")
  } finally {
    cleanup(opened, dir)
  }
})

test("a reference that appears inside the write unit on the family's first row cancels the cut", () => {
  const { opened, dir } = openedStore()
  try {
    const rows = seedFamily(opened.store, "shared", [
      { type: "gate", marker: "GATE: PASS tests=1", n: 0 },
      { n: 1 },
      { n: 2 },
      { n: 3 },
      { n: 4 },
      { n: 5 },
      { n: 6 },
      { n: 7 },
    ])
    // Same timing as above, but the in-unit citation names the family's
    // first row: no boundary can go below it, so the cut deletes nothing.
    let calls = 0
    const real = opened.store.evidenceBundles.bind(opened.store)
    opened.store.evidenceBundles = ((filter?: Record<string, unknown>) => {
      calls++
      return calls === 1 ? [] : real(filter)
    }) as typeof opened.store.evidenceBundles
    seedEvidenceCitation(opened.store, "opencode", rows[0]!.hash)
    const cuts = applyRetention(opened.store, "opencode", { maxRows: 5, maxAgeDays: 0 })
    assert.equal(cuts.length, 1)
    assert.equal(cuts[0]!.deleted, 0)
    assert.equal(opened.store.readEntries({ harness: "opencode", family: "shared" }).length, 8)
  } finally {
    cleanup(opened, dir)
  }
})

test("a citation removed between plan and apply deletes through the plan's clamped boundary", () => {
  const { opened, dir } = openedStore()
  try {
    const rows = seedFamily(opened.store, "shared", [
      { n: 0 },
      { n: 1 },
      { type: "gate", marker: "GATE: PASS tests=1", n: 2 },
      { n: 3 },
      { n: 4 },
      { n: 5 },
      { n: 6 },
      { n: 7 },
    ])
    // The bundle is visible at plan time (the first evidenceBundles call)
    // and gone by the in-unit re-read: the clamp relaxes only to the plan's
    // clamped boundary, a conservative under-delete relative to the raw
    // bound (the raw boundary row and the formerly cited gate row survive).
    let calls = 0
    const real = opened.store.evidenceBundles.bind(opened.store)
    opened.store.evidenceBundles = ((filter?: Record<string, unknown>) => {
      calls++
      return calls === 1 ? real(filter) : []
    }) as typeof opened.store.evidenceBundles
    seedEvidenceCitation(opened.store, "opencode", rows[2]!.hash)
    const cuts = applyRetention(opened.store, "opencode", { maxRows: 5, maxAgeDays: 0 })
    assert.equal(cuts.length, 1)
    assert.equal(cuts[0]!.clampCursor, rows[2]!.cursor, "the plan clamped at the citation")
    assert.equal(cuts[0]!.boundary, rows[1]!.cursor, "the apply kept the plan's clamped boundary")
    assert.equal(cuts[0]!.deleted, 2, "the under-delete stops at the clamped boundary")
    const kept = opened.store.readEntries({ harness: "opencode", family: "shared" })
    assert.equal(kept.length, 6)
    assert.equal(kept[0]!.seq, 3, "the formerly cited gate row survived")
  } finally {
    cleanup(opened, dir)
  }
})

/**
 * Wraps a store's `withImmediateWrite` so the write unit's entry read
 * hides one row: the plan still sees the full family, but the write unit
 * no longer does (the stand-in for a concurrent cut deleting the row
 * between the plan and the write).
 * @param real The store's real `withImmediateWrite`.
 * @param hiddenCursor The cursor to hide from the write unit's reads.
 * @returns The wrapped `withImmediateWrite`.
 */
function withHiddenRow<T>(
  real: (fn: (tx: WriteTx) => T) => T,
  hiddenCursor: string,
): (fn: (tx: WriteTx) => T) => T {
  return (fn) =>
    real((tx) =>
      fn(
        new Proxy(tx, {
          get(target, prop, receiver) {
            if (prop === "readEntries") {
              return (filter: Parameters<typeof tx.readEntries>[0]) =>
                target.readEntries(filter).filter((row) => row.cursor !== hiddenCursor)
            }
            return Reflect.get(target, prop, receiver)
          },
        }) as typeof tx,
      ),
    )
}

test("a boundary row that vanishes inside the write unit deletes nothing", () => {
  const { opened, dir } = openedStore()
  try {
    const rows = seedFamily(
      opened.store,
      "shared",
      Array.from({ length: 8 }, (_, i) => ({ n: i })),
    )
    const boundaryCursor = rows[2]!.cursor
    opened.store.withImmediateWrite = withHiddenRow(
      opened.store.withImmediateWrite.bind(opened.store),
      boundaryCursor,
    )
    const cuts = applyRetention(opened.store, "opencode", { maxRows: 5, maxAgeDays: 0 })
    assert.equal(cuts.length, 1)
    assert.equal(cuts[0]!.deleted, 0)
    assert.equal(opened.store.readEntries({ harness: "opencode", family: "shared" }).length, 8)
  } finally {
    cleanup(opened, dir)
  }
})

test("unreferenced rows inside the same window are still deleted around the clamp", () => {
  const { opened, dir } = openedStore()
  try {
    // The approval sits at index 2, the raw window's last row: the first
    // cut deletes the unreferenced prefix before it (rows 0-1) and stops at
    // the clamp; the follow-up cut cannot go below the approval (it is the
    // family's first row), so the rows behind it stay until it is
    // unreferenced. The prefix delete never spares an unreferenced row that
    // sits before the clamp.
    const rows = seedFamily(opened.store, "shared", [
      { n: 0 },
      { n: 1 },
      { type: "plan", result: "APPROVE", n: 2 },
      { n: 3 },
      { n: 4 },
      { n: 5 },
      { n: 6 },
      { n: 7 },
    ])
    const first = applyRetention(opened.store, "opencode", { maxRows: 5, maxAgeDays: 0 })
    assert.equal(first[0]!.deleted, 2)
    assert.equal(first[0]!.clampCursor, rows[2]!.cursor)
    assert.equal(first[0]!.rawBoundary, rows[2]!.cursor)
    let kept = opened.store.readEntries({ harness: "opencode", family: "shared" })
    assert.deepEqual(
      kept.map((r) => r.seq),
      [3, 4, 5, 6, 7, 8],
    )
    // The approval row is now the family's first row: no cut can go below
    // it, and the unreferenced rows behind it stay until it is unreferenced.
    const second = applyRetention(opened.store, "opencode", { maxRows: 5, maxAgeDays: 0 })
    assert.equal(second.length, 0)
    kept = opened.store.readEntries({ harness: "opencode", family: "shared" })
    assert.equal(kept.length, 6)
  } finally {
    cleanup(opened, dir)
  }
})

test("a cut closes the open epoch and stamps trust_root on the oldest survivor", () => {
  const { opened, dir } = openedStore()
  try {
    const journaler = createDbJournaler({
      store: opened.store,
      dbPath: opened.path,
      harness: "opencode",
      trace: false,
      // A cadence the 8 seeded rows never reach, so the epoch stays open.
      tamper: { enabled: true, epochEntries: 512 },
    })
    for (let i = 0; i < 8; i++) journaler.journal({ type: "dispatch", n: i })
    const refs: AnchorRef[] = []
    const cuts = applyRetention(
      opened.store,
      "opencode",
      { maxRows: 5, maxAgeDays: 0 },
      {
        closeEpoch: closeEpochInTx,
        queueRefs: (queued) => refs.push(...(queued as AnchorRef[])),
      },
    )
    assert.equal(cuts.length, 1)
    assert.equal(cuts[0]!.closedEpoch, true)
    assert.equal(refs.length, 1)
    assert.equal(refs[0]!.source, "opencode/shared")
    const kept = opened.store.readEntries({ harness: "opencode", family: "shared" })
    assert.equal(kept.length, 6, "5 data survivors plus the chained epoch-close row")
    assert.equal(kept[0]!.trustRoot, true, "the oldest survivor carries the stamp")
    assert.equal(kept[0]!.prevHash !== "", true, "its prevHash names the deleted predecessor")
    assert.equal(kept[kept.length - 1]!.type, "chain-epoch")
  } finally {
    cleanup(opened, dir)
  }
})

test("a session-end cut closes no epoch when the family has no chain head", () => {
  const { opened, dir } = openedStore()
  try {
    // Raw seeded rows carry no chain head: the injected epoch close finds
    // nothing to close and the cut proceeds without a ref.
    seedFamily(
      opened.store,
      "shared",
      Array.from({ length: 8 }, (_, i) => ({ n: i })),
    )
    const cuts = applyRetention(
      opened.store,
      "opencode",
      { maxRows: 5, maxAgeDays: 0 },
      { closeEpoch: closeEpochInTx },
    )
    assert.equal(cuts.length, 1)
    assert.equal(cuts[0]!.closedEpoch, false, "no chain head: nothing to close")
    assert.equal(cuts[0]!.deleted, 3)
  } finally {
    cleanup(opened, dir)
  }
})

test("a session-end cut closes no epoch when the open epoch is empty", () => {
  const { opened, dir } = openedStore()
  try {
    // Six rows close epochs 0 and 1 exactly, leaving the open epoch with no
    // leaves: the injected epoch close finds nothing to close and the cut
    // proceeds without a ref.
    const journaler = createDbJournaler({
      store: opened.store,
      dbPath: opened.path,
      harness: "opencode",
      trace: false,
      tamper: { enabled: true, epochEntries: 3 },
    })
    for (let i = 0; i < 6; i++) journaler.journal({ type: "dispatch", n: i })
    const cuts = applyRetention(
      opened.store,
      "opencode",
      { maxRows: 3, maxAgeDays: 0 },
      { closeEpoch: closeEpochInTx },
    )
    assert.equal(cuts.length, 1)
    assert.equal(cuts[0]!.closedEpoch, false, "empty open epoch: nothing to close")
    assert.equal(cuts[0]!.deleted, 5)
  } finally {
    cleanup(opened, dir)
  }
})

/**
 * Seeds a two-epoch family whose committed epochs are anchored through the
 * session-state sink, then reopens the epoch with two more rows the way the
 * live sequence does (a session-end anchor, then the next session's
 * appends): the newest committed epoch row ends up mid-family with data
 * rows behind it.
 * @param home The temp turnstile home (the sink's project directory).
 * @param dbPath The database file path.
 * @returns The newest committed chain-epoch row's cursor.
 */
async function seedAnchoredEpochs(home: string, dbPath: string): Promise<string> {
  const opened = openDatabase(dbPath)
  try {
    const journaler = createDbJournaler({
      store: opened.store,
      dbPath,
      harness: "opencode",
      trace: false,
      // A cadence the rows pass twice: two committed chain-epoch rows.
      tamper: { enabled: true, epochEntries: 3 },
    })
    journaler.bindAnchorSinks([
      sessionStateSink({ store: opened.store, harness: "opencode", projectDir: home }),
    ])
    // Six rows close and anchor epochs 0 and 1 exactly; two more rows
    // reopen the epoch after the anchoring.
    for (let i = 0; i < 6; i++) journaler.journal({ type: "dispatch", n: i })
    await journaler.anchorAsync("task-complete")
    for (let i = 6; i < 8; i++) journaler.journal({ type: "dispatch", n: i })
    assert.equal(opened.store.anchorsForVerify().length, 2, "both epochs anchored")
    const rows = opened.store.readEntries({ harness: "opencode", family: "shared" })
    return rows.filter((r) => r.type === "chain-epoch").at(-1)!.cursor
  } finally {
    closeDatabase(opened)
  }
}

test("a CLI cut clamps below the family's newest committed chain-epoch row and verify folds ok", async () => {
  const home = scratch()
  const configPath = path.join(home, "turnstile.json")
  writeFileSync(
    configPath,
    JSON.stringify({ journal: { retention: { maxRows: 2, maxAgeDays: 0 } } }),
  )
  const dbPath = path.join(home, "turnstile.db")
  const newestEpoch = await seedAnchoredEpochs(home, dbPath)
  try {
    // maxRows=2 on the 10-row family targets the newest chain-epoch row:
    // the CLI cut (no epoch closer, no ref anchor) must clamp below it
    // instead of expiring the row whose ref the anchors vouch for.
    const cut = runRetentionCli(home, configPath, ["--json"])
    assert.equal(cut.status, 0, `stderr: ${cut.stderr}`)
    const doc = JSON.parse(cut.stdout) as { data: { families: Array<Record<string, unknown>> } }
    assert.equal(doc.data.families.length, 1)
    assert.equal(doc.data.families[0]!.clamp, newestEpoch, "the clamp sits at the epoch row")
    const reopened = openDatabase(dbPath)
    try {
      const report = await verifyJournalChain({
        store: reopened.store,
        sinks: [sessionStateSink({ store: reopened.store, harness: "opencode", projectDir: home })],
      })
      assert.equal(report.ok, true, `absent: ${report.absentAnchored.join("; ")}`)
      const kept = reopened.store.readEntries({ harness: "opencode", family: "shared" })
      assert.equal(kept[0]!.cursor, newestEpoch, "the newest epoch row survived the cut")
    } finally {
      closeDatabase(reopened)
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("0/0 defaults are a no-op (unbounded)", () => {
  const { opened, dir } = openedStore()
  try {
    seedFamily(
      opened.store,
      "shared",
      Array.from({ length: 8 }, (_, i) => ({ n: i })),
    )
    assert.deepEqual(applyRetention(opened.store, "opencode", { maxRows: 0, maxAgeDays: 0 }), [])
    assert.deepEqual(planRetention(opened.store, "opencode", { maxRows: 0, maxAgeDays: 0 }), [])
    assert.equal(opened.store.readEntries({ harness: "opencode", family: "shared" }).length, 8)
  } finally {
    cleanup(opened, dir)
  }
})

test("a cut that would empty the family stops at the survivor guard", () => {
  const { opened, dir } = openedStore()
  try {
    seedFamily(
      opened.store,
      "shared",
      Array.from({ length: 3 }, (_, i) => ({ n: i })),
      "opencode",
      86_400_000,
    )
    // Every row is older than the cutoff; the cut must still leave one
    // survivor to stamp.
    const nowMs = BASE_MS + 5 * 86_400_000
    const cuts = applyRetention(opened.store, "opencode", { maxRows: 0, maxAgeDays: 1 }, { nowMs })
    assert.equal(cuts.length, 1)
    assert.equal(cuts[0]!.deleted, 2)
    assert.equal(opened.store.readEntries({ harness: "opencode", family: "shared" }).length, 1)
  } finally {
    cleanup(opened, dir)
  }
})

test("planRetention reports the clamp positions without deleting", () => {
  const { opened, dir } = openedStore()
  try {
    const rows = seedFamily(opened.store, "shared", [
      { n: 0 },
      { type: "plan", result: "APPROVE", n: 1 },
      { n: 2 },
      { n: 3 },
      { n: 4 },
      { n: 5 },
      { n: 6 },
      { n: 7 },
    ])
    const plans = planRetention(opened.store, "opencode", { maxRows: 5, maxAgeDays: 0 })
    assert.equal(plans.length, 1)
    assert.equal(plans[0]!.deleted, 0, "a plan deletes nothing")
    assert.equal(plans[0]!.wouldDelete, 1)
    assert.equal(plans[0]!.clampCursor, rows[1]!.cursor)
    assert.equal(opened.store.readEntries({ harness: "opencode", family: "shared" }).length, 8)
  } finally {
    cleanup(opened, dir)
  }
})

test("planRetention skips other harnesses' families and families too small to cut", () => {
  const { opened, dir } = openedStore()
  try {
    // One opencode family too small to cut (a cut must leave a survivor)
    // and one claude-code family the scoped run must skip.
    seedFamily(opened.store, "shared", [{ n: 0 }])
    seedFamily(
      opened.store,
      "shared",
      Array.from({ length: 8 }, (_, i) => ({ n: i })),
      "claude-code",
    )
    assert.deepEqual(planRetention(opened.store, "opencode", { maxRows: 5, maxAgeDays: 0 }), [])
  } finally {
    cleanup(opened, dir)
  }
})

test("a family both bounds fail to cut plans nothing", () => {
  const { opened, dir } = openedStore()
  try {
    // Three fresh rows: the count bound does not bite (3 <= 5) and the age
    // bound finds nothing expired, so the family plans no cut.
    seedFamily(
      opened.store,
      "shared",
      Array.from({ length: 3 }, (_, i) => ({ n: i })),
    )
    const nowMs = BASE_MS + 60_000
    assert.deepEqual(
      planRetention(opened.store, "opencode", { maxRows: 5, maxAgeDays: 1 }, { nowMs }),
      [],
    )
    assert.equal(opened.store.readEntries({ harness: "opencode", family: "shared" }).length, 3)
  } finally {
    cleanup(opened, dir)
  }
})

test("evidence bundles with malformed documents cite nothing", () => {
  const { opened, dir } = openedStore()
  try {
    opened.store.recordEvidence({
      harness: "opencode",
      sessionID: "p1",
      bundleID: "b1",
      createdAt: "t",
      recordedAt: null,
      doc: "not json",
    })
    opened.store.recordEvidence({
      harness: "opencode",
      sessionID: "p1",
      bundleID: "b2",
      createdAt: "t",
      recordedAt: null,
      doc: canonicalJson("a bare string"),
    })
    opened.store.recordEvidence({
      harness: "opencode",
      sessionID: "p1",
      bundleID: "b3",
      createdAt: "t",
      recordedAt: null,
      doc: canonicalJson({ journal: {} }),
    })
    opened.store.recordEvidence({
      harness: "opencode",
      sessionID: "p1",
      bundleID: "b4",
      createdAt: "t",
      recordedAt: null,
      doc: canonicalJson({ journal: { head: "sha256:nothex" } }),
    })
    seedFamily(
      opened.store,
      "shared",
      Array.from({ length: 8 }, (_, i) => ({ n: i })),
    )
    // No citation resolves, so the unclamped maxRows cut applies.
    const cuts = applyRetention(opened.store, "opencode", { maxRows: 5, maxAgeDays: 0 })
    assert.equal(cuts.length, 1)
    assert.equal(cuts[0]!.clampCursor, null)
    assert.equal(cuts[0]!.deleted, 3)
  } finally {
    cleanup(opened, dir)
  }
})

/** A recording anchor sink that vouches for nothing. */
function recordingSink(): { sink: AnchorSink; refs: AnchorRef[] } {
  const refs: AnchorRef[] = []
  return {
    refs,
    sink: {
      id: "test-sink",
      trustDomain: "host",
      publish(ref: AnchorRef): void {
        refs.push(ref)
      },
      verify() {
        return { status: "missing" as const, detail: "absent" }
      },
    },
  }
}

/** Builds a hooks-core context with retention bounds configured.
 *  @param home The turnstile home.
 *  @param retention The journal.retention override.
 *  @returns The context. */
function coreWith(
  home: string,
  retention: { maxRows: number; maxAgeDays: number },
): TurnstileContext {
  return createHooksCore({
    env: isolatedEnv(home),
    config: {
      home,
      alwaysEnforce: true,
      journal: { retention },
      tamperEvidence: {
        enabled: true,
        anchor: "session-state",
        epochEntries: 512,
        verifyOnSessionEnd: false,
      },
    },
  })
}

test("session-end wiring runs retention before the anchorAsync fan-out", async () => {
  const home = tmpDir()
  const ctx = coreWith(home, { maxRows: 3, maxAgeDays: 0 })
  const { sink, refs } = recordingSink()
  ctx.journaler.bindAnchorSinks([sink])
  // Five shared-family rows leave three to cut; the cut's epoch close must
  // join the fan-out the following anchor publishes.
  for (let i = 0; i < 5; i++) ctx.journaler.journal({ type: "dispatch", n: i })
  const handlers = createEventHandlers(ctx)
  await handlers["session.idle"]!({ sessionID: "p1" })
  await waitUntil(() => refs.length > 0)
  // The published ref is the retention cut's epoch close (the fan-out had
  // no other pending refs: every append stayed inside the open epoch).
  assert.equal(refs.length, 1)
  assert.equal(refs[0]!.source, "opencode/shared")
  const kept = ctx.journaler.store.readEntries({ harness: "opencode", family: "shared" })
  assert.ok(kept.length <= 4, `retention cut the family (kept ${kept.length})`)
  assert.equal(kept[0]!.trustRoot, true)
  fs.rmSync(home, { recursive: true, force: true })
})

test("a retention failure at session end journals and never throws", async () => {
  const home = tmpDir()
  const ctx = coreWith(home, { maxRows: 3, maxAgeDays: 0 })
  // A store whose readEntries throws simulates a port failure mid-cut; the
  // wiring journals one error row and the session-end sequence completes.
  const original = ctx.journaler.store.readEntries.bind(ctx.journaler.store)
  ctx.journaler.store.readEntries = (filter) => {
    if (filter !== undefined && filter.family !== undefined) throw new Error("boom")
    return original(filter)
  }
  ctx.journaler.journal({ type: "dispatch", n: 0 })
  const handlers = createEventHandlers(ctx)
  await handlers["session.idle"]!({ sessionID: "p1" })
  const errors = ctx.journaler.store
    .readEntries({})
    .map((r) => JSON.parse(r.payload) as Record<string, unknown>)
    .filter((e) => e.type === "error")
  assert.ok(errors.some((e) => String(e.error).startsWith("retention:")))
  fs.rmSync(home, { recursive: true, force: true })
})

/** The session-end config-row prune deletes user-scope rows carrying a
 *  retired file-journal key, silently: no error row, other rows survive. */
test("session-end prune deletes stale config rows and journals nothing on success", async () => {
  const home = tmpDir()
  const ctx = coreWith(home, { maxRows: 0, maxAgeDays: 0 })
  const store = ctx.journaler.store
  store.putConfigRow({
    scope: "user",
    key: "journalPerSession",
    value: "false",
    layer: "migrated",
    updatedAt: "t1",
  })
  store.putConfigRow({
    scope: "user",
    key: "journalRotateEveryEntries",
    value: "512",
    layer: "migrated",
    updatedAt: "t2",
  })
  store.putConfigRow({
    scope: "user",
    key: "maxReviewerRounds",
    value: "2",
    layer: "db",
    updatedAt: "t3",
  })
  const handlers = createEventHandlers(ctx)
  await handlers["session.idle"]!({ sessionID: "p1" })
  assert.deepEqual(
    store.configRows("user").map((r) => r.key),
    ["maxReviewerRounds"],
    "only the retired keys' rows are gone",
  )
  const errors = store
    .readEntries({})
    .map((r) => JSON.parse(r.payload) as Record<string, unknown>)
    .filter((e) => e.type === "error")
  assert.deepEqual(errors, [], "a successful prune journals nothing")
  fs.rmSync(home, { recursive: true, force: true })
})

/** A prune port failure at session end journals exactly one `config-prune:`
 *  error row and never blocks the sequence: the retention step still runs. */
test("a config-prune failure at session end journals once and never throws", async () => {
  const home = tmpDir()
  const ctx = coreWith(home, { maxRows: 3, maxAgeDays: 0 })
  // A store whose configRows throws simulates a port failure mid-prune; the
  // wiring journals one error row and the retention step still completes.
  ctx.journaler.store.configRows = () => {
    throw new Error("prune boom")
  }
  for (let i = 0; i < 5; i++) ctx.journaler.journal({ type: "dispatch", n: i })
  const handlers = createEventHandlers(ctx)
  await handlers["session.idle"]!({ sessionID: "p1" })
  const errors = ctx.journaler.store
    .readEntries({})
    .map((r) => JSON.parse(r.payload) as Record<string, unknown>)
    .filter((e) => e.type === "error")
  const pruneErrors = errors.filter((e) => String(e.error).startsWith("config-prune:"))
  assert.equal(pruneErrors.length, 1, "exactly one config-prune error row")
  assert.match(String(pruneErrors[0]!.error), /prune boom/)
  // The retention step still ran after the failed prune: five shared-family
  // rows with maxRows 3 leave at most four survivors after the cut.
  const kept = ctx.journaler.store.readEntries({ harness: "opencode", family: "shared" })
  assert.ok(kept.length <= 4, `retention cut the family (kept ${kept.length})`)
  fs.rmSync(home, { recursive: true, force: true })
})

/** The session-end config-row prune silences the removed-key warning end to
 *  end: a config build over a database holding a stale `journalPerSession`
 *  row warns, the session end prunes the row, and a second build is clean. */
test("session-end prune stops the removed-key warning for a stale config row", async () => {
  const home = tmpDir()
  const ctx = coreWith(home, { maxRows: 0, maxAgeDays: 0 })
  const store = ctx.journaler.store
  store.putConfigRow({
    scope: "user",
    key: "journalPerSession",
    value: "false",
    layer: "migrated",
    updatedAt: "t1",
  })
  const env = isolatedEnv(home)
  const first = loadConfig(env, undefined, home, store)
  assert.ok(
    first.warnings.some((w) => w.includes('"journalPerSession" removed')),
    "the first build warns about the removed key",
  )
  const handlers = createEventHandlers(ctx)
  await handlers["session.idle"]!({ sessionID: "p1" })
  const second = loadConfig(env, undefined, home, store)
  assert.equal(
    second.warnings.filter((w) => w.includes("removed")).length,
    0,
    "the pruned row no longer warns",
  )
  fs.rmSync(home, { recursive: true, force: true })
})

/**
 * Seeds a temp home's database with a family of rows through the port.
 * @param home The temp turnstile home.
 * @param count The row count.
 * @returns The seeded rows.
 */
function seedHomeFamily(home: string, count: number): EntryRow[] {
  const opened = openDatabase(path.join(home, "turnstile.db"))
  try {
    return seedFamily(
      opened.store,
      "shared",
      Array.from({ length: count }, (_, i) => ({ n: i })),
    )
  } finally {
    closeDatabase(opened)
  }
}

/**
 * Runs the CLI's retention subcommand against a temp home.
 * @param home The temp turnstile home.
 * @param configPath The config file path (TURNSTILE_CONFIG), or undefined.
 * @param args Arguments after the `retention` subcommand.
 * @returns The spawn result with stdout/stderr coerced to string.
 */
function runRetentionCli(home: string, configPath: string | undefined, args: string[]) {
  return spawnSync(process.execPath, [cli, "retention", ...args], {
    env: {
      ...process.env,
      TURNSTILE_HOME: home,
      ...(configPath !== undefined ? { TURNSTILE_CONFIG: configPath } : {}),
    },
    encoding: "utf8",
  })
}

test("retention CLI applies the configured cuts; --dry-run reports without deleting", () => {
  const home = scratch()
  const configPath = path.join(home, "turnstile.json")
  writeFileSync(
    configPath,
    JSON.stringify({ journal: { retention: { maxRows: 5, maxAgeDays: 0 } } }),
  )
  try {
    seedHomeFamily(home, 8)
    const dry = runRetentionCli(home, configPath, ["--dry-run", "--json"])
    assert.equal(dry.status, 0, `stderr: ${dry.stderr}`)
    const dryDoc = JSON.parse(dry.stdout) as {
      data: { dryRun: boolean; families: Array<Record<string, unknown>> }
    }
    assert.equal(dryDoc.data.dryRun, true)
    assert.equal(dryDoc.data.families.length, 1)
    assert.equal(dryDoc.data.families[0]!.wouldDelete, 3)
    assert.equal(dryDoc.data.families[0]!.deleted, 0)
    const openedDry = openDatabase(path.join(home, "turnstile.db"))
    try {
      assert.equal(
        openedDry.store.readEntries({ harness: "opencode", family: "shared" }).length,
        8,
        "the dry run deleted nothing",
      )
    } finally {
      closeDatabase(openedDry)
    }
    const applied = runRetentionCli(home, configPath, ["--json"])
    assert.equal(applied.status, 0, `stderr: ${applied.stderr}`)
    const doc = JSON.parse(applied.stdout) as {
      data: { dryRun: boolean; families: Array<Record<string, unknown>> }
    }
    assert.equal(doc.data.dryRun, false)
    assert.equal(doc.data.families[0]!.deleted, 3)
    const opened = openDatabase(path.join(home, "turnstile.db"))
    try {
      const kept = opened.store.readEntries({ harness: "opencode", family: "shared" })
      assert.equal(kept.length, 5)
      assert.equal(kept[0]!.trustRoot, true)
    } finally {
      closeDatabase(opened)
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("retention CLI prints a per-family summary without --json and honors --harness", () => {
  const home = scratch()
  const configPath = path.join(home, "turnstile.json")
  writeFileSync(
    configPath,
    JSON.stringify({ journal: { retention: { maxRows: 5, maxAgeDays: 0 } } }),
  )
  try {
    const opened = openDatabase(path.join(home, "turnstile.db"))
    try {
      seedFamily(
        opened.store,
        "shared",
        Array.from({ length: 8 }, (_, i) => ({ n: i })),
      )
      seedFamily(
        opened.store,
        "shared",
        Array.from({ length: 8 }, (_, i) => ({ n: i })),
        "claude-code",
      )
    } finally {
      closeDatabase(opened)
    }
    const scoped = runRetentionCli(home, configPath, ["--harness", "claude-code"])
    assert.equal(scoped.status, 0, `stderr: ${scoped.stderr}`)
    assert.match(scoped.stdout, /claude-code\/shared: deleted 3 of 8 rows/)
    assert.doesNotMatch(scoped.stdout, /opencode\/shared: deleted/)
    const openedAfter = openDatabase(path.join(home, "turnstile.db"))
    try {
      assert.equal(
        openedAfter.store.readEntries({ harness: "opencode", family: "shared" }).length,
        8,
        "the unscoped harness is untouched",
      )
    } finally {
      closeDatabase(openedAfter)
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("retention CLI text reports the delete count and the clamp on both paths", () => {
  const home = scratch()
  const configPath = path.join(home, "turnstile.json")
  writeFileSync(
    configPath,
    JSON.stringify({ journal: { retention: { maxRows: 5, maxAgeDays: 0 } } }),
  )
  try {
    const opened = openDatabase(path.join(home, "turnstile.db"))
    try {
      // The shared family's cut clamps at the approval (would delete 1 of
      // 8); the sessions family cuts unclamped (would delete 3 of 8).
      seedFamily(opened.store, "shared", [
        { n: 0 },
        { type: "plan", result: "APPROVE", n: 1 },
        { n: 2 },
        { n: 3 },
        { n: 4 },
        { n: 5 },
        { n: 6 },
        { n: 7 },
      ])
      seedFamily(
        opened.store,
        "sessions",
        Array.from({ length: 8 }, (_, i) => ({ n: i })),
      )
    } finally {
      closeDatabase(opened)
    }
    const dry = runRetentionCli(home, configPath, ["--dry-run"])
    assert.equal(dry.status, 0, `stderr: ${dry.stderr}`)
    assert.match(dry.stdout, /opencode\/shared: would delete 1 of 8 rows/)
    assert.match(dry.stdout, /clamp at e:2/)
    assert.match(dry.stdout, /opencode\/sessions: would delete 3 of 8 rows/)
    assert.match(dry.stdout, /no clamp/)
    assert.doesNotMatch(dry.stdout, /would delete 0 of/)
    const applied = runRetentionCli(home, configPath, [])
    assert.equal(applied.status, 0, `stderr: ${applied.stderr}`)
    assert.match(applied.stdout, /opencode\/shared: deleted 1 of 8 rows/)
    assert.match(applied.stdout, /clamp at e:2/)
    assert.match(applied.stdout, /opencode\/sessions: deleted 3 of 8 rows/)
    assert.match(applied.stdout, /no clamp/)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("retention CLI --dry-run --json reports each family of a harness exactly once", () => {
  const home = scratch()
  const configPath = path.join(home, "turnstile.json")
  writeFileSync(
    configPath,
    JSON.stringify({ journal: { retention: { maxRows: 5, maxAgeDays: 0 } } }),
  )
  try {
    const opened = openDatabase(path.join(home, "turnstile.db"))
    try {
      // Two families in the same harness: the harness must be planned once,
      // so each family appears exactly once in the report.
      seedFamily(
        opened.store,
        "shared",
        Array.from({ length: 8 }, (_, i) => ({ n: i })),
      )
      seedFamily(
        opened.store,
        "sessions",
        Array.from({ length: 8 }, (_, i) => ({ n: i })),
      )
    } finally {
      closeDatabase(opened)
    }
    const r = runRetentionCli(home, configPath, ["--dry-run", "--json"])
    assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    const doc = JSON.parse(r.stdout) as {
      data: { families: Array<Record<string, unknown>> }
    }
    const families = doc.data.families.map((f) => String(f.family)).sort()
    assert.deepEqual(families, ["sessions", "shared"])
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("retention CLI rejects an unknown --harness with the known list (exit 2)", () => {
  const home = scratch()
  const configPath = path.join(home, "turnstile.json")
  writeFileSync(
    configPath,
    JSON.stringify({ journal: { retention: { maxRows: 5, maxAgeDays: 0 } } }),
  )
  try {
    seedHomeFamily(home, 8)
    const r = runRetentionCli(home, configPath, ["--harness", "typo"])
    assert.equal(r.status, 2)
    assert.match(r.stderr, /unknown harness "typo"/)
    assert.match(r.stderr, /opencode/)
    const opened = openDatabase(path.join(home, "turnstile.db"))
    try {
      assert.equal(
        opened.store.readEntries({ harness: "opencode", family: "shared" }).length,
        8,
        "the rejected run deleted nothing",
      )
    } finally {
      closeDatabase(opened)
    }
    // The JSON mode rejects through the error envelope, and a database
    // with no families names the empty known list.
    const json = runRetentionCli(home, configPath, ["--harness", "typo", "--json"])
    assert.equal(json.status, 2)
    const envelope = JSON.parse(json.stdout) as { error: { code: string; message: string } }
    assert.equal(envelope.error.code, "usage")
    assert.match(envelope.error.message, /unknown harness "typo"/)
    const empty = scratch()
    try {
      const emptyRun = runRetentionCli(empty, undefined, ["--harness", "opencode"])
      assert.equal(emptyRun.status, 2)
      assert.match(emptyRun.stderr, /known harnesses: none/)
    } finally {
      fs.rmSync(empty, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("retention reports an unusable journal database as exit 1 with the command prefix", () => {
  const home = scratch()
  const configPath = path.join(home, "turnstile.json")
  writeFileSync(
    configPath,
    JSON.stringify({ journal: { retention: { maxRows: 5, maxAgeDays: 0 } } }),
  )
  try {
    seedHomeFamily(home, 8)
    // The mangled entries table trips the shape guard at open: the run must
    // report `<command>: <message>` exit 1 instead of an unhandled
    // rejection, and JSON mode must emit the internal error envelope. The
    // mid-run failure catch branch in bin/cli.mjs is not exercised here: a
    // read on a well-shaped table cannot be made to throw by schema surgery,
    // and no external simulation of a post-open port failure exists.
    crippleEntriesTable(path.join(home, "turnstile.db"))
    const text = runRetentionCli(home, configPath, [])
    assert.equal(text.status, 1, `stdout: ${text.stdout}`)
    assert.match(text.stderr, /^retention: /)
    const json = runRetentionCli(home, configPath, ["--json"])
    assert.equal(json.status, 1)
    const envelope = JSON.parse(json.stdout) as { error: { code: string; message: string } }
    assert.equal(envelope.error.code, "internal")
    assert.match(envelope.error.message, /stamp and the tables disagree/)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("retention CLI rejects an unknown flag with the usage note (exit 2)", () => {
  const home = scratch()
  try {
    const r = runRetentionCli(home, undefined, ["--bogus"])
    assert.equal(r.status, 2)
    assert.match(r.stderr, /unknown argument/)
    assert.equal(fs.existsSync(path.join(home, "turnstile.db")), false)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
