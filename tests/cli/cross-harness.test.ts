/**
 * @fileoverview Cross-harness visibility of the CLI read surfaces (#524's
 * shape): the journal is one database per turnstile home with the harness
 * carried as a data key, so entries seeded under both harness values must
 * appear in `status`, `stats`, and `prov` output without any per-tree walk.
 * Each surface spawns against a home whose rows are split across the two
 * harness keys, and the assertion is that a row visible only under the
 * second harness key still reaches the fold.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { seedJournal, seedJournalHarness } from "../support/helpers.ts"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const script = (name: string) => join(repoRoot, "scripts", `${name}.mjs`)

/** Creates a fresh temp turnstile home, returned so the test can remove it. */
function tempHome(): string {
  return mkdtempSync(join(tmpdir(), "turnstile-cross-harness-"))
}

/**
 * Runs one read surface against a temp home.
 * @param name The script name (for example "stats").
 * @param home The temp turnstile home.
 * @param args Arguments after the subcommand.
 * @returns The spawn result with stdout coerced to string.
 */
function run(name: string, home: string, args: string[] = []) {
  return spawnSync(process.execPath, [script(name), ...args], {
    env: { ...process.env, TURNSTILE_HOME: home },
    encoding: "utf8",
  })
}

test("status folds rows seeded under both harness values", () => {
  const home = tempHome()
  try {
    // The only gate row lives under the claude-code key; the dispatch under
    // the opencode key. A per-tree walk would miss the gate row.
    seedJournal(home, [{ type: "dispatch", sessionID: "p1", agent: "planner" }])
    seedJournalHarness(
      home,
      [{ type: "gate", sessionID: "p1", result: "PASS", tests: 2 }],
      "claude-code",
    )
    const r = run("status", home, ["--json"])
    assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    const doc = JSON.parse(r.stdout)
    const session = doc.data.sessions.p1
    assert.ok(session, "the session appears in the status fold")
    assert.equal(session.hasGatePass, true, "the claude-code gate row reaches the fold")
    assert.equal(session.dispatches, 1, "the opencode dispatch row reaches the fold")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("stats counts rows seeded under both harness values", () => {
  const home = tempHome()
  try {
    seedJournal(home, [{ type: "blocked", sessionID: "p1", reason: "gate-red" }])
    seedJournalHarness(
      home,
      [{ type: "blocked", sessionID: "p1", reason: "plan-stale" }],
      "claude-code",
    )
    const r = run("stats", home, ["--json"])
    assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    const doc = JSON.parse(r.stdout)
    assert.deepEqual(doc.data.blockedReasons, { "gate-red": 1, "plan-stale": 1 })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("prov renders ledger rows seeded under both harness values", () => {
  const home = tempHome()
  try {
    seedJournal(home, [{ type: "prov:stated", sessionID: "p1", text: "from opencode" }])
    seedJournalHarness(
      home,
      [{ type: "prov:denied", sessionID: "p1", kind: "write" }],
      "claude-code",
    )
    const r = run("prov", home, ["--json"])
    assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    const doc = JSON.parse(r.stdout)
    const types = doc.data.rows.map((row: { type: string }) => row.type).sort()
    assert.deepEqual(types, ["prov:denied", "prov:stated"], "both harnesses' rows render")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
