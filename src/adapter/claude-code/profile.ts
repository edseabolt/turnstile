/**
 * @fileoverview Claude Code two-gate minimal profile: the plan gate (a
 * PreToolUse deny on an Agent/task dispatch while a decomposed plan lacks
 * approval) and the review gate (child result/stop marker capture with a
 * size-banded transcript fallback and a stop demand scoped to a marker
 * actually owed, backed by the stop-continuation cap). The plan
 * gate reuses the shared plans-dir scan (`src/gates/plans-scan.ts`) for its
 * `## Decomposition` detection; the marker regexes are imported from
 * `src/markers/markers.ts`, never duplicated. Both gates return
 * `GateVerdict`s: a deliberate `BlockError` maps to a block verdict (the
 * core's before-phase mapping); every internal error is journaled and
 * allows (fail-open).
 */

import { BlockError } from "../../gates/gates.ts"
import { referencedPlans } from "../../gates/plan-gate-status.ts"
import { createPlansScanCache } from "../../gates/plans-scan.ts"
import type { PlansScan } from "../../gates/plans-scan.ts"
import { ENV_KEYS } from "../../config/config.ts"
import { GATE_RE, VERDICT_RE, gateResultOf, verdictResultOf } from "../../markers/markers.ts"
import type { TurnstileConfig } from "../../util/types.ts"
import { ALLOW } from "../core.ts"
import type { GateVerdict, HarnessEvent } from "../core.ts"
import type { ShimTelemetryRow } from "./shim.ts"

/** The largest child payload band parsed directly: 30 KB in bytes. */
export const CC_CAPTURE_MAX_BYTES = 30 * 1024

/** The default stop-continuation cap: re-prompts allowed before a block. */
export const STOP_CONTINUATION_CAP_DEFAULT = 8

/**
 * Resolves the stop-continuation cap from the environment: only plain
 * decimal digits (`/^\d+$/`) greater than zero are accepted; an absent,
 * malformed, or zero value falls back to the default. Env-only by design:
 * the cap is not a `defaultConfig()` key.
 * @param env The process environment (lenient at the wire).
 * @returns The cap as a positive integer.
 */
export function resolveStopContinuationCap(env: NodeJS.ProcessEnv): number {
  const raw = env[ENV_KEYS.ccStopContinuationCap]
  if (raw === undefined || !/^\d+$/.test(raw)) return STOP_CONTINUATION_CAP_DEFAULT
  const parsed = Number(raw)
  return parsed > 0 ? parsed : STOP_CONTINUATION_CAP_DEFAULT
}

/**
 * The deps the plan gate reads. The approved-plan name is the session's
 * recorded approval (captured by the review gate's verdict credit); an
 * empty string means nothing is approved.
 */
export interface PlanGateDeps {
  /** The absolute plans directory to scan for this dispatch. */
  plansDir: string
  /** The approved plan file name, or "" when no approval is recorded. */
  approvedPlan: string
  /**
   * True while the session has seen an approval literal that bound to no
   * plan (the block message names the binding requirement); absent or false
   * leaves the message unchanged.
   */
  unboundApproval?: boolean
  /** The dispatch's target subagent type ("" when the payload names none). */
  targetAgent: string
  /** True while the session holds a credited plan-reviewer verdict approval. */
  hasPlanVerdict: boolean
  /** The dispatch prompt text ("" when the payload carries none). */
  prompt: string
  /**
   * True while the user plan-review pause is pending (the plan-reviewer
   * block arm); absent or false leaves the arm inert.
   */
  planReviewPending?: boolean
  /** The configured plan-review accept literal (the pending block message). */
  planReviewAcceptMarker?: string
  /** The configured plan-review reject literal (the pending block message). */
  planReviewRejectMarker?: string
  /** Appends one telemetry row to the family-wide telemetry sink (telemetry.jsonl). */
  journalTelemetry(row: ShimTelemetryRow): void
}

