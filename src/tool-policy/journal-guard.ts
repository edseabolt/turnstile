/**
 * @fileoverview The journal protected class (`toolPolicy.journalGuard`, default
 * on): a protected-class deny of writes into the metrics directory (the
 * journal and its per-session sinks). Write/edit targets are checked directly
 * (`guardJournalPath`) and bash commands via `guardJournalBashWrite`, which
 * collects redirect/`tee` targets, the `cp`/`mv`/`truncate`/`install`/
 * `rsync`/`ln`/`touch`/`dd of=`/`sed -i` destinations, and the targets inside
 * quoted `sh`/`bash`/`eval` wrapper payloads (journal-guard-specific
 * recursion, depth-capped as a runaway guard; the hands-on ladder's
 * classification is untouched). Unlike the
 * CI/CD class there is no allow-list carve-out: nothing in a session
 * legitimately writes there, and the guard applies to every session including
 * pipeline children (a supervised agent that could rewrite the journal could
 * forge the trust replay restores from). Read-only access is not gated: the
 * collector only ever yields write targets. Documented string-matching
 * limits: relative/variable/tilde targets are not resolved, process
 * substitutions are not parsed as commands (a path fragment inside one may
 * still match as an operand), and `find -exec`/`xargs` payloads are not
 * collected. A match journals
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
} from "./bash-write.ts"
import { isDevOrFdTarget } from "./shell-parse.ts"
import { guardFailOpen, type CompiledRule, type ToolPolicyState } from "./tool-policy-guards.ts"

/** Heads that run a quoted payload string as shell code. */
const SHELL_WRAPPER_HEADS = new Set(["sh", "bash", "eval"])

/** Maximum recursion depth into nested wrapper payloads (`sh -c "sh -c …"`). */
const MAX_WRAPPER_DEPTH = 4

/**
 * True when an operand is a process substitution (`>(…)`/`<(…)`): its inner
 * command is not scanned (a documented limit, pinned by test), so the operand
 * is neither a file destination nor a readable path shape.
 * @param word A tokenized word of the simple command.
 * @returns True when the word opens a process substitution.
 */
function isProcessSubstitution(word: string): boolean {
  return word.startsWith(">(") || word.startsWith("<(")
}

/**
 * Reads the destination-first (`-t DIR` / `--target=DIR`) value from a
 * `cp`/`mv`/`install`/`ln` command: when present, the trailing operands are
 * all sources, so the destination is the flag's value, not the last operand.
 * @param words The tokenized words of the simple command (head included).
 * @returns The target-directory value, or undefined when absent.
 */
function targetDirValue(words: string[]): string | undefined {
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!
    if (w === "-t") return words[i + 1]
    if (w.startsWith("--target=")) return w.slice("--target=".length)
  }
  return undefined
}

/**
 * Collects the destination operands the journal guard denies on, for one
 * non-wrapper simple command: the last non-flag operand of
 * `cp`/`mv`/`truncate`/`install`/`rsync`/`ln` (the destination; the
 * destination-first `-t`/`--target=` form takes the flag's value instead),
 * every non-flag `touch` operand, every non-`/dev` `of=` value of `dd`, and
 * — for a `sed` carrying an in-place flag — every non-flag operand after the
 * first (the script; with `-e`/`-f`-supplied scripts the first file is
 * missed, a documented string-matching limit, not a hole in the redirect/
 * `tee` coverage). Process-substitution operands are not parsed as commands
 * (a path fragment inside one may still match as an operand; pinned by test).
 * @param head The simple command's head word (prefix-stripped).
 * @param words The simple command's tokenized words (head included).
 * @param targets The collector's target list (appended to).
 */
