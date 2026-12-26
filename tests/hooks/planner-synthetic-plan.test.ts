/**
 * @fileoverview Background planner completion tests: a planner child's
 * synthetic completion on the `session.inbox.enqueued` stream records its
 * plan into the plan store through the same shape-admitted recorder the
 * foreground delivery uses (no marker required — a plan carries no
 * `VERDICT:`/`GATE:` markers), and a replayed completion for an already
 * recorded child is a no-op (the per-child dedup keeps a replay from
 * re-running the recorder).
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import * as path from "node:path"
import { readFileSync, writeFileSync } from "node:fs"
import { turnstile } from "../../opencode/turnstile.ts"
import {
  isolatedEnv,
  journalEntries,
  makeFakeHost,
  tmpDir,
  waitUntil,
  type FakeHost,
} from "../support/helpers.ts"
import { closeDatabase, openDatabase } from "../../src/journal/db.ts"
import { projectScope } from "../../src/journal/project-scope.mjs"
import { stripSyntheticEnvelope } from "../../src/hooks/delivery.ts"
const PLAN_TEXT = "# Feature X\n\nBuild the thing.\n\n## Decomposition\n\n- step one\n"
const ENVELOPE_OPEN =
  '<background-result kind="subagent" sessionID="ses_x" state="completed" description="d">\n'
const ENVELOPE_CLOSE = "</background-result>\n"
/**
 * Boots the plugin on a fake host in a temp metrics dir with the process
 * cwd moved to a temp project (the plan store resolves against the cwd
 * scope), with no seeded plan rows.
 */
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
/**
 * Seeds a child→parent edge with the planner agent and pushes a synthetic
 * subagent completion for it onto the inbox stream.
 */
async function pushPlannerCompletion(
  h: FakeHost,
  child: string,
  text: string,
  inboxID: string,
): Promise<void> {
  await h.pushEvent({
    type: "session.created",
    data: { sessionID: child, parentID: "p1", agent: "planner" },
  })
  await h.pushEvent({
    type: "session.inbox.enqueued",
    data: {
      sessionID: "p1",
      inboxID,
      item: {
        type: "synthetic",
        payload: { text, metadata: { source: "subagent", childID: child, agent: "planner" } },
      },
    },
  })
}
test("a background planner's synthetic completion records its plan row without a marker", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    await pushPlannerCompletion(h, "c1", PLAN_TEXT, "inb-1")
    await waitUntil(() => planRows(metricsDir, project).length === 1)
    const rows = planRows(metricsDir, project)
    assert.equal(rows[0]!.name, "feature-x.md", "the # heading owns the row name")
    assert.equal(rows[0]!.plan, PLAN_TEXT)
    assert.equal(
      journalEntries(metricsDir).some((l) => l.type === "error"),
      false,
      "the recording is clean",
    )
  } finally {
    restore()
  }
})
test("a replayed planner synthetic completion for a recorded child is a no-op", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    await pushPlannerCompletion(h, "c1", PLAN_TEXT, "inb-1")
    await waitUntil(() => planRows(metricsDir, project).length === 1)
    // A replayed durable event arrives under a distinct inbox id with the
    // same child; a later delivery for the same child with different text
    // proves the dedup short-circuits the recorder (without it the upsert
    // would supersede the row with the new body).
    await pushPlannerCompletion(h, "c1", PLAN_TEXT, "inb-2")
    await pushPlannerCompletion(
      h,
      "c1",
      "# Feature X rewritten\n\nDifferent body.\n\n## Decomposition\n\n- step one\n",
      "inb-3",
    )
    const rows = planRows(metricsDir, project)
    assert.equal(rows.length, 1, "still exactly one row for the child")
    assert.equal(rows[0]!.plan, PLAN_TEXT, "the first-sight body stands")
  } finally {
    restore()
  }
})
test("a dropped synthetic completion queues a one-shot parent warning", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    // Two shapeless completions for the same child: the dedup runs the
    // recorder once, so the parent's pending map holds one entry.
    await pushPlannerCompletion(h, "c1", "prose only, no plan", "inb-1")
    await pushPlannerCompletion(h, "c1", "more prose, still no plan", "inb-2")
    await waitUntil(() =>
      journalEntries(metricsDir).some(
        (l) => l.type === "error" && String(l.error).includes("planner plan delivery dropped"),
      ),
    )
    assert.deepEqual(planRows(metricsDir, project), [])
    const drops = journalEntries(metricsDir).filter(
      (l) => l.type === "error" && String(l.error).includes("planner plan delivery dropped"),
    )
    assert.equal(drops.length, 1, "the dedup keeps the recorder to one run")
    const { callSession } = await import("../support/helpers.ts")
    const draft = (): Record<string, any> => ({
      sessionID: "p1",
      system: [{ type: "text", text: "base" }],
    })
    const first = draft()
    await callSession(h, "context", first)
    assert.match(
      first.system.map((b: { text?: unknown }) => String(b?.text ?? "")).join("\n"),
      /planner plan NOT recorded \(no plan-shaped body\)/,
    )
    const second = draft()
    await callSession(h, "context", second)
    assert.ok(
      !second.system
        .map((b: { text?: unknown }) => String(b?.text ?? ""))
        .join("\n")
        .includes("planner plan NOT recorded"),
    )
  } finally {
    restore()
  }
})

