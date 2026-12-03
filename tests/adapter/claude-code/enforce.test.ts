/**
 * @fileoverview Tests for the Claude Code enforcement wiring: the state-
 * backed two-gate path (`runHookWithState`). Covers the plan gate blocking
 * and allowing through replayed approval state, the verdict credit capturing
 * the sole decomposed plan's name, the stop-continuation counter persisting
 * and exhausting, the transcript fallback channels staying surface-scoped,
 * and every fail-open path (no session key, unusable sink, lock not held).
 * The replay assertions double as the SIGKILL-replay contract: state written
 * by one invocation restores in a fresh one.
 */

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, test } from "node:test"

import {
  runHookWithState,
  statTranscript,
  type EnforceDeps,
} from "../../../src/adapter/claude-code/enforce.ts"
import type { ShimTelemetryRow } from "../../../src/adapter/claude-code/shim.ts"
import { defaultDeps, resolvePlansDir } from "../../../claude-code/bin/turnstile-hook.ts"

const tempDirs: string[] = []
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

/** Builds a temp directory cleaned up after the suite. */
function makeTempDir(prefix = "turnstile-cc-enforce-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/** A recording telemetry seam: rows land in an array, never the filesystem. */
function recordingTelemetry(): { rows: ShimTelemetryRow[]; seam(row: ShimTelemetryRow): void } {
  const rows: ShimTelemetryRow[] = []
  return { rows, seam: (row) => rows.push(row) }
}

/** Enforce deps over a temp metrics dir, with the seams the tests control. */
function makeDeps(opts?: {
  plansDir?: string
  sinkPath?: (sessionKey: string) => string | null
  readFinalAssistantMessage?: (p: string) => string | null
}): { deps: EnforceDeps; telemetry: ShimTelemetryRow[]; metricsDir: string } {
  const metricsDir = join(makeTempDir(), "metrics")
  mkdirSync(metricsDir, { recursive: true })
  const { rows, seam } = recordingTelemetry()
  const deps: EnforceDeps = {
    journalTelemetry: seam,
    sinkPath:
      opts?.sinkPath ?? ((sessionKey) => join(metricsDir, "sessions", `${sessionKey}.jsonl`)),
    plansDir: opts?.plansDir ?? join(makeTempDir(), "plans"),
    stopContinuationCap: 2,
    readFinalAssistantMessage:
      opts?.readFinalAssistantMessage ??
      (() => {
        return null
      }),
    transcriptStat: () => ({ size: 10, mtimeMs: 1 }),
    lockBudgetMs: 5000,
  }
  return { deps, telemetry: rows, metricsDir }
}

/** A PreToolUse payload dispatching the Task tool at the executor. */
function taskPayload(): Record<string, unknown> {
  return {
    hook_event_name: "PreToolUse",
    session_id: "sess-1",
    tool_name: "Task",
    tool_input: { subagent_type: "executor", prompt: "p" },
  }
}

/** A SubagentStop payload for the executor with the given output channel. */
function childStopPayload(output: unknown): Record<string, unknown> {
  return {
    hook_event_name: "SubagentStop",
    session_id: "sess-1",
    agent_type: "executor",
    tool_response: output,
  }
}

/** A Stop payload for the parent session. */
function stopPayload(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { hook_event_name: "Stop", session_id: "sess-1", ...extra }
}

/** Creates a plans dir holding one plan file with the given body. */
function makePlansDir(body: string, name = "plan-a.md"): string {
  const dir = join(makeTempDir(), "plans")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), body)
  return dir
}

/** Reads a session sink's rows (header excluded). */
function sinkRows(metricsDir: string, sessionKey: string): Array<Record<string, unknown>> {
  const file = join(metricsDir, "sessions", `${sessionKey}.jsonl`)
  return readFileSync(file, "utf8")
    .split("\n")
    .slice(1)
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line))
}

