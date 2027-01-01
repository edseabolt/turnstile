/**
 * @fileoverview Planner-plan presence gate tests: the gate that blocks a
 * plan-reviewer dispatch when a planner ran in the current task scope but
 * no plan row reached the plan store after the planner dispatch. Covers the
 * freshness-first admit arm (a row recorded at or after the planner
 * dispatch, the `>=` boundary included; a fenced plan echo ingested
 * unconditionally at the plan-reviewer dispatch, superseding a named
 * existing row in place), the block (reason, journal row, exact key set,
 * blocked dispatch
 * stamp; a stale row the prompt merely names never admits), the pollution
 * probes (planless prose records nothing), the fail-open arms (an
 * unreadable plan store; an internal gate error), the no-planner
 * pass-through, and the task-scope reset dropping the freshness anchor. The
 * echo-ingestion unit branches live here too, driven against a real
 * database store.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import { BlockError } from "../../src/gates/gates.ts"
import { createHooksCore, type TurnstileContext } from "../../src/hooks/hooks-core.ts"
import type { TurnstileConfig } from "../../src/util/types.ts"
import { openDatabase } from "../../src/journal/db.ts"
import {
  freshRowHoldsPromptPlan,
  ingestPlanEcho,
  planBodyKeys,
  planEchoKeys,
  planEchoTarget,
  planText,
  recordDraftPlan,
  type PlansStorePort,
} from "../../src/gates/plans-store.ts"
import { journalEntries, isolatedEnv, seedPlanRow, tmpDir } from "../support/helpers.ts"
import { projectScope } from "../../src/state/ledger.ts"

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
 * Wraps a text in a fenced code block: the only echo shape that ingests
 * (the fenced `## Decomposition` arm).
 * @param text The text to fence.
 * @returns The fenced form (the recorded body is `text` plus one newline).
 */
function fenced(text: string): string {
  return `\`\`\`\n${text}\n\`\`\``
}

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
 * whether it throws a deliberate block. The full path mirrors production
 * dispatches: the freshness anchor stamps at the admitted-dispatch exit.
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
  await assert.rejects(
    () =>
      ctx.handleTaskDispatch({
        tool: "task",
        sessionID: "p1",
        input: { agent: "plan-reviewer", prompt: "review it" },
      }),
    (e: unknown) => {
      assert.ok(e instanceof BlockError)
      assert.match(e.message, /Re-dispatch the planner/)
      assert.match(e.message, /fenced code block that carries a ## Decomposition/)
      return true
    },
  )
  assert.deepEqual(
    entriesOf(metricsDir, "blocked").map((r) => [r.agent, r.reason]),
    [["plan-reviewer", "planner-plan-unrecorded"]],
  )
})

test("planner-plan presence: a row recorded after the planner dispatch admits", async () => {
  const { ctx } = coreWith({})
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  assert.equal(seedPlanRow(ctx, "p1", PLAN_TEXT), true, "the seed row landed")
  await dispatchExpect(ctx, "p1", "plan-reviewer", "review it", false)
})

test("planner-plan presence: a freshness hit still records the prompt's echo as its own row", async () => {
  const { ctx } = coreWith({})
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  // The echo is ingested unconditionally, on a freshness hit too: the
  // prompt names no existing row, so the echo records under its own
  // heading-derived name and the fresh row stays untouched.
  const anchorMs = ctx.plannerDispatchAt.get("p1")!
  const freshStamp = new Date(anchorMs + 60_000).toISOString()
  assert.equal(seedPlanRow(ctx, "p1", PLAN_TEXT, "plan.md", freshStamp), true)
  const echoText = "# Echo Plan\n\n## Decomposition\n\n- chunk-9: recorded on the hit too"
  await dispatchExpect(ctx, "p1", "plan-reviewer", `review this:\n${fenced(echoText)}`, false)
  assert.ok(
    planText(ctx.journaler, ctx.currentProjectDir("p1"), "echo-plan.md") !== null,
    "the echo row was recorded despite the freshness hit",
  )
  assert.equal(
    planText(ctx.journaler, ctx.currentProjectDir("p1"), "plan.md"),
    PLAN_TEXT,
    "the fresh row's text is untouched",
  )
  const row = ctx.journaler.store
    .approvalsForProject(ctx.journaler.harness, projectScope(ctx.currentProjectDir("p1")))
    .find((r) => r.name === "plan.md")
  assert.equal(row?.updatedAt, freshStamp, "the fresh row's stamp is untouched")
})

