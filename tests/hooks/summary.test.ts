/**
 * @fileoverview Session-summary boundary tests: `countSessionActivity` derives
 * counts from this session's journal entries only (wrong-session entries and
 * the promoted-PASS duplicate are excluded), `formatSessionSummary`
 * singularizes 1-counts and names the journal, `formatAllGreenLine` renders
 * the zero-activity line, `isInactive` gates the quiet-silent condition, and
 * `readJournalEntries` fails open on a missing/unreadable file and skips
 * malformed lines. Pure layer — no host, no wiring.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as path from "node:path"

import { turnstile } from "../../opencode/turnstile.ts"
import { readJournalEntries } from "../../src/journal/journal.ts"
import type { Host } from "../../src/util/types.ts"
import {
  countSessionActivity,
  formatAllGreenLine,
  formatSessionSummary,
  isInactive,
  sessionTokenTotals,
} from "../../src/journal/summary.ts"
import { zeroTotals } from "../../src/dispatch/token-usage.ts"
import { createHooksCore } from "../../src/hooks/hooks-core.ts"
import { startEventStream } from "../../src/hooks/hooks-events.ts"
import {
  isolatedEnv,
  journalEntries,
  makeFakeHost,
  tmpDir,
  waitUntil,
  type FakeHost,
} from "../support/helpers.ts"

/** A gate PASS marker first-sight entry for a parent. */
const pass = (sid: string): Record<string, unknown> => ({
  type: "gate",
  sessionID: sid,
  result: "PASS",
})

/** A promoted PASS entry (the promote-on-evidence duplicate). */
const promoted = (sid: string): Record<string, unknown> => ({
  type: "gate",
  sessionID: sid,
  result: "PASS",
  event: "promoted",
  verified: true,
})

/** A blocked dispatch entry. */
const blockedDispatch = (sid: string): Record<string, unknown> => ({
  type: "dispatch",
  sessionID: sid,
  agent: "executor",
  description: "",
  blocked: true,
})

/** A waived gate entry (prompt-channel waiver). */
const waived = (sid: string): Record<string, unknown> => ({
  type: "gate",
  sessionID: sid,
  result: "WAIVED",
  channel: "prompt",
})

/** Active-session fixture: two claims (one promoted), one block, one waiver. */
const activeEntries = (sid: string): Array<Record<string, unknown>> => [
  pass(sid),
  promoted(sid),
  blockedDispatch(sid),
  waived(sid),
]

/** `countSessionActivity` counts only entries whose sessionID matches. */
test("countSessionActivity derives counts from matching entries only", () => {
  const counts = countSessionActivity(
    [...activeEntries("p1"), pass("p2"), blockedDispatch("p2"), waived("other")],
    "p1",
  )
  assert.deepEqual(counts, { verified: 1, blockedDispatches: 1, waivers: 1, loopsSuspended: 0 })
})

/** The `event:"promoted"` filter prevents a promoted claim double-counting. */
test("countSessionActivity does not double-count a promoted PASS", () => {
  const counts = countSessionActivity(
    [pass("p1"), pass("p1"), promoted("p1"), promoted("p1")],
    "p1",
  )
  assert.equal(counts.verified, 2)
})

/** A standalone promoted entry (no marker entry in the window — reachable
 *  only via a journal-rotation straddle) still counts zero, per the filter. */
test("countSessionActivity excludes a standalone promoted PASS entry", () => {
  const counts = countSessionActivity([promoted("p1")], "p1")
  assert.deepEqual(counts, { verified: 0, blockedDispatches: 0, waivers: 0, loopsSuspended: 0 })
})

