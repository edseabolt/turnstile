/**
 * @fileoverview Posture-line formatter tests: `formatPostureLine` renders the
 * one-line live posture summary — the caller-resolved mode word, each gate's
 * state (held gates name their release condition, satisfied gates render
 * bare), and the shared four-state waiver word. Cases: one line per mode
 * (armed / dormant / suspended); the fresh bucket renders every gate held;
 * a fully-credited bucket renders every gate bare; a scoped live waiver
 * renders the `ACTIVE(scope)` word; the consumed waiver renders
 * `none(consumed)`; and the line never parses as a gate or verdict marker.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { DEFAULT_REVIEW_ENSEMBLE_SIZE, formatPostureLine, newState } from "../../src/state/state.ts"
import { GATE_RE, VERDICT_RE } from "../../src/markers/markers.ts"

test("fresh bucket renders dormant with all gates held and their release conditions", () => {
  const line = formatPostureLine(newState(), "dormant", DEFAULT_REVIEW_ENSEMBLE_SIZE)
  assert.match(line, /^turnstile posture: dormant /)
  assert.match(line, /plan=PENDING\(need plan-reviewer APPROVE\)/)
  assert.match(line, /tests=RED\(need test-runner GATE PASS\)/)
  assert.match(line, /review=PENDING 0\/2\(need reviewer APPROVE\)/)
  assert.match(line, /waiver=none/)
})

test("suspended mode names the suspension over the same held gates", () => {
  const line = formatPostureLine(newState(), "suspended", DEFAULT_REVIEW_ENSEMBLE_SIZE)
  assert.match(line, /^turnstile posture: suspended /)
  assert.match(line, /plan=PENDING/)
})

test("armed mode renders for an engaged session", () => {
  assert.match(
    formatPostureLine(newState(), "armed", DEFAULT_REVIEW_ENSEMBLE_SIZE),
    /^turnstile posture: armed /,
  )
})

test("a fully-credited bucket renders every gate bare", () => {
  const s = newState()
  s.hasPlanVerdict = true
  s.hasGatePass = true
  s.hasReviewApprove = true
  s.reviewerDispatches = 2
  const line = formatPostureLine(s, "armed", DEFAULT_REVIEW_ENSEMBLE_SIZE)
  assert.match(line, /plan=APPROVED/)
  assert.match(line, /tests=GREEN/)
  assert.match(line, /review=APPROVED/)
  assert.ok(!line.includes("need"))
})

test("a live scoped waiver renders the ACTIVE(scope) word", () => {
  const s = newState()
  s.userWaiver = "waive for executor"
  s.userWaiverScope = ["executor"]
  assert.match(
    formatPostureLine(s, "armed", DEFAULT_REVIEW_ENSEMBLE_SIZE),
    /waiver=ACTIVE\(executor\)/,
  )
})

test("a consumed unscoped waiver renders none(consumed)", () => {
  const s = newState()
  s.userWaiverConsumed = true
  assert.match(
    formatPostureLine(s, "armed", DEFAULT_REVIEW_ENSEMBLE_SIZE),
    /waiver=none\(consumed\)/,
  )
})

/** A fresh bucket renders the evidence token as bare satisfaction. */
test("a fresh bucket renders evidence=FRESH", () => {
  assert.match(
    formatPostureLine(newState(), "armed", DEFAULT_REVIEW_ENSEMBLE_SIZE),
    /evidence=FRESH$/,
  )
})

/** A stamped evidence-dirty bucket renders the STALE token the landing
 *  gate's freshness arm enforces. */
test("a stamped bucket renders evidence=STALE", () => {
  const s = newState()
  s.evidenceDirtyAt = Date.now()
  assert.match(formatPostureLine(s, "armed", DEFAULT_REVIEW_ENSEMBLE_SIZE), /evidence=STALE$/)
})

test("the posture line is a single line and never parses as a marker", () => {
  const line = formatPostureLine(newState(), "armed", DEFAULT_REVIEW_ENSEMBLE_SIZE)
  assert.ok(!line.includes("\n"))
  assert.ok(line.length <= 200)
  assert.ok(!GATE_RE.test(line))
  assert.ok(!VERDICT_RE.test(line))
})

/** The posture line's ensemble count renders the configured size, not the
 *  constant: a size-3 config shows `PENDING 1/3`. */
test("the posture line renders the configured ensemble size", () => {
  const s = newState()
  s.reviewerDispatches = 1
  const line = formatPostureLine(s, "armed", 3)
  assert.match(line, /review=PENDING 1\/3\(need reviewer APPROVE\)/)
})
