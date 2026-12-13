/**
 * @fileoverview Tests for the Claude Code journaling parity contract: the
 * telemetry rows journal outside the per-session replay family (the session
 * fold never sees them), and the verdict applier records and drops a
 * malformed verdict row with fail-open delivery (both branches).
 */

import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { after, describe, test } from "node:test"

import { openDatabase, type OpenedDatabase } from "../../../src/journal/db.ts"
import { createDbJournaler } from "../../../src/journal/db-journaler.ts"
import type { Journaler } from "../../../src/journal/journal.ts"
import { loadCcState } from "../../../src/adapter/claude-code/state-cycle.ts"
import { runHookWithState, type EnforceDeps } from "../../../src/adapter/claude-code/enforce.ts"
import { applyVerdictRow } from "../../../src/adapter/claude-code/profile.ts"
import type { VerdictApplierDeps } from "../../../src/adapter/claude-code/profile.ts"
import { reviewGate } from "../../../src/adapter/claude-code/profile.ts"
import { stageNamesOf, type ShimTelemetryRow } from "../../../src/adapter/claude-code/shim.ts"
import { defaultConfig } from "../../../src/config/config.ts"
import { STOP_CONTINUATION_CAP_DEFAULT } from "../../../src/adapter/claude-code/profile.ts"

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

/**
 * Builds a claude-code-harness journaler over an isolated temp database.
 * @returns The journaler (its storage port rides on `store`).
 */
function makeJournaler(): Journaler {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-cc-journaling-"))
  tempDirs.push(dir)
  const db = openDatabase(path.join(dir, "turnstile.db"), { busyTimeoutMs: 50 })
  opened.push(db)
  return createDbJournaler({
    store: db.store,
    dbPath: db.path,
    harness: "claude-code",
    trace: true,
    tamper: { enabled: false, epochEntries: 512 },
  })
}

/** Applier deps recording credits and telemetry rows. */
function applierDeps(): VerdictApplierDeps & {
  credits: Array<{ kind: string; marker: string }>
  rows: ShimTelemetryRow[]
} {
  const state = {
    credits: [] as Array<{ kind: string; marker: string }>,
    rows: [] as ShimTelemetryRow[],
  }
  return {
    get credits() {
      return state.credits
    },
    get rows() {
      return state.rows
    },
    recordCredit(kind, marker) {
      state.credits.push({ kind, marker })
    },
    journalTelemetry(row) {
      state.rows.push(row)
    },
  }
}

/** Builds a temp directory cleaned up after the suite. */
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-cc-journaling-"))
  tempDirs.push(dir)
  return dir
}

describe("telemetry rows vs the replay family", () => {
  test("telemetry rows stay outside the per-session replay family", () => {
    const journaler = makeJournaler()
    const store = journaler.store
    // A state row lands in the session family (as the state cycle writes
    // them); telemetry rows journal without a session, into the shared
    // family.
    store.withImmediateWrite((tx) => {
      tx.insertEntry({
        harness: "claude-code",
        family: "sess-1",
        ts: "2026-01-01T00:00:00.000Z",
        type: "gate",
        sessionID: "sess-1",
        payload: JSON.stringify({ eventId: "sess-1:1", kind: "state" }),
        prevHash: "",
        hash: "x",
      })
    })
    journaler.journal({ type: "unmatched-agent-type", agentType: "nobody" })
    journaler.journal({ type: "lock-overrun", budgetMs: 5000 })
    const loaded = loadCcState(store, "sess-1")
    assert.equal(loaded.rows.length, 1)
    assert.equal(loaded.rows[0]!.eventId, "sess-1:1")
    // The telemetry rows are chained journal rows in the shared family.
    const shared = store
      .readEntries({ harness: "claude-code", family: "shared" })
      .map((row) => JSON.parse(row.payload) as { type?: string })
    assert.deepEqual(
      shared.map((row) => row.type),
      ["unmatched-agent-type", "lock-overrun"],
    )
  })
})

describe("in-cycle telemetry persistence", () => {
  test("capture-fallback telemetry journals after the cycle's write unit commits", () => {
    const journaler = makeJournaler()
    const deps: EnforceDeps = {
      journalTelemetry: (row) => journaler.journal(row as unknown as Record<string, unknown>),
      store: journaler.store,
      plansDir: path.join(makeTempDir(), "plans"),
      stopContinuationCap: 2,
      readFinalAssistantMessage: (p) =>
        p === "/tmp/child.jsonl" ? "VERDICT: APPROVE crit=0 high=0 med=0 low=0" : null,
      transcriptStat: () => ({ size: 10, mtimeMs: 1 }),
      lockBudgetMs: 5000,
      config: defaultConfig({}),
      stageNames: stageNamesOf(defaultConfig({})),
    }
    const payload = {
      hook_event_name: "SubagentStop",
      session_id: "sess-1",
      agent_type: "plan-reviewer",
      tool_response: undefined,
      agent_transcript_path: "/tmp/child.jsonl",
    }
    runHookWithState(payload as never, deps)
    // The capture-fallback row lands in the shared family: before the
    // deferral fix it was journaled inside the cycle's write unit, the nested
    // append failed, and the row was silently lost.
    const shared = journaler.store.readEntries({ harness: "claude-code", family: "shared" })
    assert.ok(shared.some((r) => r.type === "capture-fallback"))
    // The failed nested append used to latch the degradation tracker.
    assert.equal(journaler.store.getMeta("degraded"), null)
    // The cycle's own state rows persist intact.
    assert.ok(loadCcState(journaler.store, "sess-1").rows.some((r) => r.type === "verdict"))
  })
})

