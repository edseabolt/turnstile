/**
 * @fileoverview The journal protected class (`toolPolicy.journalGuard`, default
 * on): a protected-class deny of writes into the metrics directory (the
 * journal and its per-session sinks). Write/edit targets are checked directly
 * (`guardJournalPath`) and write-shaped bash redirect/`tee` targets via the
 * shared write-shape classification (`guardJournalBashWrite`). Unlike the
 * CI/CD class there is no allow-list carve-out: nothing in a session
 * legitimately writes there, and the guard applies to every session including
 * pipeline children (a supervised agent that could rewrite the journal could
 * forge the trust replay restores from). Read-only access is not gated: the
 * guards only ever see write targets. A match journals
 * `{type:"blocked", reason:"journal-guard", rule:<index>, list:"journalGuard"}`
 * and throws the deliberate `BlockError`; every internal failure fails open
 * via the shared `guardFailOpen` tail.
 */

import * as path from "node:path"

import { BlockError } from "../gates/gates.ts"
import {
  collectBashWriteTargets,
  isSedInPlaceFlag,
  splitBashWriteSimples,
  stripPrefixWords,
  tokenizeWords,
  type BashWriteVerdict,
} from "./bash-write.ts"
import { isDevOrFdTarget } from "./shell-parse.ts"
import { guardFailOpen, type CompiledRule, type ToolPolicyState } from "./tool-policy-guards.ts"

/**
 * Collects the write targets ONE simple command names, for the journal guard
 * only: the shared redirect/`tee` targets plus the destinations the shared
 * collector deliberately omits (ambiguous shapes for the hands-on ladder,
 * but unambiguous enough to deny a metrics-directory write): the last
 * non-flag operand of `cp`/`mv`/`truncate` (the destination), every non-flag
 * `touch` operand, every non-`/dev` `of=` value of `dd`, and — for a `sed`
 * carrying an in-place flag — every non-flag operand after the first (the
 * script; with `-e` scripts the first file is missed, a documented
 * string-matching limit, not a hole in the redirect/`tee` coverage).
 * @param simple One simple command string (already separator-split).
 * @returns The collected write-target strings (`[]` when none).
 */
function collectJournalWriteTargets(simple: string): string[] {
  const targets = collectBashWriteTargets(simple)
  const words = stripPrefixWords(tokenizeWords(simple))
  const head = words[0] ?? ""
  const operands = words.slice(1).filter((w) => !w.startsWith("-") && !isDevOrFdTarget(w))
  if (head === "cp" || head === "mv" || head === "truncate") {
    const dest = operands[operands.length - 1]
    if (dest !== undefined) targets.push(dest)
  } else if (head === "touch") {
    targets.push(...operands)
  } else if (head === "dd") {
    for (const w of words.slice(1)) {
      if (w.startsWith("of=") && !w.slice(3).startsWith("/dev/")) targets.push(w.slice(3))
    }
  } else if (head === "sed" && words.slice(1).some(isSedInPlaceFlag)) {
    targets.push(...operands.slice(1))
  }
  return targets
}

/**
 * Builds the journal protected-class guards bound to the shared state.
 * @param state The shared tool-policy state.
 * @returns `guardJournalPath` (write/edit targets) and
 *     `guardJournalBashWrite` (write-shaped bash redirect/`tee` targets).
 */
export function createJournalGuards(state: ToolPolicyState): {
  guardJournalPath(tool: "write" | "edit", filePath: unknown, sessionID: string): void
  guardJournalBashWrite(
    tool: "bash" | "shell",
    command: unknown,
    verdict: BashWriteVerdict,
    sessionID: string,
  ): void
} {
  return {
    guardJournalPath: (tool, filePath, sessionID) =>
      guardJournalPath(state, tool, filePath, sessionID),
    guardJournalBashWrite: (tool, command, verdict, sessionID) =>
      guardJournalBashWrite(state, tool, command, verdict, sessionID),
  }
}

/**
 * Compiles the journal protected class from the journaler's resolved paths:
 * the metrics directory (the journal path's directory), the journal file
 * path, and the per-session sink directory, each as a start-anchored
 * case-insensitive rule whose match must end at a path separator or the end
 * of the target (so `/metrics` never matches `/metrics-other`). Duplicates
 * (the sessions dir always sits inside the metrics dir) are dropped.
 * @param journalPath Absolute path of the shared journal file.
 * @param sessionsDir Absolute path of the per-session journal directory.
 * @returns The compiled rules, one per distinct path.
 */
