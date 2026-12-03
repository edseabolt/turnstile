/**
 * @fileoverview Tests for the Claude Code journal sinks: the per-`sessionKey`
 * sink path resolution and its session-key shape rule, JSONL appends,
 * rotation parity with the shared journal policy (generations plus gzip
 * archive), torn-tail-tolerant reads, the newest-first generation walk, and
 * the rotation-bounded telemetry sink (including the shim's routing).
 */

import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, test } from "node:test"
import {
  CC_ARCHIVE_GENERATIONS,
  CC_MAX_BYTES,
  CC_MAX_GENERATIONS,
  CC_SINK_BOUNDS,
  appendCcRow,
  appendCcTelemetryRow,
  ccSessionSinkPath,
  readCompleteLines,
  sinkGenerationsNewestFirst,
} from "../../../src/adapter/claude-code/cc-journal.ts"
import { appendTelemetryRow } from "../../../claude-code/bin/turnstile-hook.ts"

/** Small rotation bounds so tests exercise rotation without 5 MB files. */
const SMALL_BOUNDS = { maxBytes: 64, maxGenerations: 2, archiveGenerations: 1 }

/** Builds a temp directory cleaned up after the suite. */
function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "turnstile-cc-journal-"))
}

const tempDirs: string[] = []
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

/** Reads a file's parsed JSON lines for assertions. */
function jsonLines(file: string): unknown[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as unknown)
}

describe("ccSessionSinkPath", () => {
  test("resolves sessions/<sessionKey>.jsonl under the metrics dir", () => {
    const p = ccSessionSinkPath("/metrics", "sess-1")
    assert.ok(p !== null)
    assert.match(p, /sessions[\\/]sess-1\.jsonl$/)
  })

  test("rejects keys failing the shared session-key shape rule", () => {
    assert.equal(ccSessionSinkPath("/metrics", ""), null)
    assert.equal(ccSessionSinkPath("/metrics", "a/b"), null)
    assert.equal(ccSessionSinkPath("/metrics", "a b"), null)
    assert.equal(ccSessionSinkPath("/metrics", "k".repeat(65)), null)
  })

  test("accepts the boundary shapes of the shared rule", () => {
    assert.ok(ccSessionSinkPath("/metrics", "k".repeat(64)) !== null)
    assert.ok(ccSessionSinkPath("/metrics", "a.b_c-d") !== null)
  })
})

describe("appendCcRow", () => {
  test("appends JSON lines and creates the parent directory", () => {
    const dir = join(makeTempDir(), "nested")
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    appendCcRow(file, { eventId: "sess-1:1" })
    appendCcRow(file, { eventId: "sess-1:2" })
    assert.deepEqual(jsonLines(file), [{ eventId: "sess-1:1" }, { eventId: "sess-1:2" }])
  })

  test("a failed append never throws", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const blocker = join(dir, "blocker")
    writeFileSync(blocker, "not a directory")
    assert.doesNotThrow(() => appendCcRow(join(blocker, "x.jsonl"), { a: 1 }))
  })

  test("an unserializable row never throws", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    const circular: Record<string, unknown> = {}
    circular.self = circular
    assert.doesNotThrow(() => appendCcRow(file, circular))
    assert.ok(!existsSync(file))
  })

  test("rotation parity: oversized files rotate into numbered generations", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    for (let i = 0; i < 6; i++) appendCcRow(file, { i, pad: "x".repeat(20) }, SMALL_BOUNDS)
    assert.ok(existsSync(`${file}.1`))
    assert.ok(existsSync(`${file}.2`))
    assert.ok(existsSync(file))
  })

  test("rotation parity: pruned generations are gzip-archived", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    for (let i = 0; i < 12; i++) appendCcRow(file, { i, pad: "x".repeat(20) }, SMALL_BOUNDS)
    const archiveDir = join(dir, "archive")
    assert.ok(existsSync(archiveDir))
    const archives = readdirSync(archiveDir).filter((name) => name.endsWith(".gz"))
    assert.equal(archives.length, 1)
  })

  test("default bounds carry the shared 5 MB / 5-generation policy", () => {
    assert.equal(CC_SINK_BOUNDS.maxBytes, CC_MAX_BYTES)
    assert.equal(CC_SINK_BOUNDS.maxGenerations, CC_MAX_GENERATIONS)
    assert.equal(CC_SINK_BOUNDS.archiveGenerations, CC_ARCHIVE_GENERATIONS)
    assert.equal(CC_MAX_BYTES, 5 * 1024 * 1024)
  })
})

