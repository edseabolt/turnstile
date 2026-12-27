/**
 * @fileoverview Claude Code adapter shim core: translates a Claude Code hook
 * payload (PreToolUse, PostToolUse, child result, stop, prompt submit) into
 * the host-free `HarnessEvent`
 * envelope and applies the `agent_type` short-circuit. The short-circuit runs
 * before any state load: an `agent_type` matching no configured name
 * journals an `unmatched-agent-type` telemetry row through the injected deps
 * and allows. The match is namespace-aware: a `turnstile:<stage>` type
 * (the plugin's own namespace) resolves to its configured stage first.
 * The fail-open tail follows the adapter contract: internal errors
 * are journaled and the tool proceeds; only a deliberate
 * `BLOCKED by turnstile:` error propagates. The minimal profile (two gates
 * plus prompt admission and policy injection) is wired in
 * by `enforce.ts` (`runHookWithState`), which reuses this module's
 * translation and short-circuit; this module's entry stays the
 * translation-only path for callers without state seams.
 */

import { BlockError } from "../../gates/gates.ts"
import { DEFAULT_SECOND_REVIEWER } from "../../config/reviewers.ts"
import { ALLOW } from "../core.ts"
import type { GateVerdict, HarnessEvent } from "../core.ts"
import type { TurnstileConfig } from "../../util/types.ts"

/**
 * A Claude Code hook payload, lenient at the wire: only the fields the shim
 * reads are named; everything else passes through untouched inside `payload`.
 */
export interface ClaudeCodePayload {
  /**
   * The hook surface that fired (`PreToolUse`, `PostToolUse`, `SubagentStop`,
   * `Stop`, or `UserPromptSubmit`).
   */
  hook_event_name?: unknown
  /** The tool being dispatched (PreToolUse) or observed (PostToolUse). */
  tool_name?: unknown
  /** The tool's input object (PreToolUse only; carries `subagent_type`). */
  tool_input?: unknown
  /**
   * The subagent type a stop/start surface names at the top level. On
   * PreToolUse the dispatch target lives in `tool_input.subagent_type`
   * instead; see {@link agentTypeOf}.
   */
  agent_type?: unknown
  /**
   * The subagent's final response text a SubagentStop payload carries
   * directly. A capture fallback channel: read only when the payload
   * output and the child transcript yield nothing.
   */
  last_assistant_message?: unknown
  [key: string]: unknown
}

/** Telemetry row recorded when a payload names an unknown agent type. */
export interface UnmatchedAgentTypeRow {
  type: "unmatched-agent-type"
  agentType: string
}

/**
 * Telemetry row recorded when the shim's state cycle cannot complete within
 * its wall-clock budget (the store's serialization wait runs under the same
 * ceiling). The row keeps its historical name so telemetry consumers see one
 * shape across the lock and database eras.
 */
export interface LockOverrunRow {
  type: "lock-overrun"
  /** The budget that was exceeded, in milliseconds. */
  budgetMs: number
  /** The failed cycle's error message, when the failure carried one (a
   * storage fault is diagnosable; a bare give-up carries no field). */
  error?: string
}

/** Telemetry row recording an internal error or an untranslatable payload. */
export interface ShimErrorRow {
  type: "error"
  error: string
}

/**
 * Telemetry row recorded when the review gate leaves the direct payload
 * capture and reads the transcript channel instead (oversized, multi-message,
 * or no usable payload output).
 */
export interface CaptureFallbackRow {
  type: "capture-fallback"
  /** Why the direct capture was not used. */
  reason: string
}

/**
 * Telemetry row recorded when a capture's leg transcript path does not
 * stat. Any stat error journals the row (the stat seam reports null
 * without an error code), so a path that exists but cannot be stat'd
 * (permissions, a non-directory component) is recorded here too; the
 * distinction is carried by the row, not the error class.
 */
