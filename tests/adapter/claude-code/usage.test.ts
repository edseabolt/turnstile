/**
 * @fileoverview Tests for the Claude Code token-usage capture: the transcript
 * JSONL extraction (`extractTranscriptUsage`), the guarded harvest
 * (`harvestTokenUsage`: surface/path/identity guards, the `cc-usage-cursor`
 * incremental resume with fingerprint-reset on a rewritten transcript, both
 * `tokenUsage` modes, the per-message dedup layers), the fail-open tail (a
 * store read failure and a dead telemetry sink journal or swallow without
 * throwing), and the integration through `runHookWithState` (the harvest in
 * the `finally` capturing usage on the short-circuit and blocking paths, and
 * the journaled rows folding through `sessionTokenTotals` unchanged).
 * The telemetry seam writes through into a real journal database, so cursor
 * and dedup state round-trips the way production wiring routes it.
 */

import assert from "node:assert/strict"
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, test } from "node:test"

import { openDatabase, type OpenedDatabase } from "../../../src/journal/db.ts"
import { appendChainedRowsInTx } from "../../../src/journal/db-journaler.ts"
import { REPLAY_SESSION_RE } from "../../../src/journal/journal-fs.ts"
import type { JournalEntry } from "../../../src/journal/journal.ts"
import type { JournalStore } from "../../../src/journal/store.ts"
import { sessionTokenTotals } from "../../../src/journal/summary.ts"
import {
  extractTranscriptUsage,
  harvestTokenUsage,
  parseJsonRow,
} from "../../../src/adapter/claude-code/usage.ts"
import {
  runHookWithState,
  statTranscript,
  type EnforceDeps,
} from "../../../src/adapter/claude-code/enforce.ts"
import {
  stageNamesOf,
  type ClaudeCodePayload,
  type ShimTelemetryRow,
} from "../../../src/adapter/claude-code/shim.ts"
import type { TranscriptStat } from "../../../src/adapter/claude-code/identity.ts"
import { defaultConfig } from "../../../src/config/config.ts"
import type { TurnstileConfig } from "../../../src/util/types.ts"

