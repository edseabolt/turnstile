#!/usr/bin/env node
/**
 * Live Claude Code probe suite: drives the real shim CLI (`claude-code/bin/
 * turnstile-hook.ts`) as a subprocess, the way the Claude Code host invokes
 * it, and asserts the observable enforcement contract against the payload
 * shapes measured on the pinned CLI minor line (2.1). The suite is
 * model-independent: enforcement machinery is asserted, never model content.
 *
 * Contracts:
 * - Version pin: before any probe runs, the installed `claude` CLI version
 *   is resolved and must sit on the pinned minor line; the pinned payload
 *   shapes are only meaningful against the CLI line they were measured on.
 *   Patch releases within the line are accepted (Claude Code ships patches
 *   frequently and they do not change hook payload shapes); a minor or major
 *   drift fails the run (a drift guard, not a waiver).
 * - Skip-when-unavailable: when the `claude` CLI is absent the whole suite
 *   reports `PROBE: SKIPPED` and exits 0, so local runs and CI jobs without
 *   the CLI stay green. CI attempts the probe first and treats the skip as
 *   the expected no-CLI outcome.
 * - `--dry-run` discovers the suite and exercises the skip path without
 *   spawning anything: it prints the probe list and exits 0.
 *
 * CLI: `node --experimental-strip-types scripts/probe/run.mjs [--dry-run]`
 * Summary markers: `PROBE: PASS probes=<n>`, `PROBE: FAIL probes=<n>
 * failed=<k>`, `PROBE: SKIPPED reason=…`. Exit 0 on pass or skip.
 */

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const SHIM_ENTRY = path.join(REPO_ROOT, "claude-code", "bin", "turnstile-hook.ts")

/** The Claude Code CLI minor line whose measured payload shapes the probes assert. */
export const PINNED_CLI_LINE = "2.1"

/**
 * Parses the runner's CLI arguments.
 * @param {string[]} argv Raw `process.argv` tail.
 * @returns {{dryRun: boolean}} Parsed options.
 */
export function parseArgs(argv) {
  const opts = { dryRun: false }
  for (const arg of argv) {
    if (arg === "--dry-run") opts.dryRun = true
    else fail(`unknown argument: ${arg}`)
  }
  return opts
}

/** Prints a usage error to stderr and exits 2. @param {string} message The error. */
function fail(message) {
  console.error(`probe: ${message}`)
  process.exit(2)
}

/**
 * Extracts the semantic version from `claude --version` output (shapes like
 * `2.1.334 (Claude Code)`).
 * @param {string} output The CLI's version output.
 * @returns {string} The first `x.y.z` token, or "" when none is present.
 */
export function cliVersionOf(output) {
  const match = /\d+\.\d+\.\d+/.exec(output)
  return match === null ? "" : match[0]
}

/**
 * Decides whether resolved CLI output sits on the pinned minor line.
 * @param {string} output The CLI's version output.
 * @returns {boolean} Whether the version starts with the pinned line.
 */
export function versionMatches(output) {
  return cliVersionOf(output).startsWith(`${PINNED_CLI_LINE}.`)
}

/**
 * Resolves the installed `claude` CLI and its version.
 * @param {typeof spawnSync} spawn The spawn function (injected for tests).
 * @returns {{available: boolean, version: string}} Resolution result; the
 *   version is the raw CLI output when available, "" otherwise.
 */
export function resolveClaudeCli(spawn = spawnSync) {
  const res = spawn("claude", ["--version"], { encoding: "utf8" })
  if (res.error !== undefined || res.status !== 0) return { available: false, version: "" }
  return { available: true, version: String(res.stdout ?? "") }
}

/**
 * Spawns the real shim CLI with the given stdin text under a scratch HOME
 * (so telemetry and state land in the scratch dir, never the user's).
 * `TURNSTILE_*` variables and `NODE_OPTIONS` are stripped from the child
 * environment so the invoking shell cannot leak configuration in.
 * @param {string} stdinText The payload text piped to the shim's stdin.
 * @param {string} scratchDir The scratch directory used as HOME/USERPROFILE.
 * @param {string} [entry] The shim entry path (defaults to the repo's).
 * @param {{projectDir?: string, timeoutMs?: number}} [opts] Overrides: the
 *   project dir the shim scopes its plan store under (defaults to the
 *   scratch dir), and a spawn timeout whose expiry SIGKILLs the child
 *   (crash-injection for the replay probe; default no timeout).
 * @returns {{code: number, stdout: string, stderr: string, killed: boolean}} Spawn result.
 */
