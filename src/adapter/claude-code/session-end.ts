/**
 * @fileoverview Claude Code session-end sweep: the maintenance-only surface
 * the `SessionEnd` hook runs. It applies the shared journal-retention step
 * for the `claude-code` harness (the same host-free `applyRetention` the
 * OpenCode session-end sequence runs, with the same epoch-close primitive so
 * a cut's closed epoch refs reach the anchor fan-out) and nothing else: no
 * enforcement verdict, no state cycle. Fail-open: an internal error journals
 * one `retention:` error row and the surface still exits allow.
 */

import { applyRetention } from "../../journal/retention.mjs"
import { closeEpochInTx } from "../../journal/db-journaler.ts"
import type { JournalStore } from "../../journal/store.ts"
import type { AnchorRef } from "../../util/types.ts"
import { CC_HARNESS } from "./db-state.ts"

/** The seams the sweep runs against; all injected so tests observe without touching the filesystem. */
export interface SessionEndDeps {
  /** The storage port holding the Claude Code journal families. */
  store: JournalStore
  /** The configured retention bounds (the 0/0 defaults make it a no-op). */
  retention: { maxRows: number; maxAgeDays: number }
  /** Journals one telemetry row (an ordinary chained journal row). */
  journalTelemetry(row: { type: string; error?: string }): void
  /** Queues closed-epoch refs on the anchor fan-out; optional (plain deps omit it). */
  queueAnchorRefs?: (refs: ReadonlyArray<AnchorRef>) => void
}

/**
 * Runs the journal-retention maintenance step for the Claude Code harness.
 * Mirrors the OpenCode session-end retention step: the cut closes the
 * family's open epoch inside its write unit and queues the closed epoch's
 * ref, so the caller's anchor drain publishes it. Fail-open: an internal
 * error journals one `retention:` error row and never throws.
 * @param deps The seams the sweep runs against.
 */
export function runSessionEndSweep(deps: SessionEndDeps): void {
  try {
    applyRetention(deps.store, CC_HARNESS, deps.retention, {
      closeEpoch: closeEpochInTx,
      queueRefs: (refs) => deps.queueAnchorRefs?.(refs as ReadonlyArray<AnchorRef>),
    })
  } catch (e) {
    deps.journalTelemetry({ type: "error", error: `retention: ${String(e)}` })
  }
}
