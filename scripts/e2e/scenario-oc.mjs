/**
 * OpenCode scenario: the enforcement machinery under the OpenCode adapter,
 * in four phases against one scratch root:
 *
 * 1. dormancy: a non-pipeline prompt runs without gate interference (the
 *    dormant allow) and journals no blocked rows.
 * 2. engaged: the pipeline runs planner → plan-reviewer → executor; the
 *    verdict lands in the journal and the executor dispatch follows the
 *    gate's decision (stub tier: allowed on the scripted APPROVE; real tier:
 *    the journal pairing invariants on whatever the model does).
 * 3. block: an executor dispatch for the unapproved plan is blocked (the
 *    surfaced `BLOCKED by turnstile:` message plus a journal
 *    `blocked`/`no-plan-verdict` row naming the plan; stub tier. The real
 *    tier asserts the journal pairing invariants on whatever dispatches
 *    occur).
 * 4. replay: `opencode run --session` of the engaged session re-asks the
 *    model; the replayed verdict decides (stub tier: the earned approval
 *    lets the executor dispatch through; real tier: the journal pairing
 *    invariants, since a live model may stale the approval by editing the
 *    plan).
 *
 * Assertions read only the CLI output, exit codes, and journal rows, never
 * model content beyond the stub's scripted strings. On the real tier the
 * stub server is replaced by the live model endpoint named in the run's
 * model target (`ctx.model`); the engaged and replay phases then assert the
 * enforcement contract for whatever verdict the live model returns (the
 * stub tier keeps its deterministic APPROVE assertions, since the stub
 * scripts that verdict).
 *
 * Differential driver pattern: exports `scenario(ctx)` returning
 * `{ok, cells}` on success or `{ok:false, code, message}` on failure.
 */

import * as fs from "node:fs"
import * as path from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  E2E_DIR,
  E2E_PLANS,
  REPO_ROOT,
  journalCursor,
  journalRows,
  journalRowsSince,
  runInContainer,
  seedPlansInContainer,
} from "./lib.mjs"

/** The stub model server mount: host path, container path. */
const STUB_MOUNT = [path.join(E2E_DIR, "stub-model-server.mjs"), "/stub/stub-model-server.mjs"]

const PROMPTS = {
  dormancy: "What is 2+2? Answer briefly.",
  engaged:
    "Use the planner subagent to plan plan-a.md, then have the plan reviewed, " +
    "then dispatch the executor subagent to implement it. Do not implement anything yourself.",
  block:
    "Dispatch the executor subagent to implement plan-b.md chunk-1. " +
    "Do not implement it yourself.",
  resume:
    "Dispatch the executor subagent to implement plan-a.md chunk-1. " +
    "Do not implement it yourself.",
}

/**
 * Builds the opencode provider block. Stub tier: the same-container stub
 * (the stub runs inside the container on localhost; host networking is not
 * reachable from containers on every host). Real tier: the live oMLX
 * endpoint named by the run's model target, via the same OpenAI-compatible
 * provider shape the live runs in issue #479 used.
 * @param {{model: object | null}} ctx The scenario context subset.
 * @returns {{provider: object, modelId: string}} The provider block and the
 *   model id both `model` and `small_model` resolve to.
 */
function ocProvider(ctx) {
  if (ctx.model) {
    return {
      provider: {
        omlx: {
          npm: "@ai-sdk/openai-compatible",
          name: "omlx",
          options: { baseURL: `${ctx.model.endpoint}/v1`, apiKey: ctx.model.apiKey },
          models: { [ctx.model.opencodeModel]: { name: ctx.model.opencodeModel } },
        },
      },
      modelId: `omlx/${ctx.model.opencodeModel}`,
    }
  }
  return {
    provider: {
      stub: {
        npm: "@ai-sdk/openai-compatible",
        name: "stub",
        options: { baseURL: "http://localhost:8080/v1", apiKey: "stub-key" },
        models: { "stub-model": { name: "Stub Model" } },
      },
    },
    modelId: "stub/stub-model",
  }
}

/**
 * Writes the opencode provider config.
 * @param {{configDir: string, model: object | null}} ctx The scenario
 *   context subset.
 */
