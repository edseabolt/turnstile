/**
 * @fileoverview Differential scenario `envelope`: replays the recorded
 * adapter fixture streams (tests/support/fixtures) through each tree's REAL
 * translation code — the Claude Code shim's `translatePayload` and the
 * OpenCode adapter's `harnessToolEvent` — drives the resulting envelopes
 * through `handleHarnessEvent` over a fresh hooks-core context per step, and
 * diffs the envelope/verdict cells HEAD vs `--ref`.
 *
 * A tree that predates the host-free adapter boundary (`src/adapter/core.ts`
 * absent, e.g. the pre-Phase-A baseline) contributes no cells: every HEAD
 * cell then reports as NEW-IN-HEAD growth, which does not fail the run. An
 * adapter whose mapper module is absent in a tree contributes no cells for
 * its steps, so adapter surfaces grow independently.
 *
 * Stateful — runs one subprocess per tree.
 */

import * as fs from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { emit, importFrom, isolatedEnv, normalize, tmpMetricsDir } from "./driver-lib.mjs"

/** The recorded fixture streams shared by both trees (inputs, not tree code). */
const FIXTURES_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "tests",
  "support",
  "fixtures",
)
const FIXTURE_FILES = ["claude-code-envelope-stream.json", "opencode-envelope-stream.json"]

/** Repo-relative modules each adapter's envelope derivation needs. */
const MODULES = {
  core: "src/adapter/core.ts",
  hooksCore: "src/hooks/hooks-core.ts",
  opencode: "src/adapter/opencode-adapter.ts",
  claudeCode: "src/adapter/claude-code/shim.ts",
}

/**
 * Whether an import failure means the module is absent from the tree (as
 * opposed to a real load error that must propagate).
 * @param {unknown} e The thrown error.
 * @returns {boolean} True when the module was not found.
 */
function isModuleNotFound(e) {
  return Boolean(
    e && (e.code === "ERR_MODULE_NOT_FOUND" || String(e.message).includes("Cannot find module")),
  )
}

/**
 * Imports one repo-relative module from a tree root, mapping absence to null
 * so a tree can lack an adapter surface without failing the scenario.
 * @param {string} treeRoot The tree root directory.
 * @param {string} spec The repo-relative specifier.
 * @returns {Promise<unknown|null>} The module namespace, or null when absent.
 */
async function probeModule(treeRoot, spec) {
  try {
    return await importFrom(treeRoot, spec)
  } catch (e) {
    if (isModuleNotFound(e)) return null
    throw e
  }
}

/**
 * Reads every recorded fixture step, in file order.
 * @returns {Array<{name: string, adapter: string, setup?: string, payload: Object}>}
 *     The flattened steps.
 */
function loadSteps() {
  const steps = []
  for (const file of FIXTURE_FILES) {
    const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, file), "utf8"))
    steps.push(...fixture.steps)
  }
  return steps
}

/**
 * Applies a step's named pre-step context setup (mirrors the conformance
 * suite's table; only the landing-ask setup exists today).
 * @param {Object} ctx The hooks-core context.
 * @param {{setup?: string}} step The fixture step.
 * @returns {void}
 */
function applySetup(ctx, step) {
  if (step.setup === "landing-ask") {
    ctx.ledger.setParent("c1", "p1", "reviewer")
    ctx.pendingLandingAsk.set("p1", Date.now())
  }
}

/**
 * Derives the OpenCode envelope for one recorded step with the tree's real
 * mapper: `harnessToolEvent` for the tool surface, direct envelopes for the
 * session and permission surfaces, and the unrecognized-kind envelope.
 * @param {Object} step The fixture step (payload carries the surface tag).
 * @param {Object|null} mod The tree's `src/adapter/opencode-adapter.ts`.
 * @returns {unknown|null} The envelope, or null when the mapper is absent.
 */
function openCodeEnvelope(step, mod) {
  if (!mod) return null
  const hostEvent = step.payload
  if (hostEvent.surface === "tool") return mod.harnessToolEvent(hostEvent.phase, hostEvent.payload)
  if (hostEvent.surface === "session") {
    return { kind: "session", sessionReason: hostEvent.reason, payload: hostEvent.payload }
  }
  if (hostEvent.surface === "permission") return { kind: "permission", payload: hostEvent.payload }
  return { kind: "unknown" }
}

/**
 * Derives one step's envelope with the tree's real translation code.
 * @param {Object} step The fixture step.
 * @param {Object<string, unknown>} mods The probed tree modules.
 * @returns {unknown|null} The envelope, or null when the adapter's mapper is
 *     absent from the tree.
 */
function deriveEnvelope(step, mods) {
  if (step.adapter === "claude-code") {
    return mods.claudeCode ? mods.claudeCode.translatePayload(step.payload) : null
  }
  return openCodeEnvelope(step, mods.opencode)
}

/**
 * Runs the envelope comparison for one tree: per recorded step, the real
 * mapper's envelope plus the core's verdict over a fresh context.
 * @param {string} treeRoot The tree root directory.
 * @returns {Promise<Object<string, unknown>>} The scenario cells.
 */
async function deriveCells(treeRoot) {
  const mods = {}
  for (const [name, spec] of Object.entries(MODULES)) {
    mods[name] = await probeModule(treeRoot, spec)
  }
  // A tree without the host-free core has no envelope surface at all: it
  // contributes no cells, so every HEAD cell reports as NEW-IN-HEAD growth.
  if (!mods.core || !mods.hooksCore) return {}
  const cells = {}
  for (const step of loadSteps()) {
    const mapper = step.adapter === "claude-code" ? mods.claudeCode : mods.opencode
    if (!mapper) continue
    const envelope = deriveEnvelope(step, mods)
    const metricsDir = tmpMetricsDir()
    const ctx = mods.hooksCore.createHooksCore({
      env: isolatedEnv(metricsDir),
      config: { metricsDir, alwaysEnforce: true },
    })
    applySetup(ctx, step)
    let verdict
    try {
      verdict = await mods.core.handleHarnessEvent(ctx, envelope)
    } catch (e) {
      verdict = { action: "error", message: String(e) }
    }
    cells[`envelope.${step.adapter}.${step.name}`] = normalize(envelope)
    cells[`verdict.${step.adapter}.${step.name}`] = normalize(verdict)
  }
  return cells
}

/**
 * Runs the envelope scenario against one tree.
 * @param {string} treeRoot The tree root directory.
 * @returns {Promise<{ok: boolean, cells?: Object}>} The scenario result.
 */
export async function scenario(treeRoot) {
  return { ok: true, cells: await deriveCells(treeRoot) }
}

// Direct execution: `node driver-envelope.mjs <treeRoot>` (subprocess mode).
if (process.argv[1] && import.meta.url === import.meta.resolve(process.argv[1])) {
  emit(await scenario(process.argv[2]))
}
