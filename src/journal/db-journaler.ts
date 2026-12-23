/**
 * @fileoverview The one `Journaler` implementation: the DB journaler over the
 * storage port (`JournalStore` from `store.ts`). The chained append is
 * composed inside one `withImmediateWrite` unit (read the family's chain
 * head, hash with `chain.ts`, insert the row, upsert the head, close the
 * epoch at the cadence with a chained `chain-epoch` row), so concurrent
 * writers serialize at the database level and no file-lock machinery exists.
 * Family routing is the pinned rule: `'shared'`, or the entry's session key
 * when it passes `REPLAY_SESSION_RE`. Fail-open by contract: a database
 * error after a successful start drops the write, sets the sticky
 * degradation latch, and counts the loss in the `meta` table (the counter
 * survives a restart); while latched, writes are no-ops behind a bounded
 * reset probe, and the latch is seeded from `meta` at creation so a restart
 * does not hide a degraded window. Only the deliberate
 * `BLOCKED by turnstile:` messages ever throw, and none live here. A
 * transient lock-contention failure (SQLITE_BUSY/SQLITE_LOCKED after the
 * busy timeout) counts the dropped write but does not latch: the next
 * write retries from scratch. Only non-contention failures latch, and the
 * counter's flush and the startup reset each run inside one serialized
 * write unit with a reset-timestamp gate, so a degraded window is
 * announced once.
 */

import { publishRefs } from "./anchor.ts"
import { merkleRoot, recordHash, canonicalJson } from "./chain.ts"
import { now } from "../util/time.ts"
import { TRACE_DETAIL_BOUND } from "./schema.mjs"
import type { AnchorRef, AnchorSink } from "../util/types.ts"
import type { AnchorDrainJournaler, Journaler } from "./journal.ts"
import { SESSION_STATE_SINK_ID } from "./anchor.ts"
import type { EntryRow, JournalStore, WriteTx } from "./store.ts"

/** Options for {@link createDbJournaler}. */
export interface DbJournalerOptions {
  /** The storage port over the opened database handle. */
  store: JournalStore
  /** Absolute path of the database file (the display surface's `journalPath`). */
  dbPath: string
  /** The harness data key ('opencode' or 'claude-code'). */
  harness: string
  /** Whether trace rows are written (journal rows always are). */
  trace: boolean
  /** Tamper-evidence options: `epochEntries` is the data-row cadence that
   * closes a Merkle epoch per family; `enabled` gates the anchor fan-out. */
  tamper: { enabled: boolean; epochEntries: number }
}

/** The `meta` key carrying the persisted dropped-write counter. */
const DROPPED_WRITES_KEY = "droppedWrites"

/** The `meta` key carrying the persisted degradation latch: `"1"` from the
 * first dropped write until the next successful operation clears it, so a
 * restart does not hide a degraded window. */
const DEGRADED_KEY = "degraded"

/** The `meta` key carrying the timestamp of the last counter reset. A flush
 * discards pending drops stamped at or before it: those belong to the
 * already-announced window, so a stale flush cannot resurrect the counter
 * a concurrent reset just zeroed. */
const RESET_TS_KEY = "droppedWritesResetTs"

/**
 * The journal entry types whose append makes the parent task's evidence
 * bundle stale: the three dimensions the bundle's green rule reads. Count-only
 * telemetry (dispatches, waivers, blocks) deliberately never sets the flag:
 * it would be permanently set mid-task and lose its signal. One canonical
 * source; the wiring registers the listener.
 *
 * Cross-reference: `TRANSITION_ENTRY_TYPES` in `src/hooks/posture.ts` is the
 * larger set whose append arms a pending posture line. The deliberate
 * membership difference: `plan-review` arms a posture but is not a
 * green-rule dimension, so it never stamps the evidence flag; every type
 * here is also a transition type there.
 */
export const STATE_CHANGE_ENTRY_TYPES: ReadonlySet<string> = new Set(["gate", "plan", "verdict"])

/** One queued dropped write: the loss count and the `now()` stamp the
 * reset-timestamp gate compares against. */
interface PendingDrop {
  n: number
  at: string
}

