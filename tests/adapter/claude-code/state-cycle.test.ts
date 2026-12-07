/**
 * @fileoverview Tests for the Claude Code state cycle: the exact snapshot
 * header fields persisted as the sink's first line, the journal byte offset,
 * torn-tail tolerance, the newest-first cross-generation replay walk,
 * replay-scoped eventId dedup, first-load max-scan seeding, monotonic
 * eventId allocation after external row pruning, and the fail-open lock path.
 */

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, test } from "node:test"
import {
  allocateEventId,
  ccEventId,
  dedupByEventId,
  loadCcState,
  maxScanSequence,
  parseCcSnapshotHeader,
  parseOccurrence,
  runStateCycle,
} from "../../../src/adapter/claude-code/state-cycle.ts"
import type {
  CcRow,
  CcSnapshotHeader,
  StateCycleOptions,
} from "../../../src/adapter/claude-code/state-cycle.ts"
import type { CcSinkBounds } from "../../../src/adapter/claude-code/cc-journal.ts"

/** Builds a temp directory cleaned up after the suite. */
function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "turnstile-cc-cycle-"))
}

const tempDirs: string[] = []
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

/** The identity options every cycle in these tests stamps onto the header. */
const OPTS: StateCycleOptions = {
  epoch: 3,
  transcriptFingerprint: "fp-1",
  capabilitiesDigest: "cap-1",
}

/**
 * Seeds a sink file with a snapshot header followed by rows.
 * @param file The sink file path.
 * @param header The header fields (sessionKey filled in when omitted).
 * @param rows The rows to write after the header.
 * @returns The header as written.
 */
function seedSink(
  file: string,
  header: Partial<CcSnapshotHeader>,
  rows: CcRow[],
): CcSnapshotHeader {
  const full: CcSnapshotHeader = {
    sessionKey: "sess-1",
    epoch: 0,
    transcriptFingerprint: "",
    lastAppliedEventId: "",
    lastSequence: 0,
    journalByteOffset: 0,
    capabilitiesDigest: "",
    ...header,
  }
  mkdirSync(join(file, ".."), { recursive: true })
  const body = rows.map((row) => JSON.stringify(row)).join("\n")
  writeFileSync(file, `${JSON.stringify(full)}\n${body.length > 0 ? `${body}\n` : ""}`)
  return full
}

/** Reads a sink file's first line as a parsed header. */
function firstLine(file: string): CcSnapshotHeader {
  const first = readFileSync(file, "utf8").split("\n")[0] ?? ""
  return JSON.parse(first) as CcSnapshotHeader
}

/** Reads a sink file's parsed rows (every line after the first). */
function rowsAfterHeader(file: string): CcRow[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .slice(1)
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as CcRow)
}

/** Truncates a seeded sink to the header plus the first `n` rows. */
function truncateRows(file: string, n: number): void {
  const lines = readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.length > 0)
  writeFileSync(file, [...lines.slice(0, 1 + n), ""].join("\n"))
}

