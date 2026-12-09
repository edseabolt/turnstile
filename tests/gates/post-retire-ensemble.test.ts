/**
 * @fileoverview Post-retire reviewer-ensemble re-arm: a reviewer dispatch
 * admitted against an already-retired task (`taskComplete`, e.g. same-turn
 * after a `TASK DONE:` marker) first re-arms the ensemble metering
 * (`reviewerDispatches`, `reviewerEnsembleIdentities`, `reviewRounds`,
 * `reviewWaiverRounds` reset to fresh, the retire stamp lifted), so the
 * post-retire ensemble starts at count 0 and can reach the ensemble size and
 * be credited instead of riding the retired task's exhausted count. Covered
 * on both dispatch entry points: the engaged guard (cap enforcement runs
 * after the re-arm, so an exhausted round cap cannot block) and the dormant
 * arm's direct count path. A live task's count is never touched, and a
 * retired bucket with no post-retire dispatch still carries the
 * interrupted-review recovery. All via a fake host with injected config.
 */

import * as fs from "node:fs"
import * as path from "node:path"
import { test } from "node:test"
import assert from "node:assert/strict"

import { createLedger } from "../../src/state/ledger.ts"
import { worktreeFingerprint } from "../../src/state/fingerprint.ts"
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

const APPROVE = "VERDICT: APPROVE crit=0 high=0 med=0 low=0"

/**
 * Boots the plugin over a fake host in a temp project dir whose plans dir
 * holds one plan file, so a `PLAN APPROVED: … plan.md` prompt binds an
 * active plan (the plan-bound guard a `TASK DONE:` retire requires).
 * @param config Config overrides merged over the injected `metricsDir`.
 */
async function boot(
  config: Record<string, any> = {},
): Promise<{ h: FakeHost; dispose: () => void; metricsDir: string; restore: () => void }> {
  const project = tmpDir()
  fs.mkdirSync(path.join(project, ".opencode", "plans"), { recursive: true })
  fs.writeFileSync(path.join(project, ".opencode", "plans", "plan.md"), "# P\n")
  const metricsDir = tmpDir()
  const h = makeFakeHost()
  const prev = process.cwd()
  process.chdir(project)
  const setup = turnstile(h.host, {
    env: isolatedEnv(metricsDir),
    config: { home: metricsDir, alwaysEnforce: true, gateEvidence: "flag", ...config },
  })
  const dispose = (await setup(h.host)) as () => void
  return {
    h,
    dispose,
    metricsDir,
    restore: (): void => {
      dispose()
      process.chdir(prev)
    },
  }
}

/** Admits a prompt through the session hook. */
async function admit(h: FakeHost, sessionID: string, text: string): Promise<void> {
  await callSession(h, "prompt", { sessionID, text })
}

/** Delivers a green test-runner gate so the reviewer is allowed to run. */
async function greenGate(h: FakeHost, sessionID: string): Promise<void> {
  await callTool(h, "execute.after", {
    tool: "task",
    sessionID,
    input: { agent: "test-runner" },
    result: { output: "GATE: PASS tests=1 passed=1 failed=0\n" },
  })
}

/** Dispatches the reviewer through the task tool. */
async function dispatchReviewer(h: FakeHost, sessionID: string, prompt: string): Promise<void> {
  await callTool(h, "execute.before", {
    tool: "task",
    sessionID,
    input: { agent: "reviewer", prompt },
  })
}

/** Delivers a reviewer APPROVE verdict for the last dispatched review. */
async function deliverApprove(h: FakeHost, sessionID: string): Promise<void> {
  await callTool(h, "execute.after", {
    tool: "task",
    sessionID,
    input: { agent: "reviewer", prompt: "review it" },
    result: { output: `${APPROVE}\n` },
  })
}

/** Every journal entry of the given type from a boot's metrics dir. */
function entriesOf(metricsDir: string, type: string): Array<Record<string, any>> {
  return journalEntries(metricsDir).filter((e) => e.type === type)
}

/** Reads a session's replayed ledger state from a boot's metrics dir. */
function replayState(metricsDir: string, sessionID: string) {
  return createLedger(path.join(metricsDir, "opencode", "turnstile.jsonl"), 64, 2000).state(
    sessionID,
  )
}

/** A post-retire reviewer dispatch re-arms the ensemble metering: after the
 *  retired task exhausted the reviewer round cap, the same-turn post-retire
 *  dispatch is admitted (the cap re-armed before enforcement) and the count
 *  restarts at 1 instead of riding the retired task's exhausted count. */
test("a post-retire reviewer dispatch re-arms the ensemble metering", async () => {
  const { h, metricsDir, restore } = await boot({ maxReviewerRounds: 2 })
  try {
    await admit(h, "p1", "PLAN APPROVED: use plan.md for the retry fix")
    await greenGate(h, "p1")
    await dispatchReviewer(h, "p1", "first review")
    await dispatchReviewer(h, "p1", "second review")
    await assert.rejects(
      () => dispatchReviewer(h, "p1", "third review"),
      /round limit/,
      "the retired task's exhausted cap blocks before the retire",
    )
    await admit(h, "p1", "TASK DONE: ship it")
    // The post-retire dispatch must not block: the metering re-armed.
    await dispatchReviewer(h, "p1", "post-retire review")
    assert.equal(
      replayState(metricsDir, "p1").reviewerDispatches,
      1,
      "the post-retire count restarts at 1",
    )
  } finally {
    restore()
  }
})

/** A same-turn post-retire ensemble completes and is credited: two post-retire
 *  dispatches reach the ensemble size, the APPROVE delivery credits (no
 *  `refusedApprove:true` entry after the retire), and the credit survives a
 *  journal replay via the clearing entry. */
