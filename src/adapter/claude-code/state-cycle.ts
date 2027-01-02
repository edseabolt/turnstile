/**
 * @fileoverview Claude Code per-`sessionKey` state cycle over the journal
 * database: the replay fold (replay-cursor path with the full-family fold as
 * the fallback), the read-replay-modify-write
 * decision inside one `withImmediateWrite` unit (the port's serialized
 * write; no file lock exists: the database serializes writers), and the
 * event-id allocation seeded by the family's chain sequence. The replayed
 * state rebuilds from the family's entries: a snapshot carrying a serialized
 * state at a positive replay cursor seeds the state and folds only the rows
 * after the cursor; otherwise the newest `cc-snapshot` row seeds the four
 * enforcement-bearing identity fields and the ordinary
 * entries fold in chronological order, deduped by eventId. Fail-open: a
 * cycle that cannot run (a database error, a budget-bounded write that gave
 * up) yields `null` instead of throwing or blocking.
 */

import { now } from "../../util/time.ts"
import type { EntryFilter, EntryRow, JournalStore, WriteTx } from "../../journal/store.ts"
import type { AnchorRef } from "../../util/types.ts"
import { DEFAULT_EPOCH_ENTRIES } from "../../util/types.ts"
import {
  CC_HARNESS,
  CC_SINK_BOUNDS,
  appendCcRows,
  ccSnapshotEntry,
  ccSnapshotOf,
} from "./db-state.ts"
import type { CcSinkBounds, CcSnapshotHeader } from "./db-state.ts"
import { deserializeCcState } from "./state-serialize.ts"
import type { CcPersistedState } from "./state-serialize.ts"

/** One replayable state row: opaque except the optional eventId. */
export interface CcRow {
  /** The row's event identity, `<sessionKey>:<occurrence>`, when allocated. */
  eventId?: string
  [key: string]: unknown
}

/** The loaded state: the newest snapshot seed (null on first load) and the replayed rows. */
export interface CcLoadedState {
  /** The newest valid `cc-snapshot` header, or null when the family has none. */
  snapshot: CcSnapshotHeader | null
  /** The family's ordinary entries, chronological, deduped by eventId. */
  rows: CcRow[]
  /**
   * The deserialized session state the snapshot carried, present only when
   * the load took the replay-cursor path (a usable serialized state at a
   * cursor past the family's head start). Absent on the full-family fold.
   */
  state?: CcPersistedState
}

/** Identity fields a cycle can stamp onto a fresh or refreshed snapshot. */
export interface StateCycleOptions {
  /** Overrides the snapshot's epoch (a fresh snapshot defaults it to 0). */
  epoch?: number
  /** Overrides the snapshot's transcript fingerprint (default: carried). */
  transcriptFingerprint?: string
  /** Overrides the snapshot's capabilities digest (default: carried). */
  capabilitiesDigest?: string
}

/** The context a cycle's modify step receives, inside the write unit. */
export interface CycleContext {
  /** The current snapshot header (freshly seeded on first load). */
  snapshot: CcSnapshotHeader
  /** The replayed rows, deduped by eventId. */
  rows: CcRow[]
  /** Allocates the next eventId occurrence inside the write unit. */
  allocateEventId: () => string
  /**
   * The deserialized session state the snapshot carried (the replay-cursor
   * path only): the modify step hydrates its state from it before replaying
   * the suffix rows. Absent on the full-family fold.
   */
  seedState?: CcPersistedState
  /**
   * Serializes the modify step's session state for the snapshot write-back;
   * set by the modify step (only the state's owner can serialize it). Absent
   * when the caller has no state to persist, in which case the snapshot
   * carries no `state` and the next cycle takes the full-family fold.
   */
  serializeState?: () => string
}

/** The outcome of one state cycle. */
export interface StateCycleResult {
  /** The snapshot header the cycle left current. */
  snapshot: CcSnapshotHeader
  /** The replayed rows plus the rows the modify step returned. */
  rows: CcRow[]
  /** The rows the modify step returned (newly appended). */
  newRows: CcRow[]
  /** Refs for epochs this cycle committed; the cycle runner hands them to
   *  the publisher after the write unit commits. */
  epochRefs: AnchorRef[]
}

/** An allocated event id: the compound string and its occurrence component. */
export interface AllocatedEventId {
  /** The compound eventId, `<sessionKey>:<occurrence>`. */
  eventId: string
  /** The occurrence component just allocated. */
  occurrence: number
}