test("planner-plan presence: a freshness hit whose prompt names a row records under the echo's heading", async () => {
  const { ctx } = coreWith({})
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  // The prompt names the existing row plan.md, but the echo's own heading
  // derives a different name: the echo records under that name and the
  // cited row stays byte-identical, stamp included.
  const anchorMs = ctx.plannerDispatchAt.get("p1")!
  const freshStamp = new Date(anchorMs + 60_000).toISOString()
  assert.equal(seedPlanRow(ctx, "p1", PLAN_TEXT, "plan.md", freshStamp), true)
  const echoText = "# Echo Plan\n\n## Decomposition\n\n- chunk-9: the round's plan"
  await dispatchExpect(ctx, "p1", "plan-reviewer", `review plan.md:\n${fenced(echoText)}`, false)
  const project = projectScope(ctx.currentProjectDir("p1"))
  assert.equal(
    planText(ctx.journaler, ctx.currentProjectDir("p1"), "echo-plan.md"),
    `${echoText}\n`,
    "the echo recorded under its own heading-derived name",
  )
  const row = ctx.journaler.store
    .approvalsForProject(ctx.journaler.harness, project)
    .find((r) => r.name === "plan.md")
  assert.ok(row !== undefined, "the cited row survived")
  assert.equal(row.updatedAt, freshStamp, "the cited row's stamp is untouched")
  assert.equal(
    planText(ctx.journaler, ctx.currentProjectDir("p1"), "plan.md"),
    PLAN_TEXT,
    "the cited row's text is untouched",
  )
})

test("planner-plan presence: a fragment-only prompt admits on the fresh row's freshness", async () => {
  const { ctx, metricsDir } = coreWith({})
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  // A concurrent session's row is the only fresh one, and the prompt embeds
  // a marker-carrying fence with no line-start heading: the fragment
  // contributes no attribution keys and ingests nothing, so the fresh hit
  // admits on the pure freshness rule.
  const anchorMs = ctx.plannerDispatchAt.get("p1")!
  assert.equal(
    seedPlanRow(ctx, "p1", PLAN_TEXT, "plan.md", new Date(anchorMs + 60_000).toISOString()),
    true,
  )
  await dispatchExpect(
    ctx,
    "p1",
    "plan-reviewer",
    "review this:\n```md\nthe plan carries no ## Decomposition section\n```",
    false,
  )
  assert.deepEqual(entriesOf(metricsDir, "blocked"), [])
})

test("planner-plan presence: a prose marker mention never trips the attribution arm", async () => {
  const { ctx } = coreWith({})
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  // The planner's row is recorded and fresh; the prompt merely mentions the
  // marker in prose (no fence carries it), so the prompt embeds no plan
  // content and the dispatch admits on the fresh row.
  const anchorMs = ctx.plannerDispatchAt.get("p1")!
  assert.equal(
    seedPlanRow(ctx, "p1", PLAN_TEXT, "plan.md", new Date(anchorMs + 60_000).toISOString()),
    true,
  )
  await dispatchExpect(
    ctx,
    "p1",
    "plan-reviewer",
    "Review the plan the planner delivered. Confirm it carries a ## Decomposition " +
      "heading, then return VERDICT: APPROVE or VERDICT: BLOCK.",
    false,
  )
})

test("planner-plan presence: only rows at or after the planner dispatch admit", async () => {
  const { ctx, metricsDir } = coreWith({})
  assert.equal(seedPlanRow(ctx, "p1", PLAN_TEXT), true, "the stale row landed")
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  // Push the freshness anchor past the seeded row deterministically: the
  // row now predates the planner dispatch, so it cannot admit the round.
  ctx.plannerDispatchAt.set("p1", Date.now() + 60_000)
  await dispatchExpect(ctx, "p1", "plan-reviewer", "review it", true)
  assert.deepEqual(
    entriesOf(metricsDir, "blocked").map((r) => r.reason),
    ["planner-plan-unrecorded"],
  )
})

