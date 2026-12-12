/**
 * @fileoverview Tests for the live Claude Code probe runner
 * (scripts/probe/run.mjs): argument parsing, the version pin, CLI
 * resolution (present and absent), suite discovery, and the end-to-end
 * dry-run and skip contracts. The probe suite itself is also run live here
 * against a scratch HOME, so the shim contract it asserts stays exercised.
 */

import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import {
  cliVersionOf,
  main,
  parseArgs,
  PROBES,
  resolveClaudeCli,
  runShim,
  versionMatches,
  // Tests import the pure exports and drive the CLI as a subprocess.
} from "../../scripts/probe/run.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const runnerEntry = path.join(repoRoot, "scripts", "probe", "run.mjs")

describe("argument parsing", () => {
  test("an empty argv tail defaults to the live run", () => {
    assert.deepEqual(parseArgs([]), { dryRun: false })
  })

  test("--dry-run selects the dry-run mode", () => {
    assert.deepEqual(parseArgs(["--dry-run"]), { dryRun: true })
  })

  test("an unknown argument exits 2 with a usage error", () => {
    const res = spawnSync(process.execPath, ["--experimental-strip-types", runnerEntry, "--nope"], {
      encoding: "utf8",
    })
    assert.equal(res.status, 2)
    assert.match(res.stderr, /probe: unknown argument: --nope/)
  })
})

describe("version pin", () => {
  test("the pinned version is extracted from plain and decorated output", () => {
    assert.equal(cliVersionOf("2.1.334"), "2.1.334")
    assert.equal(cliVersionOf("2.1.334 (Claude Code)"), "2.1.334")
  })

  test("output without a semantic version extracts as empty", () => {
    assert.equal(cliVersionOf("claude"), "")
    assert.equal(cliVersionOf(""), "")
  })

  test("the pin matches any patch on the pinned minor line", () => {
    assert.equal(versionMatches("2.1.334 (Claude Code)"), true)
    assert.equal(versionMatches("2.1.337 (Claude Code)"), true)
    assert.equal(versionMatches("2.2.0 (Claude Code)"), false)
    assert.equal(versionMatches("2.10.0 (Claude Code)"), false)
    assert.equal(versionMatches(""), false)
  })
})

describe("CLI resolution", () => {
  test("a CLI that exits 0 resolves as available with its version output", () => {
    const spawn = (() => ({
      error: undefined,
      status: 0,
      stdout: "2.1.334 (Claude Code)\n",
    })) as unknown as typeof spawnSync
    const cli = resolveClaudeCli(spawn)
    assert.equal(cli.available, true)
    assert.match(cli.version, /2\.1\.334/)
  })

  test("a missing CLI (spawn error) resolves as unavailable", () => {
    const spawn = (() => ({
      error: new Error("ENOENT"),
      status: null,
      stdout: "",
    })) as unknown as typeof spawnSync
    const cli = resolveClaudeCli(spawn)
    assert.equal(cli.available, false)
    assert.equal(cli.version, "")
  })

  test("a CLI that exits nonzero resolves as unavailable", () => {
    const spawn = (() => ({
      error: undefined,
      status: 1,
      stdout: "",
    })) as unknown as typeof spawnSync
    assert.equal(resolveClaudeCli(spawn).available, false)
  })
})

describe("suite discovery", () => {
  test("the suite covers the shim contract probes in run order", () => {
    assert.deepEqual(
      PROBES.map((probe: { name: string }) => probe.name),
      [
        "allow-exit-zero",
        "unmatched-agent-type",
        "malformed-fail-open",
        "block-reason-exit-two",
        "sigkill-replay-allow",
      ],
    )
    for (const probe of PROBES) {
      assert.equal(typeof probe.description, "string")
      assert.equal(typeof probe.run, "function")
    }
  })
})

describe("end-to-end modes", () => {
  test("--dry-run discovers the suite and exits 0 without spawning probes", () => {
    const res = spawnSync(
      process.execPath,
      ["--experimental-strip-types", runnerEntry, "--dry-run"],
      {
        encoding: "utf8",
      },
    )
    assert.equal(res.status, 0)
    assert.match(res.stdout, /PROBE: PASS probes=5 mode=dry-run/)
    for (const probe of PROBES) assert.match(res.stdout, new RegExp(`- ${probe.name}:`))
    assert.match(
      res.stdout,
      /skip contract: no claude CLI on PATH reports PROBE: SKIPPED and exits 0/,
    )
  })

  test("a run without the claude CLI on PATH skips green", () => {
    const emptyPath = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-probe-nocli-"))
    try {
      const res = spawnSync(process.execPath, ["--experimental-strip-types", runnerEntry], {
        encoding: "utf8",
        env: { ...process.env, PATH: emptyPath },
      })
      assert.equal(res.status, 0)
      assert.match(res.stdout, /PROBE: SKIPPED reason=claude-cli-unavailable/)
    } finally {
      fs.rmSync(emptyPath, { recursive: true, force: true })
    }
  })

  test("a version mismatch fails the run before any probe executes", () => {
    const spawn = (() => ({
      error: undefined,
      status: 0,
      stdout: "9.9.9 (Claude Code)\n",
    })) as unknown as typeof spawnSync
    const code = main([], spawn)
    assert.equal(code, 1)
  })
})

describe("live suite", () => {
  test("every probe passes against a real shim subprocess with a pinned CLI stub", () => {
    const spawn = (() => ({
      error: undefined,
      status: 0,
      stdout: "2.1.334 (Claude Code)\n",
    })) as unknown as typeof spawnSync
    const code = main([], spawn)
    assert.equal(code, 0)
  })

  test("the block probe asserts the stderr reason by containment", () => {
    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-probe-block-"))
    try {
      const blockProbe = PROBES.find(
        (probe: { name: string }) => probe.name === "block-reason-exit-two",
      )
      assert.ok(blockProbe, "expected a block-reason-exit-two probe")
      const outcome = blockProbe.run({ scratchDir })
      assert.equal(outcome.ok, true, outcome.detail)
    } finally {
      fs.rmSync(scratchDir, { recursive: true, force: true })
    }
  })

  test("runShim strips TURNSTILE_* variables and NODE_OPTIONS from the child env", () => {
    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-probe-env-"))
    const entry = path.join(scratchDir, "print-env.mjs")
    fs.writeFileSync(
      entry,
      `const env = {}; for (const [k, v] of Object.entries(process.env)) env[k] = v; console.log(JSON.stringify(env))`,
    )
    const hostile = { TURNSTILE_CC_STOP_CONTINUATION_CAP: "999", TURNSTILE_SHIM_BUDGET_MS: "1" }
    const saved = { ...process.env }
    Object.assign(process.env, hostile)
    process.env.NODE_OPTIONS = "--inspect"
    try {
      const res = runShim("", scratchDir, entry)
      assert.equal(res.code, 0, res.stderr)
      const childEnv = JSON.parse(res.stdout)
      for (const key of Object.keys(childEnv)) {
        assert.match(key, /^(?!TURNSTILE_)(?!NODE_OPTIONS$)/, `leaked env key: ${key}`)
      }
      assert.equal(childEnv.HOME, scratchDir)
      assert.equal(childEnv.USERPROFILE, scratchDir)
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in saved)) delete process.env[key]
      }
      Object.assign(process.env, saved)
      fs.rmSync(scratchDir, { recursive: true, force: true })
    }
  })
})
