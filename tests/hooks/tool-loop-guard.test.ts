/**
 * @fileoverview Tool-kind loop-guard tests: the `execute.after` default arm
 * counts identical tool calls (tool name + hashed arguments) per calling
 * session and, past `loopGuard.tool.threshold`, rewrites the call's result
 * into the synthetic suspension message with the `turnstile:
 * "loop-suspended"` metadata stamp and journals the `loop-suspended` row
 * (kind `tool`). Cases: below-threshold calls deliver their real results
 * untouched; the (threshold+1)-th identical call is rewritten; any argument
 * difference starts a fresh count; task/subagent tools never reach the
 * guard; an absent result journals the row without fabricating one; the
 * disabled config counts nothing; and the fail-open contract — an internal
 * guard error journals `type:"error"` and leaves the real result standing.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { turnstile } from "../../opencode/turnstile.ts"
import {
  callTool,
  isolatedEnv,
  journalEntries,
  makeFakeHost,
  tmpDir,
  type FakeHost,
} from "../support/helpers.ts"

/** Boots the plugin with a small tool threshold for fast suspension tests. */
async function bootLoop(
  config: Record<string, any> = {},
): Promise<{ h: FakeHost; dispose: () => void; metricsDir: string }> {
  const metricsDir = tmpDir()
  const h = makeFakeHost()
  const setup = turnstile(h.host, {
    env: isolatedEnv(metricsDir),
    config: {
      home: metricsDir,
      alwaysEnforce: true,
      loopGuard: {
        enabled: true,
        tool: { threshold: 2 },
        test: { threshold: 4 },
        review: { threshold: 2 },
      },
      ...config,
    },
  })
  const dispose = (await setup(h.host)) as () => void
  return { h, dispose, metricsDir }
}

/** Fires one bash execute.after delivery with the given arguments. */
async function fireBash(
  h: FakeHost,
  sessionID: string,
  command: string,
  output = "real output",
): Promise<Record<string, any>> {
  const event: Record<string, any> = {
    tool: "bash",
    sessionID,
    input: { command },
    result: { output, metadata: {} },
  }
  await callTool(h, "execute.after", event)
  return event
}

/** The first `threshold` identical calls deliver their real results. */
test("tool loop guard: calls at or below the threshold deliver their real results", async () => {
  const { h, dispose, metricsDir } = await bootLoop()
  try {
    for (let i = 0; i < 2; i++) {
      const event = await fireBash(h, "p1", "npm test")
      assert.equal(event.result.output, "real output")
      assert.equal(event.result.metadata.turnstile, undefined)
    }
    assert.equal(journalEntries(metricsDir).filter((e) => e.type === "loop-suspended").length, 0)
  } finally {
    dispose()
  }
})

/** The (threshold+1)-th identical call is rewritten with the stamp and row. */
test("tool loop guard: the call past the threshold is suspended with the stamp and row", async () => {
  const { h, dispose, metricsDir } = await bootLoop()
  try {
    await fireBash(h, "p1", "npm test")
    await fireBash(h, "p1", "npm test")
    const event = await fireBash(h, "p1", "npm test")
    assert.ok(String(event.result.output).startsWith("[turnstile] loop suspended:"))
    assert.ok(String(event.result.output).includes("3 times (threshold 2)"))
    assert.equal(event.result.metadata.turnstile, "loop-suspended")
    const rows = journalEntries(metricsDir).filter((e) => e.type === "loop-suspended")
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.kind, "tool")
    assert.equal(rows[0]!.tool, "bash")
    assert.equal(rows[0]!.cycles, 3)
    assert.equal(rows[0]!.threshold, 2)
    assert.equal(typeof rows[0]!.target, "string")
    assert.equal(rows[0]!.target.includes("npm"), false)
    // Uniform block-reason journaling: the suspension also carries a
    // `blocked` row with the machine-readable reason.
    const blocked = journalEntries(metricsDir).filter((e) => e.type === "blocked")
    assert.equal(blocked.length, 1)
    assert.equal(blocked[0]!.reason, "tool-loop-suspended")
    assert.equal(blocked[0]!.kind, "tool")
    assert.equal(blocked[0]!.cycles, 3)
    assert.equal(blocked[0]!.threshold, 2)
  } finally {
    dispose()
  }
})

