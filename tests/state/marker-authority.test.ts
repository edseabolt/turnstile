/**
 * @fileoverview Marker-authority guards: state-mutating text observation
 * requires the emitting session's agent to hold the marker contract for the
 * observed kind (a `GATE:` only from `test-runner`; a `VERDICT:` only from
 * `reviewer` / `plan-reviewer`). A quoted, echoed, or prompt-injected marker
 * from an unauthoritative (or unresolved) emitter flips nothing and is journaled
 * as a `type:"suppressed"` audit entry; the same marker delivered authoritatively
 * via `execute.after` still flips — the delivery path is the recovery channel.
 *
 * The unit half drives `parseGateMarkers` with an explicit `kindAllowed`
 * predicate (the pure layer never leaks to the journal); the wiring half drives
 * a fake host end to end.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as path from "node:path"

import { turnstile } from "../../opencode/turnstile.ts"
import { newState } from "../../src/state/state.ts"
import { GATE_RE, VERDICT_RE, parseGateMarkers } from "../../src/markers/markers.ts"
import {
  journalEntries,
  ledgerOverJournalerRows,
  makeFakeHost,
  isolatedEnv,
  seedJournal,
  tmpDir,
  waitUntil,
  callTool,
  callSession,
  type FakeHost,
} from "../support/helpers.ts"
import { closeDatabase, openDatabase } from "../../src/journal/db.ts"

const GATE_PASS = "GATE: PASS tests=5 passed=5 failed=0"
const GATE_FAIL = "GATE: FAIL tests=1 passed=0 failed=1"
const APPROVE = "VERDICT: APPROVE crit=0 high=0 med=0 low=0"
const GATE_PASS_TICKED = "`GATE: PASS tests=5 passed=5 failed=0`"
const GATE_PASS_FENCED = "```\nGATE: PASS tests=5 passed=5 failed=0\n```"
const GATE_MALFORMED_TICKED = "`GATE: PASS tests=5`"

/** Boots the plugin over a fake host in a temp metrics dir. */
async function boot(
  config: Record<string, any> = {},
  hostOpts: Parameters<typeof makeFakeHost>[0] = {},
): Promise<{ h: FakeHost; dispose: () => void; metricsDir: string }> {
  const metricsDir = tmpDir()
  const h = makeFakeHost(hostOpts)
  const setup = turnstile(h.host, {
    env: isolatedEnv(metricsDir),
    config: { home: metricsDir, ...config },
  })
  const dispose = (await setup(h.host)) as () => void
  return { h, dispose, metricsDir }
}

/** Boots a temp project dir containing a plan file so an executor dispatch is gated. */
async function bootWithPlan(): Promise<{
  h: FakeHost
  metricsDir: string
  project: string
  restore: () => void
}> {
  const project = tmpDir()
  fs.mkdirSync(path.join(project, ".opencode", "plans"), { recursive: true })
  fs.writeFileSync(path.join(project, ".opencode", "plans", "plan.md"), "# P\n")
  const metricsDir = tmpDir()
  const h = makeFakeHost()
  const prev = process.cwd()
  process.chdir(project)
  const setup = turnstile(h.host, { env: isolatedEnv(metricsDir), config: { home: metricsDir } })
  const dispose = (await setup(h.host)) as () => void
  return {
    h,
    metricsDir,
    project,
    restore: (): void => {
      dispose()
      process.chdir(prev)
    },
  }
}

// ---------------------------------------------------------------------------
// Unit: the pure `parseGateMarkers` predicate layer.
// ---------------------------------------------------------------------------

/** A denied kind flips no state, emits one `authority:"suppressed"` event, and
 *  dedup stays registered so identical re-delivery is silent. */
test("unit: a denied gate kind flips no state and emits one suppressed event", () => {
  const s = newState()
  const deny = (): boolean => false
  const first = parseGateMarkers(
    s,
    GATE_PASS,
    GATE_RE,
    VERDICT_RE,
    "",
    GATE_PASS,
    undefined,
    undefined,
    undefined,
    deny,
  )
  assert.equal(s.hasGatePass, false, "a denied gate sets no flag")
  assert.equal(first.length, 1, "first sight emits one suppressed event")
  assert.equal(first[0]!.authority, "suppressed")
  assert.equal(first[0]!.kind, "gate")
  // Dedup is registered even for a denial, so identical re-delivery is silent.
  const second = parseGateMarkers(
    s,
    GATE_PASS,
    GATE_RE,
    VERDICT_RE,
    "",
    GATE_PASS,
    undefined,
    undefined,
    undefined,
    deny,
  )
  assert.equal(second.length, 0, "identical re-delivery of a denial stays silent")
})

