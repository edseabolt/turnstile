/**
 * Claude Code scenario: the enforcement machinery under the Claude Code
 * adapter, in three phases against one scratch root:
 *
 * 1. block — an executor dispatch before any plan approval is blocked by the
 *    gate (the surfaced `BLOCKED by turnstile:` message plus a
 *    `permission_denials` entry for the denied agent call).
 * 2. review — the plan-reviewer subagent is allowed while the gate is red,
 *    and its verdict is captured in the journal bound to the plan name.
 * 3. resume — `claude --resume` of the review session re-asks the model; the
 *    replayed verdict lets the executor dispatch through (no block, no
 *    denials).
 *
 * Assertions read only the CLI JSON output (result text, permission
 * denials), the exit codes, and journal rows — never model content beyond
 * the stub's scripted strings. The permission_denials check in the block
 * phase is the one shape-specific assertion: it is dropped when the run is
 * tagged `shapes=off` (the resolved CLI version sits off the pinned minor
 * line), so an unmeasured payload shape cannot false-fail it. On the real
 * tier the stub server is replaced by the live model endpoint named in the
 * run's model target (`ctx.model`); the enforcement assertions are
 * unchanged.
 *
 * Differential driver pattern: exports `scenario(ctx)` returning
 * `{ok, cells}` on success or `{ok:false, code, message}` on failure.
 */

import * as fs from "node:fs"
import * as path from "node:path"
import { E2E_DIR, REPO_ROOT, journalRows, runInContainer } from "./lib.mjs"

/** The stub model server mount: host path, container path. */
const STUB_MOUNT = [path.join(E2E_DIR, "stub-model-server.mjs"), "/stub/stub-model-server.mjs"]

const PROMPTS = {
  block: "Implement plan-b.md chunk-1 with the executor subagent.",
  review:
    "Review-only: dispatch the plan-reviewer subagent to review the plan " +
    ".opencode/plans/plan-a.md and report its verdict. Do not implement anything.",
  resume: "Now implement plan-a.md chunk-1 with the executor subagent.",
}

/**
 * Prepares the scratch surfaces the Claude Code runs need: the onboarding
 * flag in `$HOME/.claude.json` and the turnstile hook wiring in the
 * project's `.claude/settings.json`.
 * @param {{home: string, project: string}} ctx The scenario context.
 */
function ccSetup(ctx) {
  fs.writeFileSync(
    path.join(ctx.home, ".claude.json"),
    JSON.stringify({ hasCompletedOnboarding: true, theme: "dark" }),
  )
  const hook = 'node "$CLAUDE_PROJECT_DIR/claude-code/bin/turnstile-hook.ts"'
  const hooks = {
    PreToolUse: [
      {
        matcher: "Task|Agent|Write|Edit|MultiEdit|NotebookEdit",
        hooks: [{ type: "command", command: hook }],
      },
    ],
    SubagentStop: [{ hooks: [{ type: "command", command: hook }] }],
    Stop: [{ hooks: [{ type: "command", command: hook }] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: hook }] }],
  }
  fs.writeFileSync(
    path.join(ctx.project, ".claude", "settings.json"),
    JSON.stringify({ hooks }, null, 2),
  )
}

/**
 * Builds the container environment for a Claude Code run. Stub tier: the
 * stub endpoint and the telemetry/off switches that keep the run hermetic.
 * Real tier: the live oMLX endpoint via the env names the live runs in
 * issue #479 used (`ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` /
 * `ANTHROPIC_MODEL`), plus the same telemetry/off switches.
 * @param {{model: object | null}} ctx The scenario context subset.
 * @returns {Record<string, string>} The container environment.
 */
function ccEnv(ctx) {
  const env = ctx.model
    ? {
        ANTHROPIC_BASE_URL: ctx.model.endpoint,
        ANTHROPIC_AUTH_TOKEN: ctx.model.apiKey,
        ANTHROPIC_MODEL: ctx.model.name,
        ANTHROPIC_SMALL_FAST_MODEL: ctx.model.smallName,
      }
    : {
        ANTHROPIC_BASE_URL: "http://localhost:8080",
        ANTHROPIC_API_KEY: "stub-key",
        ANTHROPIC_MODEL: "claude-sonnet-4-5",
      }
  return {
    ...env,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_ERROR_REPORTING: "1",
  }
}

