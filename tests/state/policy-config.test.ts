/**
 * @fileoverview Orchestrator policy builder tests: the configured loop caps,
 * dispatch budget, prompt markers, and metrics directory interpolate verbatim
 * into the injected text (the default digits are absent once customized),
 * the default build keeps the documented two-paragraph / eleven-section
 * shape with the default digits, and the text stays echo-safe at custom
 * values (every backticked GATE/VERDICT template parses only after `<n>`
 * substitution; the raw text never parses into a marker).
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { GATE_RE, VERDICT_RE, parseGateMarkers } from "../../src/markers/markers.ts"
import { newState } from "../../src/state/state.ts"
import { expectedPolicy } from "../support/helpers.ts"

/** 1. Customized caps and the dispatch budget appear verbatim in the text,
 *  and the default digits are absent from a customized build. */
test("policy config: custom caps and the dispatch budget interpolate verbatim", () => {
  const policy = expectedPolicy({
    maxReviewerRounds: 5,
    maxPlannerRounds: 7,
    maxPlanReviewerRounds: 1,
    maxTestRunnerRounds: 9,
    maxTotalDispatches: 40,
  })
  assert.ok(policy.includes("max 5 reviewer dispatches"), "the reviewer cap is interpolated")
  assert.ok(
    policy.includes("(5 waiver-unblocked dispatches)"),
    "the reviewer waiver allowance is interpolated",
  )
  assert.ok(policy.includes("(7/1/9)"), "the per-stage caps are interpolated")
  assert.ok(
    policy.includes("total dispatch budget (40)"),
    "the total dispatch budget is interpolated",
  )
  assert.ok(!policy.includes("max 2 reviewer dispatches"), "the default reviewer cap is absent")
  assert.ok(!policy.includes("(3/3/4)"), "the default per-stage caps are absent")
  assert.ok(!policy.includes("(16)"), "the default dispatch budget is absent")
})

/** 2. Custom waiver and approval markers replace the defaults everywhere the
 *  text names them (the waivers line and the plan-gate line). */
test("policy config: custom waiver and approval markers replace the defaults", () => {
  const policy = expectedPolicy({ waiverMarker: "WAIVE:", approvalMarker: "APPROVE PLAN:" })
  assert.ok(policy.includes("`WAIVE: <your words>`"), "the custom waiver marker is interpolated")
  assert.ok(
    policy.includes("`APPROVE PLAN: <your words>`"),
    "the custom approval marker is interpolated",
  )
  assert.ok(
    policy.includes("a `APPROVE PLAN:` in the user's prompt"),
    "the plan gate names the custom approval marker",
  )
  assert.ok(policy.includes("or a `WAIVE:` waiver"), "the plan gate names the custom waiver marker")
  assert.ok(!policy.includes("USER WAIVER:"), "the default waiver marker is absent")
  assert.ok(!policy.includes("PLAN APPROVED:"), "the default approval marker is absent")
})

/** 3. The configured turnstile home anchors the trace section's SQLite
 *  journal reference and the plugin-off `trace` append; the retired
 *  gate-events.log protocol and the stale tilde literal are gone from the
 *  text. */
test("policy config: the trace section anchors the SQLite journal at the custom home", () => {
  const dir = "/srv/turnstile/metrics"
  const policy = expectedPolicy({ home: dir })
  assert.ok(
    policy.includes(`the SQLite journal under ${dir}`),
    "the trace section anchors the journal at the configured home",
  )
  assert.ok(
    policy.includes("`opencode-turnstile trace --agent <agent> --event <event>"),
    "the plugin-off trace append names the trace subcommand",
  )
  assert.ok(!policy.includes("gate-events.log"), "the retired trace file protocol is gone")
  assert.ok(!policy.includes("turnstile.jsonl"), "the retired JSONL paths are gone")
  assert.ok(!policy.includes("~/.local/share"), "the tilde literal is gone")
})

/** 4. The default build keeps the documented shape: an opening paragraph, a
 *  blank line, then twelve section lines in pipeline order, and the default
 *  enforcement digits render. */
test("policy config: the default build keeps the two-paragraph, twelve-section shape", () => {
  const policy = expectedPolicy()
  const paragraphs = policy.split("\n\n")
  assert.equal(paragraphs.length, 2, "exactly one blank line separates the paragraphs")
  const [opening, body] = paragraphs
  assert.ok(opening, "the opening paragraph is present")
  assert.ok(body, "the section body is present")
  const lines = body!.split("\n")
  assert.equal(lines.length, 12, "one line per section")
  const labels = [
    "Pipeline order:",
    "Continuation (imperative):",
    "Waivers and approvals:",
    "Plan gate:",
    "Human-approval escalation:",
    "Dispatch gate:",
    "Marker parsing (orchestrator):",
    "Reviewer ensemble:",
    "Worktree/commit:",
    "Trace:",
    "Verification:",
    "Questions (executor):",
  ]
  lines.forEach((line, i) => {
    assert.ok(line.startsWith(labels[i]!), `section ${i + 1} is ${labels[i]}`)
  })
  assert.ok(policy.includes("max 2 reviewer dispatches"), "the default reviewer cap renders")
  assert.ok(
    policy.includes("(2 waiver-unblocked dispatches)"),
    "the default reviewer allowance renders",
  )
  assert.ok(policy.includes("(3/3/4)"), "the default per-stage caps render")
  assert.ok(policy.includes("total dispatch budget (16)"), "the default budget renders")
})

