/**
 * @fileoverview `normalizeMarker` tests: the single marker-text normalization
 * source strips the decoration prefix the marker regexes tolerate, so two
 * matches of the same marker line compare equal after normalization
 * regardless of leading backtick, heading, or whitespace decoration.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { GATE_RE, VERDICT_RE, normalizeMarker } from "../../src/markers/markers.ts"

const GATE_PASS = "GATE: PASS tests=3 passed=3 failed=0"
const APPROVE = "VERDICT: APPROVE crit=0 high=0 med=0 low=0"

test("normalizeMarker strips the tolerated decoration prefix", () => {
  assert.equal(normalizeMarker(`\`${GATE_PASS}`), GATE_PASS)
  assert.equal(normalizeMarker(`> ${APPROVE}`), APPROVE)
  assert.equal(normalizeMarker(`  ${GATE_PASS}`), GATE_PASS)
  assert.equal(normalizeMarker(`#* ${APPROVE}`), APPROVE)
})

test("normalizeMarker leaves a plain marker unchanged", () => {
  assert.equal(normalizeMarker(GATE_PASS), GATE_PASS)
  assert.equal(normalizeMarker(APPROVE), APPROVE)
})

test("normalizeMarker turns a decorated regex capture into the plain marker", () => {
  for (const [re, decorated, plain] of [
    [GATE_RE, `\`${GATE_PASS}`, GATE_PASS],
    [VERDICT_RE, `## ${APPROVE}`, APPROVE],
  ] as const) {
    const captured = Array.from(decorated.matchAll(re), (m) => m[0]).at(0)
    assert.ok(captured !== undefined)
    assert.equal(normalizeMarker(captured), plain)
  }
})
