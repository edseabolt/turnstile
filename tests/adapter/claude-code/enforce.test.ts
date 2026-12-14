/**
 * @fileoverview Tests for the Claude Code enforcement wiring: the state-
 * backed two-gate path (`runHookWithState`). Covers the plan gate blocking
 * and allowing through replayed approval state, the verdict credit capturing
 * the sole decomposed plan's name, the stop demand arming on a bare child
 * result of a marker-emitting leg and clearing on a credit or a new prompt (the `stop-demand` rows
 * replaying across a restart), the re-fire recognition (a re-fired child
 * result for an already-credited leg allows without arming, re-prompting, or
 * a duplicate credit row), the stop-continuation counter persisting and
 * exhausting behind the owed check, the transcript fallback channels staying
 * surface-scoped, and every fail-open path (no session key, a cycle that
 * cannot run).
 * The replay assertions double as the SIGKILL-replay contract: state written
 * by one invocation restores in a fresh one.
 */

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, test } from "node:test"

import { openDatabase, type OpenedDatabase } from "../../../src/journal/db.ts"
import { appendChainedRowsInTx } from "../../../src/journal/db-journaler.ts"
import type { JournalStore } from "../../../src/journal/store.ts"
import {
  runHookWithState,
  statTranscript,
  type EnforceDeps,
} from "../../../src/adapter/claude-code/enforce.ts"
import { stageNamesOf, type ClaudeCodePayload } from "../../../src/adapter/claude-code/shim.ts"
import type { ShimTelemetryRow } from "../../../src/adapter/claude-code/shim.ts"
import { defaultConfig } from "../../../src/config/config.ts"
import type { TurnstileConfig } from "../../../src/util/types.ts"
import { defaultDeps, resolvePlansDir } from "../../../claude-code/bin/turnstile-hook.ts"

