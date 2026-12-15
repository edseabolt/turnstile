/**
 * @fileoverview Tests for the `opencode-turnstile follow` and `search`
 * subcommand plumbing (bin/cli.mjs): the argv handling, flag forwarding, and
 * output shapes. Follow delivers one batch under `--once` (default JSONL
 * lines and the `--json` envelope, including the empty envelope for a run
 * that delivers no batch), streams new batches until interrupted without
 * it (a closed downstream pipe exits quietly on EPIPE), resumes from the
 * persisted cursor, and rejects a missing
 * `--cursor` (and `--json` without `--once`); search applies the
 * `--harness`/`--type`/`--since`/`--until` filters and rejects a missing
 * query. Both surfaces report an unusable journal database as `<command>:`
 * exit 1 (JSON mode as an `internal` error envelope). The unusable-database
 * fixtures fail at open (the shape guard refuses the mangled file), so the
 * mid-run failure catch branches in bin/cli.mjs are not exercised here: a
 * read on a well-shaped table cannot be made to throw by schema surgery,
 * and no external simulation of a post-open port failure exists. Fixtures
 * are seeded through the storage port into a temp home's journal database.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { canonicalJson, recordHash } from "../../src/journal/chain.ts"
import { closeDatabase, openDatabase } from "../../src/journal/db.ts"
import type { JournalStore } from "../../src/journal/store.ts"
import { crippleEntriesTable, waitUntil } from "../support/helpers.ts"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const cli = join(repoRoot, "bin", "cli.mjs")

/** Creates a fresh temp turnstile home, returned so the test can remove it. */
function tempHome(): string {
  return fs.mkdtempSync(join(os.tmpdir(), "turnstile-follow-cli-"))
}

/**
 * Runs the CLI with a temp home.
 * @param home The temp turnstile home.
 * @param args The arguments after the subcommand.
 * @returns The spawn result with stdout/stderr coerced to string.
 */
function runCli(home: string, args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, TURNSTILE_HOME: home },
    encoding: "utf8",
  })
}

/**
 * Seeds one chained row the way the journaler does.
 * @param store The store to seed through.
 * @param harness The harness data key.
 * @param n The row's payload marker.
 */
function seedRow(store: JournalStore, harness: string, n: number): void {
  store.withImmediateWrite((tx) => {
    const head = tx.readChainHead(harness, "shared")
    const prevHash = head?.headHash ?? ""
    const ts = `2026-01-01T00:0${Math.floor(n / 10)}:${String(n % 10).padStart(2, "0")}.000Z`
    const data = { type: "dispatch", n, ts }
    const hash = recordHash(prevHash, ts, data)
    tx.insertEntry({
      harness,
      family: "shared",
      ts,
      type: "dispatch",
      payload: canonicalJson(data),
      prevHash,
      hash,
    })
  })
}

/**
 * Seeds three rows: two opencode, one claude-code between them.
 * @param home The temp turnstile home.
 */
function seedRows(home: string): void {
  const opened = openDatabase(join(home, "turnstile.db"))
  try {
    seedRow(opened.store, "opencode", 0)
    seedRow(opened.store, "claude-code", 1)
    seedRow(opened.store, "opencode", 2)
  } finally {
    closeDatabase(opened)
  }
}

