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
 *  - no epoch-ms timestamps anywhere in `status --json` (tree walk).
 *
 * All fixtures live in a temp dir under the OS temp dir, never the real
 * metrics directory, and the scripts are read-only.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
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
  return mkdtempSync(join(tmpdir(), "turnstile-envelope-test-"))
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
    env: { ...process.env, TURNSTILE_METRICS_DIR: dir },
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

/** Writes a minimal shared journal with one dispatch row. */
function seedJournal(dir: string): void {
  writeJournal(dir, "turnstile.jsonl", [
    {
      ts: "2026-01-01T10:00:00Z",
      type: "dispatch",
      sessionID: "ses1",
      agent: "executor",
      description: "d",
    },
  ])
}

/** Writes a journal file from JSONL lines. */
function writeJournal(dir: string, file: string, lines: Entry[]): void {
  writeFileSync(join(dir, file), lines.map((l) => JSON.stringify(l)).join("\n") + "\n")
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
    for (const cmd of ["stats", "ps", "log"]) {
      const r = run(cmd, dir, [])
      assert.equal(code(r), 0, `${cmd} exits 0`)
      assert.doesNotMatch(r.stdout, /"schema"/, `${cmd} human output has no schema key`)
      assert.doesNotMatch(r.stdout, /"generatedAt"/, `${cmd} human output has no generatedAt`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("no epoch-ms timestamps anywhere in status --json (tree walk)", () => {
  const dir = metricsDir()
  try {
    seedJournal(dir)
    const r = run("status", dir, ["--json", "--check-updates"])
    assert.equal(code(r), 0, `stderr: ${r.stderr}`)
    const doc = JSON.parse(r.stdout)
    assert.deepEqual(findEpochMs(doc), [], "every timestamp is ISO-8601, not epoch-ms")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