const tempDirs: string[] = []
const opened: OpenedDatabase[] = []
after(() => {
  for (const db of opened) {
    try {
      db.close()
    } catch {
      // already closed
    }
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

/** Builds a temp directory cleaned up after the suite. */
function makeTempDir(prefix = "turnstile-cc-enforce-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/** A recording telemetry seam: rows land in an array, never the database. */
function recordingTelemetry(): { rows: ShimTelemetryRow[]; seam(row: ShimTelemetryRow): void } {
  const rows: ShimTelemetryRow[] = []
  return { rows, seam: (row) => rows.push(row) }
}

/** Opens an isolated journal database for one test's deps. */
function makeStore(): JournalStore {
  const db = openDatabase(join(makeTempDir(), "turnstile.db"), { busyTimeoutMs: 50 })
  opened.push(db)
  return db.store
}

/** Enforce deps over an isolated journal database, with the seams the tests control. */
function makeDeps(opts?: {
  plansDir?: string
  store?: JournalStore
  readFinalAssistantMessage?: (p: string) => string | null
  config?: Partial<TurnstileConfig>
}): { deps: EnforceDeps; telemetry: ShimTelemetryRow[]; store: JournalStore } {
  const store = opts?.store ?? makeStore()
  const { rows, seam } = recordingTelemetry()
  const config = { ...defaultConfig({}), ...opts?.config }
  const deps: EnforceDeps = {
    journalTelemetry: seam,
    store,
    plansDir: opts?.plansDir ?? join(makeTempDir(), "plans"),
    stopContinuationCap: 2,
    readFinalAssistantMessage:
      opts?.readFinalAssistantMessage ??
      (() => {
        return null
      }),
    transcriptStat: () => ({ size: 10, mtimeMs: 1 }),
    lockBudgetMs: 5000,
    config,
    stageNames: stageNamesOf(config),
  }
  return { deps, telemetry: rows, store }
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

/** A SubagentStop payload for the given stage with the given output channel. */
function childStopPayload(
  output: unknown,
  agentType = "executor",
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    hook_event_name: "SubagentStop",
    session_id: "sess-1",
    agent_type: agentType,
    tool_response: output,
    ...extra,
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

/** Creates a plans dir holding one decomposed plan file per given name. */
function makeMultiDecompPlansDir(...names: string[]): string {
  const dir = join(makeTempDir(), "plans")
  mkdirSync(dir, { recursive: true })
  for (const name of names) writeFileSync(join(dir, name), "## Decomposition\n")
  return dir
}

/**
 * Seeds a session family with raw state rows through the port: the fold
 * replays every row of a snapshot-less family, so a test can drive the
 * replay arms with row shapes the live code never writes (malformed fields,
 * unknown actions) without hand-building a cc-snapshot row.
 * @param store The storage port holding the session families.
 * @param sessionKey The session family key.
 * @param rows The row objects to append, in order.
 */
function seedRows(
  store: JournalStore,
  sessionKey: string,
  rows: Array<Record<string, unknown>>,
): void {
  store.withImmediateWrite((tx) => {
    appendChainedRowsInTx(tx, "claude-code", sessionKey, rows, Number.MAX_SAFE_INTEGER)
  })
}

/** Reads a session family's state rows (cc-snapshot rows excluded). */
function stateRows(store: JournalStore, sessionKey: string): Array<Record<string, unknown>> {
  return (
    store
      .readEntries({ harness: "claude-code", family: sessionKey })
      .filter((row) => row.type !== "cc-snapshot")
      .map((row) => JSON.parse(row.payload) as Record<string, unknown>)
      // The cycle stamps every new row with the session key and wall-clock ts;
      // assertions below are field-scoped, so the volatile fields are dropped.
      .map(({ sessionID: _s, ts: _t, ...rest }) => rest)
  )
}

const GATE_PASS = "GATE: PASS tests=3 passed=3 failed=0"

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

  test("blocks a namespaced executor dispatch while a decomposed plan lacks approval", () => {
    const { deps } = makeDeps({ plansDir: makePlansDir("## Decomposition\n") })
    const payload = {
      hook_event_name: "PreToolUse",
      session_id: "sess-1",
      tool_name: "Task",
      tool_input: { subagent_type: "turnstile:executor", prompt: "p" },
    }
    const verdict = runHookWithState(payload, deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") assert.equal(verdict.gate, "plan-gate")
  })

  test("allows a namespaced plan-reviewer dispatch while the gate is red", () => {
    const { deps } = makeDeps({ plansDir: makePlansDir("## Decomposition\n") })
    const payload = {
      hook_event_name: "PreToolUse",
      session_id: "sess-1",
      tool_name: "Task",
      tool_input: { subagent_type: "turnstile:plan-reviewer", prompt: "review the plan" },
    }
    assert.deepEqual(runHookWithState(payload, deps), { action: "allow" })
  })

  test("a config-renamed agent name matches through the derived stage set", () => {
    const { deps, telemetry } = makeDeps({
      plansDir: makePlansDir("## Decomposition\n"),
      config: { agents: { ...defaultConfig({}).agents, executor: "impl" } },
    })
    const payload = {
      hook_event_name: "PreToolUse",
      session_id: "sess-1",
      tool_name: "Task",
      tool_input: { subagent_type: "impl", prompt: "p" },
    }
    // The config-derived name passes the short-circuit without an unmatched
    // row (the config-values side of the union). The plan gate's bare-name
    // comparison is unchanged behavior, so the dispatch itself allows.
    assert.deepEqual(runHookWithState(payload, deps), { action: "allow" })
    assert.deepEqual(telemetry, [])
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
    const { deps, store } = makeDeps({ plansDir })
    // One invocation: the plan-reviewer's child result carries the approval.
    const approve = runHookWithState(
      childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0"),
      deps,
    )
    assert.deepEqual(approve, { action: "allow" })
    // The credit row persisted with the sole decomposed plan's name.
    assert.deepEqual(stateRows(store, "sess-1"), [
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
      const rows = stateRows(d.store, "sess-1")
      const row = rows[0] as { plan?: string } | undefined
      return row?.plan ?? "missing"
    }
    assert.equal(planOf(none), "")
    assert.equal(planOf(multi), "")
  })

  test("a credited verdict allows the executor dispatch without a plan name", () => {
    const plansDir = makeMultiDecompPlansDir("a.md", "b.md")
    const { deps } = makeDeps({ plansDir })
    runHookWithState(childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0"), deps)
    assert.deepEqual(runHookWithState(taskPayload(), deps), { action: "allow" })
  })

  test("a non-string dispatch prompt resolves no plan mention", () => {
    const { deps } = makeDeps({ plansDir: makePlansDir("## Decomposition\n") })
    const payload = {
      hook_event_name: "PreToolUse",
      session_id: "sess-1",
      tool_name: "Task",
      tool_input: { subagent_type: "executor", prompt: 42 },
    }
    assert.equal(runHookWithState(payload, deps).action, "block")
  })

  test("an unnamed verdict row restores credit across a restart", () => {
    const plansDir = makeMultiDecompPlansDir("a.md", "b.md")
    const { deps, store } = makeDeps({ plansDir })
    seedRows(store, "sess-1", [
      { type: "verdict", marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0", plan: "" },
    ])
    assert.deepEqual(runHookWithState(taskPayload(), deps), { action: "allow" })
  })

  test("a replayed BLOCK verdict row restores no credit", () => {
    const plansDir = makeMultiDecompPlansDir("a.md", "b.md")
    const { deps, store } = makeDeps({ plansDir })
    seedRows(store, "sess-1", [
      { type: "verdict", marker: "VERDICT: BLOCK crit=1 high=0 med=0 low=0", plan: "" },
    ])
    assert.equal(runHookWithState(taskPayload(), deps).action, "block")
  })

  test("a replayed reject after a verdict row keeps the gate red", () => {
    const plansDir = makeMultiDecompPlansDir("a.md", "b.md")
    const { deps, store } = makeDeps({ plansDir })
    seedRows(store, "sess-1", [
      { type: "verdict", marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0", plan: "" },
      { type: "plan-review", action: "reject" },
    ])
    assert.equal(runHookWithState(taskPayload(), deps).action, "block")
  })
})

describe("enforcement wiring: review gate", () => {
  test("a GATE PASS child result earns a gate-credit row and allows", () => {
    const { deps, store } = makeDeps()
    const verdict = runHookWithState(childStopPayload("GATE: PASS tests=3 passed=3 failed=0"), deps)
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "gate-credit", marker: "GATE: PASS tests=3 passed=3 failed=0" },
    ])
  })

  test("a marker-less child result allows without arming the stop demand", () => {
    const { deps, store } = makeDeps()
    assert.deepEqual(runHookWithState(childStopPayload("no marker here"), deps), {
      action: "allow",
    })
    assert.deepEqual(stateRows(store, "sess-1"), [])
  })

  test("a namespaced marker-less child result arms nothing", () => {
    const { deps, store } = makeDeps()
    const payload = {
      hook_event_name: "SubagentStop",
      session_id: "sess-1",
      agent_type: "turnstile:requirements",
      tool_response: "no marker",
    }
    assert.deepEqual(runHookWithState(payload, deps), { action: "allow" })
    assert.deepEqual(stateRows(store, "sess-1"), [])
  })

  test("a namespaced test-runner child result arms the stop demand with the bare stage", () => {
    const { deps, store } = makeDeps()
    const payload = {
      hook_event_name: "SubagentStop",
      session_id: "sess-1",
      agent_type: "turnstile:test-runner",
      tool_response: "no marker",
    }
    assert.deepEqual(runHookWithState(payload, deps), { action: "allow" })
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop-demand", action: "arm", stage: "test-runner" },
    ])
  })

  test("a second bare child result while the demand is armed journals no second arm row", () => {
    const { deps, store } = makeDeps()
    runHookWithState(childStopPayload("first bare result", "test-runner"), deps)
    runHookWithState(childStopPayload("second bare result", "test-runner"), deps)
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop-demand", action: "arm", stage: "test-runner" },
    ])
  })

  test("a bare child result arms the demand; the next marker-less stop re-prompts", () => {
    const { deps, store } = makeDeps({ readFinalAssistantMessage: () => "no marker" })
    runHookWithState(childStopPayload("bare test-runner result", "test-runner"), deps)
    const stop = runHookWithState(stopPayload({ transcript_path: "/tmp/t.jsonl" }), deps)
    assert.equal(stop.action, "block")
    if (stop.action === "block") assert.match(stop.message, /stop continuation 1 of 2/)
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop-demand", action: "arm", stage: "test-runner" },
      { type: "stop-continuation", count: 1 },
    ])
  })

  test("a replayed counter continues past restarts and exhausts into a terminal block", () => {
    const { deps, store } = makeDeps({ readFinalAssistantMessage: () => "no marker" })
    seedRows(store, "sess-1", [{ type: "stop-demand", action: "arm" }])
    runHookWithState(stopPayload({ transcript_path: "/tmp/t.jsonl" }), deps)
    runHookWithState(stopPayload({ transcript_path: "/tmp/t.jsonl" }), deps)
    const third = runHookWithState(stopPayload({ transcript_path: "/tmp/t.jsonl" }), deps)
    assert.equal(third.action, "block")
    if (third.action === "block") {
      assert.match(third.message, /cap \(2\) exhausted/)
      assert.equal(third.gate, "review-gate")
    }
  })

  test("a benign stop after a credited child result allows with no rows", () => {
    const { deps, store } = makeDeps()
    runHookWithState(childStopPayload("GATE: PASS tests=3 passed=3 failed=0"), deps)
    assert.deepEqual(runHookWithState(stopPayload(), deps), { action: "allow" })
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "gate-credit", marker: "GATE: PASS tests=3 passed=3 failed=0" },
    ])
  })

  test("a mixed sequence counts only issued re-prompts; a prompt clears the demand", () => {
    const { deps, store } = makeDeps({ readFinalAssistantMessage: () => "no marker" })
    // Bare child: the demand arms.
    runHookWithState(childStopPayload("bare result", "test-runner"), deps)
    // Marker-less stop: one re-prompt is issued (count 1).
    runHookWithState(stopPayload({ transcript_path: "/tmp/t.jsonl" }), deps)
    // A new user prompt clears the demand; a benign stop then allows.
    runHookWithState(promptPayload("status update?"), deps)
    assert.deepEqual(runHookWithState(stopPayload(), deps), { action: "allow" })
    // A second bare child re-arms; the stop carrying the marker earns
    // credit, clears the demand, and allows without a continuation.
    runHookWithState(childStopPayload("bare result again", "test-runner"), deps)
    assert.deepEqual(
      runHookWithState(stopPayload({ transcript_path: "/tmp/t.jsonl", output: GATE_PASS }), deps),
      { action: "allow" },
    )
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop-demand", action: "arm", stage: "test-runner" },
      { type: "stop-continuation", count: 1 },
      // The prompt clears the demand and injects the policy head once.
      { type: "stop-demand", action: "clear" },
      { type: "policy", injected: true },
      { type: "stop-demand", action: "arm", stage: "test-runner" },
      { type: "gate-credit", marker: GATE_PASS },
      { type: "stop-demand", action: "clear" },
    ])
  })

  test("a stop output channel is the transcript: an unreadable stop with no owed marker allows", () => {
    const { deps, store } = makeDeps()
    const verdict = runHookWithState(stopPayload({ transcript_path: "/tmp/t.jsonl" }), deps)
    // The stop output channel is the transcript; the deps' reader returns
    // null (unreadable), and with no armed demand the stop is satisfied
    // without a marker, so the verdict is an allow with no rows.
    assert.deepEqual(verdict, { action: "allow" })
    assert.equal(stateRows(store, "sess-1").length, 0)
  })

  test("an owed unreadable stop consumes continuations up to the terminal cap", () => {
    const { deps, store } = makeDeps()
    // A bare child result arms the demand; the unreadable stop then owes
    // its marker, so each stop consumes one of the two continuations.
    runHookWithState(childStopPayload("bare result", "test-runner"), deps)
    const first = runHookWithState(stopPayload({ transcript_path: "/tmp/t.jsonl" }), deps)
    const second = runHookWithState(stopPayload({ transcript_path: "/tmp/t.jsonl" }), deps)
    assert.equal(first.action, "block")
    assert.equal(second.action, "block")
    if (first.action === "block") assert.match(first.message, /stop continuation 1 of 2/)
    if (second.action === "block") assert.match(second.message, /stop continuation 2 of 2/)
    // Past the cap the block is terminal, not another re-prompt.
    const exhausted = runHookWithState(stopPayload({ transcript_path: "/tmp/t.jsonl" }), deps)
    assert.equal(exhausted.action, "block")
    if (exhausted.action === "block") {
      assert.match(exhausted.message, /stop-continuation cap \(2\) exhausted/)
      assert.equal(exhausted.gate, "review-gate")
    }
    // A new user prompt is the escape even after the cap is exhausted: it
    // clears the armed demand, so user-driven turns resume and the next
    // stop allows without a marker.
    runHookWithState(promptPayload("status update?"), deps)
    assert.deepEqual(runHookWithState(stopPayload(), deps), { action: "allow" })
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop-demand", action: "arm", stage: "test-runner" },
      { type: "stop-continuation", count: 1 },
      { type: "stop-continuation", count: 2 },
      { type: "stop-continuation", count: 3 },
      { type: "stop-demand", action: "clear" },
      { type: "policy", injected: true },
    ])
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

  test("an unreadable child result re-prompts (the child surface keeps its re-prompt)", () => {
    const { deps } = makeDeps()
    const child = runHookWithState(
      { hook_event_name: "SubagentStop", session_id: "sess-1", agent_type: "executor" },
      deps,
    )
    assert.equal(child.action, "block")
    if (child.action === "block") assert.match(child.message, /neither the payload output/)
  })

  test("a bare result of any marker-less leg arms nothing and the stop allows", () => {
    const { deps, store } = makeDeps()
    for (const stage of ["requirements", "planner", "executor", "debugger"]) {
      assert.deepEqual(runHookWithState(childStopPayload("no marker", stage), deps), {
        action: "allow",
      })
    }
    assert.deepEqual(runHookWithState(stopPayload(), deps), { action: "allow" })
    assert.deepEqual(stateRows(store, "sess-1"), [])
  })

  test("a bare test-runner result without its marker still arms", () => {
    const { deps, store } = makeDeps()
    // The test-runner emits a GATE: marker its result could still supply,
    // so a bare result leaves the marker owed and arms the stop demand.
    // The store starts empty, so the single arm row pins this stage's own
    // arming rather than an already-armed demand.
    runHookWithState(childStopPayload("tests ran", "test-runner"), deps)
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop-demand", action: "arm", stage: "test-runner" },
    ])
  })

  test("a bare reviewer or plan-reviewer result without its marker still arms", () => {
    // The reviewer legs emit a VERDICT: marker their result could still
    // supply, so a bare result leaves the marker owed and arms the stop
    // demand. Each stage gets a fresh store, so the single arm row pins
    // that stage's own arming rather than an already-armed demand.
    for (const stage of ["reviewer", "plan-reviewer"]) {
      const { deps, store } = makeDeps()
      runHookWithState(childStopPayload("review notes", stage), deps)
      assert.deepEqual(stateRows(store, "sess-1"), [{ type: "stop-demand", action: "arm", stage }])
    }
  })

  test("a marker-less result while the demand is armed leaves the demand armed", () => {
    const { deps, store } = makeDeps({ readFinalAssistantMessage: () => "no marker" })
    runHookWithState(childStopPayload("bare result", "test-runner"), deps)
    runHookWithState(childStopPayload("spec written", "requirements"), deps)
    const stop = runHookWithState(stopPayload({ transcript_path: "/tmp/t.jsonl" }), deps)
    assert.equal(stop.action, "block")
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop-demand", action: "arm", stage: "test-runner" },
      { type: "stop-continuation", count: 1 },
    ])
  })

  test("a re-fired SubagentStop for an already-credited leg allows without arming", () => {
    // Each runHookWithState call is its own state cycle over the same store,
    // so the re-fire's recognition comes from the replayed leg field, not
    // from in-process memory: the test doubles as the restart-durability
    // proof for a gate-credit leg.
    const { deps, store, telemetry } = makeDeps()
    const leg = { agent_transcript_path: "/tmp/child.jsonl" }
    runHookWithState(childStopPayload(GATE_PASS, "test-runner", leg), deps)
    const refire = runHookWithState(childStopPayload("no marker", "test-runner", leg), deps)
    assert.deepEqual(refire, { action: "allow" })
    assert.deepEqual(telemetry, [{ type: "leg-already-credited", leg: "/tmp/child.jsonl" }])
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "gate-credit", marker: GATE_PASS, leg: "/tmp/child.jsonl" },
    ])
  })

  test("an unreadable re-fire of a credited leg allows instead of re-prompting", () => {
    // The re-fire carries no output channel and the reader seam returns
    // null, so without the recognition this shape re-prompts the child.
    const { deps, telemetry } = makeDeps()
    runHookWithState(
      childStopPayload(GATE_PASS, "test-runner", { agent_transcript_path: "/tmp/child.jsonl" }),
      deps,
    )
    const refire = runHookWithState(
      {
        hook_event_name: "SubagentStop",
        session_id: "sess-1",
        agent_type: "test-runner",
        agent_transcript_path: "/tmp/child.jsonl",
      },
      deps,
    )
    assert.deepEqual(refire, { action: "allow" })
    assert.deepEqual(telemetry, [{ type: "leg-already-credited", leg: "/tmp/child.jsonl" }])
  })

  test("a re-fire that still carries the marker earns no duplicate credit row", () => {
    const { deps, store, telemetry } = makeDeps()
    const leg = { agent_transcript_path: "/tmp/child.jsonl" }
    runHookWithState(childStopPayload(GATE_PASS, "test-runner", leg), deps)
    assert.deepEqual(runHookWithState(childStopPayload(GATE_PASS, "test-runner", leg), deps), {
      action: "allow",
    })
    assert.equal(stateRows(store, "sess-1").length, 1)
    assert.deepEqual(telemetry, [{ type: "leg-already-credited", leg: "/tmp/child.jsonl" }])
  })

  test("a fresh leg of the same stage still arms after another leg was credited", () => {
    const { deps, store } = makeDeps()
    runHookWithState(
      childStopPayload(GATE_PASS, "test-runner", { agent_transcript_path: "/tmp/a.jsonl" }),
      deps,
    )
    runHookWithState(
      childStopPayload("bare result", "test-runner", { agent_transcript_path: "/tmp/b.jsonl" }),
      deps,
    )
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "gate-credit", marker: GATE_PASS, leg: "/tmp/a.jsonl" },
      { type: "stop-demand", action: "arm", stage: "test-runner" },
    ])
  })

  test("a re-fired credited leg leaves a fresh leg's armed demand standing", () => {
    // The under-enforcement half of the re-fire failure mode: recognizing
    // the credited leg's re-fire must not lift the demand a different bare
    // leg armed, so the next marker-less parent stop still re-prompts.
    const { deps, store } = makeDeps()
    runHookWithState(
      childStopPayload(GATE_PASS, "test-runner", { agent_transcript_path: "/tmp/a.jsonl" }),
      deps,
    )
    runHookWithState(
      childStopPayload("bare result", "test-runner", { agent_transcript_path: "/tmp/b.jsonl" }),
      deps,
    )
    assert.deepEqual(
      runHookWithState(
        childStopPayload("no marker", "test-runner", { agent_transcript_path: "/tmp/a.jsonl" }),
        deps,
      ),
      { action: "allow" },
    )
    const stop = runHookWithState(stopPayload({ transcript_path: "/tmp/t.jsonl" }), deps)
    assert.equal(stop.action, "block")
    if (stop.action === "block") assert.match(stop.message, /stop continuation 1 of 2/)
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "gate-credit", marker: GATE_PASS, leg: "/tmp/a.jsonl" },
      { type: "stop-demand", action: "arm", stage: "test-runner" },
      { type: "stop-continuation", count: 1 },
    ])
  })

  test("a credit without an attributable leg keeps today's arming", () => {
    // An empty agent_transcript_path is unattributable exactly like an
    // absent one: the recognition is inert, so the later bare result arms.
    const { deps, store } = makeDeps()
    runHookWithState(
      childStopPayload(GATE_PASS, "test-runner", { agent_transcript_path: "" }),
      deps,
    )
    runHookWithState(childStopPayload("bare result", "test-runner"), deps)
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "gate-credit", marker: GATE_PASS },
      { type: "stop-demand", action: "arm", stage: "test-runner" },
    ])
  })

  test("a re-fired plan-reviewer verdict leg is recognized across a restart", () => {
    // The verdict is credited through the transcript fallback (no direct
    // output), so the journaled verdict row carries the leg; the bare
    // re-fire of the same leg then allows off the replayed set.
    const { deps, store, telemetry } = makeDeps({
      readFinalAssistantMessage: (p) =>
        p === "/tmp/child.jsonl" ? "VERDICT: APPROVE crit=0 high=0 med=0 low=0" : null,
    })
    const leg = { agent_transcript_path: "/tmp/child.jsonl" }
    runHookWithState(childStopPayload(undefined, "plan-reviewer", leg), deps)
    const refire = runHookWithState(childStopPayload("no marker", "plan-reviewer", leg), deps)
    assert.deepEqual(refire, { action: "allow" })
    assert.deepEqual(telemetry, [
      { type: "capture-fallback", reason: "no payload output" },
      { type: "leg-already-credited", leg: "/tmp/child.jsonl" },
    ])
    assert.deepEqual(stateRows(store, "sess-1"), [
      {
        type: "verdict",
        marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
        plan: "",
        leg: "/tmp/child.jsonl",
      },
    ])
  })
})

