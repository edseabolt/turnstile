/**
 * @fileoverview Gate/verdict loop-suspension tests: the observation arms in
 * the verdict-capture concern (a first-sight GATE: FAIL records one
 * test-kind cycle, a flipping PASS clears it, a first-sight VERDICT: BLOCK
 * records one review-kind cycle, a first-sight APPROVE clears it, a
 * disabled config records nothing, and an internal error journals
 * `type:"error"` fail-open) and the enforcement arms in the dispatch guard
 * (the executor dispatch blocks at the test threshold, the reviewer dispatch
 * blocks at the review threshold, stage-scoped waivers exempt each, a
 * below-threshold count admits, and a new user prompt resets the
 * task-scoped counters).
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as path from "node:path"

import { GATE_RE, VERDICT_RE } from "../../src/markers/markers.ts"
import {
  createVerdictCapture,
  type VerdictCaptureState,
} from "../../src/dispatch/verdict-capture.ts"
import { createEvidenceTracker, type EvidenceTracker } from "../../src/policy/evidence.ts"
import { createLoopGuard, type LoopGuard } from "../../src/policy/loop-guard.ts"
import { defaultConfig } from "../../src/config/config.ts"
import { newState } from "../../src/state/state-carry.ts"
import type { GateState, MarkerEvent, TurnstileConfig } from "../../src/util/types.ts"
import { BlockError } from "../../src/gates/gates.ts"
import { createHooksCore, type TurnstileContext } from "../../src/hooks/hooks-core.ts"
import { turnstile } from "../../opencode/turnstile.ts"
import {
  callSession,
  callTool,
  isolatedEnv,
  journalEntries,
  makeFakeHost,
  tmpDir,
  type FakeHost,
} from "../support/helpers.ts"

/** A pass-through parent resolver: every raw session resolves to itself. */
const identityParent = (raw: string): string => raw

/** A fresh default config with the loop-guard keys overridden. */
function cfg(overrides: Record<string, unknown> = {}): TurnstileConfig {
  return { ...defaultConfig({}), ...overrides } as TurnstileConfig
}

/**
 * Builds a minimal verdict-capture state over a real evidence tracker, a
 * real loop guard, and a single-parent ledger stub, with the journal rows
 * collected for asserts.
 * @param config The config to bind.
 * @param evidence The evidence tracker to bind.
 * @param loopGuard The loop guard to bind (defaults to a real one).
 * @returns The state plus the journal-row collector.
 */
function makeState(
  config: TurnstileConfig,
  evidence: EvidenceTracker,
  loopGuard: LoopGuard = createLoopGuard(config),
  verdictRe: RegExp = VERDICT_RE,
): { st: VerdictCaptureState; rows: Array<Record<string, unknown>>; state: GateState } {
  const rows: Array<Record<string, unknown>> = []
  const state = newState()
  const st: VerdictCaptureState = {
    config,
    journaler: {
      journal: (entry: Record<string, unknown>): void => {
        rows.push(entry)
      },
      traceEvent: (): void => {},
    } as unknown as VerdictCaptureState["journaler"],
    ledger: {
      parentOf: identityParent,
      state: (): GateState => state,
    } as unknown as VerdictCaptureState["ledger"],
    gateRe: GATE_RE,
    verdictRe,
    evidence,
    loopGuard,
    taskWindows: new Map([["p1", 0]]),
    markerKindAllowed: (): ((kind: "gate" | "verdict") => boolean) => (): boolean => true,
    emitterAgent: (): string => "test-runner",
    host: "",
    resolveSessionModel: (): string => "",
    markTaskComplete: (): void => {},
    planEchoText: (): string => "",
  }
  return { st, rows, state }
}

/** Parses one marker text through the built state (a distinct dedup scope
 *  per call, mirroring the per-delivery scope the delivery path uses). */
function parse(st: VerdictCaptureState, text: string, n = 0): MarkerEvent[] {
  return createVerdictCapture(st).parseMarkers(text, "p1", "task-result", `d${n}`)
}