describe("snapshot header", () => {
  test("a fresh cycle persists exactly the seven header fields", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    const res = runStateCycle(file, "sess-1", OPTS, () => [])
    assert.ok(res !== null)
    const header = firstLine(file)
    assert.deepEqual(Object.keys(header).sort(), [
      "capabilitiesDigest",
      "epoch",
      "journalByteOffset",
      "lastAppliedEventId",
      "lastSequence",
      "sessionKey",
      "transcriptFingerprint",
    ])
    assert.equal(header.sessionKey, "sess-1")
    assert.equal(header.epoch, 3)
    assert.equal(header.transcriptFingerprint, "fp-1")
    assert.equal(header.lastAppliedEventId, "")
    assert.equal(header.lastSequence, 0)
    assert.equal(header.capabilitiesDigest, "cap-1")
  })

  test("journalByteOffset points at the first row's byte position", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    runStateCycle(file, "sess-1", OPTS, (ctx) => [{ eventId: ctx.allocateEventId(), v: 1 }])
    const header = firstLine(file)
    const text = readFileSync(file, "utf8")
    const firstRow = text.split("\n")[1] ?? ""
    const rowOffset = Buffer.byteLength(text.split("\n")[0] ?? "", "utf8") + 1
    assert.equal(header.journalByteOffset, rowOffset)
    assert.equal(firstRow.startsWith('{"eventId":"sess-1:1"'), true)
  })

  test("a cycle without identity overrides carries the prior values", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    runStateCycle(file, "sess-1", OPTS, () => [])
    runStateCycle(file, "sess-1", {}, () => [])
    const header = firstLine(file)
    assert.equal(header.epoch, 3)
    assert.equal(header.transcriptFingerprint, "fp-1")
    assert.equal(header.capabilitiesDigest, "cap-1")
  })

  test("rows returned by the modify step are appended and replayed", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    runStateCycle(file, "sess-1", OPTS, (ctx) => [{ eventId: ctx.allocateEventId(), kind: "gate" }])
    const res = runStateCycle(file, "sess-1", OPTS, (ctx) => [
      { eventId: ctx.allocateEventId(), kind: "verdict" },
    ])
    assert.ok(res !== null)
    assert.equal(res.snapshot.lastAppliedEventId, "sess-1:2")
    assert.deepEqual(
      res.rows.map((r) => r.kind),
      ["gate", "verdict"],
    )
    assert.deepEqual(
      rowsAfterHeader(file).map((r) => r.kind),
      ["gate", "verdict"],
    )
  })

  test("every new row is stamped with the session key and an ISO timestamp; the header is not", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    const res = runStateCycle(file, "sess-1", OPTS, (ctx) => [
      { eventId: ctx.allocateEventId(), kind: "gate" },
      { kind: "telemetry" },
    ])
    assert.ok(res !== null)
    const header = firstLine(file)
    assert.equal("sessionID" in header, false, "the header carries no stamp")
    assert.equal("ts" in header, false, "the header carries no stamp")
    for (const row of rowsAfterHeader(file)) {
      assert.equal(row.sessionID, "sess-1")
      assert.match(String(row.ts), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    }
    // The stamped rows replay identically: the stamp survives the round trip.
    assert.deepEqual(
      res.rows.map((r) => ({ sessionID: r.sessionID, kind: r.kind })),
      [
        { sessionID: "sess-1", kind: "gate" },
        { sessionID: "sess-1", kind: "telemetry" },
      ],
    )
  })

  test("a failed persist never throws", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "occupied")
    mkdirSync(file) // a directory where the sink file would be written
    assert.doesNotThrow(() => runStateCycle(file, "sess-1", OPTS, () => []))
  })

  test("lastAppliedEventId skips rows without an eventId", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    runStateCycle(file, "sess-1", OPTS, (ctx) => [{ eventId: ctx.allocateEventId(), kind: "a" }])
    const res = runStateCycle(file, "sess-1", OPTS, () => [{ kind: "telemetry" }])
    assert.ok(res !== null)
    assert.equal(res.snapshot.lastAppliedEventId, "sess-1:1")
  })
})

describe("torn tail", () => {
  test("a final line without a terminating newline is ignored, never parsed", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    seedSink(file, { ...OPTS, lastSequence: 1, lastAppliedEventId: "sess-1:1" }, [
      { eventId: "sess-1:1" },
    ])
    // A torn tail that is even valid JSON must not be applied.
    writeFileSync(file, `${readFileSync(file, "utf8").trimEnd()}\n{"eventId":"sess-1:2"}`)
    const loaded = loadCcState(file, "sess-1")
    assert.deepEqual(loaded.rows, [{ eventId: "sess-1:1" }])
  })

  test("a torn tail in an older generation is ignored too", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    seedSink(`${file}.1`, { lastSequence: 1 }, [{ eventId: "sess-1:1" }])
    writeFileSync(
      `${file}.1`,
      `${readFileSync(`${file}.1`, "utf8").trimEnd()}\n{"eventId":"sess-1:9"}`,
    )
    writeFileSync(file, '{"eventId":"sess-1:2"}\n')
    const loaded = loadCcState(file, "sess-1")
    assert.deepEqual(
      loaded.rows.map((r) => r.eventId),
      ["sess-1:1", "sess-1:2"],
    )
  })
})

