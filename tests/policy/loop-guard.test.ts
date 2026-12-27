/**
 * @fileoverview Loop-guard boundary tests: target normalization (stable
 * serialization, dedup+sort, marker fallback), per-kind cycle accumulation,
 * the test-kind snapshot semantics (including the evidence-growth drift
 * branch), clearing (task-scoped and per-kind), and the LRU bound.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { defaultConfig } from "../../src/config/config.ts"
import {
  createLoopGuard,
  describeReviewTarget,
  describeTarget,
  describeToolTarget,
  evaluateToolLoop,
  normalizeReviewTarget,
  normalizeTarget,
  normalizeToolTarget,
  toolLoopSuspensionRows,
  type LoopCycle,
} from "../../src/policy/loop-guard.ts"

/** Builds one cycle record for the given target hash. */
function mk(target: string): LoopCycle {
  return { target, text: "t", count: 0 }
}

/** Identical tool calls hash equal; any arg value or tool difference splits. */
test("identical tool calls accumulate; any arg difference splits the target", () => {
  const a = normalizeToolTarget("bash", { command: "npm test" })
  assert.equal(a, normalizeToolTarget("bash", { command: "npm test" }))
  assert.equal(a, normalizeToolTarget("bash", { command: "npm test", extra: undefined }))
  assert.notEqual(a, normalizeToolTarget("bash", { command: "npm test --watch" }))
  assert.notEqual(a, normalizeToolTarget("read", { command: "npm test" }))
})

/** Key-order difference in args hashes equal (stable serialization). */
test("key-order difference in args hashes equal", () => {
  assert.equal(
    normalizeToolTarget("edit", { filePath: "a.ts", old: "x" }),
    normalizeToolTarget("edit", { old: "x", filePath: "a.ts" }),
  )
})

/** Nested args serialize stably too (recursive key sort). */
test("nested args key-order difference hashes equal", () => {
  assert.equal(
    normalizeToolTarget("bash", { cmd: "x", opts: { a: 1, b: [1, 2] } }),
    normalizeToolTarget("bash", { opts: { b: [1, 2], a: 1 }, cmd: "x" }),
  )
})

/** Array order is significant (arrays keep order). */
test("array order difference hashes different", () => {
  assert.notEqual(
    normalizeToolTarget("bash", { files: ["a", "b"] }),
    normalizeToolTarget("bash", { files: ["b", "a"] }),
  )
})

/** Tool cycles accumulate per session; kinds count independently. */
test("tool cycles accumulate per session; kinds count independently", () => {
  const lg = createLoopGuard({ ...defaultConfig({}) })
  assert.equal(lg.recordCycle("tool", "c1", mk("t")), 1)
  assert.equal(lg.recordCycle("tool", "c1", mk("t")), 2)
  assert.equal(lg.recordCycle("tool", "c2", mk("t")), 1)
  assert.equal(lg.recordCycle("test", "c1", mk("t")), 1)
  assert.equal(lg.cycle("tool", "c1")?.count, 2)
  assert.equal(lg.cycle("tool", "c3"), null)
})

/** Test-kind snapshot: evidence growth between FAILs still accumulates on the
 *  snapshot key; a differing hash is skipped without re-keying. */
test("test-kind snapshot: evidence growth between FAILs still accumulates on the snapshot key", () => {
  const lg = createLoopGuard({ ...defaultConfig({}) })
  // First FAIL: snapshot stores this hash, count starts.
  const snap = normalizeTarget(["a.test.ts"], ["src/x.ts"], "GATE: FAIL")
  assert.equal(lg.recordTestCycle("p", { target: snap, text: "t", count: 0 }), 1)
  // The task's change set grew: the recomputed target hashes differently.
  const grown = normalizeTarget(["a.test.ts", "b.test.ts"], ["src/x.ts", "src/y.ts"], "GATE: FAIL")
  assert.notEqual(grown, snap)
  assert.equal(lg.recordTestCycle("p", { target: grown, text: "t", count: 0 }), 1) // skipped, no re-key
  assert.equal(lg.recordTestCycle("p", { target: snap, text: "t", count: 0 }), 2) // equal: increments
  assert.equal(lg.cycle("test", "p")?.target, snap)
})

/** A first-sight APPROVE-style clear (clearKind test) resets the snapshot so
 *  a later FAIL starts a fresh series at 1. */
test("clearKind test resets the snapshot and the counter", () => {
  const lg = createLoopGuard({ ...defaultConfig({}) })
  const snap = normalizeTarget([], [], "GATE: FAIL")
  assert.equal(lg.recordTestCycle("p", mk(snap)), 1)
  lg.clearKind("test", "p")
  assert.equal(lg.cycle("test", "p"), null)
  assert.equal(lg.recordTestCycle("p", mk(snap)), 1)
})

/** clearTaskScoped clears test and review but not tool. */
test("clearTaskScoped clears test and review, not tool", () => {
  const lg = createLoopGuard({ ...defaultConfig({}) })
  lg.recordCycle("tool", "p", mk("t"))
  lg.recordCycle("test", "p", mk("t"))
  lg.recordCycle("review", "p", mk("t"))
  lg.clearTaskScoped("p")
  assert.equal(lg.cycle("tool", "p")?.count, 1)
  assert.equal(lg.cycle("test", "p"), null)
  assert.equal(lg.cycle("review", "p"), null)
})

/** clearKind on the tool kind clears only that session's tool counters. */
test("clearKind tool clears only that session's tool counters", () => {
  const lg = createLoopGuard({ ...defaultConfig({}) })
  lg.recordCycle("tool", "a", mk("t"))
  lg.recordCycle("tool", "b", mk("t"))
  lg.clearKind("tool", "a")
  assert.equal(lg.cycle("tool", "a"), null)
  assert.equal(lg.cycle("tool", "b")?.count, 1)
})

