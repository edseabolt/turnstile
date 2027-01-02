/**
 * @fileoverview Tests for the Claude Code two-gate minimal profile: the
 * plan gate (deny/allow around a decomposed plan's approval, fail-open on
 * an unreadable plan store), the review gate (size-banded capture, transcript
 * fallback to the final assistant message, re-prompt on an unreadable child
 * surface, a stop surface that never blocks, marker classification into
 * credit and no-credit BLOCK rows), the transcript parser, and the CLI's
 * block-to-deny mapping.
 */

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Writable } from "node:stream"
import { after, describe, test } from "node:test"
import { BlockError } from "../../../src/gates/gates.ts"
import { createApprovalStore } from "../../../src/state/ledger.ts"
import {
  CC_CAPTURE_MAX_BYTES,
  boundVerdictApproval,
  capturePlannerPlan,
  finalAssistantMessage,
  planEchoTextForCandidates,
  planGate,
  plansPort,
  refireMarkerEffects,
  reviewGate,
  soleDecomposedPlan,
} from "../../../src/adapter/claude-code/profile.ts"
import type {
  CcApprovalStore,
  CcPlansPortDeps,
  PlanGateDeps,
  ReviewCapture,
  ReviewGateDeps,
} from "../../../src/adapter/claude-code/profile.ts"
import { createPlansScanCache, scanFromRows, specKeyOf } from "../../../src/gates/plans-store.ts"
import { recordDraftPlan, planText, type PlansStorePort } from "../../../src/gates/plans-store.ts"
import { CANONICAL_NO_DECOMPOSITION } from "../../../src/markers/markers.ts"
import { legacyProjectScope, projectScope } from "../../../src/journal/project-scope.mjs"
import type { OpenedDatabase } from "../../../src/journal/db.ts"
import type { HarnessEvent } from "../../../src/adapter/core.ts"
import { stageNamesOf } from "../../../src/adapter/claude-code/shim.ts"
import type { ShimTelemetryRow } from "../../../src/adapter/claude-code/shim.ts"
import type { EnforceDeps } from "../../../src/adapter/claude-code/enforce.ts"
import { flushPendingPlanIngestions } from "../../../src/adapter/claude-code/enforce.ts"
import { defaultConfig } from "../../../src/config/config.ts"
import { migrationMetaKey } from "../../../src/journal/migrate-prune.ts"
import { closeDatabase, openDatabase } from "../../../src/journal/db.ts"
import type { JournalStore } from "../../../src/journal/store.ts"
import { openWritableConfigStore, writeUserConfigRow } from "../../../src/journal/config-store.ts"
import {
  resolveCcConfig,
  resolveCcConfigDetailed,
  runCliLive,
} from "../../../claude-code/bin/turnstile-hook.ts"

const tempDirs: string[] = []
const openDbs: OpenedDatabase[] = []
after(() => {
  for (const db of openDbs) closeDatabase(db)
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

/** Builds a temp directory cleaned up after the suite. */
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "turnstile-cc-profile-"))
  tempDirs.push(dir)
  return dir
}
/** Registers a fixture's database handle for after-suite cleanup. */
function track(fx: PlansFixture): PlansFixture {
  openDbs.push(fx.db)
  return fx
}

/** One DB-backed plan-store fixture: a temp database and a project dir. */
interface PlansFixture {
  port: PlansStorePort
  projectDir: string
  db: OpenedDatabase
}
/** Creates a plan-store fixture holding one plan with the given body. */
function makePlansStore(planBody: string, name = "plan-a.md"): PlansFixture {
  const dir = makeTempDir()
  const db = openDatabase(join(dir, "turnstile.db"), { busyTimeoutMs: 50 })
  const port: PlansStorePort = { harness: "test", store: db.store, journal: () => {} }
  recordDraftPlan(port, dir, name, planBody)
  return { port, projectDir: dir, db }
}
/**
 * Creates a plan-store fixture whose project directory is a symlink to its
 * own scratch dir, so the canonical and legacy scope tokens are distinct on
 * every platform (a plain temp dir carries two tokens only where the temp
 * path itself is a symlink alias, as on macOS).
 * @param planBody The plan file body to record as a draft.
 * @param name The plan file name to record.
 * @returns The fixture, with the symlinked path as its project dir.
 */
function makeSymlinkedPlansStore(planBody: string, name = "plan-a.md"): PlansFixture {
  const dir = makeTempDir()
  const link = join(dir, "project")
  symlinkSync(dir, link)
  const db = openDatabase(join(dir, "turnstile.db"), { busyTimeoutMs: 50 })
  const port: PlansStorePort = { harness: "test", store: db.store, journal: () => {} }
  recordDraftPlan(port, link, name, planBody)
  return { port, projectDir: link, db }
}

/**
 * Creates a plan-store fixture with no plan rows (the empty-store arm).
 */
function makeEmptyPlansStore(): PlansFixture {
  const dir = makeTempDir()
  const db = openDatabase(join(dir, "turnstile.db"), { busyTimeoutMs: 50 })
  const port: PlansStorePort = { harness: "test", store: db.store, journal: () => {} }
  return { port, projectDir: dir, db }
}

/** Creates a plan-store fixture holding one decomposed plan per given name. */
function makeMultiDecompStore(...names: string[]): PlansFixture {
  const dir = makeTempDir()
  const db = openDatabase(join(dir, "turnstile.db"), { busyTimeoutMs: 50 })
  const port: PlansStorePort = { harness: "test", store: db.store, journal: () => {} }
  // Distinct bodies: the row key is the content hash, so identical
  // plans would collapse onto one row.
  for (const name of names) recordDraftPlan(port, dir, name, `## Decomposition\n\n- ${name}\n`)
  return { port, projectDir: dir, db }
}
/**
 * A fixture holding one marker-less garbage row (e.g. a doc mention ingested
 * as a plan row) plus one decomposed plan.
 */
function makeGarbagePlusOneStore(garbage: string, plan: string): PlansFixture {
  const dir = makeTempDir()
  const db = openDatabase(join(dir, "turnstile.db"), { busyTimeoutMs: 50 })
  const port: PlansStorePort = { harness: "test", store: db.store, journal: () => {} }
  recordDraftPlan(port, dir, garbage, "Follow the repo conventions and keep PRs small.\n")
  recordDraftPlan(port, dir, plan, `## Decomposition\n\n- ${plan}\n`)
  return { port, projectDir: dir, db }
}

/** A fixture whose plan-store reads always fail (the unreadable-store arm). */
function makeBrokenStore(): PlansFixture {
  const dir = makeTempDir()
  const db = openDatabase(join(dir, "turnstile.db"), { busyTimeoutMs: 50 })
  const port: PlansStorePort = {
    harness: "test",
    store: {
      approvalsForProject: () => {
        throw new Error("boom")
      },
    } as never,
    journal: () => {},
  }
  return { port, projectDir: dir, db }
}

/** A dispatch event for the given tool name (before phase). */
function dispatchEvent(toolName: string): HarnessEvent {
  return { kind: "tool", phase: "before", toolName, toolOutputFidelity: "absent", payload: {} }
}

/** A fake durable-approval port answering from a name→state map. */
function fakeApprovals(
  states: Record<string, string> = {},
): CcApprovalStore & { probes: Array<{ name: string; opts: { rekey?: boolean } | undefined }> } {
  const probes: Array<{ name: string; opts: { rekey?: boolean } | undefined }> = []
  return {
    planApprovalState: (name, _key, _wholeKey, _projectDir, _sessionID, opts) => {
      probes.push({ name, opts })
      return (states[name] ?? "absent") as never
    },
    recordPlanApprovalDurable: () => {},
    probes,
  }
}

/** Plan-gate deps with no approval recorded, dispatching the executor. */
function planDeps(
  fx: PlansFixture,
  approvedPlan = "",
  targetAgent = "executor",
  hasPlanVerdict = false,
  prompt = "",
  unboundApproval = false,
): PlanGateDeps & { queued: { name: string; body: string }[] } {
  const queued: { name: string; body: string }[] = []
  return {
    plans: createPlansScanCache(fx.port),
    approvedPlan,
    approvedPlanKey: "",
    projectDir: fx.projectDir,
    approvals: fakeApprovals(),
    unboundApproval,
    targetAgent,
    hasPlanVerdict,
    prompt,
    store: fx.db.store,
    journalTelemetry: () => {},
    queueIngestion: (target) => {
      queued.push(target)
    },
    queued,
  }
}

/** Review-gate deps recording credits and BLOCK verdict rows. */
function reviewDeps(overrides: Partial<ReviewGateDeps> = {}): ReviewGateDeps & {
  credits: Array<{ kind: string; marker: string }>
  blocks: string[]
  rows: ShimTelemetryRow[]
} {
  const state = {
    credits: [] as Array<{ kind: string; marker: string }>,
    blocks: [] as string[],
    rows: [] as ShimTelemetryRow[],
  }
  return {
    get credits(): Array<{ kind: string; marker: string }> {
      return state.credits
    },
    get blocks(): string[] {
      return state.blocks
    },
    get rows(): ShimTelemetryRow[] {
      return state.rows
    },
    readFinalAssistantMessage: () => null,
    transcriptStat: () => ({ size: 10, mtimeMs: 1 }),
    recordCredit(kind, marker) {
      state.credits.push({ kind, marker })
    },
    recordBlockVerdict(marker) {
      state.blocks.push(marker)
    },
    journalTelemetry(row) {
      state.rows.push(row)
    },
    ...overrides,
  }
}

