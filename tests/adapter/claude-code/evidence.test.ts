/**
 * @fileoverview Tests for the Claude Code bash-run evidence capture: the
 * PostToolUse exit extraction (exit then exitCode, finite numbers only, the
 * Code tool's `code` key never read, the documented Bash response shape
 * yielding no exit) and the state-free observation arm (an evidence row on a
 * qualifying exit-0 pattern-matching run, a skip row when no exit or no
 * session identity is observable, silence for a gated-out run or a non-Bash
 * tool, and the once-per-process pattern compile with its fallback row). Pure
 * against a structural deps stub; no database.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { ALLOW } from "../../../src/adapter/core.ts"
import {
  bashExitOf,
  observeBashRun,
  resetEvidencePatternMemo,
  type EvidenceDeps,
} from "../../../src/adapter/claude-code/evidence.ts"
import type { ClaudeCodePayload, ShimTelemetryRow } from "../../../src/adapter/claude-code/shim.ts"
import { defaultConfig } from "../../../src/config/config.ts"

/** A recording deps stub: rows land in an array, never a sink. */
function recordingDeps(): EvidenceDeps & { rows: ShimTelemetryRow[] } {
  const rows: ShimTelemetryRow[] = []
  return {
    rows,
    config: defaultConfig({}),
    journalTelemetry: (row) => rows.push(row),
  }
}

/** A Bash PostToolUse payload with a session identity and a given command. */
function bashPayload(
  extra: Record<string, unknown> = {},
  command: unknown = "npm test",
): ClaudeCodePayload {
  return {
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    session_id: "sess-1",
    tool_input: { command },
    tool_response: { exit: 0 },
    ...extra,
  }
}

/** bashExitOf reads exit, then exitCode, finite numbers only, never code. */
test("bashExitOf reads exit then exitCode and rejects every non-observable shape", () => {
  assert.equal(bashExitOf({ exit: 0 }), 0)
  assert.equal(bashExitOf({ exit: 7 }), 7)
  assert.equal(bashExitOf({ exitCode: 3 }), 3)
  assert.equal(bashExitOf({ exit: "0" }), null, "a numeric string is not a strict exit")
  assert.equal(bashExitOf({ exit: Number.NaN }), null)
  assert.equal(bashExitOf({ exit: Number.POSITIVE_INFINITY }), null)
  assert.equal(
    bashExitOf({ code: "print(source)" }),
    null,
    "the Code tool's code key is not an exit",
  )
  assert.equal(
    bashExitOf({ stdout: "hi", stderr: "", interrupted: false, isImage: false }),
    null,
    "the documented Bash response carries no exit",
  )
  assert.equal(bashExitOf("done"), null, "a non-object response carries no exit")
  assert.equal(bashExitOf(null), null)
  assert.equal(bashExitOf(undefined), null)
})

/** A qualifying exit-0 pattern-matching run journals exactly one evidence row. */
test("observeBashRun journals the evidence row for a qualifying exit-0 run", () => {
  const deps = recordingDeps()
  const verdict = observeBashRun(bashPayload(), deps)
  assert.deepEqual(verdict, ALLOW)
  assert.deepEqual(deps.rows, [
    { type: "evidence", sessionID: "sess-1", event: "observed", exit: 0 },
  ])
})

/** The documented Bash response (no exit field) journals the no-exit skip row. */
test("observeBashRun journals a skip row when the response carries no exit", () => {
  const deps = recordingDeps()
  const verdict = observeBashRun(
    bashPayload({
      tool_response: { stdout: "hi", stderr: "", interrupted: false, isImage: false },
    }),
    deps,
  )
  assert.deepEqual(verdict, ALLOW)
  assert.deepEqual(deps.rows, [
    { type: "evidence-capture-skip", reason: "no-exit-in-tool-response" },
  ])
})

/** A payload with no session identity journals the identity skip row. */
test("observeBashRun journals a skip row when the payload carries no session identity", () => {
  const deps = recordingDeps()
  const payload = bashPayload()
  delete payload.session_id
  delete payload.transcript_path
  const verdict = observeBashRun(payload, deps)
  assert.deepEqual(verdict, ALLOW)
  assert.deepEqual(deps.rows, [{ type: "evidence-capture-skip", reason: "no-session-identity" }])
})

/** A non-Bash tool is out of contract for the Bash matcher: silent allow. */
test("observeBashRun allows a non-Bash tool silently", () => {
  const deps = recordingDeps()
  const verdict = observeBashRun(bashPayload({ tool_name: "Write" }), deps)
  assert.deepEqual(verdict, ALLOW)
  assert.deepEqual(deps.rows, [])
})

/** A gated-out run (non-zero exit, or a pattern miss) journals nothing. */
test("observeBashRun stays silent for a non-zero exit or a pattern miss", () => {
  const deps = recordingDeps()
  assert.deepEqual(observeBashRun(bashPayload({ tool_response: { exit: 1 } }), deps), ALLOW)
  assert.deepEqual(observeBashRun(bashPayload({}, "echo hi"), deps), ALLOW)
  assert.deepEqual(deps.rows, [])
})

/** A commandless input cannot match the pattern, so the run stays silent. */
test("observeBashRun stays silent when the tool input names no command string", () => {
  const deps = recordingDeps()
  const verdict = observeBashRun(bashPayload({ tool_input: { description: "no command" } }), deps)
  assert.deepEqual(verdict, ALLOW)
  assert.deepEqual(deps.rows, [])
})

/** Within one process the pattern compiles once per source: a misconfigured
 *  pattern journals its fallback error row on the first observation only,
 *  and the default pattern still gates every later observation. The test
 *  resets the memo first, so the assertion holds regardless of run order. */
test("observeBashRun compiles the evidence pattern once per process", () => {
  resetEvidencePatternMemo()
  const deps = recordingDeps()
  deps.config = { ...deps.config, evidencePattern: "(" }
  // First observation: the misconfigured pattern journals its fallback error
  // row once, and the compiled default pattern gates the run ("echo hi" misses).
  assert.deepEqual(observeBashRun(bashPayload({}, "echo hi"), deps), ALLOW)
  assert.equal(deps.rows.length, 1)
  assert.equal(deps.rows[0]?.type, "error")
  assert.match(String((deps.rows[0] as { error?: string }).error), /evidencePattern/)
  // A memoized later observation reuses the compiled pattern: no further
  // fallback row, and the default pattern still gates a qualifying run.
  assert.deepEqual(observeBashRun(bashPayload({}, "echo hi"), deps), ALLOW)
  assert.equal(deps.rows.length, 1)
  assert.deepEqual(observeBashRun(bashPayload(), deps), ALLOW)
  assert.equal(deps.rows.length, 2)
  assert.deepEqual(deps.rows[1], {
    type: "evidence",
    sessionID: "sess-1",
    event: "observed",
    exit: 0,
  })
})