test("a recorded synthetic completion mirrors the plan into .opencode/plans/", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    await pushPlannerCompletion(h, "c1", PLAN_TEXT, "inb-1")
    await waitUntil(() => planRows(metricsDir, project).length === 1)
    const mirror = path.join(project, ".opencode", "plans", "feature-x.md")
    await waitUntil(() => {
      try {
        return readFileSync(mirror, "utf8") === PLAN_TEXT
      } catch {
        return false
      }
    })
  } finally {
    restore()
  }
})

/**
 * Boots the plugin like {@link boot}, but in caller-supplied fixed
 * directories so a second boot over the same dirs simulates a plugin
 * re-boot (cross-process replay) against the same journal database and
 * project scope.
 */
async function bootIn(
  project: string,
  metricsDir: string,
): Promise<{
  h: FakeHost
  restore: () => void
}> {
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
    restore: (): void => {
      dispose()
      process.chdir(prev)
    },
  }
}

test("a corrected second delivery after a no-plan-name drop records the row", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    // Plan-shaped (canonical no-decomposition declaration) with no `# `
    // heading and no dispatch candidates: the name resolves to nothing, a
    // non-definitive drop that must leave the child open for a corrected
    // delivery.
    await pushPlannerCompletion(
      h,
      "c1",
      "No decomposition: 1 file, 2 independently testable outcomes.\n",
      "inb-1",
    )
    await waitUntil(() =>
      journalEntries(metricsDir).some(
        (l) => l.type === "error" && String(l.error).includes("no plan name"),
      ),
    )
    assert.deepEqual(planRows(metricsDir, project), [])
    await pushPlannerCompletion(h, "c1", PLAN_TEXT, "inb-2")
    await waitUntil(() => planRows(metricsDir, project).length === 1)
    const rows = planRows(metricsDir, project)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.name, "feature-x.md")
    assert.equal(rows[0]!.plan, PLAN_TEXT)
  } finally {
    restore()
  }
})

test("an empty synthetic completion still marks the child definitively", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    await pushPlannerCompletion(h, "c1", "", "inb-1")
    await waitUntil(() =>
      journalEntries(metricsDir).some(
        (l) => l.type === "error" && String(l.error).includes("empty output"),
      ),
    )
    // A definitive drop marks the child: a later valid delivery is a
    // dedup no-op and records nothing.
    await pushPlannerCompletion(h, "c1", PLAN_TEXT, "inb-2")
    assert.deepEqual(planRows(metricsDir, project), [])
  } finally {
    restore()
  }
})