const GATE_PASS = "GATE: PASS tests=3 passed=3 failed=0"
const VERDICT_APPROVE = "VERDICT: APPROVE crit=0 high=0 med=0 low=0"
const VERDICT_BLOCK = "VERDICT: BLOCK crit=1 high=0 med=0 low=0"

describe("plan gate", () => {
  test("denies an Agent dispatch while a decomposed plan lacks approval", () => {
    const fx = track(makePlansStore("# Plan\n\n## Decomposition\n\n- chunk-1\n"))
    const verdict = planGate(dispatchEvent("Agent"), planDeps(fx))
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") {
      assert.match(verdict.message, /^BLOCKED by turnstile: no plan approval/)
      assert.equal(verdict.gate, "plan-gate")
    }
  })

  test("denies a Task dispatch the same way", () => {
    const fx = track(makePlansStore("## Decomposition\n"))
    const verdict = planGate(dispatchEvent("Task"), planDeps(fx))
    assert.equal(verdict.action, "block")
  })

  test("allows the dispatch when the approved plan exists in the scan", () => {
    const fx = track(makePlansStore("## Decomposition\n"))
    const verdict = planGate(dispatchEvent("Agent"), planDeps(fx, "plan-a.md"))
    assert.deepEqual(verdict, { action: "allow" })
  })

  test("a credited verdict greens the gate with multiple decomposed plans", () => {
    const fx = track(makeMultiDecompStore("a.md", "b.md"))
    const deps = { ...planDeps(fx), hasPlanVerdict: true }
    assert.deepEqual(planGate(dispatchEvent("Agent"), deps), { action: "allow" })
  })

  test("a dispatch prompt naming the approved decomposed plan greens the gate", () => {
    const fx = track(makeMultiDecompStore("a.md", "b.md"))
    const deps = { ...planDeps(fx, "a.md"), prompt: "implement a.md" }
    assert.deepEqual(planGate(dispatchEvent("Agent"), deps), { action: "allow" })
  })

  test("a dispatch prompt naming an unapproved decomposed plan stays red", () => {
    const fx = track(makeMultiDecompStore("a.md", "b.md"))
    const deps = { ...planDeps(fx, "a.md"), prompt: "implement b.md" }
    assert.equal(planGate(dispatchEvent("Agent"), deps).action, "block")
  })

  test("a dispatch prompt naming two decomposed plans falls back to strict", () => {
    const fx = track(makeMultiDecompStore("a.md", "b.md"))
    const deps = { ...planDeps(fx), prompt: "see a.md and b.md" }
    assert.equal(planGate(dispatchEvent("Agent"), deps).action, "block")
  })

  test("blocks when the store holds only a plan without a Decomposition block", () => {
    const fx = track(makePlansStore("# Plan\n\nNo decomposition here.\n"))
    const verdict = planGate(dispatchEvent("Agent"), planDeps(fx))
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") assert.equal(verdict.gate, "plan-gate")
  })

  test("allows when the plan store is empty", () => {
    const fx = track(makeEmptyPlansStore())
    assert.deepEqual(planGate(dispatchEvent("Agent"), planDeps(fx)), { action: "allow" })
  })

  test("blocks a below-trigger canonical no-decomposition plan without approval", () => {
    const fx = track(makePlansStore(`# Plan\n\n${CANONICAL_NO_DECOMPOSITION}\n`))
    const verdict = planGate(dispatchEvent("Agent"), planDeps(fx))
    assert.equal(verdict.action, "block")
  })

  test("an unbound credited verdict greens a below-trigger-only store", () => {
    const fx = track(makePlansStore(`# Plan\n\n${CANONICAL_NO_DECOMPOSITION}\n`))
    const deps = { ...planDeps(fx), hasPlanVerdict: true }
    assert.deepEqual(planGate(dispatchEvent("Agent"), deps), { action: "allow" })
  })

  test("a human approval naming the below-trigger plan greens the gate", () => {
    const fx = track(makePlansStore(`# Plan\n\n${CANONICAL_NO_DECOMPOSITION}\n`))
    const deps = planDeps(fx, "plan-a.md")
    assert.deepEqual(planGate(dispatchEvent("Agent"), deps), { action: "allow" })
  })

  test("the admission-time echo queues the decided plan before the pending block", () => {
    const fx = track(makePlansStore("## Decomposition\n"))
    const prompt = "review it\n```md\n# Fix x\n\n## Decomposition\n\n- chunk-1\n```\n"
    const deps = { ...planDeps(fx, "", "plan-reviewer", false, prompt), planReviewPending: true }
    assert.equal(planGate(dispatchEvent("Task"), deps).action, "block")
    assert.deepEqual(deps.queued, [
      { name: "fix-x.md", body: "# Fix x\n\n## Decomposition\n\n- chunk-1\n" },
    ])
    assert.equal(
      fx.port.store
        .approvalsForProject("claude-code", projectScope(fx.projectDir))
        .find((r) => r.name === "fix-x.md"),
      undefined,
      "the gate queues the row; the caller's flush writes it",
    )
  })

  test("a hostile plan store fails the echo open and the pending block still fires", () => {
    const fx = track(makePlansStore("## Decomposition\n"))
    const prompt = "review it\n```md\n# Fix z\n\n## Decomposition\n\n- chunk-1\n```\n"
    const rows: ShimTelemetryRow[] = []
    // A deps whose storage port cannot even be read: the echo's port bind
    // throws, the echo journals and falls through, and the deliberate
    // pause block still fires (the outer catch must never turn it into an
    // allow).
    const deps: PlanGateDeps = {
      ...planDeps(fx, "", "plan-reviewer", false, prompt),
      planReviewPending: true,
      journalTelemetry: (r) => rows.push(r),
      get store(): JournalStore {
        throw new Error("hostile store")
      },
    }
    assert.equal(planGate(dispatchEvent("Task"), deps).action, "block")
    assert.ok(
      rows.some((r) => r.type === "error" && String(r.error).startsWith("claude-code plan echo: ")),
      "the echo fault is journaled",
    )
  })

  test("a hostile telemetry seam fails the echo open and the pending block still fires", () => {
    const fx = track(makePlansStore("## Decomposition\n"))
    const prompt = "review it\n```md\n# Fix w\n\n## Decomposition\n\n- chunk-1\n```\n"
    const deps: PlanGateDeps = {
      ...planDeps(fx, "", "plan-reviewer", false, prompt),
      planReviewPending: true,
      journalTelemetry: () => {
        throw new Error("hostile seam")
      },
    }
    assert.equal(planGate(dispatchEvent("Task"), deps).action, "block")
  })

  test("the admission-time echo queues a plan-reviewer prompt that is not blocked", () => {
    const fx = track(makePlansStore("## Decomposition\n"))
    const prompt = "review it\n```md\n# Fix y\n\n## Decomposition\n\n- chunk-1\n```\n"
    const deps = planDeps(fx, "", "plan-reviewer", false, prompt)
    assert.deepEqual(planGate(dispatchEvent("Task"), deps), {
      action: "allow",
    })
    assert.equal(deps.queued.length, 1)
    assert.equal(deps.queued[0]!.name, "fix-y.md")
  })

  test("a plan-reviewer dispatch whose embedded plan matches no stored row blocks", () => {
    const fx = track(makePlansStore("## Decomposition\n\n- unrelated\n"))
    // The embedded fence carries the marker in prose behind a degenerate H1
    // (a heading that slugs to no name): no row name resolves, so the echo
    // queues nothing, and the attribution guard sees embedded content no
    // row holds.
    const prompt = "review this\n```md\n# ---\n\nthe plan carries ## Decomposition section\n```\n"
    const deps = planDeps(fx, "", "plan-reviewer", false, prompt)
    const verdict = planGate(dispatchEvent("Task"), deps)
    assert.equal(verdict.action, "block")
    assert.deepEqual(deps.queued, [], "nothing queues: no row name resolved")
    if (verdict.action === "block") {
      assert.match(verdict.message, /no plan row reached the/)
      assert.equal(verdict.gate, "plan-gate")
    }
  })

  test("the embedded-plan block skips when a stored row holds the content", () => {
    // The embedded fence carries the marker in prose behind a degenerate H1
    // (so the echo resolves no target) and the stored row holds the same
    // body: the attribution guard's content match admits the dispatch.
    const body = "# ---\n\nthe plan carries ## Decomposition section\n"
    const fx = track(makePlansStore(body))
    const prompt = `review this\n\`\`\`md\n${body}\`\`\`\n`
    assert.deepEqual(
      planGate(dispatchEvent("Task"), planDeps(fx, "", "plan-reviewer", false, prompt)),
      {
        action: "allow",
      },
    )
  })

  test("the attribution guard decides before the pending pause", () => {
    const fx = track(makePlansStore("## Decomposition\n\n- unrelated\n"))
    const prompt = "review this\n```md\n# ---\n\nthe plan carries ## Decomposition section\n```\n"
    // Both blocks are armed: the presence message wins because the guard
    // runs before the pause check (fail-toward-strict ordering).
    const deps = {
      ...planDeps(fx, "", "plan-reviewer", false, prompt),
      planReviewPending: true,
    }
    const verdict = planGate(dispatchEvent("Task"), deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") {
      assert.match(verdict.message, /no plan row reached the/)
      assert.doesNotMatch(verdict.message, /user plan review is enabled/)
    }
  })

  test("a plan-store scan fault inside the attribution check journals and falls through", () => {
    const fx = track(makePlansStore("## Decomposition\n"))
    const rows: ShimTelemetryRow[] = []
    // The scan read throws inside the guard: the non-BlockError arm
    // journals and falls through, so the fault cannot skip the pause check
    // below (and cannot turn the pause into an allow through the outer
    // catch).
    const deps: PlanGateDeps = {
      ...planDeps(
        fx,
        "",
        "plan-reviewer",
        false,
        "review this\n```md\n# ---\n\nthe plan carries ## Decomposition section\n```\n",
      ),
      get plans(): ReturnType<typeof createPlansScanCache> {
        throw new Error("hostile scan")
      },
      journalTelemetry: (r) => rows.push(r),
    }
    assert.equal(planGate(dispatchEvent("Task"), deps).action, "allow")
    assert.ok(
      rows.some(
        (r) => r.type === "error" && String(r.error).startsWith("claude-code plan attribution: "),
      ),
      "the scan fault is journaled under the attribution stage",
    )
  })

  test("a scan fault with a hostile telemetry seam falls through silently", () => {
    const fx = track(makePlansStore("## Decomposition\n"))
    // The scan read throws inside the guard and the telemetry seam throws
    // on the fault row too: the guard's journal arm swallows the seam fault
    // (nowhere safer to report) and the dispatch still proceeds.
    const deps: PlanGateDeps = {
      ...planDeps(
        fx,
        "",
        "plan-reviewer",
        false,
        "review this\n```md\n# ---\n\nthe plan carries ## Decomposition section\n```\n",
      ),
      get plans(): ReturnType<typeof createPlansScanCache> {
        throw new Error("hostile scan")
      },
      journalTelemetry: () => {
        throw new Error("hostile seam")
      },
    }
    assert.equal(planGate(dispatchEvent("Task"), deps).action, "allow")
  })

  test("allows a plan-reviewer dispatch while the gate is red (executor-scoped)", () => {
    const fx = track(makePlansStore("## Decomposition\n"))
    const verdict = planGate(dispatchEvent("Task"), planDeps(fx, "", "plan-reviewer"))
    assert.deepEqual(verdict, { action: "allow" })
  })

  test("allows a dispatch with no named target agent", () => {
    const fx = track(makePlansStore("## Decomposition\n"))
    assert.deepEqual(planGate(dispatchEvent("Task"), planDeps(fx, "", "")), {
      action: "allow",
    })
  })

  test("allows non-dispatch tools and after-phase events", () => {
    const fx = track(makePlansStore("## Decomposition\n"))
    assert.deepEqual(planGate(dispatchEvent("Bash"), planDeps(fx)), { action: "allow" })
    const after: HarnessEvent = {
      kind: "tool",
      phase: "after",
      toolName: "Agent",
      toolOutputFidelity: "full",
      payload: {},
    }
    assert.deepEqual(planGate(after, planDeps(fx)), { action: "allow" })
  })

  test("fails open with a journaled error row when the plan store is unreadable", () => {
    const deps = planDeps(makeBrokenStore())
    const rows: ShimTelemetryRow[] = []
    const depsWithRows = { ...deps, journalTelemetry: (row: ShimTelemetryRow) => rows.push(row) }
    assert.deepEqual(planGate(dispatchEvent("Agent"), depsWithRows), { action: "allow" })
    assert.equal(rows.length, 1)
    assert.match(rows[0]!.type === "error" ? rows[0]!.error : "", /^claude-code plan gate:/)
  })

  test("the block message names the binding requirement after an unbound approval", () => {
    const fx = track(makePlansStore("## Decomposition\n"))
    const verdict = planGate(dispatchEvent("Agent"), planDeps(fx, "", "executor", false, "", true))
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") {
      assert.match(verdict.message, /bound to nothing/)
      assert.match(verdict.message, /PLAN APPROVED: <plan-name>\.md/)
    }
  })

  test("the block message is unchanged without an unbound approval", () => {
    const fx = track(makePlansStore("## Decomposition\n"))
    const verdict = planGate(dispatchEvent("Agent"), planDeps(fx))
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") assert.doesNotMatch(verdict.message, /bound to nothing/)
  })

  test("a stale bound credit blocks the executor with the stale message", () => {
    const fx = track(makePlansStore("## Decomposition\n"))
    const deps = {
      ...planDeps(fx, "plan-a.md", "executor", true),
      approvedPlanKey: "stale-key-hash",
      approvals: fakeApprovals(),
    }
    const verdict = planGate(dispatchEvent("Agent"), deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") {
      assert.equal(verdict.gate, "plan-gate")
      assert.match(verdict.message, /no longer matches its approved content/)
    }
  })

  test("a fresh bound credit greens the executor", () => {
    const fx = track(makePlansStore("## Decomposition\n"))
    const deps = {
      ...planDeps(fx, "plan-a.md", "executor", true),
      approvedPlanKey: keyOf(fx, "plan-a.md"),
    }
    assert.deepEqual(planGate(dispatchEvent("Agent"), deps), { action: "allow" })
  })

  test("a live durable record greens a prompt-named plan without session credit", () => {
    const fx = track(makeMultiDecompStore("a.md", "b.md"))
    const deps = {
      ...planDeps(fx),
      prompt: "implement b.md",
      approvals: fakeApprovals({ "b.md": "live" }),
    }
    assert.deepEqual(planGate(dispatchEvent("Agent"), deps), { action: "allow" })
  })

  test("a durable approval record greens a prompt-named below-trigger plan", () => {
    // The store holds only a below-trigger plan; a durable approval record
    // naming it (the shape a prior session's flush left) must re-green the
    // restarted session's executor dispatch when the dispatch names the
    // plan, the same ladder a decomposed plan walks.
    const body = `# Plan\n\n${CANONICAL_NO_DECOMPOSITION}\n`
    const fx = track(makePlansStore(body))
    fx.db.store.upsertApproval({
      harness: "test",
      project: projectScope(fx.projectDir),
      key: specKeyOf(body),
      name: "plan-a.md",
      scheme: "spec",
      updatedAt: "2026-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      plan: null,
      provenance: null,
      names: [],
    })
    const approvals = createApprovalStore({
      journaler: { journal: () => {}, store: fx.db.store, harness: "test" },
      approvedPlans: new Map(),
    })
    const deps = { ...planDeps(fx), prompt: "implement plan-a.md", approvals }
    assert.deepEqual(planGate(dispatchEvent("Agent"), deps), { action: "allow" })
  })

  test("an absent durable record leaves the prompt-named plan red without approval", () => {
    const fx = track(makeMultiDecompStore("a.md", "b.md"))
    const approvals = fakeApprovals()
    const deps = { ...planDeps(fx), prompt: "implement b.md", approvals }
    assert.equal(planGate(dispatchEvent("Agent"), deps).action, "block")
    // The probe ran read-only against the prompt-named plan: the rekey opt
    // is off, so no write can nest inside the cycle's write unit.
    assert.deepEqual(approvals.probes, [{ name: "b.md", opts: { rekey: false } }])
  })

  test("a sidecar-migrated approval under the legacy scope greens the prompt-named plan", () => {
    // The record sits under the project's pre-canonicalization scope token
    // (the lexical resolve, no realpath), the shape a sidecar migration or a
    // pre-upgrade database holds: the probe's scope fallback must bind it
    // read-only (the rekey opt is off inside the hook cycle's write unit).
    const fx = track(makeSymlinkedPlansStore("## Decomposition\n"))
    const key = specKeyOf("## Decomposition\n")
    const legacy = legacyProjectScope(fx.projectDir)
    fx.db.store.upsertApproval({
      harness: "test",
      project: legacy,
      key,
      name: "plan-a.md",
      scheme: "spec",
      updatedAt: "2026-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      plan: null,
      provenance: null,
      names: [],
    })
    const approvals = createApprovalStore({
      journaler: { journal: () => {}, store: fx.db.store, harness: "test" },
      approvedPlans: new Map(),
    })
    const deps = { ...planDeps(fx), prompt: "implement plan-a.md", approvals }
    assert.deepEqual(planGate(dispatchEvent("Agent"), deps), { action: "allow" })
    assert.equal(
      fx.db.store.getApproval("test", legacy, key)?.scheme,
      "spec",
      "the probe wrote nothing: the row stayed under the legacy scope",
    )
    assert.equal(
      fx.db.store.getApproval("test", projectScope(fx.projectDir), key)?.scheme,
      "draft",
      "the canonical side still holds only the recorded draft",
    )
  })

  test("a prompt naming a stale approved plan stays red", () => {
    const fx = track(makePlansStore("## Decomposition\n"))
    const deps = {
      ...planDeps(fx, "plan-a.md"),
      prompt: "implement plan-a.md",
      approvedPlanKey: "stale-key-hash",
      approvals: fakeApprovals(),
    }
    assert.equal(planGate(dispatchEvent("Agent"), deps).action, "block")
  })

  test("a mention-less dispatch with a stale approved plan stays red", () => {
    const fx = track(makePlansStore("## Decomposition\n"))
    const deps = {
      ...planDeps(fx, "plan-a.md"),
      approvedPlanKey: "stale-key-hash",
      approvals: fakeApprovals(),
    }
    assert.equal(planGate(dispatchEvent("Agent"), deps).action, "block")
  })

  test("boundVerdictApproval resolves the unique candidate, else the sole plan, else null", () => {
    const two = track(makeMultiDecompStore("a.md", "b.md"))
    const one = track(makeMultiDecompStore("plan-a.md"))
    const twoScan = createPlansScanCache(two.port).get(two.projectDir)
    const oneScan = createPlansScanCache(one.port).get(one.projectDir)
    assert.deepEqual(boundVerdictApproval(["b.md"], twoScan), {
      name: "b.md",
      key: twoScan.fileKeys.get("b.md"),
      provenance: "reviewer",
      rule: "candidates",
    })
    assert.equal(boundVerdictApproval(["a.md", "b.md"], twoScan), null)
    assert.deepEqual(boundVerdictApproval([], oneScan)?.name, "plan-a.md")
    assert.equal(boundVerdictApproval([], twoScan), null)
    assert.equal(boundVerdictApproval([], scanFromRows([])), null)
  })

  test("boundVerdictApproval's candidates rule skips a marker-less row and falls to sole-decomposed", () => {
    // Store: garbage "notes.md" (no marker) + decomposed "plan-a.md".
    const fx = track(makeGarbagePlusOneStore("notes.md", "plan-a.md"))
    const scan = createPlansScanCache(fx.port).get(fx.projectDir)
    // The candidates arm cannot bind the marker-less row, so the sole
    // decomposed plan binds instead.
    assert.deepEqual(boundVerdictApproval(["notes.md"], scan), {
      name: "plan-a.md",
      key: scan.fileKeys.get("plan-a.md"),
      provenance: "reviewer",
      rule: "sole-decomposed",
    })
  })

  test("soleDecomposedPlan yields the empty name for an empty scan", () => {
    assert.equal(soleDecomposedPlan(scanFromRows([])), "")
  })

  test("boundVerdictApproval binds a unique issue-number match first", () => {
    const fx = track(makeMultiDecompStore("issue-545-work.md", "other.md"))
    const scan = createPlansScanCache(fx.port).get(fx.projectDir)
    // The unique issue match binds even over an explicit unrelated mention.
    assert.deepEqual(boundVerdictApproval(["other.md"], scan, ["545"]), {
      name: "issue-545-work.md",
      key: scan.fileKeys.get("issue-545-work.md"),
      provenance: "reviewer",
      rule: "issue",
    })
  })

  test("boundVerdictApproval falls through an ambiguous or missing issue match", () => {
    const two = track(makeMultiDecompStore("issue-545-a.md", "issue-545-b.md", "named.md"))
    const twoScan = createPlansScanCache(two.port).get(two.projectDir)
    // Two filenames carry 545: ambiguous, falls through to the candidates.
    assert.deepEqual(boundVerdictApproval(["named.md"], twoScan, ["545"]), {
      name: "named.md",
      key: twoScan.fileKeys.get("named.md"),
      provenance: "reviewer",
      rule: "candidates",
    })
    // No filename carries the issue: falls through, and with no candidates
    // and two decomposed plans, nothing binds.
    const miss = track(makeMultiDecompStore("a.md", "b.md"))
    const missScan = createPlansScanCache(miss.port).get(miss.projectDir)
    assert.equal(boundVerdictApproval([], missScan, ["999"]), null)
  })

  test("the plan-store port forwards telemetry rows to the deps' sink", () => {
    const rows: ShimTelemetryRow[] = []
    const port = plansPort({
      store: {} as never,
      journalTelemetry: (row) => rows.push(row),
    })
    assert.equal(port.harness, "claude-code")
    const row = { type: "error", error: "plans store unreadable" } as never
    port.journal(row)
    assert.deepEqual(rows, [row])
  })
})

