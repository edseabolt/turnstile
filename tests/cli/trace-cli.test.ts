/**
 * @fileoverview The plugin-off `opencode-turnstile trace` subcommand: one
 * unchained `trace_events` row appended through the CLI's own database open
 * (read-write regardless of plugin state), landing in the same trace store
 * the plugin writes. The tests spawn `bin/cli.mjs trace` and read the row
 * back through the storage port.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { closeDatabase, openDatabase } from "../../src/journal/db.ts"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const cli = join(repoRoot, "bin", "cli.mjs")

/** Creates a fresh temp turnstile home, returned so the test can remove it. */
function tempHome(): string {
  return mkdtempSync(join(tmpdir(), "turnstile-trace-cli-"))
}

/**
 * Runs the CLI's trace subcommand against a temp home.
 * @param home The temp turnstile home.
 * @param args Arguments after the `trace` subcommand.
 * @returns The spawn result with stdout/stderr coerced to string.
 */
function runTrace(home: string, args: string[]) {
  return spawnSync(process.execPath, [cli, "trace", ...args], {
    env: { ...process.env, TURNSTILE_HOME: home },
    encoding: "utf8",
  })
}

/**
 * Reads the trace rows of a home's journal database through the storage port.
 * @param home The temp turnstile home.
 * @returns The trace rows, append order.
 */
function traceRows(home: string): Array<Record<string, unknown>> {
  const opened = openDatabase(join(home, "turnstile.db"), { readOnly: true })
  try {
    return opened.store.readTrace({}) as unknown as Array<Record<string, unknown>>
  } finally {
    closeDatabase(opened)
  }
}

test("trace appends one unchained trace_events row with the plugin off", () => {
  const home = tempHome()
  try {
    const r = runTrace(home, [
      "--agent",
      "orchestrator",
      "--event",
      "dispatch",
      "--detail",
      "manual trace row",
      "--session",
      "p1",
    ])
    assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    const rows = traceRows(home)
    assert.equal(rows.length, 1, "exactly one trace row landed")
    const row = rows[0] as Record<string, unknown>
    assert.equal(row.agent, "orchestrator")
    assert.equal(row.event, "dispatch")
    assert.equal(row.detail, "manual trace row")
    assert.equal(row.sessionID, "p1")
    assert.equal(row.harness, "opencode")
    assert.match(row.ts as string, /^\d{4}-\d{2}-\d{2}T/)
    // Unchained: the trace store is separate from the entries chain, so the
    // append leaves no journal entry behind.
    const opened = openDatabase(join(home, "turnstile.db"), { readOnly: true })
    try {
      assert.deepEqual(opened.store.readEntries({}), [])
    } finally {
      closeDatabase(opened)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("trace without the required flags is a usage error (exit 2)", () => {
  const home = tempHome()
  try {
    const r = runTrace(home, ["--agent", "orchestrator"])
    assert.equal(r.status, 2)
    assert.match(r.stderr, /--agent, --event, and --detail are required/)
    assert.equal(
      existsSync(join(home, "turnstile.db")),
      false,
      "no database is created on a usage error",
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("trace rejects an unknown flag with the usage note (exit 2)", () => {
  const home = tempHome()
  try {
    const r = runTrace(home, ["--bogus"])
    assert.equal(r.status, 2)
    assert.match(r.stderr, /unknown argument/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("trace truncates an over-length detail to the stored bound", () => {
  const home = tempHome()
  try {
    const detail = "x".repeat(500)
    const r = runTrace(home, ["--agent", "a", "--event", "e", "--detail", detail])
    assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    const rows = traceRows(home)
    assert.equal((rows[0] as Record<string, unknown>).detail, "x".repeat(200))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