/** Mixed non-matching entries (other types, other results) are ignored. */
test("countSessionActivity ignores non-counted entry shapes", () => {
  const counts = countSessionActivity(
    [
      { type: "gate", sessionID: "p1", result: "FAIL" },
      { type: "verdict", sessionID: "p1", marker: "VERDICT: APPROVE" },
      { type: "dispatch", sessionID: "p1", agent: "reviewer" },
      { type: "setup", digest: "x" },
    ],
    "p1",
  )
  assert.deepEqual(counts, { verified: 0, blockedDispatches: 0, waivers: 0, loopsSuspended: 0 })
})

/** Every count zero is the inactive condition; any activity is not. */
test("isInactive is true only when all counts are zero", () => {
  assert.equal(
    isInactive({ verified: 0, blockedDispatches: 0, waivers: 0, loopsSuspended: 0 }),
    true,
  )
  assert.equal(
    isInactive({ verified: 1, blockedDispatches: 0, waivers: 0, loopsSuspended: 0 }),
    false,
  )
  assert.equal(
    isInactive({ verified: 0, blockedDispatches: 2, waivers: 0, loopsSuspended: 0 }),
    false,
  )
  assert.equal(
    isInactive({ verified: 0, blockedDispatches: 0, waivers: 1, loopsSuspended: 0 }),
    false,
  )
  assert.equal(
    isInactive({ verified: 0, blockedDispatches: 0, waivers: 0, loopsSuspended: 1 }),
    false,
  )
})

/** The recap line matches the issue's example wording with singular nouns. */
test("formatSessionSummary singularizes 1-counts and names the journal", () => {
  assert.equal(
    formatSessionSummary(
      { verified: 5, blockedDispatches: 1, waivers: 0, loopsSuspended: 0 },
      "/m/t.jsonl",
    ),
    "turnstile: 5 test-claims verified · 1 premature dispatch blocked · 0 waivers · journal /m/t.jsonl",
  )
})

/** Zero and ≥2 counts use the plural noun forms. */
test("formatSessionSummary pluralizes 0 and multi-counts", () => {
  assert.equal(
    formatSessionSummary(
      { verified: 0, blockedDispatches: 2, waivers: 3, loopsSuspended: 0 },
      "/m/t.jsonl",
    ),
    "turnstile: 0 test-claims verified · 2 premature dispatches blocked · 3 waivers · journal /m/t.jsonl",
  )
})

/** A non-zero loopsSuspended count appends the loop segment (singular at 1). */
test("formatSessionSummary appends the loop segment when loops suspended", () => {
  assert.equal(
    formatSessionSummary(
      { verified: 0, blockedDispatches: 0, waivers: 0, loopsSuspended: 1 },
      "/m/t.jsonl",
    ),
    "turnstile: 0 test-claims verified · 0 premature dispatches blocked · 0 waivers · 1 loop suspended · journal /m/t.jsonl",
  )
  assert.equal(
    formatSessionSummary(
      { verified: 0, blockedDispatches: 0, waivers: 0, loopsSuspended: 2 },
      "/m/t.jsonl",
    ),
    "turnstile: 0 test-claims verified · 0 premature dispatches blocked · 0 waivers · 2 loops suspended · journal /m/t.jsonl",
  )
})

/** A `loop-suspended` journal entry counts into loopsSuspended. */
test("countSessionActivity counts loop-suspended entries", () => {
  const counts = countSessionActivity(
    [
      { type: "loop-suspended", sessionID: "p1", kind: "tool" },
      { type: "loop-suspended", sessionID: "p2", kind: "test" },
    ],
    "p1",
  )
  assert.equal(counts.loopsSuspended, 1)
})

/** Non-null non-zero totals append the token segment before the journal
 *  segment, counts compacted and cost at four decimals. */
test("formatSessionSummary appends the token rollup when totals exist", () => {
  const t = { ...zeroTotals(), input: 12300, output: 1200, cost: 0.045 }
  assert.equal(
    formatSessionSummary(
      { verified: 1, blockedDispatches: 0, waivers: 0, loopsSuspended: 0 },
      "/m/t.jsonl",
      t,
    ),
    "turnstile: 1 test-claims verified · 0 premature dispatches blocked · 0 waivers · 12.3k in/1.2k out tok · $0.0450 · journal /m/t.jsonl",
  )
})