export interface LegTranscriptMissingRow {
  type: "leg-transcript-missing"
  /** The payload-named transcript path that does not exist (capped at 200 chars). */
  path: string
}

/** Telemetry row recorded when a verdict row fails validation at the applier. */
export interface InvalidVerdictRow {
  type: "invalid-verdict"
  /** The rejected row (or its preview), kept for diagnosis only. */
  marker: string
}

/** Token-usage row harvested from a session or child transcript. */
export interface CcTokenUsageRow {
  type: "token-usage"
  /** Present on the summary-mode per-harvest rollup row. */
  event?: "session-rollup"
  /** The session family key (also the journal family rule). */
  sessionID: string
  /** The session key itself: CC has no childToParent ledger. */
  parentID: string
  /** The assistant message ID (per-message mode only). */
  messageID?: string
  /** The model identifier from the transcript (per-message mode only). */
  modelID?: string
  /** Always empty: the transcript names no provider. */
  providerID?: string
  tokens: {
    input: number
    output: number
    reasoning: number
    cacheRead: number
    cacheWrite: number
  }
  /** Always 0: the transcript carries no cost. */
  cost: number
}

/** The transcript-harvest cursor: the next harvest resumes from byteOffset. */
export interface CcUsageCursorRow {
  type: "cc-usage-cursor"
  /** The session family key (also the journal family rule). */
  sessionID: string
  /** The transcript path the offset points into. */
  transcriptPath: string
  /** The byte offset just past the last harvested complete line. */
  byteOffset: number
  /** The transcript fingerprint at harvest time (path+size+mtime). */
  fingerprint: string
}

/** Telemetry row recorded when a re-fired child result names a leg already credited. */
export interface LegAlreadyCreditedRow {
  type: "leg-already-credited"
  /** The child transcript path that identifies the credited leg. */
  leg: string
}

/** Telemetry row recording a stop surface's relay-check outcome for a PASS/APPROVE marker. */
export interface StopCreditRelayRow {
  type: "stop-credit-relay"
  /** The credit kind the stop capture carried. */
  kind: "gate" | "verdict"
  /** `relayed` matches the latest child credit; the other outcomes earn nothing. */
  outcome: "relayed" | "no-child-credit" | "marker-mismatch"
}

/** Telemetry row: one observed Bash run's exit (the CC evidence capture). */
export interface EvidenceObservedRow {
  type: "evidence"
  /** The session family key the row folds under (the emitter's shape check). */
  sessionID: string
  event: "observed"
  /** The extracted exit: a finite number, 0 by the shared gate. */
  exit: number
}

/** Telemetry row: a Bash PostToolUse payload that yielded no exit observation. */
export interface EvidenceCaptureSkipRow {
  type: "evidence-capture-skip"
  /** Why no evidence row was journaled. */
  reason: "no-exit-in-tool-response" | "no-session-identity"
}

/**
 * Telemetry row: one observed tool call counted by the adapter's tool-loop
 * guard (the journal-backed cycle counter the latch decision reads). The
 * hashed target never carries path or command text.
 */
export interface ToolCycleRow {
  type: "tool-cycle"
  /** The session family key the row counts under. */
  sessionID: string
  /** The tool name. */
  tool: string
  /** The sha256-16 normalized target hash. */
  target: string
}

/** Telemetry row: a PostToolUse payload the tool-loop guard skipped. */
export interface ToolLoopSkipRow {
  type: "tool-loop-skip"
  /** Why the guard skipped the payload. */
  reason: "no-session-identity"
}

/**
 * Telemetry row recording why a plan approval bound the way it did: appended
 * when the binding resolved through a fallback or resolved nothing (a
 * candidates- or issue-bound approval journals nothing new). Mirrors the
 * OpenCode journal's `plan-binding` entry.
 */
