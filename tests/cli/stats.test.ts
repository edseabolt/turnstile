/**
 * @fileoverview Tests for the `turnstile stats` surface (scripts/stats.mjs),
 * driven by spawning the script the same way bin/cli.mjs does. It covers:
 * the near-miss per-day counts and rate line, the waiver breakdown per gate
 * and per worktree fingerprint (including the "(none)" degradation for rows
 * without a usable `fp`), the blocked-reason breakdown, the per-task
 * token/cost rollup, the `--json` document shape, the empty-journal zeroed
 * output with no rate line, and unknown flags (exit 2).
 *
 * All fixtures live in a temp dir under the OS temp dir, never the real
 * metrics directory, and the script is read-only.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const statsScript = join(repoRoot, "scripts", "stats.mjs")

/** A journaled entry; fields are deliberately loose (typed `any`). */
type Entry = Record<string, any>

/** Creates a fresh temp metrics dir, returned so the test can remove it. */
function metricsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "turnstile-stats-test-"))
  mkdirSync(join(dir, "opencode"), { recursive: true })
  return dir
}

/**
 * Runs stats.mjs against a temp metrics dir.
 * @param dir The temp metrics directory.
 * @param args Arguments after the subcommand (e.g. `["--json"]`).
 * @returns The spawn result with stdout coerced to string.
 */
function runStats(dir: string, args: string[] = []) {
  return spawnSync(process.execPath, [statsScript, ...args], {
    env: {
      ...process.env,
      TURNSTILE_METRICS_DIR: dir,
      XDG_DATA_HOME: join(dir, "xdg"),
    },
    encoding: "utf8",
  })
}

/**
 * Normalizes the spawn exit code across Node builds.
 * @param res The spawnSync result.
 * @returns The numeric exit code, or -1 when the process did not exit cleanly.
 */
function code(res: { status: number | null; exitCode?: number | null }): number {
  return res.status ?? res.exitCode ?? -1
}

/** Writes a journal file from JSONL lines. */
function writeJournal(dir: string, file: string, lines: Entry[]): void {
  writeFileSync(join(dir, "opencode", file), lines.map((l) => JSON.stringify(l)).join("\n") + "\n")
}

/** Seeds one journal with a blocked row, WAIVED rows, a near miss, and token rollups. */
function seedJournal(dir: string): void {
  writeJournal(dir, "turnstile.jsonl", [
    { type: "blocked", sessionID: "p1", reason: "secret-write", ts: "2026-03-01T10:00:00Z" },
    { type: "blocked", sessionID: "p1", ts: "2026-03-01T10:01:00Z" },
    { type: "plan", sessionID: "p1", result: "WAIVED", fp: "wt-a", ts: "2026-03-01T10:02:00Z" },
    { type: "gate", sessionID: "p1", result: "WAIVED", fp: "wt-a", ts: "2026-03-01T10:03:00Z" },
    { type: "gate", sessionID: "p1", result: "WAIVED", ts: "2026-03-01T10:04:00Z" },
    { type: "marker", event: "near-miss", ts: "2026-03-01T11:00:00Z" },
    { type: "marker", event: "near-miss", ts: "2026-03-02T11:00:00Z" },
    {
      type: "token-usage",
      sessionID: "c1",
      parentID: "p1",
      event: "session-rollup",
      tokens: { input: 100, output: 50, reasoning: 10, cacheRead: 5, cacheWrite: 2 },
      cost: 0.25,
      ts: "2026-03-01T12:00:00Z",
    },
  ])
}

test("stats: reason breakdown, waivers, near-miss rate, and per-task cost render from seeded rows", () => {
  const dir = metricsDir()
  try {
    seedJournal(dir)
    const r = runStats(dir)
    assert.equal(code(r), 0)
    assert.match(r.stdout, /blocked reasons/)
    assert.match(r.stdout, /secret-write\s+1/)
    assert.match(r.stdout, /unspecified\s+1/)
    assert.match(r.stdout, /waivers by gate: plan=1, reviewer=2/)
    assert.match(r.stdout, /waivers by worktree: wt-a\s+2/)
    assert.match(r.stdout, /waivers by worktree: \(none\)\s+1/)
    assert.match(r.stdout, /near misses 2026-03-01: 1/)
    assert.match(r.stdout, /near misses 2026-03-02: 1/)
    assert.match(r.stdout, /near-miss rate: 1\.00\/day over 2 active days/)
    assert.match(r.stdout, /tokens: p1\s+in 100 out 50 reason 10 cacheR 5 cacheW 2\s+\$0\.2500/)
    assert.match(r.stdout, /tokens: total/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("stats --json: folds match the shared fold outputs", () => {
  const dir = metricsDir()
  try {
    seedJournal(dir)
    const r = runStats(dir, ["--json"])
    assert.equal(code(r), 0)
    const doc = JSON.parse(r.stdout)
    assert.deepEqual(doc.data.blockedReasons, { "secret-write": 1, unspecified: 1 })
    assert.deepEqual(doc.data.waiverBreakdown.byGate, { plan: 1, reviewer: 2 })
    assert.deepEqual(doc.data.waiverBreakdown.byWorktree, { "wt-a": 2, "(none)": 1 })
    assert.equal(doc.data.waiverBreakdown.total, 3)
    assert.equal(doc.data.nearMisses.total, 2)
    assert.deepEqual(doc.data.nearMisses.byDay, { "2026-03-01": 1, "2026-03-02": 1 })
    assert.equal(doc.data.tokenUsage.byParent.p1.cost, 0.25)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("stats: an empty journal renders zeroed blocks with no rate line", () => {
  const dir = metricsDir()
  try {
    writeJournal(dir, "turnstile.jsonl", [])
    const r = runStats(dir)
    assert.equal(code(r), 0)
    assert.match(r.stdout, /near misses: 0/)
    assert.doesNotMatch(r.stdout, /near-miss rate/)
    assert.match(r.stdout, /waivers by gate: plan=0, reviewer=0/)
    assert.match(r.stdout, /blocked reasons: none/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("stats: a hostile fp (non-string or over bound) degrades to (none)", () => {
  const dir = metricsDir()
  try {
    writeJournal(dir, "turnstile.jsonl", [
      { type: "gate", sessionID: "p1", result: "WAIVED", fp: 42, ts: "2026-03-01T10:00:00Z" },
      {
        type: "gate",
        sessionID: "p1",
        result: "WAIVED",
        fp: "x".repeat(129),
        ts: "2026-03-01T10:01:00Z",
      },
    ])
    const r = runStats(dir, ["--json"])
    assert.equal(code(r), 0)
    const doc = JSON.parse(r.stdout)
    assert.deepEqual(doc.data.waiverBreakdown.byWorktree, { "(none)": 2 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("stats: unknown flag exits 2", () => {
  const dir = metricsDir()
  try {
    const r = runStats(dir, ["--nope"])
    assert.equal(code(r), 2)
    assert.match(r.stderr, /unknown argument/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("stats: --help prints usage and exits 0", () => {
  const dir = metricsDir()
  try {
    const r = runStats(dir, ["--help"])
    assert.equal(code(r), 0)
    assert.match(r.stdout, /Usage: opencode-turnstile stats/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
