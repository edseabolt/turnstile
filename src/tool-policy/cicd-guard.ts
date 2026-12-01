/**
 * @fileoverview The built-in CI/CD configuration protected class: a
 * default-on guard (`toolPolicy.cicdGuard`) blocking parent writes to CI/CD
 * configuration paths — write/edit targets directly (`guardCicdPath`) and
 * write-shaped bash redirect/`tee` targets via the shared write-shape
 * classification (`guardCicdBashWrite`). Precedence: `cicdAllow` (exemption)
 * is checked before the class; a configured `pathDeny` match still blocks in
 * its own guard (deny wins, journal reasons disjoint). The class enforces
 * regardless of arming (like the denylists); the hook layer exempts
 * registered pipeline children before these guards run (their writes are the
 * approved plan's work). Heredoc body lines are never targets: the bash arm
 * skips the simples marked as body lines (stdin data, never writes), while
 * the heredoc operator-carrying simple itself keeps its redirect/`tee`
 * targets collectable (a heredoc redirect into a protected path is a real
 * file write). A match journals
 * `{type:"blocked", reason:"cicd-guard", rule:<index>, list:<source list>}`
 * and throws the deliberate `BlockError`; every internal failure fails open
 * via the shared `guardFailOpen` tail.
 */

import { BlockError } from "../gates/gates.ts"
import {
  collectBashWriteTargets,
  splitBashWriteSimples,
  type BashWriteVerdict,
} from "./bash-write.ts"
import { guardFailOpen, type CompiledRule, type ToolPolicyState } from "./tool-policy-guards.ts"

/**
 * True when the path matches a `cicdAllow` exemption rule: the allow list is
 * checked before the protected class, so a match allows unconditionally.
 * @param state The shared tool-policy state.
 * @param path The write target path.
 * @returns True when an exemption rule matches.
 */
function matchCicdAllow(state: ToolPolicyState, path: string): boolean {
  return state.cicdAllow.some((rule) => rule.re.test(path))
}

/**
 * Journals the CI/CD block row and throws the deliberate `BlockError` naming
 * the matched target, the source list the matching rule came from, and the
 * `cicdAllow` release.
 * @param state The shared tool-policy state.
 * @param tool The tool name, recorded in the journal entry.
 * @param sessionID The session ID, recorded in the journal entry.
 * @param target The matched write target (named in the error).
 * @param rule The matching protected-class rule (carries its source list).
 * @throws BlockError — the deliberate block (rethrown by the guard's
 *     fail-open wrapper, never swallowed).
 */
function blockCicd(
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
    reason: "cicd-guard",
    rule: rule.index,
    list: rule.list,
  })
  state.journaler.traceEvent("tool-policy", "blocked", `${tool} cicd-guard`, sessionID)
  throw new BlockError(
    `BLOCKED by turnstile: ${tool} blocked: '${target}' matches the protected CI/CD ` +
      `configuration class (toolPolicy.${rule.list}); add a matching toolPolicy.cicdAllow ` +
      `pattern to exempt it`,
  )
}

/**
 * Guards a write/edit target path against the CI/CD protected class: a no-op
 * when `cicdGuard` is off, the compiled class is empty, or the path is
 * absent/non-string (an absent path is normal for the class check — no
 * misconfiguration journal); the allow list is checked first; on a class
 * match the block row journals and the deliberate `BlockError` throws.
 * Fail-open on an internal error.
 * @param state The shared tool-policy state.
 * @param tool The tool name, recorded in the journal (`"write"` or `"edit"`).
 * @param filePath The raw target-path value from the host payload (`unknown`).
 * @param sessionID The session ID, recorded in journal entries.
 * @throws Error with a `BLOCKED by turnstile:` prefix when the class matches.
 */
function guardCicdPath(
  state: ToolPolicyState,
  tool: "write" | "edit",
  filePath: unknown,
  sessionID: string,
): void {
  try {
    if (!state.config.toolPolicy.cicdGuard || state.cicdDeny.length === 0) return
    const path = typeof filePath === "string" ? filePath : ""
    if (path === "" || matchCicdAllow(state, path)) return
    const rule = state.cicdDeny.find((r) => r.re.test(path))
    if (rule) blockCicd(state, tool, sessionID, path, rule)
  } catch (e) {
    guardFailOpen(state, e)
  }
}

/**
 * Guards write-shaped bash commands against the CI/CD protected class: a
 * no-op unless `cicdGuard` is set, the compiled class is non-empty, and the
 * caller's write-shape verdict is not `"none"` (reads never reach a target).
 * Per simple command ({@link splitBashWriteSimples}), heredoc body simples
 * are skipped — their lines are stdin data, the same rule that caps the
 * classifier's verdict, so a heredoc body line's redirect is never collected
 * as a target; the operator-carrying simple itself is not a body line, so a
 * heredoc redirect into a protected path (`cat > f <<EOF`) still blocks.
 * Each collected write target
 * ({@link collectBashWriteTargets}) is checked against the allow list first,
 * then the class; on a match the block row journals and the deliberate
 * `BlockError` throws. Fail-open on an internal error.
 * @param state The shared tool-policy state.
 * @param tool The tool name, recorded in the journal (`"bash"` or `"shell"`).
 * @param command The raw command value from the host payload (`unknown`).
 * @param verdict The caller's write-shape verdict for the command.
 * @param sessionID The session ID, recorded in journal entries.
 * @throws Error with a `BLOCKED by turnstile:` prefix when a target matches.
 */
function guardCicdBashWrite(
  state: ToolPolicyState,
  tool: "bash" | "shell",
  command: unknown,
  verdict: BashWriteVerdict,
  sessionID: string,
): void {
  try {
    if (!state.config.toolPolicy.cicdGuard || state.cicdDeny.length === 0) return
    if (verdict === "none") return
    const text = typeof command === "string" ? command : ""
    if (text === "") return
    for (const { simple, body } of splitBashWriteSimples(text)) {
      if (body) continue
      for (const target of collectBashWriteTargets(simple)) {
        if (matchCicdAllow(state, target)) continue
        const rule = state.cicdDeny.find((r) => r.re.test(target))
        if (rule) blockCicd(state, tool, sessionID, target, rule)
      }
    }
  } catch (e) {
    guardFailOpen(state, e)
  }
}

/**
 * Builds the CI/CD protected-class guards bound to the shared state.
 * @param state The shared tool-policy state.
 * @returns `guardCicdPath` (write/edit targets) and `guardCicdBashWrite`
 *     (write-shaped bash redirect/`tee` targets).
 */
export function createCicdGuards(state: ToolPolicyState): {
  guardCicdPath(tool: "write" | "edit", filePath: unknown, sessionID: string): void
  guardCicdBashWrite(
    tool: "bash" | "shell",
    command: unknown,
    verdict: BashWriteVerdict,
    sessionID: string,
  ): void
} {
  return {
    guardCicdPath: (tool, filePath, sessionID) => guardCicdPath(state, tool, filePath, sessionID),
    guardCicdBashWrite: (tool, command, verdict, sessionID) =>
      guardCicdBashWrite(state, tool, command, verdict, sessionID),
  }
}