/**
 * Dedups rows by eventId within the replay scope: the first occurrence of an
 * eventId is applied, later duplicates are skipped. Rows without an eventId
 * always pass through.
 * @param rows The replayed rows, chronological.
 * @returns The deduped rows, order preserved.
 */
export function dedupByEventId(rows: CcRow[]): CcRow[] {
  const seen = new Set<string>()
  return rows.filter((row) => {
    if (typeof row.eventId !== "string") return true
    if (seen.has(row.eventId)) return false
    seen.add(row.eventId)
    return true
  })
}

/**
 * Builds the compound eventId for an occurrence: `<sessionKey>:<occurrence>`.
 * @param sessionKey The session key the event belongs to.
 * @param occurrence The occurrence component.
 * @returns The compound eventId.
 */
export function ccEventId(sessionKey: string, occurrence: number): string {
  return `${sessionKey}:${occurrence}`
}

/**
 * Extracts the occurrence component from an eventId (the number after the
 * final `:`). Anything unparsable yields 0, never an error.
 * @param eventId The eventId to parse.
 * @returns The occurrence component, or 0 when absent or malformed.
 */
export function parseOccurrence(eventId: unknown): number {
  if (typeof eventId !== "string") return 0
  const n = Number(eventId.slice(eventId.lastIndexOf(":") + 1))
  return Number.isInteger(n) && n > 0 ? n : 0
}

/**
 * Parses one stored row's payload into a state row, skipping anything that
 * is not a JSON object (a malformed payload is never applied, never fatal).
 * @param row The stored entry row.
 * @returns The parsed row, or `null` when the payload is not a JSON object.
 */
function ccRowOf(row: EntryRow): CcRow | null {
  try {
    const v: unknown = JSON.parse(row.payload)
    return typeof v === "object" && v !== null ? (v as CcRow) : null
  } catch {
    return null
  }
}

/**
 * Folds a session family's stored history into the loaded state: the newest
 * usable `cc-snapshot` row seeds the identity fields, and every ordinary
 * entry (snapshot rows excluded) folds in chronological order, deduped by
 * eventId. This is the full-family fold: the fallback path the replay-cursor
 * load takes on a first load, a legacy snapshot, or a deserialize failure.
 * @param stored The family's entry rows, oldest first.
 * @param sessionKey The expected session key.
 * @returns The snapshot seed (null on first load) and the deduped rows.
 */
export function foldCcEntries(stored: readonly EntryRow[], sessionKey: string): CcLoadedState {
  let snapshot: CcSnapshotHeader | null = null
  const rows: CcRow[] = []
  for (const row of stored) {
    const seeded = ccSnapshotOf(row, sessionKey)
    if (seeded !== null) {
      snapshot = seeded
      continue
    }
    if (row.type === "cc-snapshot") continue // an older or unusable snapshot
    const parsed = ccRowOf(row)
    if (parsed !== null) rows.push(parsed)
  }
  return { snapshot, rows: dedupByEventId(rows) }
}

/**
 * The newest snapshot in a tail read, decided as the replay-cursor seed: the
 * first (newest) usable snapshot row decides — with a serialized state at a
 * positive cursor it seeds the suffix fold, without one the load takes the
 * full-family fold (an older snapshot never seeds: a newer one exists).
 * @param tail The family's newest rows, oldest first.
 * @param sessionKey The expected session key.
 * @returns The seed header with its deserialized state, or null when the
 *     load must take the full-family fold.
 */
function cursorSeedOf(
  tail: readonly EntryRow[],
  sessionKey: string,
): { header: CcSnapshotHeader; state: CcPersistedState } | null {
  for (let i = tail.length - 1; i >= 0; i--) {
    const header = ccSnapshotOf(tail[i]!, sessionKey)
    if (header === null) continue
    if (header.replayCursor <= 0 || typeof header.state !== "string") return null
    const state = deserializeCcState(header.state)
    return state === null ? null : { header, state }
  }
  return null
}

/** How many newest rows the seed scan reads before falling back to the
 * full-family fold; a snapshot persisted more rows back than this is found
 * by the fallback, never missed. */
const CURSOR_SEED_TAIL = 32

/**
 * Reads a session family's loaded state through a port read function: the
 * replay-cursor path (a usable serialized state at a positive cursor folds
 * only the rows after the cursor onto the deserialized state) with the
 * full-family fold as the fallback. Snapshot rows in the suffix are skipped:
 * the seed is the family's newest snapshot, so any snapshot row after its
 * cursor can only be the seed's own row.
 * @param read The port read to issue the filter reads through.
 * @param sessionKey The session family key.
 * @returns The loaded state.
 */
