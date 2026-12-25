/**
 * @fileoverview Reviewer-ensemble diversity tests: under an active
 * `reviewEnsembleDiversity` mode (`agent` or `model`) each counted reviewer
 * dispatch's identity (resolved agent name, child's observed model ID) is
 * captured at result-delivery time as an `ensemble-identity` journal row —
 * one slot per counted dispatch, verdict-agnostic (a BLOCK delivery fills
 * its slot), absent when the feature is off, and never claimed twice — and
 * the ensemble credit additionally requires the identity list to cover the
 * dispatch count with pairwise-distinct values on the chosen axis (a short
 * list or a duplicate refuses the credit with a `diversity`-stamped blocked
 * entry). Capture failures fail open. Unit cases drive `creditReviewApproval`
 * directly on a core context; integration cases run the full fake-host boot,
 * including the synthetic inbox-completion delivery path.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { turnstile } from "../../opencode/turnstile.ts"
import { createHooksCore } from "../../src/hooks/hooks-core.ts"
import type { TurnstileContext } from "../../src/hooks/hooks-core.ts"
import {
  ledgerOverJournalerRows,
  callTool,
  isolatedEnv,
  journalEntries,
  makeFakeHost,
  tmpDir,
  type FakeHost,
} from "../support/helpers.ts"

const APPROVE = "VERDICT: APPROVE crit=0 high=0 med=0 low=0"
const BLOCK = "VERDICT: BLOCK crit=1 high=0 med=0 low=0"

/** A completed assistant snapshot payload carrying a model ID. */
const assistantInfo = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "msg_1",
  role: "assistant",
  finish: "stop",
  modelID: "m",
  providerID: "p",
  tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 7, write: 3 } },
  cost: 0.01,
  ...overrides,
})

/**
 * Records a child's observed model ID via the `message.updated` stream, the
 * same source production identity capture reads.
 * @param h The fake-host wrapper.
 * @param sid The session whose model to record.
 * @param modelID The model ID the snapshot carries.
 */
async function pushModel(h: FakeHost, sid: string, modelID: string): Promise<void> {
  await h.pushEvent({
    type: "message.updated",
    data: { info: { ...assistantInfo({ modelID }), sessionID: sid } },
  })
}

/** The journal's `ensemble-identity` entries. */
function identityRows(metricsDir: string): Array<Record<string, any>> {
  return journalEntries(metricsDir).filter((e) => e.type === "ensemble-identity")
}

/** The journal's `blocked` entries with the ensemble-incomplete reason. */
function ensembleBlocks(metricsDir: string): Array<Record<string, any>> {
  return journalEntries(metricsDir).filter(
    (e) => e.type === "blocked" && e.reason === "ensemble-incomplete",
  )
}

/** Reads a session's replayed ledger state from a boot's metrics dir. */
function replayState(metricsDir: string, sessionID: string) {
  return ledgerOverJournalerRows(metricsDir).state(sessionID)
}

/**
 * Builds a core context over a temp metrics dir with the given config, and
 * pre-grounds the parent (`hasGatePass`) so a delivered APPROVE correlates.
 * @param config Config overrides merged over the injected `metricsDir`.
 */
function coreWith(config: Record<string, any> = {}): { ctx: TurnstileContext; metricsDir: string } {
  const metricsDir = tmpDir()
  const ctx = createHooksCore({
    env: isolatedEnv(metricsDir),
    config: { home: metricsDir, ...config },
  })
  ctx.ledger.childToParent.set("c1", "p1")
  ctx.ledger.state("p1").hasGatePass = true
  return { ctx, metricsDir }
}

/**
 * Delivers one reviewer verdict through `creditReviewApproval` with the
 * given agent identity, after seeding the dispatch count.
 * @param ctx The core context.
 * @param count The reviewer dispatch count to seed (one per counted dispatch).
 * @param marker The verdict marker text.
 * @param agent The delivering reviewer's resolved agent name.
 * @param scope Unique marker-dedup scope for the parse.
 */
