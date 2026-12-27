/**
 * @fileoverview Loop-guard boundary: per-kind cycle counting with normalized
 * targets for the three loop kinds: identical tool calls per session
 * (`tool`), same-target GATE: FAIL cycles per task (`test`), and same-marker
 * VERDICT: BLOCK cycles per task (`review`). In-memory and bounded (the same
 * `maxSessions` LRU bound the evidence tracker uses), pure w.r.t. journal/fs
 * apart from the hashing helpers; the journal rows are written by the
 * observation and enforcement surfaces, never here. Targets are hashed
 * (`sha256Hex16`) so journal rows never carry path or command text (the
 * redaction contract); the human-readable render lives only in memory for
 * the block message. Never throws: every method is total.
 *
 * Counter lifetimes: `tool` counters key the calling session (child or
 * parent) and die by LRU eviction or an explicit `clearKind("tool", …)`;
 * `test`/`review` counters key the parent and clear on the task-scope reset
 * (`clearTaskScoped`) and on the kind's success flip (`clearKind`).
 */

import { sha256Hex16 } from "../journal/chain.ts"
import type { TurnstileConfig } from "../util/types.ts"

/** The three loop kinds the guard counts. */
export type LoopKind = "tool" | "test" | "review"

/** One recorded same-target cycle for a session and kind. */
export interface LoopCycle {
  /** The normalized target hash (journaled; never path/command text). */
  target: string
  /** Human-readable target render (message only, never journaled). */
  text: string
  /** Cycle count for this target within the counter's lifetime. */
  count: number
}

/** The loop-guard counter service consumed by the observation/enforcement surfaces. */
export interface LoopGuard {
  /**
   * Records one same-target cycle of the given kind; returns the count after
   * the call (an absent target inserts with count 1).
   * @param kind The loop kind to count under.
   * @param sessionID The counting session (the calling session for `tool`,
   *     the parent for `test`/`review`).
   * @param cycle The cycle to record (`count` is ignored; the store owns it).
   * @returns The count after the call.
   */
  recordCycle(kind: LoopKind, sessionID: string, cycle: LoopCycle): number
  /**
   * Test-kind snapshot semantics: the first call for the session stores
   * `cycle.target` as the cycle series' snapshot and starts the count at 1;
   * a later call whose hash equals the snapshot increments the count; a
   * later call whose hash differs is skipped (no increment, no re-key:
   * a genuinely different target is not evidence of the same loop, and
   * re-keying on drift would let an alternating loop evade). Returns the
   * count after the call.
   * @param sessionID The parent session the series is keyed on.
   * @param cycle The recomputed cycle for this FAIL observation.
   * @returns The count after the call.
   */
  recordTestCycle(sessionID: string, cycle: LoopCycle): number
  /** Clears the gate/verdict kinds' counters for the parent (task reset). */
  clearTaskScoped(sessionID: string): void
  /** Clears one kind's counters (the kind's success flip / session end). */
  clearKind(kind: LoopKind, sessionID: string): void
  /** The live cycle for the session and kind, or null when uncounted. */
  cycle(kind: LoopKind, sessionID: string): LoopCycle | null
  /**
   * The live cycle for one specific target, or null when that target is
   * uncounted for the session and kind. The per-target lookup the tool-loop
   * latch reads: a cycle whose count is past the threshold latches the
   * target (no re-count, no further suspension rows).
   * @param kind The loop kind to look up under.
   * @param sessionID The counting session.
   * @param target The normalized target hash.
   * @returns The live cycle, or null when uncounted.
   */
  cycleFor(kind: LoopKind, sessionID: string, target: string): LoopCycle | null
}

/** The per-kind store: session → target hash → live cycle. */
type CycleStore = Map<string, Map<string, LoopCycle>>