test("follow delivers one batch under --once as journal-shaped JSON lines", () => {
  const home = tempHome()
  try {
    seedRows(home)
    const r = runCli(home, ["follow", "--cursor", "cli", "--once"])
    assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    const lines = r.stdout.trim().split("\n")
    assert.equal(lines.length, 3)
    const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>)
    assert.deepEqual(
      parsed.map((e) => e.n),
      [0, 1, 2],
    )
    assert.equal(parsed[0]!.type, "dispatch")
    // The cursor persisted behind the delivered batch.
    const opened = openDatabase(join(home, "turnstile.db"))
    try {
      assert.equal(opened.store.getFollowCursor("cli", "")?.cursor, "e:3")
    } finally {
      closeDatabase(opened)
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("follow resumes from the persisted cursor on the next run", () => {
  const home = tempHome()
  try {
    seedRows(home)
    const first = runCli(home, ["follow", "--cursor", "cli", "--once"])
    assert.equal(first.status, 0)
    // A fourth row lands after the first run; the second run delivers only
    // it (the first three are behind the persisted cursor).
    const opened = openDatabase(join(home, "turnstile.db"))
    try {
      seedRow(opened.store, "opencode", 3)
    } finally {
      closeDatabase(opened)
    }
    const second = runCli(home, ["follow", "--cursor", "cli", "--once"])
    assert.equal(second.status, 0)
    const parsed = second.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
    assert.deepEqual(
      parsed.map((e) => e.n),
      [3],
    )
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("follow --harness scopes the batch and the persisted cursor", () => {
  const home = tempHome()
  try {
    seedRows(home)
    const r = runCli(home, ["follow", "--cursor", "oc", "--harness", "opencode", "--once"])
    assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    const parsed = r.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
    assert.deepEqual(
      parsed.map((e) => e.n),
      [0, 2],
    )
    const opened = openDatabase(join(home, "turnstile.db"))
    try {
      assert.equal(opened.store.getFollowCursor("oc", "opencode")?.cursor, "e:3")
      assert.equal(opened.store.getFollowCursor("oc", ""), null)
    } finally {
      closeDatabase(opened)
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("follow --once --json prints one envelope for the batch", () => {
  const home = tempHome()
  try {
    seedRows(home)
    const r = runCli(home, ["follow", "--cursor", "cli", "--once", "--json"])
    assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    const envelope = JSON.parse(r.stdout) as {
      schema: number
      command: string
      data: {
        name: string
        harness: string
        cursor: string
        entries: Array<Record<string, unknown>>
      }
    }
    assert.equal(envelope.schema, 1)
    assert.equal(envelope.command, "follow")
    assert.equal(envelope.data.name, "cli")
    assert.equal(envelope.data.harness, "")
    assert.equal(envelope.data.cursor, "e:3")
    assert.deepEqual(
      envelope.data.entries.map((e) => e.n),
      [0, 1, 2],
    )
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("follow streams new batches until interrupted without --once", async () => {
  const home = tempHome()
  try {
    seedRows(home)
    const child = spawn(process.execPath, [cli, "follow", "--cursor", "cli"], {
      env: { ...process.env, TURNSTILE_HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    child.stdout!.on("data", (chunk: Buffer) => {
      stdout += String(chunk)
    })
    // The first batch (rows 0-2) is delivered immediately; a fourth row
    // lands mid-stream and must arrive in a second batch across the poll
    // window (the default batchMs is 1000).
    setTimeout(() => {
      const opened = openDatabase(join(home, "turnstile.db"))
      try {
        seedRow(opened.store, "opencode", 3)
      } finally {
        closeDatabase(opened)
      }
    }, 200)
    const lineCount = () =>
      stdout
        .trim()
        .split("\n")
        .filter((l) => l !== "").length
    await waitUntil(() => lineCount() >= 4, 4000)
    child.kill("SIGTERM")
    await new Promise((resolve) => child.on("exit", resolve))
    const parsed = stdout
      .trim()
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
    assert.deepEqual(
      parsed.map((e) => e.n),
      [0, 1, 2, 3],
      "the streaming run delivered both batches",
    )
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("follow --once --json on an empty journal prints the empty envelope", () => {
  const home = tempHome()
  try {
    // One JSON envelope per run, even when the run delivers no batch: the
    // empty page prints as an empty entries array, not as no output.
    const r = runCli(home, ["follow", "--cursor", "cli", "--once", "--json"])
    assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    const envelope = JSON.parse(r.stdout) as {
      command: string
      data: { name: string; cursor: string | null; entries: unknown[] }
    }
    assert.equal(envelope.command, "follow")
    assert.equal(envelope.data.name, "cli")
    assert.equal(envelope.data.cursor, null)
    assert.deepEqual(envelope.data.entries, [])
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("a closed downstream pipe exits quietly instead of crashing on EPIPE", async () => {
  const home = tempHome()
  try {
    seedRows(home)
    const child = spawn(process.execPath, [cli, "follow", "--cursor", "cli"], {
      env: {
        ...process.env,
        TURNSTILE_HOME: home,
        // Process warnings (the experimental-SQLite notice) ride stderr on
        // some builds; the assertion below holds stderr to real errors.
        NODE_OPTIONS: [process.env.NODE_OPTIONS, "--no-warnings"]
          .filter((v) => v !== undefined && v !== "")
          .join(" "),
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout!.on("data", (chunk: Buffer) => {
      stdout += String(chunk)
    })
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr += String(chunk)
    })
    await waitUntil(
      () =>
        stdout
          .trim()
          .split("\n")
          .filter((l) => l !== "").length >= 3,
      4000,
    )
    // Close the read end: the follower's next write (after the timed row
    // lands) fails with EPIPE, which must exit 0 quietly instead of
    // crashing with an unhandled error.
    child.stdout!.destroy()
    setTimeout(() => {
      const opened = openDatabase(join(home, "turnstile.db"))
      try {
        seedRow(opened.store, "opencode", 3)
      } finally {
        closeDatabase(opened)
      }
    }, 100)
    const exit = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      child.on("exit", (code, signal) => resolve({ code, signal }))
    })
    assert.equal(exit.code, 0, `exit code (stderr: ${stderr})`)
    assert.equal(stderr, "", "no error output on the closed pipe")
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("follow reports an unusable journal database as exit 1 with the command prefix", () => {
  // The mangled entries table trips the shape guard at open; the contract
  // under test is the CLI wrapping: exit 1 and the "follow: " prefix. The
  // mid-run failure catch branch in bin/cli.mjs is not exercised here: a
  // read on a well-shaped table cannot be made to throw by schema surgery,
  // and no external simulation of a post-open port failure exists.
  const home = tempHome()
  try {
    seedRows(home)
    crippleEntriesTable(join(home, "turnstile.db"))
    const r = runCli(home, ["follow", "--cursor", "cli", "--once"])
    assert.equal(r.status, 1, `stdout: ${r.stdout}`)
    assert.match(r.stderr, /^follow: /)
    assert.match(r.stderr, /stamp and the tables disagree/)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("search reports an unusable journal database as exit 1 with the command prefix", () => {
  // Same shape-guard refusal, same wrapping, in both output modes: the
  // human stderr carries the command prefix and the JSON mode emits the
  // internal error envelope. The mid-run failure catch branch in
  // bin/cli.mjs is not exercised here: a read on a well-shaped table
  // cannot be made to throw by schema surgery, and no external simulation
  // of a post-open port failure exists.
  const home = tempHome()
  try {
    seedRows(home)
    crippleEntriesTable(join(home, "turnstile.db"))
    const text = runCli(home, ["search", "dispatch"])
    assert.equal(text.status, 1, `stdout: ${text.stdout}`)
    assert.match(text.stderr, /^search: /)
    const json = runCli(home, ["search", "dispatch", "--json"])
    assert.equal(json.status, 1)
    const envelope = JSON.parse(json.stdout) as {
      error: { code: string; message: string }
    }
    assert.equal(envelope.error.code, "internal")
    assert.match(envelope.error.message, /stamp and the tables disagree/)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("follow without --cursor and --json without --once are usage rejections", () => {
  const home = tempHome()
  try {
    const missing = runCli(home, ["follow", "--once"])
    assert.equal(missing.status, 2)
    assert.match(missing.stderr, /--cursor <name> is required/)
    const jsonStreaming = runCli(home, ["follow", "--cursor", "cli", "--json"])
    assert.equal(jsonStreaming.status, 2)
    const envelope = JSON.parse(jsonStreaming.stdout) as {
      error: { code: string; message: string }
    }
    assert.equal(envelope.error.code, "usage")
    assert.match(envelope.error.message, /--json requires --once/)
    assert.equal(
      fs.existsSync(join(home, "turnstile.db")),
      false,
      "no database is created on a usage error",
    )
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("follow rejects an unknown flag with the usage note (exit 2)", () => {
  const home = tempHome()
  try {
    const r = runCli(home, ["follow", "--bogus"])
    assert.equal(r.status, 2)
    assert.match(r.stderr, /unknown argument/)
    // A parse error reports through the requested JSON mode: the usage
    // envelope, not the text note.
    const json = runCli(home, ["follow", "--json", "--bogus"])
    assert.equal(json.status, 2)
    const envelope = JSON.parse(json.stdout) as { error: { code: string; message: string } }
    assert.equal(envelope.error.code, "usage")
    assert.match(envelope.error.message, /unknown argument/)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("search matches the query and prints one line per hit", () => {
  const home = tempHome()
  try {
    seedRows(home)
    const r = runCli(home, ["search", "dispatch"])
    assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    const lines = r.stdout.trim().split("\n")
    assert.equal(lines.length, 3)
    assert.match(lines[0]!, /^\[opencode\/shared#1\] /)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("search applies the --harness/--type/--since/--until filters", () => {
  const home = tempHome()
  try {
    seedRows(home)
    const harness = runCli(home, ["search", "dispatch", "--harness", "claude-code", "--json"])
    assert.equal(harness.status, 0)
    assert.deepEqual(
      (
        JSON.parse(harness.stdout) as { data: { rows: Array<Record<string, unknown>> } }
      ).data.rows.map((row) => row.harness),
      ["claude-code"],
    )
    const type = runCli(home, ["search", "dispatch", "--type", "gate", "--json"])
    assert.equal(type.status, 0)
    assert.deepEqual(
      (JSON.parse(type.stdout) as { data: { rows: unknown[] } }).data.rows,
      [],
      "no gate rows exist",
    )
    const since = runCli(home, [
      "search",
      "dispatch",
      "--since",
      "2026-01-01T00:00:01.000Z",
      "--json",
    ])
    assert.equal(since.status, 0)
    assert.deepEqual(
      (
        JSON.parse(since.stdout) as { data: { rows: Array<Record<string, unknown>> } }
      ).data.rows.map((row) => (row.payload as Record<string, unknown>).n),
      [1, 2],
    )
    const until = runCli(home, [
      "search",
      "dispatch",
      "--until",
      "2026-01-01T00:00:00.000Z",
      "--json",
    ])
    assert.equal(until.status, 0)
    assert.deepEqual(
      (
        JSON.parse(until.stdout) as { data: { rows: Array<Record<string, unknown>> } }
      ).data.rows.map((row) => (row.payload as Record<string, unknown>).n),
      [0],
    )
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("search --json prints the envelope with the mode and the source keys", () => {
  const home = tempHome()
  try {
    seedRows(home)
    const r = runCli(home, ["search", "dispatch", "--json"])
    assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    const envelope = JSON.parse(r.stdout) as {
      schema: number
      command: string
      data: {
        query: string
        mode: string
        rows: Array<Record<string, unknown>>
      }
    }
    assert.equal(envelope.command, "search")
    assert.equal(envelope.data.query, "dispatch")
    assert.equal(envelope.data.mode, "full-text")
    assert.equal(envelope.data.rows.length, 3)
    const row = envelope.data.rows[0]!
    assert.equal(row.harness, "opencode")
    assert.equal(row.family, "shared")
    assert.equal(row.seq, 1)
    assert.equal(row.type, "dispatch")
    assert.deepEqual(row.payload, { type: "dispatch", n: 0, ts: "2026-01-01T00:00:00.000Z" })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("search without a query is a usage rejection", () => {
  const home = tempHome()
  try {
    const r = runCli(home, ["search"])
    assert.equal(r.status, 2)
    assert.match(r.stderr, /a query is required/)
    assert.equal(fs.existsSync(join(home, "turnstile.db")), false)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
