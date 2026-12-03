/**
 * @fileoverview Claude Code enforcement wiring: connects the shim's payload
 * translation to the state cycle and the two-gate profile. One hook payload
 * becomes one locked read-replay-modify-write cycle over the session's sink:
 * the replayed rows rebuild the session's gate state (plan approval, stop
 * continuations), the profile gate runs against it, and the rows the gate
 * earned (credits, continuations) persist before the verdict returns. Every
 * failure path fails open: a null session key, an unusable sink, or a lock
 * that cannot be held allows, with the lock and cycle seams journaling their
 * own telemetry rows.
 */

import * as fs from "node:fs"
import * as path from "node:path"

import type { GateVerdict, HarnessEvent } from "../core.ts"
import { ALLOW } from "../core.ts"
import { CC_SINK_BOUNDS } from "./cc-journal.ts"
import {
  deriveSessionKey,
  identityCycleOpts,
  lifecycleSourceOf,
  transcriptFingerprint,
  type TranscriptStat,
} from "./identity.ts"
import {
  applyVerdictRow,
  planGate,
  reviewGate,
  soleDecomposedPlan,
  type ReviewCapture,
} from "./profile.ts"
import type {
  CcLockOptions,
  LockOverrunRow,
  LockUnavailableRow,
  LockUnsupportedRow,
} from "./lock-acquire.ts"
import { loadCcState, type CcRow, type CycleContext, runStateCycle } from "./state-cycle.ts"
import {
  shortCircuit,
  translatePayload,
  type ClaudeCodePayload,
  type ShimTelemetryRow,
} from "./shim.ts"

/**
 * The telemetry rows the enforcement wiring journals: the shim's rows plus
 * the lock protocol's rows, all delivered to one rotation-bounded sink.
 */
export type EnforceTelemetryRow =
  ShimTelemetryRow | LockOverrunRow | LockUnsupportedRow | LockUnavailableRow

/**
 * The host-facing seams enforcement needs beyond the shim's: where the
 * session's sink lives, what the gates scan and read, and the lock budget.
 * All injected so the wiring stays host-free and testable.
 */
export interface EnforceDeps {
  /** Appends one telemetry row to the family-wide telemetry sink. */
  journalTelemetry(row: EnforceTelemetryRow): void
  /** The session sink file path for a session key, or null when unusable. */
  sinkPath(sessionKey: string): string | null
  /** The absolute plans directory the plan gate scans. */
  plansDir: string
  /** The resolved stop-continuation cap. */
  stopContinuationCap: number
  /** Reads a transcript file's final assistant message text, or null. */
  readFinalAssistantMessage(transcriptPath: string): string | null
  /** Stats a transcript file for the fingerprint, or null when unreadable. */
  transcriptStat(transcriptPath: string): TranscriptStat | null
  /** The lock-acquisition budget in milliseconds. */
  lockBudgetMs: number
}

/**
 * The capabilities digest stamped on every snapshot this profile builds:
 * one stable string naming the two-gate minimal profile, so a sink written
 * under a different profile shape is visible in the header.
 */
export const CC_CAPABILITIES_DIGEST = "cc-minimal-1"

/** The session gate state one cycle rebuilds and extends. */
interface CcSessionState {
  /** The approved plan file name ("" when nothing is approved). */
  approvedPlan: string
  /** The stop-continuation count so far. */
  stopContinuations: number
  /** The rows this cycle's gate earned. */
  newRows: CcRow[]
  /**
   * The verdict the gate returned, initialized to the fail-open allow: a
   * cycle that cannot run (a lock not held) returns without running a gate.
   */
  verdict: GateVerdict
}

/**
 * Reads the dispatch's target subagent type: the PreToolUse Task payload's
 * `tool_input.subagent_type`, or "" when the payload names none.
 * @param payload The host payload (lenient at the wire).
 * @returns The target subagent type, or "".
 */
function subagentTypeOf(payload: ClaudeCodePayload): string {
  const input = payload.tool_input
  if (typeof input !== "object" || input === null) return ""
  const target = (input as { subagent_type?: unknown }).subagent_type
  return typeof target === "string" ? target : ""
}

/**
 * Extracts the review capture a stop-family payload carries: the child
 * output channel, the transcript fallback channel, and whether the surface
 * is a Stop (vs a child result). The transcript channel is surface-scoped: a
 * child result falls back only to the child's own transcript
 * (`agent_transcript_path`), a Stop only to the session transcript
 * (`transcript_path`) — a child result never reads the parent transcript, so
 * a parent-side marker cannot false-PASS a child's review.
 * @param payload The host payload (lenient at the wire).
 * @returns The review capture.
 */