export function runShim(stdinText, scratchDir, entry = SHIM_ENTRY, opts = {}) {
  // Strip the invoking shell's turnstile configuration and Node runtime
  // overrides so the child sees only the scratch-HOME isolation, the same
  // way the Claude Code host would invoke the shim. XDG_DATA_HOME is
  // stripped too: the test runner shares one process across suites, so an
  // earlier suite's sandboxed XDG base must not redirect the child's data
  // directory away from the scratch HOME.
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("TURNSTILE_") && key !== "NODE_OPTIONS" && key !== "XDG_DATA_HOME")
      env[key] = value
  }
  env.HOME = scratchDir
  env.USERPROFILE = scratchDir
  // Pin the project dir so the plan gate scans the probe's own plan scope,
  // never the invoking repo's.
  env.CLAUDE_PROJECT_DIR = opts.projectDir ?? scratchDir
  const res = spawnSync(process.execPath, ["--experimental-strip-types", entry], {
    input: stdinText,
    encoding: "utf8",
    timeout: opts.timeoutMs,
    killSignal: "SIGKILL",
    env,
  })
  return {
    code: res.status ?? -1,
    stdout: String(res.stdout ?? ""),
    stderr: String(res.stderr ?? ""),
    killed: res.signal === "SIGKILL",
  }
}

/** The pinned PreToolUse payload: a pipeline dispatch of the Task tool. */
const PRE_TOOL_USE_PAYLOAD = JSON.stringify({
  hook_event_name: "PreToolUse",
  session_id: "probe-session",
  transcript_path: "/tmp/probe-transcript.jsonl",
  tool_name: "Task",
  tool_input: { subagent_type: "executor", prompt: "probe dispatch" },
})

/** The pinned stop payload naming an agent type no pipeline run configures. */
const UNMATCHED_STOP_PAYLOAD = JSON.stringify({
  hook_event_name: "Stop",
  session_id: "probe-session",
  agent_type: "nobody",
})

/** The pinned child-result payload: the plan-reviewer approving the plan. */
const CHILD_VERDICT_PAYLOAD = JSON.stringify({
  hook_event_name: "SubagentStop",
  session_id: "probe-session",
  agent_type: "plan-reviewer",
  tool_response: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
})

/**
 * Reads the scratch journal database's telemetry rows (the claude-code
 * harness's shared family, where the shim journals its telemetry).
 * @param {string} scratchDir The scratch directory used as HOME.
 * @returns {Array<object>} The parsed telemetry rows (empty when absent).
 */
function telemetryRows(scratchDir) {
  const file = path.join(scratchDir, ".turnstile", "turnstile.db")
  if (!fs.existsSync(file)) return []
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const rows = db
      .prepare(
        "SELECT payload FROM entries WHERE harness = 'claude-code' AND family = 'shared' ORDER BY id",
      )
      .all()
    return rows.map((row) => JSON.parse(row.payload))
  } finally {
    db.close()
  }
}

/**
 * Probe: a matched PreToolUse dispatch allows with exit 0 and the verdict
 * JSON on stdout (the allow path of the CC contract).
 * @param {{scratchDir: string}} ctx The probe context.
 * @returns {{ok: boolean, detail: string}} Outcome.
 */
function probeAllowExitZero(ctx) {
  const res = runShim(PRE_TOOL_USE_PAYLOAD, ctx.scratchDir)
  const ok = res.code === 0 && res.stdout.trim() === JSON.stringify({ action: "allow" })
  return { ok, detail: `exit=${res.code} stdout=${res.stdout.trim()}` }
}

/**
 * Probe: an unmatched `agent_type` fails open with exit 0 and journals the
 * `unmatched-agent-type` telemetry row (the short-circuit contract).
 * @param {{scratchDir: string}} ctx The probe context.
 * @returns {{ok: boolean, detail: string}} Outcome.
 */
function probeUnmatchedAgentType(ctx) {
  const res = runShim(UNMATCHED_STOP_PAYLOAD, ctx.scratchDir)
  const rows = telemetryRows(ctx.scratchDir).filter(
    (row) => row.type === "unmatched-agent-type" && row.agentType === "nobody",
  )
  const ok =
    res.code === 0 && res.stdout.trim() === JSON.stringify({ action: "allow" }) && rows.length >= 1
  return { ok, detail: `exit=${res.code} rows=${JSON.stringify(rows)}` }
}

/**
 * Probe: unparseable stdin fails open with exit 0 and an allow verdict (the
 * fail-open tail at the CLI boundary).
 * @param {{scratchDir: string}} ctx The probe context.
 * @returns {{ok: boolean, detail: string}} Outcome.
 */
function probeMalformedFailOpen(ctx) {
  const res = runShim("this is not json", ctx.scratchDir)
  const ok = res.code === 0 && res.stdout.trim() === JSON.stringify({ action: "allow" })
  return { ok, detail: `exit=${res.code} stdout=${res.stdout.trim()}` }
}

