/**
 * @fileoverview Tests for the session-end verify sink composition
 * (`sessionEndVerifySinks` in `src/hooks/event-stream-handlers.ts`): the
 * setup-bound sinks plus a `claude-code`-scoped session-state sink exactly
 * when the anchor selection includes the `session-state` builtin, in both
 * the string and the array form, and never for a selection without it.
 */

import assert from "node:assert/strict"
import { describe, test } from "node:test"

import { sessionEndVerifySinks } from "../../src/hooks/event-stream-handlers.ts"
import type { AnchorSink } from "../../src/journal/anchor.ts"
import { stubStore } from "../support/helpers.ts"

/** A stand-in bound sink (only its identity participates in composition). */
function boundSink(id: string): AnchorSink {
  return {
    id,
    trustDomain: "repo",
    publish: () => {},
    verify: () => ({ status: "ok" as const, anchoredAt: "t" }),
  }
}

describe("sessionEndVerifySinks", () => {
  test("a string session-state selection appends the claude-code-scoped sink", () => {
    const sinks = sessionEndVerifySinks("session-state", stubStore(), "/proj", [])
    assert.equal(sinks.length, 1)
    assert.equal(sinks[0]!.id, "session-state")
  })

  test("an array selection containing session-state appends the scoped sink after the bound ones", () => {
    const gitNote = boundSink("git-note")
    const sinks = sessionEndVerifySinks(["session-state", "git-note"], stubStore(), "/proj", [
      gitNote,
    ])
    assert.equal(sinks.length, 2)
    assert.equal(sinks[0], gitNote)
    assert.equal(sinks[1]!.id, "session-state")
  })

  test("a selection without session-state keeps only the bound sinks", () => {
    const gitNote = boundSink("git-note")
    assert.equal(sessionEndVerifySinks("git-note", stubStore(), "/proj", [gitNote]).length, 1)
    assert.equal(sessionEndVerifySinks(["git-note"], stubStore(), "/proj", [gitNote]).length, 1)
  })

  test("a single plugin selection gains no host-domain vouch", () => {
    const sinks = sessionEndVerifySinks({ plugin: "./my-sink.mjs" }, stubStore(), "/proj", [])
    assert.deepEqual(sinks, [])
  })
})