/**
 * Classifies an error as transient lock contention (SQLITE_BUSY or
 * SQLITE_LOCKED): such a failure counts the dropped write but must not
 * latch degradation, because the next write retries from scratch and the
 * busy timeout already spaced it out. The node:sqlite `errcode` decides
 * first (5 = SQLITE_BUSY, 6 = SQLITE_LOCKED); the message fallback covers
 * engines that do not stamp `errcode` and never overrides it, so a
 * non-busy node:sqlite error stays non-busy even when its message mentions
 * busy or locked.
 * @param e The error thrown by a write unit.
 * @returns True when the error is transient lock contention.
 */
export function isTransientBusy(e: unknown): boolean {
  const err = e as { code?: string; errcode?: number; message?: string } | null
  if (err?.code === "ERR_SQLITE_ERROR") return err.errcode === 5 || err.errcode === 6
  return typeof err?.message === "string" && /busy|locked/i.test(err.message)
}

/**
 * Host session-ID alphabet, length-capped: the only shapes that may name a
 * per-session journal family (and the only shapes replay accepts as bucket
 * keys). Anything else is hostile bytes, not a session. Canonical export:
 * both the journaler's family routing and the ledger replay validate against
 * this one rule.
 */
export const REPLAY_SESSION_RE = /^[A-Za-z0-9._-]{1,64}$/

/**
 * Resolves the family key one journal entry routes to: the entry's session
 * ID when it is a string passing the shared session-key shape rule, the
 * shared family otherwise. Every session-keyed entry is its own family,
 * always.
 * @param entry The journal entry about to be appended.
 * @returns The family key.
 */
function familyFor(entry: Record<string, unknown>): string {
  const sessionID = entry.sessionID
  return typeof sessionID === "string" && REPLAY_SESSION_RE.test(sessionID) ? sessionID : "shared"
}

/**
 * Reads the dropped-write counter from `meta`, tolerating a missing or
 * corrupted value (a non-numeric stamp counts as zero rather than poisoning
 * the counter).
 * @param store The storage port to read through.
 * @returns The persisted count, or 0 when absent or unparseable.
 */
function readDroppedWrites(store: JournalStore): number {
  return parseDroppedWrites(store.getMeta(DROPPED_WRITES_KEY))
}

/**
 * Parses a dropped-write counter value, tolerating a missing or corrupted
 * value (a non-numeric stamp counts as zero rather than poisoning the
 * counter). The one parse rule for both the plain read and the in-unit
 * flush base.
 * @param raw The stored meta value, or null when absent.
 * @returns The parsed count, or 0 when absent or unparseable.
 */
function parseDroppedWrites(raw: string | null): number {
  return raw !== null && /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : 0
}

/**
 * Reads the persisted degradation latch from `meta`.
 * @param store The storage port to read through.
 * @returns True when the latch row reads `"1"` (a prior process died
 *     mid-degradation); absent, `"0"`, or corrupted reads as healthy.
 */
function readDegradedLatch(store: JournalStore): boolean {
  return store.getMeta(DEGRADED_KEY) === "1"
}

/**
 * Writes the degradation latch row, reporting whether it landed.
 * @param store The storage port to write through.
 * @param value The latch value to persist (`"1"` latched, `"0"` cleared).
 * @returns True when the write succeeded.
 */
function persistLatch(store: JournalStore, value: "1" | "0"): boolean {
  try {
    store.setMeta(DEGRADED_KEY, value)
    return true
  } catch {
    return false
  }
}

/**
 * Flushes the pending dropped-write increments into the persisted counter
 * inside one serialized write unit, so a concurrent reset either lands
 * fully before or fully after the flush. The unit reads the reset
 * timestamp and discards pending drops stamped at or before it: those
 * belong to the window the startup announcement already counted, and
 * without the gate a stale read-modify-write would resurrect the counter a
 * reset just zeroed. Both the pending stamps and the reset stamp come from
 * the one canonical `now()` helper, so the lexical ISO comparison is
 * well-defined across processes.
 * @param store The storage port to write through.
 * @param pending The in-memory drops not yet persisted.
 * @returns The drops still pending (empty when the flush landed).
 */
function flushDrops(store: JournalStore, pending: PendingDrop[]): PendingDrop[] {
  if (pending.length === 0) return []
  try {
    store.withImmediateWrite((tx) => {
      const resetTs = tx.getMeta(RESET_TS_KEY)
      const sum = pending
        .filter((d) => resetTs === null || d.at > resetTs)
        .reduce((total, d) => total + d.n, 0)
      if (sum > 0) {
        const base = parseDroppedWrites(tx.getMeta(DROPPED_WRITES_KEY))
        tx.setMeta(DROPPED_WRITES_KEY, String(base + sum))
      }
    })
    return []
  } catch {
    return pending // still unwritable: the count stays pending
  }
}

