/**
 * @fileoverview Planner-plan presence gate tests: the gate that blocks a
 * plan-reviewer dispatch when a planner ran in the current task scope but
 * no plan row reached the plan store after the planner dispatch. Covers the
 * admit arms (a row recorded at or after the planner dispatch; a plan-shaped
 * echo ingested at dispatch time), the block (reason, journal row, exact
 * key set, blocked dispatch stamp), the fail-open arms (an unreadable plan
 * store; an internal gate error), the no-planner pass-through, and the
 * task-scope reset dropping the freshness anchor. The echo-ingestion unit
 * branches live here too, driven against a real database store.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import { BlockError } from "../../src/gates/gates.ts"
import { createHooksCore, type TurnstileContext } from "../../src/hooks/hooks-core.ts"
import type { TurnstileConfig } from "../../src/util/types.ts"
import {
  closeDatabase,
  openDatabase,
} from "../../src/journal/db.ts"
import {
  ingestPlanEcho,
  planText,
  recordDraftPlan,
  type PlansStorePort,
} from "../../src/gates/plans-store.ts"
import { journalEntries, isolatedEnv, seedPlanRow, tmpDir } from "../support/helpers.ts"

/** A plan-shaped text: an ATX heading (the row-name source) and a
 * decomposition block (the ingestion marker). */
const PLAN_TEXT = [
  "# Presence Gate Plan",
  "",
  "## Objective",
  "",
  "Prove the plan reached the store.",
  "",
  "## Decomposition",
  "",
  "- chunk-1: do it",
  "",
].join("\n")

/**
 * Reads journal entries of one type with the volatile `ts` field stripped,
 * so deep-equal assertions stay deterministic.
 * @param metricsDir The metrics dir to read.
 * @param type The journal entry type.
 * @returns The entries without `ts`.
 */
function entriesOf(metricsDir: string, type: string): Array<Record<string, any>> {
  return journalEntries(metricsDir)
    .filter((e) => e.type === type)
    .map((e) => {
      const { ts: _ts, ...rest } = e
      return rest
    })
}

/**
 * Creates a fresh hooks-core context over an isolated temp metrics dir, so
 * neither config resolution nor journaling touches the real home.
 * @param config Injected config overrides (applied last by loadConfig).
 * @returns The context plus the temp metrics dir (for journal assertions).
 */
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

/**
 * Dispatches one task dispatch through the execute.before path, asserting
 * whether it throws a deliberate block. The full path (prologue included)
 * is required for the planner leg: the freshness anchor is stamped in the
 * dispatch prologue, exactly as production dispatches are.
 * @param ctx The hooks-core context.
 * @param sessionID The dispatching session.
 * @param agent The agent name to dispatch.
 * @param prompt The dispatch prompt.
 * @param blocked Whether the dispatch must throw a BlockError.
 */
async function dispatchExpect(
  ctx: TurnstileContext,
  sessionID: string,
  agent: string,
  prompt: string,
  blocked: boolean,
): Promise<void> {
  const event = { tool: "task", sessionID, input: { agent, prompt } }
  if (!blocked) {
    await ctx.handleTaskDispatch(event)
    return
  }
  await assert.rejects(
    () => ctx.handleTaskDispatch(event),
    (e: unknown) => e instanceof BlockError,
  )
}

// ── The gate through the dispatch guard ──────────────────────────────────────

test("planner-plan presence: a plan-reviewer dispatch with no recorded plan blocks", async () => {
  const { ctx, metricsDir } = coreWith({})
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  await dispatchExpect(ctx, "p1", "plan-reviewer", "review it", true)
  assert.deepEqual(entriesOf(metricsDir, "blocked").map((r) => [r.agent, r.reason]), [
    ["plan-reviewer", "planner-plan-unrecorded"],
  ])
})

test("planner-plan presence: a row recorded after the planner dispatch admits", async () => {
  const { ctx } = coreWith({})
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  assert.equal(seedPlanRow(ctx, "p1", PLAN_TEXT), true, "the seed row landed")
  await dispatchExpect(ctx, "p1", "plan-reviewer", "review it", false)
})

test("planner-plan presence: only rows at or after the planner dispatch admit", async () => {
  const { ctx, metricsDir } = coreWith({})
  assert.equal(seedPlanRow(ctx, "p1", PLAN_TEXT), true, "the stale row landed")
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  // Push the freshness anchor past the seeded row deterministically: the
  // row now predates the planner dispatch, so it cannot admit the round.
  ctx.plannerDispatchAt.set("p1", Date.now() + 60_000)
  await dispatchExpect(ctx, "p1", "plan-reviewer", "review it", true)
  assert.deepEqual(entriesOf(metricsDir, "blocked").map((r) => r.reason), [
    "planner-plan-unrecorded",
  ])
})

test("planner-plan presence: an echoed plan in the dispatch prompt is recorded and admits", async () => {
  const { ctx } = coreWith({})
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  await dispatchExpect(ctx, "p1", "plan-reviewer", `review this:\n${PLAN_TEXT}`, false)
  const text = planText(ctx.journaler, ctx.currentProjectDir("p1"), "presence-gate-plan.md")
  assert.ok(text !== null, "the echoed plan was recorded as a draft row")
  assert.ok(text.includes("## Decomposition"), "the recorded body is the plan text")
})

test("planner-plan presence: no planner dispatch keeps today's behavior", async () => {
  const { ctx } = coreWith({})
  await dispatchExpect(ctx, "p1", "plan-reviewer", "review it", false)
})

