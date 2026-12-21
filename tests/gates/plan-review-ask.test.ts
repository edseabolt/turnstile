/**
 * @fileoverview Proactive plan-review ask tests (issue #602, AC-1): under the
 * opt-in `planReviewAsk` config a plan-reviewer APPROVE bound to a plan arms
 * a one-shot latch, and the parent's next task dispatch consumes it into a
 * host permission ask naming the plan file. Covers the arm branches (config
 * on/off, bound/unbound approval), the one-shot consume, the latch TTL
 * expiry, the trace on/off message shape, and the fail-open arm (an arming
 * error is journaled, never thrown, and leaves the gate path unchanged).
 * Also covers the reply path (AC-2): an "always" reply binds the durable
 * human plan approval (provenance "human", the plan-store row flips
 * `draft -> spec`), a key-resolution failure or a binding throw fails open
 * (journaled, the grant stands, no durable write), "once"/reject never
 * bind, and the ask record carries the plan parsed from the echoed message.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import * as path from "node:path"
import { createHooksCore, type TurnstileContext } from "../../src/hooks/hooks-core.ts"
import { orchestratorPolicyFor } from "../../src/policy/policy.ts"
import { defaultConfig, mergeConfig } from "../../src/config/config.ts"
import { permissionEvaluate } from "../../src/hooks/permission-evaluate.ts"
import { createEventHandlers } from "../../src/hooks/event-stream-handlers.ts"
import { PLAN_ASK_MESSAGE_PREFIX } from "../../src/hooks/delivery.ts"
import { closeDatabase, openDatabase } from "../../src/journal/db.ts"
import { projectScope } from "../../src/journal/project-scope.mjs"
import type { TurnstileConfig } from "../../src/util/types.ts"
import {
  isolatedEnv,
  journalEntries,
  expectedPolicy,
  removeDraftPlan,
  seedPlanRow,
  tmpDir,
} from "../support/helpers.ts"

/** A minimal approving plan-reviewer verdict marker. */
const APPROVE = "VERDICT: APPROVE crit=0 high=0 med=0 low=0"

/**
 * Creates a fresh hooks-core context over an isolated env and a temp metrics
 * dir, so neither config resolution nor journaling touches the real home.
 * @param config Injected config overrides (applied last by loadConfig).
 * @returns The context plus the temp metrics dir (for journal assertions).
 */
function coreWith(config: Partial<TurnstileConfig>): { ctx: TurnstileContext; metricsDir: string } {
  const metricsDir = tmpDir()
  const ctx = createHooksCore({
    env: isolatedEnv(metricsDir),
    config: { home: metricsDir, alwaysEnforce: true, ...config },
  })
  return { ctx, metricsDir }
}

/**
 * Runs one test body inside a temp project dir (the plan store and the
 * verdict binding scope by the process cwd), restoring the cwd afterwards.
 * @param body The test body.
 */
async function inProject(body: () => Promise<void>): Promise<void> {
  const project = tmpDir()
  const prev = process.cwd()
  process.chdir(project)
  try {
    await body()
  } finally {
    process.chdir(prev)
  }
}

/**
 * Delivers a bound plan-reviewer APPROVE for the parent: seeds the plan row
 * the dispatch prompt names, registers the child→parent edge, dispatches the
 * plan-reviewer (recording the round's binding candidates), and attributes
 * the approving verdict.
 * @param ctx The hooks-core context.
 * @param seed Whether to seed the `plan.md` row the prompt names.
 */
async function deliverBoundApprove(ctx: TurnstileContext, seed: boolean): Promise<void> {
  // The seeded row carries a `## Decomposition` marker: the sole-row
  // fallback (the binding route when the prompt's candidates resolve
  // nothing) binds only a decomposed row.
  if (seed) {
    seedPlanRow(ctx, "p1", "# Plan\n\n## Decomposition\n\nSome plan body text.\n", "plan.md")
  }
  ctx.ledger.setParent("c1", "p1")
  await ctx.guardedTaskDispatch("p1", "plan-reviewer", "review plan.md", "")
  await ctx.attributePlanVerdict("c1", APPROVE)
}

/**
 * Drives one task-dispatch permission evaluate for the parent and returns
 * the mutated event (its `effect`/`message` when the arm forced an ask).
 * @param ctx The hooks-core context.
 * @returns The evaluate event after the arm ran.
 */
