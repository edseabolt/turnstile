/**
 * @fileoverview Producer-identity boundary: a bounded session→model map fed
 * from the host's `message.updated` snapshots, plus the `producerStamp`
 * helper shaping the optional `{host?, model?}` spread the gate/verdict
 * journal rows carry. Pure and fail-open: an unresolvable model or an empty
 * host is omitted from the stamp, never journaled as an empty string, so
 * rows written before the fields existed render unchanged.
 */

import { evictTo } from "../util/bounded.ts"

/** The optional producer-identity fields a gate/verdict journal row carries. */
export interface ProducerStamp {
  /** The execution host hostname; omitted when unknown. */
  host?: string
  /** The producing child's observed model ID; omitted when unresolvable. */
  model?: string
}

/** A bounded session→model map observed from completed assistant turns. */
export interface SessionIdentity {
  /** Records the session's latest observed model ID (no-op when either
   *  argument is empty, so a host snapshot without a model never evicts a
   *  known value nor stores an empty one). */
  record(sessionID: string, modelID: string): void
  /** Returns the session's last recorded model ID, or "" when unrecorded. */
  resolve(sessionID: string): string
}

/**
 * Creates the bounded session→model identity map. Bounded like the other
 * per-session maps (first-insertion eviction via `evictTo`), so a long-lived
 * host cannot grow it unboundedly.
 * @param maxEntries The maximum number of session entries to retain.
 * @returns The identity map.
 */
export function createSessionIdentity(maxEntries: number): SessionIdentity {
  const models = new Map<string, string>()
  return {
    record: (sessionID: string, modelID: string): void => {
      if (sessionID === "" || modelID === "") return
      models.set(sessionID, modelID)
      evictTo(models, maxEntries)
    },
    resolve: (sessionID: string): string => models.get(sessionID) ?? "",
  }
}

/**
 * Shapes the optional producer-identity spread for a gate/verdict journal
 * row: `{}` when the host is unknown (rows stay byte-identical to legacy
 * output), `{host}` when only the host is known, and `{host, model}` when
 * the producing child's model was observed. Empty strings are never
 * journaled — an unresolvable value omits its field.
 * @param host The execution host hostname ("" when unknown).
 * @param model The producing child's observed model ID ("" when unrecorded).
 * @returns The conditional spread.
 */
export function producerStamp(host: string, model: string): ProducerStamp {
  if (host === "") return {}
  if (model === "") return { host }
  return { host, model }
}