/** A first-sight GATE: FAIL records one test-kind cycle on the parent. */
test("loop observation: a first-sight GATE: FAIL records a test-kind cycle", () => {
  const config = cfg({
    loopGuard: {
      enabled: true,
      tool: { threshold: 8 },
      test: { threshold: 2 },
      review: { threshold: 2 },
    },
  })
  const { st } = makeState(config, createEvidenceTracker(config, identityParent))
  parse(st, "GATE: FAIL tests=1 passed=0 failed=1\n", 1)
  assert.equal(st.loopGuard.cycle("test", "p1")?.count, 1)
  parse(st, "GATE: FAIL tests=1 passed=0 failed=1\n", 2)
  assert.equal(st.loopGuard.cycle("test", "p1")?.count, 2)
})

/** A flipping PASS clears the test counter with its snapshot. */
test("loop observation: a flipping PASS clears the test counter", () => {
  const config = cfg()
  const evidence = createEvidenceTracker(config, identityParent)
  const { st } = makeState(config, evidence)
  parse(st, "GATE: FAIL tests=1 passed=0 failed=1\n", 1)
  assert.equal(st.loopGuard.cycle("test", "p1")?.count, 1)
  // Correlate the exit-0 execution so the PASS flips under `enforce`.
  evidence.observe("p1", "npm test", 0)
  parse(st, "GATE: PASS tests=1 passed=1 failed=0\n", 2)
  assert.equal(st.loopGuard.cycle("test", "p1"), null)
})

/** A first-sight VERDICT: BLOCK records a review-kind cycle; only a
 *  first-sight APPROVE clears it. A custom verdict regex admitting a
 *  non-BLOCK non-APPROVE shape (the marker regexes are user-overridable)
 *  pins that such a verdict leaves the counter intact. */