export interface PlanBindingRow {
  type: "plan-binding"
  /** Why the binding resolved as it did (the rule name, or `unbound`). */
  reason: string
  /** The plan names the binding resolved from (the candidates). */
  candidates: string[]
  /** The issue numbers the binding resolved from. */
  issues: string[]
  /** The bound plan name ("" when nothing bound). */
  plan: string
}

/**
 * Telemetry row: one SubagentStop's child→parent attribution linkage, shaped
 * like the OpenCode journal's `child-edge` row so the shared journal
 * attributes the adapter's journaled child executions to the parent task.
 * Attribution telemetry only: the minimal profile consumes no evidence
 * correlation.
 */
export interface ChildEdgeRow {
  type: "child-edge"
  /** The sanitized child leg key (the row's session family). */
  sessionID: string
  /** The parent session key the stop's session resolved to. */
  parent: string
  /** The resolved pipeline stage the child ran as. */
  agent: string
}

/**
 * Every row the shim can journal (telemetry, usage capture, and cursor state).
 */
export type ShimTelemetryRow =
  | UnmatchedAgentTypeRow
  | LockOverrunRow
  | ShimErrorRow
  | CaptureFallbackRow
  | LegTranscriptMissingRow
  | InvalidVerdictRow
  | CcTokenUsageRow
  | CcUsageCursorRow
  | LegAlreadyCreditedRow
  | StopCreditRelayRow
  | EvidenceObservedRow
  | EvidenceCaptureSkipRow
  | ToolCycleRow
  | ToolLoopSkipRow
  | PlanBindingRow
  | ChildEdgeRow

/**
 * Host-facing seams the shim depends on. Injected so tests observe journaling
 * without touching the filesystem; the profile gates extend this interface as
 * enforcement grows.
 */
export interface ShimDeps {
  /**
   * Appends one row to the family-wide telemetry sink (telemetry.jsonl),
   * including the usage capture and cursor rows the token-usage harvest
   * journals.
   */
  journalTelemetry(row: ShimTelemetryRow): void
  /**
   * The stage names the short-circuit matches against; absent falls back
   * to the shipped `CONFIGURED_AGENT_NAMES` (the translation-only path).
   */
  stageNames?: ReadonlySet<string>
}

/**
 * The agent types the pipeline configures. An `agent_type` outside this set
 * is not a pipeline child: the shim journals and allows without loading
 * state. This is the shipped `claude-code/agents/*.md`
 * registration set; the short-circuit's full match set is derived by
 * {@link stageNamesOf}.
 */
export const CONFIGURED_AGENT_NAMES: ReadonlySet<string> = new Set([
  "planner",
  "plan-reviewer",
  "requirements",
  "executor",
  "test-runner",
  "reviewer",
  "reviewer2",
  "debugger",
])

/** The plugin namespace Claude Code prefixes to the pipeline subagents. */
export const CC_PLUGIN_NAMESPACE = "turnstile"

/**
 * The stage names the short-circuit matches against: the shipped pipeline
 * names unioned with the configured agent names (`config.agents` string
 * values, the same source the OpenCode dispatch guard reads). The union
 * keeps every shipped registration name (config.agents alone omits
 * reviewer2) and honors renamed agents.
 * @param config The resolved layered config.
 * @returns The stage-name set.
 */
export function stageNamesOf(config: TurnstileConfig): ReadonlySet<string> {
  return new Set([
    ...CONFIGURED_AGENT_NAMES,
    ...Object.values(config.agents).filter((v): v is string => typeof v === "string"),
  ])
}

/**
 * Resolves a namespaced agent type to its pipeline stage: a type of the
 * form `turnstile:<stage>` (the plugin's own namespace) resolves to
 * `<stage>` when the stage is configured; any other type, including a
 * configured stage under a foreign namespace, returns unchanged.
 * @param agentType The raw agent type from the payload.
 * @param stageNames The configured stage-name set.
 * @returns The resolved stage, or the input unchanged.
 */