function ccLoadedFromRead(
  read: (filter: EntryFilter) => EntryRow[],
  sessionKey: string,
): CcLoadedState {
  const seed = cursorSeedOf(
    read({ harness: CC_HARNESS, family: sessionKey, newest: true, limit: CURSOR_SEED_TAIL }),
    sessionKey,
  )
  if (seed === null) {
    return foldCcEntries(read({ harness: CC_HARNESS, family: sessionKey }), sessionKey)
  }
  const suffix = read({
    harness: CC_HARNESS,
    family: sessionKey,
    afterSequence: seed.header.replayCursor,
  })
  const folded = foldCcEntries(
    suffix.filter((row) => row.type !== "cc-snapshot"),
    sessionKey,
  )
  return { snapshot: seed.header, rows: folded.rows, state: seed.state }
}

/**
 * Loads the state for a session family through the port. Fail-open: a read
 * problem yields fresh state (no snapshot, no rows), never a throw.
 * @param store The storage port to read through.
 * @param sessionKey The session family key.
 * @returns The loaded snapshot (null on first load) and the replayed rows.
 */
export function loadCcState(store: JournalStore, sessionKey: string): CcLoadedState {
  try {
    return ccLoadedFromRead((filter) => store.readEntries(filter), sessionKey)
  } catch {
    return { snapshot: null, rows: [] }
  }
}

/**
 * Builds a fresh snapshot header for a first load.
 * @param sessionKey The session key.
 * @param opts The cycle options (identity overrides).
 * @returns The fresh header.
 */
function freshCcSnapshot(sessionKey: string, opts: StateCycleOptions): CcSnapshotHeader {
  return {
    sessionKey,
    epoch: opts.epoch ?? 0,
    transcriptFingerprint: opts.transcriptFingerprint ?? "",
    lastAppliedEventId: "",
    lastSequence: 0,
    journalByteOffset: 0,
    capabilitiesDigest: opts.capabilitiesDigest ?? "",
    replayCursor: 0,
  }
}

/**
 * Finds the eventId of the last row in a list, falling back to the carried
 * value when no row carries one.
 * @param rows The rows to scan, chronological.
 * @param fallback The value to return when no row has an eventId.
 * @returns The last eventId, or the fallback.
 */
function lastAppliedEventId(rows: CcRow[], fallback: string): string {
  for (let i = rows.length - 1; i >= 0; i--) {
    const eventId = rows[i]?.eventId
    if (typeof eventId === "string") return eventId
  }
  return fallback
}

/**
 * Builds the snapshot header a cycle leaves current: the identity overrides
 * win over the carried values, and the applied-event cursor advances to the
 * last row carrying an eventId.
 * @param sessionKey The session key.
 * @param opts The cycle options.
 * @param seed The loaded snapshot, or null on first load.
 * @param allRows The replayed rows plus the cycle's new rows.
 * @param lastSequence The family's allocated sequence counter at cycle end.
 * @returns The updated header.
 */
function updatedCcSnapshot(
  sessionKey: string,
  opts: StateCycleOptions,
  seed: CcSnapshotHeader | null,
  allRows: CcRow[],
  lastSequence: number,
): CcSnapshotHeader {
  return {
    sessionKey,
    epoch: opts.epoch ?? seed?.epoch ?? 0,
    transcriptFingerprint: opts.transcriptFingerprint ?? seed?.transcriptFingerprint ?? "",
    lastAppliedEventId: lastAppliedEventId(allRows, seed?.lastAppliedEventId ?? ""),
    lastSequence,
    journalByteOffset: 0,
    capabilitiesDigest: opts.capabilitiesDigest ?? seed?.capabilitiesDigest ?? "",
    replayCursor: seed?.replayCursor ?? 0,
  }
}

/**
 * Decides whether a cycle must persist its snapshot header: any change in
 * the four enforcement-bearing fields (or a first load, which has no seed)
 * writes one `cc-snapshot` row.
 * @param seed The loaded snapshot, or null on first load.
 * @param next The header the cycle leaves current.
 * @returns True when a `cc-snapshot` row must be appended.
 */
function snapshotChanged(seed: CcSnapshotHeader | null, next: CcSnapshotHeader): boolean {
  return (
    seed === null ||
    seed.epoch !== next.epoch ||
    seed.transcriptFingerprint !== next.transcriptFingerprint ||
    seed.capabilitiesDigest !== next.capabilitiesDigest ||
    seed.lastAppliedEventId !== next.lastAppliedEventId
  )
}

