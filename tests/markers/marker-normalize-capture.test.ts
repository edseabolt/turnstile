/**
 * @fileoverview Capture-time marker normalization tests: the capture helpers
 * (`parseGateMarkers` and the last-match layer it and the verdict store feed
 * from) return the canonical marker text, so journaled `marker` fields and
 * trace details carry no leading backtick, heading, quote, or whitespace
 * decoration even when the delivered text was decorated.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { newState } from "../../src/state/state.ts"
import { GATE_RE, VERDICT_RE, parseGateMarkers } from "../../src/markers/markers.ts"

const GATE_PASS = "GATE: PASS tests=1 passed=1 failed=0"
const APPROVE = "VERDICT: APPROVE crit=0 high=0 med=0 low=0"

/** A decorated gate line the regexes tolerate (leading blank line, blockquote,
 *  and backtick decoration before the marker keyword). */
const GATE_PASS_DECORATED = "  \n> `GATE: PASS tests=1 passed=1 failed=0"
/** A fenced verdict block the regexes tolerate. */
const APPROVE_FENCED = "```\nVERDICT: APPROVE crit=0 high=0 med=0 low=0\n```"

test("parseGateMarkers returns the canonical marker for a decorated gate line", () => {
  const s = newState()
  const events = parseGateMarkers(s, GATE_PASS_DECORATED, GATE_RE, VERDICT_RE)
  assert.equal(events.length, 1)
  assert.equal(events[0]!.kind, "gate")
  assert.equal(events[0]!.marker, GATE_PASS)
  assert.equal(s.hasGatePass, true)
})

test("parseGateMarkers returns the canonical marker for a fenced verdict block", () => {
  const s = newState()
  const events = parseGateMarkers(s, APPROVE_FENCED, GATE_RE, VERDICT_RE)
  assert.equal(events.length, 1)
  assert.equal(events[0]!.kind, "verdict")
  assert.equal(events[0]!.marker, APPROVE)
})

test("a decorated gate marker denied authority emits a suppressed event with the canonical marker", () => {
  const s = newState()
  const deny = (): boolean => false
  const events = parseGateMarkers(
    s,
    GATE_PASS_DECORATED,
    GATE_RE,
    VERDICT_RE,
    "",
    GATE_PASS_DECORATED,
    undefined,
    undefined,
    undefined,
    deny,
  )
  assert.equal(events.length, 1)
  assert.equal(events[0]!.authority, "suppressed")
  assert.equal(events[0]!.kind, "gate")
  assert.equal(events[0]!.marker, GATE_PASS)
  assert.equal(s.hasGatePass, false, "a denied gate sets no flag")
})