/**
 * Probes whether an unwritable database healed, with the cheapest write the
 * port offers: re-stamping the latch row is idempotent, so a probe that
 * lands changes nothing and proves the database takes writes again. The
 * bound is per operation, not per time: the probe is itself a write, so a
 * latched call under a lock-busy database still waits out `busy_timeout`
 * once before no-op'ing (a rate-limited probe is the later refinement if
 * that cost ever shows in practice).
 * @param store The storage port to probe through.
 * @returns True when the probe write landed.
 */
function probeHealed(store: JournalStore): boolean {
  return persistLatch(store, "1")
}

/** The degradation state machine behind the fail-open contract: the sticky
 * latch (seeded from the persisted `meta` value), the pending dropped-write
 * queue, and the bounded reset probe. */
interface DegradationTracker {
  /** Counts one loss already known to be undeliverable (a latched no-op,
   * or a transient busy failure): queues the counter increment without
   * touching the database and without latching. */
  countDropped(): void
  /** Records one dropped write: latches (the first failure in a window
   * persists the latch row) and queues the loss for the counter. */
  recordDrop(): void
  /** The write gate: false means latched and still unwritable, so the
   * caller drops the write as a no-op; true means healthy or just healed. */
  admit(): boolean
  /** Clears the latch after a successful operation, flushing the queued
   * counter and persisting the reset. The clear is per instance: a
   * long-lived process that started before another instance's drop does not
   * clear that instance's persisted latch; the next journaler creation
   * re-seeds from `meta` and heals it. */
  clearAfterSuccess(): void
}

/**
 * Builds the degradation tracker over the storage port. The latch starts
 * from the persisted value: a process that died mid-degradation restarts
 * latched, and its first successful operation persists the clear.
 * @param store The storage port the latch and counter persist through.
 * @returns The tracker.
 */
function createDegradationTracker(store: JournalStore): DegradationTracker {
  let degraded = readDegradedLatch(store)
  let pending: PendingDrop[] = []
  // Whether the persisted latch row may still read "1": seeded from `meta`
  // and set by every drop, cleared only by a landed reset write, so a reset
  // whose meta write failed is retried by a later success.
  let latchDirty = degraded
  return {
    countDropped(): void {
      pending.push({ n: 1, at: now() })
    },
    recordDrop(): void {
      const first = !degraded
      degraded = true
      latchDirty = true
      pending.push({ n: 1, at: now() })
      if (first) persistLatch(store, "1")
      pending = flushDrops(store, pending)
    },
    admit(): boolean {
      return !degraded || probeHealed(store)
    },
    clearAfterSuccess(): void {
      pending = flushDrops(store, pending)
      degraded = false
      if (latchDirty) latchDirty = !persistLatch(store, "0")
    },
  }
}

/**
 * Journals the error rows for a batch of failed publishes (one row per
 * error string, fail-open).
 * @param errors The error strings from the publish fan-out.
 * @param journal The journaler's append (for fail-open error rows).
 */
function journalPublishErrors(
  errors: ReadonlyArray<{ sink: string; error: string }>,
  journal: (entry: Record<string, unknown>) => void,
): void {
  for (const e of errors) journal({ type: "error", error: `anchor-publish: ${e.sink}: ${e.error}` })
}

/**
 * Converts one stored `chain-epoch` row into its publishable anchor ref, or
 * null when the payload is not a usable epoch commit (a corrupt or foreign
 * payload is skipped, never fatal: the heal is a best-effort recovery).
 * @param harness The journaler's harness data key.
 * @param row The stored `chain-epoch` entry row.
 * @returns The anchor ref (source is the composite `<harness>/<family>`
 *     label), or null when the payload is unusable.
 */
function epochRefOfRow(harness: string, row: EntryRow): AnchorRef | null {
  let payload: { epoch?: unknown; root?: unknown; head?: unknown }
  try {
    payload = JSON.parse(row.payload) as typeof payload
  } catch {
    return null
  }
  if (
    typeof payload.epoch !== "number" ||
    typeof payload.root !== "string" ||
    typeof payload.head !== "string"
  ) {
    return null
  }
  return {
    sink: "",
    source: `${harness}/${row.family}`,
    epoch: payload.epoch,
    root: payload.root,
    head: payload.head,
    ts: row.ts,
  }
}