const tempDirs: string[] = []
const opened: OpenedDatabase[] = []
after(() => {
  for (const db of opened) {
    try {
      db.close()
    } catch {
      // already closed
    }
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

/** Builds a temp directory cleaned up after the suite. */
function makeTempDir(prefix = "turnstile-cc-usage-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/** Opens an isolated journal database for one test's deps. */
function makeStore(): JournalStore {
  const db = openDatabase(join(makeTempDir(), "turnstile.db"), { busyTimeoutMs: 50 })
  opened.push(db)
  return db.store
}

/**
 * A recording telemetry seam that writes through into the real store (the
 * production `defaultDeps` routing): the row lands in the recorded array and
 * is appended into the row's session family, so a later harvest's cursor and
 * dedup reads see it.
 */
function writeThroughSeam(store: JournalStore): {
  rows: ShimTelemetryRow[]
  seam(row: ShimTelemetryRow): void
} {
  const rows: ShimTelemetryRow[] = []
  return {
    rows,
    seam: (row) => {
      rows.push(row)
      const family =
        "sessionID" in row &&
        typeof row.sessionID === "string" &&
        REPLAY_SESSION_RE.test(row.sessionID)
          ? row.sessionID
          : "shared"
      store.withImmediateWrite((tx) => {
        appendChainedRowsInTx(
          tx,
          "claude-code",
          family,
          [row as unknown as Record<string, unknown>],
          Number.MAX_SAFE_INTEGER,
        )
      })
    },
  }
}

/** Enforce deps over an isolated journal database, with the seams the tests control. */
function makeUsageDeps(opts?: {
  config?: Partial<TurnstileConfig>
  transcriptStat?: (path: string) => TranscriptStat | null
}): { deps: EnforceDeps; telemetry: ShimTelemetryRow[]; store: JournalStore } {
  const store = makeStore()
  const { rows, seam } = writeThroughSeam(store)
  const config = { ...defaultConfig({}), ...opts?.config }
  const deps: EnforceDeps = {
    journalTelemetry: seam,
    store,
    plansDir: join(makeTempDir(), "plans"),
    projectDir: makeTempDir(),
    approvals: {
      planApprovalState: () => "absent",
      recordPlanApprovalDurable: () => {},
    },
    readFinalAssistantMessage: () => null,
    transcriptStat: opts?.transcriptStat ?? statTranscript,
    lockBudgetMs: 5000,
    config,
    stageNames: stageNamesOf(config),
  }
  return { deps, telemetry: rows, store }
}

/** A Stop payload for the parent session with the given extra fields. */
function stopPayload(extra: Record<string, unknown> = {}): ClaudeCodePayload {
  return { hook_event_name: "Stop", session_id: "sess-1", ...extra }
}

/** A SubagentStop payload with the given extra fields. */
function childStopPayload(extra: Record<string, unknown> = {}): ClaudeCodePayload {
  return { hook_event_name: "SubagentStop", session_id: "sess-1", ...extra }
}

/** One assistant transcript record line with the given usage object. */
function assistantRecord(
  id: string,
  usage: Record<string, unknown>,
  model = "claude-test-model",
): string {
  return JSON.stringify({ type: "assistant", message: { id, model, usage } })
}

/** Writes the given lines (newline-terminated) as a transcript file. */
function writeTranscript(lines: string[], name = "transcript.jsonl"): string {
  const file = join(makeTempDir(), name)
  writeFileSync(file, lines.map((line) => `${line}\n`).join(""))
  return file
}

/** Appends the given lines (newline-terminated) to a transcript file. */
function appendTranscript(file: string, lines: string[]): void {
  appendFileSync(file, lines.map((line) => `${line}\n`).join(""))
}

/** Reads a session family's stored row payloads, oldest first. */
function familyRows(store: JournalStore, sessionKey: string): Array<Record<string, unknown>> {
  return store
    .readEntries({ harness: "claude-code", family: sessionKey })
    .map((row) => JSON.parse(row.payload) as Record<string, unknown>)
}

/** Reads a session family's journaled token-usage rows. */
function tokenRows(store: JournalStore, sessionKey: string): Array<Record<string, unknown>> {
  return familyRows(store, sessionKey).filter((row) => row.type === "token-usage")
}

describe("transcript usage extraction", () => {
  test("extracts the mapped fields from an assistant record with full usage", () => {
    const line = assistantRecord("m1", {
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 3,
      cache_creation_input_tokens: 2,
      output_tokens_details: { thinking_tokens: 4 },
    })
    assert.deepEqual(extractTranscriptUsage(line), {
      messageID: "m1",
      modelID: "claude-test-model",
      totals: { input: 10, output: 5, reasoning: 4, cacheRead: 3, cacheWrite: 2, cost: 0 },
    })
  })

  test("maps absent and non-numeric fields to 0 and empty ids to empty strings", () => {
    assert.deepEqual(extractTranscriptUsage(assistantRecord("m1", {})), {
      messageID: "m1",
      modelID: "claude-test-model",
      totals: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    })
    const sloppy = JSON.stringify({
      type: "assistant",
      message: { id: 7, model: null, usage: { input_tokens: "many" } },
    })
    assert.deepEqual(extractTranscriptUsage(sloppy), {
      messageID: "",
      modelID: "",
      totals: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    })
  })

  test("returns null for lines that are not assistant usage records", () => {
    const lines = [
      "not json{",
      "42",
      "[1,2]",
      JSON.stringify({ type: "user", message: { id: "u1" } }),
      JSON.stringify({ type: "assistant" }),
      JSON.stringify({ type: "assistant", message: { id: "m1" } }),
      JSON.stringify({ type: "assistant", message: { id: "m1", usage: "nope" } }),
    ]
    for (const line of lines) assert.equal(extractTranscriptUsage(line), null, line)
  })

  test("parseJsonRow returns null for a non-JSON or non-object payload", () => {
    assert.equal(parseJsonRow("{not json"), null)
    assert.equal(parseJsonRow("42"), null)
    assert.deepEqual(parseJsonRow('{"a":1}'), { a: 1 })
  })
})

describe("harvest guards", () => {
  test("tokenUsage off journals nothing on a usage-bearing transcript", () => {
    const { deps, telemetry } = makeUsageDeps({ config: { tokenUsage: "off" } })
    const file = writeTranscript([assistantRecord("m1", { input_tokens: 10 })])
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    assert.deepEqual(telemetry, [])
  })

  test("a PreToolUse surface never harvests, even with a transcript path", () => {
    const { deps, telemetry } = makeUsageDeps()
    const file = writeTranscript([assistantRecord("m1", { input_tokens: 10 })])
    harvestTokenUsage(
      { hook_event_name: "PreToolUse", session_id: "sess-1", transcript_path: file },
      deps,
    )
    assert.deepEqual(telemetry, [])
  })

  test("a Stop without a transcript path journals nothing", () => {
    const { deps, telemetry } = makeUsageDeps()
    harvestTokenUsage(stopPayload(), deps)
    assert.deepEqual(telemetry, [])
  })

  test("a SubagentStop never reads the session transcript channel", () => {
    const { deps, telemetry } = makeUsageDeps()
    const file = writeTranscript([assistantRecord("m1", { input_tokens: 10 })])
    harvestTokenUsage(childStopPayload({ transcript_path: file }), deps)
    assert.deepEqual(telemetry, [])
  })

  test("an empty transcript path value journals nothing", () => {
    const { deps, telemetry } = makeUsageDeps()
    harvestTokenUsage(stopPayload({ transcript_path: "" }), deps)
    assert.deepEqual(telemetry, [])
  })

  test("a harvest without session identity journals nothing", () => {
    const { deps, telemetry } = makeUsageDeps()
    const file = writeTranscript([assistantRecord("m1", { input_tokens: 10 })])
    harvestTokenUsage({ hook_event_name: "SubagentStop", agent_transcript_path: file }, deps)
    assert.deepEqual(telemetry, [])
  })
})

describe("cursor and slice handling", () => {
  test("an unreadable transcript journals nothing, not even an error row", () => {
    const { deps, telemetry } = makeUsageDeps()
    harvestTokenUsage(stopPayload({ transcript_path: join(makeTempDir(), "absent.jsonl") }), deps)
    assert.deepEqual(telemetry, [])
  })

  test("a family with rows but no cursor starts from offset 0", () => {
    const { deps, telemetry, store } = makeUsageDeps()
    store.withImmediateWrite((tx) => {
      appendChainedRowsInTx(
        tx,
        "claude-code",
        "sess-1",
        [{ type: "policy", injected: true }],
        Number.MAX_SAFE_INTEGER,
      )
    })
    const file = writeTranscript([assistantRecord("m1", { input_tokens: 10 })])
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    const rollups = telemetry.filter((r) => r.type === "token-usage")
    assert.equal(rollups.length, 1)
    assert.equal((rollups[0] as { tokens: { input: number } }).tokens.input, 10)
  })

  test("the first harvest journals the whole file and a cursor at its end", () => {
    const { deps, telemetry } = makeUsageDeps()
    const lines = [
      assistantRecord("m1", { input_tokens: 10 }),
      assistantRecord("m2", { input_tokens: 7 }),
    ]
    const file = writeTranscript(lines)
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    const rollups = telemetry.filter((r) => r.type === "token-usage")
    assert.equal(rollups.length, 1)
    assert.equal((rollups[0] as { tokens: { input: number } }).tokens.input, 17)
    const cursors = telemetry.filter((r) => r.type === "cc-usage-cursor")
    assert.equal(cursors.length, 1)
    assert.equal(
      (cursors[0] as { byteOffset: number }).byteOffset,
      lines.map((l) => `${l}\n`).join("").length,
    )
  })

  test("the second harvest journals only the transcript's new tail", () => {
    const { deps, telemetry } = makeUsageDeps()
    const file = writeTranscript([assistantRecord("m1", { input_tokens: 10 })])
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    appendTranscript(file, [assistantRecord("m2", { input_tokens: 7 })])
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    const rollups = telemetry.filter((r) => r.type === "token-usage")
    assert.equal(rollups.length, 2)
    assert.equal((rollups[1] as { tokens: { input: number } }).tokens.input, 7)
  })

  test("a second harvest with no growth journals no token row and rewrites the cursor", () => {
    const { deps, telemetry } = makeUsageDeps()
    const file = writeTranscript([assistantRecord("m1", { input_tokens: 10 })])
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    assert.equal(telemetry.filter((r) => r.type === "token-usage").length, 1)
    const cursors = telemetry.filter((r) => r.type === "cc-usage-cursor")
    assert.equal(cursors.length, 2)
    assert.equal(
      (cursors[0] as { byteOffset: number }).byteOffset,
      (cursors[1] as { byteOffset: number }).byteOffset,
    )
  })

  test("a rewritten smaller transcript resets the offset to 0", () => {
    const { deps, telemetry } = makeUsageDeps()
    const file = writeTranscript([
      assistantRecord("m1", { input_tokens: 10 }),
      assistantRecord("m2", { input_tokens: 7 }),
    ])
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    writeFileSync(file, `${assistantRecord("m3", { input_tokens: 3 })}\n`)
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    const rollups = telemetry.filter((r) => r.type === "token-usage")
    assert.equal(rollups.length, 2)
    assert.equal((rollups[1] as { tokens: { input: number } }).tokens.input, 3)
  })

  test("a cursor for another transcript path starts from offset 0", () => {
    const { deps, telemetry } = makeUsageDeps()
    const first = writeTranscript([assistantRecord("m1", { input_tokens: 10 })], "a.jsonl")
    harvestTokenUsage(stopPayload({ transcript_path: first }), deps)
    const second = writeTranscript([assistantRecord("m2", { input_tokens: 4 })], "b.jsonl")
    harvestTokenUsage(stopPayload({ transcript_path: second }), deps)
    const rollups = telemetry.filter((r) => r.type === "token-usage")
    assert.equal(rollups.length, 2)
    assert.equal((rollups[1] as { tokens: { input: number } }).tokens.input, 4)
  })

  test("an unavailable transcript stat resets the offset to 0", () => {
    let readable = true
    const { deps, telemetry } = makeUsageDeps({
      transcriptStat: (p) => (readable ? statTranscript(p) : null),
    })
    const file = writeTranscript([assistantRecord("m1", { input_tokens: 10 })])
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    readable = false
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    const rollups = telemetry.filter((r) => r.type === "token-usage")
    assert.equal(rollups.length, 2)
    assert.equal((rollups[1] as { tokens: { input: number } }).tokens.input, 10)
  })

  test("a partial trailing line stays unread until it completes", () => {
    const { deps, telemetry } = makeUsageDeps()
    const second = assistantRecord("m2", { input_tokens: 7 })
    const file = writeTranscript([assistantRecord("m1", { input_tokens: 10 })])
    appendFileSync(file, second.slice(0, 12))
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    let rollups = telemetry.filter((r) => r.type === "token-usage")
    assert.equal(rollups.length, 1)
    assert.equal((rollups[0] as { tokens: { input: number } }).tokens.input, 10)
    appendFileSync(file, second.slice(12) + "\n")
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    rollups = telemetry.filter((r) => r.type === "token-usage")
    assert.equal(rollups.length, 2)
    assert.equal((rollups[1] as { tokens: { input: number } }).tokens.input, 7)
  })

  test("a slice with no complete line journals nothing", () => {
    const { deps, telemetry } = makeUsageDeps()
    const file = join(makeTempDir(), "partial-only.jsonl")
    writeFileSync(file, assistantRecord("m1", { input_tokens: 10 }).slice(0, 20))
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    assert.deepEqual(
      telemetry.filter((r) => r.type === "token-usage"),
      [],
    )
    const cursors = telemetry.filter((r) => r.type === "cc-usage-cursor")
    assert.equal(cursors.length, 1)
    assert.equal((cursors[0] as { byteOffset: number }).byteOffset, 0)
  })

  test("a zero-usage slice still advances the cursor", () => {
    const { deps, telemetry } = makeUsageDeps()
    const userLine = JSON.stringify({ type: "user", message: { id: "u1" } })
    const file = writeTranscript([userLine])
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    assert.deepEqual(
      telemetry.filter((r) => r.type === "token-usage"),
      [],
    )
    const cursors = telemetry.filter((r) => r.type === "cc-usage-cursor")
    assert.equal(cursors.length, 1)
    assert.equal((cursors[0] as { byteOffset: number }).byteOffset, userLine.length + 1)
    appendTranscript(file, [assistantRecord("m1", { input_tokens: 10 })])
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    const rollups = telemetry.filter((r) => r.type === "token-usage")
    assert.equal(rollups.length, 1)
    assert.equal((rollups[0] as { tokens: { input: number } }).tokens.input, 10)
  })

  test("a corrupt newest cursor row starts the next harvest from offset 0", () => {
    const { deps, telemetry, store } = makeUsageDeps()
    store.withImmediateWrite((tx) => {
      tx.insertEntry({
        harness: "claude-code",
        family: "sess-1",
        ts: new Date().toISOString(),
        type: "cc-usage-cursor",
        sessionID: "sess-1",
        payload: "{not json",
        prevHash: "",
        hash: "",
      })
    })
    const file = writeTranscript([assistantRecord("m1", { input_tokens: 10 })])
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    const rollups = telemetry.filter((r) => r.type === "token-usage")
    assert.equal(rollups.length, 1)
    assert.equal((rollups[0] as { tokens: { input: number } }).tokens.input, 10)
  })

  test("a cursor row with mistyped fields is no cursor (the harvest starts from 0)", () => {
    const { deps, telemetry, store } = makeUsageDeps()
    store.withImmediateWrite((tx) => {
      appendChainedRowsInTx(
        tx,
        "claude-code",
        "sess-1",
        [{ type: "cc-usage-cursor", transcriptPath: 7, byteOffset: "many", fingerprint: null }],
        Number.MAX_SAFE_INTEGER,
      )
    })
    const file = writeTranscript([assistantRecord("m1", { input_tokens: 10 })])
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    const rollups = telemetry.filter((r) => r.type === "token-usage")
    assert.equal(rollups.length, 1)
    assert.equal((rollups[0] as { tokens: { input: number } }).tokens.input, 10)
  })

  test("a path-naming cursor row with mistyped offset fields is no cursor for the path", () => {
    const { deps, telemetry, store } = makeUsageDeps()
    const file = writeTranscript([assistantRecord("m1", { input_tokens: 10 })])
    store.withImmediateWrite((tx) => {
      appendChainedRowsInTx(
        tx,
        "claude-code",
        "sess-1",
        [
          {
            type: "cc-usage-cursor",
            transcriptPath: file,
            byteOffset: "many",
            fingerprint: null,
          },
        ],
        Number.MAX_SAFE_INTEGER,
      )
    })
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    // The row names the path but its offset fields are mistyped: no cursor,
    // so the harvest starts from 0 and journals the record's rollup.
    const rollups = telemetry.filter((r) => r.type === "token-usage")
    assert.equal(rollups.length, 1)
    assert.equal((rollups[0] as { tokens: { input: number } }).tokens.input, 10)
  })

  test("alternating surfaces resume from per-path cursors, not the family's newest", () => {
    const { deps, telemetry } = makeUsageDeps()
    const parent = writeTranscript([assistantRecord("p1", { input_tokens: 100 })], "parent.jsonl")
    const child = writeTranscript([assistantRecord("c1", { input_tokens: 10 })], "child.jsonl")
    // SubagentStop fires before Stop each turn, so the family's newest cursor
    // alternates paths; each surface must resume from its own path's cursor.
    harvestTokenUsage(childStopPayload({ agent_transcript_path: child }), deps)
    harvestTokenUsage(stopPayload({ transcript_path: parent }), deps)
    appendTranscript(child, [assistantRecord("c2", { input_tokens: 300 })])
    harvestTokenUsage(childStopPayload({ agent_transcript_path: child }), deps)
    harvestTokenUsage(stopPayload({ transcript_path: parent }), deps)
    // The second child harvest journals only the new child record (the parent
    // harvest in between must not reset the child's cursor); the second parent
    // harvest sees no growth and journals no rollup.
    const rollups = telemetry.filter((r) => r.type === "token-usage")
    assert.deepEqual(
      rollups.map((r) => (r as { tokens: { input: number } }).tokens.input),
      [10, 100, 300],
    )
    const childCursors = telemetry.filter(
      (r) =>
        r.type === "cc-usage-cursor" && (r as { transcriptPath: string }).transcriptPath === child,
    )
    assert.equal(childCursors.length, 2)
    assert.equal((childCursors[1] as { byteOffset: number }).byteOffset, statSync(child).size)
  })

  test("a corrupt cursor row for another path does not reset this path's resume", () => {
    const { deps, telemetry, store } = makeUsageDeps()
    const parent = writeTranscript([assistantRecord("p1", { input_tokens: 100 })], "parent.jsonl")
    const child = writeTranscript([], "child.jsonl")
    harvestTokenUsage(stopPayload({ transcript_path: parent }), deps)
    // A newer cursor row naming the child path but with mistyped offsets must
    // be skipped by the parent's tail scan, not reset it to offset 0.
    store.withImmediateWrite((tx) => {
      appendChainedRowsInTx(
        tx,
        "claude-code",
        "sess-1",
        [{ type: "cc-usage-cursor", transcriptPath: child, byteOffset: "many", fingerprint: null }],
        Number.MAX_SAFE_INTEGER,
      )
    })
    harvestTokenUsage(stopPayload({ transcript_path: parent }), deps)
    // The no-growth parent harvest journals nothing: its own cursor survived
    // the other path's corrupt row.
    assert.equal(telemetry.filter((r) => r.type === "token-usage").length, 1)
  })

  test("a multi-byte transcript resumes at the byte offset past its complete lines", () => {
    const { deps, telemetry } = makeUsageDeps()
    const cjk = JSON.stringify({ type: "user", message: { text: "こんにちは 🌏" } })
    const file = writeTranscript([cjk, assistantRecord("m1", { input_tokens: 10 })])
    assert.ok(statSync(file).size > cjk.length + 1)
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    const cursors = telemetry.filter((r) => r.type === "cc-usage-cursor")
    assert.equal(cursors.length, 1)
    assert.equal((cursors[0] as { byteOffset: number }).byteOffset, statSync(file).size)
    // A character-count cursor would resume mid-record and re-journal the
    // assistant record; a byte cursor makes the no-growth harvest a no-op.
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    assert.equal(telemetry.filter((r) => r.type === "token-usage").length, 1)
  })
})

describe("journaling modes", () => {
  test("summary mode journals one rollup row per harvest covering the slice", () => {
    const { deps, telemetry } = makeUsageDeps({ config: { tokenUsage: "summary" } })
    const file = writeTranscript([assistantRecord("m1", { input_tokens: 10, output_tokens: 5 })])
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    assert.deepEqual(
      telemetry.filter((r) => r.type === "token-usage"),
      [
        {
          type: "token-usage",
          event: "session-rollup",
          sessionID: "sess-1",
          parentID: "sess-1",
          tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
          cost: 0,
        },
      ],
    )
  })

  test("per-message mode journals one row per record with its identity fields", () => {
    const { deps, telemetry } = makeUsageDeps({ config: { tokenUsage: "per-message" } })
    const file = writeTranscript([
      assistantRecord("m1", { input_tokens: 10 }),
      assistantRecord("m2", { output_tokens: 5 }, "other-model"),
    ])
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    assert.deepEqual(
      telemetry.filter((r) => r.type === "token-usage"),
      [
        {
          type: "token-usage",
          sessionID: "sess-1",
          parentID: "sess-1",
          messageID: "m1",
          modelID: "claude-test-model",
          providerID: "",
          tokens: { input: 10, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
          cost: 0,
        },
        {
          type: "token-usage",
          sessionID: "sess-1",
          parentID: "sess-1",
          messageID: "m2",
          modelID: "other-model",
          providerID: "",
          tokens: { input: 0, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
          cost: 0,
        },
      ],
    )
  })

  test("a repeated message ID journals once within a slice, in either mode", () => {
    for (const tokenUsage of ["summary", "per-message"] as const) {
      const { deps, telemetry } = makeUsageDeps({ config: { tokenUsage } })
      const record = assistantRecord("m1", { input_tokens: 10 })
      const file = writeTranscript([record, record])
      harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
      const rows = telemetry.filter((r) => r.type === "token-usage")
      assert.equal(rows.length, 1, tokenUsage)
      const inputs = rows.map((r) => (r as { tokens: { input: number } }).tokens.input)
      assert.deepEqual(inputs, [10])
    }
  })

  test("per-message mode dedups against the family's journaled message IDs", () => {
    const { deps, telemetry, store } = makeUsageDeps({ config: { tokenUsage: "per-message" } })
    // A corrupt token-usage row contributes no dedup ID (the lenient parse),
    // and neither does a row without a string messageID.
    store.withImmediateWrite((tx) => {
      tx.insertEntry({
        harness: "claude-code",
        family: "sess-1",
        ts: new Date().toISOString(),
        type: "token-usage",
        sessionID: "sess-1",
        payload: "{not json",
        prevHash: "",
        hash: "",
      })
      appendChainedRowsInTx(
        tx,
        "claude-code",
        "sess-1",
        [{ type: "token-usage", tokens: { input: 1 } }],
        Number.MAX_SAFE_INTEGER,
      )
    })
    const file = writeTranscript([assistantRecord("m1", { input_tokens: 10 })])
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    appendTranscript(file, [assistantRecord("m1", { input_tokens: 10 })])
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    assert.equal(telemetry.filter((r) => r.type === "token-usage").length, 1)
    assert.equal(telemetry.filter((r) => r.type === "cc-usage-cursor").length, 2)
  })

  test("records without a message ID are never deduped", () => {
    const { deps, telemetry } = makeUsageDeps({ config: { tokenUsage: "per-message" } })
    const file = writeTranscript([
      assistantRecord("", { input_tokens: 10 }),
      assistantRecord("", { input_tokens: 7 }),
    ])
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    const rows = telemetry.filter((r) => r.type === "token-usage")
    assert.equal(rows.length, 2)
  })

  test("each non-zero component alone makes the summary rollup", () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["input", { input_tokens: 1 }],
      ["output", { output_tokens: 1 }],
      ["reasoning", { output_tokens_details: { thinking_tokens: 1 } }],
      ["cacheRead", { cache_read_input_tokens: 1 }],
      ["cacheWrite", { cache_creation_input_tokens: 1 }],
    ]
    for (const [component, usage] of cases) {
      const { deps, telemetry } = makeUsageDeps({ config: { tokenUsage: "summary" } })
      const file = writeTranscript([assistantRecord("m1", usage)], `${component}.jsonl`)
      harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
      const rollups = telemetry.filter((r) => r.type === "token-usage")
      assert.equal(rollups.length, 1, component)
      const tokens = (rollups[0] as { tokens: Record<string, number> }).tokens
      assert.equal(tokens[component], 1, component)
    }
  })

  test("an all-zero usage record journals no summary rollup but advances the cursor", () => {
    const { deps, telemetry } = makeUsageDeps({ config: { tokenUsage: "summary" } })
    const file = writeTranscript([assistantRecord("m1", {})])
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    assert.deepEqual(
      telemetry.filter((r) => r.type === "token-usage"),
      [],
    )
    assert.equal(telemetry.filter((r) => r.type === "cc-usage-cursor").length, 1)
  })
})

describe("harvest fail-open tail", () => {
  test("a store read failure journals one harvest error row and does not throw", () => {
    const { deps, telemetry } = makeUsageDeps()
    const badStore: JournalStore = new Proxy(deps.store, {
      get(target, prop) {
        if (prop === "readEntries") {
          return () => {
            throw new Error("store read failed")
          }
        }
        return Reflect.get(target, prop)
      },
    })
    const file = writeTranscript([assistantRecord("m1", { input_tokens: 10 })])
    harvestTokenUsage(stopPayload({ transcript_path: file }), { ...deps, store: badStore })
    assert.deepEqual(telemetry, [
      { type: "error", error: "claude-code usage harvest: store read failed" },
    ])
  })

  test("a thrown non-Error detail renders through String() in the error row", () => {
    const { deps, telemetry } = makeUsageDeps()
    const badStore: JournalStore = new Proxy(deps.store, {
      get(target, prop) {
        if (prop === "readEntries") {
          return () => {
            throw "store blew up"
          }
        }
        return Reflect.get(target, prop)
      },
    })
    const file = writeTranscript([assistantRecord("m1", { input_tokens: 10 })])
    harvestTokenUsage(stopPayload({ transcript_path: file }), { ...deps, store: badStore })
    assert.deepEqual(telemetry, [
      { type: "error", error: "claude-code usage harvest: store blew up" },
    ])
  })

  test("a throwing telemetry sink is swallowed and the harvest returns", () => {
    const base = makeUsageDeps()
    const deps: EnforceDeps = {
      ...base.deps,
      journalTelemetry: () => {
        throw new Error("sink down")
      },
    }
    const file = writeTranscript([assistantRecord("m1", { input_tokens: 10 })])
    assert.doesNotThrow(() => harvestTokenUsage(stopPayload({ transcript_path: file }), deps))
  })
})

describe("harvest integration through runHookWithState", () => {
  test("a Stop with a real transcript keeps its verdict and lands rows in the family", () => {
    const { deps, store } = makeUsageDeps()
    const file = writeTranscript([assistantRecord("m1", { input_tokens: 10 })])
    // The output channel carries the capture text, so the gate never falls
    // back to the transcript mid-cycle (a production journaler seam writes
    // inside the cycle's write unit, which a nested append cannot do).
    assert.deepEqual(
      runHookWithState(stopPayload({ transcript_path: file, output: "done" }), deps),
      {
        action: "allow",
      },
    )
    const rows = tokenRows(store, "sess-1")
    assert.equal(rows.length, 1)
    assert.equal((rows[0] as { tokens: { input: number } }).tokens.input, 10)
    assert.equal(familyRows(store, "sess-1").filter((r) => r.type === "cc-usage-cursor").length, 1)
  })

  test("the short-circuit path still captures usage", () => {
    const { deps, telemetry } = makeUsageDeps()
    const file = writeTranscript([assistantRecord("m1", { input_tokens: 10 })])
    assert.deepEqual(
      runHookWithState(stopPayload({ transcript_path: file, agent_type: "not-a-stage" }), deps),
      { action: "allow" },
    )
    assert.ok(telemetry.some((r) => r.type === "unmatched-agent-type"))
    assert.equal(telemetry.filter((r) => r.type === "token-usage").length, 1)
  })

  test("a blocking child result still captures usage (the harvest runs in finally)", () => {
    const { deps, telemetry } = makeUsageDeps()
    const file = writeTranscript([assistantRecord("m1", { output_tokens: 9 })])
    // The child surface re-prompts when neither channel renders a marker
    // (the deps' reader returns null): a deliberate block. The transcript
    // file is the harvest's carrier, and the harvest in the `finally` still
    // captures its usage.
    const verdict = runHookWithState(
      childStopPayload({ agent_type: "test-runner", agent_transcript_path: file }),
      deps,
    )
    assert.equal(verdict.action, "block")
    assert.ok(telemetry.some((r) => r.type === "token-usage"))
  })

  test("harvested CC rows fold through sessionTokenTotals unchanged", () => {
    const { deps, telemetry } = makeUsageDeps({ config: { tokenUsage: "summary" } })
    const file = writeTranscript([
      assistantRecord("m1", { input_tokens: 10, output_tokens: 5 }),
      assistantRecord("m2", { input_tokens: 7 }),
    ])
    harvestTokenUsage(stopPayload({ transcript_path: file }), deps)
    const rows = telemetry.filter((r) => r.type === "token-usage") as unknown as JournalEntry[]
    assert.deepEqual(sessionTokenTotals(rows, "sess-1"), {
      input: 17,
      output: 5,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
    })
  })
})