describe("readCompleteLines", () => {
  test("returns complete lines and drops a torn tail", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "f.jsonl")
    writeFileSync(file, '{"a":1}\n{"a":2}\n{"a":')
    assert.deepEqual(readCompleteLines(file), ['{"a":1}', '{"a":2}'])
  })

  test("a file with only a torn line yields no lines", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "f.jsonl")
    writeFileSync(file, '{"a":1}')
    assert.deepEqual(readCompleteLines(file), [])
  })

  test("a missing file yields no lines", () => {
    assert.deepEqual(readCompleteLines(join(makeTempDir(), "missing.jsonl")), [])
  })

  test("a fully terminated file keeps every line", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "f.jsonl")
    writeFileSync(file, '{"a":1}\n{"a":2}\n')
    assert.deepEqual(readCompleteLines(file), ['{"a":1}', '{"a":2}'])
  })
})

describe("sinkGenerationsNewestFirst", () => {
  test("walks current file then numbered generations, newest-first", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "f.jsonl")
    writeFileSync(file, "a\n")
    writeFileSync(`${file}.1`, "b\n")
    writeFileSync(`${file}.2`, "c\n")
    assert.deepEqual(sinkGenerationsNewestFirst(file, CC_MAX_GENERATIONS), [
      file,
      `${file}.1`,
      `${file}.2`,
    ])
  })

  test("stops at the first missing generation", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "f.jsonl")
    writeFileSync(file, "a\n")
    writeFileSync(`${file}.1`, "b\n")
    writeFileSync(`${file}.3`, "d\n")
    assert.deepEqual(sinkGenerationsNewestFirst(file, CC_MAX_GENERATIONS), [file, `${file}.1`])
  })

  test("a missing current file starts the walk at the first generation", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "f.jsonl")
    writeFileSync(`${file}.1`, "b\n")
    assert.deepEqual(sinkGenerationsNewestFirst(file, CC_MAX_GENERATIONS), [`${file}.1`])
  })

  test("a fully missing family yields no generations", () => {
    assert.deepEqual(sinkGenerationsNewestFirst(join(makeTempDir(), "f.jsonl"), 5), [])
  })
})

describe("telemetry sink rotation bound", () => {
  test("appendCcTelemetryRow rotates telemetry.jsonl under the shared policy", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    for (let i = 0; i < 6; i++) {
      appendCcTelemetryRow(dir, { type: "error", error: String(i).padEnd(40, "x") }, SMALL_BOUNDS)
    }
    const file = join(dir, "telemetry.jsonl")
    assert.ok(existsSync(`${file}.1`))
    assert.ok(existsSync(file))
  })

  test("the shim's telemetry sink routes through the same rotation", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    for (let i = 0; i < 6; i++) {
      appendTelemetryRow({ type: "error", error: String(i).padEnd(40, "x") }, dir, SMALL_BOUNDS)
    }
    const file = join(dir, "telemetry.jsonl")
    assert.ok(existsSync(`${file}.1`))
    const current = jsonLines(file) as Array<{ error: string }>
    const last = current.at(-1)
    assert.ok(last !== undefined)
    assert.equal(last.error.startsWith("5"), true)
  })

  test("the shim's telemetry sink still fails open on an unusable directory", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const blocker = join(dir, "blocker")
    writeFileSync(blocker, "not a directory")
    assert.doesNotThrow(() => appendTelemetryRow({ type: "error", error: "x" }, blocker))
  })

  test("telemetry rows land as JSON lines without rotation when small", () => {
    const dir = join(makeTempDir(), "nested")
    tempDirs.push(dir)
    appendCcTelemetryRow(dir, { type: "unmatched-agent-type", agentType: "nobody" })
    assert.deepEqual(jsonLines(join(dir, "telemetry.jsonl")), [
      { type: "unmatched-agent-type", agentType: "nobody" },
    ])
  })
})

describe("directory creation", () => {
  test("appendCcRow creates the sessions directory on first use", () => {
    const dir = join(makeTempDir(), "metrics", "sessions")
    tempDirs.push(dir)
    const file = join(dir, "sess-9.jsonl")
    appendCcRow(file, { ok: true })
    assert.ok(existsSync(file))
  })
})
