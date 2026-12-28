/**
 * @fileoverview Tests for the `turnstile status` surface (scripts/status.mjs),
 * driven by spawning the script the same way bin/cli.mjs does. It covers:
 *
 *  - gate/plan flag restoration against the real replay's rules (last
 *    PASS/FAIL wins; trailing FAIL keeps the gate red; enforce-mode
 *    `verified:false` never flips);
 *  - the replay window over the journal database's per-family tail (the
 *    whole kept window folds, not only the newest rows);
 *  - per-session counts (dispatch/block/permission asks+decisions);
 *  - last markers (text + timestamp);
 *  - waiver events (with channel) and prompt-channel plan approvals;
 *  - the `--json` shape;
 *  - the observe-mode header line (phase + period totals, rendered only when
 *    the journal holds observe-mode entries; journals without them stay
 *    byte-identical);
 *  - empty database (exit 0 + note), malformed rows (skipped), and unknown
 *    flags (exit 2).
 *
 * Fixtures are seeded into a temp home's journal database before the spawn:
 * well-formed rows through the real journaler, and rows whose stored
 * timestamp an assertion keys off as raw payload rows (the journaler stamps
 * its own append time over the entry's `ts`, so exact-timestamp fixtures are
 * inserted verbatim). All fixtures live in a temp dir under the OS temp dir,
 * never the real metrics directory, and the script is read-only.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { rmSync, writeFileSync, existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { seedJournal, seedRawPayloads, tmpDir } from "../support/helpers.ts"
import { openWritableConfigStore, writeUserConfigRow } from "../../src/journal/config-store.ts"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const statusScript = join(repoRoot, "scripts", "status.mjs")

/** A journaled entry; fields are deliberately loose (typed `any`). */
type Entry = Record<string, any>

/** The `--json` status document shape the tests key off. */
interface PlanApproval {
  effective: string | null
  verdict: string | null
  source: string | null
  promptApproval: boolean
}
interface StatusSession {
  hasGatePass: boolean
  hasPlanVerdict: boolean
  planApproval: PlanApproval
  lastGate: { marker: string; ts: string }
  lastVerdict: { marker: string; ts: string }
  waivers: Array<{ channel: string; waiver: string }>
  dispatches: number
  blocks: number
  permissionAsks: number
  permissionDecisions: { once: number; always: number; reject: number }
  suspended: boolean
  suppressedMarkers: number
}
interface StatusJSON {
  journal: string
  noJournal: boolean
  sessions: Record<string, StatusSession>
  replayTruncated: number | { tailLines: number } | false
}

/**
 * Parses a status `--json` stdout into its envelope `data` payload.
 * @param stdout The raw status `--json` stdout.
 * @returns The parsed status document.
 */
function parseStatus(stdout: string): StatusJSON {
  return (JSON.parse(stdout) as { data: StatusJSON }).data
}

/** Creates a fresh temp metrics dir, returned so the test can remove it. */
function metricsDir(): string {
  return tmpDir("turnstile-status-test-")
}

/**
 * Runs status.mjs against a temp metrics dir.
 * @param dir The temp metrics directory.
 * @param args Arguments after the subcommand (e.g. `["--json"]`).
 * @returns The spawn result with stdout coerced to string.
 */
function runStatus(dir: string, args: string[] = [], extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, [statusScript, ...args], {
    env: {
      ...process.env,
      TURNSTILE_HOME: dir,
      // Pin the host-config probe off the real ~/.config/opencode/cli.json so
      // the autoaccept advisory never leaks into an assertion unexpectedly.
      TURNSTILE_CLI_CONFIG: join(dir, "absent-cli.json"),
      ...extraEnv,
    },
    encoding: "utf8",
  })
}

/**
 * Normalizes the spawn exit code across Node builds: this build exposes it on
 * `status`; older builds expose `exitCode`. Both are `null`-free here because
 * every script under test exits normally (never errors out).
 * @param res The spawnSync result.
 * @returns The numeric exit code, or -1 when the process did not exit cleanly.
 */
function code(res: { status: number | null; exitCode?: number | null }): number {
  return res.status ?? res.exitCode ?? -1
}

/**
 * Reads one session from a status document, failing the test loudly if the
 * spawn produced none (guards `noUncheckedIndexedAccess`).
 * @param obj The parsed status document.
 * @param id The parent session ID.
 * @returns The session accumulator.
 */
function oSession(obj: StatusJSON, id: string): StatusSession {
  const s = obj.sessions[id]
  if (s === undefined) throw new Error(`session ${id} absent from status output`)
  return s
}

/**
 * Seeds entries as raw payload rows, verbatim: the fold reads the stored
 * payload, so the fixtures' own timestamps reach the report unchanged (the
 * journaler-backed seeder stamps the append time instead).
 * @param dir The temp metrics directory (the turnstile home).
 * @param entries The entries to store, in append order.
 */
function seedRows(dir: string, entries: Entry[]): void {
  seedRawPayloads(
    dir,
    "shared",
    entries.map((e) => JSON.stringify(e)),
  )
}

/** Builds a journal entry with a monotonic ISO timestamp. */
function line(ts: number, entry: Entry): Entry {
  return { ts: new Date(ts).toISOString(), ...entry }
}

/**
 * Seeds an eight-entry `WAIVED` gate journal for one session. Waivers are a
 * cumulative counter (the only last-wins-invisible observable), so the replay
 * tail bound is readable off it: a tail of N keeps exactly the last N entries.
 * @param dir The metrics directory to seed.
 */
function writeTailJournal(dir: string): void {
  seedJournal(
    dir,
    Array.from({ length: 8 }, (_, i) =>
      line(i + 1, {
        type: "gate",
        sessionID: "sp-tail",
        result: "WAIVED",
        channel: "prompt",
        waiver: "<present>",
      }),
    ),
  )
}

const KEYS: Array<keyof StatusSession> = [
  "hasGatePass",
  "hasPlanVerdict",
  "planApproval",
  "lastGate",
  "lastVerdict",
  "waivers",
  "dispatches",
  "blocks",
  "permissionAsks",
  "permissionDecisions",
  "suspended",
  "suppressedMarkers",
]

/** The gate-flag reversal fixture: trailing FAIL wins; enforce unverified PASS
 *  never flips; flag unverified PASS flips then FAIL overrides. */
const TRAILING_FAIL: Entry[] = [
  line(1, {
    type: "gate",
    sessionID: "sp-trailfail",
    result: "PASS",
    verified: false,
    mode: "enforce",
    marker: "GATE: PASS tests=1 passed=1 failed=0",
  }),
  line(2, {
    type: "gate",
    sessionID: "sp-trailfail",
    result: "PASS",
    verified: false,
    mode: "flag",
    marker: "GATE: PASS tests=2 passed=2 failed=0",
  }),
  line(3, {
    type: "gate",
    sessionID: "sp-trailfail",
    result: "FAIL",
    marker: "GATE: FAIL tests=2 passed=1 failed=1",
  }),
]

/** The earlier half of one session's rows: a flag unverified PASS plus a plan
 *  APPROVE, the rows a restart's replay would restore from. */
const EARLIER_ROWS: Entry[] = [
  line(1, {
    type: "gate",
    sessionID: "sp-split",
    result: "PASS",
    verified: false,
    mode: "flag",
    marker: "GATE: PASS tests=1 passed=1 failed=0",
  }),
  line(2, { type: "plan", sessionID: "sp-split", result: "APPROVE", source: "task-result" }),
]

