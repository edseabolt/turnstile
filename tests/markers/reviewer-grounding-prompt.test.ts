/**
 * @fileoverview Grounding re-prompt text tests: the ungrounded-APPROVE
 * re-prompt asks for a citation of the verified gate pass or test run
 * (never a re-review), carries the marker example, and strips marker lines
 * from the quoted prior-output tail so no counts can be copied from it.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { defaultConfig } from "../../src/config/config.ts"
import { GATE_RE, reviewerGroundingRetryPrompt, VERDICT_RE } from "../../src/markers/markers.ts"

test("the grounding prompt asks for a citation, never a re-review", () => {
  const text = reviewerGroundingRetryPrompt(
    defaultConfig().agents,
    "reviewer",
    GATE_RE,
    VERDICT_RE,
    "",
  )
  assert.match(text, /cite the verified gate pass/)
  assert.match(text, /Do not re-review or start new work/)
  assert.match(text, /VERDICT: BLOCK with the/)
  assert.match(text, /tests=N counts/)
})

test("the grounding prompt strips marker lines from the quoted tail", () => {
  const text = reviewerGroundingRetryPrompt(
    defaultConfig().agents,
    "reviewer",
    GATE_RE,
    VERDICT_RE,
    "some finding text\nVERDICT: APPROVE crit=0 high=0 med=0 low=0\nGATE: PASS tests=9 passed=9 failed=0",
  )
  // The marker example stays (it names the marker to restate), but the
  // quoted tail carries no marker lines to copy counts from.
  assert.match(text, /some finding text/)
  assert.equal(text.split("VERDICT: APPROVE crit=").length - 1, 1)
  assert.doesNotMatch(text, /GATE: PASS tests=9/)
})

test("a second reviewer-set member gets the VERDICT marker example", () => {
  const agents = defaultConfig().agents
  agents.reviewerSet = ["reviewer", "reviewer2"]
  const text = reviewerGroundingRetryPrompt(agents, "reviewer2", GATE_RE, VERDICT_RE, "")
  assert.match(text, /Your marker: `VERDICT: APPROVE crit=<n> high=<n> med=<n> low=<n>`\./)
  assert.doesNotMatch(text, /crit=\d/)
})