/**
 * The cycle body, run inside one `withImmediateWrite` unit: load, seed,
 * modify, append, and persist the snapshot when its enforcement fields
 * changed. The single unit covers the read-replay-decide-append window; the
 * database serializes concurrent cycles on the same family.
 * @param tx The transaction-scoped write view.
 * @param sessionKey The session family key.
 * @param opts The identity overrides to stamp onto the snapshot.
 * @param apply The modify step: receives the cycle context, returns the new
 *     rows to append.
 * @param epochEntries The data-row cadence that closes an epoch.
 * @returns The cycle result.
 */
function cycleInTx(
  tx: WriteTx,
  sessionKey: string,
  opts: StateCycleOptions,
  apply: (ctx: CycleContext) => CcRow[],
  epochEntries: number,
): StateCycleResult {
  const loaded = ccLoadedFromRead((filter) => tx.readEntries(filter), sessionKey)
  const seeded = loaded.snapshot ?? freshCcSnapshot(sessionKey, opts)
  const headSeq = tx.readChainHead(CC_HARNESS, sessionKey)?.seq ?? 0
  const counter = { next: Math.max(headSeq, seeded.lastSequence) }
  const ctx: CycleContext = {
    snapshot: seeded,
    rows: loaded.rows,
    seedState: loaded.state,
    allocateEventId(): string {
      counter.next += 1
      return ccEventId(sessionKey, counter.next)
    },
  }
  return finishCycle(tx, sessionKey, opts, loaded, ctx, apply, headSeq, counter, epochEntries)
}

/** The append-and-persist outcome: the snapshot header the cycle left
 *  current and the epoch refs the appends committed. */
interface CycleAppend {
  /** The updated snapshot header. */
  header: CcSnapshotHeader
  /** The epoch-close refs the appends committed, in order. */
  epochRefs: AnchorRef[]
}

/**
 * Appends the cycle's new rows, builds the updated snapshot header from the
 * post-append sequence, and appends the snapshot row when it must persist,
 * collecting the epoch refs both appends committed. Split from
 * {@link finishCycle} to keep each step small.
 * @param tx The transaction-scoped write view.
 * @param sessionKey The session family key.
 * @param opts The identity overrides.
 * @param loaded The replayed state.
 * @param newRows The stamped rows the modify step returned.
 * @param headSeq The family's sequence counter before the cycle ran.
 * @param allocatedThrough The cycle's allocation counter after the modify
 *     step ran, so allocations that outlived their rows are still counted.
 * @param epochEntries The data-row cadence that closes an epoch.
 * @param serializeState The modify step's state serializer, absent when the
 *     caller has no state to persist.
 * @returns The append outcome.
 */
function appendCycleRows(
  tx: WriteTx,
  sessionKey: string,
  opts: StateCycleOptions,
  loaded: CcLoadedState,
  newRows: CcRow[],
  headSeq: number,
  allocatedThrough: number,
  epochEntries: number,
  serializeState: (() => string) | undefined,
): CycleAppend {
  let seq = headSeq
  const epochRefs: AnchorRef[] = []
  if (newRows.length > 0) {
    const appended = appendCcRows(tx, sessionKey, newRows, epochEntries)
    seq = appended.state.seq
    epochRefs.push(...appended.refs)
  }
  const allRows = [...loaded.rows, ...newRows]
  const header = updatedCcSnapshot(
    sessionKey,
    opts,
    loaded.snapshot,
    allRows,
    Math.max(seq, allocatedThrough),
  )
  // The snapshot persists on an enforcement-field change, and also when the
  // cycle allocated event ids the appended rows do not carry: the snapshot
  // row is what makes those numbers durable. The persisted header advances
  // the replay cursor to the last row the serialized state folded through —
  // the family head before this cycle's rows, because a cycle's own rows
  // reach the state through their replay, not through the live event — and
  // carries the serialized state at that point, so the next cycle replays
  // exactly this cycle's rows as the suffix. Both commit inside this write
  // unit, so cursor and state never diverge from the committed rows.
  if (snapshotChanged(loaded.snapshot, header) || allocatedThrough > seq) {
    const persisted: CcSnapshotHeader = {
      ...header,
      replayCursor: headSeq,
      ...(serializeState === undefined ? {} : { state: serializeState() }),
    }
    epochRefs.push(...appendCcRows(tx, sessionKey, [ccSnapshotEntry(persisted)], epochEntries).refs)
    return { header: persisted, epochRefs }
  }
  return { header, epochRefs }
}

