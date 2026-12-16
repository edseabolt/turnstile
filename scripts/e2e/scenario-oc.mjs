/**
 * OpenCode scenario: the enforcement machinery under the OpenCode adapter,
 * in four phases against one scratch root:
 *
 * 1. dormancy — a non-pipeline prompt runs without gate interference (the
 *    dormant allow) and journals no blocked rows.
 * 2. engaged — the scripted pipeline runs planner → plan-reviewer →
 *    executor; the verdict approval lands in the journal bound to the plan
 *    name and the executor dispatch goes through.
 * 3. block — an executor dispatch for the unapproved plan is blocked (the
 *    surfaced `BLOCKED by turnstile:` message plus a journal
 *    `blocked`/`no-plan-verdict` row naming the plan).
 * 4. replay — `opencode run --session` of the engaged session re-asks the
 *    model; the replayed verdict lets the executor dispatch through.
 *
 * Assertions read only the CLI output, exit codes, and journal rows — never
 * model content beyond the stub's scripted strings.
 *
 * Differential driver pattern: exports `scenario(ctx)` returning
 * `{ok, cells}` on success or `{ok:false, code, message}` on failure.
 */

import * as fs from "node:fs"
import * as path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { E2E_DIR, REPO_ROOT, journalRows, runInContainer } from "./lib.mjs"

/** The stub model server mount: host path, container path. */
const STUB_MOUNT = [path.join(E2E_DIR, "stub-model-server.mjs"), "/stub/stub-model-server.mjs"]

const PROMPTS = {
  dormancy: "What is 2+2? Answer briefly.",
  engaged:
    "Use the planner subagent to plan plan-a.md, then have the plan reviewed, " +
    "then implement it with the executor subagent.",
  block: "Implement plan-b.md chunk-1 with the executor subagent.",
  resume: "Now implement plan-a.md chunk-1 with the executor subagent.",
}

/**
 * Writes the opencode provider config pointing at the same-container stub
 * (the stub runs inside the container on localhost; host networking is not
 * reachable from containers on every host).
 * @param {{configDir: string}} ctx The scenario context subset.
 */
function ocSetup(ctx) {
  fs.writeFileSync(
    path.join(ctx.configDir, "opencode.json"),
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        provider: {
          stub: {
            npm: "@ai-sdk/openai-compatible",
            name: "stub",
            options: { baseURL: "http://localhost:8080/v1", apiKey: "stub-key" },
            models: { "stub-model": { name: "Stub Model" } },
          },
        },
        model: "stub/stub-model",
        small_model: "stub/stub-model",
      },
      null,
      2,
    ),
  )
}

/**
 * Builds the container environment for an opencode run.
 * @returns {Record<string, string>} The container environment.
 */
function ocEnv() {
  return { OPENCODE_DISABLE_AUTOUPDATE: "1" }
}

/**
 * Builds the in-container command: start the stub on localhost, wait for
 * readiness, run opencode, then print the exit code and the stub log.
 * @param {string} runCmd The `opencode run` invocation.
 * @returns {string[]} The container command.
 */
function ocCommand(runCmd) {
  const script = [
    "node /stub/stub-model-server.mjs --scenario oc > /tmp/stub.log 2>&1 &",
    "for i in $(seq 1 40); do grep -q listening /tmp/stub.log && break; sleep 0.25; done",
    runCmd,
    "echo EXIT:$?",
    "echo ---STUB---",
    "cat /tmp/stub.log",
  ].join("\n")
  return ["bash", "-c", script]
}

/**
 * Runs one opencode phase in the container.
 * @param {{image: string, home: string, project: string}} ctx The scenario
 *   context subset the run needs.
 * @param {string} runCmd The `opencode run` invocation.
 * @returns {{code: number, text: string}} The exit code and combined output.
 */
function runPhase(ctx, runCmd) {
  const r = runInContainer(ctx.image, ocCommand(runCmd), {
    home: ctx.home,
    project: ctx.project,
    // The scratch config links plugin surfaces by their absolute host
    // paths, so the repo is also mounted at its real host path (lib.mjs
    // mounts `src` at both `/work/src` and its real host path).
    src: REPO_ROOT,
    env: ocEnv(),
    extraMounts: [STUB_MOUNT],
  })
  return { code: r.code, text: r.text }
}

/**
 * Extracts one phase's CLI output and exit code from the container output.
 * @param {string} text The combined container output.
 * @returns {{code: number, out: string}} The exit code and the CLI output.
 */
function parsePhase(text) {
  const stubAt = text.indexOf("---STUB---")
  const part = stubAt === -1 ? text : text.slice(0, stubAt)
  return { code: Number(/EXIT:(-?\d+)/.exec(part)?.[1] ?? -1), out: part }
}

/**
 * Reads the newest opencode session id from the scratch opencode database
 * (the replay phase resumes the engaged session).
 * @param {string} home The scratch HOME.
 * @returns {string} The session id, or "" when unreadable.
 */
