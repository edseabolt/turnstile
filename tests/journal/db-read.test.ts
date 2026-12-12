/**
 * @fileoverview Tests for the session-entry read surface: the read selects
 * one session's rows through the port and shapes them back into the parsed
 * entry objects, failing open on an unreadable database and skipping a
 * corrupt payload while the rest still parse.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { entriesForSession } from "../../src/journal/db-read.ts"
import { testJournaler, tmpDir } from "../support/helpers.ts"

test("entriesForSession returns the session's parsed entries oldest-first", () => {
  const metricsDir = tmpDir()
  const journaler = testJournaler(metricsDir)
  journaler.journal({ type: "gate", sessionID: "p1", result: "PASS" })
  journaler.journal({ type: "dispatch", sessionID: "p1", agent: "reviewer" })
  journaler.journal({ type: "gate", sessionID: "p2", result: "FAIL" })
  const entries = entriesForSession(journaler.store, "opencode", "p1")
  assert.equal(entries.length, 2, "only the session's rows come back")
  assert.equal(entries[0]!.type, "gate")
  assert.equal(entries[1]!.type, "dispatch")
})

test("entriesForSession fails open on an unreadable database", () => {
  const metricsDir = tmpDir()
  const journaler = testJournaler(metricsDir)
  const realRead = journaler.store.readEntries.bind(journaler.store)
  ;(journaler.store as { readEntries: unknown }).readEntries = () => {
    throw new Error("disk gone")
  }
  assert.deepEqual(
    entriesForSession(journaler.store, "opencode", "p1"),
    [],
    "an unreadable database reads as empty",
  )
  ;(journaler.store as { readEntries: unknown }).readEntries = realRead
})

test("entriesForSession skips a corrupt payload and keeps the rest", () => {
  const metricsDir = tmpDir()
  const journaler = testJournaler(metricsDir)
  journaler.journal({ type: "gate", sessionID: "p1", result: "PASS" })
  // A raw-database write with a non-JSON payload attributed to the session:
  // the row is selected and then skipped by the payload parse.
  journaler.store.withImmediateWrite((tx) =>
    tx.insertEntry({
      harness: "opencode",
      family: "shared",
      ts: "2026-01-01T00:00:00.000Z",
      type: "",
      sessionID: "p1",
      payload: "{not json",
      prevHash: "",
      hash: "0".repeat(64),
    }),
  )
  journaler.journal({ type: "dispatch", sessionID: "p1", agent: "reviewer" })
  const entries = entriesForSession(journaler.store, "opencode", "p1")
  assert.equal(entries.length, 2, "the corrupt row is skipped, the rest parse")
})
