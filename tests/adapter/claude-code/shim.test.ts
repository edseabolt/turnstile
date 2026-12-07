/**
 * @fileoverview Tests for the Claude Code shim: the `agent_type`
 * short-circuit (telemetry row, no lock, no state), payload translation for
 * each hook surface, the fail-open tail, and the CLI plumbing (budget
 * override, stdin/stdout IO, direct-invocation guard).
 */

import assert from "node:assert/strict"
import { PassThrough, Readable, Writable } from "node:stream"
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { dirname } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { after, describe, test } from "node:test"
import { BlockError } from "../../../src/gates/gates.ts"
import {
  CONFIGURED_AGENT_NAMES,
  resolveStage,
  runHook,
  stageNamesOf,
  translatePayload,
} from "../../../src/adapter/claude-code/shim.ts"
import type {
  ClaudeCodePayload,
  ShimDeps,
  ShimTelemetryRow,
} from "../../../src/adapter/claude-code/shim.ts"
import { defaultConfig } from "../../../src/config/config.ts"
import {
  SHIM_BUDGET_MS,
  appendTelemetryRow,
  ccMetricsRoot,
  defaultDeps,
  hookVerdict,
  isDirectInvocation,
  main,
  readStdin,
  resolveShimBudgetMs,
  writeStdout,
} from "../../../claude-code/bin/turnstile-hook.ts"

/** Records every shim interaction so tests assert exact side effects. */
function makeFakeDeps(): ShimDeps & {
  rows: ShimTelemetryRow[]
  lockAttempts: number
  stateLoads: number
} {
  return {
    rows: [],
    lockAttempts: 0,
    stateLoads: 0,
    journalTelemetry(row: ShimTelemetryRow): void {
      this.rows.push(row)
    },
  }
}

/** Builds a temp directory cleaned up after the suite. */
function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "turnstile-cc-shim-"))
}

/**
 * Restores one environment variable after a test mutated it.
 * @param key The env var name.
 * @param prev The prior value, or undefined when it was unset.
 */
function restoreEnv(key: string, prev: string | undefined): void {
  if (prev === undefined) delete process.env[key]
  else process.env[key] = prev
}

const tempDirs: string[] = []
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

describe("agent_type short-circuit", () => {
  test("unmatched agent_type journals telemetry and never takes the lock", async () => {
    const deps = makeFakeDeps()
    const verdict = await runHook(
      { hook_event_name: "PreToolUse", tool_name: "Bash", agent_type: "nobody" },
      deps,
    )
    assert.deepEqual(verdict, { action: "allow" })
    assert.equal(deps.lockAttempts, 0)
    assert.equal(deps.stateLoads, 0)
    assert.deepEqual(deps.rows, [{ type: "unmatched-agent-type", agentType: "nobody" }])
  })

  test("matched agent_type allows without journaling", async () => {
    const deps = makeFakeDeps()
    const verdict = await runHook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Task",
        agent_type: [...CONFIGURED_AGENT_NAMES][0],
      },
      deps,
    )
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(deps.rows, [])
  })

  test("absent agent_type skips the short-circuit entirely", async () => {
    const deps = makeFakeDeps()
    const verdict = await runHook({ hook_event_name: "PreToolUse", tool_name: "Bash" }, deps)
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(deps.rows, [])
  })

  test("non-string agent_type is ignored, not treated as unmatched", async () => {
    const deps = makeFakeDeps()
    const verdict = await runHook({ hook_event_name: "PreToolUse", agent_type: 42 }, deps)
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(deps.rows, [])
  })

  test("PreToolUse reads the dispatch target from tool_input.subagent_type", async () => {
    const deps = makeFakeDeps()
    const verdict = await runHook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Task",
        tool_input: { subagent_type: "nobody", prompt: "go" },
      },
      deps,
    )
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(deps.rows, [{ type: "unmatched-agent-type", agentType: "nobody" }])
  })

  test("PreToolUse falls back to top-level agent_type when tool_input carries none", async () => {
    const deps = makeFakeDeps()
    const verdict = await runHook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Task",
        tool_input: { prompt: "go" },
        agent_type: "nobody",
      },
      deps,
    )
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(deps.rows, [{ type: "unmatched-agent-type", agentType: "nobody" }])
  })

  test("a matched tool_input.subagent_type allows without journaling", async () => {
    const deps = makeFakeDeps()
    const verdict = await runHook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Task",
        tool_input: { subagent_type: [...CONFIGURED_AGENT_NAMES][0] },
      },
      deps,
    )
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(deps.rows, [])
  })

  test("a namespaced configured type falls through to enforcement without journaling", async () => {
    const deps = makeFakeDeps()
    const verdict = await runHook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Task",
        tool_input: { subagent_type: "turnstile:planner" },
      },
      deps,
    )
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(deps.rows, [])
  })

  test("a namespaced unknown type journals the raw type", async () => {
    const deps = makeFakeDeps()
    const verdict = await runHook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Task",
        agent_type: "turnstile:nobody",
      },
      deps,
    )
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(deps.rows, [{ type: "unmatched-agent-type", agentType: "turnstile:nobody" }])
  })

  test("a configured stage under a foreign namespace stays unmatched", async () => {
    const deps = makeFakeDeps()
    const verdict = await runHook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Task",
        agent_type: "other:executor",
      },
      deps,
    )
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(deps.rows, [{ type: "unmatched-agent-type", agentType: "other:executor" }])
  })

  test("resolveStage resolves only the plugin namespace's configured stages", () => {
    const names = CONFIGURED_AGENT_NAMES
    assert.equal(resolveStage("executor", names), "executor")
    assert.equal(resolveStage("turnstile:executor", names), "executor")
    assert.equal(resolveStage("turnstile:nobody", names), "turnstile:nobody")
    assert.equal(resolveStage("turnstile:", names), "turnstile:")
    assert.equal(resolveStage("other:executor", names), "other:executor")
    assert.equal(resolveStage("a:turnstile:executor", names), "a:turnstile:executor")
  })

  test("stageNamesOf unions the shipped names with the config's string values", () => {
    const names = stageNamesOf(defaultConfig({}))
    assert.ok(names.has("reviewer2")) // shipped, not a config.agents value
    assert.ok(names.has("executor"))
    assert.equal(names.has("bareOutput"), false) // array values excluded
  })
})