/** Sub-1000 counts render raw. */
test("formatSessionSummary renders sub-1000 token counts raw", () => {
  const t = { ...zeroTotals(), input: 999, output: 12, cost: 0.0001 }
  const line = formatSessionSummary(
    { verified: 0, blockedDispatches: 0, waivers: 0, loopsSuspended: 0 },
    "/m/t.jsonl",
    t,
  )
  assert.match(line, / · 999 in\/12 out tok · \$0\.0001 · journal/)
})

/** Null and all-zero totals keep the two-argument output byte-identical. */
test("formatSessionSummary omits the token segment for null and zero totals", () => {
  const counts = { verified: 1, blockedDispatches: 0, waivers: 0, loopsSuspended: 0 }
  const twoArg = formatSessionSummary(counts, "/m/t.jsonl")
  assert.equal(formatSessionSummary(counts, "/m/t.jsonl", null), twoArg)
  assert.equal(formatSessionSummary(counts, "/m/t.jsonl", zeroTotals()), twoArg)
})

/** A non-zero denominator (input + cacheRead) appends the integer cache-hit
 *  percent inside the token segment. */
test("formatSessionSummary appends the cache-hit percent when denominator non-zero", () => {
  const t = { ...zeroTotals(), input: 100, cacheRead: 420, cost: 0.01 }
  const line = formatSessionSummary(
    { verified: 0, blockedDispatches: 0, waivers: 0, loopsSuspended: 0 },
    "/m/t.jsonl",
    t,
  )
  assert.match(line, / · 100 in\/0 out tok · 81% cache-hit · \$0\.0100 · journal/)
})

/** A zero denominator (input + cacheRead) omits the cache-hit percent while
 *  the rest of the token segment is unchanged. */
test("formatSessionSummary omits the cache-hit percent when denominator zero", () => {
  const t = { ...zeroTotals(), input: 100, output: 5, cost: 0.01 }
  const line = formatSessionSummary(
    { verified: 0, blockedDispatches: 0, waivers: 0, loopsSuspended: 0 },
    "/m/t.jsonl",
    t,
  )
  assert.doesNotMatch(line, /cache-hit/)
  assert.match(line, / · 100 in\/5 out tok · \$0\.0100 · journal/)
})

/** `sessionTokenTotals` folds matching token-usage rows and returns null
 *  when nothing matches or everything is zero. */
test("sessionTokenTotals folds matching rows and returns null otherwise", () => {
  const row = (
    sid: string,
    tokens: Record<string, unknown>,
    cost = 0,
  ): Record<string, unknown> => ({
    type: "token-usage",
    sessionID: sid,
    tokens,
    cost,
  })
  const entries = [
    row("p1", { input: 10, output: 5 }, 0.01),
    row("p2", { input: 100 }, 1),
    row("p1", { input: 1, cacheRead: 7, cacheWrite: 3, reasoning: 2 }, 0.02),
    { type: "gate", sessionID: "p1", result: "PASS" },
  ]
  assert.deepEqual(sessionTokenTotals(entries, "p1"), {
    input: 11,
    output: 5,
    reasoning: 2,
    cacheRead: 7,
    cacheWrite: 3,
    cost: 0.03,
  })
  assert.equal(sessionTokenTotals(entries, "p3"), null)
  assert.equal(sessionTokenTotals([row("p1", {})], "p1"), null, "all-zero rows yield null")
  assert.equal(sessionTokenTotals([], "p1"), null)
})

/** A session with both per-message rows and a rollup row counts from the
 *  rollup only (per-message mode also flushes a rollup at idle; counting
 *  both would double). */
