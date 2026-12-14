/**
 * @fileoverview Landing-gate tests: the `guardLanding` decision matrix,
 * first-block vs. repeat-attempt escalation, approval release,
 * `landingGate:false` no-op, empty-command misconfiguration telemetry, `gh pr`
 * (not this guard's target — its telemetry is `observeLanding`'s, and a `gh pr`
 * deny, when configured, is `guardBash`'s territory), the fail-open
 * internal-error path, plus `isPushLanding` and `observeLanding` telemetry
 * coverage.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  createToolPolicy,
  isPushLanding,
  type LandingGateCapability,
  type ToolPolicy,
} from "../../src/tool-policy/tool-policy.ts"
import { defaultConfig } from "../../src/config/config.ts"
import { BlockError } from "../../src/gates/gates.ts"
import type { Journaler } from "../../src/journal/journal.ts"
import type { TurnstileConfig, TurnstileGitGates } from "../../src/util/types.ts"
import { stubStore } from "../support/helpers.ts"

/**
 * Builds a capturing Journaler: every journal entry is deep-copied into
 * `entries`, every trace line is appended to `traces`.
 * @returns The journaler, its entries, and its trace lines.
 */
function captureJournaler(): { journaler: Journaler; entries: any[]; traces: string[] } {
  const entries: any[] = []
  const traces: string[] = []
  const journaler: Journaler = {
    bindAnchorSinks() {},
    anchor() {},
    async anchorAsync() {},
    queueAnchorRefs(): void {},
    store: stubStore(),
    harness: "opencode",
    journalPath: "",
    journal(entry) {
      entries.push({ ...entry })
    },
    traceEvent(agent, event, detail, sessionID) {
      traces.push(`${agent} | ${event} | ${detail}${sessionID ? ` | ${sessionID}` : ""}`)
    },
  }
  return { journaler, entries, traces }
}

/**
 * Builds a policy over the default config with one-level-deep `gitGates`
 * override, with a capturing journaler.
 * @param overrides `gitGates` fields to merge over the defaults, plus a
 *     top-level `escalation` override (e.g. `"ask"` to exercise the
 *     interactive ask ladder).
 * @returns The policy, its journaled entries, and its trace lines.
 */
function makePolicy(
  overrides: {
    gitGates?: Partial<TurnstileGitGates>
    escalation?: "ask" | "block"
  } = {},
): {
  policy: ToolPolicy
  entries: any[]
  traces: string[]
} {
  const { journaler, entries, traces } = captureJournaler()
  const cfg: TurnstileConfig = {
    ...defaultConfig({}),
    escalation: overrides.escalation ?? "block",
    gitGates: { ...defaultConfig({}).gitGates, ...(overrides.gitGates ?? {}) },
  }
  return { policy: createToolPolicy(cfg, journaler), entries, traces }
}

/** Asserts `fn` throws the deliberate `BlockError`. */
function blocks(fn: () => void): void {
  assert.throws(fn, (e: unknown) => e instanceof BlockError)
}

/** Asserts `fn` does not throw (allow path). */
function allows(fn: () => void): void {
  assert.doesNotThrow(fn)
}

/**
 * Builds a `LandingGateCapability` fake that records call counts and can be
 * armed to throw from one method (to exercise the guard's fail-open path).
 * `prior` seeds `priorBlocks()`; `approval` seeds `hasApproval()`; `credited`
 * seeds `hasCreditedApproval()`; `waiver` seeds `hasWaiver()`; `emptyDiff`
 * seeds `isEmptyDiff()`.
 * @param opts Capability configuration.
 * @returns The capability and its observable call log.
 */
