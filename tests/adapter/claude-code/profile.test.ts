/**
 * @fileoverview Tests for the Claude Code two-gate minimal profile: the
 * plan gate (deny/allow around a decomposed plan's approval, fail-open on
 * an unreadable plans dir), the review gate (size-banded capture, transcript
 * fallback to the final assistant message, re-prompt on an unreadable child
 * surface, cap-bounded re-prompts on an unreadable owed stop, the
 * stop-continuation cap and exhaustion), the cap's env resolution,
 * the transcript parser, and the CLI's block-to-deny mapping.
 */

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Writable } from "node:stream"
import { after, describe, test } from "node:test"
import { BlockError } from "../../../src/gates/gates.ts"
import {
  CC_CAPTURE_MAX_BYTES,
  STOP_CONTINUATION_CAP_DEFAULT,
  finalAssistantMessage,
  planGate,
  resolveStopContinuationCap,
  reviewGate,
} from "../../../src/adapter/claude-code/profile.ts"
import type {
  PlanGateDeps,
  ReviewCapture,
  ReviewGateDeps,
} from "../../../src/adapter/claude-code/profile.ts"
import type { HarnessEvent } from "../../../src/adapter/core.ts"
import { stageNamesOf } from "../../../src/adapter/claude-code/shim.ts"
import type { ShimTelemetryRow } from "../../../src/adapter/claude-code/shim.ts"
import type { EnforceDeps } from "../../../src/adapter/claude-code/enforce.ts"
import { defaultConfig } from "../../../src/config/config.ts"
import { openDatabase } from "../../../src/journal/db.ts"
import { resolveCcConfig, runCliLive } from "../../../claude-code/bin/turnstile-hook.ts"

const tempDirs: string[] = []
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

/** Builds a temp directory cleaned up after the suite. */
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "turnstile-cc-profile-"))
  tempDirs.push(dir)
  return dir
}

/** Creates a plans dir holding one plan file with the given body. */
function makePlansDir(planBody: string): string {
  const dir = join(makeTempDir(), "plans")
  mkdirSync(dir)
  writeFileSync(join(dir, "plan-a.md"), planBody)
  return dir
}

/** Creates a plans dir holding one decomposed plan file per given name. */
function makeMultiDecompPlansDir(...names: string[]): string {
  const dir = join(makeTempDir(), "plans")
  mkdirSync(dir)
  for (const name of names) writeFileSync(join(dir, name), "## Decomposition\n")
  return dir
}

/** A dispatch event for the given tool name (before phase). */
function dispatchEvent(toolName: string): HarnessEvent {
  return { kind: "tool", phase: "before", toolName, toolOutputFidelity: "absent", payload: {} }
}

/** Plan-gate deps with no approval recorded, dispatching the executor. */
function planDeps(
  plansDir: string,
  approvedPlan = "",
  targetAgent = "executor",
  hasPlanVerdict = false,
  prompt = "",
  unboundApproval = false,
): PlanGateDeps {
  return {
    plansDir,
    approvedPlan,
    unboundApproval,
    targetAgent,
    hasPlanVerdict,
    prompt,
    journalTelemetry: () => {},
  }
}

/** Review-gate deps recording credits and counting continuations. */
function reviewDeps(overrides: Partial<ReviewGateDeps> = {}): ReviewGateDeps & {
  credits: Array<{ kind: string; marker: string }>
  continuations: number
  rows: ShimTelemetryRow[]
} {
  const state = {
    credits: [] as Array<{ kind: string; marker: string }>,
    continuations: 0,
    rows: [] as ShimTelemetryRow[],
  }
  return {
    get credits(): Array<{ kind: string; marker: string }> {
      return state.credits
    },
    get continuations(): number {
      return state.continuations
    },
    get rows(): ShimTelemetryRow[] {
      return state.rows
    },
    readFinalAssistantMessage: () => null,
    recordCredit(kind, marker) {
      state.credits.push({ kind, marker })
    },
    bumpStopContinuations() {
      state.continuations += 1
      return state.continuations
    },
    stopContinuationCap: STOP_CONTINUATION_CAP_DEFAULT,
    stopMarkerOwed: false,
    journalTelemetry(row) {
      state.rows.push(row)
    },
    ...overrides,
  }
}