export function resolveStage(agentType: string, stageNames: ReadonlySet<string>): string {
  const prefix = `${CC_PLUGIN_NAMESPACE}:`
  if (!agentType.startsWith(prefix)) return agentType
  const stage = agentType.slice(prefix.length)
  return stageNames.has(stage) ? stage : agentType
}

/**
 * The shipped CC reviewer names, the ensemble counter's fallback membership
 * set: the configured reviewer set (`agents.reviewerSet`, the same source
 * every OpenCode ensemble surface reads) decides membership, and this fixed
 * set applies only when a config's effective reviewer set is empty.
 */
export const CC_REVIEWER_AGENTS: ReadonlySet<string> = new Set([
  "reviewer",
  DEFAULT_SECOND_REVIEWER,
])

/**
 * Builds the harness tool event for a PreToolUse payload: a before-phase
 * dispatch of the named tool, no output yet.
 * @param payload The host payload (lenient at the wire).
 * @returns The harness envelope.
 */
function preToolUseEvent(payload: ClaudeCodePayload): HarnessEvent {
  return {
    kind: "tool",
    phase: "before",
    toolName: typeof payload.tool_name === "string" ? payload.tool_name : "",
    toolOutputFidelity: "absent",
    payload,
  }
}

/**
 * Builds the harness tool event for a child-result payload (SubagentStop):
 * an after-phase capture of the dispatched child's output.
 * @param payload The host payload (lenient at the wire).
 * @returns The harness envelope.
 */
function childResultEvent(payload: ClaudeCodePayload): HarnessEvent {
  return {
    kind: "tool",
    phase: "after",
    toolName: "Agent",
    toolOutputFidelity: "full",
    payload,
  }
}

/**
 * Builds the harness tool event for a stop payload: an after-phase capture
 * with no tool output of its own, so the fidelity is `truncated`.
 * @param payload The host payload (lenient at the wire).
 * @returns The harness envelope.
 */
function stopEvent(payload: ClaudeCodePayload): HarnessEvent {
  return {
    kind: "tool",
    phase: "after",
    toolName: "",
    toolOutputFidelity: "truncated",
    payload,
  }
}

/**
 * Builds the harness session event for a UserPromptSubmit payload: a
 * user-authored prompt. The session/prompt envelope is the honest kind, and
 * the CC enforcement path routes it itself (the core's session routing is an
 * OpenCode-wiring concern the CC adapter does not use).
 * @param payload The host payload (lenient at the wire).
 * @returns The harness envelope.
 */
function userPromptSubmitEvent(payload: ClaudeCodePayload): HarnessEvent {
  return { kind: "session", sessionReason: "prompt", payload }
}

/**
 * Builds the harness tool event for a PostToolUse payload: an after-phase
 * capture of the observed tool's response. The evidence arm routes on this
 * envelope (a Bash run's exit observation); the state-backed gates never see
 * it (see `enforce.ts`'s routing).
 * @param payload The host payload (lenient at the wire).
 * @returns The harness envelope.
 */
function postToolUseEvent(payload: ClaudeCodePayload): HarnessEvent {
  return {
    kind: "tool",
    phase: "after",
    toolName: typeof payload.tool_name === "string" ? payload.tool_name : "",
    toolOutputFidelity: "full",
    payload,
  }
}

/**
 * Translates one Claude Code payload into the harness envelope. Surfaces:
 * `PreToolUse`, `PostToolUse`, `SubagentStop`, `Stop`, and
 * `UserPromptSubmit`. An unrecognized hook surface translates to `null`; the
 * caller journals and allows (fail-open), never guessing a surface it does
 * not know.
 * @param payload The host payload (lenient at the wire).
 * @returns The harness envelope, or `null` when the surface is unrecognized.
 */
export function translatePayload(payload: ClaudeCodePayload): HarnessEvent | null {
  const name = typeof payload.hook_event_name === "string" ? payload.hook_event_name : ""
  if (name === "PreToolUse") return preToolUseEvent(payload)
  if (name === "PostToolUse") return postToolUseEvent(payload)
  if (name === "SubagentStop") return childResultEvent(payload)
  if (name === "Stop") return stopEvent(payload)
  if (name === "UserPromptSubmit") return userPromptSubmitEvent(payload)
  return null
}

