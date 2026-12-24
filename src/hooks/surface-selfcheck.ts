/**
 * @fileoverview Write/edit-surface liveness self-check: a pure, bounded,
 * journal-only state machine that watches the execute.after tool stream for
 * the surface-name drift class: a host that delivers file edits under a tool
 * name the write/edit routing never matches. Two compat rows are emitted,
 * both telemetry only (never a block): a `write-edit-surface-silent` row
 * once a session sees many tool events with zero write/edit-class events,
 * and an `unknown-write-like-tool` row once per unrecognized tool name whose
 * input carries file-ish keys. Wired into `toolHooksAfter` inside the
 * fail-open try; a self-check error is swallowed by the fail-open tail.
 */

import type { Journaler } from "../journal/journal.ts"
import type { ToolHookEvent } from "../util/types.ts"
import { BASH_TOOLS, TASK_TOOLS, WRITE_EDIT_TOOLS } from "./tool-normalize.ts"

/** Tool events a session must see with zero write/edit-class events before
 *  the silent-surface compat row journals. A named constant, not a config
 *  key: the threshold is a drift alarm, never a user-tuned behavior. */
export const SURFACE_SILENCE_THRESHOLD = 25

/** Input keys that make an unknown tool look write-like (file-ish). */
const FILEISH_INPUT_KEYS: ReadonlySet<string> = new Set([
  "path",
  "filePath",
  "patchText",
  "content",
  "newString",
])

/** Bounded per-setup state for the write/edit-surface self-check. */
export interface SurfaceSelfCheckState {
  /** Tool events observed since the last write/edit-class event. */
  seen: number
  /** Whether the silent-surface compat row already journaled (once). */
  silentNoted: boolean
  /** Unknown write-like tool names already noted (once per name). */
  unknownNoted: Set<string>
}

/**
 * Creates the per-setup self-check state.
 * @returns A fresh, empty state.
 */
export function createSurfaceSelfCheckState(): SurfaceSelfCheckState {
  return { seen: 0, silentNoted: false, unknownNoted: new Set() }
}

/**
 * Journals the unknown-write-like-tool compat row for one tool name.
 * @param journaler The telemetry journal writer.
 * @param tool The unrecognized tool name.
 */
function noteUnknownTool(journaler: Journaler, tool: string): void {
  journaler.journal({ type: "compat", event: "unknown-write-like-tool", tool })
}

/**
 * Observes one tool event: a write/edit-class event resets the silence
 * window; any other event advances it (journals the silent-surface row once
 * past the threshold) and runs the unknown-write-like-tool heuristic. Never
 * throws and never blocks; the caller's fail-open catch is the backstop.
 * @param state The per-setup self-check state.
 * @param event The host execute.after tool-hook payload.
 * @param journaler The telemetry journal writer.
 */
export function observeToolEvent(
  state: SurfaceSelfCheckState,
  event: ToolHookEvent,
  journaler: Journaler,
): void {
  const tool = typeof event?.tool === "string" ? event.tool : ""
  if (tool === "") return
  if (WRITE_EDIT_TOOLS.has(tool)) {
    state.seen = 0
    return
  }
  state.seen += 1
  if (state.seen >= SURFACE_SILENCE_THRESHOLD && !state.silentNoted) {
    state.silentNoted = true
    journaler.journal({ type: "compat", event: "write-edit-surface-silent", seen: state.seen })
  }
  if (
    !BASH_TOOLS.has(tool) &&
    !TASK_TOOLS.has(tool) &&
    !state.unknownNoted.has(tool) &&
    hasFileishInput(event)
  ) {
    state.unknownNoted.add(tool)
    noteUnknownTool(journaler, tool)
  }
}

/**
 * Whether the event's input carries at least one file-ish key with a
 * non-`undefined` value (the unknown-tool drift heuristic).
 * @param event The host tool-hook payload.
 * @returns True when a file-ish input key is present.
 */
function hasFileishInput(event: ToolHookEvent): boolean {
  const input = event?.input
  if (input === undefined || input === null || typeof input !== "object") return false
  for (const key of FILEISH_INPUT_KEYS) {
    if ((input as Record<string, unknown>)[key] !== undefined) return true
  }
  return false
}