describe("cross-generation replay walk", () => {
  test("replays the header generation's post-header rows then newer generations", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    seedSink(`${file}.2`, { lastSequence: 1 }, [{ eventId: "sess-1:1" }])
    seedSink(`${file}.1`, { lastSequence: 2, lastAppliedEventId: "sess-1:2" }, [
      { eventId: "sess-1:2" },
    ])
    writeFileSync(file, '{"eventId":"sess-1:3"}\n')
    const loaded = loadCcState(file, "sess-1")
    assert.ok(loaded.snapshot !== null)
    assert.equal(loaded.snapshot.lastSequence, 2)
    assert.deepEqual(
      loaded.rows.map((r) => r.eventId),
      ["sess-1:2", "sess-1:3"],
    )
  })

  test("the newest generation's header wins", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    seedSink(`${file}.1`, { lastSequence: 1 }, [{ eventId: "sess-1:1" }])
    seedSink(file, { lastSequence: 5, lastAppliedEventId: "sess-1:5" }, [{ eventId: "sess-1:5" }])
    const loaded = loadCcState(file, "sess-1")
    assert.equal(loaded.snapshot?.lastSequence, 5)
    assert.deepEqual(
      loaded.rows.map((r) => r.eventId),
      ["sess-1:5"],
    )
  })

  test("a header naming a different session key is not a header", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    seedSink(file, { sessionKey: "other" }, [{ eventId: "other:1" }])
    const loaded = loadCcState(file, "sess-1")
    assert.equal(loaded.snapshot, null)
    // The mismatched header line is inert: replayed as an opaque row only.
    assert.deepEqual(loaded.rows, [
      {
        sessionKey: "other",
        epoch: 0,
        transcriptFingerprint: "",
        lastAppliedEventId: "",
        lastSequence: 0,
        journalByteOffset: 0,
        capabilitiesDigest: "",
      },
      { eventId: "other:1" },
    ])
  })

  test("a family with rows but no valid header replays chronologically", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    // Newest generation first on disk; no generation starts with a header.
    writeFileSync(`${file}.1`, '{"eventId":"sess-1:1","kind":"old"}\n')
    writeFileSync(
      file,
      '{"eventId":"sess-1:2","kind":"new"}\n{"eventId":"sess-1:1","kind":"dup"}\n',
    )
    const loaded = loadCcState(file, "sess-1")
    assert.equal(loaded.snapshot, null)
    // Chronological order, and dedup keeps the first (oldest) occurrence.
    assert.deepEqual(loaded.rows, [
      { eventId: "sess-1:1", kind: "old" },
      { eventId: "sess-1:2", kind: "new" },
    ])
  })

  test("a cycle after rotation re-anchors the header in the current file", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    seedSink(`${file}.1`, { lastSequence: 2, lastAppliedEventId: "sess-1:2" }, [
      { eventId: "sess-1:2" },
    ])
    writeFileSync(file, '{"eventId":"sess-1:3"}\n')
    const res = runStateCycle(file, "sess-1", OPTS, (ctx) => [
      { eventId: ctx.allocateEventId(), kind: "next" },
    ])
    assert.ok(res !== null)
    assert.equal(res.snapshot.lastSequence, 4)
    assert.deepEqual(
      res.rows.map((r) => r.eventId ?? r.kind),
      ["sess-1:2", "sess-1:3", "sess-1:4"],
    )
    // The rewritten current file now carries the header; replay sees all rows.
    const reloaded = loadCcState(file, "sess-1")
    assert.equal(reloaded.snapshot?.lastSequence, 4)
    assert.equal(reloaded.rows.length, 3)
  })

  test("a persist-time rotation re-anchors the header in the new generation 0", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    seedSink(file, { lastSequence: 1, lastAppliedEventId: "sess-1:1" }, [
      { eventId: "sess-1:1", kind: "a" },
    ])
    // A header line plus one row already exceeds these bounds, so the
    // persist step rotates before rewriting the current file.
    const tiny: CcSinkBounds = { maxBytes: 10, maxGenerations: 2, archiveGenerations: 0 }
    const res = runStateCycle(
      file,
      "sess-1",
      OPTS,
      (ctx) => [{ eventId: ctx.allocateEventId(), kind: "b" }],
      tiny,
    )
    assert.ok(res !== null)
    assert.ok(existsSync(`${file}.1`)) // the pre-rotation generation
    // The current file is a fresh gen 0: header first, then all rows.
    assert.equal(firstLine(file).lastSequence, 2)
    assert.deepEqual(
      rowsAfterHeader(file).map((r) => r.kind),
      ["a", "b"],
    )
    // Replay across the rotated family still works.
    const reloaded = loadCcState(file, "sess-1")
    assert.equal(reloaded.snapshot?.lastSequence, 2)
    assert.deepEqual(
      reloaded.rows.map((r) => r.kind),
      ["a", "b"],
    )
  })
})

describe("replay-scoped dedup", () => {
  test("duplicate eventIds apply once, first occurrence wins", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    seedSink(file, { lastSequence: 2 }, [
      { eventId: "sess-1:1", kind: "a" },
      { eventId: "sess-1:1", kind: "a-dup" },
      { eventId: "sess-1:2", kind: "b" },
    ])
    const loaded = loadCcState(file, "sess-1")
    assert.deepEqual(
      loaded.rows.map((r) => r.kind),
      ["a", "b"],
    )
  })

  test("rows without an eventId always pass through", () => {
    const rows = [{ kind: "x" }, { kind: "y" }]
    assert.deepEqual(dedupByEventId(rows), rows)
    assert.deepEqual(dedupByEventId([]), [])
  })

  test("malformed row lines are skipped, never fatal", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    writeFileSync(file, 'garbage\nnull\n{"eventId":"sess-1:1"}\n')
    const loaded = loadCcState(file, "sess-1")
    assert.deepEqual(loaded.rows, [{ eventId: "sess-1:1" }])
  })
})