/** Below-threshold calls journal neither a `loop-suspended` nor a `blocked`
 *  row (the blocked row rides the same suspension path, never the pass path). */
test("tool loop guard: below-threshold calls journal no blocked row", async () => {
  const { h, dispose, metricsDir } = await bootLoop()
  try {
    for (let i = 0; i < 2; i++) await fireBash(h, "p1", "npm test")
    assert.equal(journalEntries(metricsDir).filter((e) => e.type === "blocked").length, 0)
  } finally {
    dispose()
  }
})

/** Any argument difference starts a fresh count (exact-args-identical). */
test("tool loop guard: an argument difference starts a fresh count", async () => {
  const { h, dispose } = await bootLoop()
  try {
    await fireBash(h, "p1", "npm test")
    await fireBash(h, "p1", "npm test")
    const different = await fireBash(h, "p1", "npm run ci")
    assert.equal(different.result.output, "real output")
    assert.equal(different.result.metadata.turnstile, undefined)
    const same = await fireBash(h, "p1", "npm test")
    assert.ok(String(same.result.output).startsWith("[turnstile] loop suspended:"))
  } finally {
    dispose()
  }
})

/** Task/subagent tools never reach the tool guard. */
test("tool loop guard: task deliveries are never counted", async () => {
  const { h, dispose, metricsDir } = await bootLoop()
  try {
    for (const tool of ["task", "subagent"]) {
      for (let i = 0; i < 5; i++) {
        const event: Record<string, any> = {
          tool,
          sessionID: "p1",
          input: { agent: "executor", prompt: "x" },
          result: { output: "child text" },
        }
        await callTool(h, "execute.after", event)
        assert.ok(String(event.result.output).includes("child text"))
      }
    }
    assert.equal(journalEntries(metricsDir).filter((e) => e.type === "loop-suspended").length, 0)
  } finally {
    dispose()
  }
})

/** An absent result journals the row and never fabricates a result object. */
test("tool loop guard: an absent result journals the row without fabricating one", async () => {
  const { h, dispose, metricsDir } = await bootLoop()
  try {
    const event: Record<string, any> = {
      tool: "bash",
      sessionID: "p1",
      input: { command: "npm test" },
    }
    for (let i = 0; i < 3; i++) await callTool(h, "execute.after", event)
    assert.equal(event.result, undefined)
    assert.equal(journalEntries(metricsDir).filter((e) => e.type === "loop-suspended").length, 1)
  } finally {
    dispose()
  }
})

/** The disabled config counts nothing and never rewrites. */
test("tool loop guard: a disabled config is inert", async () => {
  const { h, dispose, metricsDir } = await bootLoop({
    loopGuard: { enabled: false, tool: { threshold: 2 } },
  })
  try {
    for (let i = 0; i < 5; i++) {
      const event = await fireBash(h, "p1", "npm test")
      assert.equal(event.result.output, "real output")
    }
    assert.equal(journalEntries(metricsDir).filter((e) => e.type === "loop-suspended").length, 0)
  } finally {
    dispose()
  }
})

/** A nullish session ID is skipped (no counting, no row). */
test("tool loop guard: a nullish session ID is skipped", async () => {
  const { h, dispose, metricsDir } = await bootLoop()
  try {
    const event = await fireBash(h, undefined as unknown as string, "npm test")
    assert.equal(event.result.output, "real output")
    assert.equal(journalEntries(metricsDir).filter((e) => e.type === "loop-suspended").length, 0)
  } finally {
    dispose()
  }
})

/** A suspended read's result stays exactly the suspension message: the
 *  read-warning prepend is skipped when the result carries the
 *  `turnstile:"loop-suspended"` stamp. */
test("tool loop guard: a suspended read skips the read-warning prepend", async () => {
  const { h, dispose, metricsDir } = await bootLoop()
  try {
    let event: Record<string, any> = {
      tool: "read",
      sessionID: "p1",
      input: { filePath: "a.ts" },
      result: { output: "file bytes", metadata: {} },
    }
    for (let i = 0; i < 3; i++) await callTool(h, "execute.after", event)
    assert.ok(String(event.result.output).startsWith("[turnstile] loop suspended:"))
    assert.equal(event.result.metadata.turnstile, "loop-suspended")
    // The identical suspended read again: the output is exactly the
    // suspension message, no read-warning prepend.
    event = {
      tool: "read",
      sessionID: "p1",
      input: { filePath: "a.ts" },
      result: { output: "file bytes", metadata: {} },
    }
    await callTool(h, "execute.after", event)
    assert.ok(String(event.result.output).startsWith("[turnstile] loop suspended:"))
    assert.equal(String(event.result.output).includes("[turnstile] Warning:"), false)
    assert.equal(event.result.metadata.turnstile, "loop-suspended")
    // The suspended read still journals its telemetry row (the before-hook
    // already counted it); only the warning prepend is skipped.
    const readRows = journalEntries(metricsDir).filter(
      (e) => e.type === "tool" && e.tool === "read",
    )
    assert.equal(readRows.length, 4)
  } finally {
    dispose()
  }
})