test("sessionTokenTotals prefers the rollup over per-message rows", () => {
  const row = (tokens: Record<string, unknown>, event?: string): Record<string, unknown> => ({
    type: "token-usage",
    sessionID: "p1",
    tokens,
    cost: 0.01,
    ...(event ? { event } : {}),
  })
  const entries = [
    row({ input: 100, output: 50 }),
    row({ input: 100, output: 50 }, "session-rollup"),
  ]
  assert.deepEqual(sessionTokenTotals(entries, "p1"), {
    input: 100,
    output: 50,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0.01,
  })
})

/** Malformed token/cost fields fold as zeros rather than throwing. */
test("sessionTokenTotals tolerates malformed rows as zeros", () => {
  const entries = [
    { type: "token-usage", sessionID: "p1", tokens: "bogus", cost: "x" },
    { type: "token-usage", sessionID: "p1", tokens: { input: 4 }, cost: 0.5 },
  ]
  assert.deepEqual(sessionTokenTotals(entries, "p1"), {
    input: 4,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0.5,
  })
})

/** The all-green line for the "on" mode's zero-activity sessions. */
test("formatAllGreenLine names the journal and the green state", () => {
  assert.equal(
    formatAllGreenLine("/m/t.jsonl"),
    "turnstile: all gates green this session · journal /m/t.jsonl",
  )
})

/** Fail-open read: a missing file yields []. */
test("readJournalEntries returns [] for a missing file", () => {
  assert.deepEqual(readJournalEntries(path.join(tmpDir(), "no-such.jsonl")), [])
})

/** A directory in place of the file (unreadable) also fails open. */
test("readJournalEntries fails open when the path is a directory", () => {
  assert.deepEqual(readJournalEntries(tmpDir()), [])
})

/** Malformed lines are skipped; valid object lines around them still parse. */
test("readJournalEntries skips malformed lines and keeps the rest", () => {
  const dir = tmpDir()
  const p = path.join(dir, "turnstile.jsonl")
  fs.writeFileSync(
    p,
    [
      JSON.stringify({ type: "gate", sessionID: "p1", result: "PASS" }),
      "not json at all",
      JSON.stringify([1, 2]),
      "42",
      JSON.stringify({ type: "dispatch", sessionID: "p1", blocked: true }),
      "",
    ].join("\n"),
  )
  const entries = readJournalEntries(p)
  assert.equal(entries.length, 2)
  assert.equal(entries[0]!.type, "gate")
  assert.equal(entries[1]!.type, "dispatch")
})

// ── wiring: the session.idle event handler (fail-open, once per session) ──

/**
 * Boots the plugin on a fake host with injected config overrides, returning
 * the disposer, the metrics dir, and the fake-host tables.
 * @param host The fake host to boot on.
 * @param configOverrides Config overrides applied last (tests).
 */
async function bootIdle(
  host: Host,
  configOverrides: Record<string, unknown> = {},
): Promise<{ dispose: () => void; metricsDir: string; fake: FakeHost }> {
  const metricsDir = tmpDir()
  const setup = turnstile(host, {
    env: isolatedEnv(metricsDir),
    config: { home: metricsDir, ...configOverrides },
  })
  const dispose = (await setup(host)) as () => void
  return { dispose, metricsDir, fake: host as FakeHost }
}

/**
 * Appends raw journal lines to the booted metrics dir's journal.
 * @param metricsDir The metrics dir whose journal to seed.
 * @param entries Entry objects to append (one JSONL line each).
 */
function seedJournal(metricsDir: string, entries: Array<Record<string, unknown>>): void {
  fs.appendFileSync(
    path.join(metricsDir, "opencode", "turnstile.jsonl"),
    entries.map((e) => JSON.stringify(e)).join("\n") + "\n",
  )
}

/** An active-session fixture seeded before the idle event. */
const seedActive = (metricsDir: string): void =>
  seedJournal(metricsDir, [...activeEntries("p1"), pass("p1")])

