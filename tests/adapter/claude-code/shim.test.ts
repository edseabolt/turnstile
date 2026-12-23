/**
 * @fileoverview Tests for the Claude Code shim: the `agent_type`
 * short-circuit (telemetry row, no state load), payload translation for
 * each hook surface, the fail-open tail, the CLI plumbing (budget override,
 * stdin/stdout IO, direct-invocation guard), the journaler-backed telemetry
 * seam, and the startup hard stops mapping to the block verdict.
 */

import assert from "node:assert/strict"
import { PassThrough, Readable, Writable } from "node:stream"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { dirname } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { after, describe, test } from "node:test"
import { BlockError } from "../../../src/gates/gates.ts"
import {
  CONFIGURED_AGENT_NAMES,
  agentTypeOf,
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
import { openDatabase } from "../../../src/journal/db.ts"
import { appendChainedRowsInTx } from "../../../src/journal/db-journaler.ts"
import { sessionStateSink } from "../../../src/journal/anchor.ts"
import { verifyJournalChain } from "../../../src/journal/verify.ts"
import {
  SHIM_BUDGET_MS,
  bindCcAnchorSinks,
  defaultDeps,
  hookVerdict,
  isDirectInvocation,
  main,
  readStdin,
  resolveShimBudgetMs,
  runCliLive,
  startupBlockExit,
  writeStdout,
} from "../../../claude-code/bin/turnstile-hook.ts"

/** Records every shim interaction so tests assert exact side effects. */
function makeFakeDeps(): ShimDeps & { rows: ShimTelemetryRow[] } {
  return {
    rows: [],
    journalTelemetry(row: ShimTelemetryRow): void {
      this.rows.push(row)
    },
  }
}

/** Builds a temp directory cleaned up after the suite. */
function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "turnstile-cc-shim-"))
}

const tempDirs: string[] = []
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

/**
 * Restores one environment variable after a test mutated it.
 * @param key The env var name.
 * @param prev The prior value, or undefined when it was unset.
 */
function restoreEnv(key: string, prev: string | undefined): void {
  if (prev === undefined) delete process.env[key]
  else process.env[key] = prev
}

/**
 * Isolates one test's environment: a temp turnstile home and the startup
 * guards bypassed.
 * @param home The temp turnstile home.
 * @returns The prior values to restore, keyed by env name.
 */
function isolateEnv(home: string): Map<string, string | undefined> {
  const keys = ["TURNSTILE_HOME", "TURNSTILE_SKIP_STARTUP_GUARDS", "TURNSTILE_CONFIG"]
  const prev = new Map(keys.map((k) => [k, process.env[k]]))
  process.env.TURNSTILE_HOME = home
  process.env.TURNSTILE_SKIP_STARTUP_GUARDS = "1"
  delete process.env.TURNSTILE_CONFIG
  return prev
}

/** Restores an environment snapshot taken by {@link isolateEnv}. */
function restoreIsolatedEnv(prev: Map<string, string | undefined>): void {
  for (const [key, value] of prev) restoreEnv(key, value)
}