test("planner-plan presence: an echoed plan in the dispatch prompt is recorded and admits", async () => {
  const { ctx } = coreWith({})
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  // The plan text rides inside a fenced code block: only the fenced
  // `## Decomposition` arm ingests.
  await dispatchExpect(ctx, "p1", "plan-reviewer", `review this:\n${fenced(PLAN_TEXT)}`, false)
  const text = planText(ctx.journaler, ctx.currentProjectDir("p1"), "presence-gate-plan.md")
  assert.ok(text !== null, "the echoed plan was recorded as a draft row")
  assert.ok(text.includes("## Decomposition"), "the recorded body is the plan text")
})

test("planner-plan presence: a stale row the prompt merely names must block", async () => {
  const { ctx, metricsDir } = coreWith({})
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  assert.equal(seedPlanRow(ctx, "p1", PLAN_TEXT, "plan.md"), true)
  // A task-scope reset drops the anchor; the new task's planner re-stamps
  // it and its delivery fails to record, leaving the earlier row stale. The
  // backdate keeps the staleness deterministic (a same-ms stamp would read
  // as fresh).
  ctx.admitPrompt("p1", { text: "a different task entirely" }, "")
  await dispatchExpect(ctx, "p1", "planner", "plan it again", false)
  const anchorMs = ctx.plannerDispatchAt.get("p1")!
  assert.equal(
    seedPlanRow(ctx, "p1", PLAN_TEXT, "plan.md", new Date(anchorMs - 60_000).toISOString()),
    true,
    "the row was re-stamped behind the new anchor",
  )
  await dispatchExpect(ctx, "p1", "plan-reviewer", "review plan.md", true)
  assert.deepEqual(
    entriesOf(metricsDir, "blocked").map((r) => r.reason),
    ["planner-plan-unrecorded"],
  )
})

test("planner-plan presence: a stale same-named row refreshes when the prompt echoes the plan", async () => {
  const { ctx } = coreWith({})
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  const anchorMs = ctx.plannerDispatchAt.get("p1")!
  assert.equal(
    seedPlanRow(ctx, "p1", PLAN_TEXT, "plan.md", new Date(anchorMs - 60_000).toISOString()),
    true,
    "the stale row landed",
  )
  // The admission itself proves the refresh: freshness-first admits only a
  // row at or after the anchor, so the echo write must have re-stamped the
  // stale same-named row.
  await dispatchExpect(ctx, "p1", "plan-reviewer", `review plan.md:\n${fenced(PLAN_TEXT)}`, false)
})

test("planner-plan presence: a row stamped exactly at the anchor admits (>= boundary)", async () => {
  const { ctx } = coreWith({})
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  const anchorMs = ctx.plannerDispatchAt.get("p1")!
  assert.ok(anchorMs !== undefined, "the planner dispatch stamped the anchor")
  assert.equal(
    seedPlanRow(ctx, "p1", PLAN_TEXT, undefined, new Date(anchorMs).toISOString()),
    true,
    "the row landed stamped exactly at the anchor",
  )
  await dispatchExpect(ctx, "p1", "plan-reviewer", "review it", false)
})

test("planner-plan presence: planless prose never ingests (pollution probes)", async () => {
  const { ctx, metricsDir } = coreWith({})
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  // A prose ATX heading is not a plan echo: nothing is recorded, the
  // dispatch blocks.
  await dispatchExpect(
    ctx,
    "p1",
    "plan-reviewer",
    "# Plan review round 2\n\nPlease review the plan.",
    true,
  )
  // A bare `*.md` mention is not a plan echo either.
  await dispatchExpect(ctx, "p1", "plan-reviewer", "check docs/notes.md too", true)
  assert.equal(entriesOf(metricsDir, "blocked").length, 2, "both probes blocked")
  assert.equal(planText(ctx.journaler, ctx.currentProjectDir("p1"), "plan-review-round-2.md"), null)
  assert.equal(planText(ctx.journaler, ctx.currentProjectDir("p1"), "notes.md"), null)
})

test("planner-plan presence: no planner dispatch keeps today's behavior", async () => {
  const { ctx } = coreWith({})
  await dispatchExpect(ctx, "p1", "plan-reviewer", "review it", false)
})