/** Seeds a per-session sink with the active-session fixture for `p1`. */
const seedActiveSessionSink = (metricsDir: string): void => {
  fs.mkdirSync(path.join(metricsDir, "opencode", "sessions"), { recursive: true })
  fs.appendFileSync(
    path.join(metricsDir, "opencode", "sessions", "p1.jsonl"),
    [...activeEntries("p1"), pass("p1")].map((e) => JSON.stringify(e)).join("\n") + "\n",
  )
}

/** The journal's session-summary entries. */
const summaryEntries = (metricsDir: string): Array<Record<string, any>> =>
  journalEntries(metricsDir).filter((e) => e.type === "session-summary")

/** Under `journalPerSession`, the summary reads the session's own sink:
 *  the recap counts rows seeded on `sessions/p1.jsonl` (not the shared
 *  journal) and the proof row lands on the same sink. */
test("session.idle under journalPerSession reads the per-session sink", async () => {
  const h = makeFakeHost({ tui: true })
  const { dispose, metricsDir } = await bootIdle(h.host, {
    sessionSummary: "quiet",
    journalPerSession: true,
  })
  seedActiveSessionSink(metricsDir)
  await h.pushEvent({ type: "session.idle", data: { sessionID: "p1" } })
  const sink = "sessions/p1.jsonl"
  const entries = journalEntries(metricsDir, sink).filter((e) => e.type === "session-summary")
  assert.equal(entries.length, 1, "the proof row lands on the session sink")
  assert.equal(entries[0]!.verified, 2)
  assert.match(String(entries[0]!.text), /^turnstile: 2 test-claims verified/)
  assert.equal(
    journalEntries(metricsDir).filter((e) => e.type === "session-summary").length,
    0,
    "no summary proof row lands on the shared journal",
  )
  assert.match(h.toasts[0]!.message, /1 premature dispatch blocked · 1 waiver/)
  dispose()
})

/** Under `journalPerSession`, a session whose resolved parent fails the
 *  replay-session shape rule falls back to the shared sink (mirroring
 *  `sinkFor`), for both the read and the proof row. */
test("session.idle under journalPerSession falls back to the shared sink for a shape-failing id", async () => {
  const h = makeFakeHost({ tui: true })
  const { dispose, metricsDir } = await bootIdle(h.host, {
    sessionSummary: "quiet",
    journalPerSession: true,
  })
  seedJournal(metricsDir, [...activeEntries("p1!"), pass("p1!")])
  await h.pushEvent({ type: "session.idle", data: { sessionID: "p1!" } })
  const entries = summaryEntries(metricsDir)
  assert.equal(entries.length, 1, "the proof row lands on the shared journal")
  assert.equal(entries[0]!.sessionID, "p1!")
  assert.equal(entries[0]!.verified, 2)
  assert.match(String(entries[0]!.text), /^turnstile: 2 test-claims verified/)
  dispose()
})

/** An active session surfaces its recap line exactly once, toast included. */
test("session.idle surfaces once per session and toasts the recap", async () => {
  const h = makeFakeHost({ tui: true })
  const { dispose, metricsDir } = await bootIdle(h.host, { sessionSummary: "quiet" })
  seedActive(metricsDir)
  await h.pushEvent({ type: "session.idle", data: { sessionID: "p1" } })
  await h.pushEvent({ type: "session.idle", data: { sessionID: "p1" } })
  const entries = summaryEntries(metricsDir)
  assert.equal(entries.length, 1, "the second idle is deduped")
  assert.equal(entries[0]!.sessionID, "p1")
  assert.equal(entries[0]!.verified, 2)
  assert.equal(entries[0]!.blockedDispatches, 1)
  assert.equal(entries[0]!.waivers, 1)
  assert.match(String(entries[0]!.text), /^turnstile: 2 test-claims verified/)
  assert.equal(h.toasts.length, 1, "the toast fires once")
  assert.equal(h.toasts[0]!.variant, "success")
  assert.match(h.toasts[0]!.message, /1 premature dispatch blocked · 1 waiver/)
  dispose()
})

