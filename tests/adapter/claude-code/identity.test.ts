/**
 * @fileoverview Tests for the Claude Code session identity: sessionKey
 * derivation stability across hook invocations, the identity epoch bump on
 * the clear and fork lifecycle events (and no bump otherwise), the
 * transcript fingerprint whose change resets the applied-event cursor
 * (observed as the applied-event count dropping to zero), the
 * pending-continuation resolver matching on childKey plus sessionKey, and
 * the null-key rule (a second unattributed stop replaces the first). The
 * snapshot fixtures are the cc-snapshot shape the state cycle's fold seeds
 * from.
 */

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import {
  appliedEventCount,
  childKeyOf,
  deriveSessionKey,
  identityCycleOpts,
  lifecycleSourceOf,
  nextEpoch,
  recordPendingContinuation,
  replayCursorReset,
  resolvePendingContinuation,
  transcriptFingerprint,
} from "../../../src/adapter/claude-code/identity.ts"
import type { CcPendingContinuation } from "../../../src/adapter/claude-code/identity.ts"
import type { CcRow } from "../../../src/adapter/claude-code/state-cycle.ts"
import type { CcSnapshotHeader } from "../../../src/adapter/claude-code/db-state.ts"
import type { ClaudeCodePayload } from "../../../src/adapter/claude-code/shim.ts"

/** Builds a payload from partial fields. */
function payload(fields: ClaudeCodePayload): ClaudeCodePayload {
  return fields
}

/** Builds a cc-snapshot header fixture from partial fields. */
function snapshot(fields: Partial<CcSnapshotHeader>): CcSnapshotHeader {
  return {
    sessionKey: "sess-1",
    epoch: 2,
    transcriptFingerprint: "fp-old",
    lastAppliedEventId: "",
    lastSequence: 0,
    journalByteOffset: 0,
    capabilitiesDigest: "",
    ...fields,
  }
}

/** Builds a pending continuation from partial fields. */
function pending(fields: Partial<CcPendingContinuation>): CcPendingContinuation {
  return { childKey: "child-a", sessionKey: "sess-1", recordedAt: 1000, ...fields }
}

describe("sessionKey derivation", () => {
  test("derives from session_id and is stable across invocations", () => {
    const p = payload({ session_id: "abc-123" })
    assert.equal(deriveSessionKey(p), "abc-123")
    assert.equal(deriveSessionKey(p), deriveSessionKey(payload({ session_id: "abc-123" })))
  })

  test("falls back to the transcript_path basename", () => {
    assert.equal(
      deriveSessionKey(payload({ transcript_path: "/home/u/proj/sess-9.jsonl" })),
      "sess-9.jsonl",
    )
    assert.equal(deriveSessionKey(payload({ transcript_path: "plain.jsonl" })), "plain.jsonl")
    assert.equal(deriveSessionKey(payload({ transcript_path: "/dir/" })), "dir")
  })

  test("session_id wins over transcript_path", () => {
    assert.equal(
      deriveSessionKey(payload({ session_id: "sid", transcript_path: "/x/t.jsonl" })),
      "sid",
    )
  })

  test("sanitizes hostile bytes and caps the length at 64", () => {
    assert.equal(deriveSessionKey(payload({ session_id: "a/b:c d" })), "a_b_c_d")
    assert.equal(deriveSessionKey(payload({ session_id: "x".repeat(100) })), "x".repeat(64))
  })

  test("a payload with no identity derives null", () => {
    assert.equal(deriveSessionKey(payload({})), null)
    assert.equal(deriveSessionKey(payload({ session_id: "", transcript_path: "" })), null)
    assert.equal(deriveSessionKey(payload({ session_id: 42, transcript_path: 7 })), null)
  })
})

describe("epoch bump on lifecycle events", () => {
  test("clear bumps the epoch", () => {
    assert.equal(lifecycleSourceOf(payload({ source: "clear" })), "clear")
    assert.equal(nextEpoch("clear", 2), 3)
  })

  test("fork bumps the epoch", () => {
    assert.equal(lifecycleSourceOf(payload({ source: "fork" })), "fork")
    assert.equal(nextEpoch("fork", 2), 3)
  })

  test("other sources and absent sources do not bump", () => {
    assert.equal(lifecycleSourceOf(payload({ source: "resume" })), null)
    assert.equal(lifecycleSourceOf(payload({ source: "compact" })), null)
    assert.equal(lifecycleSourceOf(payload({})), null)
    assert.equal(lifecycleSourceOf(payload({ source: 42 })), null)
    assert.equal(nextEpoch(null, 2), 2)
  })

  test("identityCycleOpts stamps the bumped epoch and current fingerprint", () => {
    const h = snapshot({ epoch: 4, transcriptFingerprint: "fp-old" })
    assert.deepEqual(identityCycleOpts(h, "clear", "fp-new"), {
      epoch: 5,
      transcriptFingerprint: "fp-new",
    })
    assert.deepEqual(identityCycleOpts(h, null, "fp-new"), {
      epoch: 4,
      transcriptFingerprint: "fp-new",
    })
    assert.deepEqual(identityCycleOpts(null, null, "fp-new"), {
      epoch: 0,
      transcriptFingerprint: "fp-new",
    })
  })
})

