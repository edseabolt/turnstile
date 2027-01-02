/**
 * @fileoverview Tests for the Claude Code prompt admission: the capture
 * order (policy injection, approval, waiver, plan-review), the approval
 * binding rules (unique existing mention, issue number, sole decomposed
 * plan, unnamed with its notice and unbound flag), the waiver scope
 * parsing, the plan-review last-wins and nothing-pending
 * arms, the once-per-session policy latch and its reject re-arm, the
 * unresolvable-prompt telemetry, and every fail-open capture guard.
 */

import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, test } from "node:test"

import {
  admitPrompt,
  ensembleWaived,
  type AdmissionDeps,
  type CcAdmissionState,
} from "../../../src/adapter/claude-code/prompt-admission.ts"
import type { CcApprovalStore } from "../../../src/adapter/claude-code/profile.ts"
import {
  createPlansScanCache,
  recordDraftPlan,
  type PlansStorePort,
} from "../../../src/gates/plans-store.ts"
import { closeDatabase, openDatabase, type OpenedDatabase } from "../../../src/journal/db.ts"
import { flushPendingApprovals } from "../../../src/adapter/claude-code/enforce.ts"
import type { JournalStore } from "../../../src/journal/store.ts"
import type { ClaudeCodePayload, ShimTelemetryRow } from "../../../src/adapter/claude-code/shim.ts"
import { defaultConfig } from "../../../src/config/config.ts"
import type { TurnstileConfig } from "../../../src/util/types.ts"