function deliver(
  ctx: TurnstileContext,
  count: number,
  marker: string,
  agent: string,
  scope: string,
): void {
  ctx.ledger.state("p1").reviewerDispatches = count
  // The verdict parse contracts the configured reviewer name; the identity
  // agent is a delivery-side argument and may differ (a second reviewer).
  ctx.seedEmitter("c1", "reviewer")
  const events = ctx.parseMarkers(marker, "c1", "task-result", scope)
  ctx.creditReviewApproval("c1", events, marker, agent)
}

// ── identity capture (hooks-core) ──

/** Diversity off journals no ensemble-identity rows: count-only credit is byte-identical. */
test("diversity off journals no ensemble-identity rows", () => {
  const { ctx, metricsDir } = coreWith()
  deliver(ctx, 1, APPROVE, "reviewer", "off-1")
  deliver(ctx, 2, APPROVE, "reviewer", "off-2")
  assert.equal(identityRows(metricsDir).length, 0, "no identity rows on the default config")
  assert.equal(ctx.ledger.state("p1").hasReviewApprove, true, "count-only credit still fires")
})

/** An active mode fills one slot per counted dispatch with the delivered identity. */
test("diversity agent captures one identity row per counted dispatch", () => {
  const { ctx, metricsDir } = coreWith({ reviewEnsembleDiversity: "agent" })
  deliver(ctx, 1, APPROVE, "reviewer", "cap-1")
  deliver(ctx, 2, APPROVE, "reviewer", "cap-2")
  const rows = identityRows(metricsDir)
  assert.deepEqual(
    rows.map((r) => r.agent),
    ["reviewer", "reviewer"],
  )
  assert.deepEqual(ctx.ledger.state("p1").reviewerEnsembleIdentities, [
    { agent: "reviewer", model: "" },
    { agent: "reviewer", model: "" },
  ])
})

/** A repeat delivery with the slot already full claims no second row. */
test("a repeat delivery with a full slot writes no identity row", () => {
  const { ctx, metricsDir } = coreWith({
    reviewEnsembleDiversity: "agent",
    reviewEnsemble: "advise",
  })
  deliver(ctx, 1, APPROVE, "reviewer", "rep-1")
  deliver(ctx, 1, APPROVE, "reviewer", "rep-2")
  assert.equal(identityRows(metricsDir).length, 1, "the second delivery finds no free slot")
})

/** A delivery with an unresolvable agent name omits the field from the row. */
test("an empty agent identity is omitted from the captured row", () => {
  const { ctx, metricsDir } = coreWith({ reviewEnsembleDiversity: "agent" })
  deliver(ctx, 1, APPROVE, "", "empty-agent")
  const rows = identityRows(metricsDir)
  assert.equal(rows.length, 1)
  assert.equal("agent" in rows[0]!, false, "the empty agent field is omitted")
  assert.deepEqual(ctx.ledger.state("p1").reviewerEnsembleIdentities, [{ agent: "", model: "" }])
})

/** A BLOCK delivery fills its slot: capture precedes the verdict early return. */
test("a BLOCK delivery still fills its identity slot", () => {
  const { ctx, metricsDir } = coreWith({ reviewEnsembleDiversity: "agent" })
  deliver(ctx, 1, BLOCK, "reviewer", "blk-1")
  assert.equal(identityRows(metricsDir).length, 1, "the BLOCK delivery captured its identity")
  assert.equal(ctx.ledger.state("p1").hasReviewApprove, false, "a BLOCK never credits")
})

/** An identity-capture failure fails open: journaled error, credit unaffected. */
test("an identity-capture throw journals the error and never blocks the delivery", () => {
  const { ctx, metricsDir } = coreWith({
    reviewEnsembleDiversity: "agent",
    reviewEnsemble: "advise",
  })
  ;(
    ctx.ledger.state("p1") as unknown as { reviewerEnsembleIdentities: unknown }
  ).reviewerEnsembleIdentities = null
  deliver(ctx, 1, APPROVE, "reviewer", "err-1")
  const errors = journalEntries(metricsDir).filter(
    (e) => e.type === "error" && String(e.error).includes("ensemble-identity capture"),
  )
  assert.equal(errors.length, 1, "the capture failure is journaled")
  assert.equal(ctx.ledger.state("p1").hasReviewApprove, true, "the credit fails open")
})

