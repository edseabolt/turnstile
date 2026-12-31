/**
 * @fileoverview Plan-gate-status defensive fallbacks: a hand-built scan
 * whose `names`/`decomp` list a plan its `texts` map lacks (the interface
 * permits it; the DB-backed scan builder never produces it) exercises the
 * empty-text fallbacks in the preview and impact-scope readers, so a
 * hostile or future scan shape degrades to an empty head/scope instead of
 * throwing.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { createPlanGateStatus } from "../../src/gates/plan-gate-status.ts"
import type { PlansScan } from "../../src/gates/plans-store.ts"
import { defaultConfig } from "../../src/config/config.ts"
import type { TurnstileConfig } from "../../src/util/types.ts"
import { testJournaler, tmpDir } from "../support/helpers.ts"

/** A scan naming one decomposed plan but carrying no text for it. */
function textlessScan(): PlansScan {
  return {
    key: "a.md",
    names: ["a.md"],
    decompFile: "a.md",
    decomp: new Set(["a.md"]),
    fileKeys: new Map([["a.md", "k1"]]),
    wholeFileKeys: new Map([["a.md", "w1"]]),
    texts: new Map(),
    aliases: new Map(),
    newestUpdatedAt: null,
  }
}

/** A status surface whose cache always serves the textless scan. */
function statusOverTextlessScan() {
  const config = defaultConfig({}) as TurnstileConfig
  const journaler = testJournaler(tmpDir(), { trace: false })
  const cache = { get: (_dir: string) => textlessScan() }
  return createPlanGateStatus(
    config,
    journaler,
    cache as Parameters<typeof createPlanGateStatus>[2],
  )
}

/** The preview's empty-text fallback renders an empty head, not a throw. */
test("planSummary over a textless scan falls back to an empty head", () => {
  const surfaces = statusOverTextlessScan()
  assert.deepEqual(surfaces.planSummary("/p"), { file: "a.md", head: "" })
})

/** The impact scope's empty-text fallback yields a non-none classification
 *  over an empty scope, not a throw. */
test("planImpactFor over a textless scan falls back to an empty scope", () => {
  const surfaces = statusOverTextlessScan()
  assert.notEqual(surfaces.planImpactFor("/p", "a.md", "src/gates.ts", false), "none")
})
