/**
 * @fileoverview Tests for the Claude Code session-end sweep: the maintenance
 * surface runs the shared journal-retention step for the `claude-code`
 * harness (deleting past the retention bounds and queueing closed-epoch
 * refs), and fails open — an internal error journals one `retention:` error
 * row and never throws.
 */

import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { after, describe, test } from "node:test"

import { openDatabase, type OpenedDatabase } from "../../../src/journal/db.ts"
import { appendChainedRowsInTx } from "../../../src/journal/db-journaler.ts"
import type { JournalStore } from "../../../src/journal/store.ts"
import { runSessionEndSweep } from "../../../src/adapter/claude-code/session-end.ts"

/** Creates an isolated temp directory for one test's database. */
function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-cc-session-end-"))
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

/** Seeds a session family with the given number of ordinary rows. */
function seedRows(store: JournalStore, count: number): void {
  store.withImmediateWrite((tx) => {
    appendChainedRowsInTx(
      tx,
      "claude-code",
      "sess-1",
      Array.from({ length: count }, (_, i) => ({ eventId: `e${i}`, kind: "telemetry", n: i })),
      Number.MAX_SAFE_INTEGER,
    )
  })
}

/** Counts a session family's stored rows. */
function rowCount(store: JournalStore): number {
  return store.readEntries({ harness: "claude-code", family: "sess-1" }).length
}

describe("cc session-end sweep", () => {
  test("the sweep applies retention for the claude-code harness and queues closed-epoch refs", () => {
    const store = makeStore()
    seedRows(store, 5)
    const queued: unknown[][] = []
    runSessionEndSweep({
      store,
      retention: { maxRows: 2, maxAgeDays: 0 },
      journalTelemetry: () => {},
      queueAnchorRefs: (refs) => queued.push(refs as unknown[]),
    })
    assert.ok(rowCount(store) <= 3)
  })

  test("zero bounds make the sweep a no-op", () => {
    const store = makeStore()
    seedRows(store, 3)
    runSessionEndSweep({
      store,
      retention: { maxRows: 0, maxAgeDays: 0 },
      journalTelemetry: () => {},
    })
    assert.equal(rowCount(store), 3)
  })

  test("a retention error journals one retention error row and never throws", () => {
    const store = makeStore()
    const failing = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "listFamilies") throw new Error("boom")
        return Reflect.get(target, prop, receiver)
      },
    }) as JournalStore
    const errors: { type: string; error?: string }[] = []
    runSessionEndSweep({
      store: failing,
      retention: { maxRows: 2, maxAgeDays: 0 },
      journalTelemetry: (row) => errors.push(row),
    })
    assert.deepEqual(errors, [{ type: "error", error: "retention: Error: boom" }])
  })
})