const GATE_PASS = "GATE: PASS tests=3 passed=3 failed=0"
const VERDICT_APPROVE = "VERDICT: APPROVE crit=0 high=0 med=0 low=0"

describe("plan gate", () => {
  test("denies an Agent dispatch while a decomposed plan lacks approval", () => {
    const plansDir = makePlansDir("# Plan\n\n## Decomposition\n\n- chunk-1\n")
    const verdict = planGate(dispatchEvent("Agent"), planDeps(plansDir))
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") {
      assert.match(verdict.message, /^BLOCKED by turnstile: no plan approval/)
      assert.equal(verdict.gate, "plan-gate")
    }
  })

  test("denies a Task dispatch the same way", () => {
    const plansDir = makePlansDir("## Decomposition\n")
    const verdict = planGate(dispatchEvent("Task"), planDeps(plansDir))
    assert.equal(verdict.action, "block")
  })

  test("allows the dispatch when the approved plan exists in the scan", () => {
    const plansDir = makePlansDir("## Decomposition\n")
    const verdict = planGate(dispatchEvent("Agent"), planDeps(plansDir, "plan-a.md"))
    assert.deepEqual(verdict, { action: "allow" })
  })

  test("a credited verdict greens the gate with multiple decomposed plans", () => {
    const plansDir = makeMultiDecompPlansDir("a.md", "b.md")
    const deps = { ...planDeps(plansDir), hasPlanVerdict: true }
    assert.deepEqual(planGate(dispatchEvent("Agent"), deps), { action: "allow" })
  })

  test("a dispatch prompt naming the approved decomposed plan greens the gate", () => {
    const plansDir = makeMultiDecompPlansDir("a.md", "b.md")
    const deps = { ...planDeps(plansDir, "a.md"), prompt: "implement a.md" }
    assert.deepEqual(planGate(dispatchEvent("Agent"), deps), { action: "allow" })
  })

  test("a dispatch prompt naming an unapproved decomposed plan stays red", () => {
    const plansDir = makeMultiDecompPlansDir("a.md", "b.md")
    const deps = { ...planDeps(plansDir, "a.md"), prompt: "implement b.md" }
    assert.equal(planGate(dispatchEvent("Agent"), deps).action, "block")
  })

  test("a dispatch prompt naming two decomposed plans falls back to strict", () => {
    const plansDir = makeMultiDecompPlansDir("a.md", "b.md")
    const deps = { ...planDeps(plansDir), prompt: "see a.md and b.md" }
    assert.equal(planGate(dispatchEvent("Agent"), deps).action, "block")
  })

  test("allows when no plan carries a Decomposition block", () => {
    const plansDir = makePlansDir("# Plan\n\nNo decomposition here.\n")
    const verdict = planGate(dispatchEvent("Agent"), planDeps(plansDir))
    assert.deepEqual(verdict, { action: "allow" })
  })

  test("allows a plan-reviewer dispatch while the gate is red (executor-scoped)", () => {
    const plansDir = makePlansDir("## Decomposition\n")
    const verdict = planGate(dispatchEvent("Task"), planDeps(plansDir, "", "plan-reviewer"))
    assert.deepEqual(verdict, { action: "allow" })
  })

  test("allows a dispatch with no named target agent", () => {
    const plansDir = makePlansDir("## Decomposition\n")
    assert.deepEqual(planGate(dispatchEvent("Task"), planDeps(plansDir, "", "")), {
      action: "allow",
    })
  })

  test("allows non-dispatch tools and after-phase events", () => {
    const plansDir = makePlansDir("## Decomposition\n")
    assert.deepEqual(planGate(dispatchEvent("Bash"), planDeps(plansDir)), { action: "allow" })
    const after: HarnessEvent = {
      kind: "tool",
      phase: "after",
      toolName: "Agent",
      toolOutputFidelity: "full",
      payload: {},
    }
    assert.deepEqual(planGate(after, planDeps(plansDir)), { action: "allow" })
  })

  test("fails open with a journaled error row when the plans dir is unreadable", () => {
    const deps = planDeps(join(makeTempDir(), "missing-plans"))
    const rows: ShimTelemetryRow[] = []
    const depsWithRows = { ...deps, journalTelemetry: (row: ShimTelemetryRow) => rows.push(row) }
    assert.deepEqual(planGate(dispatchEvent("Agent"), depsWithRows), { action: "allow" })
    assert.equal(rows.length, 1)
    assert.match(rows[0]!.type === "error" ? rows[0]!.error : "", /^claude-code plan gate:/)
  })

  test("the block message names the binding requirement after an unbound approval", () => {
    const plansDir = makePlansDir("## Decomposition\n")
    const verdict = planGate(
      dispatchEvent("Agent"),
      planDeps(plansDir, "", "executor", false, "", true),
    )
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") {
      assert.match(verdict.message, /bound to nothing/)
      assert.match(verdict.message, /PLAN APPROVED: <plan-file>\.md/)
    }
  })

  test("the block message is unchanged without an unbound approval", () => {
    const plansDir = makePlansDir("## Decomposition\n")
    const verdict = planGate(dispatchEvent("Agent"), planDeps(plansDir))
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") assert.doesNotMatch(verdict.message, /bound to nothing/)
  })
})