/**
 * The shared plans-dir scan cache. Only `get(dir)` is called (with an
 * absolute directory from the deps), so the config stub exists solely to
 * satisfy the factory; the scan itself — `## Decomposition` detection,
 * hashing, caching — is the shared plans-scan boundary's, never copied.
 * Exported so the prompt-admission module resolves approval bindings
 * against the same cache instance instead of building a second one.
 */
export const plansScan = createPlansScanCache({ plansDir: "." } as TurnstileConfig)

/**
 * Resolves the plan name a verdict approval captures: the sole decomposed
 * plan in the current scan. Zero or multiple decomposed plans yield ""
 * (the approval stays unnamed), so the plan gate stays red rather than
 * guessing which plan the reviewer approved. An unreadable plans dir also
 * yields "" (the scan's own fail-open contract).
 * @param plansDir The plans directory to scan.
 * @returns The sole decomposed plan name, or "".
 */
export function soleDecomposedPlan(plansDir: string): string {
  try {
    const scan = plansScan.get(plansDir)
    return scan.decomp.size === 1 ? [...scan.decomp][0]! : ""
  } catch {
    return ""
  }
}

/**
 * The plan gate: denies an executor dispatch while a plan in the scanned
 * plans dir carries a `## Decomposition` block and no approval covers it.
 * Two credit channels green the gate before that deny, mirroring the
 * OpenCode dispatch guard (`planGateStatus` in
 * `src/gates/plan-gate-status.ts`): a credited plan-reviewer verdict
 * approval held in the session state, and a dispatch prompt naming exactly
 * one existing decomposed plan the session's approval covers. The gate is
 * executor-scoped, mirroring the OpenCode dispatch guard (the plan-approval
 * and decomposition gates run only on the executor branch): the
 * plan-reviewer dispatch that earns the approval, and every other pipeline
 * stage, dispatch freely. A dispatch of any other tool, an after-phase
 * event, or a plans dir with no decomposed plan allows. An unreadable plans
 * dir fails open (journaled).
 * @param event The harness event to enforce.
 * @param deps The plan-gate deps.
 * @returns The enforcement verdict.
 */
export function planGate(event: HarnessEvent, deps: PlanGateDeps): GateVerdict {
  if (event.kind !== "tool" || event.phase !== "before") return ALLOW
  if (event.toolName !== "Agent" && event.toolName !== "Task") return ALLOW
  try {
    return planGateDecision(deps)
  } catch (e) {
    if (e instanceof BlockError) return { action: "block", message: e.message, gate: e.cause }
    deps.journalTelemetry({ type: "error", error: `claude-code plan gate: ${String(e)}` })
    return ALLOW
  }
}

/**
 * Builds the plan-review-pending block message: the OpenCode pause prose
 * (`planReviewPendingBlockBody` in `src/dispatch/dispatch-guard.ts`), the
 * same second-source precedent the plan-gate block message documents.
 * @param deps The plan-gate deps (the plans dir and the two literals).
 * @returns The block message.
 */
function planReviewPendingMessage(deps: PlanGateDeps): string {
  return (
    `BLOCKED by turnstile: user plan review is enabled (planUserReview) and the planner ` +
    `wrote a plan for this task. Present the plan file(s) under ${deps.plansDir} to ` +
    `the user for review and edits; dispatch this plan-reviewer only after the user's ` +
    `OWN prompt contains ${deps.planReviewAcceptMarker} (accept — the edited file is ` +
    `what the reviewer reads), or ${deps.planReviewRejectMarker} to abort/regenerate ` +
    `without a reviewer round. Do not fabricate or relay these markers.`
  )
}