/** The spec-region content key the plan store computed for a plan. */
function keyOf(fx: PlansFixture, name: string): string {
  return createPlansScanCache(fx.port).get(fx.projectDir).fileKeys.get(name)!
}

describe("review gate capture sizing", () => {
  test("a single message within the band earns credit directly", () => {
    const deps = reviewDeps()
    const capture: ReviewCapture = { output: `done\n${GATE_PASS}` }
    assert.deepEqual(reviewGate(capture, deps), { action: "allow" })
    assert.deepEqual(deps.credits, [{ kind: "gate", marker: GATE_PASS }])
    assert.deepEqual(deps.blocks, [])
  })

  test("a verdict APPROVE earns verdict credit", () => {
    const deps = reviewDeps()
    const capture: ReviewCapture = { output: `findings...\n${VERDICT_APPROVE}` }
    assert.deepEqual(reviewGate(capture, deps), { action: "allow" })
    assert.deepEqual(deps.credits, [{ kind: "verdict", marker: VERDICT_APPROVE }])
  })

  test("a decorated gate capture credits the canonical marker", () => {
    // docstring: the re-prompt shows the marker wrapped in backticks, so a
    // captured match text carries the decoration prefix the marker regexes
    // tolerate; the finding canonicalizes it, and the recorded credit row
    // carries the canonical line.
    const deps = reviewDeps()
    const capture: ReviewCapture = { output: `done\n\`${GATE_PASS}\`` }
    assert.deepEqual(reviewGate(capture, deps), { action: "allow" })
    assert.deepEqual(deps.credits, [{ kind: "gate", marker: GATE_PASS }])
  })

  test("a decorated VERDICT: BLOCK records the canonical block marker", () => {
    // docstring: the same canonicalization applies to the no-credit verdict
    // row, so the recorded block marker is decoration-free and the stop
    // relay's normalize-on-both-sides comparison still matches it.
    const deps = reviewDeps()
    const marker = "VERDICT: BLOCK crit=0 high=1 med=1 low=1"
    assert.deepEqual(reviewGate({ output: `> ${marker}` }, deps), { action: "allow" })
    assert.deepEqual(deps.blocks, [marker])
    assert.deepEqual(deps.credits, [])
  })

  test("a plan-quoted APPROVE after a genuine BLOCK earns no credit when the plan echo is set", () => {
    // docstring: the transcript quotes the plan's canonical example after a
    // genuine BLOCK; the echo suppression strips the plan-quoted line (it
    // has an adjacent non-blank plan line), so the BLOCK stands and no
    // approval credit is recorded.
    const plan = `# Plan\n\nExample:\n${VERDICT_APPROVE}\n`
    const deps = reviewDeps({ planEchoText: plan })
    const capture: ReviewCapture = {
      output: `${VERDICT_BLOCK}\nExample:\n${VERDICT_APPROVE}`,
    }
    assert.deepEqual(reviewGate(capture, deps), { action: "allow" })
    assert.deepEqual(deps.credits, [])
    assert.deepEqual(deps.blocks, [VERDICT_BLOCK])
  })

  test("a genuine APPROVE with a plan echo set still earns credit", () => {
    // docstring: the verdict is absent from the plan content, so the
    // sanitizer keeps it and the approval credits exactly as without an
    // echo.
    const plan = `# Plan\n\nno markers here\n`
    const deps = reviewDeps({ planEchoText: plan })
    const capture: ReviewCapture = { output: `analysis\n\n${VERDICT_APPROVE}` }
    assert.deepEqual(reviewGate(capture, deps), { action: "allow" })
    assert.deepEqual(deps.credits, [{ kind: "verdict", marker: VERDICT_APPROVE }])
  })

  test("an absent plan echo dep strips nothing", () => {
    // docstring: without the echo text the parse reads the raw transcript,
    // so a plan-quoted APPROVE (no adjacency knowledge) still credits; the
    // absent dep is the no-op branch.
    const deps = reviewDeps()
    const capture: ReviewCapture = { output: `Example:\n${VERDICT_APPROVE}` }
    assert.deepEqual(reviewGate(capture, deps), { action: "allow" })
    assert.deepEqual(deps.credits, [{ kind: "verdict", marker: VERDICT_APPROVE }])
  })

  test("the echo text derives from the round's replayed candidates", () => {
    // docstring: the review-time reader resolves the named plan's body from
    // the plan store through the shared scan reader, so the suppression
    // input is the stored row's content, not a session-cached echo.
    const plan = `# Plan\n\nExample:\n${VERDICT_APPROVE}\n`
    const fx = track(makePlansStore(plan, "round.md"))
    const rows: ShimTelemetryRow[] = []
    // The row must ride the Claude Code harness: the review-time reader
    // scans through the profile's own port, whose harness filter hides
    // rows recorded under another harness.
    recordDraftPlan(
      plansPort({ store: fx.db.store, journalTelemetry: () => {} }),
      fx.projectDir,
      "round.md",
      plan,
    )
    const echo = planEchoTextForCandidates(
      { store: fx.db.store, journalTelemetry: (r) => rows.push(r) },
      fx.projectDir,
      ["round.md", "round.md"],
    )
    assert.equal(echo, plan)
    assert.deepEqual(rows, [])
  })

  test("an unreadable plan store fails the echo read open and journals", () => {
    // docstring: a scan fault yields "" (nothing to strip, the parse reads
    // the raw transcript) and journals one error row; a telemetry seam that
    // throws on the fault row itself stays silent (nowhere safer to report).
    const rows: ShimTelemetryRow[] = []
    const deps: CcPlansPortDeps = {
      journalTelemetry: (r) => rows.push(r),
      get store(): JournalStore {
        throw new Error("hostile store")
      },
    }
    assert.equal(planEchoTextForCandidates(deps, "/p", ["plan.md"]), "")
    assert.ok(
      rows.some((r) => r.type === "error" && String(r.error).startsWith("claude-code plan echo: ")),
      "the echo fault is journaled",
    )
    // A telemetry seam that throws on the fault row too: the loss stays
    // silent (nowhere safer to report) and the read still yields "".
    const silent: CcPlansPortDeps = {
      journalTelemetry: () => {},
      get store(): JournalStore {
        throw new Error("hostile store")
      },
    }
    assert.equal(planEchoTextForCandidates(silent, "/p", []), "")
  })

  test("an oversized single message falls back to the final assistant message", () => {
    const big = "x".repeat(CC_CAPTURE_MAX_BYTES + 1)
    const deps = reviewDeps({
      readFinalAssistantMessage: (path) => (path === "/t.jsonl" ? `tail\n${GATE_PASS}` : null),
    })
    const capture: ReviewCapture = { output: big, transcriptPath: "/t.jsonl" }
    assert.deepEqual(reviewGate(capture, deps), { action: "allow" })
    assert.deepEqual(deps.credits, [{ kind: "gate", marker: GATE_PASS }])
  })

  test("a multi-message output falls back to the final assistant message", () => {
    const deps = reviewDeps({
      readFinalAssistantMessage: () => VERDICT_APPROVE,
    })
    const capture: ReviewCapture = {
      output: [`earlier\n${GATE_PASS}`, "later without marker"],
      transcriptPath: "/t.jsonl",
    }
    assert.deepEqual(reviewGate(capture, deps), { action: "allow" })
    // The earlier message's marker must never be credited: only the final
    // assistant message from the transcript is parsed.
    assert.deepEqual(deps.credits, [{ kind: "verdict", marker: VERDICT_APPROVE }])
  })

  test("a failed transcript read journals and re-prompts", () => {
    const deps = reviewDeps({
      readFinalAssistantMessage: () => {
        throw new Error("disk gone")
      },
    })
    const capture: ReviewCapture = {
      output: "x".repeat(CC_CAPTURE_MAX_BYTES + 1),
      transcriptPath: "/t.jsonl",
    }
    const verdict = reviewGate(capture, deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") assert.match(verdict.message, /Emit the required marker/)
    // The fallback decision journals first, then the failed read.
    assert.equal(deps.rows.length, 2)
    assert.equal(deps.rows[0]!.type, "capture-fallback")
    assert.match(
      deps.rows[1]!.type === "error" ? deps.rows[1]!.error : "",
      /transcript read failed/,
    )
  })

  test("a final-message channel rescues a capture whose transcript yields nothing", () => {
    const deps = reviewDeps({ readFinalAssistantMessage: () => null })
    const capture: ReviewCapture = { transcriptPath: "/t.jsonl", finalMessage: GATE_PASS }
    assert.deepEqual(reviewGate(capture, deps), { action: "allow" })
    assert.deepEqual(deps.credits, [{ kind: "gate", marker: GATE_PASS }])
  })

  test("a throwing transcript read still falls through to the final-message channel", () => {
    const deps = reviewDeps({
      readFinalAssistantMessage: () => {
        throw new Error("disk gone")
      },
    })
    const capture: ReviewCapture = { transcriptPath: "/t.jsonl", finalMessage: GATE_PASS }
    assert.deepEqual(reviewGate(capture, deps), { action: "allow" })
    assert.deepEqual(deps.credits, [{ kind: "gate", marker: GATE_PASS }])
    // The failed transcript read still journals its error row first.
    const errorRow = deps.rows.find((r) => r.type === "error")
    assert.ok(errorRow && errorRow.type === "error")
    assert.match(errorRow.error, /transcript read failed/)
  })

  test("a readable transcript wins over the final-message channel", () => {
    const deps = reviewDeps({ readFinalAssistantMessage: () => `tail\n${GATE_PASS}` })
    const capture: ReviewCapture = { transcriptPath: "/t.jsonl", finalMessage: "closing text" }
    assert.deepEqual(reviewGate(capture, deps), { action: "allow" })
    assert.deepEqual(deps.credits, [{ kind: "gate", marker: GATE_PASS }])
  })

  test("an empty final-message channel resolves to no capture text", () => {
    const deps = reviewDeps()
    const capture: ReviewCapture = { transcriptPath: "/t.jsonl", finalMessage: "" }
    const verdict = reviewGate(capture, deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") {
      assert.match(verdict.message, /neither the payload output nor the agent transcript/)
    }
    assert.deepEqual(deps.credits, [])
  })

  test("neither channel readable is a re-prompt block", () => {
    const deps = reviewDeps()
    const verdict = reviewGate({ output: ["a", "b"] }, deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") {
      assert.match(verdict.message, /neither the payload output nor the agent transcript/)
      assert.equal(verdict.gate, "review-gate")
    }
    assert.deepEqual(deps.blocks, [])
  })

  test("a non-string, non-array output is no output: fallback or re-prompt", () => {
    const deps = reviewDeps({ readFinalAssistantMessage: () => GATE_PASS })
    assert.deepEqual(reviewGate({ output: 42, transcriptPath: "/t.jsonl" }, deps), {
      action: "allow",
    })
    assert.deepEqual(deps.credits, [{ kind: "gate", marker: GATE_PASS }])
  })

  test("an array with non-string entries filters them before the sizing band", () => {
    const deps = reviewDeps({ readFinalAssistantMessage: () => VERDICT_APPROVE })
    const capture: ReviewCapture = { output: ["a", 42, "b"], transcriptPath: "/t.jsonl" }
    assert.deepEqual(reviewGate(capture, deps), { action: "allow" })
    assert.deepEqual(deps.credits, [{ kind: "verdict", marker: VERDICT_APPROVE }])
  })

  test("a readable child result without a marker allows without credit", () => {
    const deps = reviewDeps()
    assert.deepEqual(reviewGate({ output: "plain prose, no marker" }, deps), { action: "allow" })
    assert.deepEqual(deps.credits, [])
  })
})

describe("review gate stop surface", () => {
  test("a marker-less stop allows without credit or rows", () => {
    const deps = reviewDeps()
    assert.deepEqual(reviewGate({ output: "benign relay", isStop: true }, deps), {
      action: "allow",
    })
    assert.deepEqual(deps.credits, [])
    assert.deepEqual(deps.blocks, [])
    assert.deepEqual(deps.rows, [])
  })

  test("an unreadable stop allows", () => {
    const deps = reviewDeps()
    assert.deepEqual(reviewGate({ isStop: true }, deps), { action: "allow" })
    assert.deepEqual(deps.credits, [])
    assert.deepEqual(deps.blocks, [])
    assert.deepEqual(deps.rows, [])
  })

  test("a stop carrying a marker earns credit", () => {
    const deps = reviewDeps()
    assert.deepEqual(reviewGate({ output: GATE_PASS, isStop: true }, deps), { action: "allow" })
    assert.deepEqual(deps.credits, [{ kind: "gate", marker: GATE_PASS }])
  })

  test("a stop relaying VERDICT: BLOCK records the no-credit verdict row", () => {
    const deps = reviewDeps()
    const marker = "VERDICT: BLOCK crit=0 high=1 med=1 low=1"
    assert.deepEqual(reviewGate({ output: marker, isStop: true }, deps), { action: "allow" })
    assert.deepEqual(deps.blocks, [marker])
    assert.deepEqual(deps.credits, [])
  })

  test("a GATE: FAIL finding earns no credit and journals no row", () => {
    const deps = reviewDeps()
    assert.deepEqual(reviewGate({ output: "GATE: FAIL tests=1 passed=0 failed=1" }, deps), {
      action: "allow",
    })
    assert.deepEqual(deps.credits, [])
    assert.deepEqual(deps.blocks, [])
  })
})

describe("transcript final-assistant-message parser", () => {
  test("returns the last assistant message's string content", () => {
    const lines = [
      JSON.stringify({ message: { role: "user", content: `fake ${GATE_PASS}` } }),
      JSON.stringify({ message: { role: "assistant", content: "first" } }),
      JSON.stringify({ message: { role: "assistant", content: `final\n${GATE_PASS}` } }),
    ]
    assert.equal(finalAssistantMessage(lines.join("\n")), `final\n${GATE_PASS}`)
  })

  test("joins the text blocks of an array content", () => {
    const line = JSON.stringify({
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      },
    })
    assert.equal(finalAssistantMessage(line), "ab")
  })

  test("an array content with no text blocks yields null", () => {
    const line = JSON.stringify({ message: { role: "assistant", content: [{ type: "tool_use" }] } })
    assert.equal(finalAssistantMessage(line), null)
  })

  test("a string, array, and non-array content are all handled", () => {
    assert.equal(
      finalAssistantMessage(JSON.stringify({ message: { role: "assistant", content: "s" } })),
      "s",
    )
    assert.equal(
      finalAssistantMessage(JSON.stringify({ message: { role: "assistant", content: 42 } })),
      null,
    )
  })

  test("malformed lines, non-objects, and non-assistant roles are skipped", () => {
    const transcript = ["not json", "null", "42", JSON.stringify({ other: true }), ""].join("\n")
    assert.equal(finalAssistantMessage(transcript), null)
  })

  test("an empty transcript yields null", () => {
    assert.equal(finalAssistantMessage(""), null)
  })

  test("a final tool_use-only assistant message yields null, never the earlier assistant text", () => {
    const lines = [
      JSON.stringify({ message: { role: "assistant", content: `early\n${GATE_PASS}` } }),
      JSON.stringify({
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
        },
      }),
    ]
    // The transcript ends on an assistant line with no renderable text: the
    // scan must stop there and return null (re-prompt), never fall back to
    // the earlier assistant message carrying the marker.
    assert.equal(finalAssistantMessage(lines.join("\n")), null)
  })

  test("CRLF line endings are tolerated: JSON.parse accepts the trailing \\r", () => {
    const lines = [
      JSON.stringify({ message: { role: "user", content: "hi" } }),
      JSON.stringify({ message: { role: "assistant", content: `final\n${GATE_PASS}` } }),
    ]
    assert.equal(finalAssistantMessage(lines.join("\r\n")), `final\n${GATE_PASS}`)
  })

  // Branch-to-test mapping for the handback rendering (both sides of every
  // new decision point must be exercised for the 100% branch gate):
  // - block is a SubagentHandback tool_use: "input's string fields are
  //   rendered" (true) vs "array content with no text blocks" and the Bash
  //   no-fallback test (false)
  // - handback input carries string fields: "input's string fields are
  //   rendered" (true) vs "input with no string fields" (false)
  // - final message hasHandback: the two window tests (true) vs the Bash
  //   no-fallback test (false)
  // - preceding assistant message exists: the shape-2 window test (true) vs
  //   "handback-only transcript" (false)
  // - both rendered texts null on a handback turn: the empty-input case of
  //   "input with no string fields" (true) vs the window tests (false)
  // - window depth is exactly one message: "does not reach past the
  //   immediately preceding assistant message" (true) vs the shape-2 window
  //   test (false)

  test("a SubagentHandback tool_use input's string fields are rendered", () => {
    const line = JSON.stringify({
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "h1",
            name: "SubagentHandback",
            input: { message: VERDICT_APPROVE },
          },
        ],
      },
    })
    assert.match(finalAssistantMessage(line)!, /VERDICT: APPROVE/)
  })

  test("a handback-only final turn also renders the preceding assistant message's text", () => {
    const lines = [
      JSON.stringify({ message: { role: "assistant", content: VERDICT_APPROVE } }),
      JSON.stringify({
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "SubagentHandback", input: { message: "done" } }],
        },
      }),
    ]
    assert.match(finalAssistantMessage(lines.join("\n"))!, /VERDICT: APPROVE/)
  })

  test("a handback final turn does not reach past the immediately preceding assistant message", () => {
    const lines = [
      JSON.stringify({ message: { role: "assistant", content: VERDICT_APPROVE } }),
      JSON.stringify({ message: { role: "assistant", content: "plain" } }),
      JSON.stringify({
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "SubagentHandback", input: { message: "done" } }],
        },
      }),
    ]
    // The window is exactly one message: the marker two assistant turns back
    // stays out, and the join is chronological (preceding text first, so the
    // last marker regex match is the newest).
    assert.equal(finalAssistantMessage(lines.join("\n")), "plain\ndone")
  })

  test("a newer handback marker outranks an older quoted marker in the preceding prose", () => {
    const quotedBlock = "VERDICT: BLOCK crit=1 high=0 med=0 low=0"
    const freshApprove = "VERDICT: APPROVE crit=0 high=0 med=1 low=2"
    const lines = [
      JSON.stringify({
        message: {
          role: "assistant",
          content: `the previous round said\n\`${quotedBlock}\`\nso more work is needed`,
        },
      }),
      JSON.stringify({
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", name: "SubagentHandback", input: { message: freshApprove } },
          ],
        },
      }),
    ]
    // Marker parsing takes the last regex match, and the chronological join
    // puts the handback text last, so the fresh APPROVE wins over the older
    // BLOCK quoted (backticked) in the preceding prose.
    assert.equal(
      finalAssistantMessage(lines.join("\n")),
      `the previous round said\n\`${quotedBlock}\`\nso more work is needed\n${freshApprove}`,
    )
  })

  test("a handback block with an empty input still opens the window on the preceding prose", () => {
    const lines = [
      JSON.stringify({ message: { role: "assistant", content: "prose" } }),
      JSON.stringify({
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "SubagentHandback", input: {} }],
        },
      }),
    ]
    // The window opens on the handback block's presence, not on whether its
    // input rendered any text: the preceding prose is still the turn text.
    assert.equal(finalAssistantMessage(lines.join("\n")), "prose")
  })

  test("an intervening assistant message with no renderable text stops the window", () => {
    const lines = [
      JSON.stringify({ message: { role: "assistant", content: VERDICT_APPROVE } }),
      JSON.stringify({
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }],
        },
      }),
      JSON.stringify({
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "SubagentHandback", input: { message: "done" } }],
        },
      }),
    ]
    // The window reaches exactly one message back: the Bash tool_use-only
    // turn renders no text, so the marker two turns back stays out.
    assert.equal(finalAssistantMessage(lines.join("\n")), "done")
  })

  test("a handback input with no string fields contributes nothing", () => {
    const handback = (input: unknown, extra: unknown[] = []): string =>
      JSON.stringify({
        message: {
          role: "assistant",
          content: [...extra, { type: "tool_use", name: "SubagentHandback", input }],
        },
      })
    // Empty input on a lone handback turn: nothing renders anywhere, so the
    // handback shape itself yields null rather than falling back.
    assert.equal(finalAssistantMessage(handback({})), null)
    // A non-object input and a missing input contribute nothing.
    assert.equal(finalAssistantMessage(handback("str")), null)
    assert.equal(finalAssistantMessage(handback(undefined)), null)
    // Non-string input values are skipped, and non-object blocks are ignored.
    assert.equal(finalAssistantMessage(handback({ count: 1 }, ["junk", null])), null)
  })

  test("a handback-only transcript with no preceding assistant text yields the input text alone", () => {
    const line = JSON.stringify({
      message: {
        role: "assistant",
        content: [{ type: "tool_use", name: "SubagentHandback", input: { message: "done" } }],
      },
    })
    assert.equal(finalAssistantMessage(line), "done")
  })

  test("a text-plus-handback final turn joins with a newline separator", () => {
    const line = JSON.stringify({
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "before" },
          { type: "tool_use", name: "SubagentHandback", input: { message: VERDICT_APPROVE } },
        ],
      },
    })
    // The "\n" join keeps the line-anchored marker regex matching across the
    // text-block and handback-input pieces.
    assert.equal(finalAssistantMessage(line), `before\n${VERDICT_APPROVE}`)
  })
})