function recordingCapability(opts?: {
  prior?: number
  approval?: boolean
  credited?: boolean
  waiver?: boolean
  emptyDiff?: boolean
  evidenceStale?: boolean
  escalateReturns?: boolean
  throwIn?: keyof LandingGateCapability
}): { gate: LandingGateCapability; log: Record<string, number | boolean> } {
  const log: Record<string, number | boolean> = {
    recordBlock: 0,
    escalate: 0,
    escalated: false,
    blockCount: opts?.prior ?? 0,
    emptyDiff: 0,
    evidenceStale: 0,
  }
  const throwAt = opts?.throwIn
  const gate: LandingGateCapability = {
    hasApproval: () => {
      if (throwAt === "hasApproval") throw new Error("hasApproval boom")
      return opts?.approval ?? false
    },
    hasCreditedApproval: () => {
      if (throwAt === "hasCreditedApproval") throw new Error("hasCreditedApproval boom")
      return opts?.credited ?? false
    },
    hasWaiver: () => {
      if (throwAt === "hasWaiver") throw new Error("hasWaiver boom")
      return opts?.waiver ?? false
    },
    priorBlocks: () => {
      if (throwAt === "priorBlocks") throw new Error("priorBlocks boom")
      return log.blockCount as number
    },
    recordBlock: () => {
      if (throwAt === "recordBlock") throw new Error("recordBlock boom")
      log.blockCount = (log.blockCount as number) + 1
      log.recordBlock = (log.recordBlock as number) + 1
    },
    escalate: (): boolean => {
      if (throwAt === "escalate") throw new Error("escalate boom")
      log.escalate = (log.escalate as number) + 1
      log.escalated = true
      return opts?.escalateReturns ?? true
    },
    isEmptyDiff: () => {
      if (throwAt === "isEmptyDiff") throw new Error("isEmptyDiff boom")
      log.emptyDiff = (log.emptyDiff as number) + 1
      return opts?.emptyDiff ?? false
    },
    evidenceStale: () => {
      if (throwAt === "evidenceStale") throw new Error("evidenceStale boom")
      log.evidenceStale = (log.evidenceStale as number) + 1
      return opts?.evidenceStale ?? false
    },
  }
  return { gate, log }
}

/** The block entries of reason `no-landing-approval`. */
function landingBlocks(entries: any[]): any[] {
  return entries.filter((e) => e.type === "blocked" && e.reason === "no-landing-approval")
}

/** The block entries of reason `evidence-stale` (the freshness arm). */
function evidenceBlocks(entries: any[]): any[] {
  return entries.filter((e) => e.type === "blocked" && e.reason === "evidence-stale")
}

/**
 * First block this task decision matrix: with `landingGate` on (default) the
 * unapproved push throws and journals exactly one `no-landing-approval` block;
 * with `landingGate: false` the guard is a silent no-op.
 */
test("guardLanding: first-block decision matrix over the landingGate switch", () => {
  const push = "git push origin main"
  {
    const { policy, entries } = makePolicy()
    const { gate, log } = recordingCapability()
    blocks(() => policy.guardLanding("bash", push, "s1", gate))
    const blocked = landingBlocks(entries)
    assert.equal(blocked.length, 1, "one block with the gate on")
    assert.equal(log.recordBlock, 1, "recordBlock called once on the first block")
    assert.equal(log.escalate, 0, "no escalate on the first block")
  }
  {
    const { policy, entries } = makePolicy({ gitGates: { landingGate: false } })
    const { gate } = recordingCapability()
    allows(() => policy.guardLanding("bash", push, "s1", gate))
    assert.deepEqual(entries, [], "landingGate:false is a silent no-op")
  }
})

/**
 * Repeat attempt without approval under `escalation: "ask"`. It journals a
 * `{type:"permission", action:"ask", reason:"landing"}` and calls
 * `gate.escalate()` (allowing execute.before to pass so the setup-side evaluate
 * handler forces the human ask); the escalation arm journals the ask row (the
 * dedupe returns true for a fresh escalation), so the guard itself allows.
 */
test("guardLanding: repeat attempt under escalation ask escalates and allows", () => {
  const { policy, entries } = makePolicy({ escalation: "ask" })
  const { gate, log } = recordingCapability({ prior: 1 })
  allows(() => policy.guardLanding("bash", "git push origin main", "s1", gate))
  assert.equal(log.escalate, 1, "escalate called on the repeat attempt")
  assert.equal(log.escalated, true)
  const perm = entries.find((e) => e.type === "permission" && e.reason === "landing")
  assert.ok(perm, "a permission ask is journaled on the repeat attempt")
  assert.equal(perm.action, "ask")
})

