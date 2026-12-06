/**
 * @fileoverview Tests for the Claude Code policy head (`ccPolicyHeadFor`):
 * composition from the shared section builders (the host-specific OpenCode
 * sections absent), the conditional sections riding their config switches,
 * and the composed length staying under the Claude Code additionalContext
 * cap (10,000 chars), which the cap test pins against drift.
 */

import assert from "node:assert/strict"
import { describe, test } from "node:test"

import { ccPolicyHeadFor, orchestratorPolicyFor } from "../../src/policy/policy.ts"
import { defaultConfig } from "../../src/config/config.ts"

describe("Claude Code policy head", () => {
  test("composes the shared sections and omits the OpenCode host sections", () => {
    const head = ccPolicyHeadFor(defaultConfig({}))
    assert.match(head, /^Orchestrator policy is injected by the turnstile plugin/)
    assert.match(head, /Pipeline order: planner/)
    assert.match(head, /Continuation \(imperative\):/)
    assert.match(head, /Waivers and approvals:/)
    assert.match(head, /Plan gate:/)
    assert.match(head, /Dispatch gate:/)
    assert.match(head, /Marker parsing \(orchestrator\):/)
    assert.match(head, /Reviewer ensemble:/)
    assert.match(head, /Verification:/)
    assert.match(head, /Questions \(executor\):/)
    // The three host-specific sections never appear: their enforcement
    // surfaces (permission prompt, landing gate, trace paths) do not exist
    // on Claude Code.
    assert.ok(!head.includes("Human-approval escalation:"))
    assert.ok(!head.includes("Worktree/commit:"))
    assert.ok(!head.includes("Trace (works with the plugin off):"))
  })

  test("is strictly shorter than the full OpenCode policy", () => {
    const config = defaultConfig({})
    assert.ok(ccPolicyHeadFor(config).length < orchestratorPolicyFor(config).length)
  })

  test("the planUserReview section rides its config switch", () => {
    const off = defaultConfig({})
    assert.ok(!ccPolicyHeadFor(off).includes("User plan review:"))
    const on = { ...off, planUserReview: true }
    assert.match(ccPolicyHeadFor(on), /User plan review:/)
  })

  test("the requirementsPhase section rides its config switch", () => {
    const off = defaultConfig({})
    assert.ok(!ccPolicyHeadFor(off).includes("Requirements phase:"))
    const on = { ...off, requirementsPhase: true }
    assert.match(ccPolicyHeadFor(on), /Requirements phase:/)
  })

  test("the composed head stays under the Claude Code additionalContext cap", () => {
    // 10,000 chars is the verified cap; a longer head degrades to a
    // 2,000-char preview and the injection is lost. The maximal shape (both
    // conditional sections on) is pinned too, so future section growth
    // cannot silently push the both-on head over the cap.
    assert.ok(ccPolicyHeadFor({ ...defaultConfig({}), planUserReview: true }).length < 10_000)
    assert.ok(
      ccPolicyHeadFor({
        ...defaultConfig({}),
        planUserReview: true,
        requirementsPhase: true,
      }).length < 10_000,
    )
    assert.ok(ccPolicyHeadFor(defaultConfig({})).length < 10_000)
  })

  test("the waiver line carries the Claude Code lifecycle, not the OpenCode one", () => {
    const head = ccPolicyHeadFor(defaultConfig({}))
    assert.match(head, /recorded once per session and restored on restart/)
    assert.match(head, /no per-stage waiver allowance metering/)
    // The OpenCode lifecycle sentences describe ledger machinery CC does
    // not run; the CC head must not teach them.
    assert.ok(!head.includes("dropped on the next user prompt"))
    assert.ok(!head.includes("consumes it on the first dispatch it unlocks"))
  })
})
