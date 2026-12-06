/**
 * @fileoverview Regression tests for the marker regexes' leading decoration:
 * a single quantifier over one character class. The pre-fix shape stacked two
 * quantifiers over an overlapping class, so a whitespace-heavy non-marker
 * line was quadratic to scan on unbounded child text.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { performance } from "node:perf_hooks"
import { GATE_RE, QUESTION_RE, VERDICT_RE, parseGateMarkers } from "../../src/markers/markers.ts"
import { newState } from "../../src/state/state.ts"

/** The legacy double-quantifier decoration, kept as the equivalence oracle:
 * these strings are the pre-fix language and must not be edited alongside the
 * production regexes. */
const LEGACY_GATE = "^\\s*[`>#*\\s]*GATE: (PASS|FAIL) tests=\\d+ passed=\\d+ failed=\\d+"
const LEGACY_VERDICT =
  "^\\s*[`>#*\\s]*VERDICT: (APPROVE|BLOCK) crit=\\d+ high=\\d+ med=\\d+ low=\\d+"
const LEGACY_QUESTION = "^\\s*[`>#*\\s]*QUESTION: .+"

/** Inputs pairing both regex shapes: bare marker, markdown-decorated marker,
 * whitespace-only line, marker on line 3, non-marker prose, empty string,
 * decoration crossing a newline (the class includes \s, so a match may start
 * on a prior line), and tab plus Unicode whitespace decoration. */
const CORPUS = [
  "GATE: PASS tests=1 passed=1 failed=0",
  "  > ` *GATE: FAIL tests=0 passed=0 failed=1",
  "   ",
  "intro\n\n# VERDICT: APPROVE crit=0 high=0 med=0 low=0\n\noutro",
  "no markers here",
  "",
  "  \nGATE: PASS tests=1 passed=1 failed=0",
  "\t> QUESTION: what gates the executor?",
]

/** The marker regexes stay linear on a whitespace-flooded line: a 100k-char
 * space line with no marker scans to zero matches well under the bound (the
 * pre-fix double quantifier needs seconds on the same input). */
test("marker regexes stay linear on a whitespace-flooded line", () => {
  const flood = " ".repeat(100_000) + "\n"
  for (const re of [GATE_RE, VERDICT_RE, QUESTION_RE]) {
    const t0 = performance.now()
    assert.equal([...flood.matchAll(re)].length, 0)
    assert.ok(performance.now() - t0 < 1000, `${re.source} scanned the flood in bounds`)
  }
})

/** The collapsed decoration accepts exactly the legacy language: over the
 * corpus, match indices and spans are identical between the exported regexes
 * and the pre-fix oracle sources. */
test("collapsed decoration accepts the exact legacy language", () => {
  const pairs = [
    [GATE_RE, LEGACY_GATE],
    [VERDICT_RE, LEGACY_VERDICT],
    [QUESTION_RE, LEGACY_QUESTION],
  ] as const
  for (const text of CORPUS) {
    for (const [re, legacySrc] of pairs) {
      const legacy = new RegExp(legacySrc, "gm")
      assert.deepEqual(
        [...text.matchAll(re)].map((m) => [m.index, m[0]]),
        [...text.matchAll(legacy)].map((m) => [m.index, m[0]]),
      )
    }
  }
})

/** A whitespace-flooded task delivery parses clean and fast end to end: the
 * flood costs no marker event and the real marker on a later line is still
 * observed (fail-open path unchanged). */
test("a whitespace-flooded task delivery parses clean and fast", () => {
  const state = newState()
  const t0 = performance.now()
  const events = parseGateMarkers(
    state,
    " ".repeat(100_000) + "\nGATE: PASS tests=1 passed=1 failed=0\n",
  )
  assert.ok(performance.now() - t0 < 1000)
  assert.equal(events.length, 1) // the real marker is still seen
})