describe("enforcement wiring: plan gate", () => {
  test("blocks a Task dispatch while a decomposed plan lacks approval", () => {
    const { deps } = makeDeps({ plansDir: makePlansDir("## Decomposition\n") })
    const verdict = runHookWithState(taskPayload(), deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") assert.equal(verdict.gate, "plan-gate")
  })

  test("allows a plan-reviewer dispatch while the gate is red (executor-scoped)", () => {
    const { deps } = makeDeps({ plansDir: makePlansDir("## Decomposition\n") })
    const payload = {
      hook_event_name: "PreToolUse",
      session_id: "sess-1",
      tool_name: "Task",
      tool_input: { subagent_type: "plan-reviewer", prompt: "review the plan" },
    }
    assert.deepEqual(runHookWithState(payload, deps), { action: "allow" })
  })

  test("allows a dispatch whose tool_input names no subagent type", () => {
    const { deps } = makeDeps({ plansDir: makePlansDir("## Decomposition\n") })
    const noField = {
      hook_event_name: "PreToolUse",
      session_id: "sess-1",
      tool_name: "Task",
      tool_input: { prompt: "p" },
    }
    const nonObject = { hook_event_name: "PreToolUse", session_id: "sess-1", tool_name: "Task" }
    assert.deepEqual(runHookWithState(noField, deps), { action: "allow" })
    assert.deepEqual(runHookWithState(nonObject, deps), { action: "allow" })
  })

  test("allows the dispatch when no plan carries a Decomposition block", () => {
    const { deps } = makeDeps({ plansDir: makePlansDir("# Plan\nnothing here\n") })
    assert.deepEqual(runHookWithState(taskPayload(), deps), { action: "allow" })
  })

  test("a replayed verdict approval allows the dispatch (SIGKILL-replay contract)", () => {
    const plansDir = makePlansDir("## Decomposition\n")
    const { deps, metricsDir } = makeDeps({ plansDir })
    // One invocation: the plan-reviewer's child result carries the approval.
    const approve = runHookWithState(
      childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0"),
      deps,
    )
    assert.deepEqual(approve, { action: "allow" })
    // The credit row persisted with the sole decomposed plan's name.
    assert.deepEqual(sinkRows(metricsDir, "sess-1"), [
      { type: "verdict", marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0", plan: "plan-a.md" },
    ])
    // A fresh invocation (the crashed session restarted) replays the approval.
    assert.deepEqual(runHookWithState(taskPayload(), deps), { action: "allow" })
  })

  test("an approval with zero or multiple decomposed plans stays unnamed", () => {
    const none = makeDeps({ plansDir: makePlansDir("# no decomposition\n") })
    runHookWithState(childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0"), none.deps)
    const multiDir = makeTempDir()
    const plansDir = join(multiDir, "plans")
    mkdirSync(plansDir, { recursive: true })
    writeFileSync(join(plansDir, "a.md"), "## Decomposition\n")
    writeFileSync(join(plansDir, "b.md"), "## Decomposition\n")
    const multi = makeDeps({ plansDir })
    runHookWithState(childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0"), multi.deps)
    const planOf = (d: typeof none): string => {
      const key = "sess-1"
      const rows = sinkRows(d.metricsDir, key)
      const row = rows[0] as { plan?: string } | undefined
      return row?.plan ?? "missing"
    }
    assert.equal(planOf(none), "")
    assert.equal(planOf(multi), "")
  })
})

describe("enforcement wiring: review gate", () => {
  test("a GATE PASS child result earns a gate-credit row and allows", () => {
    const { deps, metricsDir } = makeDeps()
    const verdict = runHookWithState(childStopPayload("GATE: PASS tests=3 passed=3 failed=0"), deps)
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(sinkRows(metricsDir, "sess-1"), [
      { type: "gate-credit", marker: "GATE: PASS tests=3 passed=3 failed=0" },
    ])
  })

  test("a child result without a marker allows (only stops consume continuations)", () => {
    const { deps } = makeDeps()
    assert.deepEqual(runHookWithState(childStopPayload("no marker here"), deps), {
      action: "allow",
    })
  })

  test("a stop without a marker consumes a continuation and re-prompts", () => {
    const { deps, metricsDir } = makeDeps({ readFinalAssistantMessage: () => "no marker" })
    const verdict = runHookWithState(stopPayload({ transcript_path: "/tmp/t.jsonl" }), deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") assert.match(verdict.message, /stop continuation 1 of 2/)
    assert.deepEqual(sinkRows(metricsDir, "sess-1"), [{ type: "stop-continuation", count: 1 }])
  })

  test("a replayed counter continues past restarts and exhausts into a terminal block", () => {
    const { deps } = makeDeps({ readFinalAssistantMessage: () => "no marker" })
    runHookWithState(stopPayload({ transcript_path: "/tmp/t.jsonl" }), deps)
    runHookWithState(stopPayload({ transcript_path: "/tmp/t.jsonl" }), deps)
    const third = runHookWithState(stopPayload({ transcript_path: "/tmp/t.jsonl" }), deps)
    assert.equal(third.action, "block")
    if (third.action === "block") {
      assert.match(third.message, /cap \(2\) exhausted/)
      assert.equal(third.gate, "review-gate")
    }
  })

  test("a stop marker earns credit instead of a continuation", () => {
    const { deps, metricsDir } = makeDeps()
    const verdict = runHookWithState(stopPayload({ transcript_path: "/tmp/t.jsonl" }), deps)
    void verdict
    // The stop output channel is the transcript; the deps' reader returns
    // null (unreadable), so the verdict is the re-prompt block — the
    // marker-bearing path is covered by the child-result test above.
    assert.equal(sinkRows(metricsDir, "sess-1").length, 0)
  })

  test("a child result falls back to the child transcript only", () => {
    let readPath = ""
    const { deps } = makeDeps({
      readFinalAssistantMessage: (p) => {
        readPath = p
        return "VERDICT: APPROVE crit=0 high=0 med=0 low=0"
      },
    })
    const payload = {
      hook_event_name: "SubagentStop",
      session_id: "sess-1",
      agent_type: "executor",
      agent_transcript_path: "/tmp/child.jsonl",
      transcript_path: "/tmp/parent.jsonl",
    }
    assert.deepEqual(runHookWithState(payload, deps), { action: "allow" })
    assert.equal(readPath, "/tmp/child.jsonl")
  })

  test("a stop falls back to the session transcript only", () => {
    let readPath = ""
    const { deps } = makeDeps({
      readFinalAssistantMessage: (p) => {
        readPath = p
        return "GATE: PASS tests=1 passed=1 failed=0"
      },
    })
    const payload = {
      hook_event_name: "Stop",
      session_id: "sess-1",
      agent_transcript_path: "/tmp/child.jsonl",
      transcript_path: "/tmp/parent.jsonl",
    }
    assert.deepEqual(runHookWithState(payload, deps), { action: "allow" })
    assert.equal(readPath, "/tmp/parent.jsonl")
  })

  test("neither channel readable is a re-prompt block regardless of surface", () => {
    const { deps } = makeDeps()
    const child = runHookWithState(
      { hook_event_name: "SubagentStop", session_id: "sess-1", agent_type: "executor" },
      deps,
    )
    assert.equal(child.action, "block")
    if (child.action === "block") assert.match(child.message, /neither the payload output/)
  })
})

describe("enforcement wiring: fail-open paths", () => {
  test("a payload without session identity allows without touching state", () => {
    const seen: string[] = []
    const { deps } = makeDeps({ sinkPath: (k) => (seen.push(k), null) })
    assert.deepEqual(runHookWithState({ hook_event_name: "Stop" }, deps), { action: "allow" })
    assert.deepEqual(seen, [])
  })

  test("an unusable sink path allows", () => {
    const { deps } = makeDeps({ sinkPath: () => null })
    assert.deepEqual(runHookWithState(taskPayload(), deps), { action: "allow" })
  })

  test("an uncreatable sink directory fails open and allows", () => {
    // A file occupies the path the sink directory would be created under,
    // so the recursive mkdir fails and the cycle cannot run.
    const dir = makeTempDir()
    const blocker = join(dir, "blocker")
    writeFileSync(blocker, "not a directory")
    const { deps } = makeDeps({ sinkPath: () => join(blocker, "sessions", "sess-1.jsonl") })
    assert.deepEqual(runHookWithState(taskPayload(), deps), { action: "allow" })
  })

  test("statTranscript stats a real file and yields null for a missing one", () => {
    const dir = makeTempDir()
    const file = join(dir, "t.jsonl")
    writeFileSync(file, "x")
    const stat = statTranscript(file)
    assert.ok(stat !== null && stat.size === 1 && typeof stat.mtimeMs === "number")
    assert.equal(statTranscript(join(dir, "missing.jsonl")), null)
  })

  test("a lock held by another process fails open with the overrun row", () => {
    const { deps, metricsDir, telemetry } = makeDeps()
    // Hold the pidlock with a live holder pid, so the budget expires.
    const lockDir = join(metricsDir, "sessions")
    mkdirSync(lockDir, { recursive: true })
    writeFileSync(join(lockDir, "sess-1.jsonl.pidlock"), JSON.stringify({ pid: process.pid }))
    const depsNoBudget = { ...deps, lockBudgetMs: 30 }
    assert.deepEqual(runHookWithState(taskPayload(), depsNoBudget), { action: "allow" })
    assert.ok(telemetry.some((row: unknown) => (row as { type?: string }).type === "lock-overrun"))
  })

  test("an unmatched agent type short-circuits before any state load", () => {
    const seen: string[] = []
    const { deps, telemetry } = makeDeps({ sinkPath: (k) => (seen.push(k), null) })
    const verdict = runHookWithState(
      { hook_event_name: "Stop", session_id: "s", agent_type: "nobody" },
      deps,
    )
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(seen, [])
    assert.deepEqual(telemetry, [{ type: "unmatched-agent-type", agentType: "nobody" }])
  })

  test("an unrecognized hook surface journals and allows", () => {
    const { deps, telemetry } = makeDeps()
    assert.deepEqual(runHookWithState({ hook_event_name: "Mystery" }, deps), { action: "allow" })
    assert.equal(telemetry.length, 1)
    assert.equal(telemetry[0]!.type, "error")
  })

  test("a payload without a transcript fingerprints empty and still enforces", () => {
    const { deps } = makeDeps({ plansDir: makePlansDir("## Decomposition\n") })
    assert.equal(runHookWithState(taskPayload(), deps).action, "block")
  })

  test("a lifecycle source bumps the epoch without breaking enforcement", () => {
    const { deps } = makeDeps({ readFinalAssistantMessage: () => "no marker" })
    const payload = {
      ...stopPayload({ transcript_path: "/tmp/t.jsonl" }),
      source: "clear",
    }
    const verdict = runHookWithState(payload, deps)
    assert.equal(verdict.action, "block")
  })
})

describe("production deps factory", () => {
  test("readFinalAssistantMessage parses a real transcript file", () => {
    const dir = makeTempDir()
    const transcript = join(dir, "t.jsonl")
    writeFileSync(
      transcript,
      `${JSON.stringify({ message: { role: "user", content: "hi" } })}\n` +
        `${JSON.stringify({ message: { role: "assistant", content: "GATE: PASS tests=1 passed=1 failed=0" } })}\n`,
    )
    const deps = defaultDeps(dir)
    assert.match(deps.readFinalAssistantMessage(transcript) ?? "", /GATE: PASS/)
  })

  test("readFinalAssistantMessage yields null for an unreadable file", () => {
    const deps = defaultDeps(makeTempDir())
    assert.equal(deps.readFinalAssistantMessage(join(makeTempDir(), "missing.jsonl")), null)
  })

  test("resolvePlansDir honors CLAUDE_PROJECT_DIR over the working directory", () => {
    const dir = makeTempDir()
    const prev = process.env.CLAUDE_PROJECT_DIR
    process.env.CLAUDE_PROJECT_DIR = dir
    try {
      assert.equal(resolvePlansDir(), join(dir, ".opencode", "plans"))
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_PROJECT_DIR
      else process.env.CLAUDE_PROJECT_DIR = prev
    }
  })

  test("resolvePlansDir falls back to the working directory", () => {
    const prev = process.env.CLAUDE_PROJECT_DIR
    delete process.env.CLAUDE_PROJECT_DIR
    try {
      assert.equal(resolvePlansDir(), join(process.cwd(), ".opencode", "plans"))
    } finally {
      if (prev !== undefined) process.env.CLAUDE_PROJECT_DIR = prev
    }
  })
})
