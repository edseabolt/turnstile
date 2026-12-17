#!/usr/bin/env node
/**
 * Sandboxed e2e runner: drives the turnstile enforcement machinery inside a
 * container image with both harness CLIs at pinned (or explicitly
 * overridden) versions. Two tiers: `stub` (scripted model responses,
 * hermetic, on demand) and `real` (live model endpoint, release gate). The
 * suite asserts enforcement machinery only, never model content.
 *
 * Contracts:
 * - Version overrides: `--claude-version` / `--opencode-version` (env
 *   `E2E_CLAUDE_VERSION` / `E2E_OPENCODE_VERSION`; flag wins) install
 *   exactly the requested versions in a per-pair image tag. An override off
 *   the pinned Claude Code minor line tags the run `shapes=off`: only
 *   payload-shape assertions are dropped, enforcement assertions stay.
 * - Skip-when-unavailable: without a container runtime the runner prints
 *   `E2E: SKIPPED reason=no-container-runtime` and exits 0, so local runs
 *   without Docker stay green; the real tier without a model endpoint
 *   (`E2E_MODEL_ENDPOINT`) prints `E2E: SKIPPED reason=no-model-endpoint`
 *   and exits 0, the same contract the release job's secret-absent path
 *   exercises.
 * - `--dry-run` prints the runnable scenario list and one
 *   `E2E: DRY-RUN tier=… scenarios=<n> claude=<v> opencode=<v> [shapes=off]`
 *   line without spawning anything, and exits 0; it never prints a PASS
 *   marker.
 *
 * CLI: `node --experimental-strip-types scripts/e2e/run.mjs [--tier stub|real]
 * [--dry-run] [--scenario <name>] [--claude-version <v>] [--opencode-version <v>]`
 * Summary markers: `E2E: <tier> PASS scenarios=<n> claude=<v> opencode=<v>
 * [shapes=off]`, `E2E: <tier> FAIL … failed=<k>`, `E2E: SKIPPED reason=…`.
 * Exit 0 on pass or skip, 1 on fail, 2 on usage error.
 */

import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  E2E_DIR,
  buildImage,
  containerCliVersions,
  containerRuntime,
  imageTagFor,
  makeScratchHome,
  makeFakeProject,
  resolveModelTarget,
  resolveVersions,
  shapesOffFor,
  summaryDryRun,
  summaryFail,
  summaryPass,
  summarySkipped,
  versionDriftMessage,
} from "./lib.mjs"

/**
 * The scenario registry. Each entry names its scenario module, loaded only
 * when the module file exists; the list below shows the full planned suite,
 * and scenarios appear as runnable as their modules land.
 */
const SCENARIOS = [
  {
    name: "install",
    description: "clean clone, npm run init, npm run ci:installed in-container",
    module: "./scenario-install.mjs",
  },
  {
    name: "oc",
    description: "opencode pipeline: block, dormancy, verdict capture, replay",
    module: "./scenario-oc.mjs",
  },
  {
    name: "cc",
    description: "claude code: pre-approval block, allow-while-red, replay",
    module: "./scenario-cc.mjs",
  },
]

/**
 * Parses the runner's CLI arguments.
 * @param {string[]} argv Raw `process.argv` tail.
 * @returns {{tier: string, dryRun: boolean, scenario?: string,
 *   claudeVersion?: string, opencodeVersion?: string}} Parsed options.
 */
export function parseArgs(argv) {
  const opts = { tier: "stub", dryRun: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--dry-run") opts.dryRun = true
    else if (arg === "--tier") opts.tier = argv[++i] ?? fail("--tier needs a value")
    else if (arg === "--scenario") opts.scenario = argv[++i] ?? fail("--scenario needs a value")
    else if (arg === "--claude-version")
      opts.claudeVersion = argv[++i] ?? fail("--claude-version needs a value")
    else if (arg === "--opencode-version")
      opts.opencodeVersion = argv[++i] ?? fail("--opencode-version needs a value")
    else fail(`unknown argument: ${arg}`)
  }
  if (opts.tier !== "stub" && opts.tier !== "real") fail(`unknown tier: ${opts.tier}`)
  return opts
}

/** Prints a usage error to stderr and exits 2. @param {string} message The error. */
function fail(message) {
  console.error(`e2e: ${message}`)
  process.exit(2)
}

/**
 * Resolves the scenarios for a run: those whose module exists, narrowed to
 * `--scenario` when given.
 * @param {{scenario?: string}} opts Parsed options.
 * @returns {Array<{name: string, description: string, module: string}>} The
 *   runnable scenarios.
 */
function runnableScenarios(opts) {
  const registered = SCENARIOS.filter((s) => fs.existsSync(path.join(E2E_DIR, s.module)))
  if (opts.scenario === undefined) return registered
  const picked = registered.filter((s) => s.name === opts.scenario)
  if (picked.length === 0) fail(`unknown or unregistered scenario: ${opts.scenario}`)
  return picked
}

/**
 * Dry-run: prints the runnable scenario list and one `E2E: DRY-RUN` summary
 * line naming the resolved version pair, without spawning anything. Never a
 * PASS marker: a dry run proves nothing ran, so it must not emit a marker a
 * gate could read as a green run.
 * @param {{tier: string, scenario?: string}} opts Parsed options.
 * @param {{claude: string, opencode: string}} versions The resolved pair.
 * @param {boolean} shapesOff Whether the run would be tagged `shapes=off`.
 * @returns {number} The process exit code (always 0).
 */