describe("review gate capture sizing", () => {
  test("a single message within the band earns credit directly", () => {
    const deps = reviewDeps()
    const capture: ReviewCapture = { output: `done\n${GATE_PASS}` }
    assert.deepEqual(reviewGate(capture, deps), { action: "allow" })
    assert.deepEqual(deps.credits, [{ kind: "gate", marker: GATE_PASS }])
    assert.equal(deps.continuations, 0)
  })

  test("a verdict APPROVE earns verdict credit", () => {
    const deps = reviewDeps()
    const capture: ReviewCapture = { output: `findings...\n${VERDICT_APPROVE}` }
    assert.deepEqual(reviewGate(capture, deps), { action: "allow" })
    assert.deepEqual(deps.credits, [{ kind: "verdict", marker: VERDICT_APPROVE }])
  })

  test("an oversized single message falls back to the final assistant message", () => {
    const big = "x".repeat(CC_CAPTURE_MAX_BYTES + 1)
    const deps = reviewDeps({
      readFinalAssistantMessage: (path) => (path === "/t.jsonl" ? `tail\n${GATE_PASS}` : null),
    })
    const capture: ReviewCapture = { output: big, transcriptPath: "/t.jsonl" }
    assert.deepEqual(reviewGate(capture, deps), { action: "allow" })
    assert.deepEqual(deps.credits, [{ kind: "gate", marker: GATE_PASS }])
  })

  test("a multi-message output falls back to the final assistant message", () => {
    const deps = reviewDeps({
      readFinalAssistantMessage: () => VERDICT_APPROVE,
    })
    const capture: ReviewCapture = {
      output: [`earlier\n${GATE_PASS}`, "later without marker"],
      transcriptPath: "/t.jsonl",
    }
    assert.deepEqual(reviewGate(capture, deps), { action: "allow" })
    // The earlier message's marker must never be credited: only the final
    // assistant message from the transcript is parsed.
    assert.deepEqual(deps.credits, [{ kind: "verdict", marker: VERDICT_APPROVE }])
  })

  test("a failed transcript read journals and re-prompts", () => {
    const deps = reviewDeps({
      readFinalAssistantMessage: () => {
        throw new Error("disk gone")
      },
    })
    const capture: ReviewCapture = {
      output: "x".repeat(CC_CAPTURE_MAX_BYTES + 1),
      transcriptPath: "/t.jsonl",
    }
    const verdict = reviewGate(capture, deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") assert.match(verdict.message, /Emit the required marker/)
    // The fallback decision journals first, then the failed read.
    assert.equal(deps.rows.length, 2)
    assert.equal(deps.rows[0]!.type, "capture-fallback")
    assert.match(
      deps.rows[1]!.type === "error" ? deps.rows[1]!.error : "",
      /transcript read failed/,
    )
  })

  test("neither channel readable is a re-prompt block", () => {
    const deps = reviewDeps()
    const verdict = reviewGate({ output: ["a", "b"] }, deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") {
      assert.match(verdict.message, /neither the payload output nor the agent transcript/)
      assert.equal(verdict.gate, "review-gate")
    }
    assert.equal(deps.continuations, 0)
  })

  test("a non-string, non-array output is no output: fallback or re-prompt", () => {
    const deps = reviewDeps({ readFinalAssistantMessage: () => GATE_PASS })
    assert.deepEqual(reviewGate({ output: 42, transcriptPath: "/t.jsonl" }, deps), {
      action: "allow",
    })
    assert.deepEqual(deps.credits, [{ kind: "gate", marker: GATE_PASS }])
  })

  test("an array with non-string entries filters them before the sizing band", () => {
    const deps = reviewDeps({ readFinalAssistantMessage: () => VERDICT_APPROVE })
    const capture: ReviewCapture = { output: ["a", 42, "b"], transcriptPath: "/t.jsonl" }
    assert.deepEqual(reviewGate(capture, deps), { action: "allow" })
    assert.deepEqual(deps.credits, [{ kind: "verdict", marker: VERDICT_APPROVE }])
  })

  test("a readable child result without a marker allows without credit", () => {
    const deps = reviewDeps()
    assert.deepEqual(reviewGate({ output: "plain prose, no marker" }, deps), { action: "allow" })
    assert.deepEqual(deps.credits, [])
  })
})

describe("review gate stop-continuation cap", () => {
  test("a stop with no owed marker allows without a continuation", () => {
    const deps = reviewDeps()
    assert.deepEqual(reviewGate({ output: "benign relay", isStop: true }, deps), {
      action: "allow",
    })
    assert.equal(deps.continuations, 0)
  })

  test("an unreadable stop allows when nothing is owed", () => {
    const deps = reviewDeps()
    assert.deepEqual(reviewGate({ isStop: true }, deps), { action: "allow" })
    assert.equal(deps.continuations, 0)
    assert.deepEqual(deps.rows, [])
  })

  test("an owed unreadable stop consumes a continuation and re-prompts", () => {
    const deps = reviewDeps({ stopMarkerOwed: true })
    const verdict = reviewGate({ isStop: true }, deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") {
      assert.match(verdict.message, /stop continuation 1 of 8/)
      assert.equal(verdict.gate, "review-gate")
    }
    assert.equal(deps.continuations, 1)
  })

  test("repeated owed unreadable stops reach the terminal cap-exhausted block", () => {
    const deps = reviewDeps({ stopContinuationCap: 2, stopMarkerOwed: true })
    for (let i = 1; i <= 2; i++) {
      const verdict = reviewGate({ isStop: true }, deps)
      assert.equal(verdict.action, "block")
      if (verdict.action === "block") assert.match(verdict.message, /stop continuation \d of 2/)
    }
    const exhausted = reviewGate({ isStop: true }, deps)
    assert.equal(exhausted.action, "block")
    if (exhausted.action === "block") {
      assert.match(exhausted.message, /stop-continuation cap \(2\) exhausted/)
      assert.equal(exhausted.gate, "review-gate")
    }
    assert.equal(deps.continuations, 3)
  })

  test("a stop without a marker re-prompts and consumes a continuation when owed", () => {
    const deps = reviewDeps({ stopMarkerOwed: true })
    const verdict = reviewGate({ output: "no marker", isStop: true }, deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") assert.match(verdict.message, /stop continuation 1 of 8/)
    assert.equal(deps.continuations, 1)
  })

  test("the default cap of 8 is honored: the ninth stop blocks terminally", () => {
    const deps = reviewDeps({ stopMarkerOwed: true })
    for (let i = 1; i <= STOP_CONTINUATION_CAP_DEFAULT; i++) {
      const verdict = reviewGate({ output: "no marker", isStop: true }, deps)
      assert.equal(verdict.action, "block")
      if (verdict.action === "block") assert.match(verdict.message, /Emit the required marker/)
    }
    const exhausted = reviewGate({ output: "no marker", isStop: true }, deps)
    assert.equal(exhausted.action, "block")
    if (exhausted.action === "block") {
      assert.match(exhausted.message, /stop-continuation cap \(8\) exhausted/)
      assert.equal(exhausted.gate, "review-gate")
    }
  })

  test("an env override lowers the cap", () => {
    assert.equal(resolveStopContinuationCap({ TURNSTILE_CC_STOP_CONTINUATION_CAP: "2" }), 2)
    const deps = reviewDeps({ stopContinuationCap: 2, stopMarkerOwed: true })
    for (let i = 1; i <= 2; i++) {
      reviewGate({ output: "no marker", isStop: true }, deps)
    }
    const exhausted = reviewGate({ output: "no marker", isStop: true }, deps)
    assert.equal(exhausted.action, "block")
    if (exhausted.action === "block") assert.match(exhausted.message, /cap \(2\) exhausted/)
  })

  test("a stop carrying a marker earns credit and never consumes a continuation", () => {
    const deps = reviewDeps()
    assert.deepEqual(reviewGate({ output: GATE_PASS, isStop: true }, deps), { action: "allow" })
    assert.equal(deps.continuations, 0)
    assert.deepEqual(deps.credits, [{ kind: "gate", marker: GATE_PASS }])
  })

  test("cap resolution falls back to the default on absent, malformed, and zero values", () => {
    assert.equal(resolveStopContinuationCap({}), STOP_CONTINUATION_CAP_DEFAULT)
    assert.equal(
      resolveStopContinuationCap({ TURNSTILE_CC_STOP_CONTINUATION_CAP: "abc" }),
      STOP_CONTINUATION_CAP_DEFAULT,
    )
    assert.equal(
      resolveStopContinuationCap({ TURNSTILE_CC_STOP_CONTINUATION_CAP: "0" }),
      STOP_CONTINUATION_CAP_DEFAULT,
    )
    assert.equal(
      resolveStopContinuationCap({ TURNSTILE_CC_STOP_CONTINUATION_CAP: "1.5" }),
      STOP_CONTINUATION_CAP_DEFAULT,
    )
    assert.equal(resolveStopContinuationCap({ TURNSTILE_CC_STOP_CONTINUATION_CAP: "3" }), 3)
  })
})

describe("transcript final-assistant-message parser", () => {
  test("returns the last assistant message's string content", () => {
    const lines = [
      JSON.stringify({ message: { role: "user", content: `fake ${GATE_PASS}` } }),
      JSON.stringify({ message: { role: "assistant", content: "first" } }),
      JSON.stringify({ message: { role: "assistant", content: `final\n${GATE_PASS}` } }),
    ]
    assert.equal(finalAssistantMessage(lines.join("\n")), `final\n${GATE_PASS}`)
  })

  test("joins the text blocks of an array content", () => {
    const line = JSON.stringify({
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      },
    })
    assert.equal(finalAssistantMessage(line), "ab")
  })

  test("an array content with no text blocks yields null", () => {
    const line = JSON.stringify({ message: { role: "assistant", content: [{ type: "tool_use" }] } })
    assert.equal(finalAssistantMessage(line), null)
  })

  test("a string, array, and non-array content are all handled", () => {
    assert.equal(
      finalAssistantMessage(JSON.stringify({ message: { role: "assistant", content: "s" } })),
      "s",
    )
    assert.equal(
      finalAssistantMessage(JSON.stringify({ message: { role: "assistant", content: 42 } })),
      null,
    )
  })

  test("malformed lines, non-objects, and non-assistant roles are skipped", () => {
    const transcript = ["not json", "null", "42", JSON.stringify({ other: true }), ""].join("\n")
    assert.equal(finalAssistantMessage(transcript), null)
  })

  test("an empty transcript yields null", () => {
    assert.equal(finalAssistantMessage(""), null)
  })

  test("a final tool_use-only assistant message yields null, never the earlier assistant text", () => {
    const lines = [
      JSON.stringify({ message: { role: "assistant", content: `early\n${GATE_PASS}` } }),
      JSON.stringify({
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
        },
      }),
    ]
    // The transcript ends on an assistant line with no renderable text: the
    // scan must stop there and return null (re-prompt), never fall back to
    // the earlier assistant message carrying the marker.
    assert.equal(finalAssistantMessage(lines.join("\n")), null)
  })

  test("CRLF line endings are tolerated: JSON.parse accepts the trailing \\r", () => {
    const lines = [
      JSON.stringify({ message: { role: "user", content: "hi" } }),
      JSON.stringify({ message: { role: "assistant", content: `final\n${GATE_PASS}` } }),
    ]
    assert.equal(finalAssistantMessage(lines.join("\r\n")), `final\n${GATE_PASS}`)
  })
})