// ── credit-time diversity check (dispatch-review-gate) ──

/** A duplicate agent identity refuses the credit with a diversity-stamped block. */
test("diversity agent: a duplicate reviewer agent refuses the credit", () => {
  const { ctx, metricsDir } = coreWith({ reviewEnsembleDiversity: "agent" })
  deliver(ctx, 1, APPROVE, "reviewer", "dup-1")
  deliver(ctx, 2, APPROVE, "reviewer", "dup-2")
  assert.equal(ctx.ledger.state("p1").hasReviewApprove, false)
  const blocked = ensembleBlocks(metricsDir).find((b) => b.count === 2)
  assert.ok(blocked, "the count-2 delivery refused")
  assert.equal(blocked!.diversity, "agent")
  const stamps = journalEntries(metricsDir).filter(
    (e) => e.type === "ensemble" && e.refusedApprove === true && e.count === 2,
  )
  assert.equal(stamps.length, 1, "the count-2 refusal is stamped against replay credit")
})

/** Distinct model identities credit under `model` diversity. */
test("diversity model: distinct models credit the ensemble", () => {
  const { ctx, metricsDir } = coreWith({ reviewEnsembleDiversity: "model" })
  ctx.ledger.state("p1").reviewerEnsembleIdentities = [
    { agent: "reviewer", model: "m1" },
    { agent: "reviewer", model: "m2" },
  ]
  deliver(ctx, 2, APPROVE, "reviewer", "dm-1")
  assert.equal(ctx.ledger.state("p1").hasReviewApprove, true)
  assert.equal(ensembleBlocks(metricsDir).length, 0)
})

/** A duplicate model identity refuses under `model` diversity. */
test("diversity model: a duplicate model refuses the credit", () => {
  const { ctx, metricsDir } = coreWith({ reviewEnsembleDiversity: "model" })
  ctx.ledger.state("p1").reviewerEnsembleIdentities = [
    { agent: "reviewer", model: "m1" },
    { agent: "reviewer", model: "m1" },
  ]
  deliver(ctx, 2, APPROVE, "reviewer", "dm-2")
  assert.equal(ctx.ledger.state("p1").hasReviewApprove, false)
  assert.equal(ensembleBlocks(metricsDir)[0]!.diversity, "model")
})

/** An identity list shorter than the dispatch count fails closed. */
test("a diversity mode with a short identity list refuses the credit", () => {
  const { ctx, metricsDir } = coreWith({ reviewEnsembleDiversity: "agent" })
  deliver(ctx, 2, APPROVE, "reviewer", "short-1")
  assert.equal(
    ctx.ledger.state("p1").hasReviewApprove,
    false,
    "one identity cannot prove diversity",
  )
  assert.equal(ensembleBlocks(metricsDir)[0]!.diversity, "agent")
})

/** A BLOCK delivery then an APPROVE credit: capture is verdict-agnostic
 *  (advise mode credits the count-only ensemble, so the pair is reachable
 *  with one production agent name). */
test("a BLOCK then an APPROVE credit the ensemble", () => {
  const { ctx, metricsDir } = coreWith({
    reviewEnsembleDiversity: "agent",
    reviewEnsemble: "advise",
  })
  deliver(ctx, 1, BLOCK, "reviewer", "ba-1")
  deliver(ctx, 2, APPROVE, "reviewer", "ba-2")
  assert.equal(identityRows(metricsDir).length, 2, "both deliveries filled their slots")
  assert.equal(ctx.ledger.state("p1").hasReviewApprove, true)
})

// ── full-boot integration ──

/**
 * Boots the plugin over a fake host with a temp metrics dir, the ensemble
 * enforcement defaults the landing-gate tests use, and config overrides.
 * @param config Config overrides merged over the injected `metricsDir`.
 */