describe("lastSequence allocation", () => {
  test("allocation continues from the snapshot-persisted counter", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    seedSink(file, { lastSequence: 41 }, [
      { eventId: "sess-1:39" },
      { eventId: "sess-1:40" },
      { eventId: "sess-1:41" },
    ])
    const first = allocateEventId(file, "sess-1")
    assert.deepEqual(first, { eventId: "sess-1:42", occurrence: 42 })
    const second = allocateEventId(file, "sess-1")
    assert.deepEqual(second, { eventId: "sess-1:43", occurrence: 43 })
  })

  test("pruned rows never reset the eventId sequence (header survives)", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    seedSink(file, { lastSequence: 41 }, [
      { eventId: "sess-1:39" },
      { eventId: "sess-1:40" },
      { eventId: "sess-1:41" },
    ])
    truncateRows(file, 1) // external pruning; row count now 1
    const id = allocateEventId(file, "sess-1")
    assert.equal(id?.occurrence, 42)
  })

  test("pruned rows never reset the eventId sequence (first-load max-scan)", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    writeFileSync(
      file,
      '{"eventId":"sess-1:39"}\n{"eventId":"sess-1:40"}\n{"eventId":"sess-1:41"}\n',
    )
    const lines = readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l.length > 0)
    writeFileSync(file, `${lines[2]}\n`) // only the highest-occurrence row survives
    const id = allocateEventId(file, "sess-1")
    assert.equal(id?.occurrence, 42)
  })

  test("a fresh sink allocates from one", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    assert.deepEqual(allocateEventId(file, "sess-1"), {
      eventId: "sess-1:1",
      occurrence: 1,
    })
    assert.ok(existsSync(file))
  })

  test("allocation inside a cycle is visible to the modify step and persists", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    const seen: string[] = []
    runStateCycle(file, "sess-1", OPTS, (ctx) => {
      seen.push(ctx.allocateEventId(), ctx.allocateEventId())
      return seen.map((eventId) => ({ eventId }))
    })
    assert.deepEqual(seen, ["sess-1:1", "sess-1:2"])
    assert.equal(firstLine(file).lastSequence, 2)
    assert.equal(firstLine(file).lastAppliedEventId, "sess-1:2")
  })

  test("a contended lock fails open with null instead of blocking", () => {
    const dir = makeTempDir()
    tempDirs.push(dir)
    const file = join(dir, "sess-1.jsonl")
    writeFileSync(`${file}.pidlock`, JSON.stringify({ pid: process.pid }))
    assert.equal(allocateEventId(file, "sess-1", { budgetMs: 0 }), null)
    assert.equal(
      runStateCycle(file, "sess-1", OPTS, () => [], undefined, { budgetMs: 0 }),
      null,
    )
  })
})

describe("parsing and scanning helpers", () => {
  test("parseCcSnapshotHeader rejects malformed lines", () => {
    assert.equal(parseCcSnapshotHeader("not json"), null)
    assert.equal(parseCcSnapshotHeader("null"), null)
    assert.equal(parseCcSnapshotHeader("[1,2]"), null)
    assert.equal(parseCcSnapshotHeader('{"sessionKey":"s"}'), null)
    assert.equal(
      parseCcSnapshotHeader(
        '{"sessionKey":"s","epoch":"x","transcriptFingerprint":"","lastAppliedEventId":"","lastSequence":0,"journalByteOffset":0,"capabilitiesDigest":""}',
      ),
      null,
    )
    assert.ok(
      parseCcSnapshotHeader(
        '{"sessionKey":"s","epoch":0,"transcriptFingerprint":"","lastAppliedEventId":"","lastSequence":0,"journalByteOffset":0,"capabilitiesDigest":""}',
      ) !== null,
    )
  })

  test("parseOccurrence extracts the occurrence component safely", () => {
    assert.equal(parseOccurrence("sess-1:42"), 42)
    assert.equal(parseOccurrence("42"), 42)
    assert.equal(parseOccurrence("sess-1:"), 0)
    assert.equal(parseOccurrence("sess-1:abc"), 0)
    assert.equal(parseOccurrence(undefined), 0)
    assert.equal(parseOccurrence(42), 0)
    assert.equal(parseOccurrence("sess-1:-3"), 0)
  })

  test("maxScanSequence scans occurrences, never row count", () => {
    assert.equal(maxScanSequence([{ eventId: "s:3" }, { eventId: "s:41" }, {}]), 41)
    assert.equal(maxScanSequence([]), 0)
    assert.equal(maxScanSequence([{}, { other: 1 }]), 0)
  })

  test("ccEventId joins the session key and occurrence", () => {
    assert.equal(ccEventId("sess-1", 7), "sess-1:7")
  })
})