/**
 * Builds the no-approval block message: the same prose the decision body
 * carried before the credit channels were added (the OpenCode plan gate's
 * block prose, `src/gates/plan-gate-enforce.ts`, `blockPlanGate`, is the
 * second source of the wording). After an unbound approval the message
 * appends the binding clause naming the re-statement shape. The clause's
 * example names the default `PLAN APPROVED:` literal, unlike the
 * approval-time notice, which uses the configured `approvalMarker`: the
 * deps carry no marker today and widening their surface for prose is not
 * worth the coupling, consistent with the default verdict-marker prose the
 * base message already hardcodes.
 * @param deps The plan-gate deps (the plans dir and the unbound flag are
 *     read from them).
 * @returns The block message.
 */
function noPlanApprovalMessage(deps: PlanGateDeps): string {
  const base =
    "BLOCKED by turnstile: no plan approval for the decomposed plan(s) in " +
    `${deps.plansDir}. Dispatch the plan-reviewer subagent first; proceed with ` +
    "executor only after its first line is " +
    "`VERDICT: APPROVE crit=<n> high=<n> med=<n> low=<n>`."
  if (deps.unboundApproval !== true) return base
  return (
    base +
    ` An approval literal was captured earlier, but it named no plan file under ` +
    `${deps.plansDir}, so it bound to nothing. Re-state the approval with the plan ` +
    `filename, for example: PLAN APPROVED: <plan-file>.md.`
  )
}

/**
 * The plan-gate decision body: the pause arm, then executor scoping, then
 * the executor verdict. Split from {@link planGate} so the fail-open tail
 * stays the only try/catch.
 *
 * Note: the block messages paraphrase the OpenCode plan gate's block prose
 * (`src/gates/plan-gate-enforce.ts`, `blockPlanGate`) and the user-review
 * pause prose (`planReviewPendingBlockBody` in
 * `src/dispatch/dispatch-guard.ts`), second sources of the same wording;
 * extracting a shared message builder is left to the session wiring.
 * @param deps The plan-gate deps.
 * @returns The allow verdict, or throws the deliberate block.
 * @throws BlockError when a decomposed plan lacks approval, or when a
 *     plan-reviewer dispatch is attempted while the user plan-review pause
 *     is pending.
 */
function planGateDecision(deps: PlanGateDeps): GateVerdict {
  // The user plan-review pause: while pending, the plan-reviewer dispatch is
  // blocked until the user's own prompt carries an accept or reject literal
  // (fail-toward-strict, consistent with the plan-approval gate it precedes).
  if (deps.targetAgent === "plan-reviewer" && deps.planReviewPending === true) {
    throw new BlockError(planReviewPendingMessage(deps), "plan-gate")
  }
  // Executor-scoped: the plan-reviewer (and any other stage) must be
  // dispatchable while the gate is red, or the approval could never be
  // earned — the same scoping as the OpenCode dispatch guard's executor
  // branch.
  if (deps.targetAgent !== "executor") return ALLOW
  return executorPlanVerdict(deps, plansScan.get(deps.plansDir))
}

/**
 * The executor branch of the plan gate: no decomposed plan or a credited
 * verdict greens the gate (the OpenCode guard's `hasPlanVerdict`
 * short-circuit); otherwise a dispatch prompt naming exactly one existing
 * decomposed plan resolves that plan as active and greens only when the
 * session's approval covers it; with no resolvable mention the bound plan
 * name covers the rest; anything else blocks.
 * @param deps The plan-gate deps.
 * @param scan The current plans-dir scan.
 * @returns The allow verdict, or throws the deliberate block.
 * @throws BlockError when a decomposed plan lacks approval.
 */
function executorPlanVerdict(deps: PlanGateDeps, scan: PlansScan): GateVerdict {
  if (scan.decomp.size === 0) return ALLOW
  if (deps.hasPlanVerdict) return ALLOW
  const active = promptActivePlan(deps.prompt, scan)
  if (active !== "" && active === deps.approvedPlan) return ALLOW
  if (active === "" && deps.approvedPlan !== "" && scan.names.includes(deps.approvedPlan)) {
    return ALLOW
  }
  throw new BlockError(noPlanApprovalMessage(deps), "plan-gate")
}