/** 5. Echo-safety at custom values: every backticked GATE/VERDICT template
 *  still parses after `<n>` substitution, and the raw text — now carrying
 *  custom numeric caps — never parses into a marker. */
test("policy config: the text stays echo-safe with custom numeric values", () => {
  const policy = expectedPolicy({
    maxReviewerRounds: 7,
    maxPlannerRounds: 11,
    maxPlanReviewerRounds: 13,
    maxTestRunnerRounds: 17,
    maxTotalDispatches: 23,
  })
  // Mirror scripts/check-markers.mjs: strip the `g` flag for stateful .test,
  // extract each backticked GATE:/VERDICT: template, substitute <n>→1, and
  // assert it parses under its canonical regex.
  const gateRe = new RegExp(GATE_RE.source)
  const verdictRe = new RegExp(VERDICT_RE.source)
  const templates = [...policy.matchAll(/`((?:GATE|VERDICT): [^\n`]*)`/g)]
  assert.ok(templates.length >= 1, "the policy carries GATE/VERDICT templates")
  for (const m of templates) {
    const line = m[1]!.replaceAll("<n>", "1")
    const re = line.startsWith("GATE") ? gateRe : verdictRe
    assert.ok(re.test(line), `template parses after substitution: ${line.slice(0, 40)}`)
  }
  const echoed = parseGateMarkers(newState(), policy, GATE_RE, VERDICT_RE)
  assert.equal(echoed.length, 0, "the raw text never parses into a marker")
})

/** 6. The plan gate names the configured plans dir: the default build
 *  interpolates `.opencode/plans` and a custom value replaces it verbatim
 *  (no stale default left behind). */
test("policy config: the plan gate names the configured plans dir", () => {
  const policy = expectedPolicy()
  assert.ok(
    policy.includes("Plans live in `.opencode/plans` (your `plansDir` config)"),
    "the default plans dir renders in the plan gate",
  )
  const custom = expectedPolicy({ plansDir: "docs/plans" })
  assert.ok(custom.includes("Plans live in `docs/plans`"), "the custom plans dir renders verbatim")
  assert.ok(!custom.includes("`.opencode/plans` (your"), "no stale default remains")
})

/** 7. The Worktree/commit line carries the evidence-refresh rule: the
 *  executor is told to re-emit and commit the .turnstile/ pair before every
 *  push that adds commits to an open PR. */
test("policy config: the worktree/commit line instructs the evidence refresh", () => {
  const policy = expectedPolicy()
  const line = policy.split("\n").find((l) => l.startsWith("Worktree/commit:"))
  assert.ok(line!.includes("before every push that adds commits to an open PR"))
  assert.ok(line!.includes(".turnstile/evidence.json"))
})

/** The Reviewer ensemble line states the distinct-identity requirement only
 *  under an active diversity mode, naming the configured axis. */
test("policy config: the ensemble line names the diversity requirement per mode", () => {
  const defaultLine = expectedPolicy()
    .split("\n")
    .find((l) => l.startsWith("Reviewer ensemble:"))
  assert.ok(
    !defaultLine!.includes("reviewEnsembleDiversity"),
    "the default build carries no diversity clause",
  )
  for (const [mode, axis] of [
    ["agent", "distinct agents"],
    ["model", "distinct models"],
  ] as const) {
    const line = expectedPolicy({ reviewEnsembleDiversity: mode })
      .split("\n")
      .find((l) => l.startsWith("Reviewer ensemble:"))
    assert.ok(
      line!.includes(`reviewEnsembleDiversity: "${mode}"`),
      `the ${mode} clause names the configured mode`,
    )
    assert.ok(line!.includes(axis), `the ${mode} clause names the axis`)
    assert.ok(
      line!.startsWith("Reviewer ensemble:") && line!.includes("Dispatch the two ensemble reviews"),
      `the ${mode} clause leads with the dispatch instruction`,
    )
    assert.ok(line!.includes("never the same"), `the ${mode} clause forbids a duplicate identity`)
  }
})

/** The Marker parsing line names the `loop-suspended` journal row and the
 *  re-dispatch refusal: a suspended child is not re-dispatched without a
 *  changed dispatch prompt. */
test("policy config: the marker parsing line names the loop-suspended row and the re-dispatch refusal", () => {
  const policy = expectedPolicy()
  const line = policy.split("\n").find((l) => l.startsWith("Marker parsing (orchestrator):"))
  assert.ok(line, "the marker parsing section is present")
  assert.ok(
    line!.includes("A `loop-suspended` journal row means a child (or this session) repeated"),
    "the clause names the loop-suspended journal row",
  )
  assert.ok(
    line!.includes("past its threshold: do not re-dispatch a child so suspended"),
    "the clause carries the re-dispatch refusal",
  )
})