/**
 * Deterministic JSON serialization of an args value: object keys are
 * recursively sorted (so key order in the host's args object never splits
 * one logical call into two targets), arrays keep order, and non-JSON
 * values are stringified.
 * @param value The value to serialize.
 * @returns The stable serialization text.
 */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(String(value))
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`
  const record = value as Record<string, unknown>
  // `undefined` properties are skipped (JSON.stringify semantics): a host
  // args object carrying an explicit `extra: undefined` is the same logical
  // call as one without the key.
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort()
  const body = keys.map((k) => `${JSON.stringify(k)}:${stableJson(record[k])}`).join(",")
  return `{${body}}`
}

/**
 * Normalizes one tool call into its target hash: tool name + stable-serialized
 * arguments, hashed. Exact-args-identical: any value difference changes the
 * hash (conservative, low false positives); a key-order difference does not.
 * @param tool The tool name.
 * @param args The tool-call arguments (any shape; non-objects stringify).
 * @returns The sha256-16 target hash.
 */
export function normalizeToolTarget(tool: string, args: unknown): string {
  return sha256Hex16(`${tool}\u0000${stableJson(args ?? {})}`)
}

/**
 * Normalizes a test-kind target: the deduped, sorted union of the touched
 * change-set paths and executed test tokens, hashed; empty falls back to the
 * gate-marker text. Hashed so journal rows never carry path text.
 * @param testFiles The executed test-file tokens.
 * @param touchedFiles The touched change-set paths.
 * @param marker The gate-marker text (the empty-set fallback).
 * @returns The sha256-16 target hash.
 */
export function normalizeTarget(
  testFiles: readonly string[],
  touchedFiles: readonly string[],
  marker: string,
): string {
  const tokens = [...new Set([...touchedFiles, ...testFiles])].filter((t) => t !== "").sort()
  const text = tokens.length > 0 ? tokens.join("\u0000") : marker
  return sha256Hex16(text)
}

/**
 * Normalizes a review-kind target: the deduped, sorted BLOCK marker set,
 * hashed. Identical markers from both ensemble reviewers hash to one target
 * (the merge-rule proxy; findings-level keying needs a parse contract that
 * does not exist today).
 * @param blockMarkers The BLOCK marker texts observed this round.
 * @returns The sha256-16 target hash.
 */
export function normalizeReviewTarget(blockMarkers: readonly string[]): string {
  return sha256Hex16([...new Set(blockMarkers)].sort().join("\u0000"))
}

/**
 * Renders the human-readable test-kind target for the block message: up to
 * the first three sorted tokens joined with ", ", or the fixed phrase when
 * both sets are empty. Call-site text only; the journal row carries the hash.
 * @param testFiles The executed test-file tokens.
 * @param touchedFiles The touched change-set paths.
 * @returns The render text.
 */
export function describeTarget(
  testFiles: readonly string[],
  touchedFiles: readonly string[],
): string {
  const tokens = [...new Set([...touchedFiles, ...testFiles])].filter((t) => t !== "").sort()
  if (tokens.length === 0) return "the same gate marker"
  return tokens.slice(0, 3).join(", ")
}

/**
 * Renders the human-readable review-kind target (fixed phrase).
 * @returns The render text.
 */
export function describeReviewTarget(): string {
  return "an identical VERDICT: BLOCK verdict"
}

/**
 * Renders the human-readable tool-kind target for the block message.
 * @param tool The tool name.
 * @returns The render text.
 */
export function describeToolTarget(tool: string): string {
  return `the same ${tool} call with identical arguments`
}

/**
 * Records one cycle into a kind's store (shared by `recordCycle` and the
 * equal-hash arm of `recordTestCycle`): an absent target inserts with count
 * 1, a present one increments.
 * @param store The kind's session → target → cycle store.
 * @param sessionID The counting session.
 * @param cycle The cycle to record.
 * @param bound The LRU cap applied to the session map after the write.
 * @returns The count after the call.
 */
function recordInto(store: CycleStore, sessionID: string, cycle: LoopCycle, bound: number): number {
  let targets = store.get(sessionID)
  if (targets === undefined) {
    targets = new Map()
    store.set(sessionID, targets)
  }
  const existing = targets.get(cycle.target)
  const count = (existing?.count ?? 0) + 1
  targets.set(cycle.target, { target: cycle.target, text: cycle.text, count })
  evictSessions(store, bound)
  return count
}

/**
 * Evicts the oldest sessions past the cap from a kind's store (first-
 * insertion order, the same idiom the other bounded maps use).
 * @param store The store to trim.
 * @param bound The cap.
 */
function evictSessions(store: CycleStore, bound: number): void {
  if (bound <= 0) {
    store.clear()
    return
  }
  while (store.size > bound) {
    const oldest = store.keys().next().value as string
    store.delete(oldest)
  }
}

/**
 * Creates the loop-guard counter service bound to the resolved config.
 * @param config The resolved config (provides `maxSessions` for the LRU
 *     bound; `loopGuard.enabled` is read by the surfaces, not here).
 * @returns The loop-guard service.
 */
export function createLoopGuard(config: TurnstileConfig): LoopGuard {
  const bound = config.maxSessions
  const stores: Record<LoopKind, CycleStore> = {
    tool: new Map(),
    test: new Map(),
    review: new Map(),
  }
  return {
    recordCycle: (kind, sessionID, cycle) => recordInto(stores[kind], sessionID, cycle, bound),
    recordTestCycle: (sessionID, cycle) => {
      // Snapshot semantics without a second map: `recordTestCycle` only ever
      // records the series' first-FAIL target, so the session's single stored
      // cycle IS the snapshot: it clears with the counter automatically
      // (clearKind, clearTaskScoped, and LRU eviction all stay in lockstep).
      const snapshot = stores.test.get(sessionID)?.values().next().value as LoopCycle | undefined
      // A differing hash is skipped (no increment, no re-key): a genuinely
      // different target is not evidence of the same loop, and re-keying on
      // drift would let an alternating loop evade.
      if (snapshot !== undefined && snapshot.target !== cycle.target) return snapshot.count
      return recordInto(stores.test, sessionID, cycle, bound)
    },
    clearTaskScoped: (sessionID) => {
      stores.test.delete(sessionID)
      stores.review.delete(sessionID)
    },
    clearKind: (kind, sessionID) => {
      stores[kind].delete(sessionID)
    },
    cycle: (kind, sessionID) => {
      const targets = stores[kind].get(sessionID)
      if (targets === undefined) return null
      // One live cycle per session/kind: the snapshot key for `test`, the
      // single recorded target otherwise. A stored targets map is never
      // empty (recordInto inserts before eviction), so the first entry
      // always exists.
      return targets.values().next().value as LoopCycle
    },
    cycleFor: (kind, sessionID, target) => stores[kind].get(sessionID)?.get(target) ?? null,
  }
}

/** The tool-loop guard's decision for one observed call: pass, or suspend
 * (either the first suspension or a latched re-issue). */
export type ToolLoopDecision =
  { action: "pass" } | { action: "suspend"; latched: boolean; count: number; threshold: number }

/**
 * The shared tool-loop latch decision, consumed by both harnesses: the
 * OpenCode guard (in-memory counter) and the Claude Code adapter
 * (journal-backed counter). A prior cycle already past the threshold is the
 * latch hit: the caller must not re-count and must not journal further
 * suspension rows. Otherwise a recorded count past the threshold is the
 * first suspension. Pure: no message rendering, no journaling.
 * @param prior The target's live cycle before this call, or null when
 *     uncounted.
 * @param recorded The count after this call's record (the prior count when
 *     latched, since a latched call is not re-counted).
 * @param threshold The configured tool threshold.
 * @returns The decision for this call.
 */
export function evaluateToolLoop(
  prior: LoopCycle | null,
  recorded: number,
  threshold: number,
): ToolLoopDecision {
  if (prior !== null && prior.count > threshold) {
    return { action: "suspend", latched: true, count: prior.count, threshold }
  }
  if (recorded > threshold) {
    return { action: "suspend", latched: false, count: recorded, threshold }
  }
  return { action: "pass" }
}

/**
 * Builds the two suspension rows both harnesses journal on a first tool-loop
 * suspension: the `loop-suspended` row, then the uniform `blocked` row with
 * the machine-readable reason the status/stats reason folds accept. One
 * place owns the row shapes and the reason string, so the harnesses emit
 * byte-identical rows.
 * @param input The suspension facts (session, tool, hashed target, count at
 *     suspension, configured threshold).
 * @returns The rows to journal, in order.
 */
export function toolLoopSuspensionRows(input: {
  sessionID: string
  tool: string
  target: string
  count: number
  threshold: number
}): Array<Record<string, unknown>> {
  return [
    {
      type: "loop-suspended",
      sessionID: input.sessionID,
      kind: "tool",
      tool: input.tool,
      target: input.target,
      cycles: input.count,
      threshold: input.threshold,
    },
    {
      type: "blocked",
      sessionID: input.sessionID,
      tool: input.tool,
      reason: "tool-loop-suspended",
      kind: "tool",
      target: input.target,
      cycles: input.count,
      threshold: input.threshold,
    },
  ]
}