/**
 * Resolves the single decomposed plan a dispatch prompt names: the prompt's
 * existing plan mentions narrowed to the decomposed ones; zero or multiple
 * distinct decomposed mentions resolve nothing (the strict fallback), so an
 * ambiguous prompt can never green the gate.
 * @param prompt The dispatch prompt text.
 * @param scan The current plans-dir scan.
 * @returns The single named decomposed plan, or "".
 */
function promptActivePlan(prompt: string, scan: PlansScan): string {
  const relevant = referencedPlans(prompt, scan).filter((n) => scan.decomp.has(n))
  return relevant.length === 1 ? relevant[0]! : ""
}

/**
 * One review-gate capture: the child output channel(s) for a child result
 * or stop surface. Both fields are lenient at the wire.
 */
export interface ReviewCapture {
  /** The payload's output: a single message string or a multi-message array. */
  output?: unknown
  /** The `agent_transcript_path` fallback channel. */
  transcriptPath?: unknown
  /** True when the surface is Stop (vs a child result). */
  isStop?: boolean
}

/**
 * The deps the review gate reads. The transcript reader and the credit and
 * continuation seams are injected so the gate stays host-free.
 */
export interface ReviewGateDeps {
  /**
   * Reads a transcript file and returns its final assistant message's
   * text, or null when the file carries none. Never called with a path
   * that is not a non-empty string.
   */
  readFinalAssistantMessage(transcriptPath: string): string | null
  /** Records earned credit for one marker (the gate's or a reviewer's). */
  recordCredit(kind: "gate" | "verdict", marker: string): void
  /** Bumps the session's stop-continuation counter, returning the new count. */
  bumpStopContinuations(): number
  /** The resolved stop-continuation cap. */
  stopContinuationCap: number
  /** True when a child result is pending without its credited marker. */
  stopMarkerOwed: boolean
  /** Appends one telemetry row to the family-wide telemetry sink (telemetry.jsonl). */
  journalTelemetry(row: ShimTelemetryRow): void
}

/**
 * The review gate: captures the child output (directly when the payload is
 * a single message within the 30 KB band, else from the transcript's final
 * assistant message), records credit for a `GATE: PASS` or
 * `VERDICT: APPROVE` marker, and re-prompts or blocks otherwise. The
 * stop-side demand is scoped to a marker actually owed: a stop with no owed
 * marker (no pipeline child has run, every child result was followed by its
 * credited marker, or the gate state is fully green) allows without a fresh
 * restatement, and only a stop with the demand armed consumes a stop
 * continuation; past the cap the block is terminal (never a silent pass).
 * On a stop, an unreadable capture with nothing owed allows, and an
 * unreadable capture with a marker owed consumes a stop continuation (the
 * same bump, cap, and terminal block as the readable owed path); on a child
 * surface an unreadable capture is a re-prompt block.
 * @param capture The capture to enforce.
 * @param deps The review-gate deps.
 * @returns The enforcement verdict.
 */
export function reviewGate(capture: ReviewCapture, deps: ReviewGateDeps): GateVerdict {
  const text = captureText(capture, deps)
  if (text === null) return unreadableVerdict(capture, deps)
  const credits = creditMarkers(text)
  if (credits.length > 0) {
    for (const credit of credits) deps.recordCredit(credit.kind, credit.marker)
    return ALLOW
  }
  if (capture.isStop === true) return stopVerdict(deps)
  return ALLOW
}

/**
 * The unreadable-capture arm: on a child surface the host is re-prompted
 * (the capture channels may yet recover); on a stop the owed check decides,
 * so an unreadable capture with a marker owed consumes a stop continuation
 * (bump, cap, terminal block, the same verdict as the readable owed path)
 * and an unreadable capture with nothing owed allows.
 * @param capture The capture whose channels were unreadable.
 * @param deps The review-gate deps.
 * @returns The re-prompt, continuation/exhaustion, or allow verdict.
 */