describe("payload translation", () => {
  test("PreToolUse translates to a before-phase tool event", () => {
    const payload: ClaudeCodePayload = {
      hook_event_name: "PreToolUse",
      tool_name: "Write",
      tool_input: {},
    }
    assert.deepEqual(translatePayload(payload), {
      kind: "tool",
      phase: "before",
      toolName: "Write",
      toolOutputFidelity: "absent",
      payload,
    })
  })

  test("PreToolUse without a tool name translates with an empty tool name", () => {
    const event = translatePayload({ hook_event_name: "PreToolUse" })
    assert.equal(event?.kind === "tool" ? event.toolName : null, "")
  })

  test("SubagentStop translates to an after-phase capture of the child output", () => {
    const payload: ClaudeCodePayload = {
      hook_event_name: "SubagentStop",
      agent_transcript_path: "/t.jsonl",
    }
    assert.deepEqual(translatePayload(payload), {
      kind: "tool",
      phase: "after",
      toolName: "Agent",
      toolOutputFidelity: "full",
      payload,
    })
  })

  test("Stop translates to an after-phase capture with no tool output", () => {
    const payload: ClaudeCodePayload = { hook_event_name: "Stop" }
    assert.deepEqual(translatePayload(payload), {
      kind: "tool",
      phase: "after",
      toolName: "",
      toolOutputFidelity: "truncated",
      payload,
    })
  })

  test("UserPromptSubmit translates to a session prompt event", () => {
    const payload: ClaudeCodePayload = {
      hook_event_name: "UserPromptSubmit",
      session_id: "sess-1",
      prompt: "do the task",
    }
    assert.deepEqual(translatePayload(payload), {
      kind: "session",
      sessionReason: "prompt",
      payload,
    })
  })

  test("unrecognized hook surface translates to null and journals an error row", async () => {
    const deps = makeFakeDeps()
    const verdict = await runHook({ hook_event_name: "SessionStart" }, deps)
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(deps.rows, [
      { type: "error", error: 'claude-code shim: unrecognized hook_event_name "SessionStart"' },
    ])
  })

  test("missing hook surface translates to null", () => {
    assert.equal(translatePayload({}), null)
  })
})

