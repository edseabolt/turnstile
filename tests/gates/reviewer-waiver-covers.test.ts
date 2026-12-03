/**
 * @fileoverview Unit pins for `reviewerWaiverCovers` (`src/gates/
 * gates-common.ts`): the one waiver-coverage decision shared by the reviewer
 * dispatch gate and the landing gate. The stage list is the effective
 * reviewer set, so an unscoped waiver covers both gates, a waiver naming any
 * configured reviewer covers both, and an executor-scoped waiver covers
 * neither.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { reviewerWaiverCovers } from "../../src/gates/gates-common.ts"
import { defaultConfig } from "../../src/config/config.ts"
import { newState } from "../../src/state/state.ts"
import type { GateState } from "../../src/util/types.ts"

/** Seeds waiver fields onto a fresh gate state. */
function stateWith(waiver: string, scope: string[]): GateState {
  const s = newState()
  s.userWaiver = waiver
  s.userWaiverScope = scope
  return s
}

/** The configured agents the stage list derives from. */
const AGENTS = defaultConfig({}).agents

test("reviewerWaiverCovers: an unscoped live waiver covers the reviewer-gate family", () => {
  assert.equal(reviewerWaiverCovers(stateWith("w", []), AGENTS), true)
})

test("reviewerWaiverCovers: a waiver naming a configured reviewer covers the family", () => {
  assert.equal(reviewerWaiverCovers(stateWith("w", [AGENTS.reviewer]), AGENTS), true)
})

test("reviewerWaiverCovers: an executor-scoped waiver covers neither gate", () => {
  assert.equal(reviewerWaiverCovers(stateWith("w", ["executor"]), AGENTS), false)
})

test("reviewerWaiverCovers: an absent waiver covers nothing", () => {
  assert.equal(reviewerWaiverCovers(stateWith("", []), AGENTS), false)
})