function newestSessionId(home) {
  try {
    const db = new DatabaseSync(path.join(home, ".local", "share", "opencode", "opencode.db"), {
      readOnly: true,
    })
    const row = db.prepare("SELECT id FROM session_v2 ORDER BY time_created DESC LIMIT 1").get()
    db.close()
    return String(row?.id ?? "")
  } catch {
    return ""
  }
}

/**
 * Phase 1: a non-pipeline prompt runs without gate interference.
 * @param {object} ctx The scenario context.
 * @returns {string | null} The failure message, or null when the phase holds.
 */
function phaseDormancy(ctx) {
  const p = parsePhase(
    runPhase(ctx, `timeout 180 opencode run ${JSON.stringify(PROMPTS.dormancy)}`).text,
  )
  if (p.code !== 0) return `dormancy: expected exit 0, got ${p.code}`
  if (!p.out.includes("The answer is 4.")) return `dormancy: prompt did not run to completion`
  if (journalRows(ctx.home).some((x) => x.type === "blocked"))
    return "dormancy: a blocked row was journaled for a non-pipeline prompt"
  return null
}

/**
 * Phase 2: the engaged pipeline captures the verdict approval bound to the
 * plan name.
 * @param {object} ctx The scenario context.
 * @returns {string | {sessionId: string}} The failure message, or the
 *   session id for the replay phase.
 */
function phaseEngaged(ctx) {
  const p = parsePhase(
    runPhase(ctx, `timeout 180 opencode run ${JSON.stringify(PROMPTS.engaged)}`).text,
  )
  if (p.code !== 0) return `engaged: expected exit 0, got ${p.code}`
  const approval = journalRows(ctx.home).some(
    (x) =>
      x.type === "plan" &&
      x.plan === "plan-a.md" &&
      String(x.marker ?? "").startsWith("VERDICT: APPROVE"),
  )
  if (!approval) return "engaged: no verdict approval row bound to plan-a.md in the journal"
  const sessionId = newestSessionId(ctx.home)
  if (!sessionId) return "engaged: could not resolve the engaged session id for replay"
  return { sessionId }
}

/**
 * Phase 3: the unapproved plan's executor dispatch is blocked.
 * @param {object} ctx The scenario context.
 * @returns {string | null} The failure message, or null when the phase holds.
 */
function phaseBlock(ctx) {
  const p = parsePhase(
    runPhase(ctx, `timeout 180 opencode run ${JSON.stringify(PROMPTS.block)}`).text,
  )
  if (!/blocked by the gate/i.test(p.out))
    return `block: expected the surfaced block message, got: ${p.out.slice(-200)}`
  const blocked = journalRows(ctx.home).some(
    (x) =>
      x.type === "blocked" &&
      x.agent === "executor" &&
      x.reason === "no-plan-verdict" &&
      x.plan === "plan-b.md",
  )
  if (!blocked) return "block: no blocked/no-plan-verdict row for plan-b.md in the journal"
  return null
}

/**
 * Phase 4: the resumed session's executor dispatch is allowed via the
 * replayed verdict.
 * @param {object} ctx The scenario context.
 * @param {string} sessionId The engaged phase's session id.
 * @returns {string | null} The failure message, or null when the phase holds.
 */
function phaseReplay(ctx, sessionId) {
  const before = journalRows(ctx.home).filter((x) => x.type === "blocked").length
  const runCmd = `timeout 180 opencode run --session ${sessionId} ${JSON.stringify(PROMPTS.resume)}`
  const p = parsePhase(runPhase(ctx, runCmd).text)
  if (p.code !== 0) return `replay: expected exit 0, got ${p.code}`
  if (p.out.includes("BLOCKED by turnstile:"))
    return "replay: executor dispatch was blocked despite the replayed verdict"
  const after = journalRows(ctx.home).filter((x) => x.type === "blocked").length
  if (after !== before) return `replay: blocked rows grew from ${before} to ${after}`
  return null
}

/**
 * Runs the OpenCode scenario: dormancy, engaged, block, replay.
 * @param {{image: string, home: string, configDir: string, project: string}} ctx
 *   The scenario context from the runner.
 * @returns {Promise<{ok: boolean, cells?: string[], code?: string, message?: string}>}
 *   The scenario outcome.
 */
export async function scenario(ctx) {
  ocSetup(ctx)
  const dormancyFail = phaseDormancy(ctx)
  if (dormancyFail) return { ok: false, code: "oc-dormancy", message: dormancyFail }
  const engaged = phaseEngaged(ctx)
  if (typeof engaged === "string") return { ok: false, code: "oc-engaged", message: engaged }
  const blockFail = phaseBlock(ctx)
  if (blockFail) return { ok: false, code: "oc-block", message: blockFail }
  const replayFail = phaseReplay(ctx, engaged.sessionId)
  if (replayFail) return { ok: false, code: "oc-replay", message: replayFail }
  return { ok: true, cells: ["dormancy", "engaged", "block", "replay"] }
}