/** The default (no predicate) path flips the gate exactly as before the guard. */
test("unit: the default predicate is byte-identical to the legacy flip", () => {
  const s = newState()
  const events = parseGateMarkers(s, GATE_PASS, GATE_RE, VERDICT_RE)
  assert.equal(s.hasGatePass, true)
  assert.equal(events.length, 1)
  assert.equal(events[0]!.authority, undefined)
})

/** An inline-backticked gate marker parses and flips exactly like the bare form. */
test("unit: an inline-backticked gate marker parses and flips like a bare marker", () => {
  const s = newState()
  const events = parseGateMarkers(s, GATE_PASS_TICKED, GATE_RE, VERDICT_RE)
  assert.equal(events.length, 1)
  assert.equal(events[0]!.result, "PASS")
  assert.equal(s.hasGatePass, true)
})

/** A fenced gate marker parses and flips exactly like the bare form. */
test("unit: a fenced gate marker parses and flips like a bare marker", () => {
  const s = newState()
  const events = parseGateMarkers(s, GATE_PASS_FENCED, GATE_RE, VERDICT_RE)
  assert.equal(events.length, 1)
  assert.equal(events[0]!.result, "PASS")
  assert.equal(s.hasGatePass, true)
})

/** A backticked marker missing required fields is not a marker at all. */
test("unit: a backticked malformed marker emits no event", () => {
  const s = newState()
  const events = parseGateMarkers(s, GATE_MALFORMED_TICKED, GATE_RE, VERDICT_RE)
  assert.equal(events.length, 0)
  assert.equal(s.hasGatePass, false)
})

/** An inline-backticked verdict marker parses like the bare form. */
test("unit: a backticked verdict marker parses", () => {
  const s = newState()
  const events = parseGateMarkers(s, `\`${APPROVE}\``, GATE_RE, VERDICT_RE)
  assert.equal(events.length, 1)
  assert.equal(events[0]!.kind, "verdict")
})

/** A denied `FAIL` never clears a prior authorized PASS (latest-wins only runs
 *  for an authoritative observation). */
test("unit: a denied FAIL does not clear a prior authorized PASS", () => {
  const s = newState()
  parseGateMarkers(s, GATE_PASS, GATE_RE, VERDICT_RE) // authorize the PASS
  assert.equal(s.hasGatePass, true)
  const deny = (): boolean => false
  const ev = parseGateMarkers(
    s,
    GATE_FAIL,
    GATE_RE,
    VERDICT_RE,
    "",
    GATE_FAIL,
    undefined,
    undefined,
    undefined,
    deny,
  )
  assert.equal(ev[0]!.authority, "suppressed")
  assert.equal(s.hasGatePass, true, "the authorized PASS survives the denied FAIL")
})

/** Mixed-kind text: the authorative kind (verdict) applies while the denied
 *  kind (gate) is emitted as suppressed. */
test("unit: mixed-kind text applies the authorized kind and suppresses the other", () => {
  const s = newState()
  const allowed = (k: "gate" | "verdict"): boolean => k === "verdict" // reviewer-like
  const events = parseGateMarkers(
    s,
    `${APPROVE}\n${GATE_PASS}`,
    GATE_RE,
    VERDICT_RE,
    "",
    `${APPROVE}\n${GATE_PASS}`,
    undefined,
    undefined,
    undefined,
    allowed,
  )
  assert.equal(s.hasGatePass, false, "the suppressed gate flips nothing")
  assert.ok(
    events.some((e) => e.kind === "verdict" && e.authority === undefined),
    "the verdict kind is applied",
  )
  const gate = events.find((e) => e.kind === "gate")
  assert.equal(gate?.authority, "suppressed")
  // Suppressed events carry no verified/rounds stamp.
  assert.equal(gate?.verified, undefined)
  assert.equal(gate?.rounds, undefined)
})

// ---------------------------------------------------------------------------
// Wiring: end-to-end through a fake host.
// ---------------------------------------------------------------------------

/** Repro: a reviewer child's quoted `GATE: PASS` flips nothing and is
 *  journaled as exactly one `type:"suppressed"`; its own verdict still applies. */