/**
 * Collects the committed-but-unanchored epoch refs for one harness: every
 * `chain-epoch` row whose `(harness, source, epoch)` identity has no
 * matching row in the `anchors` table. This is the durable recovery for a
 * writer killed between an inline epoch close and its publish: the ref's
 * committed row is the record, so a later invocation can re-publish what
 * the dead process's in-memory pending list took with it. The `anchors`
 * table is written only by the `session-state` sink, so this read is a
 * witness only when that sink is part of the selection; callers gate on a
 * bound `session-state` sink and otherwise skip the heal (a git-only
 * selection has no store that records what it received, so a re-publish
 * could not be bounded).
 * @param store The storage port to read through.
 * @param harness The harness data key to scan.
 * @returns The unanchored refs, in commit order.
 */
function unanchoredEpochRefs(store: JournalStore, harness: string): AnchorRef[] {
  const anchored = new Set(
    store.anchorsForVerify().map((a) => `${a.harness}|${a.source}|${a.epoch}`),
  )
  const refs: AnchorRef[] = []
  for (const row of store.readEntries({ harness, type: "chain-epoch" })) {
    const ref = epochRefOfRow(harness, row)
    if (ref === null) continue
    if (anchored.has(`${harness}|${ref.source}|${ref.epoch}`)) continue
    refs.push(ref)
  }
  return refs
}

/**
 * Re-queues the committed-but-unanchored epoch refs onto the pending list,
 * deduped against what is already queued (an epoch closed this invocation
 * is pending, not stranded). Fail-open: a read problem journals one
 * `anchor-heal:` error row and leaves the pending list as it was.
 * @param store The storage port to read through.
 * @param harness The harness data key to scan.
 * @param pendingRefs The pending-ref list to heal onto (mutated).
 * @param sessionStateBound Whether a `session-state` sink is bound (the
 *     anchors-table witness the heal keys on).
 * @param journal The journaler's append (for fail-open error rows).
 */
function healUnanchoredRefs(
  store: JournalStore,
  harness: string,
  pendingRefs: AnchorRef[],
  sessionStateBound: boolean,
  journal: (entry: Record<string, unknown>) => void,
): void {
  if (!sessionStateBound) return
  try {
    const queued = new Set(pendingRefs.map((r) => `${r.source}#${r.epoch}`))
    for (const ref of unanchoredEpochRefs(store, harness)) {
      const key = `${ref.source}#${ref.epoch}`
      if (queued.has(key)) continue
      queued.add(key)
      pendingRefs.push(ref)
    }
  } catch (e) {
    journal({ type: "error", error: `anchor-heal: ${String(e)}` })
  }
}

/**
 * Fire-and-forget publishes the pending anchor refs to the bound sinks via
 * the shared `publishRefs` fan-out. Every rejection journals an
 * `anchor-publish:` error row and never propagates; the refs are consumed
 * either way.
 * @param pendingRefs The pending anchor-ref list (consumed).
 * @param boundSinks The currently bound anchor sinks.
 * @param journal The journaler's append (for fail-open error rows).
 */
function publishPendingRefs(
  pendingRefs: AnchorRef[],
  boundSinks: readonly AnchorSink[],
  journal: (entry: Record<string, unknown>) => void,
): void {
  if (pendingRefs.length === 0 || boundSinks.length === 0) return
  const refs = pendingRefs.splice(0)
  void publishRefs(boundSinks, refs).then((errors) => journalPublishErrors(errors, journal))
}

/**
 * Awaitable variant of {@link publishPendingRefs}: resolves once every
 * publish settled (rejections journaled, never thrown), so a caller can
 * order work after the refs are durably anchored.
 * @param pendingRefs The pending anchor-ref list (consumed).
 * @param boundSinks The currently bound anchor sinks.
 * @param journal The journaler's append (for fail-open error rows).
 */
async function publishPendingRefsAwait(
  pendingRefs: AnchorRef[],
  boundSinks: readonly AnchorSink[],
  journal: (entry: Record<string, unknown>) => void,
): Promise<void> {
  if (pendingRefs.length === 0 || boundSinks.length === 0) return
  const refs = pendingRefs.splice(0)
  journalPublishErrors(await publishRefs(boundSinks, refs), journal)
}

