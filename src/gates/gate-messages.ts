/**
 * @fileoverview Shared gate-message builders for the dispatch-domain gates:
 * the cap-block composer (edge-aware parent/child recovery tails) and the
 * gate-unverified refusal renderer with its attribution summary. Extracted
 * from `src/gates/gates-dispatch.ts` so the review gate and the dispatch-budget
 * modules compose the same messages without duplication; `gates-common.ts`
 * keeps its own export list untouched. Pure text: no I/O, no state.
 */

import type { GateState, TurnstileConfig } from "../util/types.ts"
import { waiverStateNote } from "./gates-common.ts"

/**
 * Attribution diagnostic for a gate-unverified refusal: which journaled test
 * executions exist and why none verified the claim. Built by the wiring layer
 * (the only layer that can see the evidence tracker) and consumed by
 * `guardReviewerDispatch` purely for the refusal text and the `searched`
 * journal field: never for the gate decision itself. Lists render in stable
 * order: attributed children first, then unresolved ones, insertion order.
 */
export interface EvidenceSearch {
  /**
   * Child sessions whose executions resolve to the searched parent but fall
   * outside its current task window (the executions are real and attributed;
   * they predate the task the claim belongs to).
   */
  attributed: string[]
  /**
   * Child sessions whose executions cannot be attributed to the searched
   * parent. `reason` is "no parent edge" when no child→parent edge is
   * registered and "edge: <parent>" when the edge resolves to a different
   * parent.
   */
  unresolved: Array<{ session: string; reason: string }>
  /**
   * Whether the searched parent itself carries an in-window hit bucket.
   * Always false on a live gate-unverified block: an in-window direct bucket
   * would have been promoted by the decision-time re-check that precedes the
   * guard. Retained for forensic completeness.
   */
  direct: boolean
}

/**
 * The recovery tail for a cap block on an edge-registered child session. A
 * child never admits a user prompt, so it cannot "wait for new instructions"
 * for a reset that never arrives, instead it ends its turn and reports the
 * escalation payload in its final output, which the task-result delivery
 * surfaces to the parent orchestrator; the parent's next user prompt then
 * releases the child's counters.
 * @param what The escalation payload to report in the child's final output
 *     (the open findings / the repeated agent failures / the stuck pipeline).
 * @returns The child recovery tail, with a leading space.
 */
function childRecoveryTail(what: string): string {
  return ` now: finish your turn and put ${what} in your final output — your delivery reaches the parent orchestrator, and the parent's next user prompt releases your counters; this session never receives user prompts.`
}

/**
 * Composes a cap block message from a site's body, the blocked session's
 * registered edge, and the site's appendix clause. The recovery tail is the
 * parent's wait-for-a-new-prompt clause when the session has no edge
 * (byte-identical to the legacy message) and the child's end-the-turn-and-
 * report clause when it does; the appendix clause (the scoped-waiver
 * allowance or waiver-state note) always stays last. Centralizes the
 * edge ternary so the parent/child split is defined in one place.
 * @param body The site's base message through its escalation payload.
 * @param edge The blocked session's registered parent (undefined when none).
 * @param what The escalation payload named by the child recovery tail.
 * @param parentTail The parent's wait-for-a-new-prompt clause (leading space).
 * @param clause The site's appendix clause, always last.
 * @returns The composed block message.
 */
export function capBlockMessage(
  body: string,
  edge: string | undefined,
  what: string,
  parentTail: string,
  clause: string,
): string {
  return body + (edge ? childRecoveryTail(what) : parentTail) + clause
}

/**
 * Composes the synthetic tool result that replaces a suspended tool call's
 * real output: the model must experience a failed call so it breaks the
 * repetition cycle. The real output is replaced, not appended: an appended
 * note would still hand the model the same successful result. The withheld
 * content is recoverable from the journal/trace only when the trace is on.
 * @param tool The suspended tool's name.
 * @param count The identical-call count that triggered the suspension.
 * @param threshold The configured `loopGuard.tool.threshold`.
 * @returns The synthetic result text.
 */
export function toolLoopSuspendedMessage(tool: string, count: number, threshold: number): string {
  return (
    `[turnstile] loop suspended: this exact ${tool} call has now been made ` +
    `${count} times (threshold ${threshold}) with identical arguments. The ` +
    `result above is withheld. Change the approach: different arguments, a ` +
    `different tool, or stop and report what is blocking you. If this ` +
    `repetition is legitimate, say so explicitly in your output.`
  )
}

