/**
 * @fileoverview Tests for the Claude Code enforcement wiring: the state-
 * backed two-gate path (`runHookWithState`). Covers the plan gate blocking
 * and allowing through replayed approval state, the verdict credit capturing
 * the sole decomposed plan's name, the review gate's marker capture (a
 * child-surface `PASS`/`APPROVE` marker earns credit, a stop-surface marker
 * is relay-checked against the session's latest child credit and earns
 * nothing on a mismatch, a relayed or captured `VERDICT:
 * BLOCK` journals a valid no-credit verdict row, and a stop never blocks),
 * the re-fire recognition (a re-fired child result for an already-credited
 * leg allows without a duplicate credit row), the transcript fallback
 * channels staying surface-scoped, and every fail-open path (no session
 * key, a cycle that cannot run).
 * The replay assertions double as the SIGKILL-replay contract: state written
 * by one invocation restores in a fresh one.
 */

import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, test } from "node:test"

import { openDatabase, type OpenedDatabase } from "../../../src/journal/db.ts"
import { openConfigStore, openWritableConfigStore } from "../../../src/journal/config-store.ts"
import type { ApprovalRow } from "../../../src/journal/store.ts"
import type { GateVerdict } from "../../../src/adapter/core.ts"
import { appendChainedRowsInTx } from "../../../src/journal/db-journaler.ts"
import type { JournalStore } from "../../../src/journal/store.ts"
import {
  CC_CAPABILITIES_DIGEST,
  journalChildEdgeRow,
  resolveStopAgent,
  runHookWithState,
  statTranscript,
  type EnforceDeps,
} from "../../../src/adapter/claude-code/enforce.ts"
import type { CcApprovalStore } from "../../../src/adapter/claude-code/profile.ts"
import type { CcSnapshotHeader } from "../../../src/adapter/claude-code/db-state.ts"
import {
  createPlansScanCache,
  recordDraftPlan,
  type PlansStorePort,
} from "../../../src/gates/plans-store.ts"
import { createApprovalStore, projectScope } from "../../../src/state/ledger.ts"
import { stageNamesOf, type ClaudeCodePayload } from "../../../src/adapter/claude-code/shim.ts"
import type { ShimTelemetryRow } from "../../../src/adapter/claude-code/shim.ts"
import { sanitizeSessionKey } from "../../../src/adapter/claude-code/identity.ts"
import { normalizeToolTarget } from "../../../src/policy/loop-guard.ts"
import { defaultConfig } from "../../../src/config/config.ts"
import type { TurnstileConfig, AnchorRef } from "../../../src/util/types.ts"
import { defaultDeps } from "../../../claude-code/bin/turnstile-hook.ts"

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
  plans?: PlansFixture
  store?: JournalStore
  readFinalAssistantMessage?: (p: string) => string | null
  transcriptStat?: (p: string) => { size: number; mtimeMs: number } | null
  config?: Partial<TurnstileConfig>
  projectDir?: string
  approvals?: CcApprovalStore
  queueAnchorRefs?: (refs: ReadonlyArray<AnchorRef>) => void
}): { deps: EnforceDeps; telemetry: ShimTelemetryRow[]; store: JournalStore } {
  const store = opts?.store ?? opts?.plans?.store ?? makeStore()
  const { rows, seam } = recordingTelemetry()
  const config = { ...defaultConfig({}), ...opts?.config }
  const projectDir = opts?.projectDir ?? opts?.plans?.projectDir ?? makeTempDir()
  const deps: EnforceDeps = {
    journalTelemetry: seam,
    store,
    projectDir,
    approvals:
      opts?.approvals ??
      createApprovalStore({
        journaler: {
          journal: (row) => rows.push(row as unknown as ShimTelemetryRow),
          store,
          harness: "claude-code",
        },
        approvedPlans: new Map(),
      }),
    readFinalAssistantMessage:
      opts?.readFinalAssistantMessage ??
      (() => {
        return null
      }),
    transcriptStat: opts?.transcriptStat ?? (() => ({ size: 10, mtimeMs: 1 })),
    lockBudgetMs: 5000,
    config,
    stageNames: stageNamesOf(config),
    ...(opts?.queueAnchorRefs ? { queueAnchorRefs: opts.queueAnchorRefs } : {}),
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

/**
 * The child-edge telemetry row an attributed SubagentStop journals (first
 * attribution only): the sanitized leg keyed under the parent session.
 * @param legPath The raw `agent_transcript_path` the stop carried.
 * @param agent The resolved stage the child ran as.
 * @returns The expected telemetry row.
 */
function childEdge(legPath: string, agent: string): ShimTelemetryRow {
  return { type: "child-edge", sessionID: sanitizeSessionKey(legPath), parent: "sess-1", agent }
}

/** One DB-backed plan-store fixture: a temp database and a project dir. */
interface PlansFixture {
  port: PlansStorePort
  store: JournalStore
  projectDir: string
}
/** Creates a plan-store fixture holding one plan with the given body. */
function makePlansDir(body: string, name = "plan-a.md"): PlansFixture {
  const dir = makeTempDir()
  const port: PlansStorePort = {
    harness: "claude-code",
    store: makeStore(),
    journal: () => {},
  }
  recordDraftPlan(port, dir, name, body)
  return { port, store: port.store, projectDir: dir }
}

/** Creates a plan-store fixture holding one decomposed plan per given name. */
function makeMultiDecompPlansDir(...names: string[]): PlansFixture {
  const dir = makeTempDir()
  const port: PlansStorePort = {
    harness: "claude-code",
    store: makeStore(),
    journal: () => {},
  }
  // Distinct bodies: the row key is the content hash, so identical
  // plans would collapse onto one row.
  for (const name of names) recordDraftPlan(port, dir, name, `## Decomposition\n\n- ${name}\n`)
  return { port, store: port.store, projectDir: dir }
}

/** A PreToolUse payload dispatching the plan-reviewer with the given prompt. */
function planReviewerDispatch(prompt: string): Record<string, unknown> {
  return {
    hook_event_name: "PreToolUse",
    session_id: "sess-1",
    tool_name: "Task",
    tool_input: { subagent_type: "plan-reviewer", prompt },
  }
}

/** The spec-region content key the plan store computed for a plan. */
function specKeyOf(fx: PlansFixture, name: string): string {
  return createPlansScanCache(fx.port).get(fx.projectDir).fileKeys.get(name)!
}

/** The last state row of the given type in a session family. */
function lastRow(
  store: JournalStore,
  sessionKey: string,
  type: string,
): Record<string, unknown> | undefined {
  return stateRows(store, sessionKey)
    .filter((r) => r.type === type)
    .at(-1)
}

/** A recording fake approval port: probes answer from a name→state map. */
function fakeApprovals(states: Record<string, string> = {}): {
  port: CcApprovalStore
  recorded: Array<{ name: string; key: string; projectDir: string; provenance?: string }>
  probes: string[]
} {
  const recorded: Array<{ name: string; key: string; projectDir: string; provenance?: string }> = []
  const probes: string[] = []
  return {
    port: {
      planApprovalState: (name) => {
        probes.push(name)
        return (states[name] ?? "absent") as never
      },
      recordPlanApprovalDurable: (name, key, projectDir, provenance) => {
        recorded.push({ name, key, projectDir, provenance })
      },
    },
    recorded,
    probes,
  }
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
    const { deps } = makeDeps({ plans: makePlansDir("## Decomposition\n") })
    const verdict = runHookWithState(taskPayload(), deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") assert.equal(verdict.gate, "plan-gate")
  })

  test("allows a plan-reviewer dispatch while the gate is red (executor-scoped)", () => {
    const { deps } = makeDeps({ plans: makePlansDir("## Decomposition\n") })
    const payload = {
      hook_event_name: "PreToolUse",
      session_id: "sess-1",
      tool_name: "Task",
      tool_input: { subagent_type: "plan-reviewer", prompt: "review the plan" },
    }
    assert.deepEqual(runHookWithState(payload, deps), { action: "allow" })
  })

  test("blocks a namespaced executor dispatch while a decomposed plan lacks approval", () => {
    const { deps } = makeDeps({ plans: makePlansDir("## Decomposition\n") })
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
    const { deps } = makeDeps({ plans: makePlansDir("## Decomposition\n") })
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
      plans: makePlansDir("## Decomposition\n"),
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
    const { deps } = makeDeps({ plans: makePlansDir("## Decomposition\n") })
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

  test("blocks the dispatch when the store holds only a plan without a Decomposition block", () => {
    const { deps } = makeDeps({ plans: makePlansDir("# Plan\nnothing here\n") })
    const verdict = runHookWithState(taskPayload(), deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") assert.equal(verdict.gate, "plan-gate")
  })

  test("a replayed verdict approval allows the dispatch (SIGKILL-replay contract)", () => {
    const fx = makePlansDir("## Decomposition\n")
    const { deps, store } = makeDeps({ plans: fx })
    // One invocation: the plan-reviewer's child result carries the approval.
    const approve = runHookWithState(
      childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0"),
      deps,
    )
    assert.deepEqual(approve, { action: "allow" })
    // The credit row persisted with the sole decomposed plan's name and its
    // approval-time content key.
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop", agent: "executor" },
      {
        type: "verdict",
        marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
        plan: "plan-a.md",
        planKey: specKeyOf(fx, "plan-a.md"),
      },
    ])
    // A fresh invocation (the crashed session restarted) replays the approval.
    assert.deepEqual(runHookWithState(taskPayload(), deps), { action: "allow" })
  })

  test("an approval with zero or multiple decomposed plans stays unnamed", () => {
    const none = makeDeps({ plans: makePlansDir("# no decomposition\n") })
    runHookWithState(childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0"), none.deps)
    const multi = makeDeps({ plans: makeMultiDecompPlansDir("a.md", "b.md") })
    runHookWithState(childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0"), multi.deps)
    const planOf = (d: typeof none): string => {
      const rows = stateRows(d.store, "sess-1")
      const row = rows.find((r) => r.type === "verdict") as { plan?: string } | undefined
      return row?.plan ?? "missing"
    }
    assert.equal(planOf(none), "")
    assert.equal(planOf(multi), "")
  })

  test("a credited verdict allows the executor dispatch without a plan name", () => {
    const fx = makeMultiDecompPlansDir("a.md", "b.md")
    const { deps } = makeDeps({ plans: fx })
    runHookWithState(childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0"), deps)
    assert.deepEqual(runHookWithState(taskPayload(), deps), { action: "allow" })
  })

  test("a non-string dispatch prompt resolves no plan mention", () => {
    const { deps } = makeDeps({ plans: makePlansDir("## Decomposition\n") })
    const payload = {
      hook_event_name: "PreToolUse",
      session_id: "sess-1",
      tool_name: "Task",
      tool_input: { subagent_type: "executor", prompt: 42 },
    }
    assert.equal(runHookWithState(payload, deps).action, "block")
  })

  test("an unnamed verdict row restores credit across a restart", () => {
    const fx = makeMultiDecompPlansDir("a.md", "b.md")
    const { deps, store } = makeDeps({ plans: fx })
    seedRows(store, "sess-1", [
      { type: "verdict", marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0", plan: "" },
    ])
    assert.deepEqual(runHookWithState(taskPayload(), deps), { action: "allow" })
  })

  test("a replayed BLOCK verdict row restores no credit", () => {
    const fx = makeMultiDecompPlansDir("a.md", "b.md")
    const { deps, store } = makeDeps({ plans: fx })
    seedRows(store, "sess-1", [
      { type: "verdict", marker: "VERDICT: BLOCK crit=1 high=0 med=0 low=0", plan: "" },
    ])
    assert.equal(runHookWithState(taskPayload(), deps).action, "block")
  })

  test("a replayed reject after a verdict row keeps the gate red", () => {
    const fx = makeMultiDecompPlansDir("a.md", "b.md")
    const { deps, store } = makeDeps({ plans: fx })
    seedRows(store, "sess-1", [
      { type: "verdict", marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0", plan: "" },
      { type: "plan-review", action: "reject" },
    ])
    assert.equal(runHookWithState(taskPayload(), deps).action, "block")
    // The reject also retires the binding candidates: a later anomalous
    // verdict binds nothing instead of the rejected task's plan.
    runHookWithState(
      childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0", "plan-reviewer"),
      deps,
    )
    assert.equal((lastRow(store, "sess-1", "verdict") as { plan?: string }).plan, "")
  })
})

describe("enforcement wiring: plan-approval binding and durable record", () => {
  test("a plan-reviewer dispatch journals its prompt's plan candidates", () => {
    const fx = makeMultiDecompPlansDir("a.md", "b.md")
    const { deps, store } = makeDeps({ plans: fx })
    runHookWithState(planReviewerDispatch("review .opencode/plans/b.md"), deps)
    assert.deepEqual(lastRow(store, "sess-1", "plan-target"), {
      type: "plan-target",
      candidates: ["b.md"],
      issues: [],
    })
  })

  test("a plan-reviewer dispatch journals its prompt's issue numbers beside the candidates", () => {
    const fx = makeMultiDecompPlansDir("issue-545-work.md", "b.md")
    const { deps, store } = makeDeps({ plans: fx })
    runHookWithState(planReviewerDispatch("review #545 work, see b.md"), deps)
    assert.deepEqual(lastRow(store, "sess-1", "plan-target"), {
      type: "plan-target",
      candidates: ["b.md"],
      issues: ["545"],
    })
  })

  test("a non-plan-reviewer dispatch journals no plan-target row", () => {
    const { deps, store } = makeDeps({ plans: makeMultiDecompPlansDir("a.md") })
    runHookWithState(taskPayload(), deps)
    assert.equal(lastRow(store, "sess-1", "plan-target"), undefined)
    // A promptless plan-reviewer dispatch journals an empty candidates row
    // (the legitimate "the prompt named no plan").
    runHookWithState(planReviewerDispatch(""), deps)
    assert.deepEqual(lastRow(store, "sess-1", "plan-target"), {
      type: "plan-target",
      candidates: [],
      issues: [],
    })
  })

  test("a verdict binds the journaled candidate, journals its key, and flushes the durable row", () => {
    const fx = makeMultiDecompPlansDir("a.md", "b.md")
    const { deps, store, telemetry } = makeDeps({ plans: fx })
    runHookWithState(planReviewerDispatch("review b.md"), deps)
    runHookWithState(
      childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0", "plan-reviewer"),
      deps,
    )
    const row = lastRow(store, "sess-1", "verdict") as { plan?: string; planKey?: string }
    assert.equal(row.plan, "b.md")
    assert.equal(row.planKey, specKeyOf(fx, "b.md"))
    // The flush landed after the cycle committed: the durable record probes
    // live under the CC harness and the deps' project scope.
    assert.equal(
      deps.approvals.planApprovalState(
        "b.md",
        row.planKey ?? "",
        "zz",
        deps.projectDir,
        undefined,
        { rekey: false },
      ),
      "live",
    )
    assert.deepEqual(
      telemetry.filter((r) => r.type === "error"),
      [],
    )
    // A candidates-bound credit journals no plan-binding row (only a
    // fallback-bound or unbound one does).
    assert.deepEqual(
      telemetry.filter((r) => r.type === "plan-binding"),
      [],
    )
  })

  test("the post-commit flush calls the port with the bound name, key, and project dir", () => {
    const fx = makeMultiDecompPlansDir("a.md", "b.md")
    const fake = fakeApprovals()
    const { deps } = makeDeps({ plans: fx, approvals: fake.port })
    runHookWithState(planReviewerDispatch("review b.md"), deps)
    runHookWithState(
      childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0", "plan-reviewer"),
      deps,
    )
    assert.deepEqual(fake.recorded, [
      {
        name: "b.md",
        key: specKeyOf(fx, "b.md"),
        projectDir: deps.projectDir,
        provenance: "reviewer",
      },
    ])
  })

  test("a human prompt approval flushes with provenance human", () => {
    const fx = makePlansDir("## Decomposition\n")
    const fake = fakeApprovals()
    const { deps } = makeDeps({ plans: fx, approvals: fake.port })
    runHookWithState(promptPayload("PLAN APPROVED: plan-a.md"), deps)
    assert.deepEqual(fake.recorded, [
      {
        name: "plan-a.md",
        key: specKeyOf(fx, "plan-a.md"),
        projectDir: deps.projectDir,
        provenance: "human",
      },
    ])
  })
  test("a flushed approval drains from the persisted state and never re-flushes", () => {
    const fx = makePlansDir("## Decomposition\n")
    const fake = fakeApprovals()
    const { deps, store } = makeDeps({ plans: fx, approvals: fake.port })
    // A prior row puts the family head above zero, so the cycle's snapshot
    // seeds the replay-cursor load: without the drain, every later cycle
    // would re-flush the queued approval from that snapshot's state.
    seedRows(store, "sess-1", [{ type: "gate-credit", marker: GATE_PASS, leg: "/tmp/s.jsonl" }])
    runHookWithState(promptPayload("PLAN APPROVED: plan-a.md"), deps)
    assert.equal(fake.recorded.length, 1)
    // The drained snapshot is the family's newest: the cycle's own snapshot
    // header with the post-flush serialization, whose queues are empty.
    const drained = snapshotHeaders(store, "sess-1").at(-1)!
    assert.ok(drained.replayCursor > 0)
    assert.deepEqual(JSON.parse(drained.state!).pendingApprovals, [])
    // The next cycle seeds from the drained snapshot, finds an empty queue,
    // and records nothing further.
    runHookWithState(promptPayload("status update?"), deps)
    assert.equal(fake.recorded.length, 1)
  })
  test("a faulted approval flush stays queued and retries on the next cycle", () => {
    const fx = makePlansDir("## Decomposition\n")
    const fake = fakeApprovals()
    let fail = true
    const port: CcApprovalStore = {
      ...fake.port,
      recordPlanApprovalDurable: (name, key, projectDir, provenance) => {
        if (fail) throw new Error("boom")
        fake.port.recordPlanApprovalDurable(name, key, projectDir, provenance)
      },
    }
    const { deps, store, telemetry } = makeDeps({ plans: fx, approvals: port })
    seedRows(store, "sess-1", [{ type: "gate-credit", marker: GATE_PASS, leg: "/tmp/s.jsonl" }])
    runHookWithState(promptPayload("PLAN APPROVED: plan-a.md"), deps)
    assert.deepEqual(
      telemetry.filter((r) => r.type === "error"),
      [{ type: "error", error: "approval flush: Error: boom" }],
    )
    assert.equal(fake.recorded.length, 0)
    // The entry stayed queued, so the next cycle retries it: at-least-once.
    fail = false
    runHookWithState(promptPayload("status update?"), deps)
    assert.equal(fake.recorded.length, 1)
  })
  test("a drained-snapshot write fault journals and never escapes enforcement", () => {
    const fx = makePlansDir("## Decomposition\n")
    const fake = fakeApprovals()
    const { deps, telemetry } = makeDeps({ plans: fx, approvals: fake.port })
    // The cycle's write unit commits, then the drained snapshot's unit
    // faults: the flush already recorded the approval, so the failure only
    // costs the queue drain (the older snapshot's queues make the next
    // cycle's idempotent flush retry it).
    const real = deps.store.withImmediateWrite.bind(deps.store)
    let calls = 0
    const broken: EnforceDeps = {
      ...deps,
      store: {
        ...deps.store,
        withImmediateWrite: (fn) => {
          calls += 1
          if (calls >= 2) throw new Error("drained-write boom")
          return real(fn)
        },
      },
    }
    assert.equal(
      runHookWithState(promptPayload("PLAN APPROVED: plan-a.md"), broken).action,
      "allow",
    )
    assert.deepEqual(
      telemetry.filter((r) => r.type === "error"),
      [{ type: "error", error: "drained snapshot: Error: drained-write boom" }],
    )
  })
  test("a drained snapshot that closes an epoch queues the ref", () => {
    const fx = makePlansDir("## Decomposition\n")
    const fake = fakeApprovals()
    const queued: unknown[] = []
    const { deps } = makeDeps({
      plans: fx,
      approvals: fake.port,
      config: {
        tamperEvidence: {
          enabled: false,
          anchor: "session-state",
          epochEntries: 2,
          verifyOnSessionEnd: false,
        },
      },
      queueAnchorRefs: (refs) => queued.push(...refs),
    })
    runHookWithState(promptPayload("PLAN APPROVED: plan-a.md"), deps)
    assert.equal(fake.recorded.length, 1)
    assert.ok(queued.length > 0, "the drained snapshot's epoch close was not queued")
  })

  test("an unbound verdict carries no key and queues no durable record", () => {
    const fx = makeMultiDecompPlansDir("a.md", "b.md")
    const fake = fakeApprovals()
    const { deps, store } = makeDeps({ plans: fx, approvals: fake.port })
    // No dispatch capture preceded the verdict: zero candidates and two
    // decomposed plans resolve nothing.
    runHookWithState(
      childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0", "plan-reviewer"),
      deps,
    )
    const row = lastRow(store, "sess-1", "verdict") as { plan?: string; planKey?: string }
    assert.equal(row.plan, "")
    assert.equal("planKey" in row, false)
    assert.deepEqual(fake.recorded, [])
  })

  test("a port fault at flush time journals one error and never escapes", () => {
    const fx = makeMultiDecompPlansDir("a.md")
    const { deps, telemetry } = makeDeps({
      plans: fx,
      approvals: {
        planApprovalState: () => "absent",
        recordPlanApprovalDurable: () => {
          throw new Error("disk gone")
        },
      },
    })
    runHookWithState(
      childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0", "plan-reviewer"),
      deps,
    )
    assert.deepEqual(
      telemetry.filter((r) => r.type === "error"),
      [{ type: "error", error: "approval flush: Error: disk gone" }],
    )
  })

  test("a flush whose telemetry seam also throws stays contained", () => {
    const fx = makeMultiDecompPlansDir("a.md")
    const { deps } = makeDeps({
      plans: fx,
      approvals: {
        planApprovalState: () => "absent",
        recordPlanApprovalDurable: () => {
          throw new Error("disk gone")
        },
      },
    })
    // The port fault and the error-reporting seam both throw: the flush
    // swallows both (the seam is the error reporter; it has nowhere safer
    // to report to) and the verdict stands.
    const broken: EnforceDeps = {
      ...deps,
      journalTelemetry: () => {
        throw new Error("sink down")
      },
    }
    assert.deepEqual(
      runHookWithState(
        childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0", "plan-reviewer"),
        broken,
      ),
      { action: "allow" },
    )
  })

  test("a failed cycle drops its pending durable writes", () => {
    const fx = makeMultiDecompPlansDir("a.md", "b.md")
    const fake = fakeApprovals()
    const { deps } = makeDeps({ plans: fx, approvals: fake.port })
    runHookWithState(planReviewerDispatch("review b.md"), deps)
    // The write unit commits, then faults: the cycle returns null, so the
    // queued durable write drops with the rolled-back rows.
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
    runHookWithState(
      childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0", "plan-reviewer"),
      broken,
    )
    assert.deepEqual(fake.recorded, [])
  })

  test("a replayed candidates array binds the verdict; the arms are lenient", () => {
    const fx = makeMultiDecompPlansDir("a.md", "b.md")
    // Non-string entries filter out; the unique survivor binds.
    const mixed = makeDeps({ plans: fx })
    seedRows(mixed.store, "sess-1", [{ type: "plan-target", candidates: ["b.md", 42] }])
    runHookWithState(
      childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0", "plan-reviewer"),
      mixed.deps,
    )
    assert.equal((lastRow(mixed.store, "sess-1", "verdict") as { plan?: string }).plan, "b.md")
    // A non-array candidates field restores nothing; a later valid row binds.
    const nonArray = makeDeps({ plans: fx })
    seedRows(nonArray.store, "sess-1", [
      { type: "plan-target", candidates: "junk" },
      { type: "plan-target", candidates: ["b.md"] },
    ])
    runHookWithState(
      childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0", "plan-reviewer"),
      nonArray.deps,
    )
    assert.equal((lastRow(nonArray.store, "sess-1", "verdict") as { plan?: string }).plan, "b.md")
    // An empty candidates array is the legitimate last-wins "named no plan".
    const emptied = makeDeps({ plans: fx })
    seedRows(emptied.store, "sess-1", [
      { type: "plan-target", candidates: ["b.md"] },
      { type: "plan-target", candidates: [] },
    ])
    runHookWithState(
      childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0", "plan-reviewer"),
      emptied.deps,
    )
    assert.equal((lastRow(emptied.store, "sess-1", "verdict") as { plan?: string }).plan, "")
    // A replayed issues array restores beside the candidates (string entries
    // only), and a unique issue-number match binds over the candidates.
    const issuePlans = makeMultiDecompPlansDir("issue-545-work.md", "b.md")
    const issued = makeDeps({ plans: issuePlans })
    seedRows(issued.store, "sess-1", [
      { type: "plan-target", candidates: ["b.md"], issues: ["545", 42] },
    ])
    runHookWithState(
      childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0", "plan-reviewer"),
      issued.deps,
    )
    assert.equal(
      (lastRow(issued.store, "sess-1", "verdict") as { plan?: string }).plan,
      "issue-545-work.md",
    )
    // A junk issues array (a regex-metacharacter entry, an overlong digit
    // run) replays to its digit-only subset: the malformed entries are
    // dropped, and the surviving number still binds its unique match.
    const junked = makeDeps({ plans: issuePlans })
    seedRows(junked.store, "sess-1", [
      { type: "plan-target", candidates: ["b.md"], issues: ["5(45", "1234567", "545"] },
    ])
    runHookWithState(
      childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0", "plan-reviewer"),
      junked.deps,
    )
    assert.equal(
      (lastRow(junked.store, "sess-1", "verdict") as { plan?: string }).plan,
      "issue-545-work.md",
    )
  })

  test("an executor dispatch is blocked when the bound plan's content changed", () => {
    const fx = makeMultiDecompPlansDir("a.md", "b.md")
    const { deps, store } = makeDeps({ plans: fx })
    // Seed the approval the way an earlier session left it: the dispatch
    // candidates row and a bound verdict row carrying the approval-time key.
    seedRows(store, "sess-1", [
      { type: "plan-target", candidates: ["b.md"] },
      {
        type: "verdict",
        marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
        plan: "b.md",
        planKey: specKeyOf(fx, "b.md"),
      },
    ])
    // The plan is rewritten in the store: a fresh spec key. Pure replay +
    // scan, the cross-restart shape.
    recordDraftPlan(fx.port, fx.projectDir, "b.md", "## Decomposition\nrewritten\n")
    const verdict = runHookWithState(taskPayload(), deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") {
      assert.equal(verdict.gate, "plan-gate")
      assert.match(verdict.message, /no longer matches its approved content/)
    }
  })

  test("an executor dispatch is blocked when the bound plan's file is gone", () => {
    const fx = makeMultiDecompPlansDir("a.md", "b.md")
    const { deps, store } = makeDeps({ plans: fx })
    seedRows(store, "sess-1", [
      {
        type: "verdict",
        marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
        plan: "b.md",
        planKey: specKeyOf(fx, "b.md"),
      },
    ])
    fx.port.store.deleteApproval("claude-code", projectScope(fx.projectDir), specKeyOf(fx, "b.md"))
    const verdict = runHookWithState(taskPayload(), deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") {
      assert.match(verdict.message, /no longer matches its approved content/)
    }
  })

  test("a bound approval with a matching key greens the gate across a restart", () => {
    const fx = makeMultiDecompPlansDir("a.md", "b.md")
    const { deps, store } = makeDeps({ plans: fx })
    seedRows(store, "sess-1", [
      {
        type: "verdict",
        marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
        plan: "b.md",
        planKey: specKeyOf(fx, "b.md"),
      },
    ])
    assert.deepEqual(runHookWithState(taskPayload(), deps), { action: "allow" })
  })

  test("a human plan row's key replays and a reject retires it", () => {
    const fx = makeMultiDecompPlansDir("a.md", "b.md")
    // A seeded human approval row with a matching key greens the gate.
    const bound = makeDeps({ plans: fx })
    seedRows(bound.store, "sess-1", [
      { type: "plan", result: "APPROVE", plan: "b.md", planKey: specKeyOf(fx, "b.md") },
    ])
    assert.deepEqual(runHookWithState(taskPayload(), bound.deps), { action: "allow" })
    // A reject after the approval retires the task scope, key included.
    const rejected = makeDeps({ plans: fx })
    seedRows(rejected.store, "sess-1", [
      { type: "plan", result: "APPROVE", plan: "b.md", planKey: specKeyOf(fx, "b.md") },
      { type: "plan-review", action: "reject" },
    ])
    assert.equal(runHookWithState(taskPayload(), rejected.deps).action, "block")
  })

  test("a live durable record greens a prompt-named plan after the session credit aged out", () => {
    const fx = makeMultiDecompPlansDir("a.md", "b.md")
    const { deps } = makeDeps({ plans: fx })
    // One session approves b.md (the durable record lands post-commit)…
    runHookWithState(planReviewerDispatch("review b.md"), deps)
    runHookWithState(
      childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0", "plan-reviewer"),
      deps,
    )
    // …and a fresh session (empty replay) dispatches the executor naming the
    // plan: the durable probe greens it without any session credit.
    const fresh = makeDeps({ plans: fx, store: deps.store, projectDir: deps.projectDir })
    const payload = {
      hook_event_name: "PreToolUse",
      session_id: "sess-2",
      tool_name: "Task",
      tool_input: { subagent_type: "executor", prompt: "implement b.md" },
    }
    assert.deepEqual(runHookWithState(payload, fresh.deps), { action: "allow" })
  })
})
describe("enforcement wiring: review gate", () => {
  test("a GATE PASS child result earns a gate-credit row and allows", () => {
    const { deps, store } = makeDeps()
    const verdict = runHookWithState(childStopPayload("GATE: PASS tests=3 passed=3 failed=0"), deps)
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop", agent: "executor" },
      { type: "gate-credit", marker: "GATE: PASS tests=3 passed=3 failed=0" },
    ])
  })

  test("a marker-less child result allows with only its stop row", () => {
    const { deps, store } = makeDeps()
    assert.deepEqual(runHookWithState(childStopPayload("no marker here"), deps), {
      action: "allow",
    })
    assert.deepEqual(stateRows(store, "sess-1"), [{ type: "stop", agent: "executor" }])
  })

  test("a namespaced marker-less child result journals only its stop row", () => {
    const { deps, store } = makeDeps()
    const payload = {
      hook_event_name: "SubagentStop",
      session_id: "sess-1",
      agent_type: "turnstile:requirements",
      tool_response: "no marker",
    }
    assert.deepEqual(runHookWithState(payload, deps), { action: "allow" })
    assert.deepEqual(stateRows(store, "sess-1"), [{ type: "stop", agent: "requirements" }])
  })

  test("a marker-less parent stop allows after a bare child result and a blocked dispatch", () => {
    const { deps, store } = makeDeps({ plans: makePlansDir("## Decomposition\n") })
    runHookWithState(childStopPayload("bare result", "test-runner"), deps)
    assert.equal(runHookWithState(taskPayload(), deps).action, "block") // plan gate, unchanged
    assert.deepEqual(runHookWithState(stopPayload(), deps), { action: "allow" })
    // The blocked dispatch journals no dispatch row: a dispatch the gate
    // blocked never ran a child, so it leaves no attribution entry.
    assert.deepEqual(stateRows(store, "sess-1"), [{ type: "stop", agent: "test-runner" }])
  })

  test("a stop relaying VERDICT: BLOCK journals a no-credit verdict row and allows", () => {
    const { deps, store } = makeDeps({ plans: makePlansDir("## Decomposition\n") })
    const verdict = runHookWithState(
      stopPayload({ output: "VERDICT: BLOCK crit=0 high=1 med=1 low=1" }),
      deps,
    )
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "verdict", marker: "VERDICT: BLOCK crit=0 high=1 med=1 low=1" },
    ])
    assert.equal(runHookWithState(taskPayload(), deps).action, "block") // no approval restored
  })

  test("a child BLOCK result journals the verdict row with its leg", () => {
    const { deps, store } = makeDeps()
    const payload = childStopPayload("VERDICT: BLOCK crit=1 high=0 med=0 low=0", "plan-reviewer", {
      agent_transcript_path: "/tmp/child.jsonl",
    })
    assert.deepEqual(runHookWithState(payload, deps), { action: "allow" })
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop", agent: "plan-reviewer", leg: "/tmp/child.jsonl" },
      {
        type: "verdict",
        marker: "VERDICT: BLOCK crit=1 high=0 med=0 low=0",
        leg: "/tmp/child.jsonl",
      },
    ])
  })

  test("an attributed stop journals one child-edge telemetry row", () => {
    const { deps, telemetry } = makeDeps()
    assert.deepEqual(
      runHookWithState(
        childStopPayload(GATE_PASS, "test-runner", { agent_transcript_path: "/tmp/c.jsonl" }),
        deps,
      ),
      { action: "allow" },
    )
    assert.deepEqual(telemetry[0], childEdge("/tmp/c.jsonl", "test-runner"))
  })

  test("a re-fired stop journals no second child-edge row", () => {
    const { deps, telemetry } = makeDeps()
    const leg = { agent_transcript_path: "/tmp/c.jsonl" }
    runHookWithState(childStopPayload(GATE_PASS, "test-runner", leg), deps)
    runHookWithState(childStopPayload("no marker", "test-runner", leg), deps)
    assert.equal(
      telemetry.filter((r) => r.type === "child-edge").length,
      1,
      "first attribution only",
    )
  })

  test("a non-stage agent stop journals no child-edge row", () => {
    const { deps, telemetry } = makeDeps()
    runHookWithState(
      childStopPayload("no marker", "nobody", { agent_transcript_path: "/tmp/c.jsonl" }),
      deps,
    )
    assert.deepEqual(
      telemetry.filter((r) => r.type === "child-edge"),
      [],
    )
  })

  test("an unattributed stop journals no child-edge row", () => {
    const { deps, telemetry } = makeDeps()
    runHookWithState(childStopPayload(GATE_PASS, "test-runner"), deps)
    assert.deepEqual(
      telemetry.filter((r) => r.type === "child-edge"),
      [],
    )
  })

  test("a stop payload with no session identity journals no child-edge row", () => {
    const { deps, telemetry } = makeDeps()
    // Direct seam: the live entry derives the session key before any gate
    // runs, so the no-identity guard is reachable only here.
    journalChildEdgeRow(
      { hook_event_name: "SubagentStop" },
      deps,
      "test-runner",
      "/tmp/c.jsonl",
      false,
    )
    assert.deepEqual(telemetry, [])
  })

  test("a stop relaying the latest child credit's marker journals the relay row and no duplicate credit", () => {
    // Each runHookWithState call is its own state cycle over the same store,
    // so the relay match comes from replayed rows, not in-process memory.
    const { deps, store, telemetry } = makeDeps()
    runHookWithState(
      childStopPayload(GATE_PASS, "test-runner", { agent_transcript_path: "/tmp/c.jsonl" }),
      deps,
    )
    assert.deepEqual(runHookWithState(stopPayload({ output: GATE_PASS }), deps), {
      action: "allow",
    })
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop", agent: "test-runner", leg: "/tmp/c.jsonl" },
      { type: "gate-credit", marker: GATE_PASS, leg: "/tmp/c.jsonl" },
    ])
    assert.deepEqual(telemetry, [
      childEdge("/tmp/c.jsonl", "test-runner"),
      { type: "stop-credit-relay", kind: "gate", outcome: "relayed" },
    ])
  })

  test("a marker-less stop after a bare child result allows; a prompt injects the policy once", () => {
    const { deps, store, telemetry } = makeDeps()
    // A bare child result journals nothing; the marker-less stop allows.
    runHookWithState(childStopPayload("bare result", "test-runner"), deps)
    assert.deepEqual(runHookWithState(stopPayload(), deps), { action: "allow" })
    // A new user prompt injects the policy head once; a later stop carrying a
    // marker with no child credit behind it allows but earns nothing.
    runHookWithState(promptPayload("status update?"), deps)
    assert.deepEqual(runHookWithState(stopPayload({ output: GATE_PASS }), deps), {
      action: "allow",
    })
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop", agent: "test-runner" },
      { type: "policy", injected: true },
    ])
    assert.deepEqual(telemetry.at(-1), {
      type: "stop-credit-relay",
      kind: "gate",
      outcome: "no-child-credit",
    })
  })

  test("an unreadable stop allows without rows", () => {
    const { deps, store } = makeDeps()
    const verdict = runHookWithState(stopPayload({ transcript_path: "/tmp/t.jsonl" }), deps)
    // The stop output channel is the transcript; the deps' reader returns
    // null (unreadable), and the stop surface never blocks, so the verdict
    // is an allow with no rows.
    assert.deepEqual(verdict, { action: "allow" })
    assert.equal(stateRows(store, "sess-1").length, 0)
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

  test("a bare result of any marker-less leg earns no credit and the stop allows", () => {
    const { deps, store } = makeDeps()
    for (const stage of ["requirements", "planner", "executor", "debugger"]) {
      assert.deepEqual(runHookWithState(childStopPayload("no marker", stage), deps), {
        action: "allow",
      })
    }
    assert.deepEqual(runHookWithState(stopPayload(), deps), { action: "allow" })
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop", agent: "requirements" },
      { type: "stop", agent: "planner" },
      { type: "planner-drop", reason: "no plan-shaped body" },
      { type: "stop", agent: "executor" },
      { type: "stop", agent: "debugger" },
    ])
  })

  test("a re-fired SubagentStop for an already-credited leg allows without a duplicate credit row", () => {
    // Each runHookWithState call is its own state cycle over the same store,
    // so the re-fire's recognition comes from the replayed leg field, not
    // from in-process memory: the test doubles as the restart-durability
    // proof for a gate-credit leg.
    const { deps, store, telemetry } = makeDeps()
    const leg = { agent_transcript_path: "/tmp/child.jsonl" }
    runHookWithState(childStopPayload(GATE_PASS, "test-runner", leg), deps)
    const refire = runHookWithState(childStopPayload("no marker", "test-runner", leg), deps)
    assert.deepEqual(refire, { action: "allow" })
    assert.deepEqual(telemetry, [
      childEdge("/tmp/child.jsonl", "test-runner"),
      { type: "leg-already-credited", leg: "/tmp/child.jsonl" },
    ])
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop", agent: "test-runner", leg: "/tmp/child.jsonl" },
      { type: "gate-credit", marker: GATE_PASS, leg: "/tmp/child.jsonl" },
      { type: "stop", agent: "test-runner", leg: "/tmp/child.jsonl" },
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
    assert.deepEqual(telemetry, [
      childEdge("/tmp/child.jsonl", "test-runner"),
      // The recognition row precedes the parse, whose fallback decision is
      // journaled before it finds no readable channel.
      { type: "leg-already-credited", leg: "/tmp/child.jsonl" },
      { type: "capture-fallback", reason: "no payload output" },
    ])
  })

  test("a re-fire that still carries the marker earns no duplicate credit row", () => {
    const { deps, store, telemetry } = makeDeps()
    const leg = { agent_transcript_path: "/tmp/child.jsonl" }
    runHookWithState(childStopPayload(GATE_PASS, "test-runner", leg), deps)
    assert.deepEqual(runHookWithState(childStopPayload(GATE_PASS, "test-runner", leg), deps), {
      action: "allow",
    })
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop", agent: "test-runner", leg: "/tmp/child.jsonl" },
      { type: "gate-credit", marker: GATE_PASS, leg: "/tmp/child.jsonl" },
      { type: "stop", agent: "test-runner", leg: "/tmp/child.jsonl" },
    ])
    assert.deepEqual(telemetry, [
      childEdge("/tmp/child.jsonl", "test-runner"),
      { type: "leg-already-credited", leg: "/tmp/child.jsonl" },
    ])
  })

  test("a fresh leg of the same stage earns no credit row after another leg was credited", () => {
    const { deps, store } = makeDeps()
    runHookWithState(
      childStopPayload(GATE_PASS, "test-runner", { agent_transcript_path: "/tmp/a.jsonl" }),
      deps,
    )
    assert.deepEqual(
      runHookWithState(
        childStopPayload("bare result", "test-runner", { agent_transcript_path: "/tmp/b.jsonl" }),
        deps,
      ),
      { action: "allow" },
    )
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop", agent: "test-runner", leg: "/tmp/a.jsonl" },
      { type: "gate-credit", marker: GATE_PASS, leg: "/tmp/a.jsonl" },
      { type: "stop", agent: "test-runner", leg: "/tmp/b.jsonl" },
    ])
  })

  test("a re-fired credited leg allows and a following marker-less stop allows too", () => {
    // Recognizing the credited leg's re-fire must not depend on any other
    // leg's state: the re-fire allows, and the parent stop allows with no
    // further rows.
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
    assert.deepEqual(runHookWithState(stopPayload(), deps), { action: "allow" })
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop", agent: "test-runner", leg: "/tmp/a.jsonl" },
      { type: "gate-credit", marker: GATE_PASS, leg: "/tmp/a.jsonl" },
      { type: "stop", agent: "test-runner", leg: "/tmp/b.jsonl" },
      { type: "stop", agent: "test-runner", leg: "/tmp/a.jsonl" },
    ])
  })

  test("a credit without an attributable leg stays unattributed on replay", () => {
    // An empty agent_transcript_path is unattributable exactly like an
    // absent one: the recognition is inert, so a later bare result of the
    // same stage is a fresh result (and journals nothing).
    const { deps, store } = makeDeps()
    runHookWithState(
      childStopPayload(GATE_PASS, "test-runner", { agent_transcript_path: "" }),
      deps,
    )
    runHookWithState(childStopPayload("bare result", "test-runner"), deps)
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop", agent: "test-runner" },
      { type: "gate-credit", marker: GATE_PASS },
      { type: "stop", agent: "test-runner" },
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
      childEdge("/tmp/child.jsonl", "plan-reviewer"),
      { type: "capture-fallback", reason: "no payload output" },
      // The store holds no plan rows, so the credited verdict binds nothing
      // and the unbound binding is journaled.
      {
        type: "plan-binding",
        reason: "unbound",
        candidates: [],
        issues: [],
        plan: "",
      },
      { type: "leg-already-credited", leg: "/tmp/child.jsonl" },
    ])
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop", agent: "plan-reviewer", leg: "/tmp/child.jsonl" },
      {
        type: "verdict",
        marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
        plan: "",
        leg: "/tmp/child.jsonl",
      },
      { type: "stop", agent: "plan-reviewer", leg: "/tmp/child.jsonl" },
    ])
  })

  test("a re-delivered BLOCK on a credited verdict leg journals the BLOCK row", () => {
    // The first delivery credits the APPROVE through the transcript fallback;
    // the re-fire carries a reviewer correction, which must land on the
    // audit trail like a fresh BLOCK while the stop still allows.
    const { deps, store, telemetry } = makeDeps({
      readFinalAssistantMessage: (p) =>
        p === "/tmp/child.jsonl" ? "VERDICT: APPROVE crit=0 high=0 med=0 low=0" : null,
    })
    const leg = { agent_transcript_path: "/tmp/child.jsonl" }
    runHookWithState(childStopPayload(undefined, "plan-reviewer", leg), deps)
    const refire = runHookWithState(
      childStopPayload("VERDICT: BLOCK crit=1 high=0 med=0 low=0", "plan-reviewer", leg),
      deps,
    )
    assert.deepEqual(refire, { action: "allow" })
    assert.deepEqual(telemetry, [
      childEdge("/tmp/child.jsonl", "plan-reviewer"),
      { type: "capture-fallback", reason: "no payload output" },
      { type: "plan-binding", reason: "unbound", candidates: [], issues: [], plan: "" },
      { type: "leg-already-credited", leg: "/tmp/child.jsonl" },
    ])
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop", agent: "plan-reviewer", leg: "/tmp/child.jsonl" },
      {
        type: "verdict",
        marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
        plan: "",
        leg: "/tmp/child.jsonl",
      },
      { type: "stop", agent: "plan-reviewer", leg: "/tmp/child.jsonl" },
      {
        type: "verdict",
        marker: "VERDICT: BLOCK crit=1 high=0 med=0 low=0",
        leg: "/tmp/child.jsonl",
      },
    ])
  })

  test("a re-delivered APPROVE with new counts supersedes the credited verdict", () => {
    const { deps, store, telemetry } = makeDeps()
    const leg = { agent_transcript_path: "/tmp/child.jsonl" }
    runHookWithState(
      childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0", "plan-reviewer", leg),
      deps,
    )
    const refire = runHookWithState(
      childStopPayload("VERDICT: APPROVE crit=2 high=0 med=0 low=0", "plan-reviewer", leg),
      deps,
    )
    assert.deepEqual(refire, { action: "allow" })
    assert.deepEqual(telemetry, [
      childEdge("/tmp/child.jsonl", "plan-reviewer"),
      { type: "plan-binding", reason: "unbound", candidates: [], issues: [], plan: "" },
      { type: "leg-already-credited", leg: "/tmp/child.jsonl" },
      { type: "plan-binding", reason: "unbound", candidates: [], issues: [], plan: "" },
    ])
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop", agent: "plan-reviewer", leg: "/tmp/child.jsonl" },
      {
        type: "verdict",
        marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
        plan: "",
        leg: "/tmp/child.jsonl",
      },
      { type: "stop", agent: "plan-reviewer", leg: "/tmp/child.jsonl" },
      {
        type: "verdict",
        marker: "VERDICT: APPROVE crit=2 high=0 med=0 low=0",
        plan: "",
        leg: "/tmp/child.jsonl",
      },
    ])
  })

  test("a re-delivered different GATE PASS records a superseding gate-credit row", () => {
    const { deps, store, telemetry } = makeDeps()
    const leg = { agent_transcript_path: "/tmp/child.jsonl" }
    runHookWithState(
      childStopPayload("GATE: PASS tests=1 passed=1 failed=0", "test-runner", leg),
      deps,
    )
    const refire = runHookWithState(
      childStopPayload("GATE: PASS tests=3 passed=3 failed=0", "test-runner", leg),
      deps,
    )
    assert.deepEqual(refire, { action: "allow" })
    assert.deepEqual(telemetry, [
      childEdge("/tmp/child.jsonl", "test-runner"),
      { type: "leg-already-credited", leg: "/tmp/child.jsonl" },
    ])
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop", agent: "test-runner", leg: "/tmp/child.jsonl" },
      {
        type: "gate-credit",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
        leg: "/tmp/child.jsonl",
      },
      { type: "stop", agent: "test-runner", leg: "/tmp/child.jsonl" },
      {
        type: "gate-credit",
        marker: "GATE: PASS tests=3 passed=3 failed=0",
        leg: "/tmp/child.jsonl",
      },
    ])
  })

  test("a re-delivered GATE FAIL on a credited leg allows with no new rows", () => {
    // A gate FAIL has no row shape and no effect on a re-fire either: the
    // recognition allows and the dedupe leaves the audit trail untouched.
    const { deps, store, telemetry } = makeDeps()
    const leg = { agent_transcript_path: "/tmp/child.jsonl" }
    runHookWithState(childStopPayload(GATE_PASS, "test-runner", leg), deps)
    const refire = runHookWithState(
      childStopPayload("GATE: FAIL tests=0 passed=0 failed=0", "test-runner", leg),
      deps,
    )
    assert.deepEqual(refire, { action: "allow" })
    assert.deepEqual(telemetry, [
      childEdge("/tmp/child.jsonl", "test-runner"),
      { type: "leg-already-credited", leg: "/tmp/child.jsonl" },
    ])
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop", agent: "test-runner", leg: "/tmp/child.jsonl" },
      { type: "gate-credit", marker: GATE_PASS, leg: "/tmp/child.jsonl" },
      { type: "stop", agent: "test-runner", leg: "/tmp/child.jsonl" },
    ])
  })
})