/**
 * Repeat attempt under the default `escalation: "block"` escalates too
 * (ask-first, Phase 2): the armed repeat journals the permission ask row,
 * calls `gate.escalate()` once, does not throw, and journals no second
 * blocked entry — the evaluate handler forces the human ask off the armed
 * latch in both modes. The block-throw is the no-latch fallback only.
 */
test("guardLanding: repeat attempt under the default block mode escalates too", () => {
  const { policy, entries } = makePolicy()
  const { gate, log } = recordingCapability({ prior: 1 })
  allows(() => policy.guardLanding("bash", "git push origin main", "s1", gate))
  assert.equal(log.escalate, 1, "block mode escalates the armed repeat")
  assert.equal(log.recordBlock, 0, "no second block on the escalation")
  assert.equal(landingBlocks(entries).length, 0, "no block row on the repeat attempt")
  const perm = entries.find((e) => e.type === "permission" && e.reason === "landing")
  assert.ok(perm, "the landing ask is journaled under block mode too")
  assert.equal(perm.action, "ask")
})

/**
 * No-latch fallback: when the escalation is armed but the latch cannot be
 * armed (`gate.escalate()` reports a within-window duplicate), the repeat
 * attempt takes the block path — journal, record, throw. The deliberate
 * block-throw fires only when no ask latch can be armed.
 */
test("guardLanding: a within-window duplicate arm re-blocks (no-latch fallback)", () => {
  const { policy, entries } = makePolicy()
  const { gate, log } = recordingCapability({ prior: 1, escalateReturns: false })
  blocks(() => policy.guardLanding("bash", "git push origin main", "s1", gate))
  assert.equal(log.escalate, 1, "the fallback is reached through escalate()")
  assert.equal(log.recordBlock, 1, "the fallback records the block")
  assert.equal(landingBlocks(entries).length, 1, "one block row on the fallback")
  assert.equal(
    entries.some((e) => e.type === "permission"),
    false,
    "the fallback journals no permission ask row",
  )
})

/**
 * A session journaled with a credited reviewer APPROVE whose `hasReviewApprove`
 * flag a prompt reset dropped escalates on the FIRST attempt under the
 * default `escalation: "block"` too (ask-first): no first-block throw, no
 * block recorded, one landing ask journaled, and `gate.escalate()` armed so
 * the evaluate handler can force the human ask.
 */
test("guardLanding: a credited session escalates on the first attempt under block mode", () => {
  const { policy, entries } = makePolicy()
  const { gate, log } = recordingCapability({ credited: true })
  allows(() => policy.guardLanding("bash", "git push origin main", "s1", gate))
  assert.equal(log.escalate, 1, "escalate is called on the credited first attempt")
  assert.equal(log.escalated, true)
  assert.equal(log.recordBlock, 0, "a credited first attempt records no block")
  const perm = entries.find((e) => e.type === "permission" && e.reason === "landing")
  assert.ok(perm, "the landing ask is journaled on the credited first attempt")
  assert.equal(perm.action, "ask")
  assert.deepEqual(landingBlocks(entries), [], "a credited first attempt journals no block")
})

/** Approval releases the gate: no block, no capability call, nothing journaled. */
test("guardLanding: approval releases the gate", () => {
  const { policy, entries } = makePolicy()
  const { gate, log } = recordingCapability({ approval: true })
  allows(() => policy.guardLanding("bash", "git push origin main", "s1", gate))
  assert.deepEqual(landingBlocks(entries), [], "approval emits no block")
  assert.equal(log.recordBlock, 0)
  assert.equal(log.emptyDiff, 0, "the exemption clause sits after the approval release")
})

/**
 * The evidence-freshness arm: with approval, `evidenceFreshGate` on (the
 * default), and a stale bundle, the push throws the deliberate block naming
 * the evidence requirement and journals exactly one `evidence-stale` block.
 * The arm never increments the landing-block counter and never arms the ask
 * latch: the escalation ladder is for human decisions, and this block's fix
 * is a command run.
 */