describe("CLI block mapping", () => {
  test("a deliberate block prints CC-shaped blocking JSON, mirrors the reason on stderr, and exits 2", async () => {
    const block = new BlockError("BLOCKED by turnstile: test block", "plan-gate")
    const deps = {
      journalTelemetry(): void {
        throw block
      },
    }
    const input = new PassThrough()
    input.end(
      JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Agent", agent_type: "nobody" }),
    )
    const chunks: string[] = []
    const output = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        chunks.push(String(chunk))
        cb()
      },
    })
    const errChunks: string[] = []
    const error = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        errChunks.push(String(chunk))
        cb()
      },
    })
    const code = await runCliLive({ input, output, error }, deps)
    assert.equal(code, 2)
    // The reason must ride the fields CC reads on stdout (`decision`/`reason`)
    // and also reach stderr, the channel CC surfaces for exit 2.
    assert.deepEqual(JSON.parse(chunks.join("")), {
      decision: "block",
      reason: "BLOCKED by turnstile: test block",
    })
    assert.match(errChunks.join(""), /^BLOCKED by turnstile: test block\n$/)
  })

  test("a block with no error stream falls back to process.stderr and exits 2", async () => {
    const block = new BlockError("BLOCKED by turnstile: test block", "plan-gate")
    const deps = {
      journalTelemetry(): void {
        throw block
      },
    }
    const input = new PassThrough()
    input.end(
      JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Agent", agent_type: "nobody" }),
    )
    const chunks: string[] = []
    const output = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        chunks.push(String(chunk))
        cb()
      },
    })
    const errChunks: string[] = []
    const originalStderr = process.stderr
    const stderr = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        errChunks.push(String(chunk))
        cb()
      },
    })
    Object.defineProperty(process, "stderr", { value: stderr, configurable: true })
    try {
      const code = await runCliLive({ input, output }, deps)
      assert.equal(code, 2)
      assert.deepEqual(JSON.parse(chunks.join("")), {
        decision: "block",
        reason: "BLOCKED by turnstile: test block",
      })
      assert.match(errChunks.join(""), /^BLOCKED by turnstile: test block\n$/)
    } finally {
      Object.defineProperty(process, "stderr", {
        value: originalStderr,
        writable: true,
        configurable: true,
      })
    }
  })

  test("an internal error fails open: allow JSON and exit 0", async () => {
    const deps = {
      journalTelemetry(): void {
        throw new Error("sink down")
      },
    }
    const input = new PassThrough()
    input.end(
      JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Agent", agent_type: "nobody" }),
    )
    const chunks: string[] = []
    const output = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        chunks.push(String(chunk))
        cb()
      },
    })
    const code = await runCliLive({ input, output }, deps)
    assert.equal(code, 0)
    assert.deepEqual(JSON.parse(chunks.join("")), { action: "allow" })
  })

  test("an allow verdict exits 0", async () => {
    const input = new PassThrough()
    input.end(JSON.stringify({ hook_event_name: "Stop" }))
    const chunks: string[] = []
    const output = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        chunks.push(String(chunk))
        cb()
      },
    })
    assert.equal(await runCliLive({ input, output }, reviewDeps()), 0)
    assert.deepEqual(JSON.parse(chunks.join("")), { action: "allow" })
  })

  test("an allow with context prints the UserPromptSubmit injection shape", async () => {
    // Real enforcement deps over an isolated journal database: the first
    // admitted UserPromptSubmit prompt returns the policy head as context.
    const dir = makeTempDir()
    const db = openDatabase(join(dir, "turnstile.db"), { busyTimeoutMs: 50 })
    tempDirs.push(dir)
    const deps: EnforceDeps = {
      journalTelemetry: () => {},
      store: db.store,
      plansDir: join(dir, "plans"),
      stopContinuationCap: 8,
      readFinalAssistantMessage: () => null,
      transcriptStat: () => ({ size: 10, mtimeMs: 1 }),
      lockBudgetMs: 5000,
      config: defaultConfig({}),
      stageNames: stageNamesOf(defaultConfig({})),
    }
    const input = new PassThrough()
    input.end(
      JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        session_id: "sess-cli",
        prompt: "do the task",
      }),
    )
    const chunks: string[] = []
    const output = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        chunks.push(String(chunk))
        cb()
      },
    })
    const code = await runCliLive({ input, output }, deps)
    assert.equal(code, 0)
    const parsed = JSON.parse(chunks.join("")) as {
      hookSpecificOutput?: { hookEventName?: string; additionalContext?: string }
    }
    assert.equal(parsed.hookSpecificOutput?.hookEventName, "UserPromptSubmit")
    assert.match(parsed.hookSpecificOutput?.additionalContext ?? "", /Pipeline order:/)
  })
})