test("a same-turn post-retire ensemble completes and is credited", async () => {
  const { h, metricsDir, restore } = await boot({ maxReviewerRounds: 2 })
  try {
    await admit(h, "p1", "PLAN APPROVED: use plan.md for the retry fix")
    await greenGate(h, "p1")
    await dispatchReviewer(h, "p1", "first review")
    await dispatchReviewer(h, "p1", "second review")
    await admit(h, "p1", "TASK DONE: ship it")
    await dispatchReviewer(h, "p1", "post-retire review one")
    await dispatchReviewer(h, "p1", "post-retire review two")
    await deliverApprove(h, "p1")
    const ens = entriesOf(metricsDir, "ensemble")
    assert.ok(
      ens.every((e) => e.refusedApprove !== true),
      "no refusedApprove:true entry is journaled after the retire",
    )
    assert.equal(
      replayState(metricsDir, "p1").hasReviewApprove,
      true,
      "the post-retire ensemble's APPROVE is credited and replay-restored",
    )
  } finally {
    restore()
  }
})

/** A live task's ensemble count is never reset by the retire guard: with no
 *  `TASK DONE:` retire, two counted dispatches stay counted (the re-arm is a
 *  no-op on a non-retired bucket). */
test("a live task's count is never reset by the retire guard", async () => {
  const { h, metricsDir, restore } = await boot({ maxReviewerRounds: 2 })
  try {
    await admit(h, "p1", "PLAN APPROVED: use plan.md for the retry fix")
    await greenGate(h, "p1")
    await dispatchReviewer(h, "p1", "first review")
    await dispatchReviewer(h, "p1", "second review")
    assert.equal(
      replayState(metricsDir, "p1").reviewerDispatches,
      2,
      "the live task's count is untouched",
    )
    assert.equal(entriesOf(metricsDir, "ensemble").length, 2)
  } finally {
    restore()
  }
})

/** The dormant arm's direct count path re-arms too: after a retire
 *  disengages the session, a post-retire reviewer dispatch rides the dormant
 *  arm and the count restarts at 1 instead of continuing the retired count. */
test("a dormant-arm post-retire dispatch also re-arms", async () => {
  const { h, metricsDir, restore } = await boot({ maxReviewerRounds: 2 })
  try {
    await admit(h, "p1", "PLAN APPROVED: use plan.md for the retry fix")
    await greenGate(h, "p1")
    await dispatchReviewer(h, "p1", "first review")
    await dispatchReviewer(h, "p1", "second review")
    await admit(h, "p1", "TASK DONE: ship it")
    // The retire disengaged the session: this dispatch rides the dormant arm.
    await dispatchReviewer(h, "p1", "post-retire dormant review")
    assert.equal(
      replayState(metricsDir, "p1").reviewerDispatches,
      1,
      "the dormant-arm post-retire count restarts at 1",
    )
    assert.deepEqual(
      entriesOf(metricsDir, "ensemble").map((e) => e.count),
      [1, 2, 1],
      "the plain count entries restart after the retire",
    )
  } finally {
    restore()
  }
})

/** Interrupted-review recovery is untouched when no post-retire dispatch
 *  fires: a retired bucket with one counted dispatch and a green gate still
 *  carries both to the next admitted prompt (the recovery witness the re-arm
 *  must not erase). */
test("interrupted-review recovery is untouched when no post-retire dispatch fires", async () => {
  const project = tmpDir()
  fs.mkdirSync(path.join(project, ".opencode", "plans"), { recursive: true })
  fs.writeFileSync(path.join(project, ".opencode", "plans", "plan.md"), "# P\n")
  const metricsDir = tmpDir()
  const prev = process.cwd()
  process.chdir(project)
  try {
    // A journaled interrupted review: bound plan approval, green gate carrying
    // the worktree fingerprint, one counted dispatch, then the retire.
    fs.writeFileSync(
      path.join(metricsDir, "opencode", "turnstile.jsonl"),
      [
        JSON.stringify({
          ts: "t",
          type: "plan",
          sessionID: "p1",
          result: "APPROVE",
          plan: "plan.md",
        }),
        JSON.stringify({
          ts: "t",
          type: "gate",
          sessionID: "p1",
          result: "PASS",
          verified: true,
          fp: worktreeFingerprint(process.cwd()),
        }),
        JSON.stringify({ ts: "t", type: "ensemble", sessionID: "p1", agent: "reviewer", count: 1 }),
        JSON.stringify({ ts: "t", type: "task-complete", sessionID: "p1", plan: "plan.md" }),
      ].join("\n") + "\n",
    )
    const h = makeFakeHost()
    const setup = turnstile(h.host, {
      env: isolatedEnv(metricsDir),
      config: { home: metricsDir, alwaysEnforce: true, gateEvidence: "flag" },
    })
    const dispose = (await setup(h.host)) as () => void
    // The first admitted prompt carries the interrupted review: no reviewer
    // dispatch fired against the retired bucket, so the recovery witness
    // (count + green gate) survives intact.
    await admit(h, "p1", "re-dispatch the reviewer")
    assert.ok(
      journalEntries(metricsDir).some(
        (l) => l.type === "continuation" && l.sessionID === "p1" && l.recovery === true,
      ),
      "the recovery journaled a recovery continuation row",
    )
    const carried = replayState(metricsDir, "p1")
    assert.equal(carried.reviewerDispatches, 1, "the counted dispatch carried")
    assert.equal(carried.hasGatePass, true, "the green gate carried")
    dispose()
  } finally {
    process.chdir(prev)
  }
})