describe("enforcement wiring: the plans-directory mirror", () => {
  /** A planner delivery whose body carries the H1 form of the Decomposition heading. */
  const PLAN_H1 = "# Decomposition\n- chunk-1: rewrite src/a.ts\n"
  /** Runs one hook call with the process cwd parked at the given dir (the
   * mirror's repo-local plans directory resolves against the cwd), restoring
   * it afterwards. */
  function runHookWithCwd(dir: string, payload: ClaudeCodePayload, deps: EnforceDeps): GateVerdict {
    const prev = process.cwd()
    process.chdir(dir)
    try {
      return runHookWithState(payload, deps)
    } finally {
      process.chdir(prev)
    }
  }

  test("a flushed draft plan mirrors to .opencode/plans/ under its row name", () => {
    const { deps } = makeDeps()
    // The cwd is parked away from the project dir: the mirror resolves
    // against the deps' project dir, not the process working directory.
    const elsewhere = mkdtempSync(join(tmpdir(), "plans-cwd-"))
    try {
      runHookWithCwd(elsewhere, dispatchPayload("planner"), deps)
      runHookWithCwd(elsewhere, childStopPayload(PLAN_H1, ""), deps)
      assert.equal(
        readFileSync(join(deps.projectDir, ".opencode", "plans", "decomposition.md"), "utf8"),
        PLAN_H1,
      )
      assert.equal(existsSync(join(elsewhere, ".opencode")), false, "no mirror at the cwd")
    } finally {
      rmSync(elsewhere, { recursive: true, force: true })
    }
  })

  test("a mirror failure journals the plan-mirror row and never throws", () => {
    const { deps, telemetry } = makeDeps()
    // A regular file where the plans directory belongs: the row records,
    // the mirror write fails open with the shared drop row.
    writeFileSync(join(deps.projectDir, ".opencode"), "not a directory")
    runHookWithCwd(deps.projectDir, dispatchPayload("planner"), deps)
    runHookWithCwd(deps.projectDir, childStopPayload(PLAN_H1, ""), deps)
    assert.ok(
      telemetry.some((r) => r.type === "error" && String(r.error).startsWith("plan-mirror: ")),
    )
    // The failure also rides the parent-visible planner-drop latch: a
    // persisted row the next prompt's admission consumes.
    const drops = stateRows(deps.store, "sess-1").filter((r) => r.type === "planner-drop")
    assert.equal(drops.length, 1)
    assert.match(String(drops[0]!.reason), /^plan mirror failed: /)
  })

  test("a mirror failure with a hostile telemetry seam never escapes the flush", () => {
    const { deps, telemetry } = makeDeps()
    writeFileSync(join(deps.projectDir, ".opencode"), "not a directory")
    // The seam throws on the planner-drop rows only: the plan-mirror row
    // lands, the drop warning's own journaling fails, and the guarded
    // fallback fails too, so the flush swallows both faults.
    const orig = deps.journalTelemetry
    deps.journalTelemetry = (row) => {
      if (String((row as { error?: string }).error).startsWith("planner-drop")) {
        throw new Error("hostile seam")
      }
      orig(row)
    }
    runHookWithCwd(deps.projectDir, dispatchPayload("planner"), deps)
    runHookWithCwd(deps.projectDir, childStopPayload(PLAN_H1, ""), deps)
    assert.ok(
      telemetry.some((r) => r.type === "error" && String(r.error).startsWith("plan-mirror: ")),
    )
  })

  test("a mirror fault that escapes the mirror write never escapes the flush", () => {
    const { deps, telemetry } = makeDeps()
    writeFileSync(join(deps.projectDir, ".opencode"), "not a directory")
    // The seam throws on the plan-mirror row: the drop journal inside
    // mirrorPlanFile throws out of the mirror call, and the flush's per-row
    // guard catches it and journals the flush fault instead.
    const orig = deps.journalTelemetry
    deps.journalTelemetry = (row) => {
      if (String((row as { error?: string }).error).startsWith("plan-mirror")) {
        throw new Error("hostile seam")
      }
      orig(row)
    }
    runHookWithCwd(deps.projectDir, dispatchPayload("planner"), deps)
    runHookWithCwd(deps.projectDir, childStopPayload(PLAN_H1, ""), deps)
    assert.ok(
      telemetry.some(
        (r) => r.type === "error" && String(r.error).startsWith("planner plan flush: "),
      ),
    )
  })

  test("a draft whose row did not land leaves no mirror file behind", () => {
    const real = makeStore()
    // The store fails every read: the flush's recordDraftPlan reports false,
    // so no file is written. (The failure must not be keyed to a call count:
    // one store read costs one approvalsForProject call per scope token, and
    // the token count is platform-dependent — a symlinked tmpdir yields a
    // legacy token beside the canonical one.)
    const store = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === "approvalsForProject") {
          return () => {
            throw new Error("disk gone")
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    })
    const { deps, telemetry } = makeDeps({ store: store as JournalStore })
    runHookWithCwd(deps.projectDir, dispatchPayload("planner"), deps)
    runHookWithCwd(deps.projectDir, childStopPayload(PLAN_H1, ""), deps)
    assert.ok(
      telemetry.some((r) =>
        String((r as { error?: unknown }).error).includes("plan store unreadable"),
      ),
    )
    assert.equal(existsSync(join(deps.projectDir, ".opencode", "plans")), false)
  })
})