async function boot(
  config: Record<string, any> = {},
): Promise<{ h: FakeHost; dispose: () => void; metricsDir: string }> {
  const metricsDir = tmpDir()
  const h = makeFakeHost()
  const setup = turnstile(h.host, {
    env: isolatedEnv(metricsDir),
    config: { home: metricsDir, alwaysEnforce: true, gateEvidence: "flag", ...config },
  })
  const dispose = (await setup(h.host)) as () => void
  return { h, dispose, metricsDir }
}

/** Flips the test gate green for a parent so a counted APPROVE correlates. */
async function greenGate(h: FakeHost, sessionID: string): Promise<void> {
  await callTool(h, "execute.after", {
    tool: "task",
    sessionID,
    input: { agent: "test-runner" },
    result: { output: "GATE: PASS tests=1 passed=1 failed=0\n" },
  })
}

/** Delivers a reviewer task result keyed to the parent session. */
async function deliverResult(
  h: FakeHost,
  parent: string,
  output: string,
  agent = "reviewer",
): Promise<void> {
  await callTool(h, "execute.after", {
    tool: "task",
    sessionID: parent,
    input: { agent, prompt: "review it" },
    result: { output },
  })
}

/** Dispatches one counted reviewer task for the parent. */
async function dispatchReviewer(
  h: FakeHost,
  parent: string,
  prompt: string,
  agent = "reviewer",
): Promise<void> {
  await callTool(h, "execute.before", {
    tool: "task",
    sessionID: parent,
    input: { agent, prompt },
  })
}

/** The default config's full two-dispatch ensemble journals no identity rows. */
test("default config: a complete ensemble writes no ensemble-identity rows", async () => {
  const { h, dispose, metricsDir } = await boot()
  try {
    await greenGate(h, "p1")
    await dispatchReviewer(h, "p1", "first")
    await dispatchReviewer(h, "p1", "second")
    await deliverResult(h, "p1", `${APPROVE}\n`)
    assert.equal(identityRows(metricsDir).length, 0)
    assert.equal(replayState(metricsDir, "p1").hasReviewApprove, true)
  } finally {
    dispose()
  }
})

/** A BLOCK verdict delivery fills its slot end-to-end on the foreground path. */
test("default-off foreground BLOCK delivery fills no slot; agent mode fills one", async () => {
  const { h, dispose, metricsDir } = await boot({ reviewEnsembleDiversity: "agent" })
  try {
    await greenGate(h, "p1")
    await dispatchReviewer(h, "p1", "first")
    await deliverResult(h, "p1", `${BLOCK}\n`)
    const rows = identityRows(metricsDir)
    assert.equal(rows.length, 1, "the BLOCK delivery captured its identity")
    assert.equal(rows[0]!.agent, "reviewer")
    assert.equal(replayState(metricsDir, "p1").hasReviewApprove, false)
  } finally {
    dispose()
  }
})

/** A background reviewer's synthetic inbox completion fills its slot: two
 *  distinct models across the foreground and inbox deliveries credit. */
test("a synthetic inbox completion fills its identity slot and credits", async () => {
  const { h, dispose, metricsDir } = await boot({ reviewEnsembleDiversity: "model" })
  try {
    await greenGate(h, "p1")
    await dispatchReviewer(h, "p1", "first")
    await pushModel(h, "p1", "m1")
    await deliverResult(h, "p1", `${APPROVE}\n`)
    await dispatchReviewer(h, "p1", "second")
    await h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "reviewer" },
    })
    await pushModel(h, "c1", "m2")
    await h.pushEvent({
      type: "session.inbox.enqueued",
      data: {
        sessionID: "p1",
        inboxID: "inb-1",
        item: {
          type: "synthetic",
          payload: {
            text: APPROVE,
            metadata: { source: "subagent", childID: "c1", agent: "reviewer" },
          },
        },
      },
    })
    const rows = identityRows(metricsDir)
    assert.deepEqual(
      rows.map((r) => r.model),
      ["m1", "m2"],
      "both delivery paths filled their slots",
    )
    assert.equal(replayState(metricsDir, "p1").hasReviewApprove, true)
  } finally {
    dispose()
  }
})

/** The configured reviewer set drives the ensemble end-to-end: two distinct
 *  set members dispatched and delivered through the real foreground path
 *  produce two identity rows with distinct agent strings and credit the
 *  landing gate under `agent` diversity. */
