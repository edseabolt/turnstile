/**
 * @fileoverview End-to-end plan-row production tests: the three real write
 * paths land plan rows in the journal database with NO helper seeding (no
 * test calls `recordDraftPlan` directly) — a planner result delivery records
 * the draft under its dispatch-prompt candidate (or the plan's first
 * heading), a human approval prompt carrying the plan text ingests it before
 * the binding resolves, and the subsequent plan-reviewer APPROVE binds the
 * ingested row (flipping it to the approved scheme).
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as path from "node:path"

import { turnstile } from "../../opencode/turnstile.ts"
import {
  callSession,
  callTool,
  isolatedEnv,
  journalEntries,
  makeFakeHost,
  tmpDir,
  waitUntil,
  type FakeHost,
} from "../support/helpers.ts"
import { closeDatabase, openDatabase } from "../../src/journal/db.ts"
import { projectScope } from "../../src/journal/project-scope.mjs"
import { recordPlannerPlanDelivery } from "../../src/hooks/tool-hooks-after.ts"
import { planText, recordDraftPlan } from "../../src/gates/plans-store.ts"
import type { TurnstileContext } from "../../src/hooks/hooks-core.ts"

const PLAN_TEXT = "# Feature X\n\nBuild the thing.\n\n## Decomposition\n\n- step one\n"

/** Boots a temp project with no seeded plan rows: every row in the asserts
 *  below was produced by the production path under test. */
async function boot(): Promise<{
  h: FakeHost
  metricsDir: string
  project: string
  restore: () => void
}> {
  const project = tmpDir()
  const metricsDir = tmpDir()
  const prev = process.cwd()
  process.chdir(project)
  const h = makeFakeHost()
  const setup = turnstile(h.host, {
    env: isolatedEnv(metricsDir),
    config: { home: metricsDir, alwaysEnforce: true },
  })
  const dispose = (await setup(h.host)) as () => void
  return {
    h,
    metricsDir,
    project,
    restore: (): void => {
      dispose()
      process.chdir(prev)
    },
  }
}

/** The plan rows the boot's journal database holds for the project. */
function planRows(metricsDir: string, project: string): Array<Record<string, any>> {
  const db = openDatabase(path.join(metricsDir, "turnstile.db"), { readOnly: true })
  try {
    return db.store.approvalsForProject("opencode", projectScope(project))
  } finally {
    closeDatabase(db)
  }
}

const planEntries = (metricsDir: string): Array<Record<string, any>> =>
  journalEntries(metricsDir).filter((l) => l.type === "plan")

test("a planner delivery records its plan row and a later plan-reviewer APPROVE binds it", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    await h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "planner" },
    })
    // Dispatch the planner with the plan file named in the prompt: the
    // unique candidate is the row name the delivery records under.
    await callTool(h, "execute.before", {
      tool: "task",
      sessionID: "p1",
      input: { agent: "planner", prompt: "Produce the plan for feature-x.md." },
    })
    await callTool(h, "execute.after", {
      tool: "task",
      sessionID: "c1",
      input: { agent: "planner" },
      result: { output: PLAN_TEXT },
    })
    const rows = planRows(metricsDir, project)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.name, "feature-x.md")
    assert.equal(rows[0]!.scheme, "draft")
    assert.equal(rows[0]!.plan, PLAN_TEXT)

    // The plan-reviewer round over the now-existing row binds it.
    await h.pushEvent({
      type: "session.created",
      data: { sessionID: "c2", parentID: "p1", agent: "plan-reviewer" },
    })
    await callTool(h, "execute.before", {
      tool: "task",
      sessionID: "p1",
      input: { agent: "plan-reviewer", prompt: "Review feature-x.md for scope." },
    })
    await callTool(h, "execute.after", {
      tool: "task",
      sessionID: "c2",
      input: { agent: "plan-reviewer" },
      result: { output: "\nVERDICT: APPROVE crit=0 high=0 med=0 low=0\n" },
    })
    await waitUntil(() => planEntries(metricsDir).some((l) => l.result === "APPROVE"))
    const approval = planEntries(metricsDir).at(-1)!
    assert.equal(approval.plan, "feature-x.md")
    assert.ok(typeof approval.planKey === "string" && approval.planKey !== "")
    // The bound approval flipped the row to the approved scheme.
    const approved = planRows(metricsDir, project).find((r) => r.name === "feature-x.md")!
    assert.equal(approved.scheme, "spec")
  } finally {
    restore()
  }
})