describe("enforcement wiring: fail-open paths", () => {
  test("a payload without session identity allows without touching state", () => {
    const seen: string[] = []
    const real = makeStore()
    const spied: JournalStore = {
      ...real,
      readEntries: (filter) => {
        seen.push(JSON.stringify(filter ?? null))
        return real.readEntries(filter)
      },
    }
    const { deps } = makeDeps({ store: spied })
    assert.deepEqual(runHookWithState({ hook_event_name: "Stop" }, deps), { action: "allow" })
    assert.deepEqual(seen, [])
  })

  test("statTranscript stats a real file and yields null for a missing one", () => {
    const dir = makeTempDir()
    const file = join(dir, "t.jsonl")
    writeFileSync(file, "x")
    const stat = statTranscript(file)
    assert.ok(stat !== null && stat.size === 1 && typeof stat.mtimeMs === "number")
    assert.equal(statTranscript(join(dir, "missing.jsonl")), null)
  })

  test("a state cycle that cannot run fails open with the overrun row", () => {
    const { deps, telemetry } = makeDeps()
    // The write unit gives up (a budget-bounded busy wait expired), so the
    // cycle returns null and the hook journals the overrun — with the
    // caught error's message, so a storage fault is diagnosable — and
    // allows.
    const broken: EnforceDeps = {
      ...deps,
      store: {
        ...deps.store,
        withImmediateWrite: () => {
          throw new Error("busy timeout")
        },
      },
    }
    assert.deepEqual(runHookWithState(taskPayload(), broken), { action: "allow" })
    assert.deepEqual(telemetry, [{ type: "lock-overrun", budgetMs: 5000, error: "busy timeout" }])
  })

  test("an overrun whose failure carries no Error surfaces its string form", () => {
    const { deps, telemetry } = makeDeps()
    const broken: EnforceDeps = {
      ...deps,
      store: {
        ...deps.store,
        withImmediateWrite: () => {
          throw "disk gone"
        },
      },
    }
    assert.deepEqual(runHookWithState(taskPayload(), broken), { action: "allow" })
    assert.deepEqual(telemetry, [{ type: "lock-overrun", budgetMs: 5000, error: "disk gone" }])
  })

  test("queued telemetry flushes before the overrun row when the cycle faults", () => {
    const { deps, telemetry } = makeDeps({
      readFinalAssistantMessage: (p) =>
        p === "/tmp/child.jsonl" ? "VERDICT: APPROVE crit=0 high=0 med=0 low=0" : null,
    })
    // The write unit commits, then faults: the cycle returns null, so the
    // queued in-cycle rows must still flush (before the overrun row, which
    // journals last) even though the state they describe rolled back.
    const real = deps.store.withImmediateWrite.bind(deps.store)
    const broken: EnforceDeps = {
      ...deps,
      store: {
        ...deps.store,
        withImmediateWrite: (fn) => {
          real(fn)
          throw new Error("post-commit fault")
        },
      },
    }
    assert.deepEqual(
      runHookWithState(
        childStopPayload(undefined, "plan-reviewer", { agent_transcript_path: "/tmp/child.jsonl" }),
        broken,
      ),
      { action: "allow" },
    )
    assert.deepEqual(telemetry, [
      { type: "capture-fallback", reason: "no payload output" },
      { type: "lock-overrun", budgetMs: 5000, error: "post-commit fault" },
    ])
  })

  test("an unmatched agent type short-circuits before any state load", () => {
    const seen: string[] = []
    const real = makeStore()
    const spied: JournalStore = {
      ...real,
      readEntries: (filter) => {
        seen.push(JSON.stringify(filter ?? null))
        return real.readEntries(filter)
      },
    }
    const { deps, telemetry } = makeDeps({ store: spied })
    const verdict = runHookWithState(
      { hook_event_name: "Stop", session_id: "s", agent_type: "nobody" },
      deps,
    )
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(seen, [])
    assert.deepEqual(telemetry, [{ type: "unmatched-agent-type", agentType: "nobody" }])
    // A namespaced unknown type takes the same unmatched branch: the raw
    // string (namespace kept) journals, and the sink is never consulted.
    const namespaced = runHookWithState(
      { hook_event_name: "Stop", session_id: "s", agent_type: "turnstile:nobody" },
      deps,
    )
    assert.deepEqual(namespaced, { action: "allow" })
    assert.deepEqual(seen, [])
    assert.deepEqual(telemetry, [
      { type: "unmatched-agent-type", agentType: "nobody" },
      { type: "unmatched-agent-type", agentType: "turnstile:nobody" },
    ])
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
    const { deps, store } = makeDeps({ readFinalAssistantMessage: () => "no marker" })
    // The stop demand is armed first, so the marker-less stop is denied.
    seedRows(store, "sess-1", [{ type: "stop-demand", action: "arm" }])
    const payload = {
      ...stopPayload({ transcript_path: "/tmp/t.jsonl" }),
      source: "clear",
    }
    const verdict = runHookWithState(payload, deps)
    assert.equal(verdict.action, "block")
  })

  test("a legacy sink with only stop-continuation and gate-credit rows replays soundly", () => {
    const { deps, store } = makeDeps({ readFinalAssistantMessage: () => "no marker" })
    seedRows(store, "sess-1", [
      { type: "gate-credit", marker: GATE_PASS },
      { type: "stop-continuation", count: 3 },
    ])
    // No stop-demand rows: nothing is owed, so the marker-less stop allows
    // (the intended restart semantic; the next child result re-arms).
    assert.deepEqual(runHookWithState(stopPayload(), deps), { action: "allow" })
  })

  test("a seeded stop-demand arm row re-arms across a simulated restart", () => {
    const { deps, store } = makeDeps({ readFinalAssistantMessage: () => "no marker" })
    seedRows(store, "sess-1", [
      { type: "stop-demand", action: "arm" },
      { type: "stop-demand", action: "retire" },
    ])
    // The arm restores the demand (an unknown action row restores nothing);
    // the next marker-less stop re-prompts and appends the counter row.
    const stop = runHookWithState(stopPayload({ transcript_path: "/tmp/t.jsonl" }), deps)
    assert.equal(stop.action, "block")
    if (stop.action === "block") assert.match(stop.message, /stop continuation 1 of 2/)
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop-demand", action: "arm" },
      { type: "stop-demand", action: "retire" },
      { type: "stop-continuation", count: 1 },
    ])
  })

  test("a child result with no agent_type arms without a stage field", () => {
    const { deps, store } = makeDeps()
    runHookWithState(
      { hook_event_name: "SubagentStop", session_id: "sess-1", tool_response: "no marker" },
      deps,
    )
    assert.deepEqual(stateRows(store, "sess-1"), [{ type: "stop-demand", action: "arm" }])
  })
})

