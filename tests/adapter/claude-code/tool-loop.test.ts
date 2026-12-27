/**
 * @fileoverview Tests for the Claude Code tool-loop arm: the journal-backed
 * cycle count and latch over the shared decision core. Cases: the disabled
 * config and the no-session-identity skip, the below-threshold allow with its
 * `tool-cycle` row, the first suspension (the two shared rows plus the block
 * verdict), the latched re-issue (block verdict, zero new writes), the
 * fail-open error path, and the enforcement routing (a PostToolUse block
 * short-circuits before the evidence arm). Pure against structural deps
 * stubs; no database.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { ALLOW } from "../../../src/adapter/core.ts"
import { observeToolLoop, type ToolLoopDeps } from "../../../src/adapter/claude-code/tool-loop.ts"
import type { ClaudeCodePayload, ShimTelemetryRow } from "../../../src/adapter/claude-code/shim.ts"
import { defaultConfig } from "../../../src/config/config.ts"
import { normalizeToolTarget } from "../../../src/policy/loop-guard.ts"
import type { EntryFilter, EntryRow } from "../../../src/journal/store.ts"

/** The command every payload in this file runs (one stable target hash). */
const COMMAND = "npm test"
const TARGET = normalizeToolTarget("Bash", { command: COMMAND })

/** A Bash PostToolUse payload with a session identity and the shared command. */
function bashPayload(): ClaudeCodePayload {
  return {
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    session_id: "sess-1",
    tool_input: { command: COMMAND },
    tool_response: { exit: 0 },
  }
}

/** Builds one stored entry row carrying the given payload fields. */
function row(type: string, fields: Record<string, unknown>): EntryRow {
  return {
    harness: "claude-code",
    family: "sess-1",
    seq: 1,
    ts: "2026-01-01T00:00:00.000Z",
    type,
    sessionID: "sess-1",
    payload: JSON.stringify({ type, sessionID: "sess-1", ...fields }),
    prevHash: "",
    hash: "",
    trustRoot: false,
    cursor: "c1",
  }
}

/** The blocked suspension row for the shared tool and target. */
function blockedRow(): EntryRow {
  return row("blocked", {
    tool: "Bash",
    reason: "tool-loop-suspended",
    kind: "tool",
    target: TARGET,
    cycles: 9,
    threshold: 8,
  })
}

/** A deps stub: rows land in an array, entries come from a fixed set. */
function fakeDeps(opts: {
  rows?: EntryRow[]
  config?: Record<string, unknown>
  failReads?: boolean
}): ToolLoopDeps & { written: ShimTelemetryRow[] } {
  const written: ShimTelemetryRow[] = []
  return {
    written,
    config: { ...defaultConfig({}), ...opts.config } as ToolLoopDeps["config"],
    journalTelemetry: (r) => written.push(r),
    store: {
      readEntries: (filter?: EntryFilter) => {
        if (opts.failReads) throw new Error("store down")
        // The just-written rows are persisted before the arm's count reads
        // back, so the stub folds them into the read like the real store.
        const writtenRows = written
          .filter((r) => r["type"] === "tool-cycle")
          .map((r) => row("tool-cycle", { tool: r["tool"], target: r["target"] }))
        return [...(opts.rows ?? []), ...writtenRows].filter(
          (r) => filter?.type === undefined || r.type === filter.type,
        )
      },
    },
  }
}

/** A disabled config counts nothing and journals nothing. */
test("observeToolLoop allows a disabled config with no rows", () => {
  const deps = fakeDeps({
    config: { loopGuard: { enabled: false, tool: { threshold: 8 } } },
  })
  assert.deepEqual(observeToolLoop(bashPayload(), deps), ALLOW)
  assert.deepEqual(deps.written, [])
})

/** A payload with no session identity journals the skip row and allows. */
test("observeToolLoop journals the skip row when no session identity is present", () => {
  const deps = fakeDeps({})
  const payload = bashPayload()
  delete (payload as Record<string, unknown>)["session_id"]
  assert.deepEqual(observeToolLoop(payload, deps), ALLOW)
  assert.deepEqual(deps.written, [{ type: "tool-loop-skip", reason: "no-session-identity" }])
})

