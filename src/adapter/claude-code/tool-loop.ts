/**
 * @fileoverview Claude Code tool-loop arm: the journal-backed enforcement of
 * the shared tool-loop latch decision for the adapter's `PostToolUse` surface
 * (the shipped hook matcher covers Bash). One hook invocation is one node
 * process, so the in-memory counter the OpenCode guard uses is useless here:
 * each observed call journals a lightweight `tool-cycle` row and the count
 * reads back from the session's journal family; the latch reads the prior
 * `blocked` row (reason `tool-loop-suspended`) instead of a counter. Both
 * harnesses share the decision (`evaluateToolLoop`) and the suspension-row
 * shapes (`toolLoopSuspensionRows`) in `src/policy/loop-guard.ts`. Fail-open
 * throughout: every internal error journals `type:"error"` and allows.
 */

import { ALLOW } from "../core.ts"
import type { GateVerdict } from "../core.ts"
import { toolLoopSuspendedMessage } from "../../gates/gate-messages.ts"
import {
  evaluateToolLoop,
  normalizeToolTarget,
  toolLoopSuspensionRows,
} from "../../policy/loop-guard.ts"
import type { EntryFilter, EntryRow } from "../../journal/store.ts"
import type { TurnstileConfig } from "../../util/types.ts"
import { CC_HARNESS } from "./db-state.ts"
import { deriveSessionKey } from "./identity.ts"
import type { ClaudeCodePayload, ShimTelemetryRow } from "./shim.ts"

/**
 * The tail bound on the arm's journal queries (the latch's `blocked` scan and
 * the cycle count's `tool-cycle` scan), newest-first. Bounds the read on a
 * long-lived session; rows older than the tail that match would miss the
 * latch, a bounded risk that self-heals (a re-suspension rewrites the row).
 */
const TAIL_LIMIT = 64

/** The arm's structural seam: `EnforceDeps` satisfies it; tests pass a stub. */
export interface ToolLoopDeps {
  /** The resolved layered config (provides the loopGuard switch and threshold). */
  config: TurnstileConfig
  /** Appends one telemetry row to the harness's telemetry sink. */
  journalTelemetry(row: ShimTelemetryRow): void
  /** The storage port holding the Claude Code journal families. */
  store: { readEntries(filter?: EntryFilter): EntryRow[] }
}

/**
 * Reads one stored row's payload JSON, or null when it does not parse (a
 * malformed row never matches the latch or the count).
 * @param row The stored entry row.
 * @returns The parsed payload, or null.
 */
function payloadOf(row: EntryRow): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(row.payload) as unknown
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/**
 * Decides whether the target is latched: a journaled `blocked` row with the
 * tool-loop reason and the same tool and target hash. The latch is the
 * load-bearing state: a latched target blocks with no journal writes.
 * @param deps The arm's seams.
 * @param sessionKey The session family to scan.
 * @param tool The tool name.
 * @param target The normalized target hash.
 * @returns True when a matching suspension row latches the target.
 */
function latchedSuspension(
  deps: ToolLoopDeps,
  sessionKey: string,
  tool: string,
  target: string,
): boolean {
  const rows = deps.store.readEntries({
    harness: CC_HARNESS,
    family: sessionKey,
    type: "blocked",
    newest: true,
    limit: TAIL_LIMIT,
  })
  return rows.some((row) => {
    const payload = payloadOf(row)
    return (
      payload !== null &&
      payload["reason"] === "tool-loop-suspended" &&
      payload["tool"] === tool &&
      payload["target"] === target
    )
  })
}

/**
 * Counts the session's journaled `tool-cycle` rows matching the tool and
 * target hash (the row just written included).
 * @param deps The arm's seams.
 * @param sessionKey The session family to scan.
 * @param tool The tool name.
 * @param target The normalized target hash.
 * @returns The matching cycle count.
 */
function cycleCount(deps: ToolLoopDeps, sessionKey: string, tool: string, target: string): number {
  const rows = deps.store.readEntries({
    harness: CC_HARNESS,
    family: sessionKey,
    type: "tool-cycle",
    newest: true,
    limit: TAIL_LIMIT,
  })
  return rows.filter((row) => {
    const payload = payloadOf(row)
    return payload !== null && payload["tool"] === tool && payload["target"] === target
  }).length
}

/**
 * The tool-loop arm for the adapter's PostToolUse surface: a latched target
 * blocks with the shared suspension message and no journal writes; otherwise
 * the call is counted (a `tool-cycle` row) and, past the threshold, suspended
 * once with the shared suspension rows and a block verdict. Below the
 * threshold the arm allows and the evidence arm still runs. Fail-open: any
 * internal error journals `type:"error"` and allows.
 * @param payload The host PostToolUse payload (lenient at the wire).
 * @param deps The arm's seams.
 * @returns The enforcement verdict.
 */
export function observeToolLoop(payload: ClaudeCodePayload, deps: ToolLoopDeps): GateVerdict {
  try {
    if (!deps.config.loopGuard.enabled) return ALLOW
    const sessionKey = deriveSessionKey(payload)
    if (sessionKey === null) {
      deps.journalTelemetry({ type: "tool-loop-skip", reason: "no-session-identity" })
      return ALLOW
    }
    const tool = typeof payload.tool_name === "string" ? payload.tool_name : ""
    const target = normalizeToolTarget(tool, payload.tool_input ?? {})
    const threshold = deps.config.loopGuard.tool.threshold
    if (latchedSuspension(deps, sessionKey, tool, target)) {
      return { action: "block", message: toolLoopSuspendedMessage(tool, threshold + 1, threshold) }
    }
    deps.journalTelemetry({ type: "tool-cycle", sessionID: sessionKey, tool, target })
    const decision = evaluateToolLoop(null, cycleCount(deps, sessionKey, tool, target), threshold)
    if (decision.action === "pass") return ALLOW
    for (const row of toolLoopSuspensionRows({
      sessionID: sessionKey,
      tool,
      target,
      count: decision.count,
      threshold,
    })) {
      deps.journalTelemetry(row as unknown as ShimTelemetryRow)
    }
    return { action: "block", message: toolLoopSuspendedMessage(tool, decision.count, threshold) }
  } catch (e) {
    deps.journalTelemetry({ type: "error", error: `claude-code tool loop-guard: ${e}` })
    return ALLOW
  }
}
