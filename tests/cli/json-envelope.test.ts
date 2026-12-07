/**
 * @fileoverview Contract tests for the shared `--json` output envelope
 * (scripts/envelope.mjs) across all eight read-only CLI subcommands, driven
 * by spawning the scripts the same way bin/cli.mjs does. It covers:
 *
 *  - every command's `--json` stdout parses as exactly one envelope document
 *    `{ schema, generatedAt, command, data }`;
 *  - an empty journal still emits an envelope (ps) instead of prose;
 *  - a `--json` runtime error emits `{ error: { code, message } }` on stdout
 *    with a nonzero exit;
 *  - human default output carries no envelope keys (byte-shape unchanged);
 *  - no epoch-ms timestamps anywhere in `status` or `ps` `--json` (tree walk);
 *  - a `--json` runtime error outside the usage path emits the `internal`
 *    error envelope with exit 1, while the human path keeps its crash
 *    behavior (no stdout document).
 *
 * All fixtures live in a temp dir under the OS temp dir, never the real
 * metrics directory, and the scripts are read-only.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const script = (name: string) => join(repoRoot, "scripts", `${name}.mjs`)

const COMMANDS = ["status", "stats", "log", "ps", "prov", "prov-views", "review", "evidence"]

/** A journaled entry; fields are deliberately loose (typed `any`). */
type Entry = Record<string, any>

/** Creates a fresh temp metrics dir, returned so the test can remove it. */
function metricsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "turnstile-envelope-test-"))
  mkdirSync(join(dir, "opencode"), { recursive: true })
  return dir
}

/**
 * Runs one subcommand script against a temp metrics dir.
 * @param name The script name (for example "ps").
 * @param dir The temp metrics directory.
 * @param args Arguments after the subcommand.
 * @returns The spawn result with stdout coerced to string.
 */
function run(name: string, dir: string, args: string[] = []) {
  return spawnSync(process.execPath, [script(name), ...args], {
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

/** Writes a minimal shared journal with one dispatch row and one prov row. */
function seedJournal(dir: string): void {
  writeJournal(dir, "turnstile.jsonl", [
    {
      ts: "2026-01-01T10:00:00Z",
      type: "dispatch",
      sessionID: "ses1",
      agent: "executor",
      description: "d",
    },
    {
      ts: "2026-01-01T10:00:01Z",
      type: "prov:stated",
      sessionID: "ses1",
      prompt: "do the thing",
    },
  ])
}

/** Writes a journal file from JSONL lines. */
function writeJournal(dir: string, file: string, lines: Entry[]): void {
  writeFileSync(join(dir, "opencode", file), lines.map((l) => JSON.stringify(l)).join("\n") + "\n")
}

/**
 * Walks a JSON tree and collects any epoch-ms-shaped number (an integer
 * larger than a plausible 2001 epoch second count).
 * @param node The current tree node.
 * @param hits The accumulator array.
 * @returns The collected epoch-ms values.
 */
function findEpochMs(node: unknown, hits: number[] = []): number[] {
  if (typeof node === "number" && Number.isInteger(node) && node > 1_000_000_000_000) {
    hits.push(node)
  } else if (Array.isArray(node)) {
    for (const v of node) findEpochMs(v, hits)
  } else if (node !== null && typeof node === "object") {
    for (const v of Object.values(node as Record<string, unknown>)) findEpochMs(v, hits)
  }
  return hits
}

test("every read-only command --json parses as exactly one envelope document", () => {
  const dir = metricsDir()
  try {
    seedJournal(dir)
    for (const cmd of COMMANDS) {
      const args = cmd === "evidence" ? ["--format", "json"] : ["--json"]
      const r = run(cmd, dir, args)
      assert.equal(code(r), 0, `${cmd} exits 0 (stderr: ${r.stderr})`)
      const doc = JSON.parse(r.stdout)
      assert.equal(doc.schema, 1, `${cmd} schema`)
      assert.match(doc.generatedAt, /^\d{4}-\d{2}-\d{2}T/, `${cmd} generatedAt`)
      assert.equal(doc.command, cmd, `${cmd} command name`)
      assert.equal(typeof doc.data, "object", `${cmd} data is an object`)
      assert.equal("error" in doc, false, `${cmd} success carries no error key`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an empty journal still emits an envelope (ps)", () => {
  const dir = metricsDir()
  try {
    const r = run("ps", dir, ["--json"])
    assert.equal(code(r), 0)
    const doc = JSON.parse(r.stdout)
    assert.equal(doc.schema, 1)
    assert.equal(doc.command, "ps")
    assert.deepEqual(doc.data, { sessionID: "", children: [], waitingOn: null, gate: null })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a --json usage error emits the error envelope and exits 2", () => {
  const dir = metricsDir()
  try {
    seedJournal(dir)
    const r = run("stats", dir, ["--wat", "--json"])
    assert.equal(code(r), 2)
    const doc = JSON.parse(r.stdout)
    assert.equal(doc.schema, 1)
    assert.equal(doc.command, "stats")
    assert.equal(doc.error.code, "usage")
    assert.match(doc.error.message, /unknown argument/)
    assert.equal(doc.data, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("human default output carries no envelope keys", () => {
  const dir = metricsDir()
  try {
    seedJournal(dir)
    // evidence's default format is json, so its human (prose) path is the
    // explicit markdown run; every other command's default output is prose.
    const cases: [string, string[]][] = COMMANDS.map((cmd) => [
      cmd,
      cmd === "evidence" ? ["--format", "markdown"] : [],
    ])
    for (const [cmd, args] of cases) {
      const r = run(cmd, dir, args)
      assert.equal(code(r), 0, `${cmd} exits 0 (stderr: ${r.stderr})`)
      assert.ok(r.stdout.length > 0, `${cmd} human output is non-empty`)
      assert.doesNotMatch(r.stdout, /"schema"/, `${cmd} human output has no schema key`)
      assert.doesNotMatch(r.stdout, /"generatedAt"/, `${cmd} human output has no generatedAt`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("no epoch-ms timestamps anywhere in status or ps --json (tree walk)", () => {
  const dir = metricsDir()
  try {
    seedJournal(dir)
    for (const cmd of ["status", "ps"]) {
      const args = cmd === "status" ? ["--json", "--check-updates"] : ["--json"]
      const r = run(cmd, dir, args)
      assert.equal(code(r), 0, `stderr: ${r.stderr}`)
      const doc = JSON.parse(r.stdout)
      assert.deepEqual(findEpochMs(doc), [], `${cmd}: every timestamp is ISO-8601, not epoch-ms`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a --json runtime error emits the internal envelope and exits 1", () => {
  const dir = metricsDir()
  try {
    // A directory where the shared journal file belongs makes the stats
    // fold throw (readFileSync on a directory), exercising the top-level
    // runtime guard the usage and journal-read handlers do not cover.
    mkdirSync(join(dir, "opencode", "turnstile.jsonl"), { recursive: true })
    const r = run("stats", dir, ["--json"])
    assert.equal(code(r), 1)
    const doc = JSON.parse(r.stdout)
    assert.equal(doc.schema, 1)
    assert.equal(doc.command, "stats")
    assert.equal(doc.error.code, "internal")
    assert.equal(typeof doc.error.message, "string")
    assert.equal(doc.data, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a human-mode runtime error keeps the crash behavior (no stdout envelope)", () => {
  const dir = metricsDir()
  try {
    mkdirSync(join(dir, "opencode", "turnstile.jsonl"), { recursive: true })
    const r = run("stats", dir, [])
    assert.equal(code(r), 1)
    assert.equal(r.stdout, "")
    assert.match(r.stderr, /Error/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