describe("CLI block mapping", () => {
  test("a deliberate block prints CC-shaped blocking JSON, mirrors the reason on stderr, and exits 2", async () => {
    const block = new BlockError("BLOCKED by turnstile: test block", "plan-gate")
    const deps = {
      journalTelemetry(): void {
        throw block
      },
    }
    const input = new PassThrough()
    input.end(
      JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Agent", agent_type: "nobody" }),
    )
    const chunks: string[] = []
    const output = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        chunks.push(String(chunk))
        cb()
      },
    })
    const errChunks: string[] = []
    const error = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        errChunks.push(String(chunk))
        cb()
      },
    })
    const code = await runCliLive({ input, output, error }, deps)
    assert.equal(code, 2)
    // The reason must ride the fields CC reads on stdout (`decision`/`reason`)
    // and also reach stderr, the channel CC surfaces for exit 2.
    assert.deepEqual(JSON.parse(chunks.join("")), {
      decision: "block",
      reason: "BLOCKED by turnstile: test block",
    })
    assert.match(errChunks.join(""), /^BLOCKED by turnstile: test block\n$/)
  })

  test("a block with no error stream falls back to process.stderr and exits 2", async () => {
    const block = new BlockError("BLOCKED by turnstile: test block", "plan-gate")
    const deps = {
      journalTelemetry(): void {
        throw block
      },
    }
    const input = new PassThrough()
    input.end(
      JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Agent", agent_type: "nobody" }),
    )
    const chunks: string[] = []
    const output = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        chunks.push(String(chunk))
        cb()
      },
    })
    const errChunks: string[] = []
    const originalStderr = process.stderr
    const stderr = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        errChunks.push(String(chunk))
        cb()
      },
    })
    Object.defineProperty(process, "stderr", { value: stderr, configurable: true })
    try {
      const code = await runCliLive({ input, output }, deps)
      assert.equal(code, 2)
      assert.deepEqual(JSON.parse(chunks.join("")), {
        decision: "block",
        reason: "BLOCKED by turnstile: test block",
      })
      assert.match(errChunks.join(""), /^BLOCKED by turnstile: test block\n$/)
    } finally {
      Object.defineProperty(process, "stderr", {
        value: originalStderr,
        writable: true,
        configurable: true,
      })
    }
  })

  test("an internal error fails open: allow JSON and exit 0", async () => {
    const deps = {
      journalTelemetry(): void {
        throw new Error("sink down")
      },
    }
    const input = new PassThrough()
    input.end(
      JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Agent", agent_type: "nobody" }),
    )
    const chunks: string[] = []
    const output = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        chunks.push(String(chunk))
        cb()
      },
    })
    const code = await runCliLive({ input, output }, deps)
    assert.equal(code, 0)
    assert.deepEqual(JSON.parse(chunks.join("")), { action: "allow" })
  })

  test("an allow verdict exits 0", async () => {
    const input = new PassThrough()
    input.end(JSON.stringify({ hook_event_name: "Stop" }))
    const chunks: string[] = []
    const output = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        chunks.push(String(chunk))
        cb()
      },
    })
    assert.equal(await runCliLive({ input, output }, reviewDeps()), 0)
    assert.deepEqual(JSON.parse(chunks.join("")), { action: "allow" })
  })

  test("an allow with context prints the UserPromptSubmit injection shape", async () => {
    // Real enforcement deps over an isolated journal database: the first
    // admitted UserPromptSubmit prompt returns the policy head as context.
    const dir = makeTempDir()
    const db = openDatabase(join(dir, "turnstile.db"), { busyTimeoutMs: 50 })
    tempDirs.push(dir)
    const deps: EnforceDeps = {
      journalTelemetry: () => {},
      store: db.store,
      projectDir: dir,
      approvals: fakeApprovals(),
      readFinalAssistantMessage: () => null,
      transcriptStat: () => ({ size: 10, mtimeMs: 1 }),
      lockBudgetMs: 5000,
      config: defaultConfig({}),
      stageNames: stageNamesOf(defaultConfig({})),
    }
    const input = new PassThrough()
    input.end(
      JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        session_id: "sess-cli",
        prompt: "do the task",
      }),
    )
    const chunks: string[] = []
    const output = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        chunks.push(String(chunk))
        cb()
      },
    })
    const code = await runCliLive({ input, output }, deps)
    assert.equal(code, 0)
    const parsed = JSON.parse(chunks.join("")) as {
      hookSpecificOutput?: { hookEventName?: string; additionalContext?: string }
    }
    assert.equal(parsed.hookSpecificOutput?.hookEventName, "UserPromptSubmit")
    assert.match(parsed.hookSpecificOutput?.additionalContext ?? "", /Pipeline order:/)
  })
})

