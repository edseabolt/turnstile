/**
 * @fileoverview Tests for the evidence writer over the storage port
 * (`src/journal/evidence-store.ts`): the content addressing (the bundle ID
 * is the truncated sha256 of the canonical document, the migration's
 * convention), the same-bundle re-record no-op, the record-and-stamp
 * composition (the insert and the record stamp inside one serialized write
 * unit, rolled back together), and the two-connection concurrent record (a
 * held write lock delays the second connection's record, which then lands
 * collision-free on the primary key).
 */

import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import { canonicalJson, sha256Hex16 } from "../../src/journal/chain.ts"
import { closeDatabase, openDatabase } from "../../src/journal/db.ts"
import type { OpenedDatabase } from "../../src/journal/db.ts"
import { evidenceBundleRow, recordEvidence } from "../../src/journal/evidence-store.ts"
import type { JournalStore, WriteTx } from "../../src/journal/store.ts"

/** Busy timeout for the two-connection interleave: short enough to fail
 * fast, long enough for the loser's wait to be scheduled deterministically. */
const BUSY_MS = 50

/** A bundle document with a pinned generation time. */
const DOC = { schema: "turnstile-evidence/v1", generatedAt: "2026-01-01T00:00:00.000Z" }

/** Creates an isolated temp directory for one test's database file. */
function scratch(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-evidence-store-test-"))
}

/** Opens a database in a fresh temp dir and returns it with its dir. */
function openedStore(): { opened: OpenedDatabase; dir: string } {
  const dir = scratch()
  return { opened: openDatabase(path.join(dir, "t.db"), { busyTimeoutMs: BUSY_MS }), dir }
}

/** Cleans up one test's opened database and temp dir. */
function cleanup(opened: OpenedDatabase, dir: string): void {
  closeDatabase(opened)
  fs.rmSync(dir, { recursive: true, force: true })
}

test("recordEvidence content-addresses the bundle and a re-record is a no-op", () => {
  const { opened, dir } = openedStore()
  try {
    const row = recordEvidence(opened.store, "opencode", "s1", DOC)
    assert.equal(row.bundleID, sha256Hex16(canonicalJson(DOC)))
    assert.equal(row.createdAt, "2026-01-01T00:00:00.000Z")
    assert.equal(row.recordedAt, null)
    const bundles = opened.store.evidenceBundles()
    assert.equal(bundles.length, 1)
    assert.equal(bundles[0]?.bundleID, row.bundleID)
    assert.equal(bundles[0]?.doc, canonicalJson(DOC))
    // The same content under a fresh object maps to the same bundle ID: the
    // re-record is a no-op and the first row's document is preserved.
    recordEvidence(opened.store, "opencode", "s1", { ...DOC })
    assert.equal(opened.store.evidenceBundles().length, 1)
    // A different document is a second row; the filters key on the row.
    recordEvidence(opened.store, "opencode", "s1", { ...DOC, n: 1 })
    recordEvidence(opened.store, "claude-code", "s1", { ...DOC, n: 2 })
    assert.equal(opened.store.evidenceBundles({ harness: "opencode" }).length, 2)
    assert.equal(opened.store.evidenceBundles({ sessionID: "s1" }).length, 3)
    assert.equal(opened.store.evidenceBundles({ harness: "claude-code" }).length, 1)
  } finally {
    cleanup(opened, dir)
  }
})

test("evidenceBundleRow falls back to the current time without a generatedAt", () => {
  const row = evidenceBundleRow("opencode", "s1", { plan: "approved" }, null)
  assert.match(row.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
  assert.equal(row.bundleID, sha256Hex16(canonicalJson({ plan: "approved" })))
})

test("recordEvidence stamps inside one serialized write unit when given a time", () => {
  const { opened, dir } = openedStore()
  try {
    let units = 0
    const store: JournalStore = {
      ...opened.store,
      withImmediateWrite: <T>(fn: (tx: WriteTx) => T): T => {
        units += 1
        return opened.store.withImmediateWrite(fn)
      },
    }
    const row = recordEvidence(store, "opencode", "s1", DOC, "2026-01-02T00:00:00.000Z")
    assert.equal(units, 1, "the insert and the record stamp share one write unit")
    const bundles = opened.store.evidenceBundles()
    assert.equal(bundles.length, 1)
    assert.equal(bundles[0]?.recordedAt, "2026-01-02T00:00:00.000Z")
    assert.equal(bundles[0]?.bundleID, row.bundleID)
    // Re-recording an already-recorded bundle re-stamps the existing row
    // instead of adding a second one.
    recordEvidence(store, "opencode", "s1", DOC, "2026-01-03T00:00:00.000Z")
    const after = opened.store.evidenceBundles()
    assert.equal(after.length, 1)
    assert.equal(after[0]?.recordedAt, "2026-01-03T00:00:00.000Z")
    assert.equal(after[0]?.doc, canonicalJson(DOC))
  } finally {
    cleanup(opened, dir)
  }
})

test("a failed record stamp rolls the insert back with it", () => {
  const { opened, dir } = openedStore()
  try {
    const store: JournalStore = {
      ...opened.store,
      withImmediateWrite: <T>(fn: (tx: WriteTx) => T): T =>
        opened.store.withImmediateWrite((tx) =>
          fn({
            ...tx,
            markEvidenceRecorded: () => {
              throw new Error("stamp failed")
            },
          }),
        ),
    }
    assert.throws(() => recordEvidence(store, "opencode", "s1", DOC, "2026-01-02T00:00:00.000Z"))
    assert.equal(opened.store.evidenceBundles().length, 0, "the insert rolled back")
  } finally {
    cleanup(opened, dir)
  }
})

test("a contended record never interleaves: it fails loudly on expiry and lands collision-free after release", () => {
  const dir = scratch()
  const file = path.join(dir, "t.db")
  const a = openDatabase(file, { busyTimeoutMs: BUSY_MS })
  const b = openDatabase(file, { busyTimeoutMs: BUSY_MS })
  try {
    // A records the bundle first; B's record of the same bundle then runs to
    // its busy wait inside A's held write unit and times out there (the
    // serialized write refuses a second writer, it never interleaves).
    recordEvidence(a.store, "opencode", "s1", DOC, "2026-01-02T00:00:00.000Z")
    a.store.withImmediateWrite(() => {
      assert.throws(
        () => recordEvidence(b.store, "opencode", "s1", DOC, "2026-01-03T00:00:00.000Z"),
        /locked/,
      )
    })
    // After release, B's retry lands on the primary key: the row is not
    // duplicated and the recorded document is never clobbered.
    recordEvidence(b.store, "opencode", "s1", DOC, "2026-01-03T00:00:00.000Z")
    const bundles = a.store.evidenceBundles()
    assert.equal(bundles.length, 1)
    assert.equal(bundles[0]?.doc, canonicalJson(DOC))
    assert.equal(bundles[0]?.recordedAt, "2026-01-03T00:00:00.000Z")
    // Different bundles recorded from both connections coexist.
    recordEvidence(a.store, "opencode", "s1", { ...DOC, n: 1 }, "2026-01-05T00:00:00.000Z")
    recordEvidence(b.store, "opencode", "s1", { ...DOC, n: 2 }, "2026-01-06T00:00:00.000Z")
    assert.equal(a.store.evidenceBundles().length, 3)
  } finally {
    closeDatabase(a)
    closeDatabase(b)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