describe("capture-fallback telemetry row", () => {
  test("an oversized capture journals the fallback and reads the transcript", () => {
    const deps = applierDeps()
    const big = "x".repeat(30 * 1024 + 1)
    const verdict = reviewGate(
      { output: big, transcriptPath: "/t.jsonl" },
      {
        ...deps,
        readFinalAssistantMessage: () => "GATE: PASS tests=1 passed=1 failed=0",
        bumpStopContinuations: () => 1,
        stopContinuationCap: STOP_CONTINUATION_CAP_DEFAULT,
        stopMarkerOwed: false,
      },
    )
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(deps.rows, [{ type: "capture-fallback", reason: "oversized payload output" }])
  })

  test("a multi-message capture journals the multi-message fallback reason", () => {
    const deps = applierDeps()
    reviewGate(
      { output: ["a", "b"], transcriptPath: "/t.jsonl" },
      {
        ...deps,
        readFinalAssistantMessage: () => null,
        bumpStopContinuations: () => 1,
        stopContinuationCap: STOP_CONTINUATION_CAP_DEFAULT,
        stopMarkerOwed: false,
      },
    )
    assert.deepEqual(deps.rows, [
      { type: "capture-fallback", reason: "multi-message payload output" },
    ])
  })

  test("no usable payload output journals the no-output fallback reason", () => {
    const deps = applierDeps()
    reviewGate(
      { output: 42, transcriptPath: "/t.jsonl" },
      {
        ...deps,
        readFinalAssistantMessage: () => null,
        bumpStopContinuations: () => 1,
        stopContinuationCap: STOP_CONTINUATION_CAP_DEFAULT,
        stopMarkerOwed: false,
      },
    )
    assert.deepEqual(deps.rows, [{ type: "capture-fallback", reason: "no payload output" }])
  })
})

describe("verdict applier", () => {
  test("a valid APPROVE row records credit and journals nothing", () => {
    const deps = applierDeps()
    const marker = "VERDICT: APPROVE crit=0 high=0 med=0 low=0"
    assert.equal(applyVerdictRow({ marker }, deps), true)
    assert.deepEqual(deps.credits, [{ kind: "verdict", marker }])
    assert.deepEqual(deps.rows, [])
  })

  test("a valid BLOCK row applies without credit", () => {
    const deps = applierDeps()
    const marker = "VERDICT: BLOCK crit=1 high=0 med=0 low=0"
    assert.equal(applyVerdictRow({ marker }, deps), true)
    assert.deepEqual(deps.credits, [])
    assert.deepEqual(deps.rows, [])
  })

  test("a malformed verdict row is journaled, dropped, and delivery continues", () => {
    const deps = applierDeps()
    assert.equal(applyVerdictRow({ marker: "VERDICT: maybe" }, deps), false)
    assert.deepEqual(deps.credits, [])
    assert.equal(deps.rows.length, 1)
    assert.equal(deps.rows[0]!.type, "invalid-verdict")
    // Delivery continues: the next valid row still applies.
    const marker = "VERDICT: APPROVE crit=0 high=0 med=0 low=0"
    assert.equal(applyVerdictRow({ marker }, deps), true)
    assert.deepEqual(deps.credits, [{ kind: "verdict", marker }])
  })

  test("a row with no marker field is invalid, never thrown", () => {
    const deps = applierDeps()
    assert.equal(applyVerdictRow("not a verdict", deps), false)
    assert.equal(applyVerdictRow(null, deps), false)
    assert.equal(
      deps.rows.every((row) => row.type === "invalid-verdict"),
      true,
    )
  })

  test("a row serializing to undefined previews as the string form and fails open", () => {
    const deps = applierDeps()
    assert.equal(applyVerdictRow(undefined, deps), false)
    assert.equal(
      applyVerdictRow(() => {}, deps),
      false,
    )
    assert.equal(deps.rows.length, 2)
    assert.equal(deps.rows[0]!.type, "invalid-verdict")
    assert.equal(deps.rows[0]!.type === "invalid-verdict" ? deps.rows[0]!.marker : "", "undefined")
    assert.equal(deps.rows[1]!.type, "invalid-verdict")
    // Delivery continues: the next valid row still applies.
    const marker = "VERDICT: APPROVE crit=0 high=0 med=0 low=0"
    assert.equal(applyVerdictRow({ marker }, deps), true)
    assert.deepEqual(deps.credits, [{ kind: "verdict", marker }])
  })

  test("an unserializable row journals the error row and fails open", () => {
    const deps = applierDeps()
    const circular: Record<string, unknown> = {}
    circular.self = circular
    assert.equal(applyVerdictRow(circular, deps), false)
    assert.equal(deps.rows.length, 1)
    assert.match(deps.rows[0]!.type === "error" ? deps.rows[0]!.error : "", /verdict applier/)
  })

  test("a dead sink never breaks the applier", () => {
    const deps = applierDeps()
    deps.journalTelemetry = () => {
      throw new Error("sink down")
    }
    assert.equal(applyVerdictRow({ marker: "junk" }, deps), false)
  })
})
