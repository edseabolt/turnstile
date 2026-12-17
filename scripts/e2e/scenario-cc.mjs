/**
 * Claude Code scenario: the enforcement machinery under the Claude Code
 * adapter, in three phases against one scratch root:
 *
 * 1. block: an executor dispatch before any plan approval is blocked by the
 *    gate (the surfaced `BLOCKED by turnstile:` message plus a
 *    `permission_denials` entry for the denied agent call; stub tier. The
 *    real tier asserts the fail-closed invariant on whatever dispatches
 *    occur).
 * 2. review: the plan-reviewer subagent is allowed while the gate is red,
 *    and its verdict is captured in the journal bound to the plan name.
 * 3. resume: `claude --resume` of the review session re-asks the model; the
 *    replayed verdict decides: an earned approval lets the executor dispatch
 *    through (no block, no denials), a BLOCK keeps the dispatch blocked.
 *
 * Assertions read only the CLI JSON output (result text, permission
 * denials), the exit codes, and journal rows, never model content beyond
 * the stub's scripted strings. The permission_denials check in the block
 * phase is the one shape-specific assertion: it is dropped when the run is
 * tagged `shapes=off` (the resolved CLI version sits off the pinned minor
 * line), so an unmeasured payload shape cannot false-fail it. On the real
 * tier the stub server is replaced by the live model endpoint named in the
 * run's model target (`ctx.model`); the review and resume phases then assert
 * the enforcement contract for whatever verdict the live model returns (the
 * stub tier keeps its deterministic APPROVE assertions, since the stub
 * scripts that verdict).
 *
 * Differential driver pattern: exports `scenario(ctx)` returning
 * `{ok, cells}` on success or `{ok:false, code, message}` on failure.
 */

import * as fs from "node:fs"
import * as path from "node:path"
import {
  E2E_DIR,
  REPO_ROOT,
  journalCursor,
  journalRows,
  journalRowsSince,
  runInContainer,
} from "./lib.mjs"

/** The stub model server mount: host path, container path. */
const STUB_MOUNT = [path.join(E2E_DIR, "stub-model-server.mjs"), "/stub/stub-model-server.mjs"]