/** An active session with token-usage rows carries the token segment in the
 *  journaled recap line (the rollup row flushed at idle is visible to the
 *  summary's journal read). */
test("session.idle recap carries the token rollup when rows exist", async () => {
  const h = makeFakeHost()
  const { dispose, metricsDir } = await bootIdle(h.host, {
    sessionSummary: "quiet",
    tokenUsage: "summary",
  })
  seedActive(metricsDir)
  await h.pushEvent({
    type: "message.updated",
    data: {
      info: {
        id: "msg_1",
        role: "assistant",
        finish: "stop",
        tokens: { input: 1200, output: 300 },
        cost: 0.01,
        sessionID: "p1",
      },
    },
  })
  await h.pushEvent({ type: "session.idle", data: { sessionID: "p1" } })
  const entries = summaryEntries(metricsDir)
  assert.equal(entries.length, 1)
  assert.match(String(entries[0]!.text), /1\.2k in\/300 out tok · \$0\.0100/)
  dispose()
})

/** The 2.4.1 execution trigger delivers the same recap end to end: a turn
 *  accumulated via `session.step.ended` flushes and surfaces through
 *  `session.execution.succeeded` (the shared session-end body). */
test("session.execution.succeeded surfaces the recap like session.idle", async () => {
  const h = makeFakeHost({ tui: true })
  const { dispose, metricsDir } = await bootIdle(h.host, {
    sessionSummary: "quiet",
    tokenUsage: "summary",
  })
  seedActive(metricsDir)
  await h.pushEvent({
    type: "session.step.ended",
    data: {
      sessionID: "p1",
      assistantMessageID: "msg_1",
      finish: "stop",
      tokens: { input: 1200, output: 300 },
      cost: 0.01,
    },
  })
  await h.pushEvent({ type: "session.execution.succeeded", data: { sessionID: "p1" } })
  const entries = summaryEntries(metricsDir)
  assert.equal(entries.length, 1)
  assert.match(String(entries[0]!.text), /1\.2k in\/300 out tok · \$0\.0100/)
  assert.equal(h.toasts.length, 1, "the toast fires once")
  dispose()
})

/** In per-message mode the recap shows the un-doubled totals: the rollup row
 *  flushed at idle is preferred over the per-message rows it mirrors. */
test("session.idle recap in per-message mode shows un-doubled totals", async () => {
  const h = makeFakeHost()
  const { dispose, metricsDir } = await bootIdle(h.host, {
    sessionSummary: "quiet",
    tokenUsage: "per-message",
  })
  seedActive(metricsDir)
  await h.pushEvent({
    type: "message.updated",
    data: {
      info: {
        id: "msg_1",
        role: "assistant",
        finish: "stop",
        tokens: { input: 100, output: 50 },
        cost: 0.01,
        sessionID: "p1",
      },
    },
  })
  await h.pushEvent({ type: "session.idle", data: { sessionID: "p1" } })
  const entries = summaryEntries(metricsDir)
  assert.equal(entries.length, 1)
  assert.match(String(entries[0]!.text), /100 in\/50 out tok · \$0\.0100/)
  assert.doesNotMatch(String(entries[0]!.text), /200 in/)
  dispose()
})

/** Zero-activity sessions stay silent under the quiet default. */
test("session.idle quiet-mode stays silent for a zero-activity session", async () => {
  const h = makeFakeHost({ tui: true })
  const { dispose, metricsDir } = await bootIdle(h.host)
  await h.pushEvent({ type: "session.idle", data: { sessionID: "p1" } })
  assert.equal(summaryEntries(metricsDir).length, 0, "no delivery proof is journaled")
  assert.equal(h.toasts.length, 0, "nothing is toasted")
  dispose()
})

