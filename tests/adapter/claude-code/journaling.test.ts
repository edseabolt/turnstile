/**
 * @fileoverview Tests for the Claude Code journaling parity contract: the
 * telemetry sink sits outside the per-session replay tail but inside the
 * same rotation sizing, the capture-fallback row journals when the review
 * gate leaves the direct capture, and the verdict applier records and drops
 * a malformed verdict row with fail-open delivery (both branches).
 */

import assert from "node:assert/strict"
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, test } from "node:test"
import {
  appendCcRow,
  appendCcTelemetryRow,
  ccSessionSinkPath,
} from "../../../src/adapter/claude-code/cc-journal.ts"
import { loadCcState } from "../../../src/adapter/claude-code/state-cycle.ts"
import { applyVerdictRow } from "../../../src/adapter/claude-code/profile.ts"
import type { VerdictApplierDeps } from "../../../src/adapter/claude-code/profile.ts"
import { reviewGate } from "../../../src/adapter/claude-code/profile.ts"
import type { ShimTelemetryRow } from "../../../src/adapter/claude-code/shim.ts"
import { STOP_CONTINUATION_CAP_DEFAULT } from "../../../src/adapter/claude-code/profile.ts"

const tempDirs: string[] = []
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

/** Builds a temp directory cleaned up after the suite. */
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "turnstile-cc-journaling-"))
  tempDirs.push(dir)
  return dir
}

/** Reads a JSONL file as parsed rows (empty when missing). */
function jsonLines(file: string): unknown[] {
  if (!existsSync(file)) return []
  const text = readFileSync(file, "utf8")
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as unknown)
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

describe("telemetry sink vs the replay tail", () => {
  test("telemetry rows stay outside the per-session replay tail", () => {
    const dir = makeTempDir()
    const sink = ccSessionSinkPath(dir, "sess-1")!
    appendCcRow(sink, { eventId: "sess-1:1", kind: "state" })
    appendCcTelemetryRow(dir, { type: "unmatched-agent-type", agentType: "nobody" })
    appendCcTelemetryRow(dir, { type: "lock-overrun", budgetMs: 5000 })
    appendCcTelemetryRow(dir, { type: "lock-unavailable", code: "ENOSYS" })
    const loaded = loadCcState(sink, "sess-1")
    assert.equal(loaded.rows.length, 1)
    assert.equal(loaded.rows[0]!.eventId, "sess-1:1")
    const telemetry = jsonLines(join(dir, "telemetry.jsonl"))
    assert.equal(telemetry.length, 3)
  })

  test("telemetry rows count toward rotation sizing", () => {
    const dir = makeTempDir()
    const bounds = { maxBytes: 64, maxGenerations: 2, archiveGenerations: 0 }
    for (let i = 0; i < 5; i++) {
      appendCcTelemetryRow(dir, { type: "error", error: `row ${i} padding padding` }, bounds)
    }
    assert.equal(existsSync(join(dir, "telemetry.jsonl.1")), true)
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
