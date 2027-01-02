/**
 * @fileoverview Marker-echo suppression tests: the pure
 * `stripEchoedMarkerLines` helper that removes plan-echoed marker lines from
 * plan-reviewer output before the live parse. A marker line is dropped only
 * when it matches a marker regex, appears verbatim (trimmed) in the plan
 * text, and carries plan context (an adjacent output line is also a plan
 * line); a marker-shaped line quoted standalone is the emitter's own output
 * and survives, and a blank output line never counts as plan adjacency.
 * Covers both sides of every helper decision: empty untrusted
 * text, marker-shaped vs ordinary echoed lines, adjacency on both sides,
 * verbatim vs differing counts, GATE vs VERDICT kinds, and trimmed matches.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { GATE_RE, VERDICT_RE } from "../../src/markers/markers.ts"
import { stripEchoedMarkerLines } from "../../src/markers/gate-markers-parse.ts"

const APPROVE = "VERDICT: APPROVE crit=0 high=0 med=0 low=0"
const BLOCK = "VERDICT: BLOCK crit=1 high=0 med=0 low=0"
const PASS = "GATE: PASS tests=1 passed=1 failed=0"

/**
 * An echoed APPROVE run (plan line above) after a genuine BLOCK is dropped;
 * the BLOCK survives latest-wins.
 */
test("drops a plan-echoed verdict line but keeps the genuine one", () => {
  const plan = `## Decomposition\nhead\n${APPROVE}\n`
  const out = stripEchoedMarkerLines(`${BLOCK}\nhead\n${APPROVE}`, plan, GATE_RE, VERDICT_RE)
  assert.equal(out, BLOCK + "\nhead")
})

/** Empty untrusted text is a no-op. */
test("empty untrusted text is a no-op", () => {
  const text = `${BLOCK}\n${APPROVE}`
  assert.equal(stripEchoedMarkerLines(text, "", GATE_RE, VERDICT_RE), text)
})

/** An ordinary (non-marker) plan line quoted back is kept. */
test("keeps an ordinary plan line quoted in the output", () => {
  const plan = "## Decomposition\n- implement chunk-1\n"
  const text = "I will implement chunk-1 next.\n- implement chunk-1\n"
  assert.equal(stripEchoedMarkerLines(text, plan, GATE_RE, VERDICT_RE), text)
})

/** A marker line whose counts differ from the plan's is the reviewer's own. */
test("keeps a verdict line absent from the plan content", () => {
  const plan = `plan body\n${APPROVE}\n`
  const out = stripEchoedMarkerLines(BLOCK, plan, GATE_RE, VERDICT_RE)
  assert.equal(out, BLOCK)
})

/** An echoed GATE line with an adjacent plan line is dropped. */
test("drops an echoed GATE line followed by another plan line", () => {
  const plan = `checks\n${PASS}\ntail\n`
  const out = stripEchoedMarkerLines(`${PASS}\ntail`, plan, GATE_RE, VERDICT_RE)
  assert.equal(out, "tail")
})

/** A standalone verdict identical to a plan-quoted canonical example survives. */
test("keeps a standalone verdict identical to a plan-quoted canonical example", () => {
  const plan = `${APPROVE}\n`
  assert.equal(stripEchoedMarkerLines(APPROVE, plan, GATE_RE, VERDICT_RE), APPROVE)
})

/** The trimmed form matches: a decorated echo with plan context is still dropped. */
test("drops an echo indented in the output when a plan line is adjacent", () => {
  const plan = `${APPROVE}\ntail\n`
  const out = stripEchoedMarkerLines(`  ${APPROVE}\ntail`, plan, GATE_RE, VERDICT_RE)
  assert.equal(out, "tail")
})

/**
 * A mixed echo block is dropped when each echoed marker has an adjacent plan
 * line; non-plan lines around the block survive.
 */
test("drops a mixed echo block and keeps non-echoed lines around it", () => {
  const plan = `head\n${PASS}\n${APPROVE}\ntail\n`
  const text = `before\n${PASS}\n${APPROVE}\nafter\n`
  const out = stripEchoedMarkerLines(text, plan, GATE_RE, VERDICT_RE)
  assert.equal(out, "before\nafter\n")
})

/**
 * A blank output line carries no plan context, so a verdict separated from
 * plan text only by blank lines is the emitter's own output and survives.
 */
test("blank line between prose and verdict does not count as plan adjacency", () => {
  const plan = "# Plan\n\nExample:\nVERDICT: APPROVE crit=0 high=0 med=0 low=0\n"
  const out = "analysis of the plan\n\nVERDICT: APPROVE crit=0 high=0 med=0 low=0"
  assert.equal(stripEchoedMarkerLines(out, plan, GATE_RE, VERDICT_RE), out)
})