test("guardLanding: an approved push blocks while evidence is stale", () => {
  const { policy, entries } = makePolicy()
  const { gate, log } = recordingCapability({ approval: true, evidenceStale: true })
  assert.throws(
    () => policy.guardLanding("bash", "git push origin main", "s1", gate),
    (e: Error) => e instanceof BlockError && e.message.includes("fresh evidence bundle"),
  )
  assert.equal(evidenceBlocks(entries).length, 1, "one evidence-stale block row")
  assert.equal(log.recordBlock, 0, "the freshness arm never increments landingBlocks")
  assert.equal(log.escalate, 0, "the freshness arm never arms the ask latch")
  assert.equal(log.emptyDiff, 0, "the freshness arm sits before the exemption probe")
})

/** A fresh bundle under the same approval releases the push unchanged: the
 *  freshness check runs and reports not stale. */
test("guardLanding: an approved push with fresh evidence allows", () => {
  const { policy, entries } = makePolicy()
  const { gate, log } = recordingCapability({ approval: true, evidenceStale: false })
  allows(() => policy.guardLanding("bash", "git push origin main", "s1", gate))
  assert.deepEqual(evidenceBlocks(entries), [], "a fresh bundle blocks nothing")
  assert.equal(log.evidenceStale, 1, "the freshness check ran once")
})

/** The kill switch: `evidenceFreshGate: false` disables the arm, so a stale
 *  bundle never blocks an approved push and the check is never consulted. */
test("guardLanding: evidenceFreshGate false bypasses the freshness arm", () => {
  const { policy, entries } = makePolicy({ gitGates: { evidenceFreshGate: false } })
  const { gate, log } = recordingCapability({ approval: true, evidenceStale: true })
  allows(() => policy.guardLanding("bash", "git push origin main", "s1", gate))
  assert.deepEqual(evidenceBlocks(entries), [], "the disabled arm blocks nothing")
  assert.equal(log.evidenceStale, 0, "the check is never consulted while off")
})

/**
 * A covered waiver releases the push without a freshness check even when the
 * bundle is stale: the waiver arm sits below the approval branch, and a
 * human decision outranks badge staleness. The same holds for a proven
 * empty diff, and an unapproved push takes the existing ladder (the arm is
 * unreached there).
 */
test("guardLanding: waiver and empty-diff releases are not freshness-gated", () => {
  {
    const { policy, entries } = makePolicy()
    const { gate } = recordingCapability({ approval: false, waiver: true, evidenceStale: true })
    allows(() => policy.guardLanding("bash", "git push origin main", "s1", gate))
    const ex = entries.find((e) => e.exempt === "waiver")
    assert.ok(ex, "the waiver release is journaled despite staleness")
    assert.deepEqual(evidenceBlocks(entries), [], "the waiver arm never freshness-blocks")
  }
  {
    const { policy, entries } = makePolicy()
    const { gate } = recordingCapability({
      approval: false,
      emptyDiff: true,
      evidenceStale: true,
    })
    allows(() => policy.guardLanding("bash", "git push origin main", "s1", gate))
    const ex = entries.find((e) => e.exempt === "empty-diff")
    assert.ok(ex, "the empty-diff release is journaled despite staleness")
    assert.deepEqual(evidenceBlocks(entries), [], "the exemption arm never freshness-blocks")
  }
  {
    const { policy, entries } = makePolicy()
    const { gate, log } = recordingCapability({ approval: false, evidenceStale: true })
    blocks(() => policy.guardLanding("bash", "git push origin main", "s1", gate))
    assert.equal(landingBlocks(entries).length, 1, "no approval: the existing ladder fires")
    assert.equal(log.evidenceStale, 0, "the freshness arm is unreached without approval")
  }
})