/**
 * Resolves the payload's agent type: on PreToolUse the dispatch target is
 * `tool_input.subagent_type` (the Task tool's input field); the stop and
 * start surfaces carry it at the top level as `agent_type`, which stays the
 * fallback for any surface. A non-string value is absent, and so is an
 * empty string: the stop surfaces carry `agent_type: ""` on the live host,
 * and the payload must reach the state cycle for the dispatch-queue
 * attribution to run.
 * @param payload The host payload (lenient at the wire).
 * @returns The agent type, or undefined when the payload carries none.
 */
export function agentTypeOf(payload: ClaudeCodePayload): string | undefined {
  if (payload.hook_event_name === "PreToolUse") {
    const input = payload.tool_input
    if (typeof input === "object" && input !== null) {
      const target = (input as { subagent_type?: unknown }).subagent_type
      if (typeof target === "string" && target !== "") return target
    }
  }
  const top = typeof payload.agent_type === "string" ? payload.agent_type : undefined
  return top === "" ? undefined : top
}

/**
 * The agent-type short-circuit, shared by every enforcement path: an
 * `agent_type` matching no configured stage after namespace resolution is
 * not a pipeline child, so the payload journals the telemetry row (with the
 * raw type, so diagnosis keeps the namespace) and allows before any state
 * load. Exported so the state-backed enforcement path reuses the exact
 * decision and row shape instead of duplicating it.
 * @param payload The host payload (lenient at the wire).
 * @param deps The injected host-facing seams.
 * @returns The allow verdict when short-circuited, null otherwise.
 */
export function shortCircuit(payload: ClaudeCodePayload, deps: ShimDeps): GateVerdict | null {
  const agentType = agentTypeOf(payload)
  if (agentType === undefined) return null
  const stageNames = deps.stageNames ?? CONFIGURED_AGENT_NAMES
  const stage = resolveStage(agentType, stageNames)
  if (!stageNames.has(stage)) {
    deps.journalTelemetry({ type: "unmatched-agent-type", agentType })
    return ALLOW
  }
  return null
}

/**
 * Enforces one payload: the `agent_type` short-circuit first (before any
 * state load), then translation. This entry is the translation-only path:
 * callers without state seams (and the contract tests) get translate-and-
 * allow; the state-backed two-gate profile lives in `enforce.ts`.
 * @param payload The host payload (lenient at the wire).
 * @param deps The injected host-facing seams.
 * @returns The enforcement verdict.
 */
function enforcePayload(payload: ClaudeCodePayload, deps: ShimDeps): GateVerdict {
  const shorted = shortCircuit(payload, deps)
  if (shorted !== null) return shorted
  if (translatePayload(payload) === null) {
    deps.journalTelemetry({
      type: "error",
      error: `claude-code shim: unrecognized hook_event_name ${JSON.stringify(payload.hook_event_name)}`,
    })
  }
  return ALLOW
}

/**
 * The shim entry: enforces one payload behind the fail-open tail. An internal
 * error (including a throwing journal sink) journals an error row and allows;
 * a deliberate `BlockError` propagates so the host sees the block.
 * @param payload The host payload (lenient at the wire).
 * @param deps The injected host-facing seams.
 * @returns The enforcement verdict.
 * @throws The deliberate block error when one surfaces from enforcement.
 */
export async function runHook(payload: ClaudeCodePayload, deps: ShimDeps): Promise<GateVerdict> {
  try {
    return enforcePayload(payload, deps)
  } catch (e) {
    if (e instanceof BlockError) throw e
    deps.journalTelemetry({ type: "error", error: `claude-code shim: ${String(e)}` })
    return ALLOW
  }
}