describe("enforcement wiring: planner plan capture", () => {
  /** A planner delivery whose body carries the H1 form of the Decomposition heading. */
  const PLAN_H1 = "# Decomposition\n- chunk-1: rewrite src/a.ts\n"
  /** The plan rows the deps' store holds for the deps' project scope. */
  const planRows = (deps: EnforceDeps, store: JournalStore): ApprovalRow[] =>
    store.approvalsForProject("claude-code", projectScope(deps.projectDir))
  test("a planner SubagentStop with an empty agent_type records the delivered plan as a draft", () => {
    const { deps, store } = makeDeps()
    assert.deepEqual(runHookWithState(dispatchPayload("planner"), deps), { action: "allow" })
    assert.deepEqual(runHookWithState(childStopPayload(PLAN_H1, ""), deps), { action: "allow" })
    const rows = planRows(deps, store)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.name, "decomposition.md")
    assert.equal(rows[0]!.plan, PLAN_H1)
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "dispatch" || r.type === "stop"),
      [
        { type: "dispatch", agent: "planner", candidates: [] },
        { type: "stop", agent: "planner" },
      ],
    )
  })
  test("a planner stop titled with an H2 heading records the draft under the derived name", () => {
    const { deps, store } = makeDeps()
    assert.deepEqual(runHookWithState(dispatchPayload("planner"), deps), { action: "allow" })
    // The stop carries no H1 title and the dispatch named no candidate: the
    // H2 title derives the row name, so the draft records instead of
    // dropping with the no-name journal row.
    const body = "## Plan: h2 titled plan\n\n## Decomposition\n- chunk\n"
    assert.deepEqual(runHookWithState(childStopPayload(body, ""), deps), { action: "allow" })
    const rows = planRows(deps, store)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.name, "plan-h2-titled-plan.md")
    assert.equal(rows[0]!.plan, body)
  })
  test("a planner stop whose leg is already credited still records the draft once", () => {
    const { deps, store, telemetry } = makeDeps()
    const leg = { agent_transcript_path: "/tmp/child.jsonl" }
    const output = `GATE: PASS tests=1 passed=1 failed=0\n\n${PLAN_H1}`
    runHookWithState(childStopPayload(output, "planner", leg), deps)
    assert.deepEqual(runHookWithState(childStopPayload(output, "planner", leg), deps), {
      action: "allow",
    })
    // The capture arm runs before the re-fire recognition, so the credited
    // leg's stop still records the draft; the store keeps one row.
    assert.equal(planRows(deps, store).length, 1)
    assert.equal(stateRows(store, "sess-1").filter((r) => r.type === "gate-credit").length, 1)
    assert.deepEqual(telemetry, [
      childEdge("/tmp/child.jsonl", "planner"),
      { type: "leg-already-credited", leg: "/tmp/child.jsonl" },
    ])
  })
  test("a dropped planner delivery journals a visible drop row", () => {
    const { deps, store, telemetry } = makeDeps()
    runHookWithState(dispatchPayload("planner"), deps)
    // An empty-string output drops with the empty-output reason.
    assert.deepEqual(runHookWithState(childStopPayload("", ""), deps), { action: "allow" })
    // An unreadable capture (no output channel, no transcript) drops too:
    // the payload names the planner, so the capture runs without a queue
    // entry. The capture itself never blocks; the review gate's re-prompt
    // for an unreadable child result is its own unchanged verdict.
    const unreadable = runHookWithState(childStopPayload(undefined, "planner"), deps)
    assert.equal(unreadable.action, "block")
    assert.equal(planRows(deps, store).length, 0)
    assert.deepEqual(telemetry, [
      { type: "error", error: "planner plan delivery dropped: empty output" },
      { type: "error", error: "planner plan delivery dropped: unreadable output" },
    ])
  })
  test("a planless planner delivery journals the shape drop row", () => {
    const { deps, store, telemetry } = makeDeps()
    runHookWithState(dispatchPayload("planner"), deps)
    assert.deepEqual(runHookWithState(childStopPayload("prose only, no heading", ""), deps), {
      action: "allow",
    })
    assert.equal(planRows(deps, store).length, 0)
    assert.deepEqual(telemetry, [
      { type: "error", error: "planner plan delivery dropped: no plan-shaped body" },
    ])
  })
  test("a shapeless planner stop arms a one-shot parent warning on the next prompt", () => {
    const { deps, store } = makeDeps()
    // The policy head injects first, so the warned prompt's context isolates
    // the drop warning.
    runHookWithState(promptPayload("start"), deps)
    runHookWithState(childStopPayload("prose only, no heading", "planner"), deps)
    const warned = runHookWithState(promptPayload("continue"), deps)
    assert.ok(warned.action === "allow" && typeof warned.context === "string")
    assert.match(warned.context, /planner plan NOT recorded \(no plan-shaped body\)/)
    assert.ok(!warned.context.includes("Pipeline order:"), "the head latch holds")
    // One-shot: the consumption queued the clear row, so the replayed state
    // warns no more (the next prompt carries no context at all).
    assert.deepEqual(runHookWithState(promptPayload("continue"), deps), { action: "allow" })
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "planner-drop"),
      [
        { type: "planner-drop", reason: "no plan-shaped body" },
        { type: "planner-drop", reason: "" },
      ],
    )
  })
  test("a declaration-bearing planner stop records its plan and arms no warning", () => {
    const { deps, store } = makeDeps()
    runHookWithState(promptPayload("start"), deps)
    const declaration =
      "# Below Trigger\n\nNo decomposition: 3 files, 2 independently testable outcomes (below trigger).\n"
    assert.deepEqual(runHookWithState(childStopPayload(declaration, "planner"), deps), {
      action: "allow",
    })
    const rows = planRows(deps, store)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.plan, declaration)
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "planner-drop"),
      [],
    )
    assert.deepEqual(runHookWithState(promptPayload("continue"), deps), { action: "allow" })
  })
  test("a plan-shaped planner delivery with no resolvable name journals the name drop", () => {
    const { deps, store, telemetry } = makeDeps()
    runHookWithState(dispatchPayload("planner"), deps)
    // The canonical declaration admits the body, no heading derives a name,
    // and the dispatch prompt named no candidate: the delivery drops.
    assert.deepEqual(
      runHookWithState(
        childStopPayload("No decomposition: 1 file, 2 independently testable outcomes.\n", ""),
        deps,
      ),
      {
        action: "allow",
      },
    )
    assert.equal(planRows(deps, store).length, 0)
    assert.deepEqual(telemetry, [
      { type: "error", error: "planner plan delivery dropped: no plan name" },
    ])
  })
  test("a planner stop whose leg transcript path does not stat skips the capture", () => {
    const { deps, store, telemetry } = makeDeps({
      transcriptStat: (p) => (p === "/tmp/ghost.jsonl" ? null : { size: 10, mtimeMs: 1 }),
    })
    runHookWithState(dispatchPayload("planner"), deps)
    // The attributed planner stop re-prompts (the review gate's unreadable
    // verdict semantics are unchanged); the capture itself skips: no plan
    // row, no drop row, no error row, and the missing-leg telemetry only.
    const verdict = runHookWithState(
      childStopPayload(undefined, "planner", { agent_transcript_path: "/tmp/ghost.jsonl" }),
      deps,
    )
    assert.equal(verdict.action, "block")
    assert.equal(planRows(deps, store).length, 0)
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "planner-drop"),
      [],
    )
    assert.deepEqual(
      telemetry.filter((r) => r.type === "error"),
      [],
    )
    for (const row of telemetry) {
      if (row.type === "leg-transcript-missing") assert.equal(row.path, "/tmp/ghost.jsonl")
    }
    assert.ok(telemetry.some((r) => r.type === "leg-transcript-missing"))
  })

  test("a missing-leg planner stop arms no parent warning on the next prompt", () => {
    const { deps, store } = makeDeps({ transcriptStat: () => null })
    runHookWithState(promptPayload("start"), deps)
    runHookWithState(
      childStopPayload(undefined, "planner", { agent_transcript_path: "/tmp/ghost.jsonl" }),
      deps,
    )
    assert.deepEqual(runHookWithState(promptPayload("continue"), deps), { action: "allow" })
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "planner-drop"),
      [],
    )
  })

  test("a missing leg transcript path invalidates the capture even with planless final text", () => {
    const { deps, store, telemetry } = makeDeps({ transcriptStat: () => null })
    runHookWithState(dispatchPayload("planner"), deps)
    runHookWithState(
      childStopPayload(undefined, "planner", {
        agent_transcript_path: "/tmp/ghost.jsonl",
        last_assistant_message: "prose only, no heading",
      }),
      deps,
    )
    assert.equal(planRows(deps, store).length, 0)
    // The capture and the review gate each resolve the transcript channel
    // once, so the missing-leg row appears once per captureText call.
    assert.deepEqual(
      telemetry.filter((r) => r.type === "leg-transcript-missing"),
      [
        { type: "leg-transcript-missing", path: "/tmp/ghost.jsonl" },
        { type: "leg-transcript-missing", path: "/tmp/ghost.jsonl" },
      ],
    )
    assert.deepEqual(
      telemetry.filter((r) => r.type === "error"),
      [],
    )
  })

  test("a child result with a missing leg transcript re-prompts and journals the row", () => {
    const { deps, telemetry } = makeDeps({ transcriptStat: () => null })
    runHookWithState(dispatchPayload("executor"), deps)
    const verdict = runHookWithState(
      childStopPayload(undefined, "executor", { agent_transcript_path: "/tmp/ghost.jsonl" }),
      deps,
    )
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") assert.match(verdict.message, /Emit the required marker/)
    assert.deepEqual(
      telemetry.filter((r) => r.type === "leg-transcript-missing"),
      [{ type: "leg-transcript-missing", path: "/tmp/ghost.jsonl" }],
    )
  })

  test("a re-fired planner SubagentStop records no second draft", () => {
    const { deps, store } = makeDeps()
    runHookWithState(dispatchPayload("planner"), deps)
    runHookWithState(childStopPayload(PLAN_H1, ""), deps)
    assert.deepEqual(runHookWithState(childStopPayload(PLAN_H1, ""), deps), { action: "allow" })
    assert.equal(planRows(deps, store).length, 1)
    // The first stop consumed the planner dispatch entry; the re-fired stop
    // resolves "" and journals its consumed-nothing stop row.
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "stop"),
      [
        { type: "stop", agent: "planner" },
        { type: "stop", agent: "" },
      ],
    )
  })
  test("a planner stop whose only text channel is last_assistant_message records the draft", () => {
    const { deps, store } = makeDeps()
    runHookWithState(dispatchPayload("planner"), deps)
    const stop = childStopPayload(undefined, "planner", { last_assistant_message: PLAN_H1 })
    assert.deepEqual(runHookWithState(stop, deps), { action: "allow" })
    assert.equal(planRows(deps, store).length, 1)
  })
  test("a non-string last_assistant_message is no capture text", () => {
    const { deps, store, telemetry } = makeDeps()
    runHookWithState(dispatchPayload("planner"), deps)
    const stop = childStopPayload(undefined, "planner", { last_assistant_message: 42 })
    assert.equal(runHookWithState(stop, deps).action, "block")
    assert.equal(planRows(deps, store).length, 0)
    assert.deepEqual(telemetry, [
      { type: "error", error: "planner plan delivery dropped: unreadable output" },
    ])
  })
  test("a child result unreadable except for last_assistant_message parses instead of re-prompting", () => {
    const { deps } = makeDeps()
    const stop = childStopPayload(undefined, "executor", {
      agent_transcript_path: "/tmp/child.jsonl",
      last_assistant_message: "GATE: PASS tests=1 passed=1 failed=0",
    })
    assert.deepEqual(runHookWithState(stop, deps), { action: "allow" })
  })
  test("replay consumes a named-agent stop row by agent, not by head", () => {
    const { deps, store } = makeDeps()
    runHookWithState(dispatchPayload("executor"), deps)
    runHookWithState(dispatchPayload("planner"), deps)
    // The planner stop names its agent: replay must remove the planner
    // entry, leaving the older executor entry queued.
    runHookWithState(childStopPayload("no marker", "planner"), deps)
    // An unattributed stop consumes the head: the executor entry survives.
    assert.deepEqual(runHookWithState(childStopPayload("bare", ""), deps), { action: "allow" })
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "stop"),
      [
        { type: "stop", agent: "planner" },
        { type: "stop", agent: "executor" },
      ],
    )
  })
  test("a planner plan flush failure journals and never escapes", () => {
    const real = makeStore()
    const hostile: JournalStore = {
      ...real,
      approvalsForProject: () => {
        throw new Error("boom")
      },
    }
    const { deps, telemetry } = makeDeps({ store: hostile })
    // The capture-time row read fails open (its own error row), and the
    // flush's guarded write journals the flush failure through a seam that
    // only the unreadable-store row trips.
    deps.journalTelemetry = (row) => {
      const error = (row as { error?: unknown }).error
      if (typeof error === "string" && error.includes("plan store unreadable")) {
        throw new Error("seam down")
      }
      telemetry.push(row)
    }
    runHookWithState(dispatchPayload("planner"), deps)
    assert.deepEqual(runHookWithState(childStopPayload(PLAN_H1, ""), deps), { action: "allow" })
    const flushRows = telemetry.filter((r) =>
      String((r as { error?: unknown }).error).includes("planner plan flush"),
    )
    assert.equal(flushRows.length, 1)
  })
  test("a dispatch whose gate verdict is a block journals no dispatch row", () => {
    const { deps, store } = makeDeps({ plans: makePlansDir("## Decomposition\n") })
    assert.equal(runHookWithState(taskPayload(), deps).action, "block")
    // A dispatch the gate blocked never ran a child, so it leaves no
    // attribution entry for a later stop to consume.
    assert.deepEqual(stateRows(store, "sess-1"), [])
  })
  test("a re-delivered planner handback supersedes the draft row latest-wins", () => {
    const { deps, store } = makeDeps()
    const leg = { agent_transcript_path: "/tmp/p.jsonl" }
    runHookWithState(childStopPayload(PLAN_H1, "planner", leg), deps)
    // The revision arrives on the already-seen leg: the capture runs again
    // and the store's supersede rule rewrites the row in place.
    runHookWithState(
      childStopPayload("# Decomposition\n- chunk-19: dispatch caps\n", "planner", leg),
      deps,
    )
    const rows = planRows(deps, store)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.plan, "# Decomposition\n- chunk-19: dispatch caps\n")
  })
  test("a re-delivered planner handback without a plan body journals the drop", () => {
    const { deps, store, telemetry } = makeDeps()
    const leg = { agent_transcript_path: "/tmp/p.jsonl" }
    runHookWithState(childStopPayload(PLAN_H1, "planner", leg), deps)
    assert.deepEqual(
      runHookWithState(childStopPayload("follow-up prose, no plan", "planner", leg), deps),
      {
        action: "allow",
      },
    )
    // The failed re-delivery leaves the prior row intact and journals the
    // standard drop row; it never blocks the stop.
    assert.equal(planRows(deps, store).length, 1)
    assert.deepEqual(telemetry, [
      childEdge("/tmp/p.jsonl", "planner"),
      { type: "error", error: "planner plan delivery dropped: no plan-shaped body" },
    ])
  })
  test("an identical planner re-delivery keeps one row", () => {
    const { deps, store } = makeDeps()
    const leg = { agent_transcript_path: "/tmp/p.jsonl" }
    runHookWithState(childStopPayload(PLAN_H1, "planner", leg), deps)
    runHookWithState(childStopPayload(PLAN_H1, "planner", leg), deps)
    // The same content key re-records idempotently: one row, first text.
    const rows = planRows(deps, store)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.plan, PLAN_H1)
  })
  test("a heading-less planner re-delivery drops with the name reason", () => {
    const { deps, store, telemetry } = makeDeps()
    const leg = { agent_transcript_path: "/tmp/p.jsonl" }
    runHookWithState(childStopPayload(PLAN_H1, "planner", leg), deps)
    // A seen leg holds no dispatch candidates, so the declaration-only body
    // admits but resolves no row name: the delivery drops visibly.
    assert.deepEqual(
      runHookWithState(
        childStopPayload(
          "No decomposition: 1 file, 2 independently testable outcomes.\n",
          "planner",
          leg,
        ),
        deps,
      ),
      {
        action: "allow",
      },
    )
    assert.equal(planRows(deps, store).length, 1)
    assert.deepEqual(telemetry, [
      childEdge("/tmp/p.jsonl", "planner"),
      { type: "error", error: "planner plan delivery dropped: no plan name" },
    ])
  })
  test("a re-fired stop without a resolvable agent neither consumes nor captures again", () => {
    const { deps, store, telemetry } = makeDeps()
    runHookWithState(dispatchPayload("planner"), deps)
    const leg = { agent_transcript_path: "/tmp/a.jsonl" }
    runHookWithState(childStopPayload(PLAN_H1, "", leg), deps)
    // A second planner dispatch queues a fresh entry; the re-fired stop's
    // leg is already seen, so it must not consume or capture from it.
    runHookWithState(dispatchPayload("planner"), deps)
    assert.deepEqual(runHookWithState(childStopPayload(PLAN_H1, "", leg), deps), {
      action: "allow",
    })
    assert.equal(planRows(deps, store).length, 1)
    // A different leg consumes the head: the intervening entry survived.
    assert.deepEqual(
      runHookWithState(
        childStopPayload("bare", "", { agent_transcript_path: "/tmp/b.jsonl" }),
        deps,
      ),
      {
        action: "allow",
      },
    )
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "stop"),
      [
        { type: "stop", agent: "planner", leg: "/tmp/a.jsonl" },
        { type: "stop", agent: "", leg: "/tmp/a.jsonl" },
        { type: "stop", agent: "planner", leg: "/tmp/b.jsonl" },
      ],
    )
    assert.deepEqual(telemetry, [
      childEdge("/tmp/a.jsonl", "planner"),
      childEdge("/tmp/b.jsonl", "planner"),
      { type: "error", error: "planner plan delivery dropped: no plan-shaped body" },
    ])
  })
  test("an unattributed stop with an unreadable capture allows without re-prompting", () => {
    const { deps } = makeDeps()
    // Before attribution existed this shape short-circuited to allow; the
    // empty-type rule must not turn it into a re-prompt block.
    const verdict = runHookWithState(
      { hook_event_name: "SubagentStop", session_id: "sess-1", agent_type: "" },
      deps,
    )
    assert.deepEqual(verdict, { action: "allow" })
  })
  test("resolveStopAgent: a named non-stage agent consumes nothing", () => {
    const { deps } = makeDeps()
    const queue = [{ agent: "planner", candidates: ["p.md"] }]
    const resolved = resolveStopAgent(
      { hook_event_name: "SubagentStop", session_id: "sess-1", agent_type: "nobody" },
      deps,
      { dispatchQueue: queue, consumedStopLegs: new Set<string>() } as Parameters<
        typeof resolveStopAgent
      >[2],
    )
    assert.deepEqual(resolved, { agent: "nobody", candidates: [], seen: false })
    // The queue is untouched: the non-stage name is not a pipeline child.
    assert.deepEqual(queue, [{ agent: "planner", candidates: ["p.md"] }])
  })
  test("a custom-agent dispatch journals no dispatch row", () => {
    const { deps, store, telemetry } = makeDeps()
    const payload = {
      hook_event_name: "PreToolUse",
      session_id: "sess-1",
      tool_name: "Task",
      tool_input: { subagent_type: "Explore", prompt: "p" },
    }
    assert.deepEqual(runHookWithState(payload, deps), { action: "allow" })
    assert.deepEqual(stateRows(store, "sess-1"), [])
    assert.deepEqual(telemetry, [{ type: "unmatched-agent-type", agentType: "Explore" }])
  })
  test("a Task dispatch with an empty subagent_type allows and journals no dispatch row", () => {
    const { deps, store, telemetry } = makeDeps()
    const payload = {
      hook_event_name: "PreToolUse",
      session_id: "sess-1",
      tool_name: "Task",
      tool_input: { subagent_type: "", prompt: "p" },
    }
    assert.deepEqual(runHookWithState(payload, deps), { action: "allow" })
    assert.deepEqual(stateRows(store, "sess-1"), [])
    assert.deepEqual(telemetry, [])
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
      childEdge("/tmp/child.jsonl", "plan-reviewer"),
      { type: "capture-fallback", reason: "no payload output" },
      // The store holds no plan rows, so the credited verdict binds nothing
      // and the unbound binding is journaled.
      {
        type: "plan-binding",
        reason: "unbound",
        candidates: [],
        issues: [],
        plan: "",
      },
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
    const { deps } = makeDeps({ plans: makePlansDir("## Decomposition\n") })
    assert.equal(runHookWithState(taskPayload(), deps).action, "block")
  })

  test("a lifecycle source bumps the persisted epoch without breaking enforcement", () => {
    const { deps, store } = makeDeps()
    const payload = {
      ...stopPayload(),
      source: "clear",
    }
    const verdict = runHookWithState(payload, deps)
    assert.deepEqual(verdict, { action: "allow" })
    // The clear lifecycle event bumps the identity epoch the snapshot
    // header persists: a fresh family starts at epoch 0, so the clear
    // lands at 1.
    const snapshot = store
      .readEntries({ harness: "claude-code", family: "sess-1" })
      .map((row) => JSON.parse(row.payload) as { type?: string; snapshot?: { epoch?: number } })
      .filter((row) => row.type === "cc-snapshot")
      .at(-1)
    assert.equal(snapshot?.snapshot?.epoch, 1)
  })

  test("a stop relaying a recorded APPROVE greens the executor dispatch", () => {
    const fx = makePlansDir("## Decomposition\n")
    const { deps, store, telemetry } = makeDeps({ plans: fx })
    const marker = "VERDICT: APPROVE crit=0 high=0 med=0 low=0"
    // The plan-reviewer's child result earns the verdict credit first.
    runHookWithState(
      childStopPayload(marker, "plan-reviewer", { agent_transcript_path: "/tmp/c.jsonl" }),
      deps,
    )
    // The parent stop relays the same marker: the relay row journals, and no
    // duplicate verdict row is appended (the child's row carries the state).
    assert.deepEqual(runHookWithState(stopPayload({ output: marker }), deps), { action: "allow" })
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop", agent: "plan-reviewer", leg: "/tmp/c.jsonl" },
      {
        type: "verdict",
        marker,
        plan: "plan-a.md",
        planKey: specKeyOf(fx, "plan-a.md"),
        leg: "/tmp/c.jsonl",
      },
    ])
    assert.deepEqual(telemetry, [
      childEdge("/tmp/c.jsonl", "plan-reviewer"),
      // The child result's credit binds the sole decomposed plan through the
      // fallback (no plan-reviewer dispatch journaled candidates), so the
      // fallback binding is journaled before the stop's relay row.
      {
        type: "plan-binding",
        reason: "sole-decomposed",
        candidates: [],
        issues: [],
        plan: "plan-a.md",
      },
      { type: "stop-credit-relay", kind: "verdict", outcome: "relayed" },
    ])
    // The replayed verdict credit greens the executor dispatch.
    assert.deepEqual(runHookWithState(taskPayload(), deps), { action: "allow" })
  })

  test("a fabricated stop APPROVE with no child result earns no credit and keeps the plan gate red", () => {
    const { deps, store, telemetry } = makeDeps({ plans: makePlansDir("## Decomposition\n") })
    const marker = "VERDICT: APPROVE crit=0 high=0 med=0 low=0"
    assert.deepEqual(runHookWithState(stopPayload({ output: marker }), deps), { action: "allow" })
    assert.deepEqual(stateRows(store, "sess-1"), [])
    assert.deepEqual(telemetry, [
      { type: "stop-credit-relay", kind: "verdict", outcome: "no-child-credit" },
    ])
    assert.equal(runHookWithState(taskPayload(), deps).action, "block")
  })

  test("a stop marker that differs from the latest child credit earns nothing", () => {
    const { deps, store, telemetry } = makeDeps()
    runHookWithState(
      childStopPayload(GATE_PASS, "test-runner", { agent_transcript_path: "/tmp/c.jsonl" }),
      deps,
    )
    // Kind mismatch: a stop-carried APPROVE against a latest gate credit.
    assert.deepEqual(
      runHookWithState(stopPayload({ output: "VERDICT: APPROVE crit=0 high=0 med=0 low=0" }), deps),
      { action: "allow" },
    )
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop", agent: "test-runner", leg: "/tmp/c.jsonl" },
      { type: "gate-credit", marker: GATE_PASS, leg: "/tmp/c.jsonl" },
    ])
    assert.deepEqual(telemetry.at(-1), {
      type: "stop-credit-relay",
      kind: "verdict",
      outcome: "marker-mismatch",
    })
    // Same kind, different counts: the marker text must match exactly.
    assert.deepEqual(
      runHookWithState(stopPayload({ output: "GATE: PASS tests=9 passed=9 failed=0" }), deps),
      { action: "allow" },
    )
    assert.deepEqual(telemetry.at(-1), {
      type: "stop-credit-relay",
      kind: "gate",
      outcome: "marker-mismatch",
    })
  })

  test("a stop relaying an older child's marker is denied when a newer child credit exists", () => {
    const { deps, store, telemetry } = makeDeps()
    runHookWithState(
      childStopPayload("GATE: PASS tests=3 passed=3 failed=0", "test-runner", {
        agent_transcript_path: "/tmp/a.jsonl",
      }),
      deps,
    )
    runHookWithState(
      childStopPayload("GATE: PASS tests=5 passed=5 failed=0", "test-runner", {
        agent_transcript_path: "/tmp/b.jsonl",
      }),
      deps,
    )
    // The relay target is the newest credit row (last-wins over the
    // chronological replay), so the older marker is denied.
    assert.deepEqual(
      runHookWithState(stopPayload({ output: "GATE: PASS tests=3 passed=3 failed=0" }), deps),
      { action: "allow" },
    )
    assert.deepEqual(telemetry.at(-1), {
      type: "stop-credit-relay",
      kind: "gate",
      outcome: "marker-mismatch",
    })
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop", agent: "test-runner", leg: "/tmp/a.jsonl" },
      { type: "gate-credit", marker: "GATE: PASS tests=3 passed=3 failed=0", leg: "/tmp/a.jsonl" },
      { type: "stop", agent: "test-runner", leg: "/tmp/b.jsonl" },
      { type: "gate-credit", marker: "GATE: PASS tests=5 passed=5 failed=0", leg: "/tmp/b.jsonl" },
    ])
  })

  test("a legless child credit still satisfies the stop relay", () => {
    const { deps, store, telemetry } = makeDeps()
    runHookWithState(
      childStopPayload(GATE_PASS, "test-runner", { agent_transcript_path: "" }),
      deps,
    )
    assert.deepEqual(runHookWithState(stopPayload({ output: GATE_PASS }), deps), {
      action: "allow",
    })
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop", agent: "test-runner" },
      { type: "gate-credit", marker: GATE_PASS },
    ])
    assert.deepEqual(telemetry, [{ type: "stop-credit-relay", kind: "gate", outcome: "relayed" }])
  })

  test("a decorated relayed marker matches the plain recorded one", () => {
    const { deps, telemetry } = makeDeps()
    runHookWithState(
      childStopPayload(GATE_PASS, "test-runner", { agent_transcript_path: "/tmp/c.jsonl" }),
      deps,
    )
    assert.deepEqual(runHookWithState(stopPayload({ output: `\`${GATE_PASS}\`` }), deps), {
      action: "allow",
    })
    assert.deepEqual(telemetry, [
      childEdge("/tmp/c.jsonl", "test-runner"),
      { type: "stop-credit-relay", kind: "gate", outcome: "relayed" },
    ])
  })

  test("a hostile credit row never becomes the stop relay's target", () => {
    const { deps, telemetry } = makeDeps()
    seedRows(deps.store, "sess-1", [
      { type: "gate-credit", marker: GATE_PASS, leg: "/tmp/c.jsonl" },
      { type: "gate-credit", marker: 42 },
      { type: "gate-credit", marker: "" },
    ])
    // The non-string and empty markers restore nothing, so the valid row
    // stays the relay target and the stop's marker still matches.
    assert.deepEqual(runHookWithState(stopPayload({ output: GATE_PASS }), deps), {
      action: "allow",
    })
    assert.deepEqual(telemetry, [{ type: "stop-credit-relay", kind: "gate", outcome: "relayed" }])
  })

  test("legacy stop-demand and stop-continuation rows replay as inert", () => {
    const { deps, store } = makeDeps()
    seedRows(store, "sess-1", [
      { type: "gate-credit", marker: GATE_PASS },
      { type: "stop-demand", action: "arm" },
      { type: "stop-demand", action: "retire" },
      { type: "stop-continuation", count: 3 },
    ])
    // The retired families carry no gate state: the stop allows and no new
    // rows are appended (the legacy rows stay unread, audit-only).
    assert.deepEqual(runHookWithState(stopPayload(), deps), { action: "allow" })
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "gate-credit", marker: GATE_PASS },
      { type: "stop-demand", action: "arm" },
      { type: "stop-demand", action: "retire" },
      { type: "stop-continuation", count: 3 },
    ])
  })

  test("a child result with no agent_type allows with only its unattributed stop row", () => {
    const { deps, store } = makeDeps()
    assert.deepEqual(
      runHookWithState(
        { hook_event_name: "SubagentStop", session_id: "sess-1", tool_response: "no marker" },
        deps,
      ),
      { action: "allow" },
    )
    assert.deepEqual(stateRows(store, "sess-1"), [{ type: "stop", agent: "" }])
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

/** A PreToolUse Task dispatch carrying a custom prompt for the given agent. */
function dispatchPromptPayload(agent: string, prompt: string): ClaudeCodePayload {
  return {
    hook_event_name: "PreToolUse",
    session_id: "sess-1",
    tool_name: "Task",
    tool_input: { subagent_type: agent, prompt },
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
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "plan-review", action: "pause" },
      { type: "dispatch", agent: "planner", candidates: [] },
    ])
  })

  test("a namespaced planner dispatch arms the pause identically", () => {
    const { deps, store } = makeDeps({ config: { planUserReview: true } })
    assert.deepEqual(runHookWithState(dispatchPayload("turnstile:planner"), deps), {
      action: "allow",
    })
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "plan-review", action: "pause" },
      { type: "dispatch", agent: "planner", candidates: [] },
    ])
  })

  test("the pause arming is inert while planUserReview is off or already pending", () => {
    const { deps, store } = makeDeps({ config: { planUserReview: false } })
    runHookWithState(dispatchPayload("planner"), deps)
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "dispatch", agent: "planner", candidates: [] },
    ])
    const on = makeDeps({ config: { planUserReview: true } })
    runHookWithState(dispatchPayload("planner"), on.deps)
    runHookWithState(dispatchPayload("planner"), on.deps)
    assert.deepEqual(stateRows(on.store, "sess-1"), [
      { type: "plan-review", action: "pause" },
      { type: "dispatch", agent: "planner", candidates: [] },
      { type: "dispatch", agent: "planner", candidates: [] },
    ])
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
    const fx = makePlansDir("## Decomposition\n")
    const { deps } = makeDeps({ plans: fx, config: { planUserReview: true } })
    runHookWithState(dispatchPayload("planner"), deps)
    runHookWithState(promptPayload(`PLAN APPROVED: plan-a.md`), deps)
    assert.deepEqual(runHookWithState(dispatchPayload("executor"), deps), { action: "allow" })
    runHookWithState(promptPayload(`${REJECT} redo it`), deps)
    assert.equal(runHookWithState(dispatchPayload("executor"), deps).action, "block")
  })

  test("a plan-review reject retires a credited verdict", () => {
    const fx = makeMultiDecompPlansDir("a.md", "b.md")
    const { deps } = makeDeps({ plans: fx, config: { planUserReview: true } })
    runHookWithState(dispatchPayload("planner"), deps)
    runHookWithState(childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0"), deps)
    runHookWithState(promptPayload(`${REJECT} redo it`), deps)
    assert.equal(runHookWithState(taskPayload(), deps).action, "block")
  })
})