test("agent diversity passes with two distinct reviewer-set members (foreground)", async () => {
  const { h, dispose, metricsDir } = await boot({
    reviewEnsembleDiversity: "agent",
    agents: { reviewerSet: ["reviewer", "reviewer2"] },
  })
  try {
    await greenGate(h, "p1")
    await dispatchReviewer(h, "p1", "first", "reviewer")
    await deliverResult(h, "p1", `${APPROVE}\n`, "reviewer")
    await dispatchReviewer(h, "p1", "second", "reviewer2")
    await deliverResult(h, "p1", `${APPROVE}\n`, "reviewer2")
    const rows = identityRows(metricsDir)
    assert.deepEqual(
      rows.map((r) => r.agent),
      ["reviewer", "reviewer2"],
      "each set member recorded its own identity",
    )
    assert.equal(replayState(metricsDir, "p1").hasReviewApprove, true)
  } finally {
    dispose()
  }
})

/** The synthetic inbox-completion path records a second set member's identity
 *  the same way: a foreground primary delivery plus a background reviewer2
 *  completion credit the ensemble under `agent` diversity. */
test("agent diversity passes across the foreground and synthetic-inbox paths", async () => {
  const { h, dispose, metricsDir } = await boot({
    reviewEnsembleDiversity: "agent",
    agents: { reviewerSet: ["reviewer", "reviewer2"] },
  })
  try {
    await greenGate(h, "p1")
    await dispatchReviewer(h, "p1", "first", "reviewer")
    await deliverResult(h, "p1", `${APPROVE}\n`, "reviewer")
    await dispatchReviewer(h, "p1", "second", "reviewer2")
    await h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "reviewer2" },
    })
    await h.pushEvent({
      type: "session.inbox.enqueued",
      data: {
        sessionID: "p1",
        inboxID: "inb-2",
        item: {
          type: "synthetic",
          payload: {
            text: APPROVE,
            metadata: { source: "subagent", childID: "c1", agent: "reviewer2" },
          },
        },
      },
    })
    const rows = identityRows(metricsDir)
    assert.deepEqual(
      rows.map((r) => r.agent),
      ["reviewer", "reviewer2"],
      "both delivery paths recorded their set member",
    )
    assert.equal(replayState(metricsDir, "p1").hasReviewApprove, true)
  } finally {
    dispose()
  }
})

/** The refuse side stays intact: two dispatches of the same set member carry
 *  duplicate agent identities, so the second APPROVE is refused with a
 *  diversity-stamped blocked entry and the landing gate stays red. */
test("agent diversity refuses duplicate members (foreground)", async () => {
  const { h, dispose, metricsDir } = await boot({
    reviewEnsembleDiversity: "agent",
    agents: { reviewerSet: ["reviewer", "reviewer2"] },
  })
  try {
    await greenGate(h, "p1")
    await dispatchReviewer(h, "p1", "first", "reviewer2")
    await deliverResult(h, "p1", `${APPROVE}\n`, "reviewer2")
    await dispatchReviewer(h, "p1", "second", "reviewer2")
    await deliverResult(h, "p1", `${APPROVE}\n`, "reviewer2")
    assert.equal(replayState(metricsDir, "p1").hasReviewApprove, false)
    const blocked = ensembleBlocks(metricsDir).find((b) => b.count === 2)
    assert.ok(blocked, "the count-2 delivery refused")
    assert.equal(blocked!.diversity, "agent")
  } finally {
    dispose()
  }
})

/** A dispatch to a second configured set member counts toward the ensemble:
 *  the guard's counting test is set membership, not a single-name compare. */
test("a dispatch to a second set member counts toward the ensemble", async () => {
  const { h, dispose, metricsDir } = await boot({
    agents: { reviewerSet: ["reviewer", "reviewer2"] },
  })
  try {
    await greenGate(h, "p1")
    await dispatchReviewer(h, "p1", "first", "reviewer2")
    const ensemble = journalEntries(metricsDir).filter((e) => e.type === "ensemble")
    assert.equal(ensemble.length, 1, "the reviewer2 dispatch counted")
    assert.equal(ensemble[0]!.agent, "reviewer2", "the count entry names the dispatched agent")
    assert.equal(ensemble[0]!.count, 1)
  } finally {
    dispose()
  }
})