function unreadableVerdict(capture: ReviewCapture, deps: ReviewGateDeps): GateVerdict {
  if (capture.isStop !== true) {
    return repromptBlock("neither the payload output nor the agent transcript could be read")
  }
  if (!deps.stopMarkerOwed) return ALLOW
  return stopContinuationVerdict(deps)
}

/**
 * The stop arm of the review gate: a stop with no owed marker is satisfied
 * without a fresh marker restatement (allow); only a stop with the demand
 * armed reaches the stop-continuation verdict, so the counter moves
 * strictly behind the owed check.
 * @param deps The review-gate deps.
 * @returns The allow verdict, or the continuation/exhaustion block verdict.
 */
function stopVerdict(deps: ReviewGateDeps): GateVerdict {
  if (!deps.stopMarkerOwed) return ALLOW
  return stopContinuationVerdict(deps)
}

/**
 * Resolves the text the marker parse runs over: the payload output when it
 * is a single message within the size band, else the transcript's final
 * assistant message (never the whole transcript, so a marker in an earlier
 * message cannot false-PASS). A failed transcript read is journaled and
 * yields null (the re-prompt arm).
 * @param capture The capture to read.
 * @param deps The review-gate deps.
 * @returns The capture text, or null when neither channel is readable.
 */
function captureText(capture: ReviewCapture, deps: ReviewGateDeps): string | null {
  const texts = normalizeOutput(capture.output)
  if (texts.length === 1 && Buffer.byteLength(texts[0]!, "utf8") <= CC_CAPTURE_MAX_BYTES) {
    return texts[0]!
  }
  const transcriptPath = typeof capture.transcriptPath === "string" ? capture.transcriptPath : ""
  if (transcriptPath === "") return null
  deps.journalTelemetry({ type: "capture-fallback", reason: captureFallbackReason(texts) })
  try {
    return deps.readFinalAssistantMessage(transcriptPath)
  } catch (e) {
    deps.journalTelemetry({
      type: "error",
      error: `claude-code review gate: transcript read failed: ${String(e)}`,
    })
    return null
  }
}

/**
 * Names why the direct payload capture was not used (the capture-fallback
 * telemetry row's reason field).
 * @param texts The normalized payload messages.
 * @returns The fallback reason.
 */
function captureFallbackReason(texts: string[]): string {
  if (texts.length === 0) return "no payload output"
  if (texts.length === 1) return "oversized payload output"
  return "multi-message payload output"
}

/**
 * Normalizes the payload output into its message strings: a string is one
 * message; an array contributes its string entries (a multi-message
 * output); anything else is no output.
 * @param output The payload output (lenient at the wire).
 * @returns The message strings.
 */
function normalizeOutput(output: unknown): string[] {
  if (typeof output === "string") return [output]
  if (Array.isArray(output)) return output.filter((t): t is string => typeof t === "string")
  return []
}

/**
 * Finds the credit markers in captured text: the last `GATE: PASS` and the
 * last `VERDICT: APPROVE` match, each classified by the canonical regex's
 * capture group (imported, never duplicated). FAIL/BLOCK matches earn
 * nothing.
 * @param text The captured text to scan.
 * @returns The earned credits (empty when none).
 */
function creditMarkers(text: string): Array<{ kind: "gate" | "verdict"; marker: string }> {
  const credits: Array<{ kind: "gate" | "verdict"; marker: string }> = []
  const gate = lastMatch(text, GATE_RE)
  if (gate !== null && gateResultOf(gate) === "PASS") credits.push({ kind: "gate", marker: gate })
  const verdict = lastMatch(text, VERDICT_RE)
  if (verdict !== null && verdictResultOf(verdict) === "APPROVE") {
    credits.push({ kind: "verdict", marker: verdict })
  }
  return credits
}

