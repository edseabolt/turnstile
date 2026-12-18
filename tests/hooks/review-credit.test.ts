/**
 * @fileoverview Reviewer-credit grounding tests: a counted reviewer
 * `VERDICT: APPROVE` must correlate with journaled verification facts for
 * the task (a prior `GATE: PASS` or a live evidence-tracker hit); an
 * ungrounded verdict is uncounted, refusal-stamped against replay credit,
 * and re-prompted once for a citation via the shared bounded marker-retry
 * budget; `gateEvidence:"off"` skips grounding; dispatch records and touched
 * paths are informational hits that never ground alone. All via a fake host
 * with injected config, plus pure predicate units.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { turnstile } from "../../opencode/turnstile.ts"
import { correlateReviewCredit } from "../../src/hooks/review-credit.ts"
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

/**
 * Boots the plugin over a fake host with a temp metrics dir and config.
 * @param config Config overrides merged over the injected `metricsDir`.
 */
async function boot(
  config: Record<string, any> = {},
  hostOpts: Parameters<typeof makeFakeHost>[0] = {},
): Promise<{ h: FakeHost; dispose: () => void; metricsDir: string }> {
  const metricsDir = tmpDir()
  const h = makeFakeHost(hostOpts)
  const setup = turnstile(h.host, {
    env: isolatedEnv(metricsDir),
    config: { home: metricsDir, reviewEnsemble: "advise", ...config },
  })
  const dispose = (await setup(h.host)) as () => void
  return { h, dispose, metricsDir }
}

/** Delivers a reviewer APPROVE task result keyed to the parent session
 *  (the unregistered-child shape the ensemble tests use). */
async function deliverApprove(h: FakeHost, parent: string): Promise<void> {
  await callTool(h, "execute.after", {
    tool: "task",
    sessionID: parent,
    input: { agent: "reviewer", prompt: "review it" },
    result: { output: `${APPROVE}\n` },
  })
}

/**
 * Seeds an exit-0 test-run evidence hit for the parent (no gate marker):
 * the evidence side of the grounding OR.
 */
async function seedEvidence(h: FakeHost, parent: string): Promise<void> {
  await callTool(h, "execute.after", {
    tool: "bash",
    sessionID: parent,
    input: { command: "npm test" },
    result: { output: "ok", metadata: { exit: 0 } },
  })
}

/**
 * Seeds the full grounding pair: a `GATE: PASS` delivery (an unverified
 * PASS under the default enforce mode) promoted by the evidence hit.
 */
async function seedGatePass(h: FakeHost, parent: string): Promise<void> {
  await callTool(h, "execute.after", {
    tool: "task",
    sessionID: parent,
    input: { agent: "test-runner" },
    result: { output: "GATE: PASS tests=1 passed=1 failed=0\n" },
  })
  await seedEvidence(h, parent)
}

/** The journal's entries of one type. */
function entriesOf(metricsDir: string, type: string): Array<Record<string, any>> {
  return journalEntries(metricsDir).filter((e) => e.type === type)
}

/** Reads a session's replayed ledger state from a boot's metrics dir. */
function replayState(metricsDir: string, sessionID: string) {
  return ledgerOverJournalerRows(metricsDir).state(sessionID)
}

test("correlateReviewCredit grounds on a gate pass or an evidence hit alone", () => {
  const base = {
    hasGatePass: false,
    evidenceHit: false,
    hasDispatchRecord: false,
    touchedFileCount: 0,
    evidenceMode: "enforce" as const,
  }
  assert.equal(correlateReviewCredit({ ...base, hasGatePass: true }).grounded, true)
  assert.equal(correlateReviewCredit({ ...base, evidenceHit: true }).grounded, true)
  assert.equal(correlateReviewCredit(base).grounded, false)
})

test("correlateReviewCredit treats dispatch records and touched paths as informational only", () => {
  const base = {
    hasGatePass: false,
    evidenceHit: false,
    hasDispatchRecord: true,
    touchedFileCount: 3,
    evidenceMode: "enforce" as const,
  }
  const d = correlateReviewCredit(base)
  assert.equal(d.grounded, false, "a waiver-opened dispatch never self-grounds")
  assert.equal(d.hits.dispatch, true)
  assert.equal(d.hits.touchedFiles, 3)
})

test("correlateReviewCredit skips grounding when gateEvidence is off", () => {
  const d = correlateReviewCredit({
    hasGatePass: false,
    evidenceHit: false,
    hasDispatchRecord: false,
    touchedFileCount: 0,
    evidenceMode: "off",
  })
  assert.equal(d.grounded, true, "mode-off fails open, credit as before")
})