test("a planner delivery with no unique dispatch candidate derives the row name from the heading", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    await h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "planner" },
    })
    await callTool(h, "execute.before", {
      tool: "task",
      sessionID: "p1",
      input: { agent: "planner", prompt: "Write the plan. No file named." },
    })
    await callTool(h, "execute.after", {
      tool: "task",
      sessionID: "c1",
      input: { agent: "planner" },
      result: { output: PLAN_TEXT },
    })
    const rows = planRows(metricsDir, project)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.name, "feature-x.md")
    assert.equal(rows[0]!.plan, PLAN_TEXT)
  } finally {
    restore()
  }
})

test("a planner delivery with no dispatch candidates derives the row name from the heading", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    await h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "planner" },
    })
    // No execute.before dispatch ran, so the plannerPlanTarget map holds no
    // candidates for the parent: the delivery still records under the plan
    // heading's derived name.
    await callTool(h, "execute.after", {
      tool: "task",
      sessionID: "c1",
      input: { agent: "planner" },
      result: { output: PLAN_TEXT },
    })
    const rows = planRows(metricsDir, project)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.name, "feature-x.md")
    assert.equal(rows[0]!.plan, PLAN_TEXT)
  } finally {
    restore()
  }
})

test("an empty planner delivery records nothing and journals the empty-output drop", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    await h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "planner" },
    })
    // An empty delivery is dropped before the shape gate: the silent return
    // of the empty-output path is journaled like every other drop reason.
    await callTool(h, "execute.before", {
      tool: "task",
      sessionID: "p1",
      input: { agent: "planner", prompt: "Write the plan." },
    })
    await callTool(h, "execute.after", {
      tool: "task",
      sessionID: "c1",
      input: { agent: "planner" },
      result: { output: "" },
    })
    assert.deepEqual(planRows(metricsDir, project), [])
    const drops = journalEntries(metricsDir).filter(
      (l) => l.type === "error" && String(l.error).includes("planner plan delivery dropped"),
    )
    assert.equal(drops.length, 1)
    assert.match(String(drops[0]!.error), /empty output/)
  } finally {
    restore()
  }
})
test("a planless planner delivery records nothing and journals one shape drop", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    await h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "planner" },
    })
    // A prose delivery with no `## Decomposition` marker is dropped by the
    // shape gate before any naming runs.
    await callTool(h, "execute.before", {
      tool: "task",
      sessionID: "p1",
      input: { agent: "planner", prompt: "Write the plan." },
    })
    await callTool(h, "execute.after", {
      tool: "task",
      sessionID: "c1",
      input: { agent: "planner" },
      result: { output: "No heading here, just prose." },
    })
    assert.deepEqual(planRows(metricsDir, project), [])
    // The drop is observable: one journal row names the delivery.
    const drops = journalEntries(metricsDir).filter(
      (l) => l.type === "error" && String(l.error).includes("planner plan delivery dropped"),
    )
    assert.equal(drops.length, 1)
    assert.match(String(drops[0]!.error), /no plan-shaped body/)
  } finally {
    restore()
  }
})

test("a marker-bearing planner delivery with no resolvable name records nothing", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    await h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "planner" },
    })
    // The body carries the canonical declaration but derives no heading and
    // the dispatch names no candidate: the naming rule resolves "" and the
    // delivery is dropped with the no-name journal row.
    await callTool(h, "execute.before", {
      tool: "task",
      sessionID: "p1",
      input: { agent: "planner", prompt: "Write the plan." },
    })
    await callTool(h, "execute.after", {
      tool: "task",
      sessionID: "c1",
      input: { agent: "planner" },
      result: {
        output:
          "Body text, no heading.\n\nNo decomposition: 1 file, 2 independently testable outcomes.\n",
      },
    })
    assert.deepEqual(planRows(metricsDir, project), [])
    const drops = journalEntries(metricsDir).filter(
      (l) => l.type === "error" && String(l.error).includes("planner plan delivery dropped"),
    )
    assert.equal(drops.length, 1)
    assert.match(String(drops[0]!.error), /no plan name/)
  } finally {
    restore()
  }
})