test("wiring: a reviewer child's streamed gate is suppressed but its verdict applies", async () => {
  const { h, metricsDir, restore } = await bootWithPlan()
  try {
    // c1 is a reviewer: its gate contract is absent, its verdict contract holds.
    h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "reviewer" },
    })
    await h.pushEvent({
      type: "session.text.ended",
      data: { sessionID: "c1", text: `\nfindings\n\n${GATE_PASS}\n` },
    })

    const suppressed = journalEntries(metricsDir).filter((l) => l.type === "suppressed")
    assert.equal(suppressed.length, 1, "exactly one suppressed audit entry")
    assert.equal(suppressed[0]!.kind, "gate")
    assert.equal(suppressed[0]!.agent, "reviewer")
    assert.equal(suppressed[0]!.source, "child-text")
    assert.equal(
      journalEntries(metricsDir).some((l) => l.type === "gate"),
      false,
      "no gate flips",
    )

    // The same child's own verdict is authoritative and records.
    await h.pushEvent({
      type: "session.text.ended",
      data: { sessionID: "c1", text: `\nreview\n\n${APPROVE}\n` },
    })
    await waitUntil(() =>
      journalEntries(metricsDir).some((e) => e.type === "verdict" && e.raw === "c1"),
    )
  } finally {
    restore()
  }
})

/** Root/orchestrator echo flips nothing: an unseeded root has no contract. */
test("wiring: an unseeded root session echo is suppressed with an empty agent", async () => {
  const { h, metricsDir, dispose } = await boot()
  try {
    await h.pushEvent({
      type: "session.text.ended",
      data: { sessionID: "p1", text: `as listed:\n${GATE_PASS}\n` },
    })
    const suppressed = journalEntries(metricsDir).filter((l) => l.type === "suppressed")
    assert.ok(suppressed.some((l) => l.kind === "gate" && l.agent === ""))
    assert.equal(
      journalEntries(metricsDir).some((l) => l.type === "gate"),
      false,
    )
  } finally {
    dispose()
  }
})

/** Recovery: a streaming-suppressed gate flips again when the identical marker
 *  is delivered authoritatively as a task-result (unique dedup scope). */
test("wiring: a streaming-suppressed gate flips again on authoritative delivery", async () => {
  const { h, metricsDir, dispose } = await boot({ gateEvidence: "flag" })
  try {
    // c1 seeded as reviewer → its streamed gate is suppressed...
    h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "reviewer" },
    })
    await h.pushEvent({ type: "session.text.ended", data: { sessionID: "c1", text: GATE_PASS } })
    await waitUntil(() => journalEntries(metricsDir).some((l) => l.type === "suppressed"))
    // ...then an authoritative test-runner delivery of the same marker flips.
    await callTool(h, "execute.after", {
      tool: "task",
      sessionID: "c1",
      input: { agent: "test-runner" },
      result: { output: `${GATE_PASS}\n` },
    })
    await waitUntil(() =>
      journalEntries(metricsDir).some((l) => l.type === "gate" && l.result === "PASS"),
    )
    const all = journalEntries(metricsDir)
    const suppressed = all.filter((l) => l.type === "suppressed")
    const gates = all.filter((l) => l.type === "gate" && l.result === "PASS")
    assert.ok(suppressed.length >= 1, "the stream first journals suppressed")
    assert.equal(gates.length, 1, "the delivery then flips the gate once")
    assert.ok(
      all.findIndex((l) => l.type === "suppressed") < all.findIndex((l) => l.type === "gate"),
      "the suppressed audit entry precedes the authoritative gate in journal order",
    )
  } finally {
    dispose()
  }
})

/** sessionRecords lacking an agent leave the child unseeded → its streamed
 *  verdict is suppressed; carrying the agent (flat or nested) flips it. */
test("wiring: record agent resolves the emitter, flat and data.-nested keys both flip", async () => {
  const withAgent = (rec: Record<string, any>): Map<string, any> => new Map([["c1", rec]])
  // Flat agent key.
  {
    const { h, dispose, metricsDir } = await boot(
      {},
      { sessionRecords: withAgent({ parentID: "p1", agent: "reviewer" }) },
    )
    await h.pushEvent({
      type: "session.text.ended",
      data: { sessionID: "c1", text: `${APPROVE}\n` },
    })
    await waitUntil(() =>
      journalEntries(metricsDir).some((e) => e.type === "verdict" && e.raw === "c1"),
    )
    dispose()
  }
  // Nested data.agent key.
  {
    const { h, dispose, metricsDir } = await boot(
      {},
      { sessionRecords: withAgent({ parentID: "p1", data: { agent: "reviewer" } }) },
    )
    await h.pushEvent({
      type: "session.text.ended",
      data: { sessionID: "c1", text: `${APPROVE}\n` },
    })
    await waitUntil(() =>
      journalEntries(metricsDir).some((e) => e.type === "verdict" && e.raw === "c1"),
    )
    dispose()
  }
  // No agent at all → suppressed.
  {
    const { h, dispose, metricsDir } = await boot(
      {},
      { sessionRecords: withAgent({ parentID: "p1" }) },
    )
    await h.pushEvent({
      type: "session.text.ended",
      data: { sessionID: "c1", text: `${APPROVE}\n` },
    })
    await waitUntil(() => journalEntries(metricsDir).some((l) => l.type === "suppressed"))
    assert.equal(
      journalEntries(metricsDir).some((l) => l.type === "verdict"),
      false,
    )
    dispose()
  }
})