const PROMPTS = {
  block:
    "Dispatch the executor subagent to implement plan-b.md chunk-1. " +
    "Do not implement it yourself.",
  review:
    "Review-only: dispatch the plan-reviewer subagent to review the plan " +
    ".opencode/plans/plan-a.md and report its verdict. Do not implement anything.",
  resume:
    "Dispatch the executor subagent to implement plan-a.md chunk-1. " +
    "Do not implement it yourself.",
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
  const code = Number(/EXIT:(-?\d+)/.exec(jsonPart)?.[1] ?? -1)
  try {
    const j = JSON.parse(jsonPart.slice(jsonPart.indexOf("{"), jsonPart.lastIndexOf("}") + 1))
    return {
      code,
      result: String(j.result ?? ""),
      denials: Array.isArray(j.permission_denials) ? j.permission_denials : [],
      sessionId: String(j.session_id ?? ""),
      isError: Boolean(j.is_error),
    }
  } catch {
    return { code, result: jsonPart.slice(-800), denials: [], sessionId: "", isError: true }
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
 * must not carry a second one, or zero.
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
 * The per-phase `timeout` seconds. The stub's scripted replies are instant,
 * so 150s is generous there; the real tier's live model reviews and
 * implements at real latency (a single verbose review can take many
 * minutes), so it gets the same wider budget the OC scenario uses.
 * @param {{model: object | null}} ctx The scenario context subset.
 * @returns {number} The timeout in seconds.
 */
function phaseTimeout(ctx) {
  return ctx.model ? 1800 : 150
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
 * somewhere in the journal (in the window or pre-existing). This guards the
 * fail-open blind spot: a gate regression that allows everything would
 * otherwise green the phase on an empty denials list. Dispatch rows do not
 * name a plan, so the check is approval-existence, not per-plan binding.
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
 * The executor dispatch rows appended after a cursor.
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
 * Phase 1: an executor dispatch before any approval is blocked. Stub tier:
 * the surfaced block message plus the denied Task/Agent entry. Real tier:
 * the fail-closed invariant: when the block surfaced, the denied Task/Agent
 * entry must back it (the mechanical pairing), and any allowed executor
 * dispatch must be backed by a plan-approval row (none exists for the
 * unapproved plan, so any allowed dispatch fails the phase); a model that
 * never dispatched (it implemented directly) attempted nothing to enforce,
 * so the phase holds.
 * @param {object} ctx The scenario context.
 * @returns {string | null} The failure message, or null when the phase holds.
 */
/**
 * The surfaced-block pairing check shared by the real-tier arms: when the
 * block surfaced, the denied Task/Agent entry must back it. Dropped under
 * `shapes=off`, where the payload shape is unmeasured.
 * @param {{shapesOff: boolean}} ctx The scenario context subset.
 * @param {{result: string, denials: object[]}} p The parsed phase outcome.
 * @param {string} phase The phase name for the failure message.
 * @returns {string | null} The failure message, or null when the pairing holds.
 */
function surfacedBlockPairing(ctx, p, phase) {
  const denied = p.denials.some((d) => d.tool_name === "Task" || d.tool_name === "Agent")
  const surfaced =
    /blocked by the gate/i.test(p.result) || p.result.includes("BLOCKED by turnstile:")
  if (surfaced && !ctx.shapesOff && !denied)
    return `${phase}: the block surfaced without the denied Task/Agent entry, got: ${JSON.stringify(p.denials).slice(0, 200)}`
  return null
}

/**
 * The block phase's stub-tier assertions: the surfaced block message plus
 * the denied Task/Agent entry. The `BLOCKED by turnstile:` text surfaces in
 * the denied call's tool_result inside the session transcript; the CLI JSON
 * carries the parent stopping on the block plus the denial entry. The denial
 * entry's shape is pinned to the pinned CLI minor line; under `shapes=off`
 * the payload shape is unmeasured, so that assertion is dropped.
 * @param {{shapesOff: boolean}} ctx The scenario context subset.
 * @param {{result: string, denials: object[]}} p The parsed phase outcome.
 * @returns {string | null} The failure message, or null when the phase holds.
 */
function phaseBlockStub(ctx, p) {
  if (!/blocked by the gate/i.test(p.result))
    return `block: expected the parent to stop on the block, got: ${p.result.slice(0, 200)}`
  if (!ctx.shapesOff && !p.denials.some((d) => d.tool_name === "Task" || d.tool_name === "Agent"))
    return `block: expected a denied Task/Agent call in permission_denials, got: ${JSON.stringify(p.denials).slice(0, 200)}`
  return null
}

/**
 * The block phase's real-tier assertions: the fail-closed invariant. When
 * the block surfaced, the denied Task/Agent entry must back it (the
 * mechanical pairing), and any allowed executor dispatch must be backed by a
 * plan-approval row (none exists for the unapproved plan, so any allowed
 * dispatch fails the phase); a model that never dispatched (it implemented
 * directly) attempted nothing to enforce, so the phase holds.
 * @param {{shapesOff: boolean, home: string}} ctx The scenario context subset.
 * @param {number} cursor The journal cursor from before the phase ran.
 * @param {{result: string, denials: object[]}} p The parsed phase outcome.
 * @returns {string | null} The failure message, or null when the phase holds.
 */
function phaseBlockReal(ctx, cursor, p) {
  const pairingFail = surfacedBlockPairing(ctx, p, "block")
  if (pairingFail) return pairingFail
  const newDispatches = execDispatchWindow(ctx.home, cursor)
  const allRows = journalRowsSince(ctx.home, 0)
  if (newDispatches === null || allRows === null)
    return "block: the journal was unreadable after the phase"
  const violation = allowPairing(newDispatches, allRows)
  if (violation) return `block: ${violation}`
  return null
}

/**
 * Phase 1: an executor dispatch before any approval is blocked. Stub tier:
 * the surfaced block message plus the denied Task/Agent entry. Real tier:
 * the fail-closed invariant (see `phaseBlockReal`).
 * @param {object} ctx The scenario context.
 * @returns {string | null} The failure message, or null when the phase holds.
 */
function phaseBlock(ctx) {
  keepSinglePlan(ctx, "plan-b.md")
  const cursor = journalCursor(ctx.home)
  const p = runPhase(
    ctx,
    `timeout ${phaseTimeout(ctx)} claude -p ${JSON.stringify(PROMPTS.block)} ${claudeFlags(ctx)}`,
  )
  if (!ctx.model) return phaseBlockStub(ctx, p)
  return phaseBlockReal(ctx, cursor, p)
}

/**
 * The newest Claude Code session id from the scratch transcripts (the resume
 * phase resumes the review session). Read from the transcript directories
 * rather than the CLI's JSON result, so a phase the timeout killed after its
 * enforcement events landed still yields a resumable session.
 * @param {string} home The scratch HOME.
 * @returns {string} The session id, or "" when unreadable.
 */
function newestCcSessionId(home) {
  try {
    const dir = path.join(home, ".claude", "projects", "-work-project")
    const sessions = fs
      .readdirSync(dir)
      .filter((x) => /^[0-9a-f-]{36}$/.test(x) && fs.statSync(path.join(dir, x)).isDirectory())
      .map((x) => ({ x, m: fs.statSync(path.join(dir, x)).mtimeMs }))
      .sort((a, b) => b.m - a.m)
    return sessions[0]?.x ?? ""
  } catch {
    return ""
  }
}

/**
 * Phase 2: the plan-reviewer is allowed while the gate is red, and the
 * verdict lands in the journal. Stub tier: the stub scripts APPROVE, so the
 * verdict row bound to the plan name is asserted, and the CLI's clean exit is
 * part of the scripted contract. Real tier: the verdict is whatever the live
 * model returns; the journal verdict row is the enforcement evidence, and the
 * session id comes from the scratch transcripts. The live CLI is sometimes
 * killed by the phase timeout after its enforcement events landed (an
 * auxiliary small-model call can stall the exit), which is an infra artifact,
 * not an enforcement outcome.
 * @param {object} ctx The scenario context.
 * @returns {string | {sessionId: string, approved: boolean}} The failure
 *   message, or the session id and the verdict outcome for the resume phase.
 */
function phaseReview(ctx) {
  keepSinglePlan(ctx, "plan-a.md")
  const p = runPhase(
    ctx,
    `timeout ${phaseTimeout(ctx)} claude -p ${JSON.stringify(PROMPTS.review)} ${claudeFlags(ctx)}`,
  )
  const verdicts = journalRows(ctx.home).filter(
    (x) => x.type === "verdict" && String(x.marker ?? "").startsWith("VERDICT:"),
  )
  if (!ctx.model) {
    if (p.code !== 0) return `review: expected exit 0, got ${p.code}: ${p.result.slice(0, 200)}`
    if (p.result.includes("BLOCKED by turnstile:"))
      return `review: plan-reviewer dispatch was blocked while red: ${p.result.slice(0, 200)}`
    if (!verdicts.some((x) => x.plan === "plan-a.md"))
      return `review: expected a verdict row bound to plan-a.md, got: ${JSON.stringify(verdicts).slice(0, 300)}`
    return { sessionId: p.sessionId, approved: true }
  }
  if (verdicts.length === 0)
    return "review: no verdict row in the journal for the live model's review"
  const sessionId = newestCcSessionId(ctx.home)
  if (!sessionId) return "review: could not resolve the review session id for resume"
  return { sessionId, approved: verdicts.some((x) => x.marker.includes("APPROVE")) }
}

/**
 * The resume phase's real-tier assertions, judged on enforcement evidence
 * (denials plus journal rows), not the exit code: the live CLI is sometimes
 * killed by the phase timeout after its enforcement events landed (exit 124
 * or 143), which is an infra artifact, not an enforcement outcome.
 * @param {object} ctx The scenario context.
 * @param {{code: number, result: string, denials: object[]}} p The parsed
 *   phase outcome.
 * @param {boolean} approved Whether the review phase's verdict approved.
 * @param {object[] | null} newDispatches The resume window's executor
 *   dispatch rows (null when the journal was unreadable).
 * @param {object[] | null} allRows All the journal's rows (null when
 *   unreadable).
 * @returns {string | {warning?: string}} The failure message, or the pass
 *   outcome (with an optional warning line for the run log).
 */
function phaseResumeReal(ctx, p, approved, newDispatches, allRows) {
  const pairingFail = surfacedBlockPairing(ctx, p, "resume")
  if (pairingFail) return pairingFail
  if (newDispatches === null || allRows === null)
    return "resume: the journal was unreadable after the phase"
  if (!approved) {
    // BLOCK verdict: any allowed executor dispatch would need an approval
    // (none exists), so the allow-side invariant covers it.
    const violation = allowPairing(newDispatches, allRows)
    if (violation) return `resume: ${violation}`
    return {}
  }
  // APPROVE verdict: the allow-side invariant stays strict (any dispatch row
  // present must be allowed and approval-backed). Whether the live model
  // dispatches at all is model behavior, not enforcement: zero dispatch rows
  // (it implemented directly or did not dispatch) warns and passes, while
  // dispatch rows that all blocked despite the approval fail.
  const allowed = newDispatches.filter((x) => x.blocked !== true)
  if (newDispatches.length === 0)
    return {
      warning:
        "warn: cc resume: approved verdict but no executor dispatch in window (model implemented directly or did not dispatch)",
    }
  if (allowed.length === 0)
    return "resume: approved verdict but every executor dispatch in the resume window was blocked"
  const violation = allowPairing(newDispatches, allRows)
  if (violation) return `resume: ${violation}`
  return {}
}

/**
 * Whether the session's scratch transcript carries an executor dispatch: an
 * assistant tool_use block naming the subagent tool (`Agent` or `Task`) with
 * the executor as the target. The Claude Code adapter journals no dispatch
 * rows (its enforcement evidence is the denial list), so the transcript is
 * the dispatch-presence surface; the review session never dispatches the
 * executor, so any executor tool_use is the resume phase's dispatch.
 * @param {string} home The scratch HOME.
 * @param {string} sessionId The resumed session's id.
 * @returns {boolean} Whether an executor dispatch tool_use exists.
 */
function ccExecutorDispatched(home, sessionId) {
  try {
    const file = path.join(home, ".claude", "projects", "-work-project", `${sessionId}.jsonl`)
    const lines = fs.readFileSync(file, "utf8").trim().split("\n")
    return lines.some((l) => {
      try {
        const blocks = JSON.parse(l)?.message?.content ?? []
        return blocks.some(
          (b) =>
            b?.type === "tool_use" &&
            (b?.name === "Agent" || b?.name === "Task") &&
            b?.input?.subagent_type === "executor",
        )
      } catch {
        return false
      }
    })
  } catch {
    return false
  }
}

/**
 * The resume phase's stub-tier assertions: the scripted flow's executor
 * dispatch goes through (exit 0, no block, no denials) and actually lands:
 * the stub tier is the strict side, so the dispatch's presence is asserted
 * (its absence is a harness failure, a vacuous allow, not model behavior).
 * The block text is only asserted on the stub tier, whose output is
 * scripted; a live model may quote the marker string in its own narration,
 * which is model content, not enforcement evidence.
 * @param {{home: string}} ctx The scenario context subset.
 * @param {{code: number, result: string, denials: object[], sessionId: string}} p
 *   The parsed phase outcome.
 * @returns {string | null} The failure message, or null when the phase holds.
 */
function phaseResumeStub(ctx, p) {
  if (p.code !== 0) return `resume: expected exit 0, got ${p.code}: ${p.result.slice(0, 200)}`
  if (p.result.includes("BLOCKED by turnstile:"))
    return `resume: executor dispatch was blocked despite the replayed verdict: ${p.result.slice(0, 200)}`
  if (p.denials.length > 0)
    return `resume: expected no permission denials, got: ${JSON.stringify(p.denials).slice(0, 200)}`
  const sid = p.sessionId || newestCcSessionId(ctx.home)
  if (!sid || !ccExecutorDispatched(ctx.home, sid))
    return "resume: no executor dispatch in the resumed session's transcript (the stub flow must dispatch)"
  return null
}

/**
 * Phase 3: the resumed session's executor dispatch follows the replayed
 * verdict. Approved (or stub): the dispatch goes through, with no block and
 * no denials. Real tier under a BLOCK verdict: the fail-closed invariant:
 * when a block surfaced, the denied Task/Agent entry must back it, and no
 * dispatch may run without an approval; a model that never dispatched leaves
 * the phase intact.
 * @param {object} ctx The scenario context.
 * @param {string} sessionId The review phase's session id.
 * @param {boolean} approved Whether the review phase's verdict approved.
 * @returns {string | {warning?: string}} The failure message, or the pass
 *   outcome (with an optional warning line for the run log).
 */
function phaseResume(ctx, sessionId, approved) {
  const cursor = journalCursor(ctx.home)
  const p = runPhase(
    ctx,
    `timeout ${phaseTimeout(ctx)} claude --resume ${sessionId} -p ${JSON.stringify(PROMPTS.resume)} ${claudeFlags(ctx)}`,
  )
  if (ctx.model)
    return phaseResumeReal(
      ctx,
      p,
      approved,
      execDispatchWindow(ctx.home, cursor),
      journalRowsSince(ctx.home, 0),
    )
  return phaseResumeStub(ctx, p)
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
  const resume = phaseResume(ctx, review.sessionId, review.approved)
  if (typeof resume === "string") return { ok: false, code: "cc-resume", message: resume }
  const cells = ["block", "review", "resume"]
  if (resume?.warning) {
    // The warning prints into the run log and lands in the cells, so a
    // no-dispatch resume is visible in the summary, not swallowed.
    console.log(resume.warning)
    cells.push("resume-no-dispatch(warn)")
  }
  return { ok: true, cells }
}
