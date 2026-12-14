/**
 * @fileoverview Evidence-freshness check tests: `evidenceStaleFor` reports
 * stale only while the bucket carries an `evidenceDirtyAt` stamp no journaled
 * `event:"emit"` evidence row postdates, self-clears on a found emit, skips
 * non-emit evidence rows and unusable `ts` shapes, and takes the newest emit
 * when several exist. A fresh bucket (0) never reads the journal.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { evidenceStaleFor } from "../../src/hooks/evidence-freshness.ts"
import { createHooksCore } from "../../src/hooks/hooks-core.ts"
import type { GateState } from "../../src/util/types.ts"
import type { Journaler, JournalEntry } from "../../src/journal/journal.ts"
import type { JournalStore } from "../../src/journal/store.ts"
import { newState } from "../../src/state/state.ts"
import { isolatedEnv, seedJournal, stubStore, testJournaler, tmpDir } from "../support/helpers.ts"

/**
 * A journaler whose store returns the given parsed entries for any session
 * read: the payload-shape branches (non-string `ts`, unparseable `ts`,
 * non-emit events) need crafted rows the chained journaler cannot write.
 * @param entries The entries the read returns.
 * @returns The journaler-shaped fake.
 */
function journalerReading(entries: JournalEntry[]): Journaler {
  const store = {
    ...stubStore(),
    readEntries: () =>
      entries.map((payload) => ({
        payload: JSON.stringify(payload),
      })),
  } as unknown as JournalStore
  return { store, harness: "opencode" } as unknown as Journaler
}

test("a fresh bucket reports not stale and never reads the journal", () => {
  const home = tmpDir()
  const j = testJournaler(home)
  const s: GateState = newState()
  assert.equal(evidenceStaleFor({ journaler: j }, s, "p1"), false)
  assert.equal(s.evidenceDirtyAt, 0, "the fresh stamp is untouched")
})

test("a stamped bucket with no emit rows reports stale", () => {
  const home = tmpDir()
  const j = testJournaler(home)
  seedJournal(home, [{ ts: "t", type: "gate", sessionID: "p1", result: "PASS" }])
  const s = newState()
  s.evidenceDirtyAt = Date.now()
  assert.equal(evidenceStaleFor({ journaler: j }, s, "p1"), true)
  assert.ok(s.evidenceDirtyAt > 0, "no emit found: the flag stays standing")
})

test("a journaled emit at or after the stamp clears the flag", () => {
  const home = tmpDir()
  const j = testJournaler(home)
  seedJournal(home, [
    { ts: "t", type: "gate", sessionID: "p1", result: "PASS" },
    { type: "evidence", event: "emit", sessionID: "p1" },
  ])
  const s = newState()
  s.evidenceDirtyAt = Date.now() - 60_000
  assert.equal(evidenceStaleFor({ journaler: j }, s, "p1"), false)
  assert.equal(s.evidenceDirtyAt, 0, "the found emit clears the flag")
})

test("an emit older than the stamp leaves the flag standing", () => {
  const home = tmpDir()
  const j = testJournaler(home)
  seedJournal(home, [{ type: "evidence", event: "emit", sessionID: "p1" }])
  const s = newState()
  s.evidenceDirtyAt = Date.now() + 60_000
  assert.equal(evidenceStaleFor({ journaler: j }, s, "p1"), true)
})

test("an emit at exactly the stamp's millisecond clears the flag", () => {
  // docstring: the comparison is same-millisecond tolerant (`>=`), like the
  // evidence-tracker windows: an emit stamped in the same millisecond as the
  // dirty stamp counts as at-or-after it, so the flag clears (the `>=` false
  // side, a strict `>` would keep it standing).
  const ts = new Date().toISOString()
  const j = journalerReading([{ type: "evidence", event: "emit", sessionID: "p1", ts }])
  const s = newState()
  s.evidenceDirtyAt = Date.parse(ts)
  assert.equal(evidenceStaleFor({ journaler: j }, s, "p1"), false)
  assert.equal(s.evidenceDirtyAt, 0, "the same-millisecond emit cleared the flag")
})

test("non-emit evidence rows and unusable ts shapes are skipped", () => {
  const j = journalerReading([
    // An evidence row of another event: fold-relevant, never a clear signal.
    { type: "evidence", event: "observed", exit: 0, sessionID: "p1" },
    // A non-string ts: the typeof-false side of the parse guard.
    { type: "evidence", event: "emit", sessionID: "p1", ts: 42 },
    // A string ts that fails Date.parse: the NaN side.
    { type: "evidence", event: "emit", sessionID: "p1", ts: "not-a-date" },
  ])
  const s = newState()
  s.evidenceDirtyAt = Date.now()
  assert.equal(evidenceStaleFor({ journaler: j }, s, "p1"), true)
  assert.ok(s.evidenceDirtyAt > 0, "no usable emit: the flag stays standing")
})

test("the newest emit wins and non-evidence rows never clear the flag", () => {
  const j = journalerReading([
    // A newer emit first, an older emit second: the newest must win, so the
    // out-of-order pair still clears (the `ts > newest` false side runs).
    { type: "evidence", event: "emit", sessionID: "p1", ts: new Date().toISOString() },
    {
      type: "evidence",
      event: "emit",
      sessionID: "p1",
      ts: new Date(Date.now() - 60_000).toISOString(),
    },
    // A gate row after the emits: not an emit, never a clear signal.
    { type: "gate", sessionID: "p1", result: "PASS", ts: new Date().toISOString() },
  ])
  const s = newState()
  s.evidenceDirtyAt = Date.now() - 30_000
  assert.equal(evidenceStaleFor({ journaler: j }, s, "p1"), false)
  assert.equal(s.evidenceDirtyAt, 0, "the newest emit cleared the flag")
})

/** The production wiring stamps the parent bucket dirty: the core's
 *  journaler listener is bound to the ledger's markEvidenceDirty, so a
 *  journaled gate row marks the parent's evidence stale with no test-side
 *  wiring. */
test("the hooks-core wiring stamps the bucket dirty on a state-change row", () => {
  const metricsDir = tmpDir()
  const ctx = createHooksCore({ env: isolatedEnv(metricsDir), config: { home: metricsDir } })
  ctx.journaler.journal({ type: "gate", sessionID: "p1", result: "PASS" })
  assert.ok((ctx.ledger.peek("p1")?.evidenceDirtyAt ?? 0) > 0, "the wiring stamped the bucket")
})
