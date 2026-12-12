/**
 * @fileoverview Gate-core envelope tests: each HarnessEvent kind routes to
 * its boundary body and returns the right verdict — session surfaces allow,
 * the tool before-phase converts a deliberate BlockError into a block
 * verdict (other errors propagate), the after-phase allows, the permission
 * surface mirrors a forced ask, and an unknown kind fails open with a
 * journaled error row.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { handleHarnessEvent } from "../../src/adapter/core.ts"
import { createHooksCore, type TurnstileContext } from "../../src/hooks/hooks-core.ts"
import type { TurnstileConfig } from "../../src/util/types.ts"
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

test("a session prompt event routes to the prompt body and allows", async () => {
  const { ctx, metricsDir } = coreWith({})
  const verdict = await handleHarnessEvent(ctx, {
    kind: "session",
    sessionReason: "prompt",
    payload: { sessionID: "p1", text: "USER WAIVER: reviewer" },
  })
  assert.deepEqual(verdict, { action: "allow" })
  // The prompt body ran: the waiver marker was captured at admission and
  // journaled as the sticky decision row.
  const waivers = entriesOfType(metricsDir, "permission").filter((e) => e.decision === "waiver")
  assert.equal(waivers.length, 1)
  assert.equal(entriesOfType(metricsDir, "error").length, 0)
})

test("session generate, context, and compaction events route to their bodies", async () => {
  const { ctx } = coreWith({})
  const draft = { agent: "reviewer", options: { temperature: 0.9 } }
  assert.deepEqual(
    await handleHarnessEvent(ctx, { kind: "session", sessionReason: "generate", payload: draft }),
    { action: "allow" },
  )
  // The clamp ran: a reviewer draft is forced to temperature 0.
  assert.equal(draft.options?.temperature, 0)
  assert.deepEqual(
    await handleHarnessEvent(ctx, {
      kind: "session",
      sessionReason: "context",
      payload: { agent: "reviewer" },
    }),
    { action: "allow" },
  )
  assert.deepEqual(
    await handleHarnessEvent(ctx, {
      kind: "session",
      sessionReason: "compaction",
      payload: { system: [{ type: "text", text: "x" }] },
    }),
    { action: "allow" },
  )
})

test("a tool before event that passes its guards allows", async () => {
  const { ctx } = coreWith({})
  const verdict = await handleHarnessEvent(ctx, {
    kind: "tool",
    phase: "before",
    toolName: "read",
    toolOutputFidelity: "absent",
    payload: { tool: "read", sessionID: "p1" },
  })
  assert.deepEqual(verdict, { action: "allow" })
})

test("a tool before event blocked by a guard returns a block verdict", async () => {
  const { ctx } = coreWith({})
  // A reviewer dispatch with no gate pass and no waiver blocks (the dispatch
  // gate): the deliberate BlockError becomes the block verdict.
  const verdict = await handleHarnessEvent(ctx, {
    kind: "tool",
    phase: "before",
    toolName: "task",
    toolOutputFidelity: "absent",
    payload: { tool: "task", sessionID: "p1", input: { agent: "reviewer", prompt: "go" } },
  })
  assert.equal(verdict.action, "block")
  assert.ok(verdict.action === "block" && verdict.message.length > 0)
})

test("a non-block error on the tool before phase propagates to the adapter", async () => {
  const { ctx } = coreWith({})
  // Break one context service so the before body throws a plain Error: the
  // core must rethrow it (only a deliberate BlockError becomes a verdict).
  const broken = Object.create(ctx) as TurnstileContext
  broken.readBudgetKey = () => {
    throw new Error("boom")
  }
  await assert.rejects(
    handleHarnessEvent(broken, {
      kind: "tool",
      phase: "before",
      toolName: "read",
      toolOutputFidelity: "absent",
      payload: { tool: "read", sessionID: "p1" },
    }),
    /boom/,
  )
})

test("a tool after event routes to the after body and allows", async () => {
  const { ctx } = coreWith({})
  const verdict = await handleHarnessEvent(ctx, {
    kind: "tool",
    phase: "after",
    toolName: "read",
    toolOutputFidelity: "full",
    payload: { tool: "read", sessionID: "p1", result: { output: "text" } },
  })
  assert.deepEqual(verdict, { action: "allow" })
})

test("a permission event with a forced ask mirrors the ask verdict", async () => {
  const { ctx } = coreWith({})
  // A live landing latch for the parent forces the ask on the child's
  // bash/shell permission.evaluate (the one-shot consume).
  ctx.ledger.setParent("c1", "p1", "reviewer")
  ctx.pendingLandingAsk.set("p1", Date.now())
  const verdict = await handleHarnessEvent(ctx, {
    kind: "permission",
    payload: { sessionID: "c1", action: "bash" },
  })
  assert.equal(verdict.action, "ask")
  assert.ok(verdict.action === "ask" && verdict.message.length > 0)
  // The latch was consumed: a second evaluate is inert.
  const second = await handleHarnessEvent(ctx, {
    kind: "permission",
    payload: { sessionID: "c1", action: "bash" },
  })
  assert.deepEqual(second, { action: "allow" })
})

test("a permission event with no forced ask allows", async () => {
  const { ctx } = coreWith({})
  const verdict = await handleHarnessEvent(ctx, {
    kind: "permission",
    payload: { sessionID: "p1", action: "task" },
  })
  assert.deepEqual(verdict, { action: "allow" })
})

test("a preset ask effect with no arm-forced message mirrors an empty message", async () => {
  const { ctx } = coreWith({})
  // Under the default block escalation the plan arm stays inert, so a
  // payload preset to effect "ask" passes through unforced: the verdict
  // mirrors the ask with the defensive empty message.
  const verdict = await handleHarnessEvent(ctx, {
    kind: "permission",
    payload: { sessionID: "p1", action: "task", effect: "ask" },
  })
  assert.deepEqual(verdict, { action: "ask", message: "" })
})

test("an unknown event kind fails open with a journaled error", async () => {
  const { ctx, metricsDir } = coreWith({})
  const verdict = await handleHarnessEvent(ctx, { kind: "mystery" } as never)
  assert.deepEqual(verdict, { action: "allow" })
  const errors = entriesOfType(metricsDir, "error")
  assert.equal(errors.length, 1)
  assert.match(errors[0]!.error, /unknown kind mystery/)
})