/** An `evidenceStale` capability error fails open: journaled, never thrown. */
test("guardLanding: an evidenceStale capability error fails open", () => {
  const { policy, entries } = makePolicy()
  const { gate } = recordingCapability({ approval: true, throwIn: "evidenceStale" })
  allows(() => policy.guardLanding("bash", "git push origin main", "s1", gate))
  const errs = entries.filter(
    (e) => e.type === "error" && /tool policy guard/.test(String(e.error)),
  )
  assert.equal(errs.length, 1)
  assert.deepEqual(evidenceBlocks(entries), [], "a failing check blocks nothing")
})

/**
 * A live user waiver whose scope covers the landing gate releases the push:
 * one `exempt:"waiver"` tool row, no block, and the empty-diff probe is
 * never consulted (the waiver arm sits before the exemption probe).
 */
test("guardLanding: a covered user waiver releases the push and journals the waiver row", () => {
  const { policy, entries } = makePolicy()
  const { gate, log } = recordingCapability({ waiver: true })
  allows(() => policy.guardLanding("bash", "git push origin main", "s1", gate))
  const ex = entries.find((e) => e.exempt === "waiver")
  assert.ok(ex, "the waiver release is journaled")
  assert.equal(ex.type, "tool")
  assert.equal(ex.tool, "bash")
  assert.equal(ex.landing, true)
  assert.equal(ex.sessionID, "s1")
  assert.deepEqual(landingBlocks(entries), [], "a covered waiver records no block")
  assert.equal(log.recordBlock, 0)
  assert.equal(log.emptyDiff, 0, "the waiver arm sits before the exemption probe")
})

/**
 * An out-of-scope waiver is not a release signal: the capability reports
 * `hasWaiver: false` and the ladder is unchanged (first block, one row).
 */
test("guardLanding: an out-of-scope waiver does not release the gate", () => {
  const { policy, entries } = makePolicy()
  const { gate, log } = recordingCapability({ waiver: false })
  blocks(() => policy.guardLanding("bash", "git push origin main", "s1", gate))
  assert.equal(
    entries.find((e) => e.exempt === "waiver"),
    undefined,
    "no waiver release row",
  )
  assert.equal(landingBlocks(entries).length, 1, "the first block still fires")
  assert.equal(log.recordBlock, 1)
})

/** A `hasWaiver` capability error fails open: journaled, never thrown. */
test("guardLanding: a hasWaiver capability error fails open", () => {
  const { policy, entries } = makePolicy()
  const { gate } = recordingCapability({ throwIn: "hasWaiver" })
  allows(() => policy.guardLanding("bash", "git push origin main", "s1", gate))
  const errs = entries.filter(
    (e) => e.type === "error" && /tool policy guard/.test(String(e.error)),
  )
  assert.equal(errs.length, 1)
})

/**
 * With `gitGates.emptyDiffExempt` on and the probe proving the push empty,
 * the push is allowed: exactly one `exempt:"empty-diff"` tool entry is
 * journaled and no landing block is recorded.
 */
test("guardLanding: an exempted empty-diff push is journaled, not blocked", () => {
  const { policy, entries } = makePolicy({ gitGates: { emptyDiffExempt: true } })
  const { gate, log } = recordingCapability({ emptyDiff: true })
  allows(() => policy.guardLanding("bash", "git push origin main", "s1", gate))
  assert.equal(log.emptyDiff, 1, "the probe is consulted exactly once")
  const ex = entries.find((e) => e.exempt === "empty-diff")
  assert.ok(ex, "the exemption is journaled")
  assert.equal(ex.type, "tool")
  assert.equal(ex.tool, "bash")
  assert.equal(ex.landing, true)
  assert.equal(ex.sessionID, "s1")
  assert.deepEqual(landingBlocks(entries), [], "an exempted push records no block")
  assert.equal(log.recordBlock, 0)
})

/** With the exemption explicitly disabled (the strict opt-out), the probe is never consulted. */
test("guardLanding: the probe is not consulted while the exemption is off", () => {
  const { policy, entries } = makePolicy({
    gitGates: { emptyDiffExempt: false },
  })
  const { gate, log } = recordingCapability({ emptyDiff: true })
  blocks(() => policy.guardLanding("bash", "git push origin main", "s1", gate))
  assert.equal(log.emptyDiff, 0, "the probe is never consulted while off")
  assert.equal(landingBlocks(entries).length, 1, "the first block still fires")
})