describe("agent_type short-circuit", () => {
  test("unmatched agent_type journals telemetry without loading state", async () => {
    const deps = makeFakeDeps()
    const verdict = await runHook(
      { hook_event_name: "PreToolUse", tool_name: "Bash", agent_type: "nobody" },
      deps,
    )
    assert.deepEqual(verdict, { action: "allow" })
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
  test("an empty agent_type is absent: the payload reaches enforcement unmatched-free", async () => {
    // The live host sends `agent_type: ""` on the stop surfaces; treating it
    // as absent lets the payload reach the state cycle, where the
    // dispatch-queue attribution runs, instead of short-circuiting it.
    const deps = makeFakeDeps()
    const verdict = await runHook(
      { hook_event_name: "SubagentStop", session_id: "s", agent_type: "", tool_response: "x" },
      deps,
    )
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(deps.rows, [])
    assert.equal(agentTypeOf({ hook_event_name: "SubagentStop", agent_type: "" }), undefined)
    assert.equal(
      agentTypeOf({ hook_event_name: "PreToolUse", tool_input: { subagent_type: "" } }),
      undefined,
    )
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

  test("PostToolUse translates to an after-phase capture of the tool response", () => {
    const payload: ClaudeCodePayload = {
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    }
    assert.deepEqual(translatePayload(payload), {
      kind: "tool",
      phase: "after",
      toolName: "Bash",
      toolOutputFidelity: "full",
      payload,
    })
  })

  test("PostToolUse without a tool name translates with an empty tool name", () => {
    const event = translatePayload({ hook_event_name: "PostToolUse" })
    assert.equal(event?.kind === "tool" ? event.toolName : null, "")
  })

  test("PostToolUse through the translation-only entry allows without an error row", async () => {
    const deps = makeFakeDeps()
    const verdict = await runHook({ hook_event_name: "PostToolUse", tool_name: "Bash" }, deps)
    assert.deepEqual(verdict, { action: "allow" })
    assert.deepEqual(deps.rows, [])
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

describe("startup block mapping", () => {
  test("an Error throw surfaces its message as the block reason on both channels", () => {
    const chunks: string[] = []
    const errChunks: string[] = []
    const output = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        chunks.push(String(chunk))
        cb()
      },
    })
    const error = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        errChunks.push(String(chunk))
        cb()
      },
    })
    const code = startupBlockExit({ output, error }, new Error("db hard stop"))
    assert.equal(code, 2)
    const verdict = JSON.parse(chunks.join("")) as { decision?: string; reason?: string }
    assert.equal(verdict.decision, "block")
    assert.equal(verdict.reason, "db hard stop")
    assert.equal(errChunks.join(""), "db hard stop\n")
  })

  test("a non-Error throw surfaces its string form and defaults stderr to the process channel", () => {
    const chunks: string[] = []
    const output = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        chunks.push(String(chunk))
        cb()
      },
    })
    const originalStderr = process.stderr
    const errChunks: string[] = []
    const error = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        errChunks.push(String(chunk))
        cb()
      },
    })
    Object.defineProperty(process, "stderr", { value: error, configurable: true })
    try {
      const code = startupBlockExit({ output }, "plain string stop")
      assert.equal(code, 2)
      const verdict = JSON.parse(chunks.join("")) as { reason?: string }
      assert.equal(verdict.reason, "plain string stop")
      assert.equal(errChunks.join(""), "plain string stop\n")
    } finally {
      Object.defineProperty(process, "stderr", {
        value: originalStderr,
        writable: true,
        configurable: true,
      })
    }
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
    const home = makeTempDir()
    tempDirs.push(home)
    const prev = isolateEnv(home)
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
      restoreIsolatedEnv(prev)
    }
    assert.deepEqual(JSON.parse(chunks.join("")), { action: "allow" })
  })

  test("importing the module is side-effect free: non-direct invocation returns", async () => {
    await main(undefined)
  })
})

