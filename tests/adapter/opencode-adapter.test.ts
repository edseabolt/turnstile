/**
 * @fileoverview OpenCode adapter tests: payload mapping (tool name, output
 * fidelity, session reasons), the verdict-to-host-outcome tail (a block
 * verdict throws the deliberate BlockError, a suspension suppresses it, a
 * core error journals fail-open), and the permission/session pass-through.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  harnessToolEvent,
  openCodePermissionEvaluate,
  openCodeSessionHooks,
  openCodeToolAfter,
  openCodeToolBefore,
} from "../../src/adapter/opencode-adapter.ts"
import type { HarnessEvent, ToolOutputFidelity } from "../../src/adapter/core.ts"
import { createHooksCore, type TurnstileContext } from "../../src/hooks/hooks-core.ts"
import type { ToolHookEvent, TurnstileConfig } from "../../src/util/types.ts"
import { isolatedEnv, journalEntries, tmpDir } from "../support/helpers.ts"

/** Creates a hooks-core context over an isolated env and temp metrics dir.
 *  @param config Injected config overrides.
 *  @returns The context plus the temp metrics dir. */
function coreWith(config: Partial<TurnstileConfig>): {
  ctx: TurnstileContext
  metricsDir: string
} {
  const metricsDir = tmpDir()
  const ctx = createHooksCore({
    env: isolatedEnv(metricsDir),
    config: { home: metricsDir, alwaysEnforce: true, ...config },
  })
  return { ctx, metricsDir }
}

/** The journal entries of one type with `ts` stripped.
 *  @param metricsDir The metrics dir to read.
 *  @param type The entry type to filter.
 *  @returns The matching entries without their `ts` stamps. */
function entriesOfType(metricsDir: string, type: string): Array<Record<string, any>> {
  return journalEntries(metricsDir)
    .filter((e) => e.type === type)
    .map((e) => {
      const { ts: _ts, ...rest } = e
      return rest
    })
}

test("the before-phase adapter maps the tool name and absent fidelity, blocking on a gate", async () => {
  const { ctx } = coreWith({})
  // A reviewer dispatch with no gate pass blocks: the adapter throws the
  // deliberate BlockError at the host.
  await assert.rejects(
    openCodeToolBefore(ctx, {
      tool: "task",
      sessionID: "p1",
      input: { agent: "reviewer", prompt: "go" },
    }),
    (e: unknown) => e instanceof Error && /reviewer/.test(e.message),
  )
})

test("the before-phase adapter journals a core error and lets the tool proceed", async () => {
  const { ctx, metricsDir } = coreWith({})
  const broken = Object.create(ctx) as TurnstileContext
  broken.readBudgetKey = () => {
    throw new Error("boom")
  }
  await openCodeToolBefore(broken, { tool: "read", sessionID: "p1" })
  const errors = entriesOfType(metricsDir, "error")
  assert.equal(errors.length, 1)
  assert.match(errors[0]!.error, /tool\.execute\.before: Error: boom/)
})

test("a suspended parent suppresses a block verdict (journaled, tool proceeds)", async () => {
  const { ctx, metricsDir } = coreWith({})
  // Suspend the parent the way a user-typed `TURNSTILE OFF:` does, then run
  // the blocking dispatch: the adapter swallows the block.
  ctx.ledger.setSuspended("p1", true)
  await openCodeToolBefore(ctx, {
    tool: "task",
    sessionID: "p1",
    input: { agent: "reviewer", prompt: "go" },
  })
  const errors = entriesOfType(metricsDir, "error")
  assert.equal(errors.length, 0)
  const suspended = entriesOfType(metricsDir, "suspended")
  assert.ok(suspended.length >= 1)
})

test("the after-phase adapter never reads the result during dispatch", async () => {
  const { ctx, metricsDir } = coreWith({})
  // The boundary bodies classify the result themselves and pin the exact
  // number of payload reads, so the adapter's fidelity classification must
  // stay lazy: it adds no reads of `output` while dispatching.
  let reads = 0
  const result: Record<string, unknown> = {}
  Object.defineProperty(result, "output", {
    get: () => {
      reads++
      return "text"
    },
  })
  await openCodeToolAfter(ctx, { tool: "read", sessionID: "p1", result })
  // Exactly one read: the boundary body's own classification. The adapter's
  // lazy fidelity getter adds none (an eager read here would make it 2 and
  // break the read-choreography pins in tests/hooks/injection.test.ts).
  assert.equal(reads, 1)
  assert.equal(entriesOfType(metricsDir, "error").length, 0)
})

