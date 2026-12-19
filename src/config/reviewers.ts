/**
 * @fileoverview Reviewer-set boundary: the configured set of reviewer agent
 * names and the one membership test every reviewer-ensemble surface reads.
 * Split from `config.ts` so marker and hook modules can test membership
 * without importing the config composition (which imports the markers
 * boundary): dependencies stay one-way. Pure decision logic; no I/O.
 */

import type { TurnstileAgents } from "../util/types.ts"

/**
 * Identity sentinel for "reviewerSet not configured": `defaultConfig()`
 * stores this exact reference for `agents.reviewerSet`, and derivation fires
 * only when the resolved list is still this reference. `mergeConfig` always
 * stores a fresh array for an explicitly configured list, so a non-empty
 * explicit list is distinguishable from the unset default regardless of its
 * contents. An explicit empty list is not: JSON cannot express this
 * reference, so the shipped example carries an empty one, and derivation
 * treats an empty list as unset (the set can never be empty: the scalar
 * primary is always a member).
 */
export const REVIEWER_SET_UNSET: string[] = []

/**
 * The shipped second ensemble reviewer: the default derivation's second
 * member, matching the shipped `agents/reviewer2.md` subagent definition and
 * the Claude Code adapter's fallback reviewer set (`CC_REVIEWER_AGENTS`).
 */
export const DEFAULT_SECOND_REVIEWER = "reviewer2"

/**
 * The effective reviewer set: a configured non-empty list verbatim, else the
 * default pair derived from the scalar primary and the shipped second
 * reviewer (the unset-sentinel and example-copy shapes). Pure: never
 * mutates; surfaces that read the set before `loadConfig`'s derivation step
 * (or without it) still see the derived default.
 * @param agents The agents block carrying the configured set and the scalar
 *     primary.
 * @returns The effective reviewer-set member names (order-preserving).
 */
export function effectiveReviewerSet(agents: TurnstileAgents): string[] {
  if (agents.reviewerSet.length > 0) return agents.reviewerSet
  const primary = agents.reviewer.trim()
  if (primary === "") return []
  return primary === DEFAULT_SECOND_REVIEWER ? [primary] : [primary, DEFAULT_SECOND_REVIEWER]
}

/**
 * Derives the effective reviewer set in place when the unset sentinel (or an
 * explicit empty list, the example-copy shape) survived the merge: the set is
 * the scalar primary plus the shipped second reviewer. A configured
 * non-empty list is kept, with the scalar primary prepended when absent so
 * the set can never be empty, and
 * deduplicated order-preservingly. Mutates `agents.reviewerSet` in place (the
 * sentinel array itself is replaced, never mutated).
 * @param agents The resolved agents block to update in place.
 */
export function resolveReviewers(agents: TurnstileAgents): void {
  const primary = agents.reviewer.trim()
  const base = effectiveReviewerSet(agents)
  const merged = primary !== "" && !base.includes(primary) ? [primary, ...base] : base
  agents.reviewerSet = merged.filter((name, i) => merged.indexOf(name) === i)
}

/**
 * Whether the given agent name is a member of the effective reviewer set:
 * the one membership test every reviewer-ensemble surface (dispatch
 * counting, identity capture, waiver scoping, marker contracting, verdict
 * attribution, temperature clamps) reads, so no surface hardcodes a
 * reviewer name.
 * @param agents The agents block carrying the reviewer set.
 * @param agent The agent name to test.
 * @returns True when the agent is a configured reviewer.
 */
export function isReviewerAgent(agents: TurnstileAgents, agent: string): boolean {
  return effectiveReviewerSet(agents).includes(agent)
}

/**
 * The single marker-authority predicate: whether the given agent is marker-
 * contracted, meaning a marker-less delivery can trigger a violation. True
 * for bare-output list membership or reviewer-set membership (reviewer-set
 * members are VERDICT-contracted by definition, so a second reviewer needs
 * no `bareOutput` entry). The one predicate every marker-authority surface
 * (bare-output handling, marker-kind authority) reads, so the two never
 * drift.
 * @param agents The agents block carrying the bare-output list and reviewer
 *     set.
 * @param agent The agent name to test.
 * @returns True when the agent is marker-contracted.
 */
export function isMarkerContracted(agents: TurnstileAgents, agent: string): boolean {
  return agents.bareOutput.includes(agent) || isReviewerAgent(agents, agent)
}