test("a planner delivery titled with an H2 heading records under its derived name", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    await h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "planner" },
    })
    // The delivery carries no H1 title and the dispatch names no candidate:
    // the H2 title derives the row name, so the plan records instead of
    // dropping with the no-name journal row.
    await callTool(h, "execute.before", {
      tool: "task",
      sessionID: "p1",
      input: { agent: "planner", prompt: "Write the plan." },
    })
    const output = "## Plan: h2 titled delivery\n\n## Decomposition\n\n- step one\n"
    await callTool(h, "execute.after", {
      tool: "task",
      sessionID: "c1",
      input: { agent: "planner" },
      result: { output },
    })
    const rows = planRows(metricsDir, project)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.name, "plan-h2-titled-delivery.md")
    assert.equal(rows[0]!.plan, output)
  } finally {
    restore()
  }
})

test("a planner delivery whose context throws journals one error and fails open", () => {
  const journaled: Record<string, unknown>[] = []
  const ctx = {
    ledger: {
      parentOf: () => {
        throw new Error("boom")
      },
    },
    plannerPlanTarget: new Map(),
    journaler: { journal: (row: Record<string, unknown>) => void journaled.push(row) },
  } as unknown as TurnstileContext
  assert.doesNotThrow(() => recordPlannerPlanDelivery(ctx, "c1", PLAN_TEXT))
  assert.equal(journaled.length, 1)
  assert.equal(journaled[0]!.type, "error")
  assert.match(String(journaled[0]!.error), /planner plan delivery: .*boom/)
})

test("a plan-reviewer APPROVE ingests a plan supplied only in its dispatch prompt", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    await h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "plan-reviewer" },
    })
    const prompt = [
      "Review supplied-plan.md:",
      "",
      "```",
      "# Supplied Plan",
      "",
      "## Decomposition",
      "",
      "- step one",
      "```",
    ].join("\n")
    await callTool(h, "execute.before", {
      tool: "task",
      sessionID: "p1",
      input: { agent: "plan-reviewer", prompt },
    })
    await callTool(h, "execute.after", {
      tool: "task",
      sessionID: "c1",
      input: { agent: "plan-reviewer" },
      result: { output: "\nVERDICT: APPROVE crit=0 high=0 med=0 low=0\n" },
    })
    await waitUntil(() => planEntries(metricsDir).some((l) => l.result === "APPROVE"))
    const rows = planRows(metricsDir, project)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.name, "supplied-plan.md")
    assert.equal(rows[0]!.scheme, "spec")
    const approval = planEntries(metricsDir).at(-1)!
    assert.equal(approval.plan, "supplied-plan.md")
  } finally {
    restore()
  }
})

test("a plan-reviewer APPROVE whose prompt carries no plan-shaped body ingests nothing", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    await h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "plan-reviewer" },
    })
    // A heading-only prompt is prose, not a plan: the strict verdict-path
    // ingestion records nothing and the approval stays unbound.
    const prompt = "Review supplied-plan.md:\n\n# Supplied Plan\n\nDo the thing.\n"
    await callTool(h, "execute.before", {
      tool: "task",
      sessionID: "p1",
      input: { agent: "plan-reviewer", prompt },
    })
    await callTool(h, "execute.after", {
      tool: "task",
      sessionID: "c1",
      input: { agent: "plan-reviewer" },
      result: { output: "\nVERDICT: APPROVE crit=0 high=0 med=0 low=0\n" },
    })
    await waitUntil(() => planEntries(metricsDir).some((l) => l.result === "APPROVE"))
    assert.deepEqual(planRows(metricsDir, project), [])
    const bindings = journalEntries(metricsDir).filter((l) => l.type === "plan-binding")
    assert.equal(bindings.length, 1)
    assert.equal(bindings[0]!.reason, "unbound")
    assert.equal(bindings[0]!.plan, "")
  } finally {
    restore()
  }
})