describe("enforcement wiring: human approval and waiver admission", () => {
  test("a PLAN APPROVED prompt satisfies the plan gate for the sole decomposed plan", () => {
    const fx = makePlansDir("## Decomposition\n")
    const { deps } = makeDeps({ plans: fx })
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

describe("enforcement wiring: deferred plan ingestion", () => {
  /** The plan rows recorded for the deps' project scope. */
  function planRows(store: JournalStore, projectDir: string): ApprovalRow[] {
    return store.approvalsForProject("claude-code", projectScope(projectDir))
  }

  test("an approval prompt carrying an externally supplied decomposed plan records the row and binds first statement", () => {
    // An empty store: the plan is named and carried by the approval prompt
    // itself, so the ingestion must land through the post-commit flush (a
    // nested write inside the cycle's write unit would fail silently) and
    // the approval must still bind on the first statement.
    const { deps, telemetry, store } = makeDeps()
    const plan = "## Decomposition\n\n- chunk-1\n"
    runHookWithState(promptPayload(`PLAN APPROVED: fix-plan.md\n\n${plan}`), deps)
    const row = planRows(store, deps.projectDir).find((r) => r.name === "fix-plan.md")
    assert.ok(row, "the plan row landed")
    assert.ok(row.plan?.includes("chunk-1"), "the row carries the plan body")
    assert.deepEqual(
      telemetry.filter(
        (r) => r.type === "error" && String(r.error).includes("plan store unreadable"),
      ),
      [],
      "no transaction-nesting error was journaled",
    )
    // The bound approval greens the executor dispatch naming the plan.
    assert.deepEqual(
      runHookWithState(dispatchPromptPayload("executor", "proceed with fix-plan.md"), deps),
      { action: "allow" },
    )
  })

  test("a blocked plan-reviewer dispatch still lands its echoed plan row", () => {
    const { deps, store } = makeDeps({ config: { planUserReview: true } })
    runHookWithState(dispatchPayload("planner"), deps)
    const prompt = "review it\n```md\n# Fix plan\n\n## Decomposition\n\n- chunk-1\n```\n"
    const verdict = runHookWithState(planReviewerDispatch(prompt), deps)
    assert.equal(verdict.action, "block", "the plan-review pause still fires")
    assert.ok(
      planRows(store, deps.projectDir).some((r) => r.name === "fix-plan.md"),
      "the echoed plan row landed post-commit",
    )
  })

  test("a planless plan-reviewer dispatch records no plan row", () => {
    const { deps, store } = makeDeps({ config: { planUserReview: true } })
    runHookWithState(dispatchPayload("planner"), deps)
    assert.equal(runHookWithState(planReviewerDispatch("p"), deps).action, "block")
    assert.equal(planRows(store, deps.projectDir).length, 0)
  })

  test("a failed cycle drops its queued plan ingestions", () => {
    const { deps, store } = makeDeps()
    // The write unit commits, then faults: the cycle returns null, so the
    // queued ingestion drops with the rolled-back rows.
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
    assert.equal(
      runHookWithState(promptPayload("PLAN APPROVED: fix.md\n\n## Decomposition\n\n- c\n"), broken)
        .action,
      "allow",
    )
    assert.equal(planRows(store, deps.projectDir).length, 0, "no plan row landed")
  })

  test("a hostile telemetry seam cannot escape the plan ingestion flush", () => {
    // The plan-store reads fail (so the flush's write faults) and the
    // error-reporting seam throws too: the flush swallows both and the
    // verdict stands.
    const real = makeStore()
    const store = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === "approvalsForProject") {
          return () => {
            throw new Error("disk gone")
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    })
    const { deps } = makeDeps({ store: store as JournalStore })
    let seamThrows = 0
    const broken: EnforceDeps = {
      ...deps,
      journalTelemetry: () => {
        seamThrows += 1
        throw new Error("sink down")
      },
    }
    assert.equal(
      runHookWithState(promptPayload("PLAN APPROVED: fix.md\n\n## Decomposition\n\n- c\n"), broken)
        .action,
      "allow",
    )
    assert.ok(seamThrows > 0, "the flush attempted its error row through the seam")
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

  test("the default reviewer set counts the scalar primary and the second reviewer", () => {
    const { deps, store } = makeDeps()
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
    const fx = makePlansDir("## Decomposition\n")
    const { deps, store } = makeDeps({ plans: fx })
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
    const fx = makePlansDir("## Decomposition\n")
    // The unbound row alone leaves the flag set, so the executor block
    // message names the binding requirement.
    const unbound = makeDeps({ plans: fx })
    seedRows(unbound.store, "sess-1", [{ type: "plan", result: "APPROVE", plan: "" }])
    const blocked = runHookWithState(dispatchPayload("executor"), unbound.deps)
    assert.equal(blocked.action, "block")
    if (blocked.action === "block") assert.match(blocked.message, /bound to nothing/)
    // A later bound row clears the flag and restores the approved plan, so
    // the same executor dispatch greens the gate after a restart.
    const bound = makeDeps({ plans: fx })
    seedRows(bound.store, "sess-1", [
      { type: "plan", result: "APPROVE", plan: "" },
      { type: "plan", result: "APPROVE", plan: "plan-a.md" },
    ])
    assert.deepEqual(runHookWithState(dispatchPayload("executor"), bound.deps), {
      action: "allow",
    })
  })

  test("a replayed plan-review reject clears the unbound flag", () => {
    const fx = makePlansDir("## Decomposition\n")
    const { deps, store } = makeDeps({ plans: fx })
    seedRows(store, "sess-1", [
      { type: "plan", result: "APPROVE", plan: "" },
      { type: "plan-review", action: "reject" },
    ])
    const verdict = runHookWithState(dispatchPayload("executor"), deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") assert.doesNotMatch(verdict.message, /bound to nothing/)
  })

  test("a non-numeric stop-continuation count replays as inert", () => {
    const { deps, store } = makeDeps()
    seedRows(store, "sess-1", [
      { type: "stop-demand", action: "arm" },
      { type: "stop-continuation", count: "1" },
    ])
    // The retired families carry no gate state (a malformed field least of
    // all), so the marker-less stop allows and no new rows are appended.
    assert.deepEqual(runHookWithState(stopPayload(), deps), { action: "allow" })
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "stop-demand", action: "arm" },
      { type: "stop-continuation", count: "1" },
    ])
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

  test("a seeded dispatch row with hostile fields replays leniently", () => {
    // The attribution queue restores "" for a non-string agent and keeps
    // only the string entries of a hostile candidates array, so a corrupted
    // row cannot poison the stop-side attribution.
    const { deps, store } = makeDeps()
    seedRows(store, "sess-1", [
      { type: "dispatch", agent: 42, candidates: "nope" },
      { type: "dispatch", agent: "planner", candidates: ["a.md", 7] },
      // A hostile stop row consumes by its restored "" agent (the head).
      { type: "stop", agent: 42 },
    ])
    assert.deepEqual(runHookWithState(childStopPayload("bare", ""), deps), { action: "allow" })
    // The hostile stop row consumed the head (its agent restored as ""),
    // so the live unattributed stop consumed the planner entry next.
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "stop"),
      // The seeded hostile row stays on the audit trail as written; the
      // live unattributed stop consumed the planner entry.
      [
        { type: "stop", agent: 42 },
        { type: "stop", agent: "planner" },
      ],
    )
  })
  test("a seeded credit row with an empty leg restores no credited leg", () => {
    // The empty leg is unattributable (no capture could have earned it), so
    // the replayed set stays empty and a later bare result of the same stage
    // is a fresh result (and journals nothing).
    const { deps, store } = makeDeps()
    seedRows(store, "sess-1", [{ type: "gate-credit", marker: GATE_PASS, leg: "" }])
    runHookWithState(childStopPayload("bare result", "test-runner"), deps)
    assert.deepEqual(stateRows(store, "sess-1"), [
      { type: "gate-credit", marker: GATE_PASS, leg: "" },
      { type: "stop", agent: "test-runner" },
    ])
  })
})

describe("enforcement wiring: bash-run evidence routing", () => {
  test("a Bash PostToolUse payload routes to the evidence arm, not the review gate", () => {
    // The marker-shaped tool response would earn gate credit had the payload
    // reached the review gate; the evidence arm journals the observation and
    // the state cycle never runs (nothing persists).
    const { deps, telemetry, store } = makeDeps()
    const verdict = runHookWithState(
      {
        hook_event_name: "PostToolUse",
        session_id: "sess-1",
        tool_name: "Bash",
        tool_input: { command: "npm test" },
        tool_response: { exit: 0, stdout: `done\n${GATE_PASS}` },
      },
      deps,
    )
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(telemetry, [
      {
        type: "tool-cycle",
        sessionID: "sess-1",
        tool: "Bash",
        target: normalizeToolTarget("Bash", { command: "npm test" }),
      },
      { type: "evidence", sessionID: "sess-1", event: "observed", exit: 0 },
    ])
    assert.deepEqual(stateRows(store, "sess-1"), [])
  })

  test("a Bash PostToolUse payload with no observable exit journals the skip row", () => {
    // The documented Bash tool response carries no exit field: the run is
    // diagnosable (a skip row naming the gap) without a fabricated observation.
    const { deps, telemetry } = makeDeps()
    const verdict = runHookWithState(
      {
        hook_event_name: "PostToolUse",
        session_id: "sess-1",
        tool_name: "Bash",
        tool_input: { command: "npm test" },
        tool_response: { stdout: "hi", stderr: "", interrupted: false, isImage: false },
      },
      deps,
    )
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(telemetry, [
      {
        type: "tool-cycle",
        sessionID: "sess-1",
        tool: "Bash",
        target: normalizeToolTarget("Bash", { command: "npm test" }),
      },
      { type: "evidence-capture-skip", reason: "no-exit-in-tool-response" },
    ])
  })

  test("a latched tool-loop target blocks the PostToolUse before the evidence arm", () => {
    // The prior suspension row latches the target: the block verdict returns
    // before the evidence arm runs (no evidence row, no state cycle), and the
    // latch itself writes nothing new.
    const { deps, store, telemetry } = makeDeps()
    seedRows(store, "sess-1", [
      {
        type: "blocked",
        sessionID: "sess-1",
        tool: "Bash",
        reason: "tool-loop-suspended",
        kind: "tool",
        target: normalizeToolTarget("Bash", { command: "npm test" }),
        cycles: 9,
        threshold: 8,
      },
    ])
    const verdict = runHookWithState(
      {
        hook_event_name: "PostToolUse",
        session_id: "sess-1",
        tool_name: "Bash",
        tool_input: { command: "npm test" },
        tool_response: { exit: 0, stdout: `done\n${GATE_PASS}` },
      },
      deps,
    )
    assert.equal(verdict.action, "block")
    assert.ok(
      verdict.action === "block" && verdict.message.startsWith("[turnstile] loop suspended:"),
    )
    assert.deepEqual(telemetry, [])
    assert.deepEqual(stateRows(store, "sess-1"), [
      {
        type: "blocked",
        tool: "Bash",
        reason: "tool-loop-suspended",
        kind: "tool",
        target: normalizeToolTarget("Bash", { command: "npm test" }),
        cycles: 9,
        threshold: 8,
      },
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

  test("defaultDeps wires a working approval port and the resolved project dir", () => {
    const dir = makeTempDir()
    const prev = withIsolatedHome()
    const prevProject = process.env.CLAUDE_PROJECT_DIR
    process.env.CLAUDE_PROJECT_DIR = dir
    try {
      const deps = defaultDeps()
      assert.equal(deps.projectDir, dir)
      // The port records and probes against the real journal database under
      // the CC harness.
      const key = "a".repeat(64)
      deps.approvals.recordPlanApprovalDurable("plan-a.md", key, deps.projectDir)
      assert.equal(
        deps.approvals.planApprovalState("plan-a.md", key, "zz", deps.projectDir),
        "live",
      )
    } finally {
      restoreHome(prev)
      if (prevProject === undefined) delete process.env.CLAUDE_PROJECT_DIR
      else process.env.CLAUDE_PROJECT_DIR = prevProject
    }
  })

  test("defaultDeps prunes a stale retired-key config row and keeps live rows", () => {
    const prev = withIsolatedHome()
    try {
      const home = process.env.TURNSTILE_HOME!
      // Seed the rows directly through the writable store: writeUserConfigRow
      // rejects retired keys by design, so the stale row is put as the
      // migration would have left it (layer "migrated").
      const writable = openWritableConfigStore(home)
      writable.store.putConfigRow({
        scope: "user",
        key: "journalPerSession",
        value: "false",
        layer: "migrated",
        updatedAt: "2026-01-01T00:00:00.000Z",
      })
      writable.store.putConfigRow({
        scope: "user",
        key: "maxReviewerRounds",
        value: "2",
        layer: "db",
        updatedAt: "2026-01-01T00:00:00.000Z",
      })
      writable.close()
      defaultDeps()
      const reader = openConfigStore(home)!
      opened.push(reader)
      assert.deepEqual(
        reader.store.configRows("user").map((r) => r.key),
        ["maxReviewerRounds"],
        "the retired-key row is pruned and the live row survives",
      )
      // The ordering contract on the real CC path: the load's stale-row
      // warning is journaled before the prune deletes the row, and a
      // successful prune journals no config-prune error row.
      const errorRows = reader.store
        .readEntries({ harness: "claude-code", type: "error" })
        .map((row) => JSON.parse(row.payload) as { error?: string })
      assert.equal(
        errorRows.filter((row) => /journalPerSession.*removed/.test(row.error ?? "")).length,
        1,
        "the stale row's removed warning is journaled exactly once",
      )
      assert.equal(
        errorRows.filter((row) => /^config-prune:/.test(row.error ?? "")).length,
        0,
        "a successful prune journals no config-prune error row",
      )
    } finally {
      restoreHome(prev)
    }
  })
})
describe("enforcement wiring: planner-drop replay leniency", () => {
  test("a replayed planner-drop row with a non-string reason restores an empty latch", () => {
    const { deps } = makeDeps()
    seedRows(deps.store, "sess-1", [{ type: "planner-drop", reason: 42 }])
    // The lenient arm restores "" (a no-op latch), so the prompt carries no
    // drop warning and queues no clear row.
    const out = runHookWithState(promptPayload("continue"), deps)
    assert.equal(out.action, "allow")
    assert.ok(
      !(
        out.action === "allow" &&
        typeof out.context === "string" &&
        out.context.includes("planner plan NOT recorded")
      ),
    )
    assert.deepEqual(
      stateRows(deps.store, "sess-1").filter((r) => r.type === "planner-drop"),
      [{ type: "planner-drop", reason: 42 }],
    )
  })
})

describe("enforcement wiring: review-time plan echo re-derivation", () => {
  /** The canonical approval marker the echo suppression compares against. */
  const APPROVE = "VERDICT: APPROVE crit=0 high=0 med=0 low=0"
  const BLOCK = "VERDICT: BLOCK crit=0 high=1 med=1 low=1"
  /** A plan body whose example block quotes the canonical approval. */
  const planBody = `# Plan\n\nExample:\n${APPROVE}\n\n## Decomposition\n\n- step\n`
  /** A plan-reviewer dispatch prompt carrying the plan name and its fenced body. */
  const dispatchPrompt = `review plan-a.md\n\`\`\`md\n${planBody}\n\`\`\`\n`

  test("a plan-quoted APPROVE after a genuine BLOCK earns no credit on the live two-event flow", () => {
    // The real first-delivery shape: no pre-seeded plan row. The dispatch
    // prompt carries the full plan (no usable file name), the admission-time
    // echo decision ingests it under its heading-derived row name, and the
    // stop's echo re-derivation must read that resolved name.
    const { deps, store } = makeDeps()
    assert.deepEqual(runHookWithState(planReviewerDispatch(dispatchPrompt), deps), {
      action: "allow",
    })
    assert.deepEqual(
      runHookWithState(childStopPayload(`${BLOCK}\nExample:\n${APPROVE}`, "plan-reviewer"), deps),
      { action: "allow" },
    )
    // The BLOCK stands and no credit-bearing verdict row exists: the echo
    // re-derived from the dispatch row's resolved plan name stripped the
    // plan-quoted approval before the parse.
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "verdict"),
      [{ type: "verdict", marker: BLOCK, leg: undefined }].map(({ leg: _leg, ...r }) => r),
      "no APPROVE credit row",
    )
    assert.equal(runHookWithState(taskPayload(), deps).action, "block")
  })

  test("a prompt-named file that differs from the row name still suppresses", () => {
    // The store holds the plan under its heading-derived name while the
    // prompt spells a different file: the candidates miss, the resolved
    // plan name hits.
    const fx = makePlansDir(planBody, "plan.md")
    const { deps, store } = makeDeps({ plans: fx })
    assert.deepEqual(runHookWithState(planReviewerDispatch(dispatchPrompt), deps), {
      action: "allow",
    })
    assert.deepEqual(
      runHookWithState(childStopPayload(`${BLOCK}\nExample:\n${APPROVE}`, "plan-reviewer"), deps),
      { action: "allow" },
    )
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "verdict"),
      [{ type: "verdict", marker: BLOCK, leg: undefined }].map(({ leg: _leg, ...r }) => r),
      "no APPROVE credit row",
    )
  })

  test("a prompt-named pre-seeded plan still suppresses via the resolved name", () => {
    const fx = makePlansDir(planBody)
    const { deps, store } = makeDeps({ plans: fx })
    assert.deepEqual(runHookWithState(planReviewerDispatch(dispatchPrompt), deps), {
      action: "allow",
    })
    assert.deepEqual(
      runHookWithState(childStopPayload(`${BLOCK}\nExample:\n${APPROVE}`, "plan-reviewer"), deps),
      { action: "allow" },
    )
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "verdict"),
      [{ type: "verdict", marker: BLOCK, leg: undefined }].map(({ leg: _leg, ...r }) => r),
      "no APPROVE credit row",
    )
  })

  test("a transcript APPROVE absent from the round's plan earns credit", () => {
    const fx = makePlansDir("# Plan\n\nno markers here\n\n## Decomposition\n\n- step\n")
    const { deps, store } = makeDeps({ plans: fx })
    runHookWithState(planReviewerDispatch("review plan-a.md"), deps)
    assert.deepEqual(
      runHookWithState(childStopPayload(`analysis\n\n${APPROVE}`, "plan-reviewer"), deps),
      { action: "allow" },
    )
    assert.equal((lastRow(store, "sess-1", "verdict") as { marker?: string }).marker, APPROVE)
  })

  test("a code reviewer quoting the plan keeps its genuine verdict", () => {
    const fx = makePlansDir(planBody)
    const { deps, store } = makeDeps({ plans: fx })
    runHookWithState(planReviewerDispatch(dispatchPrompt), deps)
    assert.deepEqual(runHookWithState(childStopPayload(`Example:\n${APPROVE}`, "executor"), deps), {
      action: "allow",
    })
    // Suppression applies to plan-reviewer legs only: the executor leg's
    // attributed entry is not the plan reviewer, so the quoted approval
    // credits.
    assert.equal((lastRow(store, "sess-1", "verdict") as { marker?: string }).marker, APPROVE)
  })

  test("a plan-reviewer stop with no attributed dispatch entry parses unsanitized", () => {
    const { deps, store } = makeDeps()
    assert.deepEqual(
      runHookWithState(childStopPayload(`Example:\n${APPROVE}`, "plan-reviewer"), deps),
      {
        action: "allow",
      },
    )
    // No dispatch row, no candidates, no echo text: the quoted approval
    // credits (the fail-open direction).
    assert.equal((lastRow(store, "sess-1", "verdict") as { marker?: string }).marker, APPROVE)
  })

  test("a duplicate stop for a credited plan-reviewer leg stays echo-suppressed", () => {
    // Each runHookWithState call rebuilds the state from the journal, so the
    // duplicate stop's suppression proves the leg's echo names survive
    // replay: the re-fired stop sanitizes with the same plan text the first
    // delivery used, and the plan-quoted approval earns no second verdict.
    const { deps, store } = makeDeps()
    const leg = { agent_transcript_path: "/tmp/child.jsonl" }
    assert.deepEqual(runHookWithState(planReviewerDispatch(dispatchPrompt), deps), {
      action: "allow",
    })
    assert.deepEqual(
      runHookWithState(
        childStopPayload(`${BLOCK}\nExample:\n${APPROVE}`, "plan-reviewer", leg),
        deps,
      ),
      { action: "allow" },
    )
    assert.deepEqual(
      runHookWithState(childStopPayload(`Example:\n${APPROVE}`, "plan-reviewer", leg), deps),
      { action: "allow" },
    )
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "verdict"),
      [{ type: "verdict", marker: BLOCK, leg: "/tmp/child.jsonl" }],
      "no APPROVE credit row for the re-fired stop",
    )
  })

  test("a duplicate stop relabeled to another stage stays echo-suppressed", () => {
    // The re-fired payload names a different configured stage than the
    // first delivery: the leg's recorded identity (stage and echo names)
    // must win, so the plan-quoted approval is stripped again instead of
    // earning superseding credit under the new stage's scoping.
    const { deps, store } = makeDeps()
    const leg = { agent_transcript_path: "/tmp/child.jsonl" }
    assert.deepEqual(runHookWithState(planReviewerDispatch(dispatchPrompt), deps), {
      action: "allow",
    })
    assert.deepEqual(
      runHookWithState(
        childStopPayload(`${BLOCK}\nExample:\n${APPROVE}`, "plan-reviewer", leg),
        deps,
      ),
      { action: "allow" },
    )
    assert.deepEqual(
      runHookWithState(childStopPayload(`Example:\n${APPROVE}`, "executor", leg), deps),
      { action: "allow" },
    )
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "verdict"),
      [{ type: "verdict", marker: BLOCK, leg: "/tmp/child.jsonl" }],
      "no APPROVE credit row for the relabeled re-fired stop",
    )
  })

  test("a duplicate stop naming a non-stage agent_type stays echo-suppressed", () => {
    // The non-stage short-circuit must not bypass the leg's recorded
    // identity: a re-fired stop whose payload names a string no stage
    // configures still sanitizes with the leg's echo names.
    const { deps, store } = makeDeps()
    const leg = { agent_transcript_path: "/tmp/child.jsonl" }
    assert.deepEqual(runHookWithState(planReviewerDispatch(dispatchPrompt), deps), {
      action: "allow",
    })
    assert.deepEqual(
      runHookWithState(
        childStopPayload(`${BLOCK}\nExample:\n${APPROVE}`, "plan-reviewer", leg),
        deps,
      ),
      { action: "allow" },
    )
    assert.deepEqual(
      runHookWithState(childStopPayload(`Example:\n${APPROVE}`, "nobody", leg), deps),
      { action: "allow" },
    )
    assert.deepEqual(
      stateRows(store, "sess-1").filter((r) => r.type === "verdict"),
      [{ type: "verdict", marker: BLOCK, leg: "/tmp/child.jsonl" }],
      "no APPROVE credit row for the non-stage re-fired stop",
    )
  })

  test("a duplicate stop for a credited non-plan-reviewer leg stays unsuppressed", () => {
    // Echo suppression is plan-reviewer-leg scoped: the executor leg's
    // re-fired stop carries no echo names, so the same quoted approval the
    // plan-reviewer path strips credits here.
    const fx = makePlansDir(planBody)
    const { deps, store } = makeDeps({ plans: fx })
    const leg = { agent_transcript_path: "/tmp/child.jsonl" }
    runHookWithState(planReviewerDispatch(dispatchPrompt), deps)
    runHookWithState(childStopPayload(GATE_PASS, "executor", leg), deps)
    assert.deepEqual(
      runHookWithState(childStopPayload(`Example:\n${APPROVE}`, "executor", leg), deps),
      { action: "allow" },
    )
    assert.equal((lastRow(store, "sess-1", "verdict") as { marker?: string }).marker, APPROVE)
  })
})

