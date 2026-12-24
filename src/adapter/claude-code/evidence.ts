/**
 * @fileoverview Claude Code bash-run evidence: the state-free observation arm
 * behind the adapter's `PostToolUse` surface on Bash. Under the same gate the
 * OpenCode producer applies (`isEvidenceObservation`: a strict numeric exit-0
 * on a command matching the compiled `evidencePattern`), a qualifying run
 * journals the OpenCode-shaped evidence row
 * `{type: "evidence", event: "observed", exit}` so the evidence emitter's
 * `exitZeroRuns` counts CC runs; a run with no observable exit journals a
 * diagnosable `evidence-capture-skip` row instead. Never a fabricated
 * observation, and never a row population the OpenCode producer's gate
 * deliberately bounds. Observation never blocks: the arm always allows.
 */

import { ALLOW } from "../core.ts"
import type { GateVerdict } from "../core.ts"
import { isEvidenceObservation } from "../../policy/evidence-hits.ts"
import { evidencePatternOf } from "../../policy/evidence.ts"
import type { TurnstileConfig } from "../../util/types.ts"
import { deriveSessionKey } from "./identity.ts"
import type { ClaudeCodePayload, ShimTelemetryRow } from "./shim.ts"

/** The arm's structural seam: `EnforceDeps` satisfies it; tests pass a stub. */
export interface EvidenceDeps {
  /** The resolved layered config (provides `evidencePattern`). */
  config: TurnstileConfig
  /** Appends one telemetry row to the harness's telemetry sink. */
  journalTelemetry(row: ShimTelemetryRow): void
}

/**
 * The compiled evidence patterns of one process, memoized by config source.
 * The memo matters only for a future long-lived host process that observes
 * many Bash runs in one process: there it bounds the work to one compile and
 * one fallback error row per source. A live CC host spawns one fresh node
 * process per hook invocation, so today the real bound is one compile and
 * one fallback error row per process, i.e. per Bash call.
 */
const patternMemo = new Map<string, RegExp>()

/**
 * Clears the pattern memo. A test seam: the once-per-process compile
 * behavior is observable only from a known-empty memo, so a test resets
 * before asserting instead of depending on run order.
 */
export function resetEvidencePatternMemo(): void {
  patternMemo.clear()
}

/**
 * The memoized `evidencePatternOf`: the first compile of a source in this
 * process journals the fallback error row through the deps on a compile
 * failure; later observations of the same source reuse the compiled pattern
 * silently. On a live CC host (one process per Bash call) the fallback row
 * therefore surfaces once per Bash call, and only once exits are observable
 * (the compile runs after the exit extraction, so a run with no observable
 * exit reports nothing).
 * @param deps The arm's seams (the fallback row's sink, the config source).
 * @returns The compiled evidence pattern.
 */
function compiledEvidencePattern(deps: EvidenceDeps): RegExp {
  const source = deps.config.evidencePattern
  const memoed = patternMemo.get(source)
  if (memoed !== undefined) return memoed
  const compiled = evidencePatternOf(source, (row) => deps.journalTelemetry(row))
  patternMemo.set(source, compiled)
  return compiled
}

/**
 * Extracts a Bash run's exit from a PostToolUse tool_response. Reads `exit`
 * then `exitCode` off an object response; accepts a finite number only,
 * because the shared gate (`isEvidenceObservation`) requires a strict numeric exit,
 * so a numeric string could never journal a row that counts. Deliberately
 * never reads `code`: the Code tool's response uses that key for executed
 * source text, not an exit status. Returns null when no exit is present.
 * @param toolResponse The payload's `tool_response` value (lenient at the wire).
 * @returns The extracted exit, or null when none is observable.
 */
export function bashExitOf(toolResponse: unknown): number | null {
  if (typeof toolResponse !== "object" || toolResponse === null) return null
  const response = toolResponse as { exit?: unknown; exitCode?: unknown }
  if (typeof response.exit === "number" && Number.isFinite(response.exit)) return response.exit
  if (typeof response.exitCode === "number" && Number.isFinite(response.exitCode)) {
    return response.exitCode
  }
  return null
}

/**
 * Reads the dispatched command off the payload's `tool_input`: the `command`
 * string when present, else the empty string (a commandless input can never
 * match the evidence pattern, so the shared gate rejects it).
 * @param payload The host payload (lenient at the wire).
 * @returns The command text, or "".
 */
function commandTextOf(payload: ClaudeCodePayload): string {
  const input = payload.tool_input
  if (typeof input === "object" && input !== null) {
    const command = (input as { command?: unknown }).command
    if (typeof command === "string") return command
  }
  return ""
}

/**
 * The Bash-run observation arm: under the shared evidence gate, journals the
 * OpenCode-shaped evidence row when the payload carries a session identity
 * and the command is a pattern-matching exit-0 run; journals a skip row when
 * no exit is observable or no session identity is present; silently allows
 * everything else (a non-Bash tool is out of contract for the Bash matcher;
 * a gated-out run journals nothing, exactly like the OpenCode producer).
 * Always allows: observation never blocks.
 * @param payload The host payload (lenient at the wire).
 * @param deps The arm's seams.
 * @returns The allow verdict.
 */
export function observeBashRun(payload: ClaudeCodePayload, deps: EvidenceDeps): GateVerdict {
  if (payload.tool_name !== "Bash") return ALLOW
  const sessionKey = deriveSessionKey(payload)
  if (sessionKey === null) {
    deps.journalTelemetry({ type: "evidence-capture-skip", reason: "no-session-identity" })
    return ALLOW
  }
  const exit = bashExitOf(payload.tool_response)
  if (exit === null) {
    deps.journalTelemetry({ type: "evidence-capture-skip", reason: "no-exit-in-tool-response" })
    return ALLOW
  }
  const pattern = compiledEvidencePattern(deps)
  if (!isEvidenceObservation(pattern, commandTextOf(payload), exit)) return ALLOW
  deps.journalTelemetry({ type: "evidence", sessionID: sessionKey, event: "observed", exit })
  return ALLOW
}