test("a boilerplate planner delivery with a heading but no marker records nothing", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    await h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "planner" },
    })
    // Background-dispatch boilerplate: prose with a doc mention but no
    // `## Decomposition` marker. It must not record a plan row even though
    // it carries an ATX heading and a `*.md` mention.
    await callTool(h, "execute.before", {
      tool: "task",
      sessionID: "p1",
      input: { agent: "planner", prompt: "Produce the plan for feature-x.md." },
    })
    await callTool(h, "execute.after", {
      tool: "task",
      sessionID: "c1",
      input: { agent: "planner" },
      result: { output: "# Dispatch Notice\n\nFollow AGENTS.md and report back.\n" },
    })
    assert.deepEqual(planRows(metricsDir, project), [])
    const drops = journalEntries(metricsDir).filter(
      (l) =>
        l.type === "error" &&
        String(l.error).includes("planner plan delivery dropped: no plan-shaped body"),
    )
    assert.equal(drops.length, 1)
    assert.match(String(drops[0]!.error), /c1/)
  } finally {
    restore()
  }
})

test("a human approval prompt carrying the plan text lands the row and binds the approval", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    await callSession(h, "prompt", {
      sessionID: "p1",
      messageID: "msg_1",
      text: "PLAN APPROVED: feature-y.md\n\n# Feature Y\n\nDo it.\n\n## Decomposition\n\n- chunk-1\n",
    })
    await waitUntil(() =>
      planEntries(metricsDir).some((l) => l.result === "APPROVE" && l.source === "session-prompt"),
    )
    const rows = planRows(metricsDir, project)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.name, "feature-y.md")
    // The raw approval prompt is the ingestion body: the row carries it
    // verbatim (the spec-region key derivation handles the marker line).
    assert.equal(
      rows[0]!.plan,
      "PLAN APPROVED: feature-y.md\n\n# Feature Y\n\nDo it.\n\n## Decomposition\n\n- chunk-1\n",
    )
    const approval = planEntries(metricsDir).find(
      (l) => l.result === "APPROVE" && l.source === "session-prompt",
    )!
    assert.equal(approval.plan, "feature-y.md")
  } finally {
    restore()
  }
})

test("a human approval prompt that only cites the marker in prose records no row", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    // The whole-text ingestion arm demands a line-start heading: a prompt
    // whose only `## Decomposition` is mid-sentence ingests nothing, so no
    // row lands and no approval binds.
    await callSession(h, "prompt", {
      sessionID: "p1",
      messageID: "msg_1",
      text: "PLAN APPROVED: feature-y.md; the plan's `## Decomposition` section covers the split\n",
    })
    await waitUntil(() =>
      planEntries(metricsDir).some((l) => l.result === "APPROVE" && l.source === "session-prompt"),
    )
    assert.equal(planRows(metricsDir, project).length, 0)
  } finally {
    restore()
  }
})