/** A UserPromptSubmit payload carrying the given prompt text. */
function promptPayload(prompt: unknown): ClaudeCodePayload {
  return { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt }
}

/** A PreToolUse payload dispatching the Task tool at the given agent. */
function dispatchPayload(agent: string): ClaudeCodePayload {
  return {
    hook_event_name: "PreToolUse",
    session_id: "sess-1",
    tool_name: "Task",
    tool_input: { subagent_type: agent, prompt: "p" },
  }
}

/** The agents block configuring both shipped reviewer names for the ensemble. */
function bothReviewers(): TurnstileConfig["agents"] {
  return { ...defaultConfig({}).agents, reviewerSet: ["reviewer", "reviewer2"] }
}

describe("enforcement wiring: prompt admission", () => {
  test("a UserPromptSubmit prompt injects the policy head exactly once, end to end", () => {
    const { deps, store } = makeDeps()
    const first = runHookWithState(promptPayload("do the task"), deps)
    assert.equal(first.action, "allow")
    assert.ok(first.action === "allow" && typeof first.context === "string")
    assert.match(first.context, /Pipeline order:/)
    // A fresh invocation replays the policy row, so the latch holds.
    const second = runHookWithState(promptPayload("continue"), deps)
    assert.deepEqual(second, { action: "allow" })
    assert.deepEqual(stateRows(store, "sess-1"), [{ type: "policy", injected: true }])
  })

  test("a plan-review reject re-arms the injection for the next task's first prompt", () => {
    const { deps } = makeDeps({ config: { planUserReview: true } })
    runHookWithState(promptPayload("do the task"), deps)
    runHookWithState(dispatchPayload("planner"), deps)
    runHookWithState(promptPayload(`${defaultConfig({}).planReviewRejectMarker} start over`), deps)
    const next = runHookWithState(promptPayload("a fresh task"), deps)
    assert.ok(next.action === "allow" && typeof next.context === "string")
    assert.match(next.context, /Pipeline order:/)
  })

  test("a hostile prompt payload fails open through the admission backstop", () => {
    const { deps, telemetry } = makeDeps()
    const payload = promptPayload("go")
    Object.defineProperty(payload, "prompt", {
      get() {
        throw new Error("hostile getter")
      },
    })
    assert.deepEqual(runHookWithState(payload, deps), { action: "allow" })
    assert.equal(telemetry.length, 1)
    assert.match(
      telemetry[0]!.type === "error" ? telemetry[0]!.error : "",
      /^claude-code admission:/,
    )
  })

  test("the admission backstop stays fail-open even when the telemetry sink is dead", () => {
    const { deps } = makeDeps()
    const dead: EnforceDeps = { ...deps, journalTelemetry: () => void 0 }
    Object.defineProperty(dead, "journalTelemetry", {
      get() {
        throw new Error("sink down")
      },
    })
    const payload = promptPayload("go")
    Object.defineProperty(payload, "prompt", {
      get() {
        throw new Error("hostile getter")
      },
    })
    assert.deepEqual(runHookWithState(payload, dead as EnforceDeps), { action: "allow" })
  })

  test("an unresolvable prompt journals the admission error and allows", () => {
    const { deps, telemetry } = makeDeps()
    assert.deepEqual(
      runHookWithState({ hook_event_name: "UserPromptSubmit", session_id: "sess-1" }, deps),
      { action: "allow" },
    )
    assert.equal(telemetry.length, 1)
    assert.match(
      telemetry[0]!.type === "error" ? telemetry[0]!.error : "",
      /claude-code admission:/,
    )
  })
})

