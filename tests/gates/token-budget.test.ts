/**
 * @fileoverview Per-task token/cost budget tests: the config-gated ceiling
 * (`tokenBudgetMode` off/advise/enforce, `maxTokensPerTask`,
 * `maxCostPerTaskUsd`) enforced in the dispatch-budget boundary. Counters
 * advance from the same turn-usage stream that feeds the `token-usage` rows,
 * rolled to the task root (a child's usage draws down the parent's budget);
 * `enforce` blocks the crossing dispatch with a STOP-and-escalate error,
 * `advise` journals one advisory `token-budget` row per task per cap kind and
 * allows, `off` (and 0 caps) are fully inert, waivers exempt, and a new task
 * resets the counters. All via a fake host with injected config.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { BlockError } from "../../src/gates/gates.ts"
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

/** Boots the plugin over a fake host with a temp metrics dir. */
async function boot(
  config: Record<string, any> = {},
): Promise<{ h: FakeHost; dispose: () => void; metricsDir: string }> {
  const metricsDir = tmpDir()
  const h = makeFakeHost()
  const setup = turnstile(h.host, {
    env: isolatedEnv(metricsDir),
    config: { home: metricsDir, alwaysEnforce: true, ...config },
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

/**
 * Pushes a message.updated event whose completed assistant turn carries the
 * given token components and cost (the real host shape: the session ID lives
 * only inside the snapshot).
 * @param fake The fake-host wrapper.
 * @param sid The session the turn belongs to.
 * @param tokens The turn's token components.
 * @param cost The turn's host-precomputed cost in USD.
 * @param messageID The dedup key (unique per turn).
 */
async function pushUsage(
  fake: FakeHost,
  sid: string,
  tokens: {
    input: number
    output: number
    reasoning: number
    cache: { read: number; write: number }
  },
  cost: number,
  messageID = "msg_1",
): Promise<void> {
  await fake.pushEvent({
    type: "message.updated",
    data: {
      info: {
        id: messageID,
        role: "assistant",
        finish: "stop",
        sessionID: sid,
        tokens,
        cost,
      },
    },
  })
}

/** The standard test turn: 27 tokens total (cache nested as the host sends
 *  it), $0.01. */
const TURN = { input: 10, output: 5, reasoning: 2, cache: { read: 7, write: 3 } }

/** The journal's token-budget entries. */
const budgetRows = (metricsDir: string): Array<Record<string, any>> =>
  journalEntries(metricsDir).filter((e) => e.type === "token-budget")

/** `off` mode (and the 0-cap default) is fully inert: usage far over a
 *  would-be cap never blocks and journals no row. */
test("tokenBudgetMode off is inert even with usage over the cap", async () => {
  const { h, dispose, metricsDir } = await boot({
    tokenBudgetMode: "off",
    maxTokensPerTask: 10,
    maxCostPerTaskUsd: 0.001,
  })
  await dispatch(h, "p1", "planner")
  await pushUsage(h, "p1", TURN, 0.01)
  await dispatch(h, "p1", "planner", "still under an off budget")
  await dispatch(h, "p1", "planner", "and again")
  assert.equal(budgetRows(metricsDir).length, 0)
  dispose()
})

/** The default config (advise, both caps 0 = unlimited) never fires. */
test("default caps of 0 mean unlimited: the budget never fires", async () => {
  const { h, dispose, metricsDir } = await boot()
  await dispatch(h, "p1", "planner")
  await pushUsage(h, "p1", TURN, 0.01)
  await dispatch(h, "p1", "planner", "unlimited")
  assert.equal(budgetRows(metricsDir).length, 0)
  dispose()
})

/** advise + token cap exceeded: the dispatch is allowed and one advisory
 *  `token-budget` row (`enforced:false`) is journaled; a sustained
 *  exceedance journals exactly one row per task (the sticky dedup flag). */
test("advise mode journals one token-budget row and allows the dispatch", async () => {
  const { h, dispose, metricsDir } = await boot({ maxTokensPerTask: 20 })
  await dispatch(h, "p1", "planner")
  await pushUsage(h, "p1", TURN, 0.01)
  await dispatch(h, "p1", "planner", "over the token cap")
  await dispatch(h, "p1", "planner", "still over")
  const rows = budgetRows(metricsDir)
  assert.equal(rows.length, 1, "one advise row per task per cap kind")
  assert.equal(rows[0]!.kind, "tokens")
  assert.equal(rows[0]!.used, 27)
  assert.equal(rows[0]!.cap, 20)
  assert.equal(rows[0]!.enforced, false)
  assert.equal(rows[0]!.sessionID, "p1")
  assert.equal(rows[0]!.agent, "planner")
  dispose()
})

/** advise + cost cap exceeded: same advisory shape with kind "cost". */
test("advise mode journals a cost-kind row when the cost cap is exceeded", async () => {
  const { h, dispose, metricsDir } = await boot({ maxCostPerTaskUsd: 0.005 })
  await dispatch(h, "p1", "planner")
  await pushUsage(h, "p1", TURN, 0.01)
  await dispatch(h, "p1", "planner", "over the cost cap")
  const rows = budgetRows(metricsDir)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.kind, "cost")
  assert.ok(Math.abs(rows[0]!.used - 0.01) < 1e-12)
  assert.ok(Math.abs(rows[0]!.cap - 0.005) < 1e-12)
  assert.equal(rows[0]!.enforced, false)
  dispose()
})

/** enforce + token cap exceeded: the crossing dispatch is blocked with the
 *  exact STOP-and-escalate message and journals the paired
 *  `blocked`/`escalation` entries with reason `token-budget`. */
test("enforce mode blocks the dispatch that would cross the token cap", async () => {
  const { h, dispose, metricsDir } = await boot({
    tokenBudgetMode: "enforce",
    maxTokensPerTask: 20,
  })
  await dispatch(h, "p1", "planner")
  await pushUsage(h, "p1", TURN, 0.01)
  await assert.rejects(
    () => dispatch(h, "p1", "planner", "over the token cap"),
    (e: Error) =>
      e instanceof BlockError &&
      e.message ===
        "BLOCKED by turnstile: task token budget (27 of 20) exhausted — the task has spent its " +
          "configured tokenBudget ceiling. STOP: do not dispatch further subagents. Escalate to the " +
          "user: report the budget exhaustion and wait for new instructions (a new task resets the " +
          "counters; raise maxTokensPerTask/maxCostPerTaskUsd in your config to widen the budget).",
  )
  const entries = journalEntries(metricsDir)
  const blocked = entries.filter((l) => l.type === "blocked" && l.reason === "token-budget")
  assert.equal(blocked.length, 1)
  assert.equal(blocked[0]!.kind, "tokens")
  assert.equal(blocked[0]!.used, 27)
  assert.equal(blocked[0]!.cap, 20)
  assert.ok(entries.some((l) => l.type === "escalation" && l.reason === "token-budget"))
  assert.equal(budgetRows(metricsDir).length, 0, "enforce journals no advisory row")
  dispose()
})

/** enforce + cost cap exceeded: the block names the cost budget. */
test("enforce mode blocks with a cost-kind message when the cost cap is exceeded", async () => {
  const { h, dispose } = await boot({
    tokenBudgetMode: "enforce",
    maxCostPerTaskUsd: 0.005,
  })
  await dispatch(h, "p1", "planner")
  await pushUsage(h, "p1", TURN, 0.01)
  await assert.rejects(
    () => dispatch(h, "p1", "planner", "over the cost cap"),
    (e: Error) =>
      e instanceof BlockError &&
      e.message.startsWith("BLOCKED by turnstile: task cost budget (0.01 of 0.005)"),
  )
  dispose()
})

/** Boundary: used == cap − 1 admits the next dispatch; used == cap blocks
 *  it. Two turns climb the counter across the boundary. */
test("the cap boundary admits at cap − 1 and blocks at cap", async () => {
  const { h, dispose } = await boot({
    tokenBudgetMode: "enforce",
    maxTokensPerTask: 28,
  })
  await dispatch(h, "p1", "planner")
  await pushUsage(h, "p1", TURN, 0.01, "msg_1")
  // 27 < 28: admitted.
  await dispatch(h, "p1", "planner", "one under the cap")
  await pushUsage(
    h,
    "p1",
    { input: 1, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    0,
    "msg_2",
  )
  // 28 >= 28: blocked.
  await assert.rejects(
    () => dispatch(h, "p1", "planner", "at the cap"),
    (e: Error) => e instanceof BlockError && e.message.includes("task token budget (28 of 28)"),
  )
  dispose()
})

/** A waiver covering the dispatched stage exempts the token budget: no
 *  block, no advisory row, even far over the cap in enforce mode. */
test("a waived dispatch is exempt from the token budget", async () => {
  const { h, dispose, metricsDir } = await boot({
    tokenBudgetMode: "enforce",
    maxTokensPerTask: 10,
  })
  await callSession(h, "prompt", { sessionID: "p1", text: "USER WAIVER: ship it" })
  await dispatch(h, "p1", "planner")
  await pushUsage(h, "p1", TURN, 0.01)
  await dispatch(h, "p1", "planner", "waived and over the cap")
  await dispatch(h, "p1", "planner", "waived again")
  const entries = journalEntries(metricsDir)
  assert.equal(budgetRows(metricsDir).length, 0)
  assert.ok(!entries.some((l) => l.type === "blocked" && l.reason === "token-budget"))
  dispose()
})

/** Both caps set and both exceeded: the token reason wins (check order). */
test("both caps exceeded: the token reason wins", async () => {
  const { h, dispose } = await boot({
    tokenBudgetMode: "enforce",
    maxTokensPerTask: 20,
    maxCostPerTaskUsd: 0.001,
  })
  await dispatch(h, "p1", "planner")
  await pushUsage(h, "p1", TURN, 0.01)
  await assert.rejects(
    () => dispatch(h, "p1", "planner", "both over"),
    (e: Error) => e instanceof BlockError && e.message.includes("task token budget (27 of 20)"),
  )
  dispose()
})

/** A new task resets the counters and the advisory dedup flags: after a
 *  fresh prompt the dispatch passes again in enforce mode, and a new
 *  exceedance in advise mode journals a second row (one per task). */
test("a new task resets the budget counters and the advise dedup flags", async () => {
  const { h, dispose, metricsDir } = await boot({ maxTokensPerTask: 20 })
  await dispatch(h, "p1", "planner")
  await pushUsage(h, "p1", TURN, 0.01)
  await dispatch(h, "p1", "planner", "over the cap")
  await callSession(h, "prompt", { sessionID: "p1", text: "a fresh task" })
  // Fresh counters: the first dispatch of the new task passes even though
  // the old total would still be over the cap.
  await dispatch(h, "p1", "planner", "new task")
  // A new exceedance journals a second advisory row: the flag was cleared.
  await pushUsage(h, "p1", TURN, 0.01, "msg_2")
  await dispatch(h, "p1", "planner", "over the cap again")
  const rows = budgetRows(metricsDir)
  assert.equal(rows.length, 2, "one advise row per task")
  dispose()
})

/** A child session's usage rolls to the parent task root: the child's turns
 *  draw down the parent's budget and block the parent's next dispatch. */
test("child usage rolls to the parent task root", async () => {
  const { h, dispose } = await boot({
    tokenBudgetMode: "enforce",
    maxTokensPerTask: 20,
  })
  await dispatch(h, "p1", "planner")
  await h.pushEvent({
    type: "session.created",
    data: { sessionID: "c1", parentID: "p1", agent: "executor" },
  })
  await pushUsage(h, "c1", TURN, 0.01)
  await assert.rejects(
    () => dispatch(h, "p1", "planner", "child spent the budget"),
    (e: Error) => e instanceof BlockError && e.message.includes("task token budget (27 of 20)"),
  )
  dispose()
})

/** `tokenUsage: "off"` disables the budget too: the counters never advance,
 *  so the dispatch passes even over the cap in enforce mode. */
test("tokenUsage off keeps the budget inert even with caps set", async () => {
  const { h, dispose, metricsDir } = await boot({
    tokenBudgetMode: "enforce",
    maxTokensPerTask: 10,
    tokenUsage: "off",
  })
  await dispatch(h, "p1", "planner")
  await pushUsage(h, "p1", TURN, 0.01)
  await dispatch(h, "p1", "planner", "surface off, budget off")
  assert.equal(budgetRows(metricsDir).length, 0)
  dispose()
})