function captureOf(payload: ClaudeCodePayload): ReviewCapture {
  const isStop = payload.hook_event_name === "Stop"
  return {
    output: payload.tool_response ?? payload.output,
    transcriptPath: isStop ? payload.transcript_path : payload.agent_transcript_path,
    isStop,
  }
}

/**
 * Replays one sink row into the session state: a verdict row re-runs the
 * shared applier (fail-open delivery, invalid rows journaled) and restores
 * the approved plan name it captured; a stop-continuation row restores the
 * counter (max-wins, so a partial tail cannot lower it). Gate-credit and
 * unknown row types carry no gate state (forward-compatible replay).
 * @param row The replayed row (lenient at the wire).
 * @param deps The enforcement deps.
 * @param state The session state being rebuilt.
 */
function replayRow(row: CcRow, deps: EnforceDeps, state: CcSessionState): void {
  if (row.type === "verdict") {
    applyVerdictRow(row, { recordCredit: () => {}, journalTelemetry: deps.journalTelemetry })
    if (typeof row.plan === "string" && row.plan !== "") state.approvedPlan = row.plan
    return
  }
  if (row.type === "stop-continuation" && typeof row.count === "number") {
    state.stopContinuations = Math.max(state.stopContinuations, row.count)
  }
}

/**
 * Runs the profile gate for one translated event against the rebuilt state.
 * The gate's credit and continuation seams persist their effects as sink
 * rows, so the next cycle's replay restores them; a verdict approval also
 * captures the sole decomposed plan's name at approval time.
 * @param event The translated harness event.
 * @param payload The host payload (for the review capture channels).
 * @param deps The enforcement deps.
 * @param state The session state (read for approval, extended with rows).
 * @returns The gate's verdict.
 */
function enforceEvent(
  event: HarnessEvent,
  payload: ClaudeCodePayload,
  deps: EnforceDeps,
  state: CcSessionState,
): GateVerdict {
  if (event.kind === "tool" && event.phase === "before") {
    return planGate(event, {
      plansDir: deps.plansDir,
      approvedPlan: state.approvedPlan,
      targetAgent: subagentTypeOf(payload),
      journalTelemetry: deps.journalTelemetry,
    })
  }
  return reviewGate(captureOf(payload), {
    readFinalAssistantMessage: deps.readFinalAssistantMessage,
    recordCredit: (kind, marker) => {
      state.newRows.push(
        kind === "verdict"
          ? { type: "verdict", marker, plan: soleDecomposedPlan(deps.plansDir) }
          : { type: "gate-credit", marker },
      )
    },
    bumpStopContinuations: () => {
      state.stopContinuations += 1
      state.newRows.push({ type: "stop-continuation", count: state.stopContinuations })
      return state.stopContinuations
    },
    stopContinuationCap: deps.stopContinuationCap,
    journalTelemetry: deps.journalTelemetry,
  })
}

/**
 * Builds the telemetry seam the lock options journal through: one arrow
 * shared by every protocol-failure callback (overrun, unsupported platform,
 * unavailable protocol), all rows landing on the same telemetry sink.
 * @param deps The enforcement deps.
 * @returns The row-journaling callback.
 */
function lockTelemetry(
  deps: EnforceDeps,
): (row: LockOverrunRow | LockUnsupportedRow | LockUnavailableRow) => void {
  return (row) => deps.journalTelemetry(row)
}

/**
 * Builds the lock options for one cycle: the budget from the deps, every
 * protocol failure journaled through the telemetry seam.
 * @param deps The enforcement deps.
 * @returns The lock options.
 */
function lockOpts(deps: EnforceDeps): CcLockOptions {
  return {
    budgetMs: deps.lockBudgetMs,
    onOverrun: lockTelemetry(deps),
    onUnsupported: lockTelemetry(deps),
    onUnavailable: lockTelemetry(deps),
  }
}

/**
 * Creates the sink file's parent directory when missing, so a first-use
 * session does not fail open on a nonexistent `sessions/` dir. Fail-open:
 * an uncreatable directory leaves the cycle to the lock's own telemetry.
 * @param file The sink file path.
 */
function ensureSinkDir(file: string): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
  } catch {
    // fail-open: the lock boundary journals the protocol failure
  }
}