describe("transcript fingerprint", () => {
  test("same fingerprint does not reset the cursor", () => {
    const h = snapshot({ transcriptFingerprint: "fp-1" })
    assert.equal(replayCursorReset(h, "fp-1"), false)
    assert.equal(replayCursorReset(null, "fp-1"), false)
  })

  test("a changed fingerprint forces a full re-replay (cursor reset)", () => {
    const h = snapshot({ transcriptFingerprint: "fp-1" })
    assert.equal(replayCursorReset(h, "fp-2"), true)
  })

  test("the applied-event count resets to zero when the cursor resets", () => {
    const rows: CcRow[] = [
      { eventId: "sess-1:1" },
      { eventId: "sess-1:2" },
      { eventId: "sess-1:3" },
    ]
    const applied = snapshot({ lastAppliedEventId: "sess-1:2" })
    assert.equal(appliedEventCount(rows, applied.lastAppliedEventId), 2)
    // The fingerprint changed, so the cursor resets and nothing is applied.
    assert.equal(replayCursorReset(applied, "fp-2"), true)
    assert.equal(appliedEventCount(rows, ""), 0)
  })

  test("the applied-event count ignores rows beyond and without a cursor", () => {
    const rows: CcRow[] = [{ eventId: "sess-1:1" }, { kind: "telemetry" }, { eventId: "sess-1:9" }]
    assert.equal(appliedEventCount(rows, "sess-1:2"), 1)
    assert.equal(appliedEventCount([], "sess-1:2"), 0)
  })

  test("the fingerprint covers the path and the file facts", () => {
    assert.equal(transcriptFingerprint("/t.jsonl", { size: 10, mtimeMs: 5 }), "/t.jsonl:10:5")
    assert.equal(transcriptFingerprint("/t.jsonl", null), "/t.jsonl")
  })
})

describe("pending-continuation resolver", () => {
  test("matches on childKey plus sessionKey", () => {
    const list = [
      pending({ childKey: "child-a", sessionKey: "sess-1", recordedAt: 1 }),
      pending({
        childKey: "child-b",
        sessionKey: "sess-1",
        recordedAt: 2,
      }),
    ]
    assert.equal(resolvePendingContinuation(list, "sess-1", "child-b")?.recordedAt, 2)
    assert.equal(resolvePendingContinuation(list, "sess-1", "child-a")?.recordedAt, 1)
  })

  test("a childKey mismatch, a sessionKey mismatch, and an empty list do not match", () => {
    const list = [pending({ childKey: "child-a", sessionKey: "sess-1" })]
    assert.equal(resolvePendingContinuation(list, "sess-1", "child-b"), null)
    assert.equal(resolvePendingContinuation(list, "sess-2", "child-a"), null)
    assert.equal(resolvePendingContinuation([], "sess-1", "child-a"), null)
  })

  test("a null childKey matches only a null-key pending", () => {
    const list = [pending({ childKey: "child-a" })]
    assert.equal(resolvePendingContinuation(list, "sess-1", null), null)
    const withNull = [pending({ childKey: "child-a" }), pending({ childKey: null, recordedAt: 2 })]
    assert.equal(resolvePendingContinuation(withNull, "sess-1", null)?.recordedAt, 2)
  })

  test("the newest matching pending wins", () => {
    const list = [
      pending({ childKey: null, recordedAt: 1 }),
      pending({
        childKey: null,
        sessionKey: "sess-1",
        recordedAt: 2,
      }),
    ]
    assert.equal(resolvePendingContinuation(list, "sess-1", null)?.recordedAt, 2)
  })
})

describe("null-key rule", () => {
  test("the first null-key stop is recorded", () => {
    const list = recordPendingContinuation([], pending({ childKey: null, recordedAt: 1 }))
    assert.deepEqual(list, [pending({ childKey: null, recordedAt: 1 })])
  })

  test("a second null-key stop replaces the first", () => {
    const first = pending({ childKey: null, recordedAt: 1 })
    const second = pending({ childKey: null, recordedAt: 2 })
    const list = recordPendingContinuation([first], second)
    assert.deepEqual(list, [second])
    assert.equal(resolvePendingContinuation(list, "sess-1", null)?.recordedAt, 2)
  })

  test("the replacement is scoped to the session", () => {
    const other = pending({ childKey: null, sessionKey: "sess-2", recordedAt: 1 })
    const list = recordPendingContinuation([other], pending({ childKey: null, recordedAt: 2 }))
    assert.deepEqual(list, [other, pending({ childKey: null, recordedAt: 2 })])
  })

  test("attributed pendings accumulate and the input list is never mutated", () => {
    const a = pending({ childKey: "child-a", recordedAt: 1 })
    const b = pending({ childKey: "child-b", recordedAt: 2 })
    const input = [a]
    const list = recordPendingContinuation(input, b)
    assert.deepEqual(input, [a])
    assert.deepEqual(list, [a, b])
  })

  test("childKeyOf reads the child transcript path", () => {
    assert.equal(childKeyOf(payload({ agent_transcript_path: "/c/child.jsonl" })), "/c/child.jsonl")
    assert.equal(childKeyOf(payload({ agent_transcript_path: "" })), null)
    assert.equal(childKeyOf(payload({})), null)
    assert.equal(childKeyOf(payload({ agent_transcript_path: 42 })), null)
  })
})