test("planner-plan presence: the presence gate decides before the user-review pause", async () => {
  const { ctx, metricsDir } = coreWith({ planUserReview: true })
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  // With the pause armed and no plan row recorded, the recording gap is the
  // blocking reason: the pause's message presumes a recorded plan, so the
  // presence gate must sit before it.
  await dispatchExpect(ctx, "p1", "plan-reviewer", "review it", true)
  assert.deepEqual(
    entriesOf(metricsDir, "blocked").map((r) => r.reason),
    ["planner-plan-unrecorded"],
  )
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

test("planner-plan presence: the anchor survives a reset-at-capture approval", async () => {
  const { ctx } = coreWith({})
  // The draft row predates the planner dispatch, so it can never satisfy
  // the freshness window the anchor opens (an explicit old stamp keeps the
  // seeding deterministic against a same-millisecond anchor).
  seedPlanRow(ctx, "p1", PLAN_TEXT, "presence-gate-plan.md", "2026-01-01T00:00:00.000Z")
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  // The approval binds the seeded row (a first binding over the planless
  // ""), so it fires the reset-at-capture scope rebuild. The anchor is
  // dispatch-scoped evidence for this task's planner→plan-reviewer
  // pipeline, so it must survive the rebuild.
  ctx.applyApprovalBinding("p1", ctx.currentProjectDir("p1"), ["presence-gate-plan.md"], false)
  // With the anchor still armed and no row at or after it, the next
  // plan-reviewer dispatch blocks; a cleared anchor would admit.
  await dispatchExpect(ctx, "p1", "plan-reviewer", "review again", true)
})
test("planner-plan presence: an admission reset (either arm) clears the anchor", async () => {
  const { ctx } = coreWith({})
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  assert.ok(ctx.plannerDispatchAt.has("p1"), "the planner dispatch stamped the anchor")
  // The reset arm of a scope-changing admission (no carry credit) clears
  // the anchor: a new user prompt is a new task.
  ctx.admitPrompt("p1", { text: "a different task entirely" }, "")
  assert.equal(ctx.plannerDispatchAt.has("p1"), false, "the reset arm cleared the anchor")
  await dispatchExpect(ctx, "p1", "plan-reviewer", "review it", false)
  // The carry arm's call shape (merge through the replay grace) clears the
  // anchor too: a continuation admission is still a new-prompt admission.
  await dispatchExpect(ctx, "p1", "planner", "plan it again", false)
  ctx.resetTaskScope("p1", true)
  assert.equal(ctx.plannerDispatchAt.has("p1"), false, "the carry arm cleared the anchor")
})

test("planner-plan presence: a leg-cap-refused planner re-dispatch leaves the recorded plan fresh", async () => {
  const { ctx } = coreWith({ maxPlannerRounds: 2 })
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  // Backdate the anchor: a refused attempt that re-stamped it would read
  // strictly later, so the unmoved-anchor assertion is deterministic.
  ctx.plannerDispatchAt.set("p1", Date.now() - 60_000)
  const anchorMs = ctx.plannerDispatchAt.get("p1")!
  assert.equal(seedPlanRow(ctx, "p1", PLAN_TEXT, "plan.md", new Date(anchorMs).toISOString()), true)
  await dispatchExpect(ctx, "p1", "planner", "plan it again", true) // the leg cap refuses
  assert.equal(ctx.plannerDispatchAt.get("p1"), anchorMs, "the refused attempt moved no anchor")
  await dispatchExpect(ctx, "p1", "plan-reviewer", "review plan.md", false) // the recorded plan still admits
})

test("planner-plan presence: a budget-refused planner re-dispatch leaves the anchor unmoved", async () => {
  const { ctx } = coreWith({ maxTotalDispatches: 2 })
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  await dispatchExpect(ctx, "p1", "planner", "plan it", false)
  ctx.plannerDispatchAt.set("p1", Date.now() - 60_000)
  const anchorMs = ctx.plannerDispatchAt.get("p1")!
  await dispatchExpect(ctx, "p1", "planner", "plan it again", true) // the total budget refuses
  assert.equal(ctx.plannerDispatchAt.get("p1"), anchorMs, "the refused attempt moved no anchor")
})

test("planner-plan presence: a refused planner re-dispatch keeps the admitted round's plan-name candidates", async () => {
  const { ctx } = coreWith({ maxPlannerRounds: 2 })
  await dispatchExpect(ctx, "p1", "planner", "write plans/plan-a.md", false)
  await dispatchExpect(ctx, "p1", "planner", "write plans/plan-a.md", false)
  await dispatchExpect(ctx, "p1", "planner", "write plans/plan-b.md instead", true) // refused
  assert.deepEqual(ctx.plannerPlanTarget.get("p1"), ["plan-a.md"])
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

test("ingestPlanEcho: a bare candidate mention records nothing (no existence short-circuit)", () => {
  const { port, dir } = openedPort()
  assert.equal(recordDraftPlan(port, dir, "plan.md", PLAN_TEXT), true)
  // No short-circuit: a prompt that merely names a recorded row reports
  // false and leaves the row untouched (the caller admits by freshness).
  assert.equal(ingestPlanEcho(port, dir, ["plan.md"], "prose with no plan shape"), false)
  assert.equal(planText(port, dir, "plan.md"), PLAN_TEXT, "the row text is untouched")
})

test("ingestPlanEcho: a text with no plan-shaped body ingests nothing", () => {
  const { port, dir } = openedPort()
  assert.equal(ingestPlanEcho(port, dir, [], "review it, no plan here"), false)
  assert.equal(planText(port, dir, "review-it-no-plan-here.md"), null)
})

test("ingestPlanEcho: planless prose never records a row", () => {
  const { port, dir } = openedPort()
  // A prose ATX heading (no fence) and a bare `*.md` mention are not plan
  // echoes: the looser ingestion arms are not reachable from here.
  assert.equal(
    ingestPlanEcho(port, dir, [], "# Plan review round 2\n\nPlease review the plan."),
    false,
  )
  assert.equal(ingestPlanEcho(port, dir, [], "check docs/notes.md too"), false)
  assert.equal(planText(port, dir, "plan-review-round-2.md"), null)
  assert.equal(planText(port, dir, "notes.md"), null)
})

test("ingestPlanEcho: a fenced block without the marker ingests nothing", () => {
  const { port, dir } = openedPort()
  assert.equal(ingestPlanEcho(port, dir, [], fenced("# A Plan\n\nno decomposition here")), false)
  assert.equal(planText(port, dir, "a-plan.md"), null)
})

test("ingestPlanEcho: an unfenced marker text records nothing (fenced-only echo)", () => {
  const { port, dir } = openedPort()
  // The echo accepts only the fenced arm: an unfenced text carrying the
  // literal marker is the ingestion paths' third loosening direction and is
  // out of reach here. With a heading present, only the fenced-only
  // narrowing stands between this text and a recorded row.
  assert.equal(ingestPlanEcho(port, dir, [], "prose\n## Decomposition\n- chunk-1"), false)
  assert.equal(ingestPlanEcho(port, dir, [], "# Prose Plan\n\n## Decomposition\n- chunk-1"), false)
  assert.equal(planText(port, dir, "prose.md"), null)
  assert.equal(planText(port, dir, "prose-plan.md"), null)
})

test("ingestPlanEcho: an agreeing candidate names the row; a disagreeing one never does", () => {
  const { port, dir } = openedPort()
  // The plan's heading owns the name: a candidate that agrees with it names
  // the row (the same name either way), and a disagreeing candidate is
  // ignored in favor of the heading.
  assert.equal(
    ingestPlanEcho(port, dir, ["presence-gate-plan.md", "other.md"], fenced(PLAN_TEXT)),
    true,
  )
  assert.equal(planText(port, dir, "presence-gate-plan.md"), `${PLAN_TEXT}\n`)
})

test("ingestPlanEcho: a disagreeing candidate never names the row (heading wins)", () => {
  const { port, dir } = openedPort()
  // A prose doc mention ("other.md") in the prompt must not name the row:
  // the heading-derived name stands.
  assert.equal(ingestPlanEcho(port, dir, ["other.md"], fenced(PLAN_TEXT)), true)
  assert.equal(planText(port, dir, "other.md"), null)
  assert.equal(planText(port, dir, "presence-gate-plan.md"), `${PLAN_TEXT}\n`)
})

test("ingestPlanEcho: a heading-bearing echo never supersedes a cited row", () => {
  const { port, dir } = openedPort()
  // A re-plan whose heading derives a different name records under that
  // name; the candidate naming the existing row never redirects it, so the
  // cited row stays byte-identical.
  assert.equal(recordDraftPlan(port, dir, "named.md", PLAN_TEXT), true)
  const replan = fenced("# A New Title\n\n## Decomposition\n\n- chunk-1\n")
  assert.equal(ingestPlanEcho(port, dir, ["named.md"], replan), true)
  assert.equal(planText(port, dir, "named.md"), PLAN_TEXT)
  assert.equal(
    planText(port, dir, "a-new-title.md"),
    "# A New Title\n\n## Decomposition\n\n- chunk-1\n\n",
  )
})

test("ingestPlanEcho: a nested-fence tail fragment never supersedes the row", () => {
  const { port, dir } = openedPort()
  // A plan whose inner fences split the outer scan leaves a tail fragment
  // (Risks / Acceptance Criteria / Decomposition last): it carries the
  // marker but no line-start heading, so it is never echo-admitted and the
  // recorded row stays untouched.
  assert.equal(recordDraftPlan(port, dir, "plan-x.md", PLAN_TEXT), true)
  // The plan's inner ```ts fence splits the outer scan: the head fence
  // carries no marker, and the tail fragment (Risks through Decomposition
  // last) carries the marker but no line-start H1, so neither is
  // echo-admitted and the recorded row stays untouched.
  const prompt =
    "review plan-x.md:\n\n" +
    "```md\n# Plan X\n\n## Approach\n\n- step\n\n```ts\nconst x = 1\n```\n\n" +
    "## Risks\n\n- none\n\n## Decomposition\n\n- chunk-2\n```\n\n" +
    "diff:\n```\n- old\n+ new\n```\n"
  assert.equal(ingestPlanEcho(port, dir, ["plan-x.md"], prompt), false)
  assert.deepEqual(planEchoKeys(prompt), [])
  assert.equal(planText(port, dir, "plan-x.md"), PLAN_TEXT)
})

test("planEchoTarget: a heading-less echo body targeting an existing row is suppressed", () => {
  const { port, dir, journal } = openedPort()
  // A marker-carrying fence body with no heading that resolves to an
  // existing row under a different content key is suppressed and journaled
  // under the dropped-delivery prefix, so a fragment can never overwrite a
  // recorded plan.
  assert.equal(recordDraftPlan(port, dir, "plan-x.md", PLAN_TEXT), true)
  // The degenerate H1 passes the fence filter but slugs to no name, and the
  // marker rides in prose, so the body resolves heading-less to the single
  // candidate.
  const fragment = "# ---\n\nthe plan carries ## Decomposition\n"
  const target = planEchoTarget(port, dir, ["plan-x.md"], fenced(fragment))
  assert.equal(target, null)
  assert.ok(
    journal.some(
      (e) =>
        String((e as Record<string, unknown>).error).includes("planner plan delivery dropped:") &&
        String((e as Record<string, unknown>).error).includes("partial plan echo suppressed"),
    ),
    "the suppression is journaled",
  )
})

test("ingestPlanEcho: a heading derives the row name without candidates", () => {
  const { port, dir } = openedPort()
  assert.equal(ingestPlanEcho(port, dir, [], fenced(PLAN_TEXT)), true)
  assert.equal(planText(port, dir, "presence-gate-plan.md"), `${PLAN_TEXT}\n`)
})

test("ingestPlanEcho: an unresolvable row name ingests nothing", () => {
  const { port, dir } = openedPort()
  // The fenced body carries the marker (in prose, so no heading line
  // derives a name) and no candidates, so no valid row name resolves.
  assert.equal(
    ingestPlanEcho(port, dir, [], fenced("the plan carries no ## Decomposition section")),
    false,
  )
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
  // The fenced body passes the echo shape check, so the hostile store is
  // actually reached (an unfenced text would fail before the store).
  assert.equal(ingestPlanEcho(port, "/p", [], fenced(PLAN_TEXT)), false)
  assert.ok(
    journal.some((e) => String((e as Record<string, unknown>).error).includes("plan store")),
    "the store error is journaled",
  )
})

/** Re-stamps one plan row in place on a raw store port (the unit-level seam
 * behind the helpers' restamp): same key, same content, new stamp. */
function restampPortRow(
  port: PlansStorePort,
  dir: string,
  rowName: string,
  updatedAt: string,
): void {
  const rows = port.store.approvalsForProject(port.harness, projectScope(dir))
  const row = rows.find((r) => r.name === rowName)
  if (row === undefined) return
  port.store.upsertApproval({ ...row, updatedAt })
}

test("freshRowHoldsPromptPlan: a fresh row holding the embedded content attributes", () => {
  const { port, dir } = openedPort()
  assert.equal(recordDraftPlan(port, dir, "plan.md", PLAN_TEXT), true)
  const anchor = new Date(Date.now() - 60_000).toISOString()
  assert.equal(
    freshRowHoldsPromptPlan(port, dir, anchor, planBodyKeys(PLAN_TEXT)),
    true,
    "the fresh row's content key matches",
  )
})

test("freshRowHoldsPromptPlan: only a stale match refuses", () => {
  const { port, dir } = openedPort()
  assert.equal(recordDraftPlan(port, dir, "plan.md", PLAN_TEXT), true)
  restampPortRow(port, dir, "plan.md", "2026-01-01T00:00:00.000Z")
  const anchor = new Date(Date.now() - 60_000).toISOString()
  assert.equal(
    freshRowHoldsPromptPlan(port, dir, anchor, planBodyKeys(PLAN_TEXT)),
    false,
    "the matching row predates the anchor",
  )
})

test("freshRowHoldsPromptPlan: empty embedded content never attributes", () => {
  const { port, dir } = openedPort()
  assert.equal(recordDraftPlan(port, dir, "plan.md", PLAN_TEXT), true)
  assert.equal(freshRowHoldsPromptPlan(port, dir, "2026-01-01T00:00:00.000Z", []), false)
})

test("freshRowHoldsPromptPlan: a text-less row is skipped", () => {
  const { port, dir } = openedPort()
  assert.equal(recordDraftPlan(port, dir, "plan.md", PLAN_TEXT), true)
  // A legacy textless row (plan null) holds no content key: it must not
  // satisfy the attribution check even when fresh.
  const rows = port.store.approvalsForProject(port.harness, projectScope(dir))
  const textless = { ...rows[0]!, key: "textless-key", name: "legacy.md", plan: null }
  port.store.upsertApproval(textless)
  const anchor = new Date(Date.now() - 60_000).toISOString()
  assert.equal(
    freshRowHoldsPromptPlan(port, dir, anchor, planBodyKeys(PLAN_TEXT)),
    true,
    "the text-bearing fresh row still attributes",
  )
  assert.equal(
    freshRowHoldsPromptPlan(
      port,
      dir,
      anchor,
      planBodyKeys("# Absent Plan\n\n## Decomposition\n\n- x\n"),
    ),
    false,
    "no text-bearing row holds the absent plan's key",
  )
})

test("freshRowHoldsPromptPlan: a row stamped exactly at the anchor attributes (>= boundary)", () => {
  const { port, dir } = openedPort()
  assert.equal(recordDraftPlan(port, dir, "plan.md", PLAN_TEXT), true)
  const anchor = new Date(Date.now() + 60_000).toISOString()
  restampPortRow(port, dir, "plan.md", anchor)
  assert.equal(
    freshRowHoldsPromptPlan(port, dir, anchor, planBodyKeys(PLAN_TEXT)),
    true,
    "the boundary stamp satisfies the >= comparison",
  )
})

test("planEchoKeys: a fenced plan body keys; a prose marker mention does not", () => {
  // The attribution check's key source digests only the marker-carrying
  // fences: a prompt that cites the marker in prose embeds no plan content,
  // so its whole text must never become a key.
  assert.deepEqual(
    planEchoKeys(`review this:\n${fenced(PLAN_TEXT)}`),
    planBodyKeys(fenced(PLAN_TEXT)),
  )
  assert.deepEqual(
    planEchoKeys("Confirm it carries a ## Decomposition heading, then return VERDICT: APPROVE."),
    [],
  )
})