/** Seeds a session family with the given number of ordinary rows. */
function seedFamilyRows(store: JournalStore, sessionKey: string, count: number): void {
  store.withImmediateWrite((tx) => {
    appendChainedRowsInTx(
      tx,
      "claude-code",
      sessionKey,
      Array.from({ length: count }, (_, i) => ({ eventId: `e${i}`, kind: "telemetry", n: i })),
      Number.MAX_SAFE_INTEGER,
    )
  })
}

/** Reads a session family's cc-snapshot headers, oldest first. */
function snapshotHeaders(store: JournalStore, sessionKey: string): CcSnapshotHeader[] {
  return store
    .readEntries({ harness: "claude-code", family: sessionKey })
    .filter((row) => row.type === "cc-snapshot")
    .map((row) => (JSON.parse(row.payload) as { snapshot: CcSnapshotHeader }).snapshot)
}

describe("enforcement wiring: session-end and session-start surfaces", () => {
  test("a SessionEnd hook runs the retention sweep and allows", () => {
    const { deps, store } = makeDeps({
      config: { journal: { retention: { maxRows: 2, maxAgeDays: 0 } } },
    })
    seedFamilyRows(store, "sess-1", 5)
    const verdict = runHookWithState({ hook_event_name: "SessionEnd", session_id: "sess-1" }, deps)
    assert.deepEqual(verdict, { action: "allow" })
    assert.ok(
      store.readEntries({ harness: "claude-code", family: "sess-1" }).length <= 3,
      "retention pruned past the configured maxRows",
    )
  })

  test("a SessionEnd hook with a failing store journals the retention error and still allows", () => {
    const { deps, store, telemetry } = makeDeps({
      config: { journal: { retention: { maxRows: 2, maxAgeDays: 0 } } },
    })
    const failing = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "listFamilies") throw new Error("boom")
        return Reflect.get(target, prop, receiver)
      },
    }) as JournalStore
    const verdict = runHookWithState(
      { hook_event_name: "SessionEnd", session_id: "sess-1" },
      { ...deps, store: failing },
    )
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(
      telemetry.filter((r) => r.type === "error"),
      [{ type: "error", error: "retention: Error: boom" }],
    )
  })

  test("a SessionStart clear bumps the identity epoch through a state cycle", () => {
    const { deps, store } = makeDeps()
    runHookWithState(
      { hook_event_name: "SessionStart", session_id: "sess-1", source: "clear" },
      deps,
    )
    const snapshots = snapshotHeaders(store, "sess-1")
    assert.equal(snapshots.length, 1)
    assert.equal(snapshots[0]!.epoch, 1)
    assert.equal(snapshots[0]!.capabilitiesDigest, CC_CAPABILITIES_DIGEST)
  })

  test("a SessionStart fork bumps the epoch the same way when a host delivers it", () => {
    const { deps, store } = makeDeps()
    runHookWithState(
      { hook_event_name: "SessionStart", session_id: "sess-1", source: "fork" },
      deps,
    )
    assert.equal(snapshotHeaders(store, "sess-1")[0]!.epoch, 1)
  })

  test("a SessionStart clear after enforcement activity restores the snapshot-seeded state", () => {
    const { deps, store } = makeDeps()
    seedRows(store, "sess-1", [{ type: "gate-credit", marker: GATE_PASS, leg: "/tmp/c.jsonl" }])
    runHookWithState(
      { hook_event_name: "SessionStart", session_id: "sess-1", source: "clear" },
      deps,
    )
    const before = snapshotHeaders(store, "sess-1").at(-1)!
    assert.ok(typeof before.state === "string")
    assert.ok(before.replayCursor > 0, JSON.stringify(snapshotHeaders(store, "sess-1")))
    runHookWithState(
      { hook_event_name: "SessionStart", session_id: "sess-1", source: "clear" },
      deps,
    )
    const after = snapshotHeaders(store, "sess-1").at(-1)!
    // The identity bump is the only change: the seeded state re-serializes
    // to the same payload the pre-start snapshot carried, one epoch higher.
    assert.equal(after.epoch, before.epoch + 1)
    assert.deepEqual(JSON.parse(after.state!), JSON.parse(before.state!))
  })

  test("a SessionStart startup or resume is a no-op allow", () => {
    const { deps, store } = makeDeps()
    for (const source of ["startup", "resume", "compact", undefined]) {
      const verdict = runHookWithState(
        { hook_event_name: "SessionStart", session_id: "sess-1", ...(source ? { source } : {}) },
        deps,
      )
      assert.deepEqual(verdict, { action: "allow" })
      assert.equal(snapshotHeaders(store, "sess-1").length, 0)
    }
  })
})