test("planner-plan presence: the blocked row carries the exact key set", async () => {
  const { ctx, metricsDir } = coreWith({})
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  await dispatchExpect(ctx, "p1", "plan-reviewer", "review plan.md", true)
  const row = entriesOf(metricsDir, "blocked").at(-1)!
  assert.deepEqual(Object.keys(row).sort(), ["agent", "plan", "reason", "sessionID", "type"])
  assert.equal(row.reason, "planner-plan-unrecorded")
  assert.equal(row.plan, "plan.md")
})

test("planner-plan presence: a blocked dispatch stamps the dispatch entry", async () => {
  const { ctx, metricsDir } = coreWith({})
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  await dispatchExpect(ctx, "p1", "plan-reviewer", "review it", true)
  const dispatches = entriesOf(metricsDir, "dispatch")
  assert.equal(dispatches.at(-1)!.blocked, true, "the blocked attempt is stamped")
  assert.equal(dispatches.at(-1)!.agent, "plan-reviewer")
})

test("planner-plan presence: an unreadable plan store journals and admits", async () => {
  const { ctx, metricsDir } = coreWith({})
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  ctx.journaler.store.approvalsForProject = (): never => {
    throw new Error("db down")
  }
  await dispatchExpect(ctx, "p1", "plan-reviewer", "review it", false)
  const errors = entriesOf(metricsDir, "error")
  assert.ok(
    errors.some((r) => String(r.error).startsWith("plan store unreadable:")),
    "the unreadable-store fail-open is journaled",
  )
})

test("planner-plan presence: an internal gate error journals and the dispatch proceeds", async () => {
  const { ctx, metricsDir } = coreWith({})
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  ctx.gates.enforcePlannerPlanRecorded = (): never => {
    throw new Error("gate boom")
  }
  await dispatchExpect(ctx, "p1", "plan-reviewer", "review it", false)
  const errors = entriesOf(metricsDir, "error")
  assert.ok(
    errors.some((r) => String(r.error).startsWith("plan-store gate:")),
    "the internal error is journaled under the gate's tag",
  )
})

test("planner-plan presence: a task-scope reset drops the anchor and admits", async () => {
  const { ctx } = coreWith({})
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  // A new user prompt whose task fingerprint changed resets the task scope
  // (the admission reset arm), dropping the dispatch-scoped anchor with it.
  ctx.admitPrompt("p1", { text: "a different task entirely" }, "")
  await dispatchExpect(ctx, "p1", "plan-reviewer", "review it", false)
})

test("planner-plan presence: a dropped candidate list still gates on the prompt names", async () => {
  const { ctx, metricsDir } = coreWith({})
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  // The anchor survives but the planner prompt's candidates are gone (the
  // maps evict independently): the gate falls back to the dispatch prompt's
  // own plan names.
  ctx.plannerPlanTarget.delete("p1")
  await dispatchExpect(ctx, "p1", "plan-reviewer", "review plan.md", true)
  assert.equal(entriesOf(metricsDir, "blocked").at(-1)!.plan, "plan.md")
})

// ── The echo-ingestion unit ──────────────────────────────────────────────────

/** Opens a real database store over a fresh temp file for the unit tests. */
function openedPort(): { port: PlansStorePort; dir: string; journal: unknown[] } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-presence-"))
  const journal: unknown[] = []
  const opened = openDatabase(path.join(dir, "t.db"))
  return {
    dir,
    port: { harness: "test", store: opened.store, journal: (e) => journal.push(e) },
    journal,
  }
}

test("ingestPlanEcho: an existing candidate row short-circuits without a rewrite", () => {
  const { port, dir } = openedPort()
  assert.equal(recordDraftPlan(port, dir, "plan.md", PLAN_TEXT), true)
  assert.equal(ingestPlanEcho(port, dir, ["plan.md"], "prose with no plan shape"), true)
  assert.equal(planText(port, dir, "plan.md"), PLAN_TEXT, "the row text is untouched")
})

test("ingestPlanEcho: a text with no plan-shaped body ingests nothing", () => {
  const { port, dir } = openedPort()
  assert.equal(ingestPlanEcho(port, dir, [], "review it, no plan here"), false)
  assert.equal(planText(port, dir, "review-it-no-plan-here.md"), null)
})

test("ingestPlanEcho: the first viable candidate names the row", () => {
  const { port, dir } = openedPort()
  assert.equal(ingestPlanEcho(port, dir, ["named.md", "other.md"], PLAN_TEXT), true)
  assert.equal(planText(port, dir, "named.md"), PLAN_TEXT)
})

test("ingestPlanEcho: a heading derives the row name without candidates", () => {
  const { port, dir } = openedPort()
  assert.equal(ingestPlanEcho(port, dir, [], PLAN_TEXT), true)
  assert.equal(planText(port, dir, "presence-gate-plan.md"), PLAN_TEXT)
})

test("ingestPlanEcho: an unresolvable row name ingests nothing", () => {
  const { port, dir } = openedPort()
  // The body carries the marker but no `# ` heading and no candidates, so
  // no valid row name resolves.
  assert.equal(ingestPlanEcho(port, dir, [], "body\n## Decomposition\n- chunk-1"), false)
})

test("ingestPlanEcho: a hostile store journals and reports false", () => {
  const journal: unknown[] = []
  const port: PlansStorePort = {
    harness: "test",
    store: {
      approvalsForProject: (): never => {
        throw new Error("db down")
      },
    } as unknown as PlansStorePort["store"],
    journal: (e) => journal.push(e),
  }
  assert.equal(ingestPlanEcho(port, "/p", [], PLAN_TEXT), false)
  assert.ok(
    journal.some((e) => String((e as Record<string, unknown>).error).includes("plan store")),
    "the store error is journaled",
  )
})