describe("enforcement wiring: user plan review", () => {
  const ACCEPT = defaultConfig({}).planReviewAcceptMarker
  const REJECT = defaultConfig({}).planReviewRejectMarker

  test("a planner dispatch arms the pause while planUserReview is on", () => {
    const { deps, store } = makeDeps({ config: { planUserReview: true } })
    assert.deepEqual(runHookWithState(dispatchPayload("planner"), deps), { action: "allow" })
    assert.deepEqual(stateRows(store, "sess-1"), [{ type: "plan-review", action: "pause" }])
  })

  test("a namespaced planner dispatch arms the pause identically", () => {
    const { deps, store } = makeDeps({ config: { planUserReview: true } })
    assert.deepEqual(runHookWithState(dispatchPayload("turnstile:planner"), deps), {
      action: "allow",
    })
    assert.deepEqual(stateRows(store, "sess-1"), [{ type: "plan-review", action: "pause" }])
  })

  test("the pause arming is inert while planUserReview is off or already pending", () => {
    const { deps, store } = makeDeps({ config: { planUserReview: false } })
    runHookWithState(dispatchPayload("planner"), deps)
    assert.deepEqual(stateRows(store, "sess-1"), [])
    const on = makeDeps({ config: { planUserReview: true } })
    runHookWithState(dispatchPayload("planner"), on.deps)
    runHookWithState(dispatchPayload("planner"), on.deps)
    assert.deepEqual(stateRows(on.store, "sess-1"), [{ type: "plan-review", action: "pause" }])
  })

  test("a replayed pause row blocks a plan-reviewer dispatch in a fresh invocation", () => {
    const { deps } = makeDeps({ config: { planUserReview: true } })
    runHookWithState(dispatchPayload("planner"), deps)
    const verdict = runHookWithState(dispatchPayload("plan-reviewer"), deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") {
      assert.match(verdict.message, new RegExp(ACCEPT))
      assert.match(verdict.message, new RegExp(REJECT))
      assert.equal(verdict.gate, "plan-gate")
    }
  })

  test("the accept literal clears the pause and unblocks the reviewer dispatch", () => {
    const { deps, store } = makeDeps({ config: { planUserReview: true } })
    runHookWithState(dispatchPayload("planner"), deps)
    runHookWithState(promptPayload(`${ACCEPT} looks good`), deps)
    assert.deepEqual(runHookWithState(dispatchPayload("plan-reviewer"), deps), {
      action: "allow",
    })
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "plan-review"),
      [
        { type: "plan-review", action: "pause" },
        { type: "plan-review", action: "accept" },
      ],
    )
  })

  test("the reject literal clears the pause and the approved plan", () => {
    const plansDir = makePlansDir("## Decomposition\n")
    const { deps } = makeDeps({ plansDir, config: { planUserReview: true } })
    runHookWithState(dispatchPayload("planner"), deps)
    runHookWithState(promptPayload(`PLAN APPROVED: plan-a.md`), deps)
    assert.deepEqual(runHookWithState(dispatchPayload("executor"), deps), { action: "allow" })
    runHookWithState(promptPayload(`${REJECT} redo it`), deps)
    assert.equal(runHookWithState(dispatchPayload("executor"), deps).action, "block")
  })

  test("a plan-review reject retires a credited verdict", () => {
    const plansDir = makeMultiDecompPlansDir("a.md", "b.md")
    const { deps } = makeDeps({ plansDir, config: { planUserReview: true } })
    runHookWithState(dispatchPayload("planner"), deps)
    runHookWithState(childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0"), deps)
    runHookWithState(promptPayload(`${REJECT} redo it`), deps)
    assert.equal(runHookWithState(taskPayload(), deps).action, "block")
  })
})

