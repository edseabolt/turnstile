/**
 * @fileoverview Plan-name ask tests: a plan-reviewer APPROVE that stays
 * unbound arms a one-shot advisory latch, the parent's next parent-facing
 * delivery consumes it into the canonical advisory line (an armed-but-expired
 * entry is dropped silently), a bound APPROVE never arms it, and a human
 * prompt approval that binds the plan clears it. Advisory only: nothing
 * blocks, and an arming failure is journaled, never thrown.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { createHooksCore, type TurnstileContext } from "../../src/hooks/hooks-core.ts"
import { planNameAskSection } from "../../src/policy/policy.ts"
import type { TurnstileConfig } from "../../src/util/types.ts"
import { isolatedEnv, journalEntries, seedPlanRow, tmpDir } from "../support/helpers.ts"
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
 * Delivers an unbound plan-reviewer APPROVE for the parent: no plan rows, a
 * dispatch prompt naming no plan and carrying no plan body, so neither the
 * content-key rule, the issue rule, the candidates rule, nor the sole-row
 * fallback resolves.
 * @param ctx The hooks-core context.
 */
async function deliverUnboundApprove(ctx: TurnstileContext): Promise<void> {
  ctx.ledger.setParent("c1", "p1")
  await ctx.guardedTaskDispatch("p1", "plan-reviewer", "review the current work", "")
  await ctx.attributePlanVerdict("c1", APPROVE)
}
/**
 * Runs one parent-facing string delivery for the parent and returns the
 * event's output text after the prepend arms ran.
 * @param ctx The hooks-core context.
 * @param output The delivery's initial output text.
 * @returns The output text after the plan-name ask arm ran.
 */
function deliverParentFacing(ctx: TurnstileContext, output: string): string {
  const event = { sessionID: "c1", result: { output } }
  ctx.prependPlanNameAsk(event as never, "p1", { kind: "string", child: "c1", text: output })
  return (event.result as { output: string }).output
}
test("an unbound reviewer APPROVE arms the plan-name ask and the next delivery carries it", async () => {
  await inProject(async () => {
    const { ctx, metricsDir } = coreWith({})
    await deliverUnboundApprove(ctx)
    assert.ok(ctx.pendingPlanNameAsk.get("p1"), "the latch is armed")
    assert.ok(
      journalEntries(metricsDir).some(
        (e) => e.type === "permission" && e.reason === "plan-name" && e.event === "ask-armed",
      ),
    )
    // The next parent-facing delivery consumes the latch one-shot and
    // prepends the canonical advisory line.
    const out = deliverParentFacing(ctx, "child output")
    assert.ok(out.startsWith(planNameAskSection()))
    assert.equal(ctx.pendingPlanNameAsk.get("p1"), undefined)
    // A second delivery carries nothing: the ask is one-shot.
    assert.equal(deliverParentFacing(ctx, "more output"), "more output")
  })
})
test("an expired plan-name ask is dropped silently on delivery", async () => {
  await inProject(async () => {
    const { ctx } = coreWith({})
    await deliverUnboundApprove(ctx)
    // Age the arm past the latch TTL.
    const armed = ctx.pendingPlanNameAsk.get("p1")!
    armed.at = Date.now() - ctx.pendingPlanNameAskTtlMs - 1
    assert.equal(deliverParentFacing(ctx, "child output"), "child output")
    assert.equal(ctx.pendingPlanNameAsk.get("p1"), undefined)
  })
})
test("a bound reviewer APPROVE never arms the plan-name ask", async () => {
  await inProject(async () => {
    const { ctx } = coreWith({})
    seedPlanRow(ctx, "p1", "# Plan\n\n## Decomposition\n\nSome plan body text.\n", "plan.md")
    ctx.ledger.setParent("c1", "p1")
    await ctx.guardedTaskDispatch("p1", "plan-reviewer", "review plan.md", "")
    await ctx.attributePlanVerdict("c1", APPROVE)
    assert.equal(ctx.pendingPlanNameAsk.get("p1"), undefined)
  })
})
test("a human prompt approval that binds the plan clears the armed ask", async () => {
  await inProject(async () => {
    const { ctx } = coreWith({})
    await deliverUnboundApprove(ctx)
    assert.ok(ctx.pendingPlanNameAsk.get("p1"), "the latch is armed")
    // The user's next prompt names the plan with the approval marker: the
    // human binding path binds and clears the ask beside the intent nudge.
    seedPlanRow(ctx, "p1", "# Plan\n\n## Decomposition\n\nSome plan body text.\n", "plan.md")
    ctx.admitPrompt("p1", { sessionID: "p1", text: "PLAN APPROVED: plan.md" }, "")
    assert.equal(ctx.pendingPlanNameAsk.get("p1"), undefined)
    assert.equal(deliverParentFacing(ctx, "child output"), "child output")
  })
})

test("a non-string delivery keeps the ask pending; a failing prepend journals", async () => {
  await inProject(async () => {
    const { ctx, metricsDir } = coreWith({})
    await deliverUnboundApprove(ctx)
    // An unclassifiable delivery keeps the latch pending: nothing consumed.
    ctx.prependPlanNameAsk({ sessionID: "c1" } as never, "p1", {
      kind: "absent",
      child: "c1",
      text: "",
    })
    assert.ok(ctx.pendingPlanNameAsk.get("p1"), "the latch survives a non-string delivery")
    // A prepend failure journals one error row and never throws; the latch
    // is already consumed (one-shot), so the failure drops the ask.
    const hostile: Record<string, unknown> = {}
    Object.defineProperty(hostile, "content", {
      get() {
        throw new Error("prepend blew up")
      },
    })
    ctx.prependPlanNameAsk({ sessionID: "c1", result: hostile } as never, "p1", {
      kind: "structured",
      child: "c1",
      text: "child output",
    })
    assert.ok(
      journalEntries(metricsDir).some(
        (e) => e.type === "error" && String(e.error).startsWith("plan-name ask:"),
      ),
      "the prepend failure is journaled",
    )
  })
})