describe("journaler-backed telemetry seam", () => {
  /** Env overrides isolating the home and skipping the startup guards. */
  function isolatedEnv(home: string): Record<string, string | undefined> {
    return { TURNSTILE_HOME: home, TURNSTILE_SKIP_STARTUP_GUARDS: "1" }
  }

  test("defaultDeps journals telemetry rows into the claude-code family", () => {
    const home = makeTempDir()
    tempDirs.push(home)
    const prev = { ...process.env }
    Object.assign(process.env, isolatedEnv(home))
    try {
      const deps = defaultDeps()
      deps.journalTelemetry({ type: "unmatched-agent-type", agentType: "nobody" })
      const rows = deps.store
        .readEntries({ harness: "claude-code", family: "shared" })
        .map((row) => JSON.parse(row.payload) as Record<string, unknown>)
      // The journaler stamps every row with its wall-clock ts.
      assert.deepEqual(
        rows.map(({ ts: _t, ...rest }) => rest),
        [{ type: "unmatched-agent-type", agentType: "nobody" }],
      )
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in prev)) delete process.env[key as keyof NodeJS.ProcessEnv]
      }
      Object.assign(process.env, prev)
    }
  })

  test("a config load failure journals the error row and falls back", () => {
    const home = makeTempDir()
    tempDirs.push(home)
    const file = join(home, "turnstile.json")
    writeFileSync(file, JSON.stringify({ notARealKey: 1 }))
    const prev = { ...process.env }
    Object.assign(process.env, isolatedEnv(home), { TURNSTILE_CONFIG: file })
    try {
      const deps = defaultDeps()
      assert.equal(deps.config.planUserReview, false) // the fallback held
      const rows = deps.store
        .readEntries({ harness: "claude-code", family: "shared" })
        .map((row) => JSON.parse(row.payload) as { type?: string; error?: string })
      const errors = rows.filter(
        (r) => r.type === "error" && /claude-code config:/.test(r.error ?? ""),
      )
      assert.equal(errors.length, 1)
      // The stderr warning is once per process (the config-resolution suite
      // covers it); this test only asserts the journaled row.
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in prev)) delete process.env[key as keyof NodeJS.ProcessEnv]
      }
      Object.assign(process.env, prev)
    }
  })

  test("a non-fatal config warning journals its error row and keeps the load", () => {
    const home = makeTempDir()
    tempDirs.push(home)
    const file = join(home, "turnstile.json")
    // A wrongly-typed value is skipped with a warning; unknown keys throw, so
    // this stays on the warnings path (the load succeeds).
    writeFileSync(file, JSON.stringify({ planUserReview: "yes" }))
    const prev = { ...process.env }
    Object.assign(process.env, isolatedEnv(home), { TURNSTILE_CONFIG: file })
    try {
      const deps = defaultDeps()
      assert.equal(deps.config.planUserReview, false) // the default held
      const rows = deps.store
        .readEntries({ harness: "claude-code", family: "shared" })
        .map((row) => JSON.parse(row.payload) as { type?: string; error?: string })
      const warnings = rows.filter(
        (r) => r.type === "error" && /planUserReview/.test(r.error ?? ""),
      )
      assert.equal(warnings.length, 1)
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in prev)) delete process.env[key as keyof NodeJS.ProcessEnv]
      }
      Object.assign(process.env, prev)
    }
  })

  test("CC telemetry appends close epochs at the configured cadence", () => {
    const home = makeTempDir()
    tempDirs.push(home)
    const prev = isolateEnv(home)
    try {
      const deps = defaultDeps()
      // Past the default epoch cadence (512 data rows): the hook journaler
      // closes the epoch inline like the OpenCode side, and the closed
      // ref's anchor publishes through the shim's bound sinks and drain.
      for (let i = 0; i < 520; i++) {
        deps.journalTelemetry({ type: "unmatched-agent-type", agentType: `nobody-${i}` })
      }
      const epochs = deps.store
        .readEntries({ harness: "claude-code" })
        .filter((row) => row.type === "chain-epoch")
      assert.equal(epochs.length, 1, "exactly the cadence close at row 512")
      const payload = JSON.parse(epochs[0]!.payload) as { epoch: number; count: number }
      assert.equal(payload.epoch, 0)
      assert.equal(payload.count, 512)
    } finally {
      restoreIsolatedEnv(prev)
    }
  })

  test("a persisted dropped-writes window is re-announced through the journaler", () => {
    const home = makeTempDir()
    tempDirs.push(home)
    // A prior session degraded: the counter persists in the database's meta
    // table, and the next hook start re-announces the window as an error row.
    const dbPath = join(home, "turnstile.db")
    const db = openDatabase(dbPath, { busyTimeoutMs: 50 })
    db.store.setMeta("droppedWrites", "5")
    // One settled row keeps the migration guard out of the way (it only
    // fires on an empty database beside legacy files); the announcement is
    // what this test drives.
    db.store.withImmediateWrite((tx) => {
      tx.insertEntry({
        harness: "claude-code",
        family: "shared",
        ts: "2026-01-01T00:00:00.000Z",
        type: "gate",
        sessionID: null,
        payload: '{"type":"gate"}',
        prevHash: "",
        hash: "x",
      })
    })
    db.close()
    const prev = isolateEnv(home)
    // The guards run for real here (the bypass would skip the announcement);
    // the seeded row keeps the migration guard out of the way.
    delete process.env.TURNSTILE_SKIP_STARTUP_GUARDS
    try {
      const deps = defaultDeps()
      const rows = deps.store
        .readEntries({ harness: "claude-code", family: "shared" })
        .map((row) => JSON.parse(row.payload) as { type?: string; error?: string })
      const notices = rows.filter(
        (r) => r.type === "error" && /dropped 5 journal writes/.test(r.error ?? ""),
      )
      assert.equal(notices.length, 1)
    } finally {
      restoreIsolatedEnv(prev)
    }
  })

  test("a startup hard stop maps to the block verdict (exit 2)", async () => {
    const home = makeTempDir()
    tempDirs.push(home)
    // A directory occupies the database path, so the writability probe's
    // open fails and the guard throws its fail-closed message. The guards
    // bypass stays unset: this is the deliberate fail-closed path.
    mkdirSync(join(home, "turnstile.db"))
    const prev = { ...process.env }
    Object.assign(process.env, isolatedEnv(home))
    delete process.env.TURNSTILE_SKIP_STARTUP_GUARDS
    const input = new PassThrough()
    input.end(JSON.stringify({ hook_event_name: "Stop" }))
    const chunks: string[] = []
    const errChunks: string[] = []
    const output = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        chunks.push(String(chunk))
        cb()
      },
    })
    const error = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        errChunks.push(String(chunk))
        cb()
      },
    })
    try {
      const code = await runCliLive({ input, output, error })
      assert.equal(code, 2)
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in prev)) delete process.env[key as keyof NodeJS.ProcessEnv]
      }
      Object.assign(process.env, prev)
    }
    const verdict = JSON.parse(chunks.join("")) as { decision?: string; reason?: string }
    assert.equal(verdict.decision, "block")
    assert.match(verdict.reason ?? "", /not writable/)
    assert.match(errChunks.join(""), /not writable/)
  })
})