test("the after-phase adapter survives a result whose getters throw", async () => {
  const { ctx, metricsDir } = coreWith({})
  const hostile: Record<string, unknown> = {}
  Object.defineProperty(hostile, "output", {
    get() {
      throw new Error("hostile result")
    },
  })
  await openCodeToolAfter(ctx, {
    tool: "task",
    sessionID: "c1",
    input: { agent: "executor" },
    result: hostile,
  })
  const errors = entriesOfType(metricsDir, "error")
  assert.ok(errors.some((e) => String(e.error).includes("tool.execute.after")))
})

/** Reads the tool envelope's fidelity after narrowing the union.
 *  @param event The envelope from the mapper.
 *  @returns The envelope's fidelity classification. */
function fidelityOf(event: HarnessEvent): ToolOutputFidelity {
  assert.equal(event.kind, "tool")
  return event.kind === "tool" ? event.toolOutputFidelity : "absent"
}

test("the envelope mapping classifies fidelity lazily and defensively", () => {
  // Before-phase: absent, regardless of any result.
  assert.equal(fidelityOf(harnessToolEvent("before", { tool: "read", sessionID: "p1" })), "absent")
  // After-phase, read on demand: full with model-visible text (either shape).
  const full = harnessToolEvent("after", {
    tool: "read",
    sessionID: "p1",
    result: { output: "text" },
  })
  assert.equal(fidelityOf(full), "full")
  const structured = harnessToolEvent("after", {
    tool: "subagent",
    sessionID: "p1",
    result: { content: [{ type: "text", text: "x" }] },
  })
  assert.equal(fidelityOf(structured), "full")
  // Missing or hostile result shapes classify as truncated, never throwing.
  assert.equal(
    fidelityOf(harnessToolEvent("after", { tool: "read", sessionID: "p1" })),
    "truncated",
  )
  const hostile: Record<string, unknown> = {}
  Object.defineProperty(hostile, "output", {
    get() {
      throw new Error("hostile result")
    },
  })
  assert.equal(
    fidelityOf(harnessToolEvent("after", { tool: "read", sessionID: "p1", result: hostile })),
    "truncated",
  )
  // A payload without a usable tool name maps to the empty name.
  const unnamed = harnessToolEvent("before", {} as ToolHookEvent)
  assert.equal(unnamed.kind === "tool" ? unnamed.toolName : "?", "")
})

test("the before-phase adapter allows a passing tool without throwing", async () => {
  const { ctx } = coreWith({})
  await openCodeToolBefore(ctx, { tool: "read", sessionID: "p1" })
})

test("the session adapter routes each reason through the core", async () => {
  const { ctx, metricsDir } = coreWith({})
  const hooks = openCodeSessionHooks(ctx)
  await hooks.prompt({ sessionID: "p1", text: "USER WAIVER: reviewer" })
  const draft = { agent: "reviewer", options: { temperature: 0.9 } }
  await hooks.generate(draft)
  assert.equal(draft.options?.temperature, 0)
  await hooks.context({ agent: "reviewer" })
  await hooks.compaction({ system: [{ type: "text", text: "x" }] })
  const waivers = entriesOfType(metricsDir, "permission").filter((e) => e.decision === "waiver")
  assert.equal(waivers.length, 1)
})

test("the permission adapter passes the payload through and never throws", async () => {
  const { ctx, metricsDir } = coreWith({})
  await openCodePermissionEvaluate(ctx, { sessionID: "p1", action: "task" })
  // A hostile payload (null) still routes fail-open.
  await openCodePermissionEvaluate(ctx, null)
  assert.equal(entriesOfType(metricsDir, "error").length, 0)
})

test("the permission adapter mirrors a forced ask by mutating the payload", async () => {
  const { ctx } = coreWith({})
  ctx.ledger.setParent("c1", "p1", "reviewer")
  ctx.pendingLandingAsk.set("p1", Date.now())
  const pe: Record<string, unknown> = { sessionID: "c1", action: "bash" }
  await openCodePermissionEvaluate(ctx, pe)
  assert.equal(pe.effect, "ask")
  assert.ok(typeof pe.message === "string" && pe.message.length > 0)
})