function evaluateTask(ctx: TurnstileContext): Record<string, any> {
  const ev: Record<string, any> = { sessionID: "p1", action: "task" }
  permissionEvaluate(ctx, ev)
  return ev
}

/** The permission journal rows with one field picked, ts stripped. */
function permissionRows(metricsDir: string): Array<Record<string, any>> {
  return journalEntries(metricsDir)
    .filter((e) => e.type === "permission")
    .map((e) => {
      const { ts: _ts, ...rest } = e
      return rest
    })
}

// ── Arm + one-shot consume ───────────────────────────────────────────────────
test("planReviewAsk arms on a bound reviewer APPROVE and asks on the next dispatch", async () => {
  await inProject(async () => {
    const { ctx, metricsDir } = coreWith({ planReviewAsk: true })
    await deliverBoundApprove(ctx, true)
    assert.equal(
      ctx.pendingPlanReviewAsk.get("p1")?.file,
      "plan.md",
      "the arm carries the plan file",
    )
    const ev = evaluateTask(ctx)
    assert.equal(ev.effect, "ask", "the dispatch raises the host ask")
    assert.ok(
      String(ev.message).startsWith(PLAN_ASK_MESSAGE_PREFIX),
      "the ask uses the plan-ask message prefix",
    )
    assert.ok(String(ev.message).includes("plan.md"), "the ask names the plan file")
    const rows = permissionRows(metricsDir).filter(
      (r) => r.reason === "plan-review" && r.action === "ask",
    )
    assert.equal(rows.length, 1, "exactly one plan-review ask row is journaled")
    assert.equal(rows[0]!.plan, "plan.md", "the ask record carries the plan file")
    assert.equal(ctx.awaitingPlanAsk.has("p1"), true, "the stream-event latch is armed")
  })
})
test("the plan-review ask is consumed one-shot: the second dispatch does not ask", async () => {
  await inProject(async () => {
    const { ctx } = coreWith({ planReviewAsk: true })
    await deliverBoundApprove(ctx, true)
    const first = evaluateTask(ctx)
    assert.equal(first.effect, "ask")
    const second = evaluateTask(ctx)
    assert.equal(second.effect, undefined, "the latch is spent")
    assert.equal(ctx.pendingPlanReviewAsk.has("p1"), false, "the latch is deleted")
  })
})

// ── Arm branches ─────────────────────────────────────────────────────────────
test("planReviewAsk off (default): a bound reviewer APPROVE never arms", async () => {
  await inProject(async () => {
    const { ctx } = coreWith({})
    await deliverBoundApprove(ctx, true)
    assert.equal(ctx.pendingPlanReviewAsk.size, 0, "no latch is armed")
    const ev = evaluateTask(ctx)
    assert.equal(ev.effect, undefined, "no ask is forced")
  })
})
test("planReviewAsk on but the approval is unbound: no latch, no ask", async () => {
  await inProject(async () => {
    const { ctx } = coreWith({ planReviewAsk: true })
    // No plan row seeded and no *.md candidate in the prompt: the approval
    // stays unbound (the sole-row fallback finds zero rows), so nothing arms.
    await deliverBoundApprove(ctx, false)
    assert.equal(ctx.pendingPlanReviewAsk.size, 0, "an unbound approval never arms")
    const ev = evaluateTask(ctx)
    assert.equal(ev.effect, undefined)
  })
})

// ── TTL expiry ───────────────────────────────────────────────────────────────
test("a dispatch a minute after the arm still raises the ask", async () => {
  await inProject(async () => {
    const { ctx } = coreWith({ planReviewAsk: true })
    await deliverBoundApprove(ctx, true)
    const armed = ctx.pendingPlanReviewAsk.get("p1")
    assert.ok(armed, "the latch is armed")
    // A full LLM turn can take minutes: the latch must outlive one.
    armed!.at = Date.now() - 60_000
    const ev = evaluateTask(ctx)
    assert.equal(ev.effect, "ask", "a dispatch 60s after the arm still asks")
  })
})
test("an expired plan-review ask latch is consumed silently: no ask", async () => {
  await inProject(async () => {
    const { ctx } = coreWith({ planReviewAsk: true })
    await deliverBoundApprove(ctx, true)
    const armed = ctx.pendingPlanReviewAsk.get("p1")
    assert.ok(armed, "the latch is armed")
    armed!.at = Date.now() - ctx.pendingPlanReviewAskTtlMs - 1
    const ev = evaluateTask(ctx)
    assert.equal(ev.effect, undefined, "an expired arm never asks")
    assert.equal(ctx.pendingPlanReviewAsk.has("p1"), false, "the expired entry is deleted")
  })
})