/** Exemption on but the probe proves the push non-empty: the ladder is unchanged. */
test("guardLanding: a non-empty probe under the exemption leaves the ladder unchanged", () => {
  const { policy, entries } = makePolicy({ gitGates: { emptyDiffExempt: true } })
  const { gate, log } = recordingCapability({ emptyDiff: false })
  blocks(() => policy.guardLanding("bash", "git push origin main", "s1", gate))
  assert.equal(log.emptyDiff, 1, "the probe is consulted while on")
  assert.equal(landingBlocks(entries).length, 1, "the first block still fires")
  assert.equal(
    entries.find((e) => e.exempt === "empty-diff"),
    undefined,
    "no exemption entry",
  )
})

/** A capability error from `isEmptyDiff` fails open: journaled, never thrown. */
test("guardLanding: an isEmptyDiff capability error fails open", () => {
  const { policy, entries } = makePolicy({ gitGates: { emptyDiffExempt: true } })
  const { gate } = recordingCapability({ throwIn: "isEmptyDiff" })
  allows(() => policy.guardLanding("bash", "git push origin main", "s1", gate))
  const errs = entries.filter(
    (e) => e.type === "error" && /tool policy guard/.test(String(e.error)),
  )
  assert.equal(errs.length, 1)
})

/** `landingGate:false` is a no-op. */
test("guardLanding: landingGate:false is a no-op", () => {
  const { policy, entries } = makePolicy({ gitGates: { landingGate: false } })
  const { gate } = recordingCapability()
  allows(() => policy.guardLanding("bash", "git push origin main", "s1", gate))
  assert.deepEqual(entries, [], "landingGate:false journals nothing")
})

/** An empty or absent command fails open with misconfiguration telemetry. */
test("guardLanding: empty or absent command fails open", () => {
  const { policy, entries } = makePolicy()
  const { gate } = recordingCapability()
  allows(() => policy.guardLanding("bash", "", "s1", gate))
  allows(() => policy.guardLanding("bash", undefined, "s1", gate))
  const errs = entries.filter(
    (e) => e.type === "error" && /landing gate carried no command/.test(String(e.error)),
  )
  assert.equal(errs.length, 2)
})

/**
 * `gh pr create|merge` is not this guard's target: `guardLanding` keys off the
 * `git push` candidate set only. A `gh pr` deny comes from `guardBash` (a
 * configured `bashDeny` rule — the default list is empty) and its telemetry
 * from `observeLanding`; the landing gate itself journals nothing for `gh pr`.
 */
test("guardLanding: gh pr is not the landing gate's target", () => {
  const { policy, entries } = makePolicy()
  const { gate, log } = recordingCapability()
  allows(() => policy.guardLanding("bash", "gh pr create", "s1", gate))
  allows(() => policy.guardLanding("bash", "gh pr merge --squash", "s1", gate))
  assert.deepEqual(entries, [], "the landing gate is push-only")
  assert.equal(log.emptyDiff, 0, "gh pr never consults the empty-diff probe")
})

/**
 * An internal capability error fails open: the guard journals `type:"error"`
 * and never throws, so a misbehaving ledger cannot block tool calls (fail-open
 * contract).
 */
test("guardLanding: an internal capability error fails open", () => {
  const { policy, entries } = makePolicy()
  const { gate } = recordingCapability({ throwIn: "hasApproval" })
  allows(() => policy.guardLanding("bash", "git push origin main", "s1", gate))
  const errs = entries.filter(
    (e) => e.type === "error" && /tool policy guard/.test(String(e.error)),
  )
  assert.equal(errs.length, 1)
})

/**
 * The first-block `BlockError` names the landing requirement and the landing
 * trace line is written (enforce).
 */
test("guardLanding: the enforce error names the landing requirement", () => {
  const { policy } = makePolicy()
  const { gate } = recordingCapability()
  assert.throws(
    () => policy.guardLanding("bash", "git push origin main", "s1", gate),
    (e: Error) => e instanceof BlockError && e.message.includes("pushing requires a reviewer"),
  )
})