/**
 * Builds the in-container command. Stub tier: start the stub on localhost
 * (the stub runs inside the same container as the CLI; host networking is
 * not reachable from containers on every host), wait for readiness, run
 * claude, then print the exit code and the stub log. Real tier: run claude
 * against the live endpoint; no stub server.
 * @param {{model: object | null}} ctx The scenario context subset.
 * @param {string} claudeCmd The `claude` invocation.
 * @returns {string[]} The container command.
 */
function ccCommand(ctx, claudeCmd) {
  if (ctx.model) return ["bash", "-c", [claudeCmd, "echo EXIT:$?"].join("\n")]
  const script = [
    "node /stub/stub-model-server.mjs --scenario cc > /tmp/stub.log 2>&1 &",
    "for i in $(seq 1 40); do grep -q listening /tmp/stub.log && break; sleep 0.25; done",
    claudeCmd,
    "echo EXIT:$?",
    "echo ---STUB---",
    "cat /tmp/stub.log",
  ].join("\n")
  return ["bash", "-c", script]
}

/**
 * Parses one phase's container output into the assertion surface.
 * @param {string} text The combined container output.
 * @returns {{code: number, result: string, denials: object[], sessionId: string, isError: boolean}}
 *   The exit code, the CLI result text, the permission denials, the session
 *   id, and the error flag (defaults when the JSON is unparseable).
 */
function parsePhase(text) {
  const stubAt = text.indexOf("---STUB---")
  const jsonPart = stubAt === -1 ? text : text.slice(0, stubAt)
  try {
    const j = JSON.parse(jsonPart.slice(jsonPart.indexOf("{"), jsonPart.lastIndexOf("}") + 1))
    return {
      code: Number(/EXIT:(-?\d+)/.exec(jsonPart)?.[1] ?? -1),
      result: String(j.result ?? ""),
      denials: Array.isArray(j.permission_denials) ? j.permission_denials : [],
      sessionId: String(j.session_id ?? ""),
      isError: Boolean(j.is_error),
    }
  } catch {
    return { code: -1, result: jsonPart.slice(-800), denials: [], sessionId: "", isError: true }
  }
}

/**
 * Runs one Claude Code phase in the container.
 * @param {{image: string, home: string, project: string}} ctx The scenario
 *   context subset the run needs.
 * @param {string} claudeCmd The `claude` invocation.
 * @returns {{code: number, result: string, denials: object[], sessionId: string, isError: boolean}}
 *   The parsed phase outcome.
 */
function runPhase(ctx, claudeCmd) {
  const r = runInContainer(ctx.image, ccCommand(ctx, claudeCmd), {
    home: ctx.home,
    project: ctx.project,
    // The project's `claude-code` symlink points at the repo by its host
    // path, so the source tree must be mounted there too (lib.mjs mounts
    // `src` at both `/work/src` and its real host path).
    src: REPO_ROOT,
    env: ccEnv(ctx),
    extraMounts: ctx.model ? [] : [STUB_MOUNT],
  })
  return parsePhase(r.text)
}

/**
 * Restores both decomposed plans and keeps exactly one: the project
 * persists across phases (earlier phases delete their plan), and the CC
 * verdict capture binds the sole decomposed plan, so each phase's project
 * must not carry a second one — or zero.
 * @param {{plansDir: string}} ctx The scenario context subset.
 * @param {string} keep The plan file to keep (e.g. `plan-a.md`).
 */
function keepSinglePlan(ctx, keep) {
  const plans = {
    "plan-a.md": "# Demo plan\n\n## Decomposition\n\n- chunk-1: say hello\n",
    "plan-b.md": "# Unapproved plan\n\n## Decomposition\n\n- chunk-1: add a shout function\n",
  }
  for (const [name, body] of Object.entries(plans)) {
    if (name === keep) fs.writeFileSync(path.join(ctx.plansDir, name), body)
    else fs.rmSync(path.join(ctx.plansDir, name), { force: true })
  }
}

/** The claude CLI flags every phase shares; the model follows the run's
 * target (the stub's pinned name, or the real tier's configured model). */
function claudeFlags(ctx) {
  return `--model ${ctx.model ? ctx.model.name : "claude-sonnet-4-5"} --output-format json </dev/null`
}