/**
 * Returns the last regex match in the text, or null when none. `match`
 * with a global regex never advances `lastIndex`.
 * @param text The text to scan.
 * @param re The marker regex (global).
 * @returns The last match, or null.
 */
function lastMatch(text: string, re: RegExp): string | null {
  const matches = text.match(re)
  return matches !== null && matches.length > 0 ? matches[matches.length - 1]! : null
}

/**
 * The stop-continuation arm: under the cap the block is a re-prompt (the
 * host re-prompts the child to restate its marker); at exhaustion the
 * block is terminal, so a session can never continue silently.
 * @param deps The review-gate deps.
 * @returns The continuation or exhaustion block verdict.
 */
function stopContinuationVerdict(deps: ReviewGateDeps): GateVerdict {
  const count = deps.bumpStopContinuations()
  if (count <= deps.stopContinuationCap) {
    return repromptBlock(
      `no GATE/VERDICT marker in the stop output (stop continuation ${count} of ${deps.stopContinuationCap})`,
    )
  }
  return {
    action: "block",
    gate: "review-gate",
    message:
      `BLOCKED by turnstile: stop-continuation cap (${deps.stopContinuationCap}) exhausted ` +
      "without a marker; the session may not continue silently.",
  }
}

/**
 * Builds the re-prompt block verdict: the host surfaces the message to the
 * child, which emits the marker from the recorded result as the first line
 * of its reply (never a restated copy of an earlier count).
 * @param reason The specific reason the marker was not captured.
 * @returns The block verdict carrying the re-prompt message.
 */
function repromptBlock(reason: string): GateVerdict {
  return {
    action: "block",
    gate: "review-gate",
    message:
      `BLOCKED by turnstile: ${reason}. Emit the required marker from the ` +
      "recorded result as the first line of your reply (`GATE: PASS " +
      "tests=<n> passed=<n> failed=<n>` or `VERDICT: APPROVE crit=<n> " +
      "high=<n> med=<n> low=<n>`). Do not fabricate or copy an earlier count.",
  }
}

/**
 * The deps the verdict applier reads: narrower than {@link ReviewGateDeps},
 * so replay paths can apply verdict rows without the capture seams.
 */
export interface VerdictApplierDeps {
  /** Records earned credit for one marker. */
  recordCredit(kind: "gate" | "verdict", marker: string): void
  /** Appends one telemetry row to the family-wide telemetry sink (telemetry.jsonl). */
  journalTelemetry(row: ShimTelemetryRow): void
}

/** The largest invalid-verdict preview kept in a telemetry row, in chars. */
const INVALID_VERDICT_PREVIEW_CHARS = 200

/**
 * Renders one candidate verdict row for the invalid-verdict telemetry row:
 * a string as-is, anything else as its JSON form. A serialization failure
 * (a circular row) is caught by the applier's fail-open tail.
 * @param row The rejected row.
 * @returns The preview text.
 */
function verdictRowPreview(row: unknown): string {
  if (typeof row === "string") return row
  return JSON.stringify(row) ?? String(row)
}

/**
 * The checked verdict-apply body: a row carrying a string `marker` that
 * matches the canonical verdict regex is valid (credit recorded for APPROVE;
 * a BLOCK row is valid but earns no credit here); anything else is a
 * malformed verdict row, journaled `invalid-verdict` and dropped.
 * @param row The candidate verdict row (lenient at the wire).
 * @param deps The applier deps.
 * @returns Whether the row was a valid verdict.
 */
function applyVerdictRowChecked(row: unknown, deps: VerdictApplierDeps): boolean {
  const marker = (row as { marker?: unknown } | null)?.marker
  if (typeof marker === "string" && marker.match(VERDICT_RE) !== null) {
    if (verdictResultOf(marker) === "APPROVE") deps.recordCredit("verdict", marker)
    return true
  }
  deps.journalTelemetry({
    type: "invalid-verdict",
    marker: verdictRowPreview(row).slice(0, INVALID_VERDICT_PREVIEW_CHARS),
  })
  return false
}