test("loop observation: BLOCK records a review cycle; only APPROVE clears it", () => {
  const config = cfg()
  const evidence = createEvidenceTracker(config, identityParent)
  const widened =
    /^\s*[`>#*\s]*VERDICT: (APPROVE|BLOCK|PENDING) crit=\d+ high=\d+ med=\d+ low=\d+/gm
  const { st } = makeState(config, evidence, createLoopGuard(config), widened)
  parse(st, "VERDICT: BLOCK crit=1 high=0 med=0 low=0\n", 5)
  assert.equal(st.loopGuard.cycle("review", "p1")?.count, 1)
  parse(st, "VERDICT: BLOCK crit=1 high=0 med=0 low=0\n", 6)
  assert.equal(st.loopGuard.cycle("review", "p1")?.count, 2)
  // A non-BLOCK non-APPROVE verdict leaves the counter intact.
  parse(st, "VERDICT: PENDING crit=0 high=0 med=0 low=0\n", 7)
  assert.equal(st.loopGuard.cycle("review", "p1")?.count, 2)
  parse(st, "VERDICT: APPROVE crit=0 high=0 med=0 low=0\n", 8)
  assert.equal(st.loopGuard.cycle("review", "p1"), null)
})

/** A disabled loopGuard records nothing (no evidence read, no cycle). */
test("loop observation: a disabled config records nothing", () => {
  const config = cfg({
    loopGuard: {
      enabled: false,
      tool: { threshold: 8 },
      test: { threshold: 2 },
      review: { threshold: 2 },
    },
  })
  const { st } = makeState(config, createEvidenceTracker(config, identityParent))
  parse(st, "GATE: FAIL tests=1 passed=0 failed=1\n", 8)
  parse(st, "VERDICT: BLOCK crit=1 high=0 med=0 low=0\n", 9)
  assert.equal(st.loopGuard.cycle("test", "p1"), null)
  assert.equal(st.loopGuard.cycle("review", "p1"), null)
})

/** Fail-open: a throwing loopGuard journals `type:"error"` and the marker
 *  event's own journaling is undisturbed. */
test("loop observation: a throwing loopGuard journals an error fail-open", () => {
  const config = cfg()
  const throwing: LoopGuard = {
    recordCycle: () => {
      throw new Error("boom")
    },
    recordTestCycle: () => {
      throw new Error("boom")
    },
    clearTaskScoped: (): void => {},
    clearKind: (): void => {},
    cycle: () => null,
  }
  const { st, rows } = makeState(config, createEvidenceTracker(config, identityParent), throwing)
  parse(st, "GATE: FAIL tests=1 passed=0 failed=1\n", 10)
  parse(st, "VERDICT: BLOCK crit=1 high=0 med=0 low=0\n", 11)
  const errors = rows.filter((r) => r.type === "error" && String(r.error).includes("loop-guard"))
  assert.equal(errors.length, 2)
  assert.ok(rows.some((r) => r.type === "gate" && r.result === "FAIL"))
  assert.ok(rows.some((r) => r.type === "verdict"))
})

/** Seeds the boot's isolated plans dir with one pending decomposed plan, so
 *  the executor dispatches in these tests block on the plan gates
 *  deterministically instead of on whatever the repo's own plans dir
 *  happens to hold.
 * @param plansDir The absolute plans dir to create and seed.
 */
function seedPendingPlan(plansDir: string): void {
  fs.mkdirSync(plansDir, { recursive: true })
  fs.writeFileSync(
    path.join(plansDir, "plan.md"),
    "# Loop-guard suspension plan\nbody\n## Decomposition\n\n- chunk-1\n",
  )
}

/** Boots the plugin over a fake host with a small test/review threshold. */
async function boot(
  config: Record<string, any> = {},
): Promise<{ h: FakeHost; dispose: () => void; metricsDir: string }> {
  const metricsDir = tmpDir()
  const plansDir = path.join(metricsDir, "plans")
  seedPendingPlan(plansDir)
  const h = makeFakeHost()
  const setup = turnstile(h.host, {
    env: isolatedEnv(metricsDir),
    config: {
      home: metricsDir,
      plansDir,
      alwaysEnforce: true,
      loopGuard: {
        enabled: true,
        tool: { threshold: 8 },
        test: { threshold: 2 },
        review: { threshold: 2 },
      },
      ...config,
    },
  })
  const dispose = (await setup(h.host)) as () => void
  return { h, dispose, metricsDir }
}

/** Invokes a dispatch of the named agent; resolves when it passes, rejects on
 *  a `BlockError`. */
async function dispatch(
  h: FakeHost,
  sessionID: string,
  agent: string,
  prompt = "go",
): Promise<void> {
  await callTool(h, "execute.before", {
    tool: "task",
    sessionID,
    input: { agent, prompt },
  })
}

/** Delivers a test-runner gate marker for the session. */
async function deliverGate(h: FakeHost, sessionID: string, marker: string): Promise<void> {
  await callTool(h, "execute.after", {
    tool: "task",
    sessionID,
    input: { agent: "test-runner" },
    result: { output: `${marker}\n` },
  })
}

/** Delivers a reviewer verdict marker for the session. */
async function deliverVerdict(h: FakeHost, sessionID: string, marker: string): Promise<void> {
  await callTool(h, "execute.after", {
    tool: "task",
    sessionID,
    input: { agent: "reviewer" },
    result: { output: `${marker}\n` },
  })
}

/** The test threshold reached blocks the executor dispatch with kind=test
 *  rows and the exact message. */
test("test-kind loop: the executor dispatch blocks at the threshold", async () => {
  const { h, dispose, metricsDir } = await boot()
  try {
    await deliverGate(h, "p1", "GATE: FAIL tests=1 passed=0 failed=1")
    await deliverGate(h, "p1", "GATE: FAIL tests=1 passed=0 failed=1")
    await assert.rejects(
      () => dispatch(h, "p1", "executor"),
      (e: Error) =>
        e instanceof BlockError &&
        e.message ===
          "BLOCKED by turnstile: gate-fail loop suspected — 2 consecutive GATE: FAIL cycles " +
            "against the same target (the same gate marker) this task (threshold 2). STOP: do not " +
            "re-dispatch the executor. The same tests kept failing; change the approach or escalate " +
            "to the user: report the repeated failures and wait for new instructions (a new user " +
            "prompt resets the loop guard; raise loopGuard.test.threshold in your config to widen it).",
    )
    const entries = journalEntries(metricsDir)
    const suspended = entries.filter((l) => l.type === "loop-suspended")
    assert.equal(suspended.length, 1)
    assert.equal(suspended[0]!.kind, "test")
    assert.equal(suspended[0]!.cycles, 2)
    assert.equal(suspended[0]!.threshold, 2)
    const blocked = entries.filter((l) => l.type === "blocked" && l.reason === "loop-suspended")
    assert.equal(blocked.length, 1)
    assert.equal(blocked[0]!.kind, "test")
  } finally {
    dispose()
  }
})

/** Below the threshold the executor dispatch is not loop-blocked (it may
 *  still block on the plan gate — the assertion is the absence of loop
 *  rows). */
test("test-kind loop: below the threshold no loop rows journal", async () => {
  const { h, dispose, metricsDir } = await boot()
  try {
    await deliverGate(h, "p1", "GATE: FAIL tests=1 passed=0 failed=1")
    await assert.rejects(() => dispatch(h, "p1", "executor"), BlockError)
    assert.equal(journalEntries(metricsDir).filter((l) => l.type === "loop-suspended").length, 0)
  } finally {
    dispose()
  }
})

/** The review threshold reached blocks the reviewer dispatch with
 *  kind=review rows. */
test("review-kind loop: the reviewer dispatch blocks at the threshold", async () => {
  const { h, dispose, metricsDir } = await boot()
  try {
    await deliverVerdict(h, "p1", "VERDICT: BLOCK crit=1 high=0 med=0 low=0")
    await deliverVerdict(h, "p1", "VERDICT: BLOCK crit=1 high=0 med=0 low=0")
    await assert.rejects(
      () => dispatch(h, "p1", "reviewer"),
      (e: Error) =>
        e instanceof BlockError &&
        e.message.startsWith("BLOCKED by turnstile: review-block loop suspected — 2 consecutive") &&
        e.message.includes("an identical VERDICT: BLOCK verdict") &&
        e.message.includes("do not re-dispatch the reviewer"),
    )
    const suspended = journalEntries(metricsDir).filter((l) => l.type === "loop-suspended")
    assert.equal(suspended.length, 1)
    assert.equal(suspended[0]!.kind, "review")
  } finally {
    dispose()
  }
})

/** A stage-scoped waiver exempts the matching dispatch guard. */
test("loop suspension: a stage-scoped waiver exempts the guard", async () => {
  const { h, dispose, metricsDir } = await boot()
  try {
    await callSession(h, "prompt", { sessionID: "p1", text: "USER WAIVER: executor go ahead" })
    await deliverGate(h, "p1", "GATE: FAIL tests=1 passed=0 failed=1")
    await deliverGate(h, "p1", "GATE: FAIL tests=1 passed=0 failed=1")
    // The waiver exempts the loop guard; the dispatch proceeds to the plan
    // gate and blocks there instead (a different message, no loop rows).
    await assert.rejects(() => dispatch(h, "p1", "executor"), BlockError)
    assert.equal(journalEntries(metricsDir).filter((l) => l.type === "loop-suspended").length, 0)
  } finally {
    dispose()
  }
})

/** A flipping PASS clears the test counter: the executor dispatch is no
 *  longer loop-blocked. */
test("loop recovery: a flipping PASS clears the test counter", async () => {
  const { h, dispose, metricsDir } = await boot()
  try {
    await deliverGate(h, "p1", "GATE: FAIL tests=1 passed=0 failed=1")
    await deliverGate(h, "p1", "GATE: FAIL tests=1 passed=0 failed=1")
    // Correlate the exit-0 execution so the PASS flips under `enforce`.
    await callTool(h, "execute.after", {
      tool: "bash",
      sessionID: "p1",
      input: { command: "npm test" },
      result: { output: "ok", metadata: { exit: 0 } },
    })
    await deliverGate(h, "p1", "GATE: PASS tests=1 passed=1 failed=0")
    await assert.rejects(() => dispatch(h, "p1", "executor"), BlockError)
    assert.equal(journalEntries(metricsDir).filter((l) => l.type === "loop-suspended").length, 0)
  } finally {
    dispose()
  }
})

/** A new user prompt (task-scope reset) clears the task-scoped counters. */
test("loop recovery: a new user prompt resets the task-scoped counters", async () => {
  const { h, dispose, metricsDir } = await boot()
  try {
    await deliverGate(h, "p1", "GATE: FAIL tests=1 passed=0 failed=1")
    await deliverGate(h, "p1", "GATE: FAIL tests=1 passed=0 failed=1")
    await callSession(h, "prompt", { sessionID: "p1", text: "new task, different approach" })
    await assert.rejects(() => dispatch(h, "p1", "executor"), BlockError)
    assert.equal(journalEntries(metricsDir).filter((l) => l.type === "loop-suspended").length, 0)
  } finally {
    dispose()
  }
})

// ── Guard fail-open + disabled switch (direct hooks-core harness) ───────────

/** Builds a hooks-core context over a temp metrics dir. */
function coreWith(config: Record<string, unknown> = {}): {
  ctx: TurnstileContext
  metricsDir: string
} {
  const metricsDir = tmpDir()
  const plansDir = path.join(metricsDir, "plans")
  seedPendingPlan(plansDir)
  const ctx = createHooksCore({
    env: isolatedEnv(metricsDir),
    config: { home: metricsDir, plansDir, alwaysEnforce: true, ...config },
  })
  return { ctx, metricsDir }
}

/** A disabled loopGuard never blocks the dispatch (the early return arm).
 *  The executor dispatch proceeds past the loop guard and blocks on the plan
 *  gate instead (swallowed by the block-outcome handler). */
test("loop suspension: a disabled config never blocks the dispatch", async () => {
  const { ctx, metricsDir } = coreWith({
    loopGuard: {
      enabled: false,
      tool: { threshold: 8 },
      test: { threshold: 1 },
      review: { threshold: 1 },
    },
  })
  ctx.loopGuard.recordTestCycle("p1", { target: "t", text: "t", count: 0 })
  // The dispatch proceeds past the loop guard and blocks on the plan gate.
  await assert.rejects(() => ctx.guardedTaskDispatch("p1", "executor", "run tests", ""), BlockError)
  assert.equal(journalEntries(metricsDir).filter((l) => l.type === "loop-suspended").length, 0)
})

/** Fail-open: a throwing loop-guard read journals and the dispatch proceeds
 *  to the plan gate (whose block the outcome handler swallows). */
test("loop suspension: an internal guard error journals and the dispatch proceeds", async () => {
  const { ctx, metricsDir } = coreWith({
    loopGuard: {
      enabled: true,
      tool: { threshold: 8 },
      test: { threshold: 1 },
      review: { threshold: 1 },
    },
  })
  ctx.loopGuard.recordTestCycle("p1", { target: "t", text: "t", count: 0 })
  const realCycle = ctx.loopGuard.cycle
  ctx.loopGuard.cycle = () => {
    throw new Error("counter down")
  }
  await assert.rejects(() => ctx.guardedTaskDispatch("p1", "executor", "run tests", ""), BlockError)
  ctx.loopGuard.cycle = realCycle
  const errors = journalEntries(metricsDir).filter(
    (l) => l.type === "error" && String(l.error).includes("loop-guard"),
  )
  assert.equal(errors.length, 1)
  assert.equal(journalEntries(metricsDir).filter((l) => l.type === "loop-suspended").length, 0)
})