describe("anchor sink binding and per-invocation drain", () => {
  /** A stdin/stdout pair carrying one ended payload, with the output captured. */
  function makeIo(payload: Record<string, unknown>): {
    io: { input: PassThrough; output: Writable; error: Writable }
    chunks: string[]
  } {
    const input = new PassThrough()
    input.end(JSON.stringify(payload))
    const chunks: string[] = []
    const output = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        chunks.push(String(chunk))
        cb()
      },
    })
    const error = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        cb()
      },
    })
    return { io: { input, output, error }, chunks }
  }

  /** Isolates the env with tamper evidence enabled at a small cadence. */
  function isolateTamperEnv(home: string): Map<string, string | undefined> {
    const file = join(home, "turnstile.json")
    writeFileSync(file, JSON.stringify({ tamperEvidence: { enabled: true, epochEntries: 4 } }))
    const prev = isolateEnv(home)
    process.env.TURNSTILE_CONFIG = file
    return prev
  }

  test("bindCcAnchorSinks binds the configured sinks and the drain publishes closed refs", async () => {
    const home = makeTempDir()
    tempDirs.push(home)
    const prev = isolateTamperEnv(home)
    try {
      const deps = defaultDeps()
      await bindCcAnchorSinks(deps)
      for (let i = 0; i < 5; i++) {
        deps.journalTelemetry({ type: "unmatched-agent-type", agentType: `nobody-${i}` })
      }
      await deps.drainAnchors!()
      const anchors = deps.store.anchorsForVerify()
      assert.ok(
        anchors.some((a) => a.harness === "claude-code"),
        "the closed epoch's ref landed in the anchors table under harness claude-code",
      )
    } finally {
      restoreIsolatedEnv(prev)
    }
  })

  test("bindCcAnchorSinks journals a resolution warning and keeps the deps usable", async () => {
    const home = makeTempDir()
    tempDirs.push(home)
    const file = join(home, "turnstile.json")
    const missing = join(home, "missing-sink.mjs")
    writeFileSync(
      file,
      JSON.stringify({ tamperEvidence: { enabled: true, anchor: [{ plugin: missing }] } }),
    )
    const prev = isolateEnv(home)
    process.env.TURNSTILE_CONFIG = file
    try {
      const deps = defaultDeps()
      await bindCcAnchorSinks(deps)
      const rows = deps.store
        .readEntries({ harness: "claude-code", family: "shared" })
        .map((row) => JSON.parse(row.payload) as { type?: string; error?: string })
      const warnings = rows.filter((r) => r.type === "error" && /anchor-sink:/.test(r.error ?? ""))
      assert.equal(warnings.length, 1, "the failed plugin import journaled its warning")
      // The deps stay usable after the failed resolution.
      deps.journalTelemetry({ type: "unmatched-agent-type", agentType: "nobody" })
    } finally {
      restoreIsolatedEnv(prev)
    }
  })

  test("bindCcAnchorSinks contains a throwing binder and journals the failure", async () => {
    const home = makeTempDir()
    tempDirs.push(home)
    const prev = isolateTamperEnv(home)
    try {
      const deps = defaultDeps()
      const throwing = {
        ...deps,
        bindAnchorSinks: () => {
          throw new Error("bind boom")
        },
      }
      await bindCcAnchorSinks(throwing)
      const rows = deps.store
        .readEntries({ harness: "claude-code", family: "shared" })
        .map((row) => JSON.parse(row.payload) as { type?: string; error?: string })
      const errors = rows.filter(
        (r) => r.type === "error" && /anchor-sink: resolution failed/.test(r.error ?? ""),
      )
      assert.equal(errors.length, 1, "the binder failure journaled its error row")
    } finally {
      restoreIsolatedEnv(prev)
    }
  })

  test("runCliLive drains the anchor refs once, after the output write", async () => {
    const home = makeTempDir()
    tempDirs.push(home)
    const prev = isolateTamperEnv(home)
    try {
      const deps = defaultDeps()
      let drains = 0
      let drainedAfterOutput = false
      const spied = {
        ...deps,
        drainAnchors: (): Promise<void> => {
          drains += 1
          drainedAfterOutput = chunks.length > 0
          return Promise.resolve()
        },
      }
      const { io, chunks } = makeIo({ hook_event_name: "PreToolUse", tool_name: "Write" })
      const code = await runCliLive(io, spied)
      assert.equal(code, 0)
      assert.equal(drains, 1, "exactly one drain per invocation")
      assert.equal(drainedAfterOutput, true, "the drain ran after the verdict was written")
    } finally {
      restoreIsolatedEnv(prev)
    }
  })

  test("runCliLive skips the drain for plain deps", async () => {
    let drains = 0
    const deps = {
      ...makeFakeDeps(),
      drainAnchors: (): Promise<void> => {
        drains += 1
        return Promise.resolve()
      },
    }
    const { io } = makeIo({ hook_event_name: "PreToolUse", tool_name: "Write" })
    const code = await runCliLive(io, deps)
    assert.equal(code, 0)
    assert.equal(drains, 0, "plain deps have no journaler to drain")
  })

  test("runCliLive contains a rejecting drain and keeps the exit code", async () => {
    const home = makeTempDir()
    tempDirs.push(home)
    const prev = isolateTamperEnv(home)
    try {
      const deps = { ...defaultDeps(), drainAnchors: () => Promise.reject(new Error("boom")) }
      const { io, chunks } = makeIo({ hook_event_name: "PreToolUse", tool_name: "Write" })
      const code = await runCliLive(io, deps)
      assert.equal(code, 0)
      assert.match(chunks.join(""), /"action":"allow"/, "the verdict still printed")
      const rows = deps.store
        .readEntries({ harness: "claude-code", family: "shared" })
        .map((row) => JSON.parse(row.payload) as { type?: string; error?: string })
      assert.ok(
        rows.some((r) => r.type === "error" && /anchor-drain:/.test(r.error ?? "")),
        "the rejecting drain journaled its error row",
      )
    } finally {
      restoreIsolatedEnv(prev)
    }
  })

  test("enforce deps without a drain skip it without error", async () => {
    const home = makeTempDir()
    tempDirs.push(home)
    const prev = isolateTamperEnv(home)
    try {
      const deps = { ...defaultDeps(), drainAnchors: undefined }
      const { io } = makeIo({ hook_event_name: "PreToolUse", tool_name: "Write" })
      const code = await runCliLive(io, deps)
      assert.equal(code, 0)
    } finally {
      restoreIsolatedEnv(prev)
    }
  })

  test("defaultDeps wires the anchor fan-out seams onto the journaler", async () => {
    const home = makeTempDir()
    tempDirs.push(home)
    const prev = isolateTamperEnv(home)
    try {
      const deps = defaultDeps()
      // The queue dep feeds the journaler's fan-out: a ref queued through it
      // publishes through the bound sinks when the drain dep runs.
      deps.bindAnchorSinks?.([
        sessionStateSink({ store: deps.store, harness: "claude-code", projectDir: home }),
      ])
      deps.queueAnchorRefs?.([
        {
          sink: "",
          source: "claude-code/shared",
          epoch: 0,
          root: "root-0",
          head: "head-0",
          ts: "2026-01-01T00:00:00.000Z",
        },
      ])
      await deps.drainAnchors?.()
      const anchors = deps.store.anchorsForVerify()
      assert.ok(
        anchors.some((a) => a.harness === "claude-code" && a.source === "claude-code/shared"),
        "the queued ref published through the wired seams",
      )
      // A failed publish through the drain dep journals its error row (the
      // drain's journal callback routes into the journaler): rebinding
      // replaces the sink list, so the next drain publishes to the failing
      // sink only.
      deps.bindAnchorSinks?.([
        {
          id: "failing-sink",
          trustDomain: "host",
          publish: () => {
            throw new Error("sink boom")
          },
          verify: () => ({ status: "ok" as const, anchoredAt: "t" }),
        },
      ])
      deps.queueAnchorRefs?.([
        {
          sink: "",
          source: "claude-code/shared",
          epoch: 1,
          root: "root-1",
          head: "head-1",
          ts: "2026-01-01T00:00:00.000Z",
        },
      ])
      await deps.drainAnchors?.()
      const rows = deps.store
        .readEntries({ harness: "claude-code", family: "shared" })
        .map((row) => JSON.parse(row.payload) as { type?: string; error?: string })
      const errors = rows.filter((r) => r.type === "error" && /anchor-publish:/.test(r.error ?? ""))
      assert.equal(errors.length, 1, "the failed publish journaled its error row")
    } finally {
      restoreIsolatedEnv(prev)
    }
  })

  test("an existing open CC epoch closes and anchors cleanly after upgrade", async () => {
    const home = makeTempDir()
    tempDirs.push(home)
    const prev = isolateTamperEnv(home)
    try {
      // Seed today's pre-upgrade shape: a claude-code family whose epoch
      // never closed (the never-close cadence), via the port directly.
      const db = openDatabase(join(home, "turnstile.db"), { busyTimeoutMs: 50 })
      db.store.withImmediateWrite((tx) => {
        appendChainedRowsInTx(
          tx,
          "claude-code",
          "shared",
          [
            { type: "gate", n: 0 },
            { type: "gate", n: 1 },
          ],
          Number.MAX_SAFE_INTEGER,
        )
      })
      db.close()
      const deps = defaultDeps()
      await bindCcAnchorSinks(deps)
      // The first post-upgrade close sweeps the seeded open window plus the
      // new rows into one epoch; the drain publishes its ref.
      for (let i = 0; i < 5; i++) {
        deps.journalTelemetry({ type: "unmatched-agent-type", agentType: `nobody-${i}` })
      }
      await deps.drainAnchors!()
      const report = await verifyJournalChain({
        store: deps.store,
        sinks: [sessionStateSink({ store: deps.store, harness: "claude-code", projectDir: home })],
      })
      assert.equal(report.ok, true, "no false unanchored report after the upgrade")
    } finally {
      restoreIsolatedEnv(prev)
    }
  })

  test("an epoch stranded by a kill before the drain is healed by the next invocation", async () => {
    const home = makeTempDir()
    tempDirs.push(home)
    const prev = isolateTamperEnv(home)
    try {
      // First invocation: the cadence closes an epoch inline, and the
      // process "dies" before its drain — the ref lives only in the dead
      // journaler's in-memory pending list, so no sink ever received it.
      const killed = defaultDeps()
      await bindCcAnchorSinks(killed)
      for (let i = 0; i < 5; i++) {
        killed.journalTelemetry({ type: "unmatched-agent-type", agentType: `nobody-${i}` })
      }
      assert.equal(killed.store.anchorsForVerify().length, 0, "nothing published before the kill")
      // Second invocation: a fresh journaler with an empty pending list. Its
      // drain re-queues the committed-but-unanchored ref from the
      // chain-epoch row and publishes it, so the stranded epoch anchors.
      const next = defaultDeps()
      await bindCcAnchorSinks(next)
      await next.drainAnchors!()
      const report = await verifyJournalChain({
        store: next.store,
        sinks: [sessionStateSink({ store: next.store, harness: "claude-code", projectDir: home })],
      })
      assert.equal(report.ok, true, "the stranded epoch is anchored after the next invocation")
    } finally {
      restoreIsolatedEnv(prev)
    }
  })
})