/** Fail-open: an internal guard error journals `type:"error"` and the real
 *  result stands; nothing throws out of execute.after. */
test("tool loop guard: an internal error journals and leaves the real result", async () => {
  const { h, dispose, metricsDir } = await bootLoop()
  try {
    const hostileInput: Record<string, unknown> = {}
    Object.defineProperty(hostileInput, "command", {
      enumerable: true,
      get() {
        throw new Error("hostile args")
      },
    })
    const event: Record<string, any> = {
      tool: "bash",
      sessionID: "p1",
      input: hostileInput,
      result: { output: "real output", metadata: {} },
    }
    await callTool(h, "execute.after", event)
    assert.equal(event.result.output, "real output")
    assert.equal(event.result.metadata.turnstile, undefined)
    const errors = journalEntries(metricsDir).filter(
      (e) => e.type === "error" && String(e.error).includes("tool loop-guard"),
    )
    assert.equal(errors.length, 1)
  } finally {
    dispose()
  }
})

/** Parent-session calls are counted like child calls (per calling session). */
test("tool loop guard: counters are per calling session", async () => {
  const { h, dispose } = await bootLoop()
  try {
    await fireBash(h, "p1", "npm test")
    await fireBash(h, "p1", "npm test")
    // A different session's identical call is a fresh count.
    const other = await fireBash(h, "p2", "npm test")
    assert.equal(other.result.output, "real output")
    const suspended = await fireBash(h, "p1", "npm test")
    assert.ok(String(suspended.result.output).startsWith("[turnstile] loop suspended:"))
  } finally {
    dispose()
  }
})

/** A latched target re-issues the suspension message but is not re-counted
 *  and journals no further rows (the latch: the noise stops, the steering
 *  keeps flowing). */
test("tool loop guard: a latched target re-issues the message without new rows", async () => {
  const { h, dispose, metricsDir } = await bootLoop()
  try {
    await fireBash(h, "p1", "npm test")
    await fireBash(h, "p1", "npm test")
    const first = await fireBash(h, "p1", "npm test")
    assert.ok(String(first.result.output).startsWith("[turnstile] loop suspended:"))
    for (let i = 0; i < 3; i++) {
      const event = await fireBash(h, "p1", "npm test")
      assert.ok(String(event.result.output).startsWith("[turnstile] loop suspended:"))
      assert.equal(event.result.metadata.turnstile, "loop-suspended")
    }
    assert.equal(journalEntries(metricsDir).filter((e) => e.type === "blocked").length, 1)
    assert.equal(journalEntries(metricsDir).filter((e) => e.type === "loop-suspended").length, 1)
  } finally {
    dispose()
  }
})

/** A latched target with an absent result suppresses the rows and never
 *  fabricates a result (the same absent-result contract as the first
 *  suspension). */
test("tool loop guard: a latched target with an absent result stays absent", async () => {
  const { h, dispose, metricsDir } = await bootLoop()
  try {
    const event: Record<string, any> = {
      tool: "bash",
      sessionID: "p1",
      input: { command: "npm test" },
    }
    for (let i = 0; i < 3; i++) await callTool(h, "execute.after", event)
    assert.equal(event.result, undefined)
    assert.equal(journalEntries(metricsDir).filter((e) => e.type === "loop-suspended").length, 1)
    for (let i = 0; i < 3; i++) await callTool(h, "execute.after", event)
    assert.equal(event.result, undefined)
    assert.equal(journalEntries(metricsDir).filter((e) => e.type === "loop-suspended").length, 1)
    assert.equal(journalEntries(metricsDir).filter((e) => e.type === "blocked").length, 1)
  } finally {
    dispose()
  }
})