// ── Arm journal row ──────────────────────────────────────────────────────────
test("arming journals a plan-review ask-armed row naming the plan file", async () => {
  await inProject(async () => {
    const { ctx, metricsDir } = coreWith({ planReviewAsk: true })
    await deliverBoundApprove(ctx, true)
    const armed = permissionRows(metricsDir).filter((r) => r.event === "ask-armed")
    assert.equal(armed.length, 1, "exactly one ask-armed row is journaled")
    assert.equal(armed[0]!.reason, "plan-review", "the row carries the plan-review reason")
    assert.equal(armed[0]!.plan, "plan.md", "the row names the bound plan file")
    assert.equal(armed[0]!.sessionID, "p1", "the row is keyed on the parent")
  })
})

// ── Suspension ───────────────────────────────────────────────────────────────
test("a suspended parent's dispatch deletes the armed latch without asking", async () => {
  await inProject(async () => {
    const { ctx } = coreWith({ planReviewAsk: true })
    await deliverBoundApprove(ctx, true)
    ctx.ledger.setSuspended("p1", true)
    const ev = evaluateTask(ctx)
    assert.equal(ev.effect, undefined, "a suspended parent never asks")
    assert.equal(
      ctx.pendingPlanReviewAsk.has("p1"),
      false,
      "the suspension deletes the armed latch",
    )
  })
})

// ── Trace on/off ─────────────────────────────────────────────────────────────
test("the plan-review ask message is identical with the trace on and off", async () => {
  await inProject(async () => {
    const messages: string[] = []
    for (const trace of [false, true]) {
      const { ctx } = coreWith({ planReviewAsk: true, trace })
      await deliverBoundApprove(ctx, true)
      const ev = evaluateTask(ctx)
      assert.equal(ev.effect, "ask")
      messages.push(String(ev.message))
    }
    assert.equal(messages[0], messages[1], "no plan body is quoted on either trace setting")
    assert.ok(messages[0]!.includes("plan.md"))
  })
})

// ── Fail-open ────────────────────────────────────────────────────────────────
test("an arming error is journaled and never thrown: the verdict credit is unchanged", async () => {
  await inProject(async () => {
    const { ctx, metricsDir } = coreWith({ planReviewAsk: true })
    // Make the latch map's set throw (the shared map instance the arm uses),
    // so the arm fails after the approval is already credited.
    const map = ctx.pendingPlanReviewAsk as unknown as Map<string, unknown>
    const realSet = map.set
    map.set = () => {
      throw new Error("boom")
    }
    try {
      await deliverBoundApprove(ctx, true)
    } finally {
      map.set = realSet
    }
    assert.equal(ctx.pendingPlanReviewAsk.has("p1"), false, "no latch landed")
    const errors = journalEntries(metricsDir).filter(
      (e) => e.type === "error" && String(e.error).includes("plan-review ask arm"),
    )
    assert.equal(errors.length, 1, "the arming error is journaled once")
    const ev = evaluateTask(ctx)
    assert.equal(ev.effect, undefined, "the failed arm never asks")
  })
})

// ── Reply path: the "always" binding (AC-2) ──────────────────────────────────
/**
 * Records the ask the evaluate arm forced (driving the permission.asked
 * handler with the arm's echoed message) and returns the handlers table so
 * a test can deliver the reply.
 * @param ctx The hooks-core context.
 * @param message The ask's echoed message.
 * @param id The host request id the reply will carry.
 */