describe("enforcement wiring: human approval and waiver admission", () => {
  test("a PLAN APPROVED prompt satisfies the plan gate for the sole decomposed plan", () => {
    const plansDir = makePlansDir("## Decomposition\n")
    const { deps } = makeDeps({ plansDir })
    assert.equal(runHookWithState(dispatchPayload("executor"), deps).action, "block")
    runHookWithState(promptPayload("PLAN APPROVED: go"), deps)
    assert.deepEqual(runHookWithState(dispatchPayload("executor"), deps), { action: "allow" })
  })

  test("a USER WAIVER prompt scopes the waiver and the replay restores it", () => {
    const { deps, store } = makeDeps()
    runHookWithState(promptPayload("USER WAIVER: only the executor stage"), deps)
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "waiver"),
      [{ type: "waiver", stages: ["executor"] }],
    )
  })
})

describe("enforcement wiring: reviewer ensemble counting", () => {
  test("reviewer dispatches journal the running ensemble count", () => {
    const { deps, store } = makeDeps({ config: { agents: bothReviewers() } })
    runHookWithState(dispatchPayload("reviewer"), deps)
    runHookWithState(dispatchPayload("reviewer2"), deps)
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "ensemble"),
      [
        { type: "ensemble", agent: "reviewer", count: 1 },
        { type: "ensemble", agent: "reviewer2", count: 2 },
      ],
    )
  })

  test("the default reviewer set counts the scalar primary only", () => {
    const { deps, store } = makeDeps()
    runHookWithState(dispatchPayload("reviewer"), deps)
    runHookWithState(dispatchPayload("reviewer2"), deps)
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "ensemble"),
      [{ type: "ensemble", agent: "reviewer", count: 1 }],
    )
  })

  test("a namespaced reviewer dispatch counts toward the ensemble identically", () => {
    const { deps, store } = makeDeps({ config: { agents: bothReviewers() } })
    runHookWithState(dispatchPayload("turnstile:reviewer"), deps)
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "ensemble"),
      [{ type: "ensemble", agent: "reviewer", count: 1 }],
    )
  })

  test("a customized reviewer set decides membership", () => {
    // The custom reviewer name is the debugger stage: configured into the
    // reviewer set, it counts; the scalar primary no longer does.
    const { deps, store } = makeDeps({
      config: { agents: { ...defaultConfig({}).agents, reviewerSet: ["debugger"] } },
    })
    runHookWithState(dispatchPayload("reviewer"), deps)
    runHookWithState(dispatchPayload("debugger"), deps)
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "ensemble"),
      [{ type: "ensemble", agent: "debugger", count: 1 }],
    )
  })

  test("an empty effective reviewer set falls back to the shipped CC names", () => {
    const agents = { ...defaultConfig({}).agents, reviewer: "", reviewerSet: [] }
    const { deps, store } = makeDeps({ config: { agents } })
    runHookWithState(dispatchPayload("reviewer2"), deps)
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "ensemble"),
      [{ type: "ensemble", agent: "reviewer2", count: 1 }],
    )
  })

  test("a non-reviewer dispatch and a replayed counter behave correctly across invocations", () => {
    const { deps, store } = makeDeps({ config: { agents: bothReviewers() } })
    runHookWithState(dispatchPayload("executor"), deps)
    runHookWithState(dispatchPayload("reviewer"), deps)
    // A fresh invocation replays the count max-wins and continues from it.
    runHookWithState(dispatchPayload("reviewer2"), deps)
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "ensemble"),
      [
        { type: "ensemble", agent: "reviewer", count: 1 },
        { type: "ensemble", agent: "reviewer2", count: 2 },
      ],
    )
  })

  test("a waived reviewer dispatch never advances the count", () => {
    const { deps, store } = makeDeps()
    // An unscoped waiver covers every stage: the dispatch is waived.
    runHookWithState(promptPayload("USER WAIVER: let it pass"), deps)
    runHookWithState(dispatchPayload("reviewer"), deps)
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "ensemble"),
      [],
    )
    // A waiver scoped away from the reviewer leaves the count advancing.
    const scoped = makeDeps()
    runHookWithState(promptPayload("USER WAIVER: only the executor stage"), scoped.deps)
    runHookWithState(dispatchPayload("reviewer"), scoped.deps)
    assert.deepEqual(
      stateRows(scoped.store, "sess-1").filter((r) => r.type === "ensemble"),
      [{ type: "ensemble", agent: "reviewer", count: 1 }],
    )
  })

  test("a plan-review reject resets the ensemble count, live and replayed", () => {
    const reject = defaultConfig({}).planReviewRejectMarker
    const { deps, store } = makeDeps({ config: { planUserReview: true } })
    runHookWithState(dispatchPayload("planner"), deps) // arms the pause
    runHookWithState(dispatchPayload("reviewer"), deps)
    runHookWithState(promptPayload(`${reject} start over`), deps) // retires + resets
    // Live: the next counted dispatch starts from 1 again.
    runHookWithState(dispatchPayload("reviewer"), deps)
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "ensemble"),
      [
        { type: "ensemble", agent: "reviewer", count: 1 },
        { type: "ensemble", agent: "reviewer", count: 1 },
      ],
    )
    // Replayed: a sink holding counted rows followed by the reject row
    // restores the reset, so the next dispatch counts from 1.
    const replayed = makeDeps({ config: { planUserReview: true } })
    seedRows(replayed.store, "sess-1", [
      { type: "ensemble", agent: "reviewer", count: 2 },
      { type: "plan-review", action: "reject" },
    ])
    runHookWithState(dispatchPayload("reviewer"), replayed.deps)
    // The appended row (after the seeded ones) carries the post-reset count.
    const appended = stateRows(replayed.store, "sess-1").filter(
      (r) => r.type === "ensemble" && typeof r.count === "number",
    )
    assert.deepEqual(appended.slice(-1), [{ type: "ensemble", agent: "reviewer", count: 1 }])
  })
})