test("a cross-process replay re-records idempotently and preserves scheme and createdAt", async () => {
  const project = tmpDir()
  const metricsDir = tmpDir()
  const prev = process.cwd()
  try {
    const first = await bootIn(project, metricsDir)
    await pushPlannerCompletion(first.h, "c1", PLAN_TEXT, "inb-1")
    await waitUntil(() => planRows(metricsDir, project).length === 1)
    const before = planRows(metricsDir, project)[0]!
    first.restore()
    // Re-boot over the same dirs: the fresh process re-delivers the same
    // durable completion; recordDraftPlan's idempotent upsert keeps the
    // row's scheme and createdAt.
    const second = await bootIn(project, metricsDir)
    await pushPlannerCompletion(second.h, "c1", PLAN_TEXT, "inb-1")
    await waitUntil(() => planRows(metricsDir, project).length === 1)
    second.restore()
    const rows = planRows(metricsDir, project)
    assert.equal(rows.length, 1, "still exactly one row")
    assert.equal(rows[0]!.scheme, before.scheme)
    assert.equal(rows[0]!.createdAt, before.createdAt)
    assert.equal(rows[0]!.plan, PLAN_TEXT)
  } finally {
    process.chdir(prev)
  }
})

test("a failed plan mirror surfaces through the parent warning latch", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    // A regular file where the plans directory belongs: the row records,
    // the mirror write fails, and the failure rides the same set-once
    // parent warning the delivery drops use.
    writeFileSync(path.join(project, ".opencode"), "not a directory")
    await pushPlannerCompletion(h, "c1", PLAN_TEXT, "inb-1")
    await waitUntil(() => planRows(metricsDir, project).length === 1)
    await waitUntil(() =>
      journalEntries(metricsDir).some(
        (l) => l.type === "error" && String(l.error).startsWith("plan-mirror: "),
      ),
    )
    const { callSession } = await import("../support/helpers.ts")
    const draft = (): Record<string, any> => ({
      sessionID: "p1",
      system: [{ type: "text", text: "base" }],
    })
    const first = draft()
    await callSession(h, "context", first)
    assert.match(
      first.system.map((b: { text?: unknown }) => String(b?.text ?? "")).join("\n"),
      /plan mirror failed/,
    )
  } finally {
    restore()
  }
})

test("a background planner's envelope-wrapped completion records the bare plan", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    const wrapped = ENVELOPE_OPEN + PLAN_TEXT + "\n" + ENVELOPE_CLOSE
    await pushPlannerCompletion(h, "c1", wrapped, "inb-w")
    await waitUntil(() => planRows(metricsDir, project).length === 1)
    const rows = planRows(metricsDir, project)
    assert.equal(rows[0]!.name, "feature-x.md", "the plan's own heading owns the row name")
    assert.equal(rows[0]!.plan, PLAN_TEXT, "both tag lines are stripped from the recorded body")
  } finally {
    restore()
  }
})

test("a truncated envelope keeps the plan body", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    await pushPlannerCompletion(h, "c1", ENVELOPE_OPEN + PLAN_TEXT, "inb-t")
    await waitUntil(() => planRows(metricsDir, project).length === 1)
    const rows = planRows(metricsDir, project)
    assert.equal(rows[0]!.name, "feature-x.md", "the name resolves from the bare heading")
    assert.equal(rows[0]!.plan, PLAN_TEXT, "the body survives the missing closing tag")
  } finally {
    restore()
  }
})

test("an envelope with an empty body drops as empty output", async () => {
  const { h, metricsDir, project, restore } = await boot()
  try {
    await pushPlannerCompletion(h, "c1", ENVELOPE_OPEN + "\n" + ENVELOPE_CLOSE, "inb-e")
    await waitUntil(() =>
      journalEntries(metricsDir).some(
        (l) => l.type === "error" && String(l.error).includes("empty output"),
      ),
    )
    assert.deepEqual(planRows(metricsDir, project), [], "no row records for an empty body")
  } finally {
    restore()
  }
})

test("a closing tag without an opening tag passes through verbatim", () => {
  const text = "# Plan\n\nbody\n\n</background-result>\n"
  assert.equal(stripSyntheticEnvelope(text), text)
})