/** The later, decisive rows for that session plus a second session. */
const LATER_ROWS: Entry[] = [
  line(3, {
    type: "gate",
    sessionID: "sp-split",
    result: "FAIL",
    marker: "GATE: FAIL tests=1 passed=0 failed=1",
  }),
  line(4, {
    type: "gate",
    sessionID: "sp-new",
    result: "PASS",
    verified: true,
    mode: "enforce",
    marker: "GATE: PASS tests=5 passed=5 failed=0",
  }),
  line(5, { type: "plan", sessionID: "sp-new", result: "APPROVE", source: "task-result" }),
]

test("flag restoration matches ledger.ts replay: trailing FAIL wins and enforce unverified PASS never flips", () => {
  const dir = metricsDir()
  try {
    seedJournal(dir, TRAILING_FAIL)
    const res = runStatus(dir, ["--json"])
    assert.equal(code(res), 0)
    const obj = parseStatus(res.stdout)
    // enforce unverified PASS is skipped; flag unverified PASS flips; trailing
    // FAIL overrides it → gate is red. No plan entry exists, so no plan approval.
    assert.equal(
      oSession(obj, "sp-trailfail").hasGatePass,
      false,
      "trailing FAIL keeps the gate red",
    )
    assert.equal(oSession(obj, "sp-trailfail").hasPlanVerdict, false, "no plan APPROVE restores")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("folds the whole replay window: earlier approvals restore and later overrides still win", () => {
  const dir = metricsDir()
  try {
    // sp-split flips green on the earlier rows (flag unverified PASS + plan
    // APPROVE) and a later row drives it red with a trailing FAIL, so the
    // whole kept window folds, not only the newest rows.
    seedJournal(dir, [...EARLIER_ROWS, ...LATER_ROWS])
    const res = runStatus(dir, ["--json"])
    assert.equal(code(res), 0)
    const obj = parseStatus(res.stdout)
    // The file-walk keys are gone: the journal key is the database path.
    assert.equal("files" in obj, false, "the json shape no longer carries a files key")
    assert.equal(obj.journal, join(dir, "turnstile.db"))
    assert.equal(oSession(obj, "sp-split").hasGatePass, false, "later FAIL overrides")
    assert.equal(
      oSession(obj, "sp-split").hasPlanVerdict,
      true,
      "plan APPROVE from the earlier rows restores",
    )
    assert.equal(oSession(obj, "sp-new").hasGatePass, true)
    assert.equal(oSession(obj, "sp-new").hasPlanVerdict, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("folds rows across the whole replay window, not only the newest ones", () => {
  const dir = metricsDir()
  try {
    // sp-deep only goes green on the oldest row; the newer rows carry filler
    // for a different session, so surfacing sp-deep proves the fold covered
    // the whole window, not just the newest rows.
    seedJournal(dir, [
      line(1, {
        type: "gate",
        sessionID: "sp-deep",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
      line(2, { type: "dispatch", sessionID: "sp-fill", agent: "executor" }),
      line(3, { type: "dispatch", sessionID: "sp-fill", agent: "executor" }),
    ])
    const res = runStatus(dir, ["--json"])
    assert.equal(code(res), 0)
    const obj = parseStatus(res.stdout)
    assert.equal("files" in obj, false, "the json shape no longer carries a files key")
    assert.equal(oSession(obj, "sp-deep").hasGatePass, true, "PASS from the oldest row surfaces")
    assert.equal(
      oSession(obj, "sp-fill").dispatches,
      2,
      "filler dispatches count across the window",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("honors a config-file replayTailLines even when the metrics-dir env is set", () => {
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    writeTailJournal(dir)
    const cfgPath = join(cfgDir, "turnstile.json")
    // The env wins on the metrics directory (journal read from `dir`), but the
    // file's tail bound still applies — so only the last three entries
    // aggregate.
    writeFileSync(cfgPath, JSON.stringify({ replayTailLines: 3 }))
    const res = spawnSync(process.execPath, [statusScript, "--json"], {
      env: { ...process.env, TURNSTILE_HOME: dir, TURNSTILE_CONFIG: cfgPath },
      encoding: "utf8",
    })
    assert.equal(code(res), 0)
    const obj = parseStatus(res.stdout)
    assert.equal(
      oSession(obj, "sp-tail").waivers.length,
      3,
      "config-file tail honors with the metrics-dir env set",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

test("falls back to the default 2000-line tail when the env is set and no config resolves a tail", () => {
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    writeTailJournal(dir)
    // Point TURNSTILE_CONFIG at a nonexistent path so no config file resolves;
    // the env selects the journal and the tail stays at the default 2000, so
    // all eight entries aggregate.
    const res = spawnSync(process.execPath, [statusScript, "--json"], {
      env: {
        ...process.env,
        TURNSTILE_HOME: dir,
        TURNSTILE_CONFIG: join(cfgDir, "absent.json"),
      },
      encoding: "utf8",
    })
    assert.equal(code(res), 0)
    const obj = parseStatus(res.stdout)
    assert.equal(oSession(obj, "sp-tail").waivers.length, 8, "default tail reads all eight entries")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

test("honors a configured replayTailLines from the config file when the env is unset", () => {
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    writeTailJournal(dir)
    const cfgPath = join(cfgDir, "turnstile.json")
    // The env pins the home (the only home channel the runtime honors), and
    // the file's tail bound still applies, so only the last three entries
    // aggregate.
    writeFileSync(cfgPath, JSON.stringify({ replayTailLines: 3 }))
    const res = spawnSync(process.execPath, [statusScript, "--json"], {
      env: { ...process.env, TURNSTILE_HOME: dir, TURNSTILE_CONFIG: cfgPath },
      encoding: "utf8",
    })
    assert.equal(code(res), 0)
    const obj = parseStatus(res.stdout)
    assert.equal(
      oSession(obj, "sp-tail").waivers.length,
      3,
      "tail of 3 reads only the last three entries",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

test("an invalid config replayTailLines falls back silently to the default tail", () => {
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    writeTailJournal(dir)
    const cfgPath = join(cfgDir, "turnstile.json")
    // Zero is not a positive integer, so it is rejected and the fallback (silent —
    // the script journals nothing) keeps the default 2000-line tail. The env
    // pins the home; the config file carries the invalid tail bound only.
    writeFileSync(cfgPath, JSON.stringify({ replayTailLines: 0 }))
    const res = spawnSync(process.execPath, [statusScript, "--json"], {
      env: { ...process.env, TURNSTILE_HOME: dir, TURNSTILE_CONFIG: cfgPath },
      encoding: "utf8",
    })
    assert.equal(code(res), 0)
    const obj = parseStatus(res.stdout)
    assert.equal(oSession(obj, "sp-tail").waivers.length, 8, "invalid tail falls back to default")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

test("verifying kinds restore green: plain PASS, flag unverified PASS, and legacy field-less PASS", () => {
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, {
        type: "gate",
        sessionID: "sp-plain",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
      line(2, {
        type: "gate",
        sessionID: "sp-flag",
        result: "PASS",
        verified: false,
        mode: "flag",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
      line(3, {
        type: "gate",
        sessionID: "sp-legacy",
        result: "PASS",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
      line(4, {
        type: "gate",
        sessionID: "sp-enforceunverified",
        result: "PASS",
        verified: false,
        mode: "enforce",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
    ])
    const res = runStatus(dir, ["--json"])
    assert.equal(code(res), 0)
    const obj = parseStatus(res.stdout)
    assert.equal(oSession(obj, "sp-plain").hasGatePass, true)
    assert.equal(
      oSession(obj, "sp-flag").hasGatePass,
      true,
      "flag unverified PASS DID flip at runtime",
    )
    assert.equal(
      oSession(obj, "sp-legacy").hasGatePass,
      true,
      "legacy field-less PASS restores (fail-open)",
    )
    assert.equal(
      oSession(obj, "sp-enforceunverified").hasGatePass,
      false,
      "enforce unverified PASS never flips",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("plan approval state: session-prompt approval restores plan gate and is surfaced", () => {
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, {
        type: "plan",
        sessionID: "sp-prompt",
        result: "APPROVE",
        source: "session-prompt",
        marker: "PLAN APPROVED:",
        ts: new Date(1).toISOString(),
      }),
      line(2, {
        type: "verdict",
        sessionID: "sp-prompt",
        marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
        source: "task-result",
        ts: new Date(2).toISOString(),
      }),
    ])
    const res = runStatus(dir, ["--json"])
    assert.equal(code(res), 0)
    const obj = parseStatus(res.stdout)
    const pa = oSession(obj, "sp-prompt").planApproval
    assert.equal(
      oSession(obj, "sp-prompt").hasPlanVerdict,
      true,
      "prompt approval replays like any plan APPROVE",
    )
    assert.equal(pa.promptApproval, true, "session-prompt approval surfaced")
    assert.equal(pa.effective, "APPROVE")
    assert.equal(pa.verdict, "APPROVE")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("counts: dispatch, block, and permission asks + once/always/reject decisions", () => {
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, {
        type: "dispatch",
        sessionID: "sp-c",
        agent: "reviewer",
        ts: new Date(1).toISOString(),
      }),
      line(2, {
        type: "dispatch",
        sessionID: "sp-c",
        agent: "executor",
        ts: new Date(2).toISOString(),
      }),
      line(3, {
        type: "dispatch",
        sessionID: "sp-c",
        agent: "executor",
        ts: new Date(3).toISOString(),
      }),
      line(4, {
        type: "blocked",
        sessionID: "sp-c",
        agent: "reviewer",
        reason: "round-limit",
        ts: new Date(4).toISOString(),
      }),
      line(5, {
        type: "blocked",
        sessionID: "sp-c",
        tool: "read",
        reason: "read-limit",
        ts: new Date(5).toISOString(),
      }),
      line(6, {
        type: "permission",
        sessionID: "sp-c",
        action: "ask",
        reason: "plan-gate",
        plan: "plans.md",
        ts: new Date(6).toISOString(),
      }),
      line(7, {
        type: "permission",
        sessionID: "sp-c",
        decision: "once",
        ts: new Date(7).toISOString(),
      }),
      line(8, {
        type: "permission",
        sessionID: "sp-c",
        decision: "always",
        ts: new Date(8).toISOString(),
      }),
      line(9, {
        type: "permission",
        sessionID: "sp-c",
        decision: "reject",
        ts: new Date(9).toISOString(),
      }),
    ])
    const res = runStatus(dir, ["--json"])
    assert.equal(code(res), 0)
    const obj = parseStatus(res.stdout)
    const s = oSession(obj, "sp-c")
    assert.equal(s.dispatches, 3)
    assert.equal(s.blocks, 2)
    assert.equal(s.permissionAsks, 1)
    assert.deepEqual(s.permissionDecisions, { once: 1, always: 1, reject: 1 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("last markers carry the marker text and timestamp", () => {
  const dir = metricsDir()
  try {
    // Raw payload rows: the assertions pin the entries' own timestamps,
    // which the journaler-backed seeder would stamp with the append time.
    seedRows(dir, [
      line(1, {
        type: "gate",
        sessionID: "sp-m",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
        ts: new Date(1).toISOString(),
      }),
      line(2, {
        type: "verdict",
        sessionID: "sp-m",
        marker: "VERDICT: APPROVE crit=0 high=1 med=0 low=0",
        source: "task-result",
        ts: new Date(2).toISOString(),
      }),
      line(3, {
        type: "gate",
        sessionID: "sp-m",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "GATE: PASS tests=2 passed=2 failed=0",
        ts: new Date(3).toISOString(),
      }),
    ])
    const res = runStatus(dir, ["--json"])
    assert.equal(code(res), 0)
    const obj = parseStatus(res.stdout)
    const s = oSession(obj, "sp-m")
    assert.equal(
      s.lastGate.marker,
      "GATE: PASS tests=2 passed=2 failed=0",
      "last GATE marker (latest wins)",
    )
    assert.equal(s.lastGate.ts, new Date(3).toISOString())
    assert.equal(s.lastVerdict.marker, "VERDICT: APPROVE crit=0 high=1 med=0 low=0")
    assert.equal(s.lastVerdict.ts, new Date(2).toISOString())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("waiver events carry their channel", () => {
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, {
        type: "gate",
        sessionID: "sp-w",
        result: "WAIVED",
        channel: "prompt",
        waiver: "<present>",
        ts: new Date(1).toISOString(),
      }),
      line(2, {
        type: "plan",
        sessionID: "sp-w",
        result: "WAIVED",
        channel: "prompt",
        waiver: "<present>",
        ts: new Date(2).toISOString(),
      }),
    ])
    const res = runStatus(dir, ["--json"])
    assert.equal(code(res), 0)
    const obj = parseStatus(res.stdout)
    const s = oSession(obj, "sp-w")
    assert.equal(s.waivers.length, 2)
    assert.ok(s.waivers.every((w) => w.channel === "prompt"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--json output is valid JSON with the expected top-level and per-session keys", () => {
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, {
        type: "dispatch",
        sessionID: "sp-k",
        agent: "reviewer",
        ts: new Date(1).toISOString(),
      }),
    ])
    const res = runStatus(dir, ["--json"])
    assert.equal(code(res), 0)
    const obj = parseStatus(res.stdout)
    for (const key of ["journal", "noJournal", "sessions"]) {
      assert.ok(key in obj, `top-level key ${String(key)}`)
    }
    // The file-walk key is gone: the journal key carries the database path.
    assert.equal("files" in obj, false, "the json shape no longer carries a files key")
    assert.equal(obj.journal, join(dir, "turnstile.db"))
    assert.equal(obj.noJournal, false)
    const s = oSession(obj, "sp-k")
    assert.ok(s)
    for (const key of KEYS) assert.ok(key in s, `session key ${String(key)}`)
    assert.ok(["once", "always", "reject"].every((k) => k in s.permissionDecisions))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an empty journal database exits 0 with a 'no journal yet' note (table and json)", () => {
  const dir = metricsDir()
  try {
    const table = runStatus(dir, [])
    assert.equal(code(table), 0)
    // The note names the database path (the empty database, not a file walk).
    assert.match(table.stdout, /No turnstile journal yet at .*turnstile\.db/)
    assert.match(table.stdout, /nothing to report/i)

    const json = runStatus(dir, ["--json"])
    assert.equal(code(json), 0)
    const obj = parseStatus(json.stdout)
    assert.equal(obj.noJournal, true)
    assert.deepEqual(obj.sessions, {})
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("malformed journal rows are skipped, valid sessions still aggregate", () => {
  const dir = metricsDir()
  try {
    // Raw payload rows: valid entries, entries whose sessionID fails the
    // replay session-ID shape check (newline, then 65 chars), and malformed
    // payload text the parser drops.
    seedRawPayloads(dir, "shared", [
      JSON.stringify(
        line(1, {
          type: "gate",
          sessionID: "sp-mal",
          result: "PASS",
          verified: true,
          mode: "enforce",
          marker: "GATE: PASS tests=1 passed=1 failed=0",
        }),
      ),
      JSON.stringify({ type: "gate", sessionID: "sp\nmal", result: "PASS" }),
      JSON.stringify({ type: "gate", sessionID: "a".repeat(65), result: "PASS" }),
      "this is not json",
      '{"ts":"2026-01-01T00:00:00.000Z","type":"gate","sessionID":"sp-mal","result":', // truncated
      "42",
      '"just a string"',
    ])
    const res = runStatus(dir, ["--json"])
    assert.equal(code(res), 0)
    const obj = parseStatus(res.stdout)
    // The malformed rows did not create phantom sessions.
    assert.deepEqual(Object.keys(obj.sessions), ["sp-mal"])
    assert.equal(oSession(obj, "sp-mal").hasGatePass, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("unknown flags exit 2", () => {
  const dir = metricsDir()
  try {
    const res = runStatus(dir, ["--bogus"])
    assert.equal(code(res), 2)
    assert.match(res.stderr, /unknown argument/i)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("status subcommand is routed from the CLI router", () => {
  const dir = metricsDir()
  try {
    // bin/cli.mjs routes `status` onto scripts/status.mjs; a --json spawn of the
    // router against an empty temp dir must behave like the script directly.
    const cli = spawnSync(
      process.execPath,
      [join(repoRoot, "bin", "cli.mjs"), "status", "--json"],
      {
        env: { ...process.env, TURNSTILE_HOME: dir },
        encoding: "utf8",
      },
    )
    assert.equal(code(cli), 0)
    const obj = parseStatus(cli.stdout)
    assert.equal(obj.noJournal, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** Runs status.mjs against a temp metrics dir plus a shared temp config
 *  file, so a developer's real config can never leak into the assertion.
 *  @param dir The temp metrics directory.
 *  @param cfgPath The installed config file path.
 *  @param args Arguments after the subcommand.
 *  @returns The spawn result.
 */
function runStatusWithConfig(dir: string, cfgPath: string, args: string[] = []) {
  return spawnSync(process.execPath, [statusScript, ...args], {
    env: { ...process.env, TURNSTILE_HOME: dir, TURNSTILE_CONFIG: cfgPath },
    encoding: "utf8",
  })
}

/** The observe-mode header line renders right below the journal header with
 *  the folded phase and running totals: last-wins over observe and
 *  would-block lines, the summary marker folds inert, and a counter over the
 *  replay bound folds nothing; the `--json` shape stays unchanged (no
 *  observe key). */
test("observe-mode entries fold last-wins into the header line and leave the json shape unchanged", () => {
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    const cfgPath = join(cfgDir, "turnstile.json")
    writeFileSync(cfgPath, JSON.stringify({ observeSessions: 2 }))
    seedJournal(dir, [
      line(1, {
        type: "gate",
        sessionID: "sp-obs",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
      line(2, { type: "observe", sessionID: "s1", phase: "observe", observed: 1, wouldBlocks: 0 }),
      line(3, { type: "observe", sessionID: "s2", phase: "observe", observed: 2, wouldBlocks: 0 }),
      line(4, {
        type: "would-block",
        sessionID: "s2",
        cause: "plan-gate",
        observed: 2,
        wouldBlocks: 1,
      }),
      line(5, { type: "observe", sessionID: "s3", phase: "enforce", observed: 3, wouldBlocks: 1 }),
      line(6, {
        type: "observe",
        sessionID: "s3",
        kind: "summary",
        injected: true,
        observed: 3,
        wouldBlocks: 1,
      }),
      // A hostile counter over the replay bound folds nothing (the summary
      // marker above remains the last valid line).
      line(7, {
        type: "observe",
        sessionID: "s-hostile",
        phase: "observe",
        observed: 1e12,
        wouldBlocks: 0,
      }),
    ])
    const table = runStatusWithConfig(dir, cfgPath)
    assert.equal(code(table), 0)
    const out = table.stdout.split("\n")
    assert.equal(out[1], "observe: enforce 3/2 sessions, 1 would-blocks")
    const json = runStatusWithConfig(dir, cfgPath, ["--json"])
    assert.equal(code(json), 0)
    const obj = parseStatus(json.stdout)
    assert.ok(!("observe" in obj), "the json shape carries no observe state")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

/** While the period is still running (folded total at the configured
 *  boundary, not past it), the header line reports the `observe` phase. */
test("an in-period journal renders the observe phase on the header line", () => {
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    const cfgPath = join(cfgDir, "turnstile.json")
    writeFileSync(cfgPath, JSON.stringify({ observeSessions: 2 }))
    seedJournal(dir, [
      line(1, { type: "observe", sessionID: "s1", phase: "observe", observed: 1, wouldBlocks: 0 }),
      line(2, { type: "observe", sessionID: "s2", phase: "observe", observed: 2, wouldBlocks: 0 }),
    ])
    const res = runStatusWithConfig(dir, cfgPath)
    assert.equal(code(res), 0)
    assert.equal(res.stdout.split("\n")[1], "observe: observe 2/2 sessions, 0 would-blocks")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

/** Maintenance dispatch rows (`type:"maintenance"`) fold into the MNT column:
 *  an admitted row (`capped` falsy) increments the count; a `capped:true`
 *  attempt row folds nothing (its block is visible through the `blocked`
 *  entry). */
test("maintenance rows count admitted dispatches into the MNT column", () => {
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "maintenance", sessionID: "sp-mnt", plan: "plan.md", capped: false }),
      line(2, { type: "maintenance", sessionID: "sp-mnt", plan: "plan.md", capped: false }),
      line(3, { type: "maintenance", sessionID: "sp-mnt", plan: "plan.md", capped: true }),
    ])
    const table = runStatus(dir, [])
    assert.equal(code(table), 0)
    const out = table.stdout.split("\n")
    assert.equal(out[1], "SESSION  GATE  PLAN  VERDICT  WV  DIS  MNT  BLK  PERM  REL  SUS  SCOPE")
    assert.match(table.stdout, /sp-mnt\s+\S+\s+\S+\s+\S+\s+0\s+0\s+2\s+/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** `plan-rekey` rows (the durable-store scheme migration) render one
 *  advisory line under the observe line, naming the re-keyed plans capped at
 *  five with a `+N more` suffix; the `--json` shape stays unchanged and a
 *  journal without rekey rows renders no line. */
test("plan-rekey rows render the re-key advisory line and leave the json shape unchanged", () => {
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, {
        type: "gate",
        sessionID: "sp-rekey",
        result: "PASS",
        verified: true,
        mode: "enforce",
      }),
      line(2, {
        type: "plan-rekey",
        sessionID: "sp-rekey",
        plan: "plan.md",
        reason: "durable-key-scheme",
        from: "a",
        to: "b",
      }),
      line(3, {
        type: "plan-rekey",
        sessionID: "sp-rekey",
        plan: "other.md",
        reason: "durable-key-scheme",
        from: "c",
        to: "d",
      }),
    ])
    const table = runStatus(dir, [])
    assert.equal(code(table), 0)
    const out = table.stdout.split("\n")
    assert.equal(
      out[1],
      "plan approvals re-keyed to the spec-region scheme (durable-key-scheme): plan.md, other.md",
    )
    // The json shape carries no rekey state (table-only advisory).
    const json = runStatus(dir, ["--json"])
    assert.equal(code(json), 0)
    const obj = parseStatus(json.stdout)
    assert.ok(!("rekeys" in obj), "the json shape carries no rekey state")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** Two sessions re-keying the same legacy record journal two `plan-rekey`
 *  rows for one plan; the advisory dedupes the names in first-seen order so
 *  each plan renders once, and distinct names are unaffected. */
test("the re-key advisory dedupes repeated plan names across sessions", () => {
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, {
        type: "plan-rekey",
        sessionID: "sp-dup-a",
        plan: "plan.md",
        reason: "durable-key-scheme",
        from: "a",
        to: "b",
      }),
      line(2, {
        type: "plan-rekey",
        sessionID: "sp-dup-b",
        plan: "plan.md",
        reason: "durable-key-scheme",
        from: "a",
        to: "b",
      }),
      line(3, {
        type: "plan-rekey",
        sessionID: "sp-dup-b",
        plan: "zed.md",
        reason: "durable-key-scheme",
        from: "c",
        to: "d",
      }),
    ])
    const table = runStatus(dir, [])
    assert.equal(code(table), 0)
    const out = table.stdout.split("\n")
    assert.equal(
      out[1],
      "plan approvals re-keyed to the spec-region scheme (durable-key-scheme): plan.md, zed.md",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** More than five re-keyed plans cap the advisory's name list with a
 *  `+N more` suffix. */
test("the re-key advisory caps the plan list at five names with a +N more suffix", () => {
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      ...Array.from({ length: 7 }, (_, i) =>
        line(i + 1, { type: "plan-rekey", sessionID: "sp-cap", plan: `p-${i}.md` }),
      ),
    ])
    const table = runStatus(dir, [])
    assert.equal(code(table), 0)
    const out = table.stdout.split("\n")
    assert.equal(
      out[1],
      "plan approvals re-keyed to the spec-region scheme (durable-key-scheme): " +
        "p-0.md, p-1.md, p-2.md, p-3.md, p-4.md +2 more",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** A journal without observe-mode entries renders byte-identically to the
 *  pre-observe table even when a period is configured: the observe line only
 *  renders over a journal that actually holds observe-mode entries. */
test("a journal without observe entries renders byte-identically despite a configured period", () => {
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    const cfgPath = join(cfgDir, "turnstile.json")
    writeFileSync(cfgPath, JSON.stringify({ observeSessions: 2 }))
    seedJournal(dir, [
      line(1, {
        type: "gate",
        sessionID: "sp-b",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
      line(2, { type: "dispatch", sessionID: "sp-b", agent: "executor" }),
    ])
    const res = runStatusWithConfig(dir, cfgPath)
    assert.equal(code(res), 0)
    const out = res.stdout.split("\n")
    assert.equal(out[0], `turnstile status — ${join(dir, "turnstile.db")}`)
    assert.equal(out[1], "SESSION  GATE  PLAN  VERDICT  WV  DIS  MNT  BLK  PERM  REL  SUS  SCOPE")
    assert.ok(!res.stdout.includes("observe:"), "no observe line renders")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

/** Suspension (`type:"suspended"`) folds last-wins into the per-session
 *  `suspended` flag and the table's SUS column, mirroring ledger.ts's
 *  foldSuspended: OFF sets, ON clears, a would-block audit folds inert, and an
 *  unknown action folds nothing (no hostile toggle). */
test("suspended entries fold last-wins into the suspension flag and SUS column", () => {
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "suspended", sessionID: "sp-sus", action: "off" }),
      line(2, {
        type: "suspended",
        sessionID: "sp-sus",
        event: "would-block",
        cause: "read-budget",
      }),
      line(3, { type: "suspended", sessionID: "sp-sus", action: "on" }),
      line(4, { type: "suspended", sessionID: "sp-sus2", action: "off" }),
      line(5, { type: "suspended", sessionID: "sp-sus3", action: "explode" }),
      line(6, { type: "suspended", sessionID: "sp-sus4", action: "off", refused: true }),
      line(7, { type: "suspended", sessionID: "sp-sus5", action: "on", refused: true }),
    ])
    const res = runStatus(dir, ["--json"])
    assert.equal(code(res), 0)
    const obj = parseStatus(res.stdout)
    assert.equal(oSession(obj, "sp-sus").suspended, false, "the later ON clears the suspension")
    assert.equal(oSession(obj, "sp-sus2").suspended, true, "the OFF suspends")
    assert.equal(oSession(obj, "sp-sus3").suspended, false, "an unknown action never toggles")
    assert.equal(
      oSession(obj, "sp-sus4").suspended,
      false,
      "a refused OFF is replay-inert in the status fold",
    )
    assert.equal(
      oSession(obj, "sp-sus5").suspended,
      false,
      "a refused ON is replay-inert in the status fold",
    )
    // The table renders the SUS column: OFF for the suspended session, · else.
    const table = runStatus(dir, [])
    assert.equal(code(table), 0)
    const out = table.stdout.split("\n")
    assert.equal(out[1], "SESSION  GATE  PLAN  VERDICT  WV  DIS  MNT  BLK  PERM  REL  SUS  SCOPE")
    assert.match(table.stdout, /sp-sus2.*OFF/)
    const rows = out.filter((l) => l.startsWith("sp-"))
    assert.ok(
      rows.every((r) => r.endsWith("OFF") || r.endsWith("·")),
      "SUS cell on every row",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** Suppressed marker-attempt rows (`type:"suppressed"`) count per session
 *  into `suppressedMarkers` (gate/verdict kinds only; a `kind:"replay"` drop
 *  is not an attempt) and render one footer line with the global total,
 *  absent on a suppression-free journal. */
test("status counts suppressed marker rows per session, skips replay drops, and renders the footer", () => {
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, {
        type: "suppressed",
        sessionID: "sp-sup",
        kind: "gate",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
        reason: "agent not contracted for kind",
      }),
      line(2, {
        type: "suppressed",
        sessionID: "sp-sup",
        kind: "verdict",
        marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
        reason: "emitter agent unresolved",
      }),
      // A replay drop, not an injection attempt: excluded from the count.
      line(3, { type: "suppressed", sessionID: "sp-sup", kind: "replay", reason: "malformed" }),
      line(4, {
        type: "gate",
        sessionID: "sp-sup",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
    ])
    const res = runStatus(dir, ["--json"])
    assert.equal(code(res), 0)
    const obj = parseStatus(res.stdout)
    assert.equal(
      oSession(obj, "sp-sup").suppressedMarkers,
      2,
      "gate + verdict attempts count; the replay drop does not",
    )
    const table = runStatus(dir, [])
    assert.equal(code(table), 0)
    assert.match(table.stdout, /suppressed marker attempts: 2/)
    // The footer-absent arm: a suppression-free journal renders no line.
    const clean = metricsDir()
    try {
      seedJournal(clean, [
        line(1, {
          type: "gate",
          sessionID: "sp-clean",
          result: "PASS",
          verified: true,
          mode: "enforce",
          marker: "GATE: PASS tests=1 passed=1 failed=0",
        }),
      ])
      const cleanRes = runStatus(clean, [])
      assert.equal(code(cleanRes), 0)
      assert.doesNotMatch(cleanRes.stdout, /suppressed marker attempts/)
      const cleanJson = runStatus(clean, ["--json"])
      const cleanObj = parseStatus(cleanJson.stdout)
      assert.equal(oSession(cleanObj, "sp-clean").suppressedMarkers, 0, "zero default")
    } finally {
      rmSync(clean, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("status summarizes journaled blocks by reason", () => {
  const dir = metricsDir()
  try {
    const blocked = { type: "blocked", sessionID: "p1" }
    const roundLimit = line(1, { ...blocked, reason: "round-limit" })
    seedJournal(dir, [
      roundLimit,
      line(2, { ...blocked, reason: "round-limit" }),
      line(3, { ...blocked, sessionID: "p2", reason: "read-limit" }),
      line(4, blocked),
      line(5, { ...blocked, reason: "raw journal text" }),
      line(6, { ...blocked, sessionID: "invalid/session", reason: "ignored" }),
      line(7, { type: "dispatch", sessionID: "p1", blocked: true, reason: "round-limit" }),
      line(8, { type: "escalation", sessionID: "p1", reason: "round-limit" }),
    ])
    const result = runStatus(dir, ["--json"])
    assert.equal(code(result), 0)
    assert.deepEqual(JSON.parse(result.stdout).data.blockedReasons, {
      "read-limit": 1,
      "round-limit": 2,
      unspecified: 2,
    })
    assert.doesNotMatch(result.stdout, /raw journal text/)
    assert.match(
      runStatus(dir).stdout,
      /blocked events by reason: round-limit=2, unspecified=2, read-limit=1/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("status counts journaled near misses by UTC day without exposing marker text", () => {
  const dir = metricsDir()
  try {
    const marker = { type: "marker", event: "near-miss", sessionID: "p1", found: "typo" }
    const earlier = line(Date.UTC(2026, 10, 26), marker)
    const later = line(Date.UTC(2026, 10, 27), marker)
    // Raw payload rows: the fold groups by the stored timestamp, which the
    // journaler-backed seeder would stamp with the append time instead.
    seedRows(dir, [
      earlier,
      later,
      line(Date.UTC(2026, 10, 27, 1), marker),
      { ...marker, ts: "invalid" },
      { ...later, event: "approval" },
    ])
    const result = runStatus(dir, ["--json"])
    assert.equal(code(result), 0)
    assert.deepEqual(JSON.parse(result.stdout).data.markerNearMisses, {
      total: 3,
      byDay: { "2026-11-26": 1, "2026-11-27": 2 },
    })
    assert.doesNotMatch(result.stdout, /typo/)
    assert.match(runStatus(dir).stdout, /marker near misses: 3/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("status counts distinct plan and reviewer waiver events", () => {
  const dir = metricsDir()
  try {
    const plan = line(1, { type: "plan", result: "WAIVED", sessionID: "p1" })
    const permissionAsk = line(7, { type: "permission", action: "ask", sessionID: "p1" })
    seedJournal(dir, [
      plan,
      line(2, { type: "gate", result: "WAIVED", sessionID: "p2", scope: "test" }),
      line(3, { type: "gate", result: "WAIVED", sessionID: "p2" }),
      line(4, { type: "gate", result: "PASS", sessionID: "p2" }),
      line(5, { type: "plan", result: "WAIVED", sessionID: "invalid/session" }),
      line(6, { type: "permission", decision: "waiver", sessionID: "p1" }),
      permissionAsk,
    ])
    const result = runStatus(dir, ["--json"])
    assert.equal(code(result), 0)
    const status = JSON.parse(result.stdout).data
    assert.deepEqual(status.waiverCounts, { plan: 1, reviewer: 2 })
    assert.equal(oSession(status, "p1").waivers.length, 1)
    assert.equal(oSession(status, "p2").waivers.length, 2)
    assert.equal(oSession(status, "p1").permissionAsks, 1)
    assert.match(runStatus(dir).stdout, /waiver events by gate: plan=1, reviewer=2/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── --check-updates (opt-in registry check, 24h cache, fail-open) ───────────
//
// These tests run status.mjs with an async spawn (not spawnSync): the stub
// registry server lives in this test process, and spawnSync would block the
// event loop so the child's registry fetch could never be answered.

import * as http from "node:http"
import type { AddressInfo } from "node:net"
import { spawn } from "node:child_process"

/**
 * Async counterpart of {@link runStatus}: spawns status.mjs and awaits its
 * exit so the test's event loop stays free to answer the child's registry
 * fetch from the stub server.
 * @param dir The temp metrics directory.
 * @param args Arguments after the subcommand.
 * @param extraEnv Extra environment variables (e.g. TURNSTILE_UPDATE_URL).
 * @returns The exit code plus stdout/stderr as text.
 */
async function runStatusAsync(
  dir: string,
  args: string[] = [],
  extraEnv: Record<string, string> = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [statusScript, ...args], {
      env: {
        ...process.env,
        TURNSTILE_HOME: dir,
        // Same host-config pin as the sync helper above.
        TURNSTILE_CLI_CONFIG: join(dir, "absent-cli.json"),
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (d: Buffer) => {
      stdout += d
    })
    child.stderr.on("data", (d: Buffer) => {
      stderr += d
    })
    child.on("error", reject)
    child.on("close", (status) => resolve({ status, stdout, stderr }))
  })
}

/**
 * Starts a local HTTP server answering with the given JSON body, so
 * the registry lookup is stubbed without touching the network.
 * @param body The JSON body to serve (e.g. `{ version: "9.9.9" }`).
 * @param status The HTTP status code (defaults 200).
 * @returns The base URL, a close function, and a request counter.
 */
async function serveJson(body: string, status = 200) {
  const hits = { count: 0 }
  const server = http.createServer((_req, res) => {
    hits.count++
    res.writeHead(status, { "content-type": "application/json" })
    res.end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}/`,
    hits,
    close: (): Promise<void> =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

/**
 * Seeds a fresh update-check cache (no network needed) in the given dir.
 * @param dir The metrics directory.
 * @param latest The cached latest version.
 */
function seedFreshCache(dir: string, latest: string): void {
  writeFileSync(
    join(dir, "opencode", "update-check.json"),
    JSON.stringify({ fetchedAt: Date.now(), latest }),
  )
}

test("status --check-updates reports a newer version from the registry stub", async () => {
  const dir = metricsDir()
  const stub = await serveJson(JSON.stringify({ version: "9.9.9" }))
  try {
    const res = await runStatusAsync(dir, ["--check-updates"], { TURNSTILE_UPDATE_URL: stub.url })
    assert.equal(res.status, 0)
    assert.match(res.stdout, /a newer turnstile \(9\.9\.9\) is available/)
    // Success is cached: a rerun shows the cached latest with zero fetches.
    const res2 = await runStatusAsync(dir, ["--json", "--check-updates"], {
      TURNSTILE_UPDATE_URL: stub.url,
    })
    assert.equal(res2.status, 0)
    const parsed = JSON.parse(res2.stdout) as {
      data: { update: { checked: boolean; latest: string } }
    }
    assert.equal(parsed.data.update.checked, true)
    assert.equal(parsed.data.update.latest, "9.9.9")
    assert.equal(stub.hits.count, 1)
  } finally {
    await stub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("status --check-updates with a fresh cache never touches the network", async () => {
  const dir = metricsDir()
  const stub = await serveJson(JSON.stringify({ version: "0.0.1" }))
  try {
    seedFreshCache(dir, "9.9.9")
    // The stub answers a *different* version: a fresh cache must mean zero
    // fetches, so the reported latest stays the cached 9.9.9.
    const res = await runStatusAsync(dir, ["--json", "--check-updates"], {
      TURNSTILE_UPDATE_URL: stub.url,
    })
    assert.equal(res.status, 0)
    const parsed = JSON.parse(res.stdout) as {
      data: { update: { checked: boolean; latest: string } }
    }
    assert.equal(parsed.data.update.checked, true)
    assert.equal(parsed.data.update.latest, "9.9.9")
    assert.equal(stub.hits.count, 0)
  } finally {
    await stub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("status --check-updates with latest <= installed renders no line", async () => {
  const dir = metricsDir()
  try {
    seedFreshCache(dir, "0.1.0")
    const res = await runStatusAsync(dir, ["--check-updates"])
    assert.equal(res.status, 0)
    assert.doesNotMatch(res.stdout, /newer turnstile/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("status --check-updates on a registry error reports checked with no cache write", async () => {
  const dir = metricsDir()
  const stub = await serveJson("nope", 500)
  try {
    const res = await runStatusAsync(dir, ["--json", "--check-updates"], {
      TURNSTILE_UPDATE_URL: stub.url,
    })
    assert.equal(res.status, 0)
    const parsed = JSON.parse(res.stdout) as {
      data: { update: { checked: boolean; error?: string } }
    }
    assert.equal(parsed.data.update.checked, true)
    assert.ok(parsed.data.update.error)
    assert.equal(existsSync(join(dir, "opencode", "update-check.json")), false)
  } finally {
    await stub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("status --check-updates table mode appends a failure line without a trailing blank", async () => {
  const dir = metricsDir()
  const stub = await serveJson("nope", 500)
  try {
    // Table mode with sessions: the failure note renders as the last line,
    // never a blank line dangling after it.
    seedJournal(dir, [{ type: "gate", result: "PASS", sessionID: "s1", mode: "flag" }])
    const res = await runStatusAsync(dir, ["--check-updates"], {
      TURNSTILE_UPDATE_URL: stub.url,
    })
    assert.equal(res.status, 0)
    const lines = res.stdout.trimEnd().split("\n")
    // The failure note is the last non-empty line and the trailing blank
    // line that the old table mode emitted is gone.
    assert.equal(lines[lines.length - 1], "update: update check failed (network or response shape)")
    assert.ok((lines[lines.length - 2] ?? "").length > 0, "no blank line after the failure note")
  } finally {
    await stub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("status output without --check-updates stays byte-identical (no update block)", async () => {
  const dir = metricsDir()
  try {
    const res = runStatus(dir, ["--json"])
    assert.equal(code(res), 0)
    const parsed = (JSON.parse(res.stdout) as { data: Record<string, unknown> }).data
    assert.equal(parsed.update, null)
    const table = runStatus(dir, [])
    assert.doesNotMatch(table.stdout, /update:/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("status reports the autoaccept advisory in JSON and table modes when the host config sets it", () => {
  const dir = metricsDir()
  try {
    const cliConfig = join(dir, "cli.json")
    writeFileSync(cliConfig, `${JSON.stringify({ session: { permissions: "autoaccept" } })}\n`)
    const json = runStatus(dir, ["--json"], { TURNSTILE_CLI_CONFIG: cliConfig })
    assert.equal(code(json), 0)
    const parsed = (JSON.parse(json.stdout) as { data: Record<string, unknown> }).data
    const advisories = parsed.advisories as string[]
    assert.ok(Array.isArray(advisories) && advisories.length === 1, "one advisory entry")
    assert.match(advisories[0] as string, /autoaccept/)
    assert.match(advisories[0] as string, /degrade to delays/)
    const table = runStatus(dir, [], { TURNSTILE_CLI_CONFIG: cliConfig })
    assert.match(table.stdout, /advisory: session\.permissions is "autoaccept"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("status omits the autoaccept advisory when the host config does not set it", () => {
  const dir = metricsDir()
  try {
    const cliConfig = join(dir, "cli.json")
    writeFileSync(cliConfig, `${JSON.stringify({ session: { permissions: "ask" } })}\n`)
    const json = runStatus(dir, ["--json"], { TURNSTILE_CLI_CONFIG: cliConfig })
    assert.equal(code(json), 0)
    const parsed = (JSON.parse(json.stdout) as { data: Record<string, unknown> }).data
    assert.deepEqual(parsed.advisories, [])
    const table = runStatus(dir, [], { TURNSTILE_CLI_CONFIG: cliConfig })
    assert.doesNotMatch(table.stdout, /advisory:/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("status omits the autoaccept advisory when the host config is missing or malformed", () => {
  const dir = metricsDir()
  try {
    const cliConfig = join(dir, "cli.json")
    writeFileSync(cliConfig, "{not json")
    const malformed = runStatus(dir, ["--json"], { TURNSTILE_CLI_CONFIG: cliConfig })
    assert.equal(code(malformed), 0)
    assert.deepEqual(JSON.parse(malformed.stdout).data.advisories, [])
    const missing = runStatus(dir, ["--json"], {
      TURNSTILE_CLI_CONFIG: join(dir, "absent.json"),
    })
    assert.equal(code(missing), 0)
    assert.deepEqual(JSON.parse(missing.stdout).data.advisories, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── suspension block (status --json `suspension`) ───────────────────────────

/** The `--json` suspension block shape the suspension tests key off. */
interface SuspensionJSON {
  allowSuspend: boolean
  suspendMarker: string
  resumeMarker: string
  configPath: string
  configFilePresent: boolean
}

/** The `--json` config block shape the config-block test keys off. */
interface ConfigBlockJSON {
  db: { path: string; populated: boolean; keys: Record<string, unknown> }
  project: { path: string | null; keys: Record<string, unknown> }
  env: Record<string, string>
  staleFile: string | null
  warnings: string[]
  resolved: Record<string, unknown>
}

/**
 * Reads the `config` block from a status `--json` document, failing the test
 * loudly when the block is absent.
 * @param stdout The raw status `--json` stdout.
 * @returns The parsed config block.
 */
function configBlockOf(stdout: string): ConfigBlockJSON {
  const obj = (JSON.parse(stdout) as { data: StatusJSON & { config?: ConfigBlockJSON } }).data
  const c = obj.config
  if (c === undefined) throw new Error("config block absent from status output")
  return c
}

/**
 * Reads the `suspension` block from a status `--json` document, failing the
 * test loudly when the block is absent.
 * @param stdout The raw status `--json` stdout.
 * @returns The parsed suspension block.
 */
function suspensionOf(stdout: string): SuspensionJSON {
  const obj = (JSON.parse(stdout) as { data: StatusJSON & { suspension?: SuspensionJSON } }).data
  const s = obj.suspension
  if (s === undefined) throw new Error("suspension block absent from status output")
  return s
}

/** The suspension block exposes the defaults when no config file exists. */
test("status --json exposes the suspension block with defaults when no config file exists", () => {
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    const res = runStatus(dir, ["--json"], { TURNSTILE_CONFIG: join(cfgDir, "absent.json") })
    assert.equal(code(res), 0)
    const s = suspensionOf(res.stdout)
    assert.equal(s.allowSuspend, true)
    assert.equal(s.suspendMarker, "TURNSTILE OFF:")
    assert.equal(s.resumeMarker, "TURNSTILE ON:")
    assert.equal(s.configFilePresent, false)
    assert.equal(s.configPath, join(cfgDir, "absent.json"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

/** The config block carries the layer breakdown and stale-file notice the
 *  `config show` surface renders: the db layer (empty on a fresh home), the
 *  project path, the honored env vars, and the resolved config. */
test("status --json carries the config block with the layer breakdown", () => {
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    const cfgPath = join(cfgDir, "turnstile.json")
    writeFileSync(cfgPath, JSON.stringify({ trace: false }))
    const res = runStatus(dir, ["--json"], {
      TURNSTILE_CONFIG: cfgPath,
      TURNSTILE_PROJECT_CONFIG: join(cfgDir, "absent-project.json"),
    })
    assert.equal(code(res), 0)
    const c = configBlockOf(res.stdout)
    assert.equal(c.db.populated, false, "a fresh home's table is empty")
    assert.equal(c.db.path, join(dir, "turnstile.db"))
    assert.deepEqual(c.db.keys, {})
    assert.equal(c.project.path, join(cfgDir, "absent-project.json"))
    assert.equal(c.env.TURNSTILE_CONFIG, cfgPath)
    assert.equal(c.staleFile, null, "no notice while the table is empty")
    assert.equal(c.resolved.trace, false, "the resolved config reflects the file layer")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

/** The config block degrades gracefully on a populated table: `db.populated`
 *  and `db.keys` report the rows, the stale pre-migration file is noticed,
 *  and the resolved config reflects the DB layer over the file layer. */
test("status --json carries a populated config block with the stale-file notice", () => {
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    const cfgPath = join(cfgDir, "turnstile.json")
    writeFileSync(cfgPath, JSON.stringify({ trace: false }))
    const opened = openWritableConfigStore(dir)
    try {
      writeUserConfigRow(opened.store, "trace", true)
    } finally {
      opened.close()
    }
    const res = runStatus(dir, ["--json"], {
      TURNSTILE_CONFIG: cfgPath,
      TURNSTILE_PROJECT_CONFIG: join(cfgDir, "absent-project.json"),
    })
    assert.equal(code(res), 0)
    const c = configBlockOf(res.stdout)
    assert.equal(c.db.populated, true, "the seeded table reports populated")
    assert.deepEqual(c.db.keys, { trace: true })
    assert.equal(c.db.path, join(dir, "turnstile.db"))
    assert.match(c.staleFile ?? "", /is stale and ignored/)
    assert.equal(c.resolved.trace, true, "the DB row resolves over the stale file layer")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

/** The config block degrades to null when the config load fails (an unknown
 *  key fails the load, so the spawned `config show` exits non-zero) while
 *  the rest of the status report stays intact. */
test("status --json degrades the config block to null when the config load fails", () => {
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    const cfgPath = join(cfgDir, "turnstile.json")
    writeFileSync(cfgPath, JSON.stringify({ bogusKey: 1 }))
    const res = runStatus(dir, ["--json"], { TURNSTILE_CONFIG: cfgPath })
    assert.equal(code(res), 0, "status itself still succeeds")
    const obj = JSON.parse(res.stdout) as {
      data: StatusJSON & { config: ConfigBlockJSON | null; suspension?: SuspensionJSON }
    }
    assert.equal(obj.data.config, null, "the failed config block degrades to null")
    assert.notEqual(obj.data.suspension, undefined, "the suspension block stays intact")
    assert.equal(obj.data.suspension?.allowSuspend, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

/** A config file's suspension keys surface through the block, including the
 *  `allowSuspend: false` kill-switch, with `configFilePresent` flipping true. */
test("status --json surfaces configured markers and allowSuspend:false from the config file", () => {
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    const cfgPath = join(cfgDir, "turnstile.json")
    writeFileSync(
      cfgPath,
      JSON.stringify({ suspendMarker: "PAUSE:", resumeMarker: "RESUME:", allowSuspend: false }),
    )
    const res = runStatus(dir, ["--json"], { TURNSTILE_CONFIG: cfgPath })
    assert.equal(code(res), 0)
    const s = suspensionOf(res.stdout)
    assert.equal(s.suspendMarker, "PAUSE:")
    assert.equal(s.resumeMarker, "RESUME:")
    assert.equal(s.allowSuspend, false, "the kill-switch surfaces as configured")
    assert.equal(s.configFilePresent, true)
    assert.equal(s.configPath, cfgPath)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

/** An explicit `allowSuspend: true` in the config file surfaces as true —
 *  the kill-switch assertion's complement, configured-from-file. */
test("status --json surfaces an explicit allowSuspend:true from the config file", () => {
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    const cfgPath = join(cfgDir, "turnstile.json")
    writeFileSync(cfgPath, JSON.stringify({ allowSuspend: true }))
    const res = runStatus(dir, ["--json"], { TURNSTILE_CONFIG: cfgPath })
    assert.equal(code(res), 0)
    const s = suspensionOf(res.stdout)
    assert.equal(s.allowSuspend, true)
    assert.equal(s.configFilePresent, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

/** Junk suspension values in the config file fall back silently to the
 *  defaults (fail-open): a non-string marker and a non-strict-false
 *  `allowSuspend` are both rejected. */
test("status --json falls back to defaults on junk suspension values", () => {
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    const cfgPath = join(cfgDir, "turnstile.json")
    writeFileSync(
      cfgPath,
      JSON.stringify({ suspendMarker: 42, resumeMarker: "", allowSuspend: "no" }),
    )
    const res = runStatus(dir, ["--json"], { TURNSTILE_CONFIG: cfgPath })
    assert.equal(code(res), 0)
    const s = suspensionOf(res.stdout)
    assert.equal(s.suspendMarker, "TURNSTILE OFF:")
    assert.equal(s.resumeMarker, "TURNSTILE ON:")
    assert.equal(s.allowSuspend, true, "only a strict false disables suspension")
    assert.equal(s.configFilePresent, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

/** A tail bound that evicts a gate PASS (keeping only a later FAIL) prints
 *  the verbatim truncation footer line and carries the polymorphic
 *  `replayTruncated` key (`{tailLines: N}`) in the JSON doc. */
test("status prints the truncation footer only when the tail evicted a gate pass", () => {
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "gate", sessionID: "sp-trunc", result: "PASS", verified: true }),
      line(2, { type: "gate", sessionID: "sp-trunc", result: "FAIL", verified: true }),
    ])
    const cfgPath = join(cfgDir, "turnstile.json")
    writeFileSync(cfgPath, JSON.stringify({ metricsDir: dir, replayTailLines: 1 }))
    const text = runStatus(dir, [], { TURNSTILE_CONFIG: cfgPath })
    assert.equal(code(text), 0)
    assert.match(
      text.stdout,
      /replay: tail truncated at 1 lines; older gate passes exist but were not replayed/,
      "the verbatim footer line prints",
    )
    const json = runStatus(dir, ["--json"], { TURNSTILE_CONFIG: cfgPath })
    assert.equal(code(json), 0)
    const obj = parseStatus(json.stdout)
    assert.deepEqual(obj.replayTruncated, { tailLines: 1 }, "the JSON key carries the bound")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

/** Without truncation the footer line is absent (output byte-unchanged) and
 *  the JSON key is `false`. */
test("status omits the truncation footer and reports replayTruncated false without eviction", () => {
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "gate", sessionID: "sp-full", result: "PASS", verified: true }),
    ])
    const cfgPath = join(cfgDir, "turnstile.json")
    writeFileSync(cfgPath, JSON.stringify({ metricsDir: dir, replayTailLines: 2000 }))
    const text = runStatus(dir, [], { TURNSTILE_CONFIG: cfgPath })
    assert.equal(code(text), 0)
    assert.doesNotMatch(text.stdout, /tail truncated/, "no footer line without truncation")
    const json = runStatus(dir, ["--json"], { TURNSTILE_CONFIG: cfgPath })
    assert.equal(code(json), 0)
    const obj = parseStatus(json.stdout)
    assert.equal(obj.replayTruncated, false, "the JSON key is false without truncation")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})