describe("missing leg transcript capture", () => {
  test("a missing leg transcript path re-prompts and journals the row without a read", () => {
    const deps = reviewDeps({
      transcriptStat: () => null,
      readFinalAssistantMessage: () => {
        throw new Error("must not read a missing transcript")
      },
    })
    const capture: ReviewCapture = {
      output: "x".repeat(CC_CAPTURE_MAX_BYTES + 1),
      transcriptPath: "/tmp/ghost.jsonl",
    }
    const verdict = reviewGate(capture, deps)
    assert.equal(verdict.action, "block")
    if (verdict.action === "block") assert.match(verdict.message, /Emit the required marker/)
    assert.deepEqual(deps.rows, [
      { type: "capture-fallback", reason: "oversized payload output" },
      { type: "leg-transcript-missing", path: "/tmp/ghost.jsonl" },
    ])
  })
  test("a missing leg transcript path allows on a stop surface", () => {
    const deps = reviewDeps({ transcriptStat: () => null })
    assert.deepEqual(reviewGate({ transcriptPath: "/tmp/ghost.jsonl", isStop: true }, deps), {
      action: "allow",
    })
    assert.deepEqual(deps.rows, [
      { type: "capture-fallback", reason: "no payload output" },
      { type: "leg-transcript-missing", path: "/tmp/ghost.jsonl" },
    ])
  })
  test("a missing leg transcript path allows an unattributed stop", () => {
    const deps = reviewDeps({ transcriptStat: () => null, unreadableAllow: true })
    assert.deepEqual(reviewGate({ transcriptPath: "/tmp/ghost.jsonl" }, deps), {
      action: "allow",
    })
  })
  test("a missing leg transcript path with a marker-bearing final message parses and allows", () => {
    const deps = reviewDeps({ transcriptStat: () => null })
    const capture: ReviewCapture = {
      output: "x".repeat(CC_CAPTURE_MAX_BYTES + 1),
      transcriptPath: "/tmp/ghost.jsonl",
      finalMessage: VERDICT_APPROVE,
    }
    assert.deepEqual(reviewGate(capture, deps), { action: "allow" })
    // The missing-leg row is journaled, and the final-message channel's
    // marker earns credit exactly as it did before the channel existed.
    assert.deepEqual(deps.rows, [
      { type: "capture-fallback", reason: "oversized payload output" },
      { type: "leg-transcript-missing", path: "/tmp/ghost.jsonl" },
    ])
    assert.deepEqual(deps.credits, [{ kind: "verdict", marker: VERDICT_APPROVE }])
  })
  test("a missing leg transcript path with a marker-bearing final message parses on a re-fire", () => {
    const deps = reviewDeps({ transcriptStat: () => null })
    refireMarkerEffects(
      {
        output: "x".repeat(CC_CAPTURE_MAX_BYTES + 1),
        transcriptPath: "/tmp/ghost.jsonl",
        finalMessage: VERDICT_APPROVE,
      },
      deps,
      { kind: "verdict", marker: VERDICT_APPROVE },
    )
    // The re-fired capture parses the final-message channel; the identical
    // marker earns nothing, and no BLOCK row is journaled.
    assert.deepEqual(deps.credits, [])
    assert.deepEqual(deps.blocks, [])
  })
  test("a missing leg transcript path skips the planner capture without a drop row", () => {
    const fx = track(makePlansStore(""))
    const rows: ShimTelemetryRow[] = []
    const result = capturePlannerPlan(
      { transcriptPath: "/tmp/ghost.jsonl", finalMessage: "prose only, no heading" },
      [],
      fx.projectDir,
      {
        store: fx.db.store,
        journalTelemetry: (row) => rows.push(row),
        readFinalAssistantMessage: () => null,
        transcriptStat: () => null,
      },
    )
    // The missing leg beats the planless final-text channel: the capture
    // skips before any shape evaluation, and the only rows are the
    // transcript channel's own.
    assert.deepEqual(result, { skipped: true })
    assert.deepEqual(rows, [
      { type: "capture-fallback", reason: "no payload output" },
      { type: "leg-transcript-missing", path: "/tmp/ghost.jsonl" },
    ])
  })
  test("a heading-bearing capture citing another row's *.md records under its own heading", () => {
    const cited = "# Cited Plan\n\n## Decomposition\n\n- cited step\n"
    const fx = track(makePlansStore(cited, "cited.md"))
    const rows: ShimTelemetryRow[] = []
    const delivery = "# Fresh Plan\n\n## Decomposition\n\n- fresh step\n"
    const deps: EnforceDeps = {
      journalTelemetry: (row) => rows.push(row),
      store: fx.db.store,
      projectDir: fx.projectDir,
      approvals: fakeApprovals(),
      readFinalAssistantMessage: () => null,
      transcriptStat: () => null,
      lockBudgetMs: 5000,
      config: defaultConfig({}),
      stageNames: stageNamesOf(defaultConfig({})),
    }
    // The cited row is seeded through the enforcement port so both rows live
    // in the Claude Code journal family the flush writes into.
    const ccPort = plansPort(deps)
    recordDraftPlan(ccPort, fx.projectDir, "cited.md", cited)
    const result = capturePlannerPlan({ output: delivery }, ["cited.md"], fx.projectDir, deps)
    // The capture's own heading derives the row name; the candidate naming
    // the cited row never redirects it. (The capture decides; the caller's
    // flush writes the queued draft.)
    assert.deepEqual(result, { name: "fresh-plan.md", body: delivery })
    // Queued, not yet written: the enforcement port holds only the cited row.
    assert.equal(planText(ccPort, fx.projectDir, "fresh-plan.md"), null)
    // The post-commit flush writes the queued draft under the heading-derived
    // name and leaves the cited row byte-identical; the reads go through the
    // enforcement port so the harness matches the write.
    flushPendingPlanIngestions(deps, {
      pendingPlanIngestions: [result as { name: string; body: string }],
    })
    assert.equal(planText(ccPort, fx.projectDir, "fresh-plan.md"), delivery)
    assert.equal(planText(ccPort, fx.projectDir, "cited.md"), cited)
  })
  test("a planless capture leaves the existing plan row untouched", () => {
    const existing = "# Existing Plan\n\n## Decomposition\n\n- step\n"
    const fx = track(makePlansStore(existing, "existing-plan.md"))
    const rows: ShimTelemetryRow[] = []
    const result = capturePlannerPlan(
      { output: "prose only, no plan shape" },
      ["existing-plan.md"],
      fx.projectDir,
      {
        store: fx.db.store,
        journalTelemetry: (row) => rows.push(row),
        readFinalAssistantMessage: () => null,
        transcriptStat: () => null,
      },
    )
    assert.deepEqual(result, { dropped: "no plan-shaped body" })
    assert.deepEqual(rows, [
      { type: "error", error: "planner plan delivery dropped: no plan-shaped body" },
    ])
    assert.equal(planText(fx.port, fx.projectDir, "existing-plan.md"), existing)
  })
})
describe("Claude Code config resolution", () => {
  test("the project directory falls back to the working directory", () => {
    const dir = makeTempDir()
    const file = join(dir, "turnstile.json")
    writeFileSync(file, JSON.stringify({ planUserReview: true }))
    const prevConfig = process.env.TURNSTILE_CONFIG
    const prevMetrics = process.env.TURNSTILE_HOME
    const prevProjectDir = process.env.CLAUDE_PROJECT_DIR
    process.env.TURNSTILE_CONFIG = file
    process.env.TURNSTILE_HOME = join(dir, "metrics")
    delete process.env.CLAUDE_PROJECT_DIR
    try {
      // With CLAUDE_PROJECT_DIR unset, the config walk starts at process.cwd().
      assert.equal(resolveCcConfig().planUserReview, true)
    } finally {
      if (prevProjectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR
      else process.env.CLAUDE_PROJECT_DIR = prevProjectDir
      restoreEnv("TURNSTILE_CONFIG", prevConfig)
      restoreEnv("TURNSTILE_HOME", prevMetrics)
    }
  })

  test("a valid config file layers over the defaults", () => {
    const dir = makeTempDir()
    const file = join(dir, "turnstile.json")
    writeFileSync(file, JSON.stringify({ planUserReview: true }))
    const prevConfig = process.env.TURNSTILE_CONFIG
    const prevMetrics = process.env.TURNSTILE_HOME
    process.env.TURNSTILE_CONFIG = file
    process.env.TURNSTILE_HOME = join(dir, "metrics")
    try {
      assert.equal(resolveCcConfig().planUserReview, true)
    } finally {
      restoreEnv("TURNSTILE_CONFIG", prevConfig)
      restoreEnv("TURNSTILE_HOME", prevMetrics)
    }
  })

  test("a load failure warns on stderr once and falls back", () => {
    const dir = makeTempDir()
    const file = join(dir, "turnstile.json")
    writeFileSync(file, JSON.stringify({ notARealKey: 1 }))
    const prevConfig = process.env.TURNSTILE_CONFIG
    const prevMetrics = process.env.TURNSTILE_HOME
    process.env.TURNSTILE_CONFIG = file
    process.env.TURNSTILE_HOME = join(dir, "metrics")
    const errChunks: string[] = []
    const originalStderr = process.stderr
    const stderr = new Writable({
      write(chunk: unknown, _enc: unknown, cb: () => void): void {
        errChunks.push(String(chunk))
        cb()
      },
    })
    Object.defineProperty(process, "stderr", { value: stderr, configurable: true })
    try {
      const config = resolveCcConfig()
      // The defaults carry planUserReview: false, so the fallback held.
      assert.equal(config.planUserReview, false)
      // One stderr line names the problem and the fallback; a second failed
      // load in the same process stays silent (once-per-process latch). The
      // load error's journaled row is covered by the shim suite, through the
      // real journaler.
      const afterFirst = errChunks.join("")
      assert.match(afterFirst, /config load failed/)
      assert.match(afterFirst, /default configuration is in effect/)
      resolveCcConfig()
      assert.equal(errChunks.join(""), afterFirst)
    } finally {
      Object.defineProperty(process, "stderr", {
        value: originalStderr,
        writable: true,
        configurable: true,
      })
      restoreEnv("TURNSTILE_CONFIG", prevConfig)
      restoreEnv("TURNSTILE_HOME", prevMetrics)
    }
  })

  test("a database config row layers over the file layer on the Claude Code path", () => {
    const dir = makeTempDir()
    const file = join(dir, "turnstile.json")
    const home = join(dir, "home")
    // The file layer carries a key the db row does not: a populated config
    // table replaces the file layer wholesale, so the file value must lose
    // to the default, pinning db-over-file supersession on this path.
    writeFileSync(file, JSON.stringify({ trace: true, planUserReview: true }))
    const prevConfig = process.env.TURNSTILE_CONFIG
    const prevMetrics = process.env.TURNSTILE_HOME
    process.env.TURNSTILE_CONFIG = file
    process.env.TURNSTILE_HOME = home
    mkdirSync(home, { recursive: true })
    const opened = openWritableConfigStore(home)
    try {
      writeUserConfigRow(opened.store, "tamperEvidence", {
        enabled: true,
        anchor: "session-state",
        epochEntries: 512,
        verifyOnSessionEnd: true,
      })
      opened.store.setMeta(migrationMetaKey(file), "1")
    } finally {
      opened.close()
    }
    try {
      const config = resolveCcConfig()
      assert.equal(config.tamperEvidence.enabled, true)
      // The file layer was replaced, not merged: the file-only key fell back
      // to its default.
      assert.equal(config.planUserReview, false)
    } finally {
      restoreEnv("TURNSTILE_CONFIG", prevConfig)
      restoreEnv("TURNSTILE_HOME", prevMetrics)
    }
  })

  test("a config-table open failure rides the warnings and the load proceeds", () => {
    const dir = makeTempDir()
    const file = join(dir, "turnstile.json")
    const home = join(dir, "home")
    writeFileSync(file, JSON.stringify({ planUserReview: true }))
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, "turnstile.db"), "not a database")
    const prevConfig = process.env.TURNSTILE_CONFIG
    const prevMetrics = process.env.TURNSTILE_HOME
    process.env.TURNSTILE_CONFIG = file
    process.env.TURNSTILE_HOME = home
    try {
      const { config, loadError, warnings } = resolveCcConfigDetailed()
      assert.equal(loadError, null, "the layered load succeeded")
      assert.equal(config.planUserReview, true, "the file layer resolved")
      assert.equal(warnings.length, 1)
      assert.match(warnings[0]!, /config table open failed/)
    } finally {
      restoreEnv("TURNSTILE_CONFIG", prevConfig)
      restoreEnv("TURNSTILE_HOME", prevMetrics)
    }
  })

  test("a corrupt database does not mask the config load failure path", () => {
    const dir = makeTempDir()
    const file = join(dir, "turnstile.json")
    const home = join(dir, "home")
    writeFileSync(file, JSON.stringify({ notARealKey: 1 }))
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, "turnstile.db"), "not a database")
    const prevConfig = process.env.TURNSTILE_CONFIG
    const prevMetrics = process.env.TURNSTILE_HOME
    process.env.TURNSTILE_CONFIG = file
    process.env.TURNSTILE_HOME = home
    try {
      const { config, loadError, warnings } = resolveCcConfigDetailed()
      assert.equal(config.planUserReview, false, "the defaults held")
      assert.match(loadError ?? "", /notARealKey/)
      assert.match(warnings[0]!, /config table open failed/)
    } finally {
      restoreEnv("TURNSTILE_CONFIG", prevConfig)
      restoreEnv("TURNSTILE_HOME", prevMetrics)
    }
  })

  /**
   * Restores one env var to its prior value (removing it when unset), so a
   * failing assertion cannot leak the temp config into later tests.
   * @param key The env var name.
   * @param prev The prior value, or undefined when it was unset.
   */
  function restoreEnv(key: string, prev: string | undefined): void {
    if (prev === undefined) delete process.env[key]
    else process.env[key] = prev
  }
})