test("a grounded APPROVE (gate pass) credits and journals the review-credit row", async () => {
  const { h, dispose, metricsDir } = await boot()
  try {
    await seedGatePass(h, "p1")
    await deliverApprove(h, "p1")
    assert.equal(replayState(metricsDir, "p1").hasReviewApprove, true)
    const rows = entriesOf(metricsDir, "review-credit")
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.sessionID, "p1")
    assert.equal(rows[0]!.child, "p1")
    assert.equal(rows[0]!.decision, "credited")
    assert.deepEqual(rows[0]!.hits, {
      gatePass: true,
      evidence: true,
      dispatch: false,
      touchedFiles: 0,
    })
  } finally {
    dispose()
  }
})

test("an evidence hit grounds without a gate pass", async () => {
  const { h, dispose, metricsDir } = await boot()
  try {
    await seedEvidence(h, "p1")
    await deliverApprove(h, "p1")
    assert.equal(replayState(metricsDir, "p1").hasReviewApprove, true)
    assert.equal(entriesOf(metricsDir, "review-credit")[0]!.decision, "credited")
  } finally {
    dispose()
  }
})

test("an ungrounded APPROVE is uncounted, refusal-stamped, and re-prompted for a citation", async () => {
  const { h, dispose, metricsDir } = await boot()
  try {
    await deliverApprove(h, "p1")
    assert.equal(replayState(metricsDir, "p1").hasReviewApprove, false)
    const rows = entriesOf(metricsDir, "review-credit")
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.decision, "uncounted")
    assert.deepEqual(rows[0]!.hits, {
      gatePass: false,
      evidence: false,
      dispatch: false,
      touchedFiles: 0,
    })
    // The refusal stamp keeps journal replay from re-crediting the verdict.
    const stamps = entriesOf(metricsDir, "ensemble").filter((e) => e.refusedApprove === true)
    assert.equal(stamps.length, 1, "the ungrounded verdict is refusal-stamped")
    // One bounded grounding re-prompt carrying the citation ask.
    const retries = entriesOf(metricsDir, "marker-retry")
    assert.equal(retries.length, 1)
    assert.equal(retries[0]!.outcome, "prompted")
    assert.equal(h.sessionPrompts.length, 1)
    assert.equal(h.sessionPrompts[0]!.sessionID, "p1")
    assert.match(h.sessionPrompts[0]!.text, /cite the verified gate pass/)
    assert.match(h.sessionPrompts[0]!.text, /Do not re-review/)
  } finally {
    dispose()
  }
})

test("gateEvidence off skips grounding: an APPROVE without facts still credits", async () => {
  const { h, dispose, metricsDir } = await boot({ gateEvidence: "off" })
  try {
    await deliverApprove(h, "p1")
    assert.equal(replayState(metricsDir, "p1").hasReviewApprove, true)
    const rows = entriesOf(metricsDir, "review-credit")
    assert.equal(rows[0]!.decision, "credited")
    assert.deepEqual(rows[0]!.hits, {
      gatePass: false,
      evidence: false,
      dispatch: false,
      touchedFiles: 0,
    })
    assert.equal(entriesOf(metricsDir, "marker-retry").length, 0, "no grounding re-prompt")
  } finally {
    dispose()
  }
})

test("the grounding retry shares the per-child marker-retry budget in both orders", async () => {
  // Order 1: a compliance retry burns the budget first; the grounding
  // retry is then exhausted.
  {
    const { h, dispose, metricsDir } = await boot({ agentMarkerRetry: 1 })
    try {
      await callTool(h, "execute.after", {
        tool: "task",
        sessionID: "p1",
        input: { agent: "reviewer", prompt: "review it" },
        result: { output: "ran, no marker" },
      })
      await deliverApprove(h, "p1")
      const retries = entriesOf(metricsDir, "marker-retry")
      assert.equal(retries.length, 2)
      assert.equal(retries[0]!.outcome, "prompted", "the compliance retry prompted")
      assert.equal(retries[1]!.outcome, "exhausted", "the grounding retry is exhausted")
      assert.equal(h.sessionPrompts.length, 1, "no second prompt was sent")
    } finally {
      dispose()
    }
  }
  // Order 2: the grounding retry burns the budget first; the compliance
  // retry is then exhausted.
  {
    const { h, dispose, metricsDir } = await boot({ agentMarkerRetry: 1 })
    try {
      await deliverApprove(h, "p1")
      await callTool(h, "execute.after", {
        tool: "task",
        sessionID: "p1",
        input: { agent: "reviewer", prompt: "review it" },
        result: { output: "ran, no marker" },
      })
      const retries = entriesOf(metricsDir, "marker-retry")
      assert.equal(retries.length, 2)
      assert.equal(retries[0]!.outcome, "prompted", "the grounding retry prompted")
      assert.equal(retries[1]!.outcome, "exhausted", "the compliance retry is exhausted")
      assert.equal(h.sessionPrompts.length, 1, "no second prompt was sent")
    } finally {
      dispose()
    }
  }
})
test("the grounding retry without a session.prompt API journals skipped-no-api", async () => {
  const { h, dispose, metricsDir } = await boot({}, { sessionPrompt: false })
  try {
    await deliverApprove(h, "p1")
    const retries = entriesOf(metricsDir, "marker-retry")
    assert.equal(retries.length, 1)
    assert.equal(retries[0]!.outcome, "skipped-no-api")
    assert.equal(h.sessionPrompts.length, 0)
  } finally {
    dispose()
  }
})