/** Review targets: identical marker sets hash equal; differing sets differ. */
test("normalizeReviewTarget dedups and sorts; identical sets hash equal", () => {
  const a = normalizeReviewTarget(["VERDICT: BLOCK crit=1", "VERDICT: BLOCK crit=1"])
  assert.equal(a, normalizeReviewTarget(["VERDICT: BLOCK crit=1"]))
  assert.notEqual(a, normalizeReviewTarget(["VERDICT: BLOCK crit=2"]))
})

/** normalizeTarget dedups, sorts, and falls back to the marker when empty. */
test("normalizeTarget dedups and sorts tokens; empty falls back to the marker", () => {
  const a = normalizeTarget(["b.test.ts", "a.test.ts"], ["src/x.ts", "src/x.ts"], "GATE: FAIL")
  assert.equal(a, normalizeTarget(["a.test.ts"], ["src/x.ts", "b.test.ts"], "GATE: FAIL"))
  assert.equal(
    normalizeTarget([], [], "GATE: FAIL tests=1"),
    normalizeTarget([], [], "GATE: FAIL tests=1"),
  )
  assert.notEqual(
    normalizeTarget([], [], "GATE: FAIL tests=1"),
    normalizeTarget([], [], "GATE: FAIL tests=2"),
  )
})

/** describeTarget renders up to three sorted tokens; empty renders the phrase. */
test("describeTarget renders three tokens max; empty renders the fixed phrase", () => {
  assert.equal(describeTarget(["c.ts", "a.ts", "b.ts", "d.ts"], []), "a.ts, b.ts, c.ts")
  assert.equal(describeTarget([], ["src/x.ts"]), "src/x.ts")
  assert.equal(describeTarget([], []), "the same gate marker")
})

/** describeReviewTarget and describeToolTarget render their fixed phrases. */
test("describeReviewTarget and describeToolTarget render fixed phrases", () => {
  assert.equal(describeReviewTarget(), "an identical VERDICT: BLOCK verdict")
  assert.equal(describeToolTarget("bash"), "the same bash call with identical arguments")
})

/** The LRU bound evicts the oldest sessions past maxSessions. */
test("the session store evicts past maxSessions", () => {
  const cfg = { ...defaultConfig({}), maxSessions: 2 }
  const lg = createLoopGuard(cfg)
  lg.recordCycle("tool", "s1", mk("t"))
  lg.recordCycle("tool", "s2", mk("t"))
  lg.recordCycle("tool", "s3", mk("t"))
  assert.equal(lg.cycle("tool", "s1"), null)
  assert.equal(lg.cycle("tool", "s3")?.count, 1)
})

/** A maxSessions cap of 0 empties the stores (the evictTo contract). */
test("a zero session cap empties the stores", () => {
  const lg = createLoopGuard({ ...defaultConfig({}), maxSessions: 0 })
  lg.recordCycle("tool", "s1", mk("t"))
  assert.equal(lg.cycle("tool", "s1"), null)
})

/** Nullish tool args normalize like an empty args object. */
test("normalizeToolTarget treats nullish args as an empty object", () => {
  assert.equal(normalizeToolTarget("bash", undefined), normalizeToolTarget("bash", {}))
  assert.equal(normalizeToolTarget("bash", null), normalizeToolTarget("bash", {}))
})

/** cycleFor returns the live cycle for one target, null when uncounted. */
test("cycleFor returns the per-target cycle or null", () => {
  const lg = createLoopGuard({ ...defaultConfig({}) })
  assert.equal(lg.cycleFor("tool", "c1", "t"), null)
  lg.recordCycle("tool", "c1", mk("t"))
  assert.equal(lg.cycleFor("tool", "c1", "t")?.count, 1)
  assert.equal(lg.cycleFor("tool", "c1", "other"), null)
  assert.equal(lg.cycleFor("tool", "c2", "t"), null)
})

/** evaluateToolLoop passes at or below the threshold. */
test("evaluateToolLoop passes at or below the threshold", () => {
  assert.deepEqual(evaluateToolLoop(null, 8, 8), { action: "pass" })
  assert.deepEqual(evaluateToolLoop({ target: "t", text: "x", count: 3 }, 4, 8), {
    action: "pass",
  })
})

/** evaluateToolLoop suspends the first time the recorded count passes. */
test("evaluateToolLoop suspends on the first past-threshold count", () => {
  assert.deepEqual(evaluateToolLoop(null, 9, 8), {
    action: "suspend",
    latched: false,
    count: 9,
    threshold: 8,
  })
})

/** evaluateToolLoop latches a prior suspension without re-counting. */
test("evaluateToolLoop latches a prior suspension without re-counting", () => {
  assert.deepEqual(evaluateToolLoop({ target: "t", text: "x", count: 9 }, 9, 8), {
    action: "suspend",
    latched: true,
    count: 9,
    threshold: 8,
  })
})

/** toolLoopSuspensionRows emits the loop-suspended row then the blocked row. */
test("toolLoopSuspensionRows emits the two suspension rows in order", () => {
  assert.deepEqual(
    toolLoopSuspensionRows({
      sessionID: "s1",
      tool: "bash",
      target: "abc123",
      count: 9,
      threshold: 8,
    }),
    [
      {
        type: "loop-suspended",
        sessionID: "s1",
        kind: "tool",
        tool: "bash",
        target: "abc123",
        cycles: 9,
        threshold: 8,
      },
      {
        type: "blocked",
        sessionID: "s1",
        tool: "bash",
        reason: "tool-loop-suspended",
        kind: "tool",
        target: "abc123",
        cycles: 9,
        threshold: 8,
      },
    ],
  )
})