/**
 * Computes the transcript fingerprint for a payload: the shared fingerprint
 * over the payload's transcript path and its stat, or "" without a path.
 * @param payload The host payload (lenient at the wire).
 * @param deps The enforcement deps.
 * @returns The fingerprint string ("" when the payload has no transcript).
 */
function fingerprintOf(payload: ClaudeCodePayload, deps: EnforceDeps): string {
  const p = payload.transcript_path
  if (typeof p !== "string" || p === "") return ""
  return transcriptFingerprint(p, deps.transcriptStat(p))
}

/**
 * Enforces one translated payload behind the state cycle: replays the sink
 * into session state, runs the profile gate, persists the earned rows, and
 * returns the verdict. The identity options are computed from an advisory
 * pre-lock load (the cycle re-loads under the lock; the race only affects
 * the rare clear/fork epoch bump). Fail-open: no session key, no sink path,
 * or a lock that cannot be held allows.
 * @param payload The host payload (lenient at the wire).
 * @param event The translated harness event.
 * @param deps The enforcement deps.
 * @returns The enforcement verdict.
 */
function enforceWithState(
  payload: ClaudeCodePayload,
  event: HarnessEvent,
  deps: EnforceDeps,
): GateVerdict {
  const sessionKey = deriveSessionKey(payload)
  const file = sessionKey !== null ? deps.sinkPath(sessionKey) : null
  if (sessionKey === null || file === null) return ALLOW
  ensureSinkDir(file)
  const loaded = loadCcState(file, sessionKey)
  const opts = identityCycleOpts(
    loaded.snapshot,
    lifecycleSourceOf(payload),
    fingerprintOf(payload, deps),
  )
  opts.capabilitiesDigest = CC_CAPABILITIES_DIGEST
  const state: CcSessionState = {
    approvedPlan: "",
    stopContinuations: 0,
    newRows: [],
    verdict: ALLOW,
  }
  const result = runStateCycle(
    file,
    sessionKey,
    opts,
    (ctx: CycleContext) => cycleApply(ctx, payload, event, deps, state),
    CC_SINK_BOUNDS,
    lockOpts(deps),
  )
  return result === null ? ALLOW : state.verdict
}

/**
 * The cycle's modify step, run under the state lock: replays the rows into
 * session state, runs the profile gate, and returns the rows the gate
 * earned for persistence.
 * @param ctx The cycle context (snapshot, replayed rows, allocator).
 * @param payload The host payload (lenient at the wire).
 * @param event The translated harness event.
 * @param deps The enforcement deps.
 * @param state The session state being rebuilt and extended.
 * @returns The new rows to append.
 */
function cycleApply(
  ctx: CycleContext,
  payload: ClaudeCodePayload,
  event: HarnessEvent,
  deps: EnforceDeps,
  state: CcSessionState,
): CcRow[] {
  for (const row of ctx.rows) replayRow(row, deps, state)
  state.verdict = enforceEvent(event, payload, deps, state)
  return state.newRows
}

/**
 * The enforcement entry: the agent-type short-circuit first (before any lock
 * or state load), then translation, then the state-backed profile gates. An
 * unrecognized surface journals and allows (the shim's fail-open contract).
 * @param payload The host payload (lenient at the wire).
 * @param deps The enforcement deps.
 * @returns The enforcement verdict.
 */
export function runHookWithState(payload: ClaudeCodePayload, deps: EnforceDeps): GateVerdict {
  const shorted = shortCircuit(payload, deps)
  if (shorted !== null) return shorted
  const event = translatePayload(payload)
  if (event === null) {
    deps.journalTelemetry({
      type: "error",
      error: `claude-code shim: unrecognized hook_event_name ${JSON.stringify(payload.hook_event_name)}`,
    })
    return ALLOW
  }
  return enforceWithState(payload, event, deps)
}

/**
 * Reads a transcript file's contents for the final-assistant-message parser:
 * an unreadable file is the caller's null path.
 * @param transcriptPath The transcript file path.
 * @returns The file contents, or null when unreadable.
 */
export function readTranscript(transcriptPath: string): string | null {
  try {
    return fs.readFileSync(transcriptPath, "utf8")
  } catch {
    return null
  }
}

/**
 * Stats a transcript file for the fingerprint: size and mtime, or null when
 * the file is unreadable.
 * @param transcriptPath The transcript file path.
 * @returns The stat, or null.
 */
export function statTranscript(transcriptPath: string): TranscriptStat | null {
  try {
    const s = fs.statSync(transcriptPath)
    return { size: s.size, mtimeMs: s.mtimeMs }
  } catch {
    return null
  }
}