/**
 * The adapter's verdict applier: applies one candidate verdict row (a
 * replayed sink row or a captured marker carrier) with fail-open delivery.
 * A malformed verdict row is recorded (`invalid-verdict`, or `error` when
 * even the recording fails) and dropped, never thrown; delivery continues
 * with the next row.
 * @param row The candidate verdict row (lenient at the wire).
 * @param deps The applier deps.
 * @returns Whether the row was a valid verdict.
 */
export function applyVerdictRow(row: unknown, deps: VerdictApplierDeps): boolean {
  try {
    return applyVerdictRowChecked(row, deps)
  } catch (e) {
    try {
      deps.journalTelemetry({ type: "error", error: `claude-code verdict applier: ${String(e)}` })
    } catch {
      // fail-open delivery: a dead sink never breaks the applier
    }
    return false
  }
}

/**
 * Extracts the final assistant turn's text from a CC transcript's JSONL
 * contents: the last line whose `message.role` is `assistant`, with its
 * `content` rendered (a string as-is; an array as its text blocks joined,
 * plus the string fields of any `SubagentHandback` tool_use input). When
 * that final message carries a `SubagentHandback` tool_use block, the
 * immediately preceding assistant message's text is appended: the handback
 * harness delivers the leg's final prose one assistant turn before the
 * handback call, so that turn is part of the same final turn for capture.
 * Any other final assistant message with no renderable text (for example a
 * Bash tool_use-only turn) yields null rather than falling back to an
 * earlier assistant message: a marker in an earlier message can never be
 * credited outside the handback shape. Malformed lines are skipped; a
 * transcript with no assistant message yields null.
 * @param transcriptJsonl The transcript file contents (JSONL).
 * @returns The final assistant turn text, or null when there is none.
 */
export function finalAssistantMessage(transcriptJsonl: string): string | null {
  let last: RenderedAssistant | null = null
  let prev: RenderedAssistant | null = null
  for (const line of transcriptJsonl.split("\n")) {
    if (line.trim() === "") continue
    const parsed = assistantTextOf(line)
    if (parsed !== null) {
      prev = last
      last = parsed
    }
  }
  if (last === null) return null
  if (!last.hasHandback) return last.text
  return handbackTurnText(last, prev)
}

/**
 * Joins a handback final turn's rendered texts in chronological order: the
 * immediately preceding assistant message's text first, then the handback
 * message's own text. The marker parsing takes the last regex match, so
 * this order makes the newest marker win over an older one quoted in the
 * preceding prose. Pieces join with "\n" so the line-anchored marker
 * regexes keep matching; when neither message rendered any text the result
 * is null.
 * @param last The final assistant message's rendering (handback-bearing).
 * @param prev The preceding assistant message's rendering, or null.
 * @returns The joined turn text, or null when both texts are null.
 */
function handbackTurnText(last: RenderedAssistant, prev: RenderedAssistant | null): string | null {
  const parts = [prev === null ? null : prev.text, last.text].filter((t): t is string => t !== null)
  return parts.length > 0 ? parts.join("\n") : null
}

/**
 * Parses one transcript line into the assistant-message shape, or null when
 * the line is not JSON, not an object, or not an assistant message. The
 * rendered text is null when the assistant message carries no renderable
 * content; "not an assistant line" and "assistant with no text" stay
 * distinct so the caller can stop its scan at the last assistant line.
 * @param line The transcript line to parse.
 * @returns The message shape (`{text, hasHandback}`), or null when not an
 * assistant line.
 */
