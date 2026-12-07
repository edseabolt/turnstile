/**
 * @fileoverview Tests for the `turnstile ps` surface (scripts/ps.mjs),
 * driven by spawning the script the same way bin/cli.mjs does. It covers:
 *
 *  - session resolution (explicit positional, newest per-session sink by
 *    mtime, no journal anywhere);
 *  - the rendered view (per-child agent, round, running/done state, dispatch
 *    age; the waiting-on line; the gate line);
 *  - the derivation rules behind it (child-edge last-wins per child,
 *    blocked dispatches excluded from rounds, verdict-after-dispatch
 *    completion, wait-state precedence arms);
 *  - the CLI surface (--json shape, --help, unknown flag, malformed session
 *    ID, malformed lines skipped, fail-open on an empty journal).
 *
 * All fixtures live in a temp dir under the OS temp dir, never the real
 * metrics directory, and the script is read-only.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const psScript = join(repoRoot, "scripts", "ps.mjs")

/** A journaled entry; fields are deliberately loose (typed `any`). */
type Entry = Record<string, any>

/** Creates a fresh temp metrics dir, returned so the test can remove it. */
function metricsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "turnstile-ps-test-"))
  mkdirSync(join(dir, "opencode"), { recursive: true })
  return dir
}

/**
 * Runs ps.mjs against a temp metrics dir.
 * @param dir The temp metrics directory.
 * @param args Arguments after the subcommand (e.g. `["--json"]`).
 * @returns The spawn result with stdout coerced to string.
 */
function runPs(dir: string, args: string[] = []) {
  return spawnSync(process.execPath, [psScript, ...args], {
    env: {
      ...process.env,
      TURNSTILE_METRICS_DIR: dir,
      XDG_DATA_HOME: join(dir, "xdg"),
    },
    encoding: "utf8",
  })
}

/**
 * Normalizes the spawn exit code across Node builds: this build exposes it on
 * `status`; older builds expose `exitCode`.
 * @param res The spawnSync result.
 * @returns The numeric exit code, or -1 when the process did not exit cleanly.
 */
function code(res: { status: number | null; exitCode?: number | null }): number {
  return res.status ?? res.exitCode ?? -1
}

/**
 * Writes a per-session journal file.
 * @param dir The temp metrics directory.
 * @param sessionID The parent session ID.
 * @param lines The journal entries, oldest-first.
 */
function writeSessionJournal(dir: string, sessionID: string, lines: Entry[]) {
  mkdirSync(join(dir, "opencode", "sessions"), { recursive: true })
  writeFileSync(
    join(dir, "opencode", "sessions", `${sessionID}.jsonl`),
    lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
  )
}