/**
 * Writes the block-path driver: a script that runs the real CLI body with a
 * deps stub whose telemetry sink throws the deliberate block error, the same
 * mechanism the profile gates use to surface a block.
 * @param {string} scratchDir The scratch directory to write the driver into.
 * @returns {string} The driver's path.
 */
function writeBlockDriver(scratchDir) {
  const driver = path.join(scratchDir, "block-driver.mjs")
  const body = `
import { runCliLive } from ${JSON.stringify(pathToFileURL(SHIM_ENTRY).href)}
import { BlockError } from ${JSON.stringify(
    pathToFileURL(path.join(REPO_ROOT, "src", "gates", "gates.ts")).href,
  )}
const block = new BlockError("BLOCKED by turnstile: probe block", "plan-gate")
const deps = { journalTelemetry() { throw block } }
process.exitCode = await runCliLive(undefined, deps)
`
  fs.writeFileSync(driver, body)
  return driver
}

/**
 * Probe: a deliberate block reaches the child at exit 2 with the blocking
 * JSON (`decision`/`reason`) on stdout and the same reason on stderr, the
 * channel the CC host surfaces for exit 2.
 * @param {{scratchDir: string}} ctx The probe context.
 * @returns {{ok: boolean, detail: string}} Outcome.
 */
function probeBlockReasonExitTwo(ctx) {
  const driver = writeBlockDriver(ctx.scratchDir)
  // The unmatched-agent short-circuit is the payload path that reaches the
  // telemetry sink, so it is the path whose deliberate block propagates.
  const res = runShim(UNMATCHED_STOP_PAYLOAD, ctx.scratchDir, driver)
  const reason = "BLOCKED by turnstile: probe block"
  let verdict = {}
  try {
    verdict = JSON.parse(res.stdout)
  } catch {
    // Left empty: the assertion below reports the unparseable stdout.
  }
  const ok =
    res.code === 2 &&
    verdict.decision === "block" &&
    verdict.reason === reason &&
    // Containment, not equality: Node's type-stripping warning can share
    // stderr with the reason, so only the reason itself is asserted.
    res.stderr.includes(reason)
  return { ok, detail: `exit=${res.code} stdout=${res.stdout.trim()} stderr=${res.stderr.trim()}` }
}

/**
 * Seeds one draft plan row into the scratch home's journal database, the
 * store the shim's plan gate reads. The shim's first invocation creates the
 * database (schema included), so an absent file is bootstrapped with one
 * throwaway shim run before the insert.
 * @param {{scratchDir: string}} ctx The probe context.
 * @param {string} projectDir The project directory the plan scope keys under.
 * @param {string} name The plan name.
 * @param {string} text The plan text.
 */
function seedDraftPlanRow(ctx, projectDir, name, text) {
  const dbPath = path.join(ctx.scratchDir, ".turnstile", "turnstile.db")
  if (!fs.existsSync(dbPath))
    runShim(UNMATCHED_STOP_PAYLOAD, ctx.scratchDir, SHIM_ENTRY, { projectDir })
  const db = new DatabaseSync(dbPath)
  try {
    const scope = createHash("sha256")
      .update(fs.realpathSync(projectDir))
      .digest("hex")
      .slice(0, 16)
    const key = createHash("sha256").update(text, "utf8").digest("hex")
    const now = new Date().toISOString()
    db.prepare(
      "INSERT OR REPLACE INTO approvals (harness, project, key, name, scheme, updated_at, created_at, plan) VALUES (?, ?, ?, ?, 'draft', ?, ?, ?)",
    ).run("claude-code", scope, key, name, now, now, text)
  } finally {
    db.close()
  }
}

/**
 * Probe: gate state survives a SIGKILL. In a scratch project whose plan row
 * carries a Decomposition block, a Task dispatch blocks; the plan-reviewer's
 * child result earns the approval; a shim is SIGKILLed mid-flight; and a
 * fresh shim invocation replays the persisted verdict row and allows the
 * same dispatch that blocked before.
 * @param {{scratchDir: string}} ctx The probe context.
 * @returns {{ok: boolean, detail: string}} Outcome.
 */