describe("enforcement wiring: replay-cursor equivalence and snapshot size", () => {
  test("a payload whose hook_event_name is not a string journals the unrecognized error and allows", () => {
    const { deps, telemetry } = makeDeps()
    assert.deepEqual(runHookWithState({ hook_event_name: 42, session_id: "sess-1" }, deps), {
      action: "allow",
    })
    assert.deepEqual(
      telemetry.filter((r) => r.type === "error"),
      [{ type: "error", error: "claude-code shim: unrecognized hook_event_name 42" }],
    )
  })

  test("the cursor-seeded state equals the full-family fold after a multi-event flow", () => {
    const { deps, store } = makeDeps({ plans: makeMultiDecompPlansDir("a.md", "b.md") })
    // A prior credit row gives the flow's first cycle a family head to point
    // its snapshot's replay cursor at. Without it the only snapshot carries
    // replayCursor 0, the SessionStart below would take the full-family fold
    // on both stores, and the comparison would compare two identical
    // procedures instead of the cursor path against the fold.
    seedRows(store, "sess-1", [{ type: "gate-credit", marker: GATE_PASS, leg: "/tmp/seed.jsonl" }])
    runHookWithState(taskPayload(), deps)
    runHookWithState(childStopPayload(GATE_PASS, "executor"), deps)
    runHookWithState(planReviewerDispatch("review b.md"), deps)
    runHookWithState(
      childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0", "plan-reviewer"),
      deps,
    )
    // Guard: the newest pre-start snapshot really sits at a positive replay
    // cursor with a serialized state, so the SessionStart below can only
    // load through the replay-cursor path.
    const preStart = snapshotHeaders(store, "sess-1").at(-1)!
    assert.ok(preStart.replayCursor > 0, `replayCursor ${preStart.replayCursor}`)
    assert.ok(typeof preStart.state === "string")
    // Store B holds the same history without any snapshot rows: its
    // SessionStart cycle folds the full family where store A folds the
    // cursor-seeded suffix. The identity bump forces both to persist a
    // snapshot carrying the serialized state, so the two builds of the
    // session state are directly comparable, collections included.
    const full = makeDeps({ plans: makeMultiDecompPlansDir("a.md", "b.md") })
    const history = store
      .readEntries({ harness: "claude-code", family: "sess-1" })
      .filter((row) => row.type !== "cc-snapshot")
      .map((row) => JSON.parse(row.payload) as Record<string, unknown>)
    full.deps.store.withImmediateWrite((tx) => {
      appendChainedRowsInTx(tx, "claude-code", "sess-1", history as never, Number.MAX_SAFE_INTEGER)
    })
    const start = { hook_event_name: "SessionStart", session_id: "sess-1", source: "clear" }
    runHookWithState(start, deps)
    runHookWithState(start, full.deps)
    const a = snapshotHeaders(store, "sess-1").at(-1)!
    const b = snapshotHeaders(full.deps.store, "sess-1").at(-1)!
    assert.ok(typeof a.state === "string")
    assert.deepEqual(JSON.parse(a.state!), JSON.parse(b.state!))
    assert.equal(a.lastAppliedEventId, b.lastAppliedEventId)
    assert.equal(a.epoch, b.epoch)
  })

  test("the snapshot payload stays under a sane ceiling after a long session", () => {
    const { deps, store } = makeDeps()
    for (let i = 0; i < 30; i++) {
      runHookWithState(planReviewerDispatch(`review round ${i}`), deps)
      runHookWithState(
        childStopPayload("VERDICT: APPROVE crit=0 high=0 med=0 low=0", "plan-reviewer", {
          agent_transcript_path: `/tmp/child-${i}.jsonl`,
        }),
        deps,
      )
    }
    const snapRow = store
      .readEntries({ harness: "claude-code", family: "sess-1" })
      .filter((row) => row.type === "cc-snapshot")
      .at(-1)!
    assert.ok(
      snapRow.payload.length < 8192,
      `snapshot payload grew to ${snapRow.payload.length} bytes`,
    )
  })
})
