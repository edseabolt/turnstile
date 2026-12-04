/**
 * @fileoverview Tool-name normalization boundary: the tool-class predicates
 * and the patch-text parsers that absorb host-side tool renames (issue #502:
 * OpenCode v2.4.4 delivers file edits as `tool: "patch"` with a `patchText`
 * apply-patch body instead of `write`/`edit` with `filePath`/`path`). Pure
 * functions only; every guard and both tool-hook routings import from here
 * so a rename is absorbed in exactly one place.
 */

import type { ToolHookEvent } from "../util/types.ts"

/** Tools routed through the write/edit guard path (denylist, secret scan,
 *  hands-on ladder). `patch`/`apply_patch` carry an apply-patch body. */
export const WRITE_EDIT_TOOLS: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "patch",
  "apply_patch",
])

/** Tools routed through the bash/shell guard path. */
export const BASH_TOOLS: ReadonlySet<string> = new Set(["bash", "shell"])

/** Tools routed through the task-dispatch guard path. */
export const TASK_TOOLS: ReadonlySet<string> = new Set(["task", "subagent"])

/**
 * Whether the tool name belongs to the write/edit guard class.
 * @param tool The raw tool name from the host payload.
 * @returns True for `write`, `edit`, `patch`, and `apply_patch`.
 */
export function isWriteEditTool(tool: unknown): boolean {
  return typeof tool === "string" && WRITE_EDIT_TOOLS.has(tool)
}

/**
 * Whether the tool name belongs to the bash/shell guard class.
 * @param tool The raw tool name from the host payload.
 * @returns True for `bash` and `shell`.
 */
export function isBashTool(tool: unknown): boolean {
  return typeof tool === "string" && BASH_TOOLS.has(tool)
}

/**
 * Whether the tool name belongs to the task-dispatch guard class.
 * @param tool The raw tool name from the host payload.
 * @returns True for `task` and `subagent`.
 */
export function isTaskTool(tool: unknown): boolean {
  return typeof tool === "string" && TASK_TOOLS.has(tool)
}

/** Matches an apply-patch file header: `*** Add File: <path>`,
 *  `*** Update File: <path>`, or `*** Delete File: <path>`. */
// prettier-ignore
const PATCH_FILE_HEADER_RE = /^\*{3} (?:Add|Update|Delete) File: (.+)$/

/** Matches the apply-patch rename target line: `*** Move to: <path>`
 *  (paired with the preceding `*** Update File:` header; the move target is
 *  the path actually written). */
// prettier-ignore
const PATCH_MOVE_RE = /^\*{3} Move to: (.+)$/

/**
 * Parses the target file paths out of an apply-patch body: one target per
 * `*** Add/Update/Delete File:` header, plus the `*** Move to:` rename
 * target when one follows an `Update File:` header. Order-preserving and
 * deduped. Total: a non-string or absent body yields `[]`, never throws.
 * @param patchText The raw `patchText` value from the host payload.
 * @returns The target paths, in first-appearance order, deduped.
 */
export function patchTargets(patchText: unknown): string[] {
  if (typeof patchText !== "string" || patchText === "") return []
  const targets: string[] = []
  // Split tolerates CRLF bodies (a Windows-authored patch carries \r\n) and
  // the captured paths are trimmed so trailing whitespace cannot bypass a
  // denylist rule that regex-tests the raw path string.
  for (const line of patchText.split(/\r?\n/)) {
    const header = PATCH_FILE_HEADER_RE.exec(line)
    if (header) {
      // The capture group is non-optional, so a match always carries the path.
      const target = (header[1] as string).trim()
      if (!targets.includes(target)) targets.push(target)
      continue
    }
    // The rename form carries no " File: " suffix; the move target is the
    // path the patch writes, so it joins the target set alongside the
    // preceding Update File source path.
    const move = PATCH_MOVE_RE.exec(line)
    const moved = (move?.[1] ?? "").trim()
    if (move && !targets.includes(moved)) targets.push(moved)
  }
  return targets
}

/**
 * Collects the added lines of an apply-patch body (the new content the
 * secret scan needs): lines starting with `+` but not the `+++ ` file
 * header. Total: a non-string or absent body yields `""`, never throws.
 * @param patchText The raw `patchText` value from the host payload.
 * @returns The added lines, "\n"-joined.
 */
export function patchAddedLines(patchText: unknown): string {
  if (typeof patchText !== "string" || patchText === "") return ""
  const added: string[] = []
  for (const line of patchText.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++ ")) added.push(line)
  }
  return added.join("\n")
}

/**
 * Resolves the target paths a write/edit-class event touches: the single
 * `filePath ?? path` value for `write`/`edit` (a non-string or absent value
 * degrades to `undefined` so the guards keep journaling their empty-input
 * misconfiguration telemetry), or the parsed patch targets for
 * `patch`/`apply_patch`.
 * @param event The host tool-hook payload.
 * @returns The target-path values (raw for write/edit; strings for patch).
 */
export function writeEditTargets(event: ToolHookEvent): Array<string | undefined> {
  const tool = event?.tool
  if (tool === "patch" || tool === "apply_patch") return patchTargets(event?.input?.patchText)
  const raw = event?.input?.filePath ?? event?.input?.path
  return [typeof raw === "string" ? raw : undefined]
}

/**
 * Resolves the scannable content a write/edit-class event introduces: the
 * `content` of a write, the `newString` of an edit, or the added lines of a
 * patch body (`oldString` is text already on disk and is never scanned).
 * @param event The host tool-hook payload.
 * @returns The content payload for the secret scan (`undefined` when none).
 */
export function writeEditSecretPayload(event: ToolHookEvent): unknown {
  if (event?.input?.content !== undefined) return event.input.content
  if (event?.input?.newString !== undefined) return event.input.newString
  if (event?.tool === "patch" || event?.tool === "apply_patch") {
    return patchAddedLines(event?.input?.patchText)
  }
  return undefined
}