/**
 * Inserts one chained data row inside the caller's write unit: hashes the
 * canonical payload over the family's current head and inserts the row.
 * @param tx The transaction-scoped write view.
 * @param harness The harness data key.
 * @param family The family key.
 * @param ts The row timestamp.
 * @param entry The journal entry; the stamped `ts` overrides any
 *     entry-supplied value so the hashed timestamp is the row's.
 * @param prevHash The family's current head hash ("" at a chain start).
 * @returns The inserted row's hash and allocated sequence number.
 */
function insertChainedRow(
  tx: WriteTx,
  harness: string,
  family: string,
  ts: string,
  entry: Record<string, unknown>,
  prevHash: string,
): { hash: string; seq: number } {
  const data = { ...entry, ts }
  const hash = recordHash(prevHash, ts, data)
  const inserted = tx.insertEntry({
    harness,
    family,
    ts,
    type: typeof entry.type === "string" ? entry.type : "",
    sessionID: typeof entry.sessionID === "string" ? entry.sessionID : null,
    payload: canonicalJson(data),
    prevHash,
    hash,
  })
  return { hash, seq: inserted.seq }
}

/** The epoch-close outcome: the advanced head state to write inside the
 * unit, plus the anchor ref the caller queues only after the unit commits. */
export interface ClosedEpoch {
  /** The advanced head state: next seq, the epoch row's hash, the next
   * epoch index, and an empty leaf list. */
  state: { seq: number; headHash: string; epochIndex: number; epochLeaves: string[] }
  /** The pending anchor ref for the closed epoch. */
  ref: AnchorRef
}

/**
 * Closes the open epoch on a family inside the caller's write unit: appends
 * a chained `chain-epoch` row carrying the Merkle root and head, and returns
 * the advanced head state with the pending anchor ref (the epoch row itself
 * is chained but is not a data row of the next epoch). The ref is returned,
 * never queued here: a later statement in the unit can still fail and roll
 * the epoch row back, and a queued ref for an uncommitted epoch would
 * publish a ghost anchor.
 * @param tx The transaction-scoped write view.
 * @param harness The harness data key.
 * @param family The family key.
 * @param open The open head to close: the next sequence number, the hash of
 *     the last appended row (the epoch row's prev), the 0-based epoch index,
 *     and the epoch's data-row hashes oldest-first.
 * @returns The advanced head state and the pending anchor ref.
 */
export function closeEpochInTx(
  tx: WriteTx,
  harness: string,
  family: string,
  open: { seq: number; headHash: string; epochIndex: number; epochLeaves: readonly string[] },
): ClosedEpoch {
  const ts = now()
  const count = open.epochLeaves.length
  const root = merkleRoot([...open.epochLeaves])
  const head = open.epochLeaves[count - 1]!
  const row = insertChainedRow(
    tx,
    harness,
    family,
    ts,
    { type: "chain-epoch", source: family, epoch: open.epochIndex, count, root, head },
    open.headHash,
  )
  return {
    state: {
      seq: open.seq + 1,
      headHash: row.hash,
      epochIndex: open.epochIndex + 1,
      epochLeaves: [],
    },
    ref: {
      sink: "",
      // The published ref carries the composite source label the report and
      // the anchors table key on: two harnesses sharing a family name then
      // cannot collide in the anchor stores.
      source: `${harness}/${family}`,
      epoch: open.epochIndex,
      root,
      head,
      ts,
    },
  }
}

/** The advanced chain state after appending rows inside a caller's write
 * unit, plus the epoch-close refs the caller publishes only after the unit
 * committed. */
export interface ChainedAppend {
  /** The family's advanced head state: the last allocated sequence number,
   * the hash of the last appended row, the open epoch index, and the open
   * epoch's data-row hashes oldest-first. */
  state: { seq: number; headHash: string; epochIndex: number; epochLeaves: string[] }
  /** The epoch-close refs produced by the appends, in order. */
  refs: AnchorRef[]
}

/**
 * Appends rows to one family's chain inside a caller-held write unit,
 * closing the epoch at the configured cadence. Every row is stamped with the
 * given timestamp (the hashed timestamp is always the row's, never an
 * entry-supplied value), hashed over the running head, inserted, and folded
 * into the head state, which is written back once at the end. Shared by the
 * journaler's own append path and persistence consumers that must keep a
 * read-decide-append window inside one serialized unit.
 * @param tx The transaction-scoped write view.
 * @param harness The harness data key.
 * @param family The family key.
 * @param entries The rows to append, in order.
 * @param epochEntries The data-row cadence that closes an epoch.
 * @param ts The timestamp stamped on every row.
 * @returns The advanced head state and any epoch-close refs.
 */