/**
 * Appends the modify step's rows and the updated snapshot, and assembles the
 * cycle result. Split from {@link cycleInTx} to keep each step small.
 * @param tx The transaction-scoped write view.
 * @param sessionKey The session family key.
 * @param opts The identity overrides.
 * @param loaded The replayed state.
 * @param ctx The cycle context handed to the modify step.
 * @param apply The modify step.
 * @param headSeq The family's sequence counter before the cycle ran.
 * @param counter The cycle's allocation counter, read after the modify step
 *     ran so allocations that outlived their rows are still counted.
 * @param epochEntries The data-row cadence that closes an epoch.
 * @returns The cycle result.
 */
function finishCycle(
  tx: WriteTx,
  sessionKey: string,
  opts: StateCycleOptions,
  loaded: CcLoadedState,
  ctx: CycleContext,
  apply: (ctx: CycleContext) => CcRow[],
  headSeq: number,
  counter: { next: number },
  epochEntries: number,
): StateCycleResult {
  // Every new row is stamped with the cycle's session key and wall-clock time
  // at one choke point, so read surfaces can tree-filter CC rows the same
  // way they filter OpenCode rows. Snapshot headers stay unstamped.
  const newRows = apply(ctx).map((row) => ({ ...row, sessionID: sessionKey, ts: now() }))
  const appended = appendCycleRows(
    tx,
    sessionKey,
    opts,
    loaded,
    newRows,
    headSeq,
    counter.next,
    epochEntries,
    ctx.serializeState,
  )
  return {
    snapshot: appended.header,
    rows: [...loaded.rows, ...newRows],
    newRows,
    epochRefs: appended.epochRefs,
  }
}

/**
 * Runs one read-replay-modify-write cycle against a session family in the
 * journal database: loads the state, hands the modify step the replayed
 * rows and an in-unit event-id allocator, then appends the returned rows and
 * the updated snapshot. The whole decision runs inside one serialized write
 * unit; there is no file lock. Fail-open: a cycle that cannot run (a
 * database error, a write that gave up) returns `null` and appends nothing.
 * @param store The storage port to run the cycle through.
 * @param sessionKey The session family key.
 * @param opts The identity overrides to stamp onto the snapshot.
 * @param apply The modify step.
 * @param _bounds The shared sink-size policy shape, carried for the size
 *     policy seam; the database store applies no per-family bound.
 * @param onError Called with the caught error when the cycle fails, so a
 *     caller can journal the fault's detail (the cycle itself still fails
 *     open: it returns `null` either way).
 * @param onCommitRefs Called with the epoch refs the cycle committed, after
 *     the write unit commits (so a queued ref never precedes its epoch row);
 *     omitted when the caller has no anchor fan-out to feed.
 * @param epochEntries The data-row cadence that closes an epoch; defaults to
 *     the config default (`DEFAULT_EPOCH_ENTRIES`).
 * @returns The cycle result, or `null` when the cycle could not run.
 */
export function runStateCycle(
  store: JournalStore,
  sessionKey: string,
  opts: StateCycleOptions,
  apply: (ctx: CycleContext) => CcRow[],
  _bounds: CcSinkBounds = CC_SINK_BOUNDS,
  onError?: (error: unknown) => void,
  onCommitRefs?: (refs: ReadonlyArray<AnchorRef>) => void,
  epochEntries: number = DEFAULT_EPOCH_ENTRIES,
): StateCycleResult | null {
  try {
    const result = store.withImmediateWrite((tx) =>
      cycleInTx(tx, sessionKey, opts, apply, epochEntries),
    )
    if (result.epochRefs.length > 0) onCommitRefs?.(result.epochRefs)
    return result
  } catch (e) {
    onError?.(e)
    return null
  }
}

/**
 * Allocates the next eventId occurrence for a session by running one state
 * cycle: the allocation seeds from the family's chain sequence inside the
 * write unit, and the cycle's snapshot row persists the advanced counter, so
 * the next allocation continues after it even when no row carries the id
 * yet. Fail-open: a cycle that cannot run yields `null`. Test-only helper
 * (no production caller): its snapshot append runs at the default cadence
 * and the committed epoch refs, if any, are dropped (the caller has no
 * anchor fan-out to feed).
 * @param store The storage port to run the cycle through.
 * @param sessionKey The session family key.
 * @returns The allocated id, or `null` when the cycle could not run.
 */
export function allocateEventId(store: JournalStore, sessionKey: string): AllocatedEventId | null {
  let out: AllocatedEventId | null = null
  const result = runStateCycle(store, sessionKey, {}, (ctx) => {
    const eventId = ctx.allocateEventId()
    out = { eventId, occurrence: parseOccurrence(eventId) }
    return []
  })
  return result === null ? null : out
}