test("a decorated streamed plan-reviewer verdict journals canonical marker text", async () => {
  const { h, metricsDir, restore } = await boot()
  try {
    await h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "planner" },
    })
    await callTool(h, "execute.before", {
      tool: "task",
      sessionID: "p1",
      input: { agent: "planner", prompt: "Produce the plan for feature-x.md." },
    })
    await callTool(h, "execute.after", {
      tool: "task",
      sessionID: "c1",
      input: { agent: "planner" },
      result: { output: PLAN_TEXT },
    })
    await h.pushEvent({
      type: "session.created",
      data: { sessionID: "c2", parentID: "p1", agent: "plan-reviewer" },
    })
    await callTool(h, "execute.before", {
      tool: "task",
      sessionID: "p1",
      input: { agent: "plan-reviewer", prompt: "Review feature-x.md for scope." },
    })
    // The verdict arrives fenced: the capture layer normalizes it, so both
    // the `plan` entry's marker and the trace detail are canonical.
    await callTool(h, "execute.after", {
      tool: "task",
      sessionID: "c2",
      input: { agent: "plan-reviewer" },
      result: { output: "```\nVERDICT: APPROVE crit=0 high=0 med=0 low=0\n```" },
    })
    await waitUntil(() => planEntries(metricsDir).some((l) => l.result === "APPROVE"))
    const approval = planEntries(metricsDir).at(-1)!
    assert.equal(approval.marker, "VERDICT: APPROVE crit=0 high=0 med=0 low=0")
    const db = openDatabase(path.join(metricsDir, "turnstile.db"), { readOnly: true })
    try {
      const trace = db.store
        .readTrace({})
        .find((r) => r.event === "verdict" && r.agent === "plan-reviewer")!
      assert.equal(trace.agent, "plan-reviewer")
      assert.equal(trace.detail, "VERDICT: APPROVE crit=0 high=0 med=0 low=0")
    } finally {
      closeDatabase(db)
    }
  } finally {
    restore()
  }
})
test("a below-trigger plan declaring no decomposition records without a drop row", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    await h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "planner" },
    })
    const declaration =
      "# Below Trigger\n\nSmall delta.\n\nNo decomposition: 3 files, 2 independently testable outcomes (below trigger).\n"
    await callTool(h, "execute.after", {
      tool: "task",
      sessionID: "c1",
      input: { agent: "planner" },
      result: { output: declaration },
    })
    const rows = planRows(metricsDir, project)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.name, "below-trigger.md")
    assert.equal(rows[0]!.scheme, "draft")
    assert.equal(rows[0]!.plan, declaration)
    const drops = journalEntries(metricsDir).filter(
      (l) => l.type === "error" && String(l.error).includes("planner plan delivery dropped"),
    )
    assert.deepEqual(drops, [])
    // A recorded plan queues no parent warning: the context draft stays clean.
    const d = { sessionID: "p1", system: [{ type: "text", text: "base" }] }
    await callSession(h, "context", d)
    const texts = d.system.map((b: { text?: unknown }) => String(b?.text ?? "")).join("\n")
    assert.ok(!texts.includes("planner plan NOT recorded"))
  } finally {
    restore()
  }
})
test("a dropped planner delivery queues a one-shot parent warning", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    await h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "planner" },
    })
    await callTool(h, "execute.after", {
      tool: "task",
      sessionID: "c1",
      input: { agent: "planner" },
      result: { output: "prose only, no heading or declaration" },
    })
    assert.deepEqual(planRows(metricsDir, project), [])
    const draft = (): Record<string, any> => ({
      sessionID: "p1",
      system: [{ type: "text", text: "base" }],
    })
    const first = draft()
    await callSession(h, "context", first)
    const firstText = first.system.map((b: { text?: unknown }) => String(b?.text ?? "")).join("\n")
    assert.match(firstText, /planner plan NOT recorded \(no plan-shaped body\)/)
    // One-shot: the second draft carries no drop text.
    const second = draft()
    await callSession(h, "context", second)
    const secondText = second.system
      .map((b: { text?: unknown }) => String(b?.text ?? ""))
      .join("\n")
    assert.ok(!secondText.includes("planner plan NOT recorded"))
  } finally {
    restore()
  }
})
test("the planner recorder reports its drop reasons without throwing", () => {
  const journaled: Record<string, unknown>[] = []
  const base = {
    plannerPlanTarget: new Map(),
    currentProjectDir: () => "/p",
    journaler: { journal: (row: Record<string, unknown>) => void journaled.push(row) },
  }
  const dropping = {
    ...base,
    ledger: { parentOf: () => "p1" },
  } as unknown as TurnstileContext
  assert.deepEqual(recordPlannerPlanDelivery(dropping, "c1", ""), {
    recorded: false,
    reason: "empty output",
  })
  assert.deepEqual(recordPlannerPlanDelivery(dropping, "c1", "just prose"), {
    recorded: false,
    reason: "no plan-shaped body",
  })
  assert.deepEqual(
    recordPlannerPlanDelivery(
      dropping,
      "c1",
      "No decomposition: 1 file, 2 independently testable outcomes.\n",
    ),
    {
      recorded: false,
      reason: "no plan name",
    },
  )
  const hostile = {
    ledger: {
      parentOf: () => {
        throw new Error("boom")
      },
    },
    plannerPlanTarget: new Map(),
    journaler: { journal: (row: Record<string, unknown>) => void journaled.push(row) },
  } as unknown as TurnstileContext
  const caught = recordPlannerPlanDelivery(hostile, "c1", PLAN_TEXT)
  assert.equal(caught.recorded, false)
  assert.match(String(caught.reason), /boom/)
  assert.doesNotThrow(() => recordPlannerPlanDelivery(hostile, "c1", PLAN_TEXT))
  assert.equal(journaled.at(-1)!.type, "error")
})
test("a throwing planner-drop append journals and never throws", async () => {
  const { h, metricsDir, restore } = await boot()
  try {
    await h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "planner" },
    })
    await callTool(h, "execute.after", {
      tool: "task",
      sessionID: "c1",
      input: { agent: "planner" },
      result: { output: "prose only, no heading or declaration" },
    })
    // A frozen system array makes the append throw; the surface journals the
    // failure and the hook still resolves.
    const frozen = {
      sessionID: "p1",
      system: Object.freeze([{ type: "text", text: "base" }]) as unknown as any[],
    }
    await callSession(h, "context", frozen)
    assert.ok(
      journalEntries(metricsDir).some(
        (l) => l.type === "error" && String(l.error).startsWith("planner drop:"),
      ),
      "planner drop append failure journaled",
    )
  } finally {
    restore()
  }
})