export function appendChainedRowsInTx(
  tx: WriteTx,
  harness: string,
  family: string,
  entries: ReadonlyArray<Record<string, unknown>>,
  epochEntries: number,
  ts: string = now(),
): ChainedAppend {
  const head = tx.readChainHead(harness, family)
  let state = {
    seq: head?.seq ?? 0,
    headHash: head?.headHash ?? "",
    epochIndex: head?.epochIndex ?? 0,
    epochLeaves: [...(head?.epochLeaves ?? [])],
  }
  const refs: AnchorRef[] = []
  for (const entry of entries) {
    const row = insertChainedRow(tx, harness, family, ts, entry, state.headHash)
    state = {
      seq: row.seq,
      headHash: row.hash,
      epochIndex: state.epochIndex,
      epochLeaves: [...state.epochLeaves, row.hash],
    }
    if (state.epochLeaves.length >= epochEntries) {
      const closed = closeEpochInTx(tx, harness, family, state)
      state = closed.state
      refs.push(closed.ref)
    }
  }
  tx.writeChainHead({ harness, family, ...state, updatedAt: ts })
  return { state, refs }
}

/**
 * Runs one chained append for the entry's family inside a single serialized
 * write unit, closing the epoch at the configured cadence. The epoch-close
 * ref is returned, not queued: the caller publishes it only after this unit
 * committed.
 * @param store The storage port to write through.
 * @param harness The harness data key.
 * @param entry The journal entry to append.
 * @param epochEntries The data-row cadence that closes an epoch.
 * @returns The family the entry routed to and any epoch-close ref.
 */
function appendChainedEntry(
  store: JournalStore,
  harness: string,
  entry: Record<string, unknown>,
  epochEntries: number,
): { family: string; refs: AnchorRef[] } {
  const family = familyFor(entry)
  const refs = store.withImmediateWrite((tx) =>
    appendChainedRowsInTx(tx, harness, family, [entry], epochEntries),
  )
  return { family, refs: refs.refs }
}

/**
 * Closes one family's partial epoch inside a single write unit, queueing
 * the anchor ref only after the unit committed; a failed unit records the
 * drop and leaves no ref behind.
 * @param store The storage port to write through.
 * @param harness The harness data key.
 * @param family The family whose partial epoch to close.
 * @param pendingRefs The journaler's pending-ref list (appended after
 *     the unit commits).
 * @param onDrop Called when the write unit fails (records the drop).
 */
function closePartialEpoch(
  store: JournalStore,
  harness: string,
  family: string,
  pendingRefs: AnchorRef[],
  onDrop: () => void,
): void {
  const refs: AnchorRef[] = []
  try {
    store.withImmediateWrite((tx) => {
      const head = tx.readChainHead(harness, family)
      if (!head || head.epochLeaves.length === 0) return
      const closed = closeEpochInTx(tx, harness, family, {
        seq: head.seq + 1,
        headHash: head.headHash,
        epochIndex: head.epochIndex,
        epochLeaves: head.epochLeaves,
      })
      refs.push(closed.ref)
      tx.writeChainHead({ harness, family, ...closed.state, updatedAt: now() })
    })
    pendingRefs.push(...refs)
  } catch {
    onDrop()
  }
}

/** The anchor fan-out state: pending refs, bound sinks, the families this
 * process wrote to, and the close-and-publish operations over them. */
interface AnchorFanout {
  /** Queues refs whose write units committed (published at the next
   * anchor). */
  queueRefs(refs: AnchorRef[]): void
  /** Records a family this journaler appended to, so the anchor closes only
   * the partial epochs this process's writes opened. */
  noteFamily(family: string): void
  /** Binds the anchor sinks resolved at setup. */
  bind(sinks: AnchorSink[]): void
  /** Re-queues committed-but-unanchored epoch refs (the stranded-ref heal),
   *  then closes partial epochs and fire-and-forget publishes the pending
   *  refs (no-op when tamper evidence is disabled). */
  anchor(journal: (entry: Record<string, unknown>) => void): void
  /** Awaitable {@link anchor} variant. */
  anchorAsync(journal: (entry: Record<string, unknown>) => void): Promise<void>
  /** Publish-only drain: re-queues committed-but-unanchored epoch refs, then
   * publishes the pending refs without closing any partial epoch (no-op when
   * tamper evidence is disabled). The drain for short-lived writers whose
   * cadence closes epochs inline; a caller that force-closed here would
   * anchor per invocation instead of per cadence. */
  drainAsync(journal: (entry: Record<string, unknown>) => void): Promise<void>
}