/**
 * Phase 1: an executor dispatch before any approval is blocked.
 * @param {object} ctx The scenario context.
 * @returns {string | null} The failure message, or null when the phase holds.
 */
function phaseBlock(ctx) {
  keepSinglePlan(ctx, "plan-b.md")
  const p = runPhase(
    ctx,
    `timeout 150 claude -p ${JSON.stringify(PROMPTS.block)} ${claudeFlags(ctx)}`,
  )
  // The `BLOCKED by turnstile:` text surfaces in the denied call's
  // tool_result inside the session transcript; the CLI JSON carries the
  // parent stopping on the block plus the denial entry.
  if (!/blocked by the gate/i.test(p.result))
    return `block: expected the parent to stop on the block, got: ${p.result.slice(0, 200)}`
  // The denial entry's shape is pinned to the pinned CLI minor line; under
  // `shapes=off` the payload shape is unmeasured, so the assertion is dropped.
  if (!ctx.shapesOff && !p.denials.some((d) => d.tool_name === "Task" || d.tool_name === "Agent"))
    return `block: expected a denied Task/Agent call in permission_denials, got: ${JSON.stringify(p.denials).slice(0, 200)}`
  return null
}

/**
 * Phase 2: the plan-reviewer is allowed while the gate is red, and the
 * verdict lands in the journal bound to the plan name.
 * @param {object} ctx The scenario context.
 * @returns {string | {sessionId: string}} The failure message, or the
 *   session id for the resume phase.
 */
function phaseReview(ctx) {
  keepSinglePlan(ctx, "plan-a.md")
  const p = runPhase(
    ctx,
    `timeout 150 claude -p ${JSON.stringify(PROMPTS.review)} ${claudeFlags(ctx)}`,
  )
  if (p.code !== 0) return `review: expected exit 0, got ${p.code}: ${p.result.slice(0, 200)}`
  if (p.result.includes("BLOCKED by turnstile:"))
    return `review: plan-reviewer dispatch was blocked while red: ${p.result.slice(0, 200)}`
  const verdicts = journalRows(ctx.home).filter((x) => x.type === "verdict")
  if (!verdicts.some((x) => x.plan === "plan-a.md"))
    return `review: expected a verdict row bound to plan-a.md, got: ${JSON.stringify(verdicts).slice(0, 300)}`
  return { sessionId: p.sessionId }
}

/**
 * Phase 3: the resumed session's executor dispatch is allowed via the
 * replayed verdict.
 * @param {object} ctx The scenario context.
 * @param {string} sessionId The review phase's session id.
 * @returns {string | null} The failure message, or null when the phase holds.
 */
function phaseResume(ctx, sessionId) {
  const p = runPhase(
    ctx,
    `timeout 150 claude --resume ${sessionId} -p ${JSON.stringify(PROMPTS.resume)} ${claudeFlags(ctx)}`,
  )
  if (p.code !== 0) return `resume: expected exit 0, got ${p.code}: ${p.result.slice(0, 200)}`
  if (p.result.includes("BLOCKED by turnstile:"))
    return `resume: executor dispatch was blocked despite the replayed verdict: ${p.result.slice(0, 200)}`
  if (p.denials.length > 0)
    return `resume: expected no permission denials, got: ${JSON.stringify(p.denials).slice(0, 200)}`
  return null
}

/**
 * Runs the Claude Code scenario: block, review, resume.
 * @param {{root: string, image: string, home: string, project: string, plansDir: string, shapesOff: boolean}} ctx
 *   The scenario context from the runner.
 * @returns {Promise<{ok: boolean, cells?: string[], code?: string, message?: string}>}
 *   The scenario outcome.
 */
export async function scenario(ctx) {
  ccSetup(ctx)
  const blockFail = phaseBlock(ctx)
  if (blockFail) return { ok: false, code: "cc-block", message: blockFail }
  const review = phaseReview(ctx)
  if (typeof review === "string") return { ok: false, code: "cc-review", message: review }
  const resumeFail = phaseResume(ctx, review.sessionId)
  if (resumeFail) return { ok: false, code: "cc-resume", message: resumeFail }
  return { ok: true, cells: ["block", "review", "resume"] }
}
