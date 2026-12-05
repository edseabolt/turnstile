/**
 * @fileoverview Producer-identity stamping tests over the verdict-capture
 * concern: a `gate` and a `verdict` journal row carry `host` plus the
 * producing child's observed `model` when one was recorded, and an unknown
 * model omits the `model` field (never an empty string) while `host` stays.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { GATE_RE, VERDICT_RE } from "../../src/markers/markers.ts"
import {
  createVerdictCapture,
  type VerdictCaptureState,
} from "../../src/dispatch/verdict-capture.ts"
import { createEvidenceTracker } from "../../src/policy/evidence.ts"
import { createLoopGuard } from "../../src/policy/loop-guard.ts"
import { defaultConfig } from "../../src/config/config.ts"
import { newState } from "../../src/state/state-carry.ts"
import type { GateState, TurnstileConfig } from "../../src/util/types.ts"

/** A pass-through parent resolver: every raw session resolves to itself. */
const identityParent = (raw: string): string => raw

/**
 * Builds a minimal verdict-capture state with a seeded producer identity:
 * the host is stamped on every row and only `c1` has an observed model.
 * @param models The session→model map to resolve against.
 * @returns The state plus the journal-row collector.
 */
function makeState(models: Map<string, string>): {
  st: VerdictCaptureState
  rows: Array<Record<string, unknown>>
  state: GateState
} {
  const config = defaultConfig({}) as TurnstileConfig
  const rows: Array<Record<string, unknown>> = []
  const state = newState()
  const st: VerdictCaptureState = {
    config,
    journaler: {
      journal: (entry: Record<string, unknown>): void => {
        rows.push(entry)
      },
      traceEvent: (): void => {},
    } as unknown as VerdictCaptureState["journaler"],
    ledger: {
      parentOf: identityParent,
      state: (): GateState => state,
    } as unknown as VerdictCaptureState["ledger"],
    gateRe: GATE_RE,
    verdictRe: VERDICT_RE,
    evidence: createEvidenceTracker(config, identityParent),
    loopGuard: createLoopGuard(config),
    taskWindows: new Map([["p1", 0]]),
    markerKindAllowed: (): ((kind: "gate" | "verdict") => boolean) => (): boolean => true,
    emitterAgent: (): string => "reviewer",
    host: "testhost",
    resolveSessionModel: (sessionID: string): string => models.get(sessionID) ?? "",
    markTaskComplete: (): void => {},
    planEchoText: (): string => "",
  }
  return { st, rows, state }
}

/** Parses one marker text through the built state (a distinct dedup scope
 *  per call, mirroring the per-delivery scope the delivery path uses). */
function parse(st: VerdictCaptureState, text: string, n = 0): void {
  createVerdictCapture(st).parseMarkers(text, "c1", "task-result", `d${n}`)
}

/** A gate row stamps the host and the child's observed model. */
test("a gate row stamps the host and the child's observed model", () => {
  const { st, rows } = makeState(new Map([["c1", "oQ/GLM-test"]]))
  parse(st, "GATE: PASS tests=1 passed=1 failed=0\n", 1)
  const gate = rows.find((r) => r.type === "gate")
  assert.ok(gate)
  assert.equal(gate.host, "testhost")
  assert.equal(gate.model, "oQ/GLM-test")
})

/** A verdict row stamps the host and the child's observed model. */
test("a verdict row stamps the host and the child's observed model", () => {
  const { st, rows } = makeState(new Map([["c1", "oQ/GLM-test"]]))
  parse(st, "VERDICT: APPROVE crit=0 high=0 med=0 low=0\n", 1)
  const verdict = rows.find((r) => r.type === "verdict")
  assert.ok(verdict)
  assert.equal(verdict.host, "testhost")
  assert.equal(verdict.model, "oQ/GLM-test")
  assert.equal(verdict.agent, "reviewer")
})

/** An unrecorded model omits the field; the host stays. */
test("an unknown model omits the field while the host stays", () => {
  const { st, rows } = makeState(new Map())
  parse(st, "GATE: FAIL tests=1 passed=0 failed=1\n", 1)
  parse(st, "VERDICT: BLOCK crit=1 high=0 med=0 low=0\n", 2)
  for (const type of ["gate", "verdict"]) {
    const row = rows.find((r) => r.type === type)
    assert.ok(row)
    assert.equal(row.host, "testhost")
    assert.equal("model" in row, false)
  }
})