/**
 * Composes the dispatch-block message for a gate/verdict loop suspension:
 * names the kind, the cycle count, the threshold, and what kept failing, and
 * routes through the shared cap composer so the edge-aware recovery tails
 * and the waiver-state clause land like any other dispatch block.
 * @param config The resolved plugin configuration (agent names).
 * @param kind The suspended loop kind (`test` or `review`).
 * @param target The observation-time human-readable target render.
 * @param count The recorded cycle count.
 * @param threshold The kind's configured threshold.
 * @param edge The blocked session's registered parent (undefined when none).
 * @param s The parent's gate state (the waiver-state clause).
 * @returns The composed block message.
 */
export function loopSuspendedBlockMessage(
  config: TurnstileConfig,
  kind: "test" | "review",
  target: string,
  count: number,
  threshold: number,
  edge: string | undefined,
  s: GateState,
): string {
  // The loop guard is per-target, not per-member: the scalar primary is the
  // canonical review-loop stage name even when the suspended dispatch was a
  // different reviewer-set member.
  const stage = kind === "test" ? config.agents.executor : config.agents.reviewer
  const what = kind === "test" ? "GATE: FAIL cycles" : "VERDICT: BLOCK verdicts"
  const body =
    `BLOCKED by turnstile: ${kind === "test" ? "gate-fail" : "review-block"} loop ` +
    `suspected — ${count} consecutive ${what} against the same target ` +
    `(${target}) this task (threshold ${threshold}). STOP: do not re-dispatch ` +
    `the ${stage}. The same ${kind === "test" ? "tests kept failing" : "findings keep blocking"}; ` +
    `change the approach or escalate to the user: report the repeated failures`
  const parentTail =
    ` and wait for new instructions (a new user prompt resets the loop ` +
    `guard; raise loopGuard.${kind}.threshold in your config to widen it).`
  return capBlockMessage(
    body,
    edge,
    "the repeated failures",
    parentTail,
    waiverStateNote(s, `the ${stage} stage`),
  )
}

/**
 * The session IDs a gate-unverified refusal searched: the searched parent
 * first, then every child named by the search (attributed, then
 * unresolved, in the search's stable order). IDs only: no command text
 * (redaction contract), so the refusal is forensically reconstructable.
 * @param sessionID The searched parent session ID.
 * @param search The attribution diagnostic.
 * @returns The searched session IDs.
 */
export function searchedSessionIds(sessionID: string, search: EvidenceSearch): string[] {
  return [sessionID, ...search.attributed, ...search.unresolved.map((u) => u.session)]
}

/**
 * Renders the attribution summary of journaled test executions for a
 * gate-unverified refusal: "none" when no execution is on record anywhere
 * for the searched scope; a comma-joined `id (reason)` list when
 * attributable executions exist (attributed children first, then
 * unattributable ones, insertion order); or an unattributable list after a
 * "none —" lead-in when only unattributable children carry executions.
 * Labels stay timestamp-factual: the evidence layer stores execution
 * timestamps only, so an attributed child's executions predate the current
 * task window (a verdict-layer "unwaived" notion would over-claim here).
 * @param search The attribution diagnostic.
 * @returns The summary text.
 */
export function searchSummary(search: EvidenceSearch): string {
  const attributable = search.attributed.map(
    (child) => `${child} (executions predate the current task window)`,
  )
  const unattributable = search.unresolved.map((u) => `${u.session} (${u.reason})`)
  if (attributable.length > 0) return [...attributable, ...unattributable].join(", ")
  if (unattributable.length === 0) return "none"
  const n = unattributable.length
  const was = n === 1 ? "was" : "were"
  const noun = n === 1 ? "session" : "sessions"
  return `none — ${n} child ${noun} with executions ${was} unattributable: ${unattributable.join(", ")}`
}

/**
 * Renders the gate-unverified block message. Without a search context the
 * legacy message renders byte-identical; with one, the searched parent and
 * the attribution summary of the journaled executions are inserted between
 * the finding and the remediation clause.
 * @param config The resolved plugin configuration (agent + waiver marker names).
 * @param sessionID The searched parent session ID.
 * @param search Optional attribution diagnostic.
 * @returns The block message.
 */
export function unverifiedBlockMessage(
  config: TurnstileConfig,
  sessionID: string,
  search?: EvidenceSearch,
): string {
  const finding =
    "BLOCKED by turnstile: reviewer dispatch without gate evidence: a GATE: PASS " +
    "was recorded without a journaled successful test-command execution for this session"
  const remediation =
    `Run the ${config.agents.testRunner} subagent first, or obtain an explicit user waiver ` +
    `(a user prompt this task must contain the literal marker '${config.waiverMarker}' followed by the user's words).`
  if (search === undefined) return `${finding}. ${remediation}`
  return `${finding} (searched ${sessionID}; journaled test executions: ${searchSummary(
    search,
  )}). ${remediation}`
}