export function compileJournalPaths(journalPath: string, sessionsDir: string): CompiledRule[] {
  const roots = [...new Set([path.dirname(journalPath), journalPath, sessionsDir])]
  return roots.map((root, index) => ({
    re: new RegExp(`^${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(/|$)`, "i"),
    index,
    source: root,
    list: "journalGuard",
  }))
}

/**
 * Journals the journal-guard block row and throws the deliberate `BlockError`
 * naming the matched target.
 * @param state The shared tool-policy state.
 * @param tool The tool name, recorded in the journal entry.
 * @param sessionID The session ID, recorded in the journal entry.
 * @param target The matched write target (named in the error).
 * @param rule The matching protected-class rule.
 * @throws BlockError: the deliberate block (rethrown by the guard's fail-open
 *     wrapper, never swallowed).
 */
function blockJournalWrite(
  state: ToolPolicyState,
  tool: string,
  sessionID: string,
  target: string,
  rule: CompiledRule,
): never {
  state.journaler.journal({
    type: "blocked",
    sessionID,
    tool,
    reason: "journal-guard",
    rule: rule.index,
    list: rule.list,
  })
  state.journaler.traceEvent("tool-policy", "blocked", `${tool} journal-guard`, sessionID)
  throw new BlockError(
    `BLOCKED by turnstile: ${tool} blocked: '${target}' is inside the metrics directory ` +
      `(toolPolicy.journalGuard); the journal is the trust root replay restores from and is ` +
      `not writable by sessions. Use the TURNSTILE OFF: suspend marker if you must suspend ` +
      `enforcement instead`,
  )
}

/**
 * Guards a write/edit target path against the journal protected class: a
 * no-op when `journalGuard` is off, the compiled class is empty, or the path
 * is absent/non-string; on a match the block row journals and the deliberate
 * `BlockError` throws. Fail-open on an internal error.
 * @param state The shared tool-policy state.
 * @param tool The tool name, recorded in the journal (`"write"` or `"edit"`).
 * @param filePath The raw target-path value from the host payload (`unknown`).
 * @param sessionID The session ID, recorded in journal entries.
 * @throws Error with a `BLOCKED by turnstile:` prefix when the class matches.
 */
export function guardJournalPath(
  state: ToolPolicyState,
  tool: "write" | "edit",
  filePath: unknown,
  sessionID: string,
): void {
  try {
    if (!state.config.toolPolicy.journalGuard || state.journalDeny.length === 0) return
    const target = typeof filePath === "string" ? filePath : ""
    if (target === "") return
    const rule = state.journalDeny.find((r) => r.re.test(target))
    if (rule) blockJournalWrite(state, tool, sessionID, target, rule)
  } catch (e) {
    guardFailOpen(state, e)
  }
}

/**
 * Guards write-shaped bash commands against the journal protected class: a
 * no-op when `journalGuard` is off, the compiled class is empty, or the
 * caller's write-shape verdict is `"none"` (reads never reach a target, so
 * `cat`/`tail`/`grep` on the journal stay allowed). Per simple command
 * ({@link splitBashWriteSimples}), heredoc body simples are skipped (stdin
 * data, never writes); each collected write target
 * ({@link collectJournalWriteTargets}: redirect targets, `tee` operands, and
 * the `cp`/`mv`/`truncate`/`touch`/`dd of=`/`sed -i` destinations) is checked
 * against the class; on a match
 * the block row journals and the deliberate `BlockError` throws. Fail-open on
 * an internal error.
 * @param state The shared tool-policy state.
 * @param tool The tool name, recorded in the journal (`"bash"` or `"shell"`).
 * @param command The raw command value from the host payload (`unknown`).
 * @param verdict The caller's write-shape verdict for the command.
 * @param sessionID The session ID, recorded in journal entries.
 * @throws Error with a `BLOCKED by turnstile:` prefix when a target matches.
 */
export function guardJournalBashWrite(
  state: ToolPolicyState,
  tool: "bash" | "shell",
  command: unknown,
  verdict: BashWriteVerdict,
  sessionID: string,
): void {
  try {
    if (!state.config.toolPolicy.journalGuard || state.journalDeny.length === 0) return
    if (verdict === "none") return
    const text = typeof command === "string" ? command : ""
    if (text === "") return
    for (const { simple, body } of splitBashWriteSimples(text)) {
      if (body) continue
      for (const target of collectJournalWriteTargets(simple)) {
        const rule = state.journalDeny.find((r) => r.re.test(target))
        if (rule) blockJournalWrite(state, tool, sessionID, target, rule)
      }
    }
  } catch (e) {
    guardFailOpen(state, e)
  }
}