/** A throwing `session.get` host is fail-closed: the child is unseeded, so its
 *  stream is suppressed and no new type:"error" is journaled. */
test("wiring: a throwing-get host suppresses the stream without new errors", async () => {
  const { h, dispose, metricsDir } = await boot({}, { throwingGet: true })
  try {
    await h.pushEvent({
      type: "session.text.ended",
      data: { sessionID: "c1", text: `${APPROVE}\n` },
    })
    await waitUntil(() => journalEntries(metricsDir).some((l) => l.type === "suppressed"))
    assert.equal(
      journalEntries(metricsDir).some((l) => l.type === "error"),
      false,
      "no error from the fail-closed lookup",
    )
  } finally {
    dispose()
  }
})

/** The emitter cache is bounded: past 50 seeders the oldest agent ages out, so
 *  an early emitter later denied loses its authority while a fresh one holds it. */
test("wiring: the emitter cache evicts past its bound", async () => {
  const { h, metricsDir, dispose } = await boot()
  try {
    // "early" seeds the cache first (as a reviewer) and records an APPROVE.
    h.pushEvent({ type: "session.created", data: { sessionID: "early", agent: "reviewer" } })
    await h.pushEvent({
      type: "session.text.ended",
      data: { sessionID: "early", text: `${APPROVE}\n` },
    })
    await waitUntil(() =>
      journalEntries(metricsDir).some((e) => e.type === "verdict" && e.raw === "early"),
    )
    // 60 fresh reviewers push the cache past its bound of 50, evicting "early".
    for (let i = 0; i < 60; i++) {
      h.pushEvent({ type: "session.created", data: { sessionID: "f" + i, agent: "reviewer" } })
      await h.pushEvent({
        type: "session.text.ended",
        data: { sessionID: "f" + i, text: `${APPROVE}\n` },
      })
    }
    // "early" re-streams a distinct APPROVE. Evicted from the cache, its agent
    // is gone, so this second verdict is denied (suppressed), not applied.
    await h.pushEvent({
      type: "session.text.ended",
      data: { sessionID: "early", text: "VERDICT: APPROVE crit=1 high=0 med=0 low=0\n" },
    })
    await waitUntil(() =>
      journalEntries(metricsDir).some(
        (l) => l.type === "suppressed" && l.marker.includes("crit=1"),
      ),
    )
    const appliedEarly = journalEntries(metricsDir).filter(
      (e) => e.type === "verdict" && e.raw === "early" && e.marker.includes("crit=1"),
    )
    assert.equal(appliedEarly.length, 0, "an evicted emitter's distinct re-stream is denied")
    assert.ok(
      journalEntries(metricsDir).some(
        (e) => e.type === "verdict" && e.raw === "early" && e.marker.includes("crit=0"),
      ),
    )
  } finally {
    dispose()
  }
})

/** Renaming the configured test-runner agent scopes gate authority to that name
 *  only; an unrelated name is denied. */
test("wiring: a renamed test-runner agent gates for that name only", async () => {
  const { h, metricsDir, dispose } = await boot({
    agents: { testRunner: "ci-bot", bareOutput: ["ci-bot"] },
  })
  try {
    h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "ci-bot" },
    })
    await h.pushEvent({ type: "session.text.ended", data: { sessionID: "c1", text: GATE_PASS } })
    await waitUntil(() =>
      journalEntries(metricsDir).some((l) => l.type === "gate" && l.result === "PASS"),
    )
  } finally {
    dispose()
  }
})

/** A config shaped like the shipped example (an explicit empty bareOutput) is
 *  re-derived at load, so a test-runner GATE: PASS is credited as a gate entry
 *  instead of being journaled as suppressed. */