function assistantTextOf(line: string): RenderedAssistant | null {
  try {
    const v: unknown = JSON.parse(line)
    if (typeof v !== "object" || v === null) return null
    const message = (v as { message?: unknown }).message
    if (typeof message !== "object" || message === null) return null
    const m = message as { role?: unknown; content?: unknown }
    if (m.role !== "assistant") return null
    return renderContent(m.content)
  } catch {
    return null
  }
}

/** One assistant message's rendering: its text and its handback presence. */
interface RenderedAssistant {
  /** The rendered text, or null when nothing rendered. */
  text: string | null
  /** True when the content carries a `SubagentHandback` tool_use block. */
  hasHandback: boolean
}

/**
 * Renders one assistant message's content: a string as-is; an array as its
 * `{type: "text", text}` blocks joined, plus the string fields of any
 * `SubagentHandback` tool_use input; anything else as null. Both rendering
 * concerns (text blocks and handback inputs) live here so a handback
 * report's marker text reaches the capture path without changing marker
 * syntax.
 * @param content The message content (lenient at the wire).
 * @returns The rendering with the text (possibly null) and the handback flag.
 */
function renderContent(content: unknown): RenderedAssistant {
  if (typeof content === "string") return { text: content, hasHandback: false }
  if (!Array.isArray(content)) return { text: null, hasHandback: false }
  return renderBlocks(content)
}

/**
 * Renders an array content's blocks: the text blocks' joined text and the
 * handback inputs' joined text are combined when both exist, joined with
 * "\n" so the line-anchored marker regexes keep matching. `hasHandback`
 * tracks the block's presence, not whether its input rendered anything: a
 * handback block with an empty input still opens the one-message window,
 * because the leg's prose may live in the preceding assistant turn alone.
 * @param content The message content blocks (lenient at the wire).
 * @returns The rendering with the text (possibly null) and the handback flag.
 */
function renderBlocks(content: unknown[]): RenderedAssistant {
  const text = textBlocksText(content)
  const handback = handbackInputsText(content)
  const hasHandback = content.some((block) => isHandbackBlock(block))
  if (text === null) return { text: handback, hasHandback }
  if (handback === null) return { text, hasHandback }
  return { text: `${text}\n${handback}`, hasHandback: true }
}

/**
 * Decides whether one content block is a `SubagentHandback` tool_use block.
 * The exact tool name match keeps the false-positive surface minimal: a
 * `Bash` command string that quotes a marker is never rendered.
 * @param block The content block to check (lenient at the wire).
 * @returns True when the block is a `SubagentHandback` tool_use block.
 */
function isHandbackBlock(block: unknown): boolean {
  if (typeof block !== "object" || block === null) return false
  const b = block as { type?: unknown; name?: unknown }
  return b.type === "tool_use" && b.name === "SubagentHandback"
}

/**
 * Collects an array content's text blocks: each block's `text` string when
 * the block is an object with `type` "text".
 * @param content The message content blocks (lenient at the wire).
 * @returns The text blocks joined, or null when there are none.
 */
function textBlocksText(content: unknown[]): string | null {
  const parts = content
    .map((block) =>
      typeof block === "object" &&
      block !== null &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
        ? (block as { text: string }).text
        : null,
    )
    .filter((t): t is string => t !== null)
  return parts.length > 0 ? parts.join("") : null
}

/**
 * Collects the own string-valued properties of every `SubagentHandback`
 * tool_use input in an array content. A handback block with a missing or
 * non-object input contributes nothing.
 * @param content The message content blocks (lenient at the wire).
 * @returns The handback input strings joined with "\n", or null when there
 * are none.
 */
function handbackInputsText(content: unknown[]): string | null {
  const parts: string[] = []
  for (const block of content) {
    if (!isHandbackBlock(block)) continue
    const input = (block as { input?: unknown }).input
    if (typeof input !== "object" || input === null) continue
    for (const value of Object.values(input)) {
      if (typeof value === "string") parts.push(value)
    }
  }
  return parts.length > 0 ? parts.join("\n") : null
}