describe("enforcement wiring: replay leniency", () => {
  test("a seeded sink with malformed admission rows replays leniently", () => {
    const plansDir = makePlansDir("## Decomposition\n")
    const { deps, store } = makeDeps({ plansDir })
    seedRows(store, "sess-1", [
      // A plan row that is not an APPROVE restores nothing.
      { type: "plan", result: "BLOCK", plan: "plan-a.md" },
      // A valid APPROVE row restores the approved plan.
      { type: "plan", result: "APPROVE", plan: "plan-a.md" },
      // A waiver row without a stages array restores nothing…
      { type: "waiver", stages: "not-an-array" },
      // …and one with non-string entries restores only the strings.
      { type: "waiver", stages: ["executor", 42, "reviewer"] },
      // An ensemble row without a numeric count restores nothing.
      { type: "ensemble", agent: "reviewer", count: "1" },
    ])
    // The restored approval lets the executor dispatch through.
    assert.deepEqual(runHookWithState(dispatchPayload("executor"), deps), { action: "allow" })
    // The restored waiver is scoped to executor+reviewer, so a reviewer
    // dispatch is waived and journals no ensemble row.
    runHookWithState(dispatchPayload("reviewer"), deps)
    assert.deepEqual(
      stateRows(store, "sess-1").filter(
        (r) => r.type === "ensemble" && typeof r.count === "number",
      ),
      [],
    )
  })

  test("an unbound APPROVE row sets the flag; a later bound row clears it", () => {
    const plansDir = makePlansDir("## Decomposition\n")
    // The unbound row alone leaves the flag set, so the executor block
    // message names the binding requirement.
    const unbound = makeDeps({ plansDir })
    seedRows(unbound.store, "sess-1", [{ type: "plan", result: "APPROVE", plan: "" }])
    const blocked = runHookWithState(dispatchPayload("executor"), unbound.deps)
    assert.equal(blocked.action, "block")
    if (blocked.action === "block") assert.match(blocked.message, /bound to nothing/)
    // A later bound row clears the flag and restores the approved plan, so
    // the same executor dispatch greens the gate after a restart.
    const bound = makeDeps({ plansDir })
    seedRows(bound.store, "sess-1", [
      { type: "plan", result: "APPROVE", plan: "" },
      { type: "plan", result: "APPROVE", plan: "plan-a.md" },
    ])
    assert.deepEqual(runHookWithState(dispatchPayload("executor"), bound.deps), {
      action: "allow",
    })
  })

  test("a replayed plan-review reject clears the unbound flag", () => {
    const plansDir = makePlansDir("## Decomposition\n")
    const { deps, store } = makeDeps({ plansDir })
    seedRows(store, "sess-1", [
      { type: "plan", result: "APPROVE", plan: "" },
      { type: "plan-review", action: "reject" },
    ])
    const verdict = runHookWithState(dispatchPayload("executor"), deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") assert.doesNotMatch(verdict.message, /bound to nothing/)
  })

  test("a non-numeric stop-continuation count stays ignored under an armed demand", () => {
    const { deps, store } = makeDeps({
      readFinalAssistantMessage: () => "no marker",
    })
    seedRows(store, "sess-1", [
      { type: "stop-demand", action: "arm" },
      { type: "stop-continuation", count: "1" },
    ])
    // The armed demand makes the marker-less stop a re-prompt, and the
    // replayed counter stays 0 (the non-numeric count is ignored), so the
    // block names continuation 1 of 2.
    const verdict = runHookWithState(stopPayload({ transcript_path: "/tmp/t.jsonl" }), deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") assert.match(verdict.message, /stop continuation 1 of 2/)
  })

  test("a corrupted waiver row degrades to no waiver, never to unscoped", () => {
    const { deps, store } = makeDeps()
    seedRows(store, "sess-1", [
      // A non-empty stages array with no string entries is corrupted: the
      // row is ignored instead of restoring an unscoped waiver.
      { type: "waiver", stages: [1, 2] },
    ])
    runHookWithState(dispatchPayload("reviewer"), deps)
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "ensemble"),
      [{ type: "ensemble", agent: "reviewer", count: 1 }],
    )
  })

  test("a seeded empty stages array restores the legitimate unscoped waiver", () => {
    const { deps, store } = makeDeps()
    seedRows(store, "sess-1", [{ type: "waiver", stages: [] }])
    runHookWithState(dispatchPayload("reviewer"), deps)
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "ensemble"),
      [],
    )
  })

  test("a seeded credit row with an empty leg restores no credited leg", () => {
    // The empty leg is unattributable (no capture could have earned it), so
    // the replayed set stays empty and a later bare result still arms.
    const { deps, store } = makeDeps()
    seedRows(store, "sess-1", [{ type: "gate-credit", marker: GATE_PASS, leg: "" }])
    runHookWithState(childStopPayload("bare result", "test-runner"), deps)
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "gate-credit", marker: GATE_PASS, leg: "" },
      { type: "stop-demand", action: "arm", stage: "test-runner" },
    ])
  })
})