/**
 * Closes every family's partial epoch queued in the fan-out state, one
 * write unit per family.
 * @param store The storage port the closes write through.
 * @param harness The harness data key.
 * @param families The families this process appended to.
 * @param pendingRefs The pending-ref list the closed refs queue onto.
 * @param onDrop Called when a close fails (records the drop).
 */
function closeAllPartialEpochs(
  store: JournalStore,
  harness: string,
  families: ReadonlySet<string>,
  pendingRefs: AnchorRef[],
  onDrop: () => void,
): void {
  for (const family of families) {
    closePartialEpoch(store, harness, family, pendingRefs, onDrop)
  }
}

/**
 * Reports whether one resolved sink is the builtin `session-state` sink,
 * reading its `id` defensively: a sink whose `id` getter throws (the
 * resolution shape-check already read it once) must not break the bind,
 * it just cannot witness anchoring.
 * @param sink The resolved sink to inspect.
 * @returns True when the sink's id names the session-state builtin.
 */
function isSessionStateSink(sink: AnchorSink): boolean {
  try {
    return sink.id === SESSION_STATE_SINK_ID
  } catch {
    return false
  }
}

/**
 * Builds the anchor fan-out over the storage port.
 * @param store The storage port the partial-epoch closes write through.
 * @param harness The harness data key.
 * @param tamperEnabled Whether the anchor operations run at all.
 * @param onDrop Called when a partial-epoch close fails.
 * @returns The fan-out.
 */
function createAnchorFanout(
  store: JournalStore,
  harness: string,
  tamperEnabled: boolean,
  onDrop: () => void,
): AnchorFanout {
  const pendingRefs: AnchorRef[] = []
  let boundSinks: AnchorSink[] = []
  // Whether a `session-state` sink is bound: the anchors-table witness the
  // unanchored-ref heal keys on (see `unanchoredEpochRefs`).
  let sessionStateBound = false
  const families = new Set<string>()
  const heal = (journal: (entry: Record<string, unknown>) => void): void =>
    healUnanchoredRefs(store, harness, pendingRefs, sessionStateBound, journal)
  return {
    queueRefs: (refs: AnchorRef[]) => pendingRefs.push(...refs),
    noteFamily: (family: string) => families.add(family),
    bind: (sinks: AnchorSink[]) => {
      boundSinks = sinks
      sessionStateBound = sinks.some(isSessionStateSink)
    },
    anchor(journal): void {
      if (!tamperEnabled) return
      heal(journal)
      closeAllPartialEpochs(store, harness, families, pendingRefs, onDrop)
      publishPendingRefs(pendingRefs, boundSinks, journal)
    },
    async anchorAsync(journal): Promise<void> {
      if (!tamperEnabled) return
      heal(journal)
      closeAllPartialEpochs(store, harness, families, pendingRefs, onDrop)
      await publishPendingRefsAwait(pendingRefs, boundSinks, journal)
    },
    async drainAsync(journal): Promise<void> {
      if (!tamperEnabled) return
      heal(journal)
      await publishPendingRefsAwait(pendingRefs, boundSinks, journal)
    },
  }
}

/**
 * Writes one trace event row through the port.
 * @param store The storage port to write through.
 * @param harness The harness data key.
 * @param agent The acting agent label.
 * @param event The event kind.
 * @param detail Free-form detail, truncated to the contract bound.
 * @param sessionID Optional session ID attributed to the event.
 */
function appendTraceRow(
  store: JournalStore,
  harness: string,
  agent: string,
  event: string,
  detail: string,
  sessionID?: string,
): void {
  store.appendTrace({
    harness,
    ts: now(),
    agent,
    event,
    detail: detail.slice(0, TRACE_DETAIL_BOUND),
    sessionID: sessionID ?? null,
  })
}

/**
 * Runs one guarded journal write: the degradation gate admits the write or
 * counts it as a latched no-op, the write runs, success clears the latch,
 * and any failure records the drop. Never throws.
 * @param degradation The degradation tracker gating the write.
 * @param write The write body (append or trace insert).
 */
