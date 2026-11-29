/**
 * @fileoverview Producer-identity boundary tests: `producerStamp` shapes the
 * optional `{host?, model?}` spread (empty fields omitted, never journaled
 * as empty strings) and `createSessionIdentity` records/resolves the
 * session→model map with bounded eviction and empty-value no-ops.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import { createSessionIdentity, producerStamp } from "../../src/dispatch/session-identity.ts"

/** The stamp omits both fields when the host is unknown (legacy rows). */
test("producerStamp omits every field when the host is empty", () => {
  assert.deepEqual(producerStamp("", ""), {})
  assert.deepEqual(producerStamp("", "m"), {})
})

/** The stamp carries the host alone when the model is unresolvable. */
test("producerStamp carries only the host when the model is empty", () => {
  assert.deepEqual(producerStamp("h", ""), { host: "h" })
})

/** The stamp carries both fields when both are known. */
test("producerStamp carries host and model when both are known", () => {
  assert.deepEqual(producerStamp("h", "m"), { host: "h", model: "m" })
})

/** A recorded session resolves its model; an unknown one resolves "". */
test("resolve returns the recorded model and empty for an unknown session", () => {
  const id = createSessionIdentity(8)
  assert.equal(id.resolve("c1"), "")
  id.record("c1", "m1")
  assert.equal(id.resolve("c1"), "m1")
  assert.equal(id.resolve("c2"), "")
})

/** An empty model ID records nothing (no empty value, no eviction churn). */
test("record ignores an empty model ID or session ID", () => {
  const id = createSessionIdentity(8)
  id.record("c1", "")
  assert.equal(id.resolve("c1"), "")
  id.record("", "m1")
  assert.equal(id.resolve(""), "")
})

/** A re-recorded session resolves its latest model. */
test("record overwrites the session's model with the latest observation", () => {
  const id = createSessionIdentity(8)
  id.record("c1", "m1")
  id.record("c1", "m2")
  assert.equal(id.resolve("c1"), "m2")
})

/** Past the cap the oldest-inserted session is evicted and resolves "". */
test("resolve misses after eviction past the cap", () => {
  const id = createSessionIdentity(2)
  id.record("c1", "m1")
  id.record("c2", "m2")
  id.record("c3", "m3")
  assert.equal(id.resolve("c1"), "")
  assert.equal(id.resolve("c2"), "m2")
  assert.equal(id.resolve("c3"), "m3")
})