/** The "on" mode prints the all-green line for a zero-activity session. */
test("session.idle on-mode prints the all-green line for zero activity", async () => {
  const h = makeFakeHost({ tui: true })
  const { dispose, metricsDir } = await bootIdle(h.host, { sessionSummary: "on" })
  await h.pushEvent({ type: "session.idle", data: { sessionID: "p1" } })
  const entries = summaryEntries(metricsDir)
  assert.equal(entries.length, 1)
  assert.match(String(entries[0]!.text), /all gates green this session/)
  assert.equal(h.toasts.length, 1)
  assert.match(h.toasts[0]!.message, /all gates green/)
  dispose()
})

/** The "off" mode journals nothing and toasts nothing. */
test("session.idle off-mode stays fully silent", async () => {
  const h = makeFakeHost({ tui: true })
  const { dispose, metricsDir } = await bootIdle(h.host, { sessionSummary: "off" })
  seedActive(metricsDir)
  await h.pushEvent({ type: "session.idle", data: { sessionID: "p1" } })
  assert.equal(summaryEntries(metricsDir).length, 0)
  assert.equal(h.toasts.length, 0)
  dispose()
})

/** A toast failure journals an error entry and never propagates. */
test("session.idle toast failure journals and never propagates", async () => {
  const h = makeFakeHost({ tui: true, toastReject: true })
  const { dispose, metricsDir } = await bootIdle(h.host)
  seedActive(metricsDir)
  await h.pushEvent({ type: "session.idle", data: { sessionID: "p1" } })
  const entries = summaryEntries(metricsDir)
  assert.equal(entries.length, 1, "the delivery proof is journaled despite the toast failure")
  const errors = journalEntries(metricsDir).filter(
    (e) => e.type === "error" && String(e.error).includes("session-summary toast"),
  )
  assert.equal(errors.length, 1, "the toast failure is journaled")
  dispose()
})

/** A host without the tui surface delivers journal-only (the headless path). */
test("session.idle on a host without tui journals the recap with no toast", async () => {
  const h = makeFakeHost()
  const { dispose, metricsDir } = await bootIdle(h.host)
  seedActive(metricsDir)
  await h.pushEvent({ type: "session.idle", data: { sessionID: "p1" } })
  assert.equal(summaryEntries(metricsDir).length, 1)
  assert.equal(h.toasts.length, 0)
  dispose()
})

/** The `session-summary` proof row is journaled before the session-end
 *  anchor await: a forever-pending `anchorAsync` (the headless teardown
 *  window) still leaves the proof row in the journal. */
test("session-summary proof row lands even when the anchor never resolves", async () => {
  const metricsDir = tmpDir()
  const ctx = createHooksCore({
    env: isolatedEnv(metricsDir),
    config: { home: metricsDir, sessionSummary: "on" },
  })
  ctx.journaler.anchorAsync = () => new Promise(() => {})
  const controller = new AbortController()
  async function* subscribe(): AsyncIterable<{ type: string; data?: unknown }> {
    yield { type: "session.idle", data: { sessionID: "p1" } }
  }
  // The stream parks on the pending anchor await, so the supervision
  // promise is never awaited: the abort marks the teardown the test
  // simulates.
  startEventStream(
    ctx,
    subscribe as unknown as (options?: { signal?: AbortSignal }) => AsyncIterable<never>,
    controller.signal,
  )
  await waitUntil(() => summaryEntries(metricsDir).length === 1)
  controller.abort()
})

/** An event without a sessionID is inert (no dedupe add, no delivery). */
test("session.idle without a sessionID is inert", async () => {
  const h = makeFakeHost({ tui: true })
  const { dispose, metricsDir } = await bootIdle(h.host, { sessionSummary: "on" })
  await h.pushEvent({ type: "session.idle", data: {} })
  assert.equal(summaryEntries(metricsDir).length, 0)
  assert.equal(h.toasts.length, 0)
  dispose()
})