function runDryRun(opts, versions, shapesOff) {
  const scenarios = runnableScenarios(opts)
  console.log(`e2e dry run (image ${imageTagFor(versions)}):`)
  for (const s of scenarios) console.log(`  - ${s.name}: ${s.description}`)
  console.log(summaryDryRun(opts.tier, scenarios.length, versions, shapesOff))
  return 0
}

/**
 * Runs one scenario module in a fresh scratch root.
 * @param {{name: string, module: string}} scenario The scenario entry.
 * @param {{claude: string, opencode: string}} versions The resolved pair.
 * @param {boolean} shapesOff Whether shape-specific assertions are dropped.
 * @param {string} image The image tag to run against.
 * @param {object | null} model The real tier's live model target (null on
 *   the stub tier, which starts its scripted server instead).
 * @returns {{ok: boolean, detail: string}} The scenario outcome.
 */
async function runScenario(scenario, versions, shapesOff, image, model) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-e2e-"))
  try {
    const mod = await import(scenario.module)
    const ctx = {
      root,
      versions,
      shapesOff,
      image,
      model,
      ...makeScratchHome(root),
      ...makeFakeProject(root),
    }
    const outcome = await mod.scenario(ctx)
    return outcome.ok ? outcome : { ok: false, detail: `${outcome.code}: ${outcome.message}` }
  } catch (error) {
    return { ok: false, detail: String(error) }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

/**
 * The fail-fast pre-flight for a live run: the image must build, and its
 * installed CLI pair must match the resolved pair (a stale cached image
 * keyed wrongly would otherwise green scenarios against unmeasured CLIs).
 * One container exec for the version read, only when scenarios will run.
 * @param {string} image The image tag.
 * @param {{claude: string, opencode: string}} versions The resolved pair.
 * @returns {string | null} The failure message, or null when pre-flight
 *   holds.
 */
function preflight(image, versions) {
  const build = buildImage(versions)
  if (!build.ok) return `image build failed for ${image}\n${build.text}`
  const installed = containerCliVersions(image)
  if (!installed) return `could not read the installed CLI versions from ${image}`
  const drift = versionDriftMessage(installed, versions)
  if (drift) return `version drift in ${image}: ${drift}`
  return null
}

/**
 * Runs each scenario and prints the summary line.
 * @param {{tier: string}} opts Parsed options.
 * @param {Array<{name: string, description: string, module: string}>} scenarios
 *   The runnable scenarios.
 * @param {{claude: string, opencode: string}} versions The resolved pair.
 * @param {boolean} shapesOff Whether shape-specific assertions are dropped.
 * @param {string} image The image tag to run against.
 * @param {object | null} model The real tier's live model target.
 * @returns {Promise<number>} The process exit code.
 */
async function runScenarios(opts, scenarios, versions, shapesOff, image, model) {
  const results = []
  for (const scenario of scenarios) {
    const outcome = await runScenario(scenario, versions, shapesOff, image, model)
    console.log(`scenario ${scenario.name}: ${outcome.ok ? "ok" : `FAIL (${outcome.detail})`}`)
    results.push(outcome.ok)
  }
  const failed = results.filter((ok) => !ok).length
  console.log(
    failed === 0
      ? summaryPass(opts.tier, scenarios.length, versions, shapesOff)
      : summaryFail(opts.tier, scenarios.length, failed, versions, shapesOff),
  )
  return failed === 0 ? 0 : 1
}

/**
 * Runs the suite live: builds the image for the resolved pair, then runs
 * each scenario as its own subprocess-scoped module import.
 * @param {{tier: string, scenario?: string}} opts Parsed options.
 * @param {{claude: string, opencode: string}} versions The resolved pair.
 * @param {boolean} shapesOff Whether shape-specific assertions are dropped.
 * @returns {Promise<number>} The process exit code.
 */
async function runSuite(opts, versions, shapesOff) {
  // Real tier: the live model endpoint must be named (the release job
  // supplies it from repo secrets); without it the run skips green. The
  // resolved target threads through the scenario context so the scenarios
  // point the CLIs at the live endpoint instead of the stub server.
  const model = opts.tier === "real" ? resolveModelTarget() : null
  if (opts.tier === "real" && !model) {
    console.log(summarySkipped("no-model-endpoint"))
    return 0
  }
  if (!containerRuntime()) {
    console.log(summarySkipped("no-container-runtime"))
    return 0
  }
  const scenarios = runnableScenarios(opts)
  const image = imageTagFor(versions)
  const preflightFail = preflight(image, versions)
  if (preflightFail) {
    console.error(`e2e: ${preflightFail}`)
    return 1
  }
  return runScenarios(opts, scenarios, versions, shapesOff, image, model)
}

/**
 * The runner body: resolves versions, then dispatches on the dry-run flag.
 * @param {string[]} argv Raw `process.argv` tail.
 * @returns {Promise<number>} The process exit code.
 */
export async function main(argv) {
  const opts = parseArgs(argv)
  const versions = resolveVersions(opts)
  const shapesOff = shapesOffFor(versions.claude)
  return opts.dryRun ? runDryRun(opts, versions, shapesOff) : runSuite(opts, versions, shapesOff)
}

/**
 * Runs the CLI only when this module is the process entry point; importing
 * the module is side-effect free.
 */
if (process.argv[1] !== undefined) {
  const { pathToFileURL } = await import("node:url")
  if (pathToFileURL(process.argv[1]).href === import.meta.url) {
    process.exitCode = await main(process.argv.slice(2))
  }
}
