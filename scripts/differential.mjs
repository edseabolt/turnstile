#!/usr/bin/env node
/**
 * Differential characterization harness (#265), sqlite-only: drives HEAD's
 * `src/` through identical inputs and records the outputs (mode=self), so a
 * behavior snapshot is produced by a command, not by eye. The former
 * `--ref` cross-worktree comparison predates the SQLite journal (one
 * database per home, no per-tree files to point a ref worktree at) and is
 * dropped; cross-tree equivalence returns at the first ref-repoint after
 * the migration lands.
 *
 * Execution rule per scenario: pure-function scenarios (`config`, `markers`)
 * run in-process. Stateful scenarios (`replay`, `dispatch`, `journal`,
 * `prov`, `envelope`, `token-usage`: journalers, ledgers, host hooks) run
 * one subprocess via
 * `node --experimental-strip-types scripts/differential/driver-<name>.mjs <tree>`.
 *
 * CLI: `node scripts/differential.mjs [--scenario <name|all>]`
 * Summary marker: `DIFFERENTIAL: mode=self PASS scenarios=<n> cells=<n> …` /
 * `DIFFERENTIAL: mode=self FAIL …`. Exit 0 only when no scenario failed.
 */

import { spawnSync } from "node:child_process"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const DRIVERS_DIR = path.join(REPO_ROOT, "scripts", "differential")
const SCENARIO_NAMES = [
  "config",
  "markers",
  "replay",
  "dispatch",
  "journal",
  "prov",
  "envelope",
  "token-usage",
]
/** Scenarios driven in-process (pure functions only); the rest subprocess. */
const INPROCESS_SCENARIOS = new Set(["config", "markers"])

/**
 * Parses the harness CLI arguments.
 * @param {string[]} argv Raw `process.argv` tail.
 * @returns {{scenario: string}} Parsed options.
 */
function parseArgs(argv) {
  const opts = { scenario: "all" }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--scenario") opts.scenario = argv[++i] ?? fail("missing value for --scenario")
    else fail(`unknown argument: ${arg}`)
  }
  if (!SCENARIO_NAMES.includes(opts.scenario) && opts.scenario !== "all") {
    fail(`unknown scenario "${opts.scenario}" (choose: ${SCENARIO_NAMES.join(", ")}, all)`)
  }
  return opts
}

/**
 * Prints an error and exits nonzero.
 * @param {string} message The failure reason.
 * @returns {never} Never returns.
 */
function fail(message) {
  console.error(`differential: ${message}`)
  process.exit(1)
}

/**
 * Runs a driver in-process against one tree root.
 * @param {string} name The scenario name (driver module `driver-<name>.mjs`).
 * @param {string} treeRoot The tree root to bind the driver's imports to.
 * @returns {Promise<{ok: boolean, cells?: Object, code?: string, message?: string, module?: string}>}
 *     The driver result.
 */
async function runDriver(name, treeRoot) {
  const driver = await import(pathToFileURL(path.join(DRIVERS_DIR, `driver-${name}.mjs`)).href)
  return driver.scenario(treeRoot)
}

/**
 * Runs a driver as a subprocess against one tree root (fresh import state).
 * @param {string} name The scenario name.
 * @param {string} treeRoot The tree root passed as argv[2].
 * @returns {{ok: boolean, cells?: Object, code?: string, message?: string, module?: string}}
 *     The parsed driver result, or an error-shaped result on a crash.
 */
function runDriverSubprocess(name, treeRoot) {
  const driverPath = path.join(DRIVERS_DIR, `driver-${name}.mjs`)
  const res = spawnSync(process.execPath, ["--experimental-strip-types", driverPath, treeRoot], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 120_000,
  })
  if (res.status !== 0 || res.stdout === null) {
    return {
      ok: false,
      code: "DRIVER_CRASH",
      message: `exit=${res.status} stderr=${String(res.stderr ?? "").slice(-800)}`,
    }
  }
  try {
    return JSON.parse(res.stdout)
  } catch {
    return {
      ok: false,
      code: "DRIVER_CRASH",
      message: `unparseable stdout: ${String(res.stdout).slice(-400)}`,
    }
  }
}

/**
 * Runs one scenario's driver against a tree root, choosing the execution mode.
 * @param {string} name The scenario name.
 * @param {string} treeRoot The tree root.
 * @returns {Promise<{ok: boolean, cells?: Object, code?: string, message?: string, module?: string}>}
 *     The driver result.
 */
async function runScenarioSide(name, treeRoot) {
  if (INPROCESS_SCENARIOS.has(name)) return runDriver(name, treeRoot)
  return runDriverSubprocess(name, treeRoot)
}

/**
 * Runs one scenario's driver against HEAD, choosing the execution mode.
 * @param {string} name The scenario name.
 * @returns {Promise<{name: string, status: string, cells: number, note: string, cellMap: Object}>}
 *     The scenario report: `pass` on a driver result, `fail` on a driver
 *     error (a crash or an unparseable result).
 */
async function runScenario(name) {
  const res = await runScenarioSide(name, REPO_ROOT)
  if (res.ok === true) {
    return {
      name,
      status: "pass",
      cells: Object.keys(res.cells ?? {}).length,
      note: "",
      cellMap: res.cells ?? {},
    }
  }
  return {
    name,
    status: "fail",
    cells: 0,
    note: `driver error (${res.code}): ${String(res.message).slice(0, 400)}`,
    cellMap: {},
  }
}

/**
 * Prints one scenario's report block.
 * @param {{name: string, status: string, cells: number, note: string}} report
 *     The scenario report.
 */
function printScenario(report) {
  console.log(`\n## ${report.name}: ${report.status.toUpperCase()} (cells=${report.cells})`)
  if (report.note) console.log(`note: ${report.note}`)
}

/**
 * Harness entry point: parse, run the scenarios against HEAD, report.
 */
async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const names = opts.scenario === "all" ? SCENARIO_NAMES : [opts.scenario]
  console.log(`differential: mode=self (HEAD, ${REPO_ROOT})`)
  const reports = []
  for (const name of names) {
    const report = await runScenario(name)
    reports.push(report)
    printScenario(report)
  }
  printSummary(reports)
}

/**
 * Prints the machine-parseable summary line and exits with the run's status.
 * @param {Array<{name: string, status: string, cells: number}>} reports All
 *     scenario reports.
 */
function printSummary(reports) {
  const cells = reports.reduce((n, r) => n + r.cells, 0)
  const failed = reports.filter((r) => r.status === "fail")
  if (failed.length === 0) {
    console.log(`DIFFERENTIAL: mode=self PASS scenarios=${reports.length} cells=${cells}`)
    process.exit(0)
  }
  const detail = failed.map((r) => r.name).join(",")
  console.log(
    `DIFFERENTIAL: mode=self FAIL scenarios=${reports.length} cells=${cells}` +
      ` failed=${failed.length} [${detail}]`,
  )
  process.exit(1)
}

main().catch((e) => fail(String(e)))