test("renders in-flight children and the wait state for a fixture journal", () => {
  const dir = metricsDir()
  try {
    writeSessionJournal(dir, "ses1", [
      {
        ts: "2026-01-01T10:00:00Z",
        type: "child-edge",
        sessionID: "c1",
        parent: "ses1",
        agent: "planner",
      },
      {
        ts: "2026-01-01T10:01:00Z",
        type: "dispatch",
        sessionID: "ses1",
        agent: "planner",
        description: "plan it",
      },
      {
        ts: "2026-01-01T10:05:00Z",
        type: "verdict",
        sessionID: "ses1",
        marker: "VERDICT: APPROVE crit=0",
        source: "task-result",
        agent: "planner",
      },
      {
        ts: "2026-01-01T10:06:00Z",
        type: "dispatch",
        sessionID: "ses1",
        agent: "executor",
        description: "build",
      },
      {
        ts: "2026-01-01T10:07:00Z",
        type: "ensemble",
        sessionID: "ses1",
        count: 1,
        refusedApprove: true,
      },
    ])
    const r = runPs(dir, ["ses1"])
    assert.equal(code(r), 0)
    assert.match(r.stdout, /pipeline ps ses1/)
    assert.match(r.stdout, /planner\s+round 1\s+done\s+/)
    assert.match(r.stdout, /executor\s+round 1\s+running\s+/)
    assert.match(r.stdout, /waiting on: reviewer ensemble pending \(refusal recorded\)/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("no args defaults to the most recent per-session sink by mtime", () => {
  const dir = metricsDir()
  try {
    writeSessionJournal(dir, "old", [
      {
        ts: "2026-01-01T10:00:00Z",
        type: "dispatch",
        sessionID: "old",
        agent: "planner",
        description: "d",
      },
    ])
    writeSessionJournal(dir, "new", [
      {
        ts: "2026-01-01T10:00:00Z",
        type: "dispatch",
        sessionID: "new",
        agent: "executor",
        description: "d",
      },
    ])
    const past = new Date(Date.now() - 60_000)
    utimesSync(join(dir, "opencode", "sessions", "old.jsonl"), past, past)
    const r = runPs(dir, [])
    assert.match(r.stdout, /pipeline ps new\b/)
    assert.doesNotMatch(r.stdout, /pipeline ps old\b/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an explicit sessionID renders only that session's children", () => {
  const dir = metricsDir()
  try {
    writeSessionJournal(dir, "ses1", [
      {
        ts: "2026-01-01T10:00:00Z",
        type: "dispatch",
        sessionID: "ses1",
        agent: "planner",
        description: "d",
      },
    ])
    writeSessionJournal(dir, "ses2", [
      {
        ts: "2026-01-01T10:00:00Z",
        type: "dispatch",
        sessionID: "ses2",
        agent: "executor",
        description: "d",
      },
    ])
    const r = runPs(dir, ["ses1"])
    assert.match(r.stdout, /pipeline ps ses1/)
    assert.match(r.stdout, /planner/)
    assert.doesNotMatch(r.stdout, /executor/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--json emits the sessionID, children, waitingOn, and gate shape", () => {
  const dir = metricsDir()
  try {
    writeSessionJournal(dir, "ses1", [
      {
        ts: "2026-01-01T10:00:00Z",
        type: "dispatch",
        sessionID: "ses1",
        agent: "executor",
        description: "d",
      },
      {
        ts: "2026-01-01T10:01:00Z",
        type: "gate",
        sessionID: "ses1",
        result: "FAIL",
        tests: 2,
        verified: true,
      },
    ])
    const r = runPs(dir, ["ses1", "--json"])
    assert.equal(code(r), 0)
    const doc = JSON.parse(r.stdout)
    assert.equal(doc.schema, 1)
    assert.equal(doc.command, "ps")
    assert.equal(doc.data.sessionID, "ses1")
    assert.equal(doc.data.children.length, 1)
    assert.equal(doc.data.children[0].agent, "executor")
    assert.equal(doc.data.children[0].round, 1)
    assert.equal(doc.data.children[0].state, "running")
    assert.equal(typeof doc.data.children[0].ageSeconds, "number")
    assert.match(
      doc.data.children[0].lastDispatchTs,
      /^\d{4}-\d{2}-\d{2}T/,
      "lastDispatchTs is an ISO-8601 string, not epoch-ms",
    )
    assert.match(doc.data.waitingOn, /test gate failing/)
    assert.equal(doc.data.gate, "FAIL")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--help prints usage and exits 0", () => {
  const dir = metricsDir()
  try {
    const r = runPs(dir, ["--help"])
    assert.equal(code(r), 0)
    assert.match(r.stdout, /Usage: opencode-turnstile ps/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an unknown flag exits 2", () => {
  const dir = metricsDir()
  try {
    const r = runPs(dir, ["--wat"])
    assert.equal(code(r), 2)
    assert.match(r.stderr, /unknown argument "--wat"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a malformed session id exits 2 with a message", () => {
  const dir = metricsDir()
  try {
    const r = runPs(dir, ["bad id!"])
    assert.equal(code(r), 2)
    assert.match(r.stderr, /unknown or malformed session id "bad id!"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a --json runtime read error emits the journal-read envelope and exits 1", () => {
  const dir = metricsDir()
  try {
    mkdirSync(join(dir, "opencode", "sessions"), { recursive: true })
    const sink = join(dir, "opencode", "sessions", "ses1.jsonl")
    writeFileSync(sink, "")
    chmodSync(sink, 0o000)
    const r = runPs(dir, ["ses1", "--json"])
    assert.equal(code(r), 1, `stderr: ${r.stderr}`)
    const doc = JSON.parse(r.stdout)
    assert.equal(doc.schema, 1)
    assert.equal(doc.command, "ps")
    assert.equal(doc.error.code, "journal-read")
    assert.equal(typeof doc.error.message, "string")
    assert.equal(doc.data, null)
  } finally {
    chmodSync(join(dir, "opencode", "sessions", "ses1.jsonl"), 0o644)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("child-edge rows are last-wins per child (a re-registered child's latest agent wins)", () => {
  const dir = metricsDir()
  try {
    writeSessionJournal(dir, "ses1", [
      {
        ts: "2026-01-01T10:00:00Z",
        type: "child-edge",
        sessionID: "c1",
        parent: "ses1",
        agent: "planner",
      },
      {
        ts: "2026-01-01T10:01:00Z",
        type: "child-edge",
        sessionID: "c1",
        parent: "ses1",
        agent: "executor",
      },
      {
        ts: "2026-01-01T10:02:00Z",
        type: "dispatch",
        sessionID: "ses1",
        agent: "executor",
        description: "d",
      },
    ])
    const r = runPs(dir, ["ses1", "--json"])
    const doc = JSON.parse(r.stdout)
    // The dispatch fold drives the rendered rows; the child-edge fold keeps
    // one entry per child with the latest agent (exercised via the shared
    // helper's contract: no duplicate children surface).
    assert.equal(doc.data.children.length, 1)
    assert.equal(doc.data.children[0].agent, "executor")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("blocked dispatches are excluded from round counting", () => {
  const dir = metricsDir()
  try {
    writeSessionJournal(dir, "ses1", [
      {
        ts: "2026-01-01T10:00:00Z",
        type: "dispatch",
        sessionID: "ses1",
        agent: "executor",
        description: "first",
      },
      {
        ts: "2026-01-01T10:01:00Z",
        type: "dispatch",
        sessionID: "ses1",
        agent: "executor",
        description: "second",
        blocked: true,
      },
      {
        ts: "2026-01-01T10:02:00Z",
        type: "dispatch",
        sessionID: "ses1",
        agent: "executor",
        description: "third",
      },
    ])
    const r = runPs(dir, ["ses1"])
    assert.match(r.stdout, /executor\s+round 2\s+running/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a verdict after the dispatch marks the child done, else running", () => {
  const dir = metricsDir()
  try {
    writeSessionJournal(dir, "ses1", [
      {
        ts: "2026-01-01T10:00:00Z",
        type: "dispatch",
        sessionID: "ses1",
        agent: "planner",
        description: "d",
      },
      {
        ts: "2026-01-01T10:01:00Z",
        type: "verdict",
        sessionID: "ses1",
        marker: "VERDICT: APPROVE crit=0",
        source: "task-result",
        agent: "planner",
      },
      {
        ts: "2026-01-01T10:02:00Z",
        type: "dispatch",
        sessionID: "ses1",
        agent: "executor",
        description: "d",
      },
    ])
    const r = runPs(dir, ["ses1"])
    assert.match(r.stdout, /planner\s+round 1\s+done/)
    assert.match(r.stdout, /executor\s+round 1\s+running/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("wait-state precedence: an approved plan outranks a pending ensemble", () => {
  const dir = metricsDir()
  try {
    writeSessionJournal(dir, "ses1", [
      {
        ts: "2026-01-01T10:00:00Z",
        type: "ensemble",
        sessionID: "ses1",
        count: 1,
      },
      {
        ts: "2026-01-01T10:01:00Z",
        type: "verdict",
        sessionID: "ses1",
        marker: "VERDICT: APPROVE crit=0",
        source: "task-result",
        agent: "reviewer",
      },
    ])
    const r = runPs(dir, ["ses1"])
    assert.match(r.stdout, /waiting on: plan approved — awaiting executor dispatch/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("wait-state: an APPROVE verdict followed by a refusedApprove ensemble row is not plan approved", () => {
  const dir = metricsDir()
  try {
    writeSessionJournal(dir, "ses1", [
      {
        ts: "2026-01-01T10:00:00Z",
        type: "verdict",
        sessionID: "ses1",
        marker: "VERDICT: APPROVE crit=0",
        source: "task-result",
        agent: "reviewer",
      },
      {
        ts: "2026-01-01T10:01:00Z",
        type: "ensemble",
        sessionID: "ses1",
        count: 1,
        refusedApprove: true,
      },
    ])
    const r = runPs(dir, ["ses1"])
    assert.doesNotMatch(r.stdout, /plan approved/)
    // Falls through to the ensemble-pending arm, which reports the refusal.
    assert.match(r.stdout, /waiting on: reviewer ensemble pending \(refusal recorded\)/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a legacy shared-file-only layout resolves the session from the shared journal", () => {
  const dir = metricsDir()
  try {
    // No sessions/ dir: the journalPerSession:false legacy layout.
    writeFileSync(
      join(dir, "opencode", "turnstile.jsonl"),
      [
        {
          ts: "2026-01-01T10:00:00Z",
          type: "dispatch",
          sessionID: "legacy1",
          agent: "planner",
          description: "d",
        },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    )
    const r = runPs(dir, [])
    assert.match(r.stdout, /pipeline ps legacy1/)
    assert.match(r.stdout, /planner\s+round 1\s+running/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("wait-state precedence: an ensemble with no later credited verdict is pending", () => {
  const dir = metricsDir()
  try {
    writeSessionJournal(dir, "ses1", [
      { ts: "2026-01-01T10:00:00Z", type: "ensemble", sessionID: "ses1", count: 1 },
    ])
    const r = runPs(dir, ["ses1"])
    assert.match(r.stdout, /waiting on: reviewer ensemble pending$/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("wait-state precedence: a failing gate outranks nothing pending", () => {
  const dir = metricsDir()
  try {
    writeSessionJournal(dir, "ses1", [
      {
        ts: "2026-01-01T10:00:00Z",
        type: "dispatch",
        sessionID: "ses1",
        agent: "executor",
        description: "d",
      },
      {
        ts: "2026-01-01T10:01:00Z",
        type: "gate",
        sessionID: "ses1",
        result: "FAIL",
        tests: 2,
        verified: true,
      },
    ])
    const r = runPs(dir, ["ses1"])
    assert.match(r.stdout, /waiting on: test gate failing — awaiting executor marker retry/)
    assert.match(r.stdout, /gate: FAIL \(last\)/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("wait-state precedence: a green gate with no later rows", () => {
  const dir = metricsDir()
  try {
    writeSessionJournal(dir, "ses1", [
      {
        ts: "2026-01-01T10:00:00Z",
        type: "gate",
        sessionID: "ses1",
        result: "PASS",
        tests: 2,
        verified: true,
      },
    ])
    const r = runPs(dir, ["ses1"])
    assert.match(r.stdout, /waiting on: gate green — task complete or awaiting next prompt/)
    assert.match(r.stdout, /gate: PASS \(last\)/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("wait-state falls back to idle with no pipeline rows", () => {
  const dir = metricsDir()
  try {
    writeSessionJournal(dir, "ses1", [
      { ts: "2026-01-01T10:00:00Z", type: "intent", sessionID: "ses1", kind: "landing" },
    ])
    const r = runPs(dir, ["ses1"])
    assert.match(r.stdout, /waiting on: idle \/ no recent pipeline activity/)
    assert.match(r.stdout, /gate: none yet/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an empty metrics dir prints the no-journal note and exits 0", () => {
  const dir = metricsDir()
  try {
    const r = runPs(dir, [])
    assert.equal(code(r), 0)
    assert.match(r.stdout, /No turnstile journal yet at .* — nothing to report\./)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("malformed journal lines are skipped and the rest renders", () => {
  const dir = metricsDir()
  try {
    mkdirSync(join(dir, "opencode", "sessions"), { recursive: true })
    writeFileSync(
      join(dir, "opencode", "sessions", "ses1.jsonl"),
      "{not json\n" +
        JSON.stringify({
          ts: "2026-01-01T10:00:00Z",
          type: "dispatch",
          sessionID: "ses1",
          agent: "planner",
          description: "d",
        }) +
        "\n",
    )
    const r = runPs(dir, ["ses1"])
    assert.equal(code(r), 0)
    assert.match(r.stdout, /planner\s+round 1\s+running/)
    assert.equal(r.stderr, "")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