test("a heading-bearing delivery citing another row's *.md records under its own heading", () => {
  const dir = tmpDir()
  const opened = openDatabase(path.join(dir, "t.db"))
  try {
    const port = {
      harness: "test",
      store: opened.store,
      journal: (): void => {},
    }
    const cited = "# Cited Plan\n\n## Decomposition\n\n- cited step\n"
    assert.equal(recordDraftPlan(port, dir, "cited.md", cited), true)
    const ctx = {
      ledger: { parentOf: () => "p1" },
      plannerPlanTarget: new Map([["p1", ["cited.md"]]]),
      currentProjectDir: () => dir,
      journaler: port,
    } as unknown as TurnstileContext
    const delivery = "# Fresh Plan\n\n## Decomposition\n\n- fresh step\n"
    const result = recordPlannerPlanDelivery(ctx, "c1", delivery)
    assert.equal(result.recorded, true)
    // The delivery's own heading derives the row name; the candidate naming
    // the cited row never redirects it.
    assert.equal(planText(port, dir, "fresh-plan.md"), delivery)
    assert.equal(planText(port, dir, "cited.md"), cited)
  } finally {
    closeDatabase(opened)
  }
})

test("a dropped planner delivery leaves the existing plan row untouched", () => {
  const dir = tmpDir()
  const opened = openDatabase(path.join(dir, "t.db"))
  try {
    const port = {
      harness: "test",
      store: opened.store,
      journal: (): void => {},
    }
    const existing = "# Existing Plan\n\n## Decomposition\n\n- step\n"
    assert.equal(recordDraftPlan(port, dir, "existing-plan.md", existing), true)
    const ctx = {
      ledger: { parentOf: () => "p1" },
      plannerPlanTarget: new Map([["p1", ["existing-plan.md"]]]),
      currentProjectDir: () => dir,
      journaler: port,
    } as unknown as TurnstileContext
    const result = recordPlannerPlanDelivery(ctx, "c1", "prose only, no plan shape")
    assert.equal(result.recorded, false)
    assert.equal(result.reason, "no plan-shaped body")
    assert.equal(planText(port, dir, "existing-plan.md"), existing)
    assert.equal(planText(port, dir, "prose-only-no-plan-shape.md"), null)
  } finally {
    closeDatabase(opened)
  }
})