test("a failing grounding prompt journals the prompt error and stays fail-open", async () => {
  const { h, dispose, metricsDir } = await boot({}, { sessionPromptReject: true })
  try {
    await deliverApprove(h, "p1")
    const retries = entriesOf(metricsDir, "marker-retry")
    assert.equal(retries.length, 1)
    assert.equal(retries[0]!.outcome, "prompted")
    const errors = entriesOf(metricsDir, "error").filter((e) =>
      String(e.error).includes("marker-retry prompt failed"),
    )
    assert.equal(errors.length, 1, "the prompt failure is journaled")
  } finally {
    dispose()
  }
})

test("agentMarkerRetry 0 disables the grounding re-prompt but still refuses credit", async () => {
  const { h, dispose, metricsDir } = await boot({ agentMarkerRetry: 0 })
  try {
    await deliverApprove(h, "p1")
    assert.equal(replayState(metricsDir, "p1").hasReviewApprove, false)
    assert.equal(entriesOf(metricsDir, "marker-retry").length, 0)
    assert.equal(h.sessionPrompts.length, 0)
  } finally {
    dispose()
  }
})

test("a grounded credit after an ungrounded refusal restores on replay", async () => {
  const { h, dispose, metricsDir } = await boot()
  try {
    // First APPROVE: ungrounded, refusal-stamped against replay credit.
    await deliverApprove(h, "p1")
    assert.equal(replayState(metricsDir, "p1").hasReviewApprove, false)
    // Verification happens, the reviewer re-delivers: grounded credit.
    await seedGatePass(h, "p1")
    await deliverApprove(h, "p1")
    assert.equal(replayState(metricsDir, "p1").hasReviewApprove, true)
    const rows = entriesOf(metricsDir, "review-credit")
    assert.deepEqual(
      rows.map((e) => e.decision),
      ["uncounted", "credited"],
    )
  } finally {
    dispose()
  }
})

/** The default reviewer set carries the shipped second reviewer, so a
 *  reviewer2 dispatch counts toward the ensemble and a grounded APPROVE from
 *  the second leg credits the landing gate at the complete count, with no
 *  ensemble-incomplete refusal. */
test("a reviewer2 leg counts and credits under the default reviewer set", async () => {
  const { h, dispose, metricsDir } = await boot({ reviewEnsemble: "enforce" })
  try {
    await seedGatePass(h, "p1")
    await callTool(h, "execute.before", {
      tool: "task",
      sessionID: "p1",
      input: { agent: "reviewer", prompt: "first" },
    })
    await callTool(h, "execute.before", {
      tool: "task",
      sessionID: "p1",
      input: { agent: "reviewer2", prompt: "second" },
    })
    await callTool(h, "execute.after", {
      tool: "task",
      sessionID: "p1",
      input: { agent: "reviewer2", prompt: "second" },
      result: { output: `${APPROVE}\n` },
    })
    const counted = entriesOf(metricsDir, "ensemble").filter((e) => e.refusedApprove === undefined)
    assert.deepEqual(
      counted.map((e) => e.agent),
      ["reviewer", "reviewer2"],
      "both default-set members counted",
    )
    assert.equal(counted[1]!.count, 2)
    assert.equal(
      replayState(metricsDir, "p1").hasReviewApprove,
      true,
      "credited at the complete ensemble",
    )
    assert.equal(
      entriesOf(metricsDir, "blocked").filter((e) => e.reason === "ensemble-incomplete").length,
      0,
      "no ensemble-incomplete refusal",
    )
  } finally {
    dispose()
  }
})