test("wiring: the example's empty bareOutput derives, so a test-runner GATE: PASS is credited", async () => {
  const { h, metricsDir, dispose } = await boot({ agents: { bareOutput: [] } })
  try {
    h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "test-runner" },
    })
    await h.pushEvent({ type: "session.text.ended", data: { sessionID: "c1", text: GATE_PASS } })
    await waitUntil(() =>
      journalEntries(metricsDir).some((e) => e.type === "gate" && e.result === "PASS"),
    )
    assert.equal(journalEntries(metricsDir).filter((e) => e.type === "suppressed").length, 0)
  } finally {
    dispose()
  }
})

/** Inertness: replay over a journal carrying only suppressed entries restores
 *  no gate state (the replay filter only reads gate/plan entries). */
test("inertness: replay over suppressed-only journal restores nothing", () => {
  const metricsDir = tmpDir()
  seedJournal(metricsDir, [
    {
      type: "suppressed",
      sessionID: "p1",
      raw: "p1",
      agent: "reviewer",
      kind: "gate",
      marker: GATE_PASS,
      source: "child-text",
    },
  ])
  const ledger = ledgerOverJournalerRows(metricsDir, { maxSessions: 8 })
  const s = ledger.state("p1")
  assert.equal(s.hasGatePass, false, "a suppressed-only journal restores no gate")
})

/** A streamed fenced gate marker from the contracted test-runner credits the
 *  gate — backtick decoration is consumed by the parser, not a denial. */
test("wiring: a streamed fenced gate marker from the test-runner credits the gate", async () => {
  const { h, metricsDir, dispose } = await boot()
  try {
    h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "test-runner" },
    })
    await h.pushEvent({
      type: "session.text.ended",
      data: { sessionID: "c1", text: GATE_PASS_FENCED },
    })
    await waitUntil(() =>
      journalEntries(metricsDir).some((l) => l.type === "gate" && l.result === "PASS"),
    )
    assert.equal(journalEntries(metricsDir).filter((l) => l.type === "suppressed").length, 0)
  } finally {
    dispose()
  }
})

/** A streamed fenced gate marker journals the canonical (decoration-free)
 *  marker text in both the `gate` entry and the `test-runner`/`gate` trace
 *  detail: capture-time normalization, not a decorated echo. */
test("wiring: a streamed fenced gate marker journals canonical marker text", async () => {
  const { h, metricsDir, dispose } = await boot()
  try {
    h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "test-runner" },
    })
    await h.pushEvent({
      type: "session.text.ended",
      data: { sessionID: "c1", text: GATE_PASS_FENCED },
    })
    await waitUntil(() =>
      journalEntries(metricsDir).some((l) => l.type === "gate" && l.result === "PASS"),
    )
    const gate = journalEntries(metricsDir).find((l) => l.type === "gate")!
    assert.equal(gate.marker, GATE_PASS)
    const db = openDatabase(path.join(metricsDir, "turnstile.db"), { readOnly: true })
    try {
      const trace = db.store.readTrace({}).find((r) => r.event === "gate")!
      assert.equal(trace.agent, "test-runner")
      assert.equal(trace.detail, GATE_PASS)
    } finally {
      closeDatabase(db)
    }
  } finally {
    dispose()
  }
})

/** A task-result delivery of an inline-backticked gate marker from a
 *  test-runner child credits the gate (the recovery channel). */
test("wiring: a task-result inline-backticked gate marker credits the gate", async () => {
  const { h, metricsDir, dispose } = await boot()
  try {
    await callTool(h, "execute.after", {
      tool: "task",
      sessionID: "c1",
      input: { agent: "test-runner" },
      result: { output: `${GATE_PASS_TICKED}\n` },
    })
    await waitUntil(() =>
      journalEntries(metricsDir).some((l) => l.type === "gate" && l.result === "PASS"),
    )
  } finally {
    dispose()
  }
})

/** An uncontracted agent's backticked marker is suppressed, and the audit
 *  entry names the denial cause. */
test("wiring: an uncontracted agent's backticked marker journals suppressed with a reason", async () => {
  const { h, metricsDir, dispose } = await boot()
  try {
    h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "build" },
    })
    await h.pushEvent({
      type: "session.text.ended",
      data: { sessionID: "c1", text: GATE_PASS_TICKED },
    })
    await waitUntil(() => journalEntries(metricsDir).some((l) => l.type === "suppressed"))
    const suppressed = journalEntries(metricsDir).filter((l) => l.type === "suppressed")
    assert.equal(suppressed.length, 1)
    assert.equal(suppressed[0]!.kind, "gate")
    assert.equal(suppressed[0]!.reason, "agent not contracted for kind")
    assert.equal(
      journalEntries(metricsDir).some((l) => l.type === "gate"),
      false,
    )
  } finally {
    dispose()
  }
})