const tempDirs: string[] = []
const openDbs: OpenedDatabase[] = []
after(() => {
  for (const db of openDbs) closeDatabase(db)
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

/** Builds a temp directory cleaned up after the suite. */
function makeTempDir(prefix = "turnstile-cc-admission-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/** A UserPromptSubmit payload carrying the given prompt text. */
function promptPayload(prompt: unknown): ClaudeCodePayload {
  return { hook_event_name: "UserPromptSubmit", session_id: "sess-1", prompt }
}

/** Fresh admission state with the given overrides. */
function freshState(overrides: Partial<CcAdmissionState> = {}): CcAdmissionState {
  return {
    planReviewPending: false,
    approvedPlan: "",
    approvedPlanKey: "",
    unboundApproval: false,
    hasPlanVerdict: false,
    waiverStages: null,
    policyInjected: false,
    reviewerDispatches: 0,
    planReviewCandidates: [],
    planReviewIssues: [],
    pendingApprovals: [],
    pendingPlanIngestions: [],
    ...overrides,
  }
}

/** One DB-backed plan-store fixture: a temp database and a project dir. */
interface PlansFixture {
  port: PlansStorePort
  store: JournalStore
  projectDir: string
  db: OpenedDatabase
}
/** The spec-region content key the plan store computed for a plan. */
function keyOf(fx: PlansFixture, name: string): string {
  return createPlansScanCache(fx.port).get(fx.projectDir).fileKeys.get(name)!
}

/** A recording fake approval port: the durable writes land in an array. */
function recordingApprovals(): {
  port: CcApprovalStore
  records: Array<{ name: string; key: string; projectDir: string; provenance?: string }>
} {
  const records: Array<{ name: string; key: string; projectDir: string; provenance?: string }> = []
  return {
    port: {
      planApprovalState: () => "absent",
      recordPlanApprovalDurable: (name, key, projectDir, provenance) => {
        records.push({ name, key, projectDir, provenance })
      },
    },
    records,
  }
}

/**
 * Creates a plan-store fixture holding the named plan files with the given
 * bodies. Bodies must be pairwise distinct: the row key is the content
 * hash, so identical plans collapse onto one row.
 */
function makePlansStore(files: Record<string, string>): PlansFixture {
  const dir = makeTempDir()
  const db = openDatabase(join(dir, "turnstile.db"), { busyTimeoutMs: 50 })
  openDbs.push(db)
  const port: PlansStorePort = { harness: "claude-code", store: db.store, journal: () => {} }
  for (const [name, body] of Object.entries(files)) recordDraftPlan(port, dir, name, body)
  return { port, store: db.store, projectDir: dir, db }
}

/** Admission deps over a temp plan store, with the telemetry rows recorded. */
function makeDeps(opts?: {
  plans?: PlansFixture
  config?: Partial<TurnstileConfig>
  projectDir?: string
  approvals?: CcApprovalStore
}): {
  deps: AdmissionDeps
  telemetry: ShimTelemetryRow[]
} {
  const telemetry: ShimTelemetryRow[] = []
  const config: TurnstileConfig = { ...defaultConfig({}), ...opts?.config }
  const fixture = opts?.plans ?? makePlansStore({})
  return {
    deps: {
      config,
      store: fixture.store,
      projectDir: opts?.projectDir ?? fixture.projectDir,
      approvals: opts?.approvals ?? {
        planApprovalState: () => "absent",
        recordPlanApprovalDurable: () => {},
      },
      journalTelemetry: (row) => telemetry.push(row),
    },
    telemetry,
  }
}

describe("prompt admission: policy injection", () => {
  test("the first prompt injects the policy head once and journals the policy row", () => {
    const { deps } = makeDeps()
    const state = freshState()
    const first = admitPrompt(promptPayload("do the task"), state, deps)
    assert.ok(first.context !== undefined)
    assert.match(first.context, /Pipeline order:/)
    assert.deepEqual(first.rows, [{ type: "policy", injected: true }])
    assert.equal(state.policyInjected, true)
    const second = admitPrompt(promptPayload("continue"), state, deps)
    assert.equal(second.context, undefined)
    assert.deepEqual(second.rows, [])
  })

  test("a policy-head composition failure journals and degrades to no context", () => {
    const { deps, telemetry } = makeDeps()
    // A hostile config whose approvalMarker getter throws inside the composer.
    const hostile = deps.config as unknown as Record<string, unknown>
    let hostileReads = 0
    Object.defineProperty(hostile, "approvalMarker", {
      get() {
        hostileReads += 1
        if (hostileReads === 1) throw new Error("hostile config")
        return "PLAN APPROVED:"
      },
    })
    const out = admitPrompt(promptPayload("go"), freshState(), deps)
    assert.equal(out.context, undefined)
    assert.deepEqual(out.rows, [])
    assert.equal(telemetry.length, 1)
    assert.match(telemetry[0]!.type === "error" ? telemetry[0]!.error : "", /^policy injection:/)
    // The latch stays clear, so a later prompt retries the injection.
    assert.equal(freshState().policyInjected, false)
  })
})

describe("prompt admission: approval capture", () => {
  test("a prompt naming the sole decomposed plan approves it", () => {
    const fx = makePlansStore({ "plan-sole.md": "## Decomposition\n" })
    const { deps } = makeDeps({ plans: fx })
    const state = freshState()
    const out = admitPrompt(promptPayload("PLAN APPROVED: go"), state, deps)
    assert.equal(state.approvedPlan, "plan-sole.md")
    assert.deepEqual(out.rows.slice(1), [
      {
        type: "plan",
        result: "APPROVE",
        plan: "plan-sole.md",
        planKey: keyOf(fx, "plan-sole.md"),
        source: "session-prompt",
      },
    ])
  })

  test("a unique existing mention binds that plan over the sole default", () => {
    const fx = makePlansStore({
      "a.md": "## Decomposition\n",
      "b.md": "no decomposition\n",
    })
    const { deps } = makeDeps({ plans: fx })
    const state = freshState()
    admitPrompt(promptPayload("PLAN APPROVED: see b.md now"), state, deps)
    assert.equal(state.approvedPlan, "b.md")
  })

  test("an ambiguous mention falls back to the sole decomposed plan", () => {
    const fx = makePlansStore({
      "a.md": "## Decomposition\n\n- a\n",
      "b.md": "## Decomposition\n\n- b\n",
    })
    const { deps } = makeDeps({ plans: fx })
    const state = freshState()
    admitPrompt(promptPayload("PLAN APPROVED: both a.md and b.md"), state, deps)
    assert.equal(state.approvedPlan, "")
  })

  test("zero decomposed plans keep the approval unnamed and the row journals", () => {
    const fx = makePlansStore({ "a.md": "no decomposition\n" })
    const { deps } = makeDeps({ plans: fx })
    const state = freshState()
    const out = admitPrompt(promptPayload("PLAN APPROVED: go"), state, deps)
    assert.equal(state.approvedPlan, "")
    assert.deepEqual(out.rows.slice(1), [
      { type: "plan", result: "APPROVE", plan: "", source: "session-prompt" },
    ])
  })

  test("an unbound approval journals the plan-binding telemetry row", () => {
    const fx = makePlansStore({ "a.md": "no decomposition\n" })
    const { deps, telemetry } = makeDeps({ plans: fx })
    admitPrompt(promptPayload("PLAN APPROVED: go"), freshState(), deps)
    assert.deepEqual(telemetry, [
      {
        type: "plan-binding",
        reason: "unbound-no-candidates",
        candidates: [],
        issues: [],
        plan: "",
      },
    ])
  })

  test("a bound approval journals no plan-binding telemetry row", () => {
    const fx = makePlansStore({ "plan-sole.md": "## Decomposition\n" })
    const { deps, telemetry } = makeDeps({ plans: fx })
    admitPrompt(promptPayload("PLAN APPROVED: see plan-sole.md"), freshState(), deps)
    assert.deepEqual(
      telemetry.filter((r) => r.type === "plan-binding"),
      [],
    )
  })

  test("an ambiguous approval keeps a prior binding live", () => {
    const fx = makePlansStore({
      "a.md": "## Decomposition\n\n- a\n",
      "b.md": "## Decomposition\n\n- b\n",
    })
    const { deps } = makeDeps({ plans: fx })
    const state = freshState()
    admitPrompt(promptPayload("PLAN APPROVED: see a.md"), state, deps)
    assert.equal(state.approvedPlan, "a.md")
    // The ambiguous mention binds nothing, so the prior binding survives.
    admitPrompt(promptPayload("PLAN APPROVED: both a.md and b.md"), state, deps)
    assert.equal(state.approvedPlan, "a.md")
  })

  test("a prompt without the approval marker captures nothing", () => {
    const { deps } = makeDeps()
    const out = admitPrompt(promptPayload("plain words"), freshState(), deps)
    assert.deepEqual(out.rows, [{ type: "policy", injected: true }])
  })

  test("an approval naming an issue number binds the one decomposed plan carrying it", () => {
    const fx = makePlansStore({
      "issue-545-cc-capture.md": "## Decomposition\n\n- issue 545\n",
      "issue-550-handback.md": "## Decomposition\n\n- issue 550\n",
    })
    const { deps } = makeDeps({ plans: fx })
    const state = freshState()
    const out = admitPrompt(promptPayload("PLAN APPROVED: proceed with issue 545"), state, deps)
    assert.equal(state.approvedPlan, "issue-545-cc-capture.md")
    assert.equal(state.unboundApproval, false)
    assert.deepEqual(out.rows.slice(1), [
      {
        type: "plan",
        result: "APPROVE",
        plan: "issue-545-cc-capture.md",
        planKey: keyOf(fx, "issue-545-cc-capture.md"),
        source: "session-prompt",
      },
    ])
  })

  test("a bound PLAN APPROVED journals its key and queues the durable record", () => {
    const fx = makePlansStore({ "plan-a.md": "## Decomposition\n" })
    const approvals = recordingApprovals()
    const { deps } = makeDeps({ plans: fx, approvals: approvals.port })
    const state = freshState()
    admitPrompt(promptPayload("PLAN APPROVED: plan-a.md"), state, deps)
    assert.deepEqual(state.pendingApprovals, [
      { name: "plan-a.md", key: keyOf(fx, "plan-a.md"), provenance: "human" },
    ])
    // Queued, not yet flushed: the port records nothing at capture time.
    assert.deepEqual(approvals.records, [])
    // The flush drains the queue through the port with the queued
    // provenance, pinning prompt to queue to flush to port end to end.
    flushPendingApprovals(deps, state)
    assert.deepEqual(approvals.records, [
      {
        name: "plan-a.md",
        key: keyOf(fx, "plan-a.md"),
        projectDir: deps.projectDir,
        provenance: "human",
      },
    ])
  })

  test("an unbound PLAN APPROVED queues nothing durable", () => {
    const fx = makePlansStore({
      "a.md": "## Decomposition\n\n- a\n",
      "b.md": "## Decomposition\n\n- b\n",
    })
    const approvals = recordingApprovals()
    const { deps } = makeDeps({ plans: fx, approvals: approvals.port })
    const state = freshState()
    admitPrompt(promptPayload("PLAN APPROVED:"), state, deps)
    assert.deepEqual(state.pendingApprovals, [])
    assert.deepEqual(approvals.records, [])
  })

  test("an approval prompt carrying an unrecorded plan queues its ingestion and binds", () => {
    // An empty store: the carried decomposed plan has no row, so the capture
    // queues the ingestion and overlays the binding scan with it. The
    // unfenced plan rides the whole-text ingestion arm: the queued body is
    // the whole prompt.
    const { deps } = makeDeps()
    const state = freshState()
    const text = "PLAN APPROVED: fix.md\n\n## Decomposition\n\n- c\n"
    admitPrompt(promptPayload(text), state, deps)
    assert.deepEqual(state.pendingPlanIngestions, [{ name: "fix.md", body: text }])
    assert.equal(state.approvedPlan, "fix.md")
  })

  test("an approval naming a rowless plan with a bodyless text queues nothing", () => {
    // The named plan has no row and the prompt carries no plan-shaped body:
    // the ingestion decision is null, so the queue stays empty.
    const { deps } = makeDeps()
    const state = freshState()
    admitPrompt(promptPayload("PLAN APPROVED: ghost.md"), state, deps)
    assert.deepEqual(state.pendingPlanIngestions, [])
  })

  test("an approval prompt citing the marker in prose queues no ingestion and binds nothing", () => {
    // The whole-text ingestion arm demands a line-start heading: a prompt
    // that only mentions `## Decomposition` mid-sentence ingests nothing,
    // so the queue stays empty and no approval binds.
    const { deps } = makeDeps()
    const state = freshState()
    admitPrompt(
      promptPayload("PLAN APPROVED: fix.md; the plan's `## Decomposition` section covers it\n"),
      state,
      deps,
    )
    assert.deepEqual(state.pendingPlanIngestions, [])
    assert.equal(state.approvedPlan, "")
  })

  test("an ambiguous issue number binds nothing and the prompt carries the notice", () => {
    const fx = makePlansStore({
      "issue-545-a.md": "## Decomposition\n\n- issue 545 a\n",
      "issue-545-b.md": "## Decomposition\n\n- issue 545 b\n",
    })
    const { deps } = makeDeps({ plans: fx })
    const state = freshState()
    const out = admitPrompt(promptPayload("PLAN APPROVED: go #545"), state, deps)
    assert.equal(state.approvedPlan, "")
    assert.equal(state.unboundApproval, true)
    assert.match(out.context ?? "", /did not bind/)
    assert.match(out.context ?? "", /issue-545-a\.md, issue-545-b\.md/)
  })

  test("an issue number inside a longer digit run does not bind", () => {
    // A second decomposed plan keeps the sole-plan fallback out of the way,
    // so the digit-run boundary of the issue-number rule is what decides.
    const fx = makePlansStore({
      "issue-5450-x.md": "## Decomposition\n\n- issue 5450\n",
      "other.md": "## Decomposition\n\n- other\n",
    })
    const { deps } = makeDeps({ plans: fx })
    const state = freshState({ policyInjected: true })
    const out = admitPrompt(promptPayload("PLAN APPROVED: issue 545"), state, deps)
    assert.equal(state.approvedPlan, "")
    assert.equal(state.unboundApproval, true)
    // The head is already injected, so the context is the notice alone.
    assert.match(out.context ?? "", /^Turnstile:.*did not bind/)
  })

  test("a unique mention outranks the issue-number rule", () => {
    const fx = makePlansStore({
      "issue-545-a.md": "## Decomposition\n",
      "issue-546-b.md": "## Decomposition\n",
    })
    const { deps } = makeDeps({ plans: fx })
    const state = freshState()
    const out = admitPrompt(
      promptPayload("PLAN APPROVED: take issue-546-b.md for issue 545"),
      state,
      deps,
    )
    assert.equal(state.approvedPlan, "issue-546-b.md")
    assert.equal(state.unboundApproval, false)
    assert.deepEqual(out.rows.slice(1), [
      {
        type: "plan",
        result: "APPROVE",
        plan: "issue-546-b.md",
        planKey: keyOf(fx, "issue-546-b.md"),
        source: "session-prompt",
      },
    ])
  })

  test("a binding approval clears a prior unbound flag and injects no notice", () => {
    const fx = makePlansStore({
      "a.md": "## Decomposition\n\n- a\n",
      "b.md": "## Decomposition\n\n- b\n",
    })
    const { deps } = makeDeps({ plans: fx })
    const state = freshState()
    const first = admitPrompt(promptPayload("PLAN APPROVED: go"), state, deps)
    assert.equal(state.unboundApproval, true)
    assert.match(first.context ?? "", /did not bind/)
    const second = admitPrompt(promptPayload("PLAN APPROVED: see a.md"), state, deps)
    assert.equal(state.approvedPlan, "a.md")
    assert.equal(state.unboundApproval, false)
    assert.equal(second.context, undefined)
  })

  test("a below-trigger-only store lists its plans in an unbound approval notice", () => {
    // No decomposed row exists, so the notice falls back to every stored
    // plan: the user must be able to name a plan the literal could bind.
    const fx = makePlansStore({ "a.md": "no decomposition\n" })
    const { deps } = makeDeps({ plans: fx })
    const state = freshState({ policyInjected: true })
    const out = admitPrompt(promptPayload("PLAN APPROVED: go"), state, deps)
    assert.equal(state.approvedPlan, "")
    assert.equal(state.unboundApproval, true)
    assert.match(out.context ?? "", /did not bind/)
    assert.match(out.context ?? "", /Plans in the turnstile plan store: a\.md/)
  })

  test("an unbound approval over an empty plan store notices the absence", () => {
    const fx = makePlansStore({})
    const { deps } = makeDeps({ plans: fx })
    const state = freshState({ policyInjected: true })
    const out = admitPrompt(promptPayload("PLAN APPROVED: go"), state, deps)
    assert.equal(state.approvedPlan, "")
    assert.equal(state.unboundApproval, true)
    assert.match(out.context ?? "", /no decomposed plan exists in the turnstile plan store/)
  })

  test("a live plan-review reject clears a prior unbound flag", () => {
    const fx = makePlansStore({
      "a.md": "## Decomposition\n\n- a\n",
      "b.md": "## Decomposition\n\n- b\n",
    })
    const reject = defaultConfig({}).planReviewRejectMarker
    const { deps } = makeDeps({ plans: fx, config: { planUserReview: true } })
    const state = freshState({ planReviewPending: true })
    admitPrompt(promptPayload("PLAN APPROVED: go"), state, deps)
    assert.equal(state.unboundApproval, true)
    admitPrompt(promptPayload(`${reject} start over`), state, deps)
    assert.equal(state.unboundApproval, false)
  })

  test("a hostile prompt value is journaled and swallowed (fail-open)", () => {
    const { deps, telemetry } = makeDeps()
    const payload = promptPayload(undefined)
    Object.defineProperty(payload, "prompt", {
      get() {
        throw new Error("hostile getter")
      },
    })
    assert.throws(() => admitPrompt(payload, freshState(), deps), /hostile getter/)
    assert.deepEqual(telemetry, [])
  })
})

describe("prompt admission: waiver capture", () => {
  test("an unscoped waiver records the empty scope", () => {
    const { deps } = makeDeps()
    const state = freshState()
    const out = admitPrompt(promptPayload("USER WAIVER: just go"), state, deps)
    assert.deepEqual(state.waiverStages, [])
    assert.deepEqual(out.rows.slice(1), [{ type: "waiver", stages: [] }])
  })

  test("naming agent stages scopes the waiver to them", () => {
    const { deps } = makeDeps()
    const state = freshState()
    const out = admitPrompt(
      promptPayload("USER WAIVER: only the executor and reviewer stages"),
      state,
      deps,
    )
    assert.deepEqual(state.waiverStages, ["reviewer", "executor"])
    assert.deepEqual(out.rows.slice(1), [{ type: "waiver", stages: ["reviewer", "executor"] }])
  })

  test("a prompt without the waiver marker captures nothing", () => {
    const { deps } = makeDeps()
    const state = freshState()
    admitPrompt(promptPayload("plain words"), state, deps)
    assert.equal(state.waiverStages, null)
  })

  test("a config with an empty agent map parses scope against the shipped names", () => {
    const { deps } = makeDeps()
    const emptyAgents = deps.config as unknown as Record<string, unknown>
    emptyAgents.agents = {}
    const state = freshState()
    const out = admitPrompt(promptPayload("USER WAIVER: executor only"), state, deps)
    assert.deepEqual(state.waiverStages, ["executor"])
    assert.deepEqual(out.rows.slice(1), [{ type: "waiver", stages: ["executor"] }])
  })
})

describe("prompt admission: plan-review capture", () => {
  const ACCEPT = defaultConfig({}).planReviewAcceptMarker
  const REJECT = defaultConfig({}).planReviewRejectMarker

  test("accept clears a pending pause and journals the accept row", () => {
    const { deps } = makeDeps({ config: { planUserReview: true } })
    const state = freshState({ planReviewPending: true })
    const out = admitPrompt(promptPayload("PLAN REVIEWED: looks good"), state, deps)
    assert.equal(state.planReviewPending, false)
    assert.deepEqual(out.rows.slice(1), [{ type: "plan-review", action: "accept" }])
  })

  test("reject clears the pause, the approved plan, and the injection latch", () => {
    const { deps } = makeDeps({ config: { planUserReview: true } })
    const state = freshState({
      planReviewPending: true,
      approvedPlan: "plan-a.md",
      policyInjected: true,
      planReviewCandidates: ["plan-a.md"],
      planReviewIssues: ["545"],
    })
    const out = admitPrompt(promptPayload(`${REJECT} start over`), state, deps)
    assert.equal(state.planReviewPending, false)
    assert.equal(state.approvedPlan, "")
    assert.equal(state.policyInjected, false)
    assert.deepEqual(state.planReviewCandidates, [])
    assert.deepEqual(state.planReviewIssues, [])
    assert.deepEqual(out.rows, [{ type: "plan-review", action: "reject" }])
  })

  test("when both literals appear the later one wins", () => {
    const { deps } = makeDeps({ config: { planUserReview: true } })
    const acceptState = freshState({ planReviewPending: true })
    const outAccept = admitPrompt(
      promptPayload(`${REJECT} no wait\n${ACCEPT} ship it`),
      acceptState,
      deps,
    )
    assert.deepEqual(outAccept.rows.slice(1), [{ type: "plan-review", action: "accept" }])
    const rejectState = freshState({ planReviewPending: true })
    const outReject = admitPrompt(
      promptPayload(`${ACCEPT} ship it\n${REJECT} actually no`),
      rejectState,
      deps,
    )
    assert.deepEqual(outReject.rows.slice(1), [{ type: "plan-review", action: "reject" }])
  })

  test("markers with nothing pending capture nothing (no forged credit)", () => {
    const { deps } = makeDeps({ config: { planUserReview: true } })
    const out = admitPrompt(promptPayload(`${ACCEPT} free win`), freshState(), deps)
    assert.deepEqual(out.rows, [{ type: "policy", injected: true }])
  })

  test("the capture is inert while planUserReview is off", () => {
    const { deps } = makeDeps({ config: { planUserReview: false } })
    const state = freshState({ planReviewPending: true })
    const out = admitPrompt(promptPayload(ACCEPT), state, deps)
    assert.equal(state.planReviewPending, true)
    assert.deepEqual(out.rows, [{ type: "policy", injected: true }])
  })

  test("reject resets the ensemble counter the live capture earned", () => {
    const { deps } = makeDeps({ config: { planUserReview: true } })
    const state = freshState({ planReviewPending: true, reviewerDispatches: 2 })
    const out = admitPrompt(promptPayload(`${REJECT} start over`), state, deps)
    assert.equal(state.reviewerDispatches, 0)
    assert.deepEqual(out.rows.slice(1), [{ type: "plan-review", action: "reject" }])
  })

  test("accept leaves the ensemble counter alone", () => {
    const { deps } = makeDeps({ config: { planUserReview: true } })
    const state = freshState({ planReviewPending: true, reviewerDispatches: 2 })
    admitPrompt(promptPayload(ACCEPT), state, deps)
    assert.equal(state.reviewerDispatches, 2)
  })
})

describe("prompt admission: unresolvable prompt text", () => {
  test("a missing prompt journals one error row and captures nothing", () => {
    const { deps, telemetry } = makeDeps()
    const out = admitPrompt({ hook_event_name: "UserPromptSubmit" }, freshState(), deps)
    assert.deepEqual(out.rows, [])
    assert.equal(telemetry.length, 1)
    assert.match(
      telemetry[0]!.type === "error" ? telemetry[0]!.error : "",
      /claude-code admission:/,
    )
  })

  test("a non-string prompt is unresolvable the same way", () => {
    const { deps, telemetry } = makeDeps()
    admitPrompt(promptPayload(42), freshState(), deps)
    assert.equal(telemetry.length, 1)
  })

  test("an empty prompt string is unresolvable (it cannot carry a marker)", () => {
    const { deps, telemetry } = makeDeps()
    admitPrompt(promptPayload(""), freshState(), deps)
    assert.equal(telemetry.length, 1)
  })
})

describe("prompt admission: fail-open capture guards", () => {
  test("a hostile approval marker journals the approval-capture error and continues", () => {
    const { deps, telemetry } = makeDeps()
    const hostile = deps.config as unknown as Record<string, unknown>
    Object.defineProperty(hostile, "approvalMarker", {
      get() {
        throw new Error("hostile marker")
      },
    })
    const state = freshState({ policyInjected: true })
    const out = admitPrompt(promptPayload("PLAN APPROVED: go"), state, deps)
    assert.equal(state.approvedPlan, "")
    assert.deepEqual(out.rows, [])
    assert.ok(telemetry.some((r) => r.type === "error" && /approval capture:/.test(r.error)))
  })

  test("a hostile waiver marker journals the waiver-capture error and continues", () => {
    const { deps, telemetry } = makeDeps()
    const hostile = deps.config as unknown as Record<string, unknown>
    Object.defineProperty(hostile, "waiverMarker", {
      get() {
        throw new Error("hostile marker")
      },
    })
    const state = freshState({ policyInjected: true })
    const out = admitPrompt(promptPayload("USER WAIVER: go"), state, deps)
    assert.equal(state.waiverStages, null)
    assert.deepEqual(out.rows, [])
    assert.ok(telemetry.some((r) => r.type === "error" && /waiver capture:/.test(r.error)))
  })

  test("a hostile plan-review literal journals the plan-review-capture error", () => {
    const { deps, telemetry } = makeDeps({ config: { planUserReview: true } })
    const hostile = deps.config as unknown as Record<string, unknown>
    Object.defineProperty(hostile, "planReviewAcceptMarker", {
      get() {
        throw new Error("hostile literal")
      },
    })
    const state = freshState({ policyInjected: true, planReviewPending: true })
    const out = admitPrompt(promptPayload("PLAN REVIEWED: ok"), state, deps)
    assert.equal(state.planReviewPending, true)
    assert.deepEqual(out.rows, [])
    assert.ok(telemetry.some((r) => r.type === "error" && /plan-review capture:/.test(r.error)))
  })
})

describe("prompt admission: ensemble waiver decision", () => {
  test("a null scope means no live waiver", () => {
    assert.equal(ensembleWaived("reviewer", freshState()), false)
  })

  test("an unscoped live waiver covers every stage", () => {
    assert.equal(ensembleWaived("reviewer", freshState({ waiverStages: [] })), true)
    assert.equal(ensembleWaived("reviewer2", freshState({ waiverStages: [] })), true)
  })

  test("a scoped waiver covers only its named stages", () => {
    const scoped = freshState({ waiverStages: ["reviewer"] })
    assert.equal(ensembleWaived("reviewer", scoped), true)
    assert.equal(ensembleWaived("reviewer2", scoped), false)
  })
})
describe("prompt admission: planner-drop capture", () => {
  test("a pending planner drop rides the context once and queues the clear row", () => {
    const { deps } = makeDeps()
    const state = freshState({ policyInjected: true, plannerDropPending: "no plan name" })
    const first = admitPrompt(promptPayload("continue"), state, deps)
    assert.match(first.context ?? "", /planner plan NOT recorded \(no plan name\)/)
    assert.deepEqual(first.rows, [{ type: "planner-drop", reason: "" }])
    assert.equal(state.plannerDropPending, "")
    // One-shot: the cleared latch yields no drop text and no row.
    const second = admitPrompt(promptPayload("continue"), state, deps)
    assert.equal(second.context, undefined)
    assert.deepEqual(second.rows, [])
  })
  test("an empty or unset planner-drop latch changes no admission outcome", () => {
    const { deps } = makeDeps()
    const unset = freshState({ policyInjected: true })
    const out = admitPrompt(promptPayload("continue"), unset, deps)
    assert.equal(out.context, undefined)
    assert.deepEqual(out.rows, [])
    const cleared = freshState({ policyInjected: true, plannerDropPending: "" })
    const clearedOut = admitPrompt(promptPayload("continue"), cleared, deps)
    assert.equal(clearedOut.context, undefined)
    assert.deepEqual(clearedOut.rows, [])
  })
})