describe("Claude Code config resolution", () => {
  test("the project directory falls back to the working directory", () => {
    const dir = makeTempDir()
    const file = join(dir, "turnstile.json")
    writeFileSync(file, JSON.stringify({ planUserReview: true }))
    const prevConfig = process.env.TURNSTILE_CONFIG
    const prevMetrics = process.env.TURNSTILE_HOME
    const prevProjectDir = process.env.CLAUDE_PROJECT_DIR
    process.env.TURNSTILE_CONFIG = file
    process.env.TURNSTILE_HOME = join(dir, "metrics")
    delete process.env.CLAUDE_PROJECT_DIR
    try {
      // With CLAUDE_PROJECT_DIR unset, the config walk starts at process.cwd().
      assert.equal(resolveCcConfig().planUserReview, true)
    } finally {
      if (prevProjectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR
      else process.env.CLAUDE_PROJECT_DIR = prevProjectDir
      restoreEnv("TURNSTILE_CONFIG", prevConfig)
      restoreEnv("TURNSTILE_HOME", prevMetrics)
    }
  })

  test("a valid config file layers over the defaults", () => {
    const dir = makeTempDir()
    const file = join(dir, "turnstile.json")
    writeFileSync(file, JSON.stringify({ planUserReview: true }))
    const prevConfig = process.env.TURNSTILE_CONFIG
    const prevMetrics = process.env.TURNSTILE_HOME
    process.env.TURNSTILE_CONFIG = file
    process.env.TURNSTILE_HOME = join(dir, "metrics")
    try {
      assert.equal(resolveCcConfig().planUserReview, true)
    } finally {
      restoreEnv("TURNSTILE_CONFIG", prevConfig)
      restoreEnv("TURNSTILE_HOME", prevMetrics)
    }
  })

  test("a load failure warns on stderr once and falls back", () => {
    const dir = makeTempDir()
    const file = join(dir, "turnstile.json")
    writeFileSync(file, JSON.stringify({ notARealKey: 1 }))
    const prevConfig = process.env.TURNSTILE_CONFIG
    const prevMetrics = process.env.TURNSTILE_HOME
    process.env.TURNSTILE_CONFIG = file
    process.env.TURNSTILE_HOME = join(dir, "metrics")
    const errChunks: string[] = []
    const originalStderr = process.stderr
    const stderr = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        errChunks.push(String(chunk))
        cb()
      },
    })
    Object.defineProperty(process, "stderr", { value: stderr, configurable: true })
    try {
      const config = resolveCcConfig()
      // The defaults carry planUserReview: false, so the fallback held.
      assert.equal(config.planUserReview, false)
      // One stderr line names the problem and the fallback; a second failed
      // load in the same process stays silent (once-per-process latch). The
      // load error's journaled row is covered by the shim suite, through the
      // real journaler.
      const afterFirst = errChunks.join("")
      assert.match(afterFirst, /config load failed/)
      assert.match(afterFirst, /default configuration is in effect/)
      resolveCcConfig()
      assert.equal(errChunks.join(""), afterFirst)
    } finally {
      Object.defineProperty(process, "stderr", {
        value: originalStderr,
        writable: true,
        configurable: true,
      })
      restoreEnv("TURNSTILE_CONFIG", prevConfig)
      restoreEnv("TURNSTILE_HOME", prevMetrics)
    }
  })

  /**
   * Restores one env var to its prior value (removing it when unset), so a
   * failing assertion cannot leak the temp config into later tests.
   * @param key The env var name.
   * @param prev The prior value, or undefined when it was unset.
   */
  function restoreEnv(key: string, prev: string | undefined): void {
    if (prev === undefined) delete process.env[key]
    else process.env[key] = prev
  }
})