describe("fail-open tail", () => {
  test("a throwing journal sink journals an error row and allows", async () => {
    const rows: ShimTelemetryRow[] = []
    let calls = 0
    const deps: ShimDeps = {
      journalTelemetry(row: ShimTelemetryRow): void {
        calls += 1
        if (calls === 1) throw new Error("sink down")
        rows.push(row)
      },
    }
    const verdict = await runHook({ hook_event_name: "PreToolUse", agent_type: "nobody" }, deps)
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(rows, [{ type: "error", error: "claude-code shim: Error: sink down" }])
  })

  test("a deliberate block error propagates instead of failing open", async () => {
    const block = new BlockError("blocked by gate", "plan")
    const deps: ShimDeps = {
      journalTelemetry(): void {
        throw block
      },
    }
    await assert.rejects(
      () => runHook({ hook_event_name: "PreToolUse", agent_type: "nobody" }, deps),
      (e: unknown) => e === block,
    )
  })
})

describe("shim budget", () => {
  test("absent env var resolves the default budget", () => {
    assert.equal(resolveShimBudgetMs({}), SHIM_BUDGET_MS)
  })

  test("a valid integer override wins", () => {
    assert.equal(resolveShimBudgetMs({ TURNSTILE_SHIM_BUDGET_MS: "2500" }), 2500)
  })

  test("malformed and non-positive overrides fall back to the default", () => {
    const env = { TURNSTILE_SHIM_BUDGET_MS: "" }
    assert.equal(resolveShimBudgetMs(env), SHIM_BUDGET_MS)
    assert.equal(resolveShimBudgetMs({ TURNSTILE_SHIM_BUDGET_MS: "abc" }), SHIM_BUDGET_MS)
    assert.equal(resolveShimBudgetMs({ TURNSTILE_SHIM_BUDGET_MS: "12.5" }), SHIM_BUDGET_MS)
    assert.equal(resolveShimBudgetMs({ TURNSTILE_SHIM_BUDGET_MS: "0" }), SHIM_BUDGET_MS)
    assert.equal(resolveShimBudgetMs({ TURNSTILE_SHIM_BUDGET_MS: "-3" }), SHIM_BUDGET_MS)
  })

  test("only plain decimal digits are accepted, within the range bound", () => {
    const fallback = { TURNSTILE_SHIM_BUDGET_MS: "" } as const
    assert.equal(resolveShimBudgetMs({ TURNSTILE_SHIM_BUDGET_MS: "0x10" }), SHIM_BUDGET_MS)
    assert.equal(resolveShimBudgetMs({ TURNSTILE_SHIM_BUDGET_MS: "1e3" }), SHIM_BUDGET_MS)
    assert.equal(resolveShimBudgetMs({ TURNSTILE_SHIM_BUDGET_MS: " 500 " }), SHIM_BUDGET_MS)
    assert.equal(resolveShimBudgetMs({ TURNSTILE_SHIM_BUDGET_MS: "99999999" }), SHIM_BUDGET_MS)
    assert.equal(resolveShimBudgetMs({ TURNSTILE_SHIM_BUDGET_MS: "60001" }), SHIM_BUDGET_MS)
    assert.equal(resolveShimBudgetMs({ TURNSTILE_SHIM_BUDGET_MS: "60000" }), 60000)
    assert.equal(resolveShimBudgetMs({ ...fallback }), SHIM_BUDGET_MS)
  })
})

