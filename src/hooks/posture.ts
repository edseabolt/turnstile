/**
 * @fileoverview Live gate posture surfacing: every journaled gate-state
 * transition arms a pending posture for the parent session, and the context
 * surface consumes it one-shot into the next primary turn. One interception
 * point (the journaler wrap) covers all transition types without touching
 * each mutation site; the pending set holds at most one entry per parent and
 * is consumed on the next context fire. Fail-open: a throwing arm is
 * swallowed and journaled; the wrap never throws.
 */

import type { Journaler } from "../journal/journal.ts"

/**
 * The journaled entry types that mark a gate-state transition and arm a
 * pending posture line: gate and verdict marker credit, plan and plan-review
 * credit, loop-guard suspension, engagement flips, dispatch blocks, and task
 * completion. Error entries are deliberately absent (no recursion when the
 * arm failure path journals).
 *
 * Cross-reference: `STATE_CHANGE_ENTRY_TYPES` in `src/journal/db-journaler.ts`
 * is the smaller set whose append stamps the parent's evidence bundle dirty
 * (the three green-rule dimensions). The deliberate membership difference:
 * `plan-review` arms a posture here but is not a green-rule dimension, so it
 * never stamps the evidence flag; every state-change type is also a
 * transition type.
 */
export const TRANSITION_ENTRY_TYPES: ReadonlySet<string> = new Set([
  "gate",
  "verdict",
  "plan",
  "plan-review",
  "suspended",
  "engagement",
  "blocked",
  "task-complete",
])

/**
 * The pending-posture state shared between the journaler wrap (arming) and
 * the context surface (one-shot consume). Keyed by parent session ID; the
 * set holds at most one entry per parent, so repeated transitions before the
 * next context fire arm once and render one line.
 */
export interface PostureState {
  /** The parents whose next primary turn carries a posture line. */
  pending: Set<string>
  /**
   * Arms a pending posture for a session's parent.
   * @param parentOf The caller's parent resolver (the ledger's).
   * @param sessionID The session whose transition fired.
   */
  arm(parentOf: (sessionID: string | undefined) => string, sessionID: string): void
  /**
   * Consumes the parent's pending posture (one-shot).
   * @param parent The parent session ID.
   * @returns True when a posture was pending and is now consumed.
   */
  consume(parent: string): boolean
}

/**
 * Creates the pending-posture state: an empty per-parent set with the arm
 * and consume operations. `arm` no-ops on an unresolved parent ("") so a
 * transition without a resolvable owner never arms a phantom key.
 * @returns The posture state.
 */
export function createPostureState(): PostureState {
  const pending = new Set<string>()
  return {
    pending,
    arm: (parentOf, sessionID) => {
      const parent = parentOf(sessionID)
      if (parent !== "") pending.add(parent)
    },
    consume: (parent) => pending.delete(parent),
  }
}

/**
 * Wraps a journaler so every journaled gate-state transition arms a pending
 * posture for the entry's session. The original `journal` runs first (the
 * transition is always recorded, even when arming fails); the arm is
 * fail-open: a throw is swallowed and journaled via the ORIGINAL journaler
 * as `{type:"error", error:"posture arm: …"}` (error entries are not
 * transition types, so no recursion). All other journaler members delegate
 * unchanged.
 * @param journaler The journaler to wrap.
 * @param arm The arming callback (resolves the parent and marks it pending).
 * @returns The wrapping journaler.
 */
export function wrapJournalerForPosture(
  journaler: Journaler,
  arm: (sessionID: string) => void,
): Journaler {
  return {
    journalPath: journaler.journalPath,
    harness: journaler.harness,
    store: journaler.store,
    journal: (entry) => {
      journaler.journal(entry)
      try {
        if (typeof entry.sessionID === "string" && TRANSITION_ENTRY_TYPES.has(String(entry.type)))
          arm(entry.sessionID)
      } catch (e) {
        journaler.journal({ type: "error", error: `posture arm: ${e}` })
      }
    },
    traceEvent: (agent, event, detail, sessionID) =>
      journaler.traceEvent(agent, event, detail, sessionID),
    bindAnchorSinks: (sinks) => journaler.bindAnchorSinks(sinks),
    anchor: (trigger, sessionID) => journaler.anchor(trigger, sessionID),
    anchorAsync: (trigger, sessionID) => journaler.anchorAsync(trigger, sessionID),
    queueAnchorRefs: (refs) => journaler.queueAnchorRefs(refs),
    // The state-change listener forwards to the wrapped journaler: the
    // wiring binds the listener after this wrap (on the wrapper), and the
    // wrapped journaler's append path is what invokes it. Without the
    // forwarding setter a listener set on the wrap would never fire.
    set onStateChange(listener: ((sessionID: string) => void) | undefined) {
      journaler.onStateChange = listener
    },
  }
}