/** A below-threshold call journals its cycle row and allows. */
test("observeToolLoop counts a below-threshold call and allows", () => {
  const deps = fakeDeps({})
  assert.deepEqual(observeToolLoop(bashPayload(), deps), ALLOW)
  assert.deepEqual(deps.written, [
    { type: "tool-cycle", sessionID: "sess-1", tool: "Bash", target: TARGET },
  ])
})

/** The call past the threshold journals the two suspension rows and blocks. */
test("observeToolLoop suspends the first past-threshold call with the shared rows", () => {
  const cycles = Array.from({ length: 8 }, () =>
    row("tool-cycle", { tool: "Bash", target: TARGET }),
  )
  const deps = fakeDeps({ rows: cycles })
  const verdict = observeToolLoop(bashPayload(), deps)
  assert.equal(verdict.action, "block")
  assert.ok(verdict.action === "block" && verdict.message.includes("9 times (threshold 8)"))
  assert.deepEqual(
    deps.written.map((r) => r["type"]),
    ["tool-cycle", "loop-suspended", "blocked"],
  )
  const blocked = deps.written[2] as unknown as Record<string, unknown>
  assert.equal(blocked["reason"], "tool-loop-suspended")
  assert.equal(blocked["target"], TARGET)
})

/** A prior blocked row latches the target: block verdict, zero new writes. */
test("observeToolLoop latches a prior suspension with no new writes", () => {
  const deps = fakeDeps({ rows: [blockedRow()] })
  const verdict = observeToolLoop(bashPayload(), deps)
  assert.equal(verdict.action, "block")
  assert.ok(verdict.action === "block" && verdict.message.startsWith("[turnstile] loop suspended:"))
  assert.deepEqual(deps.written, [])
})

/** A payload with no tool name or input still counts under the empty key. */
test("observeToolLoop tolerates a payload with no tool name or input", () => {
  const deps = fakeDeps({})
  const payload = bashPayload()
  delete (payload as Record<string, unknown>)["tool_name"]
  delete (payload as Record<string, unknown>)["tool_input"]
  assert.deepEqual(observeToolLoop(payload, deps), ALLOW)
  assert.deepEqual(deps.written, [
    { type: "tool-cycle", sessionID: "sess-1", tool: "", target: normalizeToolTarget("", {}) },
  ])
})

/** Malformed stored payloads never match the latch or the count. */
test("observeToolLoop ignores malformed stored payloads", () => {
  const malformed: EntryRow = {
    ...blockedRow(),
    payload: "{not json",
  }
  const nonObject: EntryRow = {
    ...blockedRow(),
    payload: JSON.stringify("blocked"),
  }
  const deps = fakeDeps({ rows: [malformed, nonObject] })
  assert.deepEqual(observeToolLoop(bashPayload(), deps), ALLOW)
  assert.equal(deps.written.length, 1)
})

/** A blocked row for a different tool or target does not latch. */
test("observeToolLoop does not latch on a different tool or target", () => {
  const other = row("blocked", {
    tool: "Read",
    reason: "tool-loop-suspended",
    kind: "tool",
    target: TARGET,
    cycles: 9,
    threshold: 8,
  })
  const deps = fakeDeps({ rows: [other] })
  assert.deepEqual(observeToolLoop(bashPayload(), deps), ALLOW)
  assert.equal(deps.written.length, 1)
})

/** Fail-open: an internal error journals `type:"error"` and allows. */
test("observeToolLoop journals an error and allows when the store fails", () => {
  const deps = fakeDeps({ failReads: true })
  assert.deepEqual(observeToolLoop(bashPayload(), deps), ALLOW)
  assert.equal(deps.written.length, 1)
  const errorRow = deps.written[0] as unknown as Record<string, unknown>
  assert.equal(errorRow["type"], "error")
  assert.ok(String(errorRow["error"]).includes("claude-code tool loop-guard"))
})