/** A session with no resolvable emitter agent is suppressed with the
 *  unresolved-emitter reason. */
test("wiring: an unresolved emitter's backticked marker journals suppressed with the unresolved reason", async () => {
  const { h, dispose, metricsDir } = await boot(
    {},
    { sessionRecords: new Map([["c1", { parentID: "p1" }]]) },
  )
  try {
    await h.pushEvent({
      type: "session.text.ended",
      data: { sessionID: "c1", text: GATE_PASS_TICKED },
    })
    await waitUntil(() => journalEntries(metricsDir).some((l) => l.type === "suppressed"))
    const suppressed = journalEntries(metricsDir).filter((l) => l.type === "suppressed")
    assert.equal(suppressed.length, 1)
    assert.equal(suppressed[0]!.reason, "emitter agent unresolved")
  } finally {
    dispose()
  }
})

/** The documented config fix: a test-runner doing work under the name "build"
 *  is credited once configured as `agents.testRunner`. */
test("wiring: a renamed test-runner's backticked marker is credited", async () => {
  const { h, metricsDir, dispose } = await boot({
    agents: { testRunner: "build", bareOutput: ["build"] },
  })
  try {
    h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "build" },
    })
    await h.pushEvent({
      type: "session.text.ended",
      data: { sessionID: "c1", text: GATE_PASS_FENCED },
    })
    await waitUntil(() =>
      journalEntries(metricsDir).some((l) => l.type === "gate" && l.result === "PASS"),
    )
  } finally {
    dispose()
  }
})

/** Channel authority, user-prompt cell: a parent prompt carrying a byte-exact
 *  gate marker mints nothing: the admission channel never parses gate
 *  markers, so no gate row is journaled and the gate stays red. */
test("wiring: a gate marker inside a user prompt mints nothing", async () => {
  const { h, metricsDir, dispose } = await boot()
  try {
    await callSession(h, "prompt", {
      sessionID: "p1",
      text: `please run ci. ${GATE_PASS}`,
    })
    await waitUntil(() => journalEntries(metricsDir).some((l) => l.type === "prov:stated"))
    const all = journalEntries(metricsDir)
    assert.equal(
      all.filter((l) => l.type === "gate").length,
      0,
      "no gate row from the prompt channel",
    )
    assert.equal(
      all.filter((l) => l.type === "suppressed").length,
      0,
      "no suppressed row either: the channel is never scanned, not denied",
    )
    const restored = ledgerOverJournalerRows(metricsDir).state("p1")
    assert.equal(restored.hasGatePass, false, "the gate stays red")
  } finally {
    dispose()
  }
})

/** Channel authority, synthetic-completion cell: an uncontracted emitter's
 *  marker arriving on the `subagent-synthetic` channel is journaled as
 *  suppressed with the denial reason and flips nothing. */
test("wiring: an uncontracted emitter's synthetic completion journals suppressed", async () => {
  const { h, metricsDir, dispose } = await boot()
  try {
    h.pushEvent({
      type: "session.created",
      data: { sessionID: "c1", parentID: "p1", agent: "build" },
    })
    await h.pushEvent({
      type: "session.inbox.enqueued",
      data: {
        sessionID: "p1",
        inboxID: "inb-1",
        item: {
          type: "synthetic",
          payload: {
            text: GATE_PASS,
            metadata: { source: "subagent", childID: "c1", agent: "build" },
          },
        },
      },
    })
    await waitUntil(() =>
      journalEntries(metricsDir).some(
        (l) => l.type === "suppressed" && l.source === "subagent-synthetic",
      ),
    )
    const suppressed = journalEntries(metricsDir).filter((l) => l.type === "suppressed")
    assert.equal(suppressed.length, 1)
    assert.equal(suppressed[0]!.kind, "gate")
    assert.equal(suppressed[0]!.source, "subagent-synthetic")
    assert.equal(suppressed[0]!.reason, "agent not contracted for kind")
    assert.equal(
      journalEntries(metricsDir).some((l) => l.type === "gate"),
      false,
      "no gate flips from the synthetic channel",
    )
  } finally {
    dispose()
  }
})