function recordAsk(
  ctx: TurnstileContext,
  message: string,
  id = "req-1",
): Record<string, (p: Record<string, unknown>) => void> {
  const handlers = createEventHandlers(ctx) as Record<string, (p: Record<string, unknown>) => void>
  handlers["permission.asked"]!({ sessionID: "p1", id, message })
  return handlers
}
/** The durable plan-store rows for the parent's project, ts fields intact. */
function planRows(metricsDir: string, ctx: TurnstileContext): Array<Record<string, any>> {
  const db = openDatabase(path.join(metricsDir, "turnstile.db"))
  try {
    return db.store.approvalsForProject(
      ctx.journaler.harness,
      projectScope(ctx.currentProjectDir("p1")),
    ) as unknown as Array<Record<string, any>>
  } finally {
    closeDatabase(db)
  }
}
test("an always reply binds the durable human approval and re-stamps the row's provenance", async () => {
  await inProject(async () => {
    const { ctx, metricsDir } = coreWith({ planReviewAsk: true })
    await deliverBoundApprove(ctx, true)
    const ev = evaluateTask(ctx)
    assert.equal(ev.effect, "ask")
    // The reviewer APPROVE already recorded the row with reviewer
    // provenance; the human reply re-stamps it as the human's decision.
    assert.equal(planRows(metricsDir, ctx)[0]!.provenance, "reviewer")
    const handlers = recordAsk(ctx, String(ev.message))
    handlers["permission.replied"]!({ sessionID: "p1", requestID: "req-1", reply: "always" })
    const s = ctx.ledger.state("p1")
    assert.equal(s.humanApproval, true, "the in-memory approval stamps")
    assert.equal(s.approvedPlan, "plan.md", "the binding stamps the plan name")
    assert.notEqual(s.approvedPlanKey, "", "the content key re-resolves at reply time")
    const rows = planRows(metricsDir, ctx)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.scheme, "spec", "the plan-store row stays an approved spec")
    assert.equal(rows[0]!.provenance, "human", "the durable row carries human provenance")
    assert.equal(
      journalEntries(metricsDir).some(
        (e) => e.type === "error" && String(e.error).includes("plan approval binding"),
      ),
      false,
      "no binding error is journaled on the happy path",
    )
  })
})
test("a key-resolution failure fails open: the grant stands, no durable write", async () => {
  await inProject(async () => {
    const { ctx, metricsDir } = coreWith({ planReviewAsk: true })
    await deliverBoundApprove(ctx, true)
    const ev = evaluateTask(ctx)
    assert.equal(ev.effect, "ask")
    // Drop the plan row after the ask: the reply-time re-resolution finds
    // nothing to bind against.
    removeDraftPlan(metricsDir, ctx.currentProjectDir("p1"), "plan.md")
    const handlers = recordAsk(ctx, String(ev.message))
    handlers["permission.replied"]!({ sessionID: "p1", requestID: "req-1", reply: "always" })
    const s = ctx.ledger.state("p1")
    assert.equal(s.humanApproval, true, "the in-memory approval still stamps")
    assert.equal(s.approvedPlan, "", "no binding lands")
    assert.equal(planRows(metricsDir, ctx).length, 0, "no durable row is written")
    const errors = journalEntries(metricsDir).filter(
      (e) => e.type === "error" && String(e.error).includes("plan approval binding"),
    )
    assert.equal(errors.length, 1, "the resolution failure is journaled once")
  })
})
test("a binding throw is journaled and never propagates (fail-open seam)", async () => {
  await inProject(async () => {
    const { ctx, metricsDir } = coreWith({ planReviewAsk: true })
    await deliverBoundApprove(ctx, true)
    const ev = evaluateTask(ctx)
    const handlers = recordAsk(ctx, String(ev.message))
    const real = ctx.applyApprovalBinding
    ;(ctx as unknown as Record<string, unknown>).applyApprovalBinding = () => {
      throw new TypeError("boom")
    }
    try {
      handlers["permission.replied"]!({ sessionID: "p1", requestID: "req-1", reply: "always" })
    } finally {
      ;(ctx as unknown as Record<string, unknown>).applyApprovalBinding = real
    }
    assert.equal(ctx.ledger.state("p1").humanApproval, true, "the grant still releases")
    const errors = journalEntries(metricsDir).filter(
      (e) => e.type === "error" && /plan approval binding: TypeError: boom/.test(String(e.error)),
    )
    assert.equal(errors.length, 1, "the throw is journaled once")
  })
})
test("once and reject replies never bind the durable record", async () => {
  await inProject(async () => {
    const { ctx, metricsDir } = coreWith({ planReviewAsk: true })
    await deliverBoundApprove(ctx, true)
    const ev = evaluateTask(ctx)
    const handlers = recordAsk(ctx, String(ev.message), "req-once")
    handlers["permission.replied"]!({ sessionID: "p1", requestID: "req-once", reply: "once" })
    assert.equal(ctx.ledger.state("p1").humanApproval, false, "once stamps no standing approval")
    assert.equal(
      planRows(metricsDir, ctx)[0]!.provenance,
      "reviewer",
      "once leaves the reviewer provenance",
    )
    // Reject leg: record a fresh ask directly (the once grant does not
    // re-arm the one-shot latch) and reply reject.
    ctx.planGateAsks.set("req-reject", {
      sessionID: "p1",
      recordedAt: Date.now(),
      plan: "plan.md",
    })
    handlers["permission.replied"]!({ sessionID: "p1", requestID: "req-reject", reply: "reject" })
    assert.equal(
      planRows(metricsDir, ctx)[0]!.provenance,
      "reviewer",
      "reject leaves the reviewer provenance",
    )
  })
})
test("the ask record carries the plan parsed from the echoed message", async () => {
  await inProject(async () => {
    const { ctx } = coreWith({ planReviewAsk: true })
    await deliverBoundApprove(ctx, true)
    const ev = evaluateTask(ctx)
    recordAsk(ctx, String(ev.message), "req-a")
    assert.equal(ctx.planGateAsks.get("req-a")!.plan, "plan.md", "the plain echo parses")
    recordAsk(ctx, `${PLAN_ASK_MESSAGE_PREFIX} — plan.md: some traced head`, "req-b")
    assert.equal(ctx.planGateAsks.get("req-b")!.plan, "plan.md", "the head is stripped")
    recordAsk(ctx, PLAN_ASK_MESSAGE_PREFIX, "req-c")
    assert.equal(ctx.planGateAsks.get("req-c")!.plan, "", "a prefix-only message names no file")
    recordAsk(ctx, "", "req-d")
    assert.equal(ctx.planGateAsks.has("req-d"), false, "an unprefixed message is not recorded")
  })
})
test("an always reply on an already-human approval skips the durable re-bind", async () => {
  await inProject(async () => {
    const { ctx, metricsDir } = coreWith({ planReviewAsk: true })
    await deliverBoundApprove(ctx, true)
    const ev = evaluateTask(ctx)
    const handlers = recordAsk(ctx, String(ev.message))
    // The approval was already human-stamped before the reply (a human
    // prompt approval): the durable row already carries human provenance,
    // so the binding is skipped and the reviewer row is left untouched.
    ctx.ledger.state("p1").humanApproval = true
    handlers["permission.replied"]!({ sessionID: "p1", requestID: "req-1", reply: "always" })
    assert.equal(planRows(metricsDir, ctx)[0]!.provenance, "reviewer", "no re-bind happened")
    assert.equal(
      journalEntries(metricsDir).some(
        (e) => e.type === "error" && String(e.error).includes("plan approval binding"),
      ),
      false,
      "the skipped binding journals nothing",
    )
  })
})