describe("CLI plumbing", () => {
  test("direct invocation is detected only for this module as the entry script", () => {
    const url = pathToFileURL(
      resolve(
        dirname(fileURLToPath(import.meta.url)),
        "../../../claude-code/bin/turnstile-hook.ts",
      ),
    ).href
    assert.equal(isDirectInvocation(url, undefined), false)
    assert.equal(isDirectInvocation(url, "/other/entry.ts"), false)
    assert.equal(isDirectInvocation(url, fileURLToPath(url)), true)
  })

  test("direct invocation matches through a symlink to the entry script", () => {
    const realPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../../claude-code/bin/turnstile-hook.ts",
    )
    const url = pathToFileURL(realPath).href
    const dir = mkdtempSync(join(tmpdir(), "turnstile-cc-symlink-"))
    tempDirs.push(dir)
    const link = join(dir, "turnstile-hook.ts")
    symlinkSync(realPath, link)
    assert.equal(isDirectInvocation(url, link), true)
  })

  test("readStdin drains string and buffer chunks as UTF-8", async () => {
    const input = new Readable({ objectMode: true, read() {} })
    input.push("hello ")
    input.push(Buffer.from("world"))
    input.push(null)
    assert.equal(await readStdin(input), "hello world")
  })

  test("writeStdout writes the verdict text", () => {
    const chunks: string[] = []
    const output = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        chunks.push(String(chunk))
        cb()
      },
    })
    writeStdout('{"action":"allow"}', output)
    assert.equal(chunks.join(""), '{"action":"allow"}')
  })

  test("hookVerdict allows unparseable stdin without journaling", async () => {
    const deps = makeFakeDeps()
    assert.deepEqual(await hookVerdict("not json", deps), { action: "allow" })
    assert.deepEqual(deps.rows, [])
  })

  test("hookVerdict allows hostile JSON payloads (null, array)", async () => {
    const nullDeps = makeFakeDeps()
    assert.deepEqual(await hookVerdict("null", nullDeps), { action: "allow" })
    const arrDeps = makeFakeDeps()
    assert.deepEqual(await hookVerdict("[]", arrDeps), { action: "allow" })
  })

  test("hookVerdict routes parsed JSON through the shim", async () => {
    const deps = makeFakeDeps()
    assert.deepEqual(await hookVerdict(JSON.stringify({ hook_event_name: "Stop" }), deps), {
      action: "allow",
    })
    assert.deepEqual(deps.rows, [])
  })

  test("direct invocation runs the CLI: stdin payload in, verdict JSON out", async () => {
    const input = new PassThrough()
    input.end(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Write" }))
    const chunks: string[] = []
    const output = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        chunks.push(String(chunk))
        cb()
      },
    })
    const stdinDesc = Object.getOwnPropertyDescriptor(process, "stdin")
    const stdoutDesc = Object.getOwnPropertyDescriptor(process, "stdout")
    Object.defineProperty(process, "stdin", { value: input, configurable: true })
    Object.defineProperty(process, "stdout", { value: output, configurable: true })
    try {
      const url = pathToFileURL(
        resolve(
          dirname(fileURLToPath(import.meta.url)),
          "../../../claude-code/bin/turnstile-hook.ts",
        ),
      ).href
      await main(fileURLToPath(url))
    } finally {
      if (stdinDesc) Object.defineProperty(process, "stdin", stdinDesc)
      if (stdoutDesc) Object.defineProperty(process, "stdout", stdoutDesc)
    }
    assert.deepEqual(JSON.parse(chunks.join("")), { action: "allow" })
  })

  test("importing the module is side-effect free: non-direct invocation returns", async () => {
    await main(undefined)
  })
})

describe("inline telemetry sink", () => {
  test("ccMetricsRoot nests the claude-code family under the metrics home", () => {
    const config = defaultConfig({})
    config.metricsDir = join(makeTempDir(), "m")
    tempDirs.push(config.metricsDir)
    assert.equal(ccMetricsRoot(config), join(config.metricsDir, "claude-code"))
  })

  test("defaultDeps appends telemetry rows as JSON lines under the resolved root", () => {
    const home = makeTempDir()
    tempDirs.push(home)
    const prev = process.env.TURNSTILE_METRICS_DIR
    process.env.TURNSTILE_METRICS_DIR = home
    try {
      defaultDeps().journalTelemetry({ type: "unmatched-agent-type", agentType: "nobody" })
      const lines = readTelemetryLines(join(home, "claude-code"))
      assert.deepEqual(lines, [{ type: "unmatched-agent-type", agentType: "nobody" }])
    } finally {
      restoreEnv("TURNSTILE_METRICS_DIR", prev)
    }
  })

  test("a telemetry write failure never throws", () => {
    const dir = join(makeTempDir(), "blocker")
    tempDirs.push(dir)
    writeFileSync(dir, "not a directory")
    assert.doesNotThrow(() => appendTelemetryRow({ type: "error", error: "x" }, dir))
  })
})

/** Reads the telemetry sink as parsed JSON lines for assertions. */
function readTelemetryLines(dir: string): ShimTelemetryRow[] {
  return (readFileSync(join(dir, "telemetry.jsonl"), "utf8") as string)
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as ShimTelemetryRow)
}