/** A dispatch to a non-reviewer-set agent never counts toward the ensemble. */
test("a dispatch to a non-set agent does not count toward the ensemble", async () => {
  const { h, dispose, metricsDir } = await boot({
    agents: { reviewerSet: ["reviewer", "reviewer2"] },
  })
  try {
    await dispatchReviewer(h, "p1", "do work", "test-runner")
    assert.equal(
      journalEntries(metricsDir).filter((e) => e.type === "ensemble").length,
      0,
      "the test-runner dispatch did not count",
    )
  } finally {
    dispose()
  }
})

/** An unattributed reviewer delivery (no resolvable agent) falls back to the
 *  scalar primary in the grounding-retry attribution: the skip row names the
 *  configured reviewer, not the empty string. */
test("an unattributed delivery's grounding retry names the scalar primary", () => {
  const { ctx, metricsDir } = coreWith({ reviewEnsembleDiversity: "agent" })
  // Ungrounded: no gate pass, so the delivery takes the grounding-retry path.
  ctx.ledger.state("p1").hasGatePass = false
  deliver(ctx, 1, APPROVE, "", "unattr-1")
  const skips = journalEntries(metricsDir).filter(
    (e) => e.type === "marker-retry" && e.outcome === "skipped-no-api",
  )
  assert.equal(skips.length, 1, "the retry is skipped (no host prompt API in the unit harness)")
  assert.equal(skips[0]!.agent, "reviewer", "the skip row names the scalar primary")
})

/** The configured ensemble size scales the credit requirement: at size 3 a
 *  count-2 APPROVE is refused (the blocked entry carries need:3) and a
 *  count-3 APPROVE credits; at the default size 2 the same count-2 delivery
 *  credits. */
test("reviewEnsembleSize 3 credits only at count 3", () => {
  const { ctx, metricsDir } = coreWith({ reviewEnsembleSize: 3 })
  deliver(ctx, 2, APPROVE, "reviewer", "size3-1")
  assert.equal(ctx.ledger.state("p1").hasReviewApprove, false)
  const blocked = ensembleBlocks(metricsDir).find((b) => b.count === 2)
  assert.ok(blocked, "the count-2 delivery refused under size 3")
  assert.equal(blocked!.need, 3, "the blocked entry names the configured size")
  deliver(ctx, 3, APPROVE, "reviewer", "size3-2")
  assert.equal(ctx.ledger.state("p1").hasReviewApprove, true)
  const atDefault = coreWith({})
  deliver(atDefault.ctx, 2, APPROVE, "reviewer", "size3-3")
  assert.equal(atDefault.ctx.ledger.state("p1").hasReviewApprove, true)
})

/** The diversity clause scales with the configured size: two distinct agent
 *  identities satisfy size 2 but refuse at size 3 (a diversity-stamped
 *  block), and three distinct identities credit. */
test("diversity agent requires reviewEnsembleSize distinct identities", () => {
  const { ctx, metricsDir } = coreWith({ reviewEnsembleDiversity: "agent", reviewEnsembleSize: 3 })
  ctx.ledger.state("p1").reviewerEnsembleIdentities = [
    { agent: "reviewer", model: "" },
    { agent: "reviewer2", model: "" },
  ]
  deliver(ctx, 3, APPROVE, "reviewer", "dsz-1")
  assert.equal(ctx.ledger.state("p1").hasReviewApprove, false)
  const blocked = ensembleBlocks(metricsDir)[0]!
  assert.equal(blocked.diversity, "agent")
  assert.equal(blocked.need, 3)
  ctx.ledger.state("p1").reviewerEnsembleIdentities.push({ agent: "reviewer3", model: "" })
  deliver(ctx, 3, APPROVE, "reviewer", "dsz-2")
  assert.equal(ctx.ledger.state("p1").hasReviewApprove, true)
})