function collectDestinations(head: string, words: string[], targets: string[]): void {
  const operands = words
    .slice(1)
    .filter((w) => !w.startsWith("-") && !isDevOrFdTarget(w) && !isProcessSubstitution(w))
  if (
    head === "cp" ||
    head === "mv" ||
    head === "truncate" ||
    head === "install" ||
    head === "rsync" ||
    head === "ln"
  ) {
    const dir = targetDirValue(words)
    if (dir !== undefined) {
      targets.push(dir)
      return
    }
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
}

/**
 * Collects the write targets ONE simple command names, for the journal guard
 * only: the shared redirect/`tee` targets, the destination families in
 * {@link collectDestinations}, and — journal-guard-specific so the hands-on
 * ladder's behavior is untouched — the targets inside a `sh`/`bash`/`eval`
 * wrapper's quoted payload string, collected recursively (depth-capped;
 * `env sh -c …` is covered because the prefix stripper removes `env`).
 * @param simple One simple command string (already separator-split).
 * @param depth The current wrapper-recursion depth (0 at the top level).
 * @returns The collected write-target strings (`[]` when none).
 */
function collectJournalWriteTargets(simple: string, depth = 0): string[] {
  const targets = collectBashWriteTargets(simple)
  const words = stripPrefixWords(tokenizeWords(simple))
  const head = words[0] ?? ""
  if (SHELL_WRAPPER_HEADS.has(head) && depth < MAX_WRAPPER_DEPTH) {
    for (const word of words.slice(1)) {
      if (word.startsWith("-")) continue
      targets.push(...collectFromCommand(word, depth + 1))
    }
    return targets
  }
  collectDestinations(head, words, targets)
  return targets
}

/**
 * Collects the journal-guard write targets of a full command string (a
 * wrapper payload): separator-split into simple commands, heredoc body
 * simples skipped (stdin data, never writes), each simple collected.
 * @param command The command string to split and collect from.
 * @param depth The wrapper-recursion depth to collect at.
 * @returns The collected write-target strings.
 */
function collectFromCommand(command: string, depth: number): string[] {
  const out: string[] = []
  for (const { simple, body } of splitBashWriteSimples(command)) {
    if (body) continue
    out.push(...collectJournalWriteTargets(simple, depth))
  }
  return out
}

/**
 * Builds the journal protected-class guards bound to the shared state.
 * @param state The shared tool-policy state.
 * @returns `guardJournalPath` (write/edit targets) and
 *     `guardJournalBashWrite` (write-shaped bash redirect/`tee` targets).
 */
export function createJournalGuards(state: ToolPolicyState): {
  guardJournalPath(tool: "write" | "edit", filePath: unknown, sessionID: string): void
  guardJournalBashWrite(tool: "bash" | "shell", command: unknown, sessionID: string): void
} {
  return {
    guardJournalPath: (tool, filePath, sessionID) =>
      guardJournalPath(state, tool, filePath, sessionID),
    guardJournalBashWrite: (tool, command, sessionID) =>
      guardJournalBashWrite(state, tool, command, sessionID),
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
 * Guards bash commands against the journal protected class: a no-op when
 * `journalGuard` is off, the compiled class is empty, or the command is
 * absent/non-string. The caller's write-shape verdict is deliberately NOT
 * consulted: a `sh -c "echo x > <journal>"` payload classifies `none` (the
 * wrapper head has no write shape of its own), yet its inner target is a
 * real write, so every command is collected instead — reads still collect no
 * target, so `cat`/`tail`/`grep` on the journal stay allowed. Per simple
 * command ({@link splitBashWriteSimples}), heredoc body simples are skipped
 * (stdin data, never writes); each collected write target
 * ({@link collectJournalWriteTargets}: redirect targets, `tee` operands, the
 * `cp`/`mv`/`truncate`/`install`/`rsync`/`ln`/`touch`/`dd of=`/`sed -i`
 * destinations, and `sh`/`bash`/`eval` wrapper payloads) is checked against
 * the class; on a match the block row journals and the deliberate
 * `BlockError` throws. Fail-open on an internal error.
 * @param state The shared tool-policy state.
 * @param tool The tool name, recorded in the journal (`"bash"` or `"shell"`).
 * @param command The raw command value from the host payload (`unknown`).
 * @param sessionID The session ID, recorded in journal entries.
 * @throws Error with a `BLOCKED by turnstile:` prefix when a target matches.
 */
export function guardJournalBashWrite(
  state: ToolPolicyState,
  tool: "bash" | "shell",
  command: unknown,
  sessionID: string,
): void {
  try {
    if (!state.config.toolPolicy.journalGuard || state.journalDeny.length === 0) return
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