/** `isPushLanding` matches a `git push` (with global options) and rejects the
 * non-landing forms, so the evaluate-handler arm can share the exact
 * candidate set this guard enforces. */
test("isPushLanding: matches git push, rejects non-landing forms", () => {
  assert.ok(isPushLanding("git push origin main"))
  assert.ok(isPushLanding("git -C ./repo push --follow-tags"))
  assert.ok(isPushLanding("git push && git status"))
  assert.ok(!isPushLanding("git status"))
  assert.ok(!isPushLanding("git log"))
  assert.ok(!isPushLanding("git pushgraph show"))
})

/**
 * The tokenizer's backslash-escape path is exercised through `isPushLanding`: a
 * bare backslash (outside quotes) must neither split the string nor
 * mis-detect the verb — the `echo a\b` element yields `null` while the trailing
 * `git push` is still detected, routing `\` through the escape branches of both
 * `splitCommands` and `tokenizeWords`. The documented negatives hold so the
 * candidate set stays false-positive-free.
 */
test("isPushLanding: a bare backslash tokenizes without splitting, negatives hold", () => {
  // `\` outside quotes routes the escape branches; `git push` still detected.
  assert.ok(isPushLanding("echo a\\b; git push"))
  // A globally-optioned push after the escaped element still detects.
  assert.ok(isPushLanding("echo a\\b; git -C ./repo push"))
  // A backslash INSIDE quotes (the `\"` escape path) also routes the escape
  // branches without splitting or mis-detecting the trailing git push.
  assert.ok(isPushLanding('echo "a\\"b"; git push'))
  // Documented negatives: each subcommand is echo/commit/log, never push.
  assert.ok(!isPushLanding("echo remember to git push"))
  assert.ok(!isPushLanding('git commit -m "docs: git push"'))
  assert.ok(!isPushLanding("git log --grep push"))
})

/**
 * The fail-open guard: a command with no content (empty or whitespace-only) is
 * never a landing candidate, so `isPushLanding` short-circuits before the
 * tokenizer and returns false.
 */
test("isPushLanding: empty or whitespace-only commands are not pushes", () => {
  assert.ok(!isPushLanding(""))
  assert.ok(!isPushLanding("   \t\n"))
})

/**
 * A bare `git` with no subcommand (the tokenizer yields no matching verb) and a
 * separator-only command (every segment tokenizes to no words) are not pushes:
 * the `gitInvocation` fallback returns null on both, so the `.some(...)` scan is false.
 */
test("isPushLanding: a bare git verb and separator-only input are not pushes", () => {
  assert.ok(!isPushLanding("git"))
  assert.ok(!isPushLanding(";;;"))
  assert.ok(!isPushLanding("   ;;;   "))
})

/**
 * `observeLanding` journals `{type:"tool", tool:"bash", landing:true}` for a
 * `git push` and a `gh pr` candidate regardless of the landing switch
 * (telemetry is non-blocking); an empty or non-landing command journals
 * nothing.
 */
test("observeLanding: journals landing telemetry for push and gh pr", () => {
  for (const landingGate of [true, false]) {
    const { policy, entries } = makePolicy({ gitGates: { landingGate } })
    allows(() => policy.observeLanding("s1", "git push origin main"))
    allows(() => policy.observeLanding("s2", "gh pr create"))
    const lands = entries.filter((e) => e.type === "tool" && e.landing === true)
    assert.equal(lands.length, 2, "two landing telemetry entries")
  }
})

/** observeLanding is silent for an empty command, a non-string, or a non-landing command. */
test("observeLanding: empty, non-string and non-landing commands journal nothing", () => {
  const { policy, entries } = makePolicy()
  allows(() => policy.observeLanding("s1", ""))
  allows(() => policy.observeLanding("s1", undefined))
  allows(() => policy.observeLanding("s1", 42))
  allows(() => policy.observeLanding("s1", "npm test"))
  assert.deepEqual(entries, [])
})