test("an always reply on a plan-less ask skips the binding and journals nothing", async () => {
  await inProject(async () => {
    const { ctx, metricsDir } = coreWith({ planReviewAsk: true })
    await deliverBoundApprove(ctx, true)
    // A plan-less ask record: the stolen-latch echo, where the echoed
    // message named no plan file.
    ctx.planGateAsks.set("req-plain", { sessionID: "p1", recordedAt: Date.now() })
    const handlers = createEventHandlers(ctx) as Record<
      string,
      (p: Record<string, unknown>) => void
    >
    handlers["permission.replied"]!({ sessionID: "p1", requestID: "req-plain", reply: "always" })
    assert.equal(ctx.ledger.state("p1").humanApproval, true, "the grant still releases")
    assert.equal(
      planRows(metricsDir, ctx)[0]!.provenance,
      "reviewer",
      "no durable human binding was written",
    )
    assert.equal(
      journalEntries(metricsDir).some((e) => e.type === "error"),
      false,
      "the skipped binding journals nothing",
    )
  })
})

// ── Policy line ──────────────────────────────────────────────────────────────

test("policy: the proactive plan-review ask line appears only when planReviewAsk is on", () => {
  const defaultText = expectedPolicy({})
  assert.ok(!defaultText.includes("Proactive plan review:"), "absent under the default config")
  const enabled = expectedPolicy({ planReviewAsk: true })
  assert.ok(enabled.includes("Proactive plan review:"))
  assert.ok(enabled.includes("the host will ask the user to approve the plan file"))
  assert.ok(enabled.includes("do not fabricate approval markers"))
  // The builder is the real one: the enabled text is exactly what the plugin
  // would inject for that config.
  const { config } = mergeConfig(defaultConfig({}), { planReviewAsk: true })
  assert.equal(enabled, orchestratorPolicyFor(config))
})