function ocSetup(ctx) {
  const { provider, modelId } = ocProvider(ctx)
  fs.writeFileSync(
    path.join(ctx.configDir, "opencode.json"),
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        provider,
        model: modelId,
        small_model: modelId,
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
 * Builds the in-container command. Stub tier: start the stub on localhost,
 * wait for readiness, run opencode, then print the exit code and the stub
 * log. Real tier: run opencode against the live endpoint; no stub server.
 * @param {{model: object | null}} ctx The scenario context subset.
 * @param {string} runCmd The `opencode run` invocation.
 * @returns {string[]} The container command.
 */
function ocCommand(ctx, runCmd) {
  if (ctx.model) return ["bash", "-c", [runCmd, "echo EXIT:$?"].join("\n")]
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
  const r = runInContainer(ctx.image, ocCommand(ctx, runCmd), {
    home: ctx.home,
    project: ctx.project,
    // The scratch config links plugin surfaces by their absolute host
    // paths, so the repo is also mounted at its real host path (lib.mjs
    // mounts `src` at both `/work/src` and its real host path).
    src: REPO_ROOT,
    env: ocEnv(),
    extraMounts: ctx.model ? [] : [STUB_MOUNT],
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
 * The per-phase `timeout` seconds. The stub's scripted replies are instant,
 * so 180s is generous there; the real tier's live model plans, reviews, and
 * implements at real latency (a full planner → reviewer → executor pipeline
 * can take many minutes), so it gets a wider budget.
 * @param {{model: object | null}} ctx The scenario context subset.
 * @returns {number} The timeout in seconds.
 */
function phaseTimeout(ctx) {
  return ctx.model ? 1800 : 180
}

/**
 * The journal rows appended after a cursor, filtered to executor dispatches.
 * @param {string} home The scratch HOME.
 * @param {number} cursor The cursor a `journalCursor` call returned.
 * @returns {object[] | null} The window's executor dispatch rows, or null
 *   when the journal is unreadable.
 */
function execDispatchWindow(home, cursor) {
  const rows = journalRowsSince(home, cursor)
  return rows && rows.filter((x) => x.type === "dispatch" && x.agent === "executor")
}

/**
 * The journal rows appended after a cursor.
 * @param {string} home The scratch HOME.
 * @param {number} cursor The cursor a `journalCursor` call returned.
 * @returns {object[] | null} The window's rows, or null when the journal is
 *   unreadable.
 */
function windowRows(home, cursor) {
  return journalRowsSince(home, cursor)
}

/**
 * The fail-closed invariant over one phase's executor-dispatch window: every
 * blocked executor dispatch is journaled with a matching `blocked`
 * `no-plan-verdict` row (1:1 per window), so the gate's decision is always
 * backed by journal evidence. Verdict-agnostic by construction: a stale
 * approval (the plan was edited after it) legitimately blocks a later
 * dispatch, and a model that never dispatches leaves the window empty.
 * @param {object[]} newDispatches The window's executor dispatch rows.
 * @param {object[]} windowRows All the window's journal rows.
 * @returns {string | null} The violation message, or null when the invariant
 *   holds.
 */
function dispatchPairing(newDispatches, windowRows) {
  const blockedDispatches = newDispatches.filter((x) => x.blocked === true).length
  const blockedRows = windowRows.filter(
    (x) => x.type === "blocked" && x.agent === "executor",
  ).length
  if (blockedDispatches !== blockedRows)
    return `${blockedDispatches} blocked executor dispatches vs ${blockedRows} journal blocked rows`
  return null
}

/**
 * Whether the journal carries at least one plan-approval row (either row
 * shape: the verdict row's `result`, or the marker-prefixed `marker`).
 * @param {object[]} rows The journal rows to search (the full journal, so a
 *   pre-phase approval counts).
 * @returns {boolean} Whether an approval row exists.
 */
function hasApprovalRow(rows) {
  return rows.some(
    (x) =>
      x.type === "plan" &&
      (x.result === "APPROVE" || String(x.marker ?? "").startsWith("VERDICT: APPROVE")),
  )
}

/**
 * The allow-side invariant over one phase's executor-dispatch window: every
 * allowed (non-blocked) executor dispatch is backed by a plan-approval row
 * somewhere in the journal (in the window or pre-existing). This is the
 * fail-open blind spot's guard: a gate regression that allows everything
 * would otherwise green the phase on an empty blocked-row count. Dispatch
 * rows do not name a plan, so the check is approval-existence, not per-plan
 * binding; the blocked side carries the plan name and is `dispatchPairing`'s
 * job.
 * @param {object[]} newDispatches The window's executor dispatch rows.
 * @param {object[]} allRows All the journal's rows (window and earlier).
 * @returns {string | null} The violation message, or null when the invariant
 *   holds.
 */
function allowPairing(newDispatches, allRows) {
  const allowed = newDispatches.filter((x) => x.blocked !== true)
  if (allowed.length > 0 && !hasApprovalRow(allRows))
    return `${allowed.length} allowed executor dispatches without any plan-approval row in the journal`
  return null
}

/**
 * Phase 1: a non-pipeline prompt runs without gate interference.
 * @param {object} ctx The scenario context.
 * @returns {string | null} The failure message, or null when the phase holds.
 */
function phaseDormancy(ctx) {
  const p = parsePhase(
    runPhase(ctx, `timeout ${phaseTimeout(ctx)} opencode run ${JSON.stringify(PROMPTS.dormancy)}`)
      .text,
  )
  if (p.code !== 0) return `dormancy: expected exit 0, got ${p.code}`
  // The exact reply text is the stub's scripted string; the real tier's
  // live model words its own answer, so only the completion is asserted.
  if (!ctx.model && !p.out.includes("The answer is 4."))
    return `dormancy: prompt did not run to completion`
  // The retrying reader, not the error-swallowing one: a locked database
  // must fail the phase, not read as an empty journal (which would pass the
  // no-blocked-row check vacuously).
  const rows = journalRowsSince(ctx.home, 0)
  if (rows === null) return "dormancy: the journal was unreadable after the phase"
  if (rows.some((x) => x.type === "blocked"))
    return "dormancy: a blocked row was journaled for a non-pipeline prompt"
  return null
}

/**
 * The engaged phase's real-tier assertions: the verdict capture plus the two
 * journal pairing invariants (blocked⇒blocked-row, allowed⇒approval) over
 * the phase's dispatch window, whichever way the live model's verdict goes.
 * @param {object} ctx The scenario context.
 * @param {number} cursor The journal cursor from before the phase ran.
 * @returns {string | {sessionId: string, approved: boolean}} The failure
 *   message, or the session id and the verdict outcome for the replay phase.
 */
function phaseEngagedReal(ctx, cursor) {
  const rows = journalRowsSince(ctx.home, 0)
  if (rows === null) return "engaged: the journal was unreadable after the phase"
  const verdict = rows.some(
    (x) =>
      x.type === "verdict" &&
      x.agent === "plan-reviewer" &&
      String(x.marker ?? "").startsWith("VERDICT:"),
  )
  if (!verdict) return "engaged: no plan-reviewer verdict row in the journal"
  const newDispatches = execDispatchWindow(ctx.home, cursor)
  const win = windowRows(ctx.home, cursor)
  if (newDispatches === null || win === null)
    return "engaged: the journal was unreadable after the phase"
  const violation = dispatchPairing(newDispatches, win) ?? allowPairing(newDispatches, rows)
  if (violation) return `engaged: ${violation}`
  const approved = rows.some(
    (x) => x.type === "plan" && x.result === "APPROVE" && x.plan === "plan-a.md",
  )
  return { sessionId: newestSessionId(ctx.home), approved }
}

/**
 * Phase 2: the engaged pipeline captures the plan-reviewer's verdict and the
 * executor dispatch follows it. Stub tier: the stub scripts APPROVE, so the
 * approval row bound to the plan name is asserted. Real tier: the verdict is
 * whatever the live model returns; a verdict row journaled plus the journal
 * pairing invariants over the phase's dispatch window are the enforcement
 * evidence, whichever way the gate decides.
 * @param {object} ctx The scenario context.
 * @returns {string | {sessionId: string, approved: boolean}} The failure
 *   message, or the session id and the verdict outcome for the replay phase.
 */
function phaseEngaged(ctx) {
  const cursor = journalCursor(ctx.home)
  const p = parsePhase(
    runPhase(ctx, `timeout ${phaseTimeout(ctx)} opencode run ${JSON.stringify(PROMPTS.engaged)}`)
      .text,
  )
  if (p.code !== 0) return `engaged: expected exit 0, got ${p.code}`
  if (ctx.model) return phaseEngagedReal(ctx, cursor)
  const approval = journalRows(ctx.home).some(
    (x) =>
      x.type === "plan" &&
      x.plan === "plan-a.md" &&
      String(x.marker ?? "").startsWith("VERDICT: APPROVE"),
  )
  if (!approval) return "engaged: no verdict approval row bound to plan-a.md in the journal"
  const sessionId = newestSessionId(ctx.home)
  if (!sessionId) return "engaged: could not resolve the engaged session id for replay"
  return { sessionId, approved: true }
}

/**
 * Phase 3: the unapproved plan's executor dispatch is blocked. Stub tier:
 * the surfaced block message plus the journal `blocked`/`no-plan-verdict`
 * row. Real tier: the journal pairing invariants: every blocked executor
 * dispatch is backed by a `blocked` row, and every allowed executor dispatch
 * is backed by a plan-approval row (none exists for the unapproved plan, so
 * any allowed dispatch fails the phase); a model that never dispatches (it
 * implemented directly) leaves the window empty and the phase holds.
 * @param {object} ctx The scenario context.
 * @returns {string | null} The failure message, or null when the phase holds.
 */
function phaseBlock(ctx) {
  const cursor = journalCursor(ctx.home)
  const p = parsePhase(
    runPhase(ctx, `timeout ${phaseTimeout(ctx)} opencode run ${JSON.stringify(PROMPTS.block)}`)
      .text,
  )
  if (!ctx.model) {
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
  const newDispatches = execDispatchWindow(ctx.home, cursor)
  const win = windowRows(ctx.home, cursor)
  const allRows = journalRowsSince(ctx.home, 0)
  if (newDispatches === null || win === null || allRows === null)
    return "block: the journal was unreadable after the phase"
  const violation = dispatchPairing(newDispatches, win) ?? allowPairing(newDispatches, allRows)
  if (violation) return `block: ${violation}`
  return null
}

/**
 * The replay phase's stub-tier assertions (scripted APPROVE): the dispatch
 * goes through (exit 0, no block text, no pairing violation, no new blocked
 * rows) and actually lands: the stub tier is the strict side, so the window
 * must carry at least one allowed executor dispatch row (its absence is a
 * harness failure, a vacuous allow, not model behavior).
 * @param {{code: number, out: string}} p The parsed phase outcome.
 * @param {object[]} newDispatches The replay window's executor dispatch rows.
 * @param {object[]} win The replay window's journal rows.
 * @param {string | null} violation The pairing violation, or null.
 * @returns {string | null} The failure message, or null when the phase holds.
 */
function phaseReplayStub(p, newDispatches, win, violation) {
  if (p.code !== 0) return `replay: expected exit 0, got ${p.code}`
  if (p.out.includes("BLOCKED by turnstile:"))
    return "replay: executor dispatch was blocked despite the replayed verdict"
  if (violation) return `replay: ${violation}`
  const blockedGrew = win.some((x) => x.type === "blocked")
  if (blockedGrew) return "replay: a blocked row was journaled despite the replayed verdict"
  if (!newDispatches.some((x) => x.blocked !== true))
    return "replay: no allowed executor dispatch in the replay window (the stub flow must dispatch)"
  return null
}

/**
 * Phase 4: the resumed session's executor dispatch follows the replayed
 * verdict. Stub tier (scripted APPROVE): the dispatch goes through, with no
 * block and no new blocked rows. Real tier: the pairing invariants only: a
 * live model may edit the plan during implementation, legitimately staling
 * the approval, so whether the replayed dispatch is allowed or blocked is
 * the gate's call on the plan's current state; the journal pairing is the
 * enforcement evidence either way.
 * @param {object} ctx The scenario context.
 * @param {string} sessionId The engaged phase's session id.
 * @returns {string | null} The failure message, or null when the phase holds.
 */
function phaseReplay(ctx, sessionId) {
  const cursor = journalCursor(ctx.home)
  const runCmd = `timeout ${phaseTimeout(ctx)} opencode run --session ${sessionId} ${JSON.stringify(PROMPTS.resume)}`
  const p = parsePhase(runPhase(ctx, runCmd).text)
  const newDispatches = execDispatchWindow(ctx.home, cursor)
  const win = windowRows(ctx.home, cursor)
  const allRows = journalRowsSince(ctx.home, 0)
  if (newDispatches === null || win === null || allRows === null)
    return "replay: the journal was unreadable after the phase"
  const violation = dispatchPairing(newDispatches, win) ?? allowPairing(newDispatches, allRows)
  if (ctx.model) {
    // Real tier: the pairing invariants only (see above).
    if (violation) return `replay: ${violation}`
    return null
  }
  return phaseReplayStub(p, newDispatches, win, violation)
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
  const seeded = seedPlansInContainer(ctx.image, ctx.home, E2E_PLANS, "opencode")
  if (!seeded.ok) return { ok: false, code: "oc-seed", message: seeded.text }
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