function probeSigkillReplay(ctx) {
  const projectDir = path.join(ctx.scratchDir, "proj")
  fs.mkdirSync(projectDir, { recursive: true })
  seedDraftPlanRow(ctx, projectDir, "plan-a.md", "## Decomposition\n")
  const run = (stdinText, opts = {}) =>
    runShim(stdinText, ctx.scratchDir, SHIM_ENTRY, { projectDir, ...opts })
  // 1. The dispatch blocks while the decomposed plan lacks approval.
  const blocked = run(PRE_TOOL_USE_PAYLOAD)
  // 2. The plan-reviewer's child result earns the approval verdict credit.
  const approved = run(CHILD_VERDICT_PAYLOAD)
  // 3. A shim is SIGKILLed mid-flight (crash injection; its outcome is
  //    irrelevant, the persisted sink is what the next invocation reads).
  run(UNMATCHED_STOP_PAYLOAD, { timeoutMs: 50 })
  // 4. A fresh invocation replays the approval and allows the dispatch.
  const allowed = run(PRE_TOOL_USE_PAYLOAD)
  const ok =
    blocked.code === 2 &&
    blocked.stdout.includes("no plan approval") &&
    approved.code === 0 &&
    approved.stdout.trim() === JSON.stringify({ action: "allow" }) &&
    allowed.code === 0 &&
    allowed.stdout.trim() === JSON.stringify({ action: "allow" })
  return {
    ok,
    detail: `blocked=${blocked.code}/${blocked.stdout.trim()} approved=${approved.code} allowed=${allowed.code}/${allowed.stdout.trim()}`,
  }
}

/** The probe suite, in run order. */
export const PROBES = [
  {
    name: "allow-exit-zero",
    description: "matched PreToolUse dispatch allows with exit 0",
    run: probeAllowExitZero,
  },
  {
    name: "unmatched-agent-type",
    description: "unmatched agent_type fails open and journals the telemetry row",
    run: probeUnmatchedAgentType,
  },
  {
    name: "malformed-fail-open",
    description: "unparseable stdin fails open with exit 0",
    run: probeMalformedFailOpen,
  },
  {
    name: "block-reason-exit-two",
    description: "a deliberate block reaches the child at exit 2 (stdout JSON + stderr reason)",
    run: probeBlockReasonExitTwo,
  },
  {
    name: "sigkill-replay-allow",
    description: "gate state persisted before a SIGKILL restores in a fresh shim invocation",
    run: probeSigkillReplay,
  },
]

/**
 * Runs the suite live: version pin first, then every probe in a scratch dir.
 * @param {{dryRun: boolean}} opts Parsed options.
 * @param {typeof spawnSync} spawn The spawn function (injected for tests).
 * @returns {number} The process exit code.
 */
export function runProbeSuite(opts, spawn = spawnSync) {
  const cli = resolveClaudeCli(spawn)
  if (!cli.available) {
    console.log("PROBE: SKIPPED reason=claude-cli-unavailable")
    return 0
  }
  if (!versionMatches(cli.version)) {
    console.log(
      `PROBE: FAIL probes=0 failed=0 reason=version-pin-mismatch pinned=${PINNED_CLI_LINE}.x found=${cliVersionOf(cli.version) || "unparseable"}`,
    )
    return 1
  }
  return runProbesInScratch()
}

/**
 * Runs every probe against a fresh scratch HOME and reports the summary.
 * @returns {number} The process exit code (0 all pass, 1 any fail).
 */
function runProbesInScratch() {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-probe-"))
  try {
    const results = PROBES.map((probe) => {
      const outcome = probe.run({ scratchDir })
      console.log(`probe ${probe.name}: ${outcome.ok ? "ok" : `FAIL (${outcome.detail})`}`)
      return outcome.ok
    })
    const failed = results.filter((ok) => !ok).length
    console.log(
      failed === 0
        ? `PROBE: PASS probes=${PROBES.length}`
        : `PROBE: FAIL probes=${PROBES.length} failed=${failed}`,
    )
    return failed === 0 ? 0 : 1
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true })
  }
}

/**
 * Dry-run: discovers the suite and exercises the skip path without spawning
 * any probe process.
 * @returns {number} The process exit code (always 0).
 */
export function runDryRun() {
  console.log(`probe suite (pinned claude CLI line ${PINNED_CLI_LINE}.x):`)
  for (const probe of PROBES) console.log(`  - ${probe.name}: ${probe.description}`)
  console.log("skip contract: no claude CLI on PATH reports PROBE: SKIPPED and exits 0")
  console.log(`PROBE: PASS probes=${PROBES.length} mode=dry-run`)
  return 0
}

/**
 * The runner body: dispatches on the dry-run flag.
 * @param {string[]} argv Raw `process.argv` tail.
 * @param {typeof spawnSync} spawn The spawn function (injected for tests).
 * @returns {number} The process exit code.
 */
export function main(argv, spawn = spawnSync) {
  const opts = parseArgs(argv)
  return opts.dryRun ? runDryRun() : runProbeSuite(opts, spawn)
}

/**
 * Runs the CLI only when this module is the process entry point; importing
 * the module (as the tests do) is side-effect free.
 */
if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2))
}
