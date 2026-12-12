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
 * Envelope provenance differs by adapter, and the CC dispatch verdict is
 * expected to diverge from the conformance fixture: the CC envelopes here
 * come from the real raw-passthrough `translatePayload` (no normalization),
 * while the conformance fixture records test-normalized CC envelopes
 * (`tool_input.subagent_type` mapped to `input.agent`, lowercased tool
 * names, synthesized `result`). The dispatch guard reads the normalized
 * shape, so the same nominal "reviewer dispatch" step yields `block` in the
 * fixture but `allow` here — legitimately, until the profile gates wire into
 * the shim and the guard can see the CC payload shape.
 *
 * Stateful — runs one subprocess per tree.
 */

import * as fs from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { emit, isolatedEnv, normalize, probeModule, tmpMetricsDir } from "./driver-lib.mjs"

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
    // Expected-allow-until-wired: the raw-passthrough envelope lacks the
    // normalized `input.agent` field the dispatch guard reads, so CC
    // dispatch steps verdict `allow` here (see the fileoverview) until the
    // profile gates wire into the shim.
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
      config: { home: metricsDir, alwaysEnforce: true },
    })
    applySetup(ctx, step)
    let verdict
    try {
      verdict = await mods.core.handleHarnessEvent(ctx, envelope)
    } catch (e) {
      // Cell only a stable form: the raw message can embed the per-run temp
      // metricsDir path, which would make the cell nondeterministic.
      verdict = {
        action: "error",
        errorClass: typeof e?.code === "string" ? e.code : (e?.constructor?.name ?? "Unknown"),
      }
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