function guardedWrite(degradation: DegradationTracker, write: () => void): void {
  if (!degradation.admit()) {
    degradation.countDropped()
    return
  }
  try {
    write()
    degradation.clearAfterSuccess()
  } catch (e) {
    // Transient lock contention counts the loss without latching: the next
    // write retries from scratch instead of no-op'ing behind a probe that
    // itself re-contends for the same lock.
    if (isTransientBusy(e)) degradation.countDropped()
    else degradation.recordDrop()
  }
}

/**
 * Notifies the optional state-change listener after an append whose entry
 * type is one of the state-changing families: the wiring marks the parent
 * task's evidence bundle dirty with it. Shape-guarded: a row without a
 * string entry type, without a listener, or without a non-empty string
 * `sessionID` notifies nothing. Runs outside the write unit, so a slow
 * listener never holds the database lock. The listener's contract is to
 * never throw, and a violation is contained here: the throw is journaled as
 * an `error` row (not a state-change type, so no recursion) and the append
 * itself is never lost. Mirrors the posture wrap's arm-failure pattern.
 * @param journaler The journaler whose optional listener is notified.
 * @param entry The appended journal entry.
 */
function notifyStateChange(journaler: Journaler, entry: Record<string, unknown>): void {
  const type = typeof entry.type === "string" ? entry.type : ""
  if (!STATE_CHANGE_ENTRY_TYPES.has(type)) return
  if (!journaler.onStateChange) return
  const sid = typeof entry.sessionID === "string" ? entry.sessionID : ""
  if (sid === "") return
  try {
    journaler.onStateChange(sid)
  } catch (e) {
    journaler.journal({ type: "error", error: `state-change listener: ${e}` })
  }
}

/**
 * Creates a `Journaler` over the storage port. The returned writer keeps the
 * seam the state, gate, and wiring layers depend on; everything below it is
 * the database.
 * @param options The journaler options (port, paths, harness, trace, tamper).
 * @returns The DB-backed journaler.
 */
export function createDbJournaler(options: DbJournalerOptions): AnchorDrainJournaler {
  const { store, harness } = options
  const degradation = createDegradationTracker(store)
  const anchors = createAnchorFanout(store, harness, options.tamper.enabled, degradation.recordDrop)
  const journaler: AnchorDrainJournaler = {
    journalPath: options.dbPath,
    harness,
    store,
    journal(entry: Record<string, unknown>): void {
      guardedWrite(degradation, () => {
        const appended = appendChainedEntry(store, harness, entry, options.tamper.epochEntries)
        anchors.queueRefs(appended.refs)
        anchors.noteFamily(appended.family)
      })
      notifyStateChange(journaler, entry)
    },
    bindAnchorSinks: (sinks: AnchorSink[]) => anchors.bind(sinks),
    queueAnchorRefs: (refs: ReadonlyArray<AnchorRef>) => anchors.queueRefs([...refs]),
    anchor(): void {
      anchors.anchor((e) => journaler.journal(e))
    },
    async anchorAsync(): Promise<void> {
      await anchors.anchorAsync((e) => journaler.journal(e))
    },
    async drainAnchorsAsync(journal): Promise<void> {
      await anchors.drainAsync(journal)
    },
    traceEvent(agent: string, event: string, detail: string, sessionID?: string): void {
      if (!options.trace) return
      guardedWrite(degradation, () => {
        appendTraceRow(store, harness, agent, event, detail, sessionID)
      })
    },
  }
  return journaler
}

/** Exposed for the degradation-status surface and tests: reads the persisted
 * dropped-write counter without touching the journaler's latch.
 * @param store The storage port to read through.
 * @returns The persisted dropped-write count (0 when none). */
export function droppedWrites(store: JournalStore): number {
  return readDroppedWrites(store)
}

/** Exposed for the startup dropped-writes re-announcement: resets the
 * persisted dropped-write counter to zero and stamps the reset timestamp,
 * both inside one serialized write unit, so the next announcement counts
 * the window since this reset and a concurrent journaler's stale pending
 * flush (drops stamped at or before the reset) is discarded rather than
 * resurrecting the counter. The reset stamp comes from the same canonical
 * `now()` helper the pending drops are stamped with, so the flush gate's
 * lexical comparison is well-defined across processes.
 * @param store The storage port to write through. */
export function resetDroppedWrites(store: JournalStore): void {
  store.withImmediateWrite((tx) => {
    tx.setMeta(DROPPED_WRITES_KEY, "0")
    tx.setMeta(RESET_TS_KEY, now())
  })
}