describe("production deps factory", () => {
  /**
   * Isolates the home and skips the startup guards for a defaultDeps call.
   * @returns The prior env values, restored by {@link restoreHome}.
   */
  function withIsolatedHome(): Map<string, string | undefined> {
    const home = makeTempDir("turnstile-cc-deps-")
    const prev = new Map([
      ["TURNSTILE_HOME", process.env.TURNSTILE_HOME],
      ["TURNSTILE_SKIP_STARTUP_GUARDS", process.env.TURNSTILE_SKIP_STARTUP_GUARDS],
    ])
    process.env.TURNSTILE_HOME = home
    process.env.TURNSTILE_SKIP_STARTUP_GUARDS = "1"
    return prev
  }

  /** Restores the env snapshot taken by {@link withIsolatedHome}. */
  function restoreHome(prev: Map<string, string | undefined>): void {
    for (const [key, value] of prev) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }

  test("readFinalAssistantMessage parses a real transcript file", () => {
    const prev = withIsolatedHome()
    try {
      const dir = makeTempDir()
      const transcript = join(dir, "t.jsonl")
      writeFileSync(
        transcript,
        `${JSON.stringify({ message: { role: "user", content: "hi" } })}\n` +
          `${JSON.stringify({ message: { role: "assistant", content: "GATE: PASS tests=1 passed=1 failed=0" } })}\n`,
      )
      const deps = defaultDeps()
      assert.match(deps.readFinalAssistantMessage(transcript) ?? "", /GATE: PASS/)
    } finally {
      restoreHome(prev)
    }
  })

  test("readFinalAssistantMessage yields null for an unreadable file", () => {
    const prev = withIsolatedHome()
    try {
      const deps = defaultDeps()
      assert.equal(deps.readFinalAssistantMessage(join(makeTempDir(), "missing.jsonl")), null)
    } finally {
      restoreHome(prev)
    }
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
