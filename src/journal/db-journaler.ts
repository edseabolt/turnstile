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
 * survives a restart); a successful operation clears the latch. Only the
 * deliberate `BLOCKED by turnstile:` messages ever throw, and none live
 * here.
 */

import { publishRefs } from "./anchor.ts"
import { merkleRoot, recordHash, canonicalJson } from "./chain.ts"
import { now, REPLAY_SESSION_RE } from "./journal-fs.ts"
import type { AnchorRef, AnchorSink } from "../util/types.ts"
import type { Journaler } from "./journal.ts"
import type { JournalStore, WriteTx } from "./store.ts"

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

/** Upper bound on a stored trace detail, matching the file trace contract. */
const TRACE_DETAIL_BOUND = 200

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
  const raw = store.getMeta(DROPPED_WRITES_KEY)
  return raw !== null && /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : 0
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

/**
 * Closes the open epoch on a family inside the caller's write unit: appends
 * a chained `chain-epoch` row carrying the Merkle root and head, records the
 * pending anchor ref, and returns the advanced head state (the epoch row
 * itself is chained but is not a data row of the next epoch).
 * @param tx The transaction-scoped write view.
 * @param harness The harness data key.
 * @param family The family key.
 * @param seq The next sequence number (the data row's seq plus one).
 * @param prevHash The hash of the last appended row (the epoch row's prev).
 * @param epochIndex The 0-based index of the epoch being closed.
 * @param epochLeaves The epoch's data-row hashes, oldest first.
 * @param pendingRefs The pending anchor-ref list (appended to).
 * @returns The advanced head state: next seq, the epoch row's hash, the
 *     next epoch index, and an empty leaf list.
 */
function closeEpochInTx(
  tx: WriteTx,
  harness: string,
  family: string,
  seq: number,
  prevHash: string,
  epochIndex: number,
  epochLeaves: readonly string[],
  pendingRefs: AnchorRef[],
): { seq: number; headHash: string; epochIndex: number; epochLeaves: string[] } {
  const ts = now()
  const count = epochLeaves.length
  const root = merkleRoot([...epochLeaves])
  const head = epochLeaves[count - 1]!
  const row = insertChainedRow(
    tx,
    harness,
    family,
    ts,
    { type: "chain-epoch", source: family, epoch: epochIndex, count, root, head },
    prevHash,
  )
  pendingRefs.push({ sink: "", source: family, epoch: epochIndex, root, head, ts })
  return { seq: seq + 1, headHash: row.hash, epochIndex: epochIndex + 1, epochLeaves: [] }
}

/**
 * Creates a `Journaler` over the storage port. The returned writer keeps the
 * seam the state, gate, and wiring layers depend on; everything below it is
 * the database.
 * @param options The journaler options (port, paths, harness, trace, tamper).
 * @returns The DB-backed journaler.
 */
export function createDbJournaler(options: DbJournalerOptions): Journaler {
  const { store, harness } = options
  const pendingRefs: AnchorRef[] = []
  let boundSinks: AnchorSink[] = []
  // Families this journaler appended to, so anchor() closes only the
  // partial epochs this process's writes opened (the DB holds the rest).
  const families = new Set<string>()
  // Sticky degradation latch, mirrored into `meta` (see DEGRADED_KEY): set
  // by the first dropped write, cleared by the next successful operation.
  let degraded = false
  // Drops whose counter increment could not be persisted yet (the database
  // was still unwritable when the write dropped, e.g. a busy lock): flushed
  // to `meta` by the next operation that can write.
  let pendingDrops = 0

  /** Persists the pending drop count, keeping it in memory when the meta
   * write itself cannot land (the flush retries on a later operation). */
  const flushDrops = (): void => {
    if (pendingDrops === 0) return
    try {
      store.setMeta(DROPPED_WRITES_KEY, String(readDroppedWrites(store) + pendingDrops))
      pendingDrops = 0
    } catch {
      // still unwritable: the count stays pending
    }
  }

  /** Records one dropped write: latches (first failure in a window persists
   * the latch row) and counts the loss in `meta`. Both writes are guarded:
   * a failing store must not turn the fail-open path into a throw. */
  const recordDrop = (): void => {
    const first = !degraded
    degraded = true
    pendingDrops += 1
    try {
      if (first) store.setMeta(DEGRADED_KEY, "1")
    } catch {
      // the latch write is best-effort; the drop is already counted
    }
    flushDrops()
  }

  /** Clears the degradation latch after a successful operation, persisting
   * the reset so the status surface stops reporting the window. */
  const clearDegraded = (): void => {
    flushDrops()
    if (!degraded) return
    degraded = false
    try {
      store.setMeta(DEGRADED_KEY, "0")
    } catch {
      // the latch reset is best-effort; the write itself succeeded
    }
  }

  /** Runs one chained append for the entry's family inside a single
   * serialized write unit, closing the epoch at the configured cadence. */
  const appendEntry = (entry: Record<string, unknown>): void => {
    const family = familyFor(entry)
    const ts = now()
    const epochEntries = options.tamper.epochEntries
    store.withImmediateWrite((tx) => {
      const head = tx.readChainHead(harness, family)
      const epochIndex = head?.epochIndex ?? 0
      const row = insertChainedRow(tx, harness, family, ts, entry, head?.headHash ?? "")
      let state = {
        seq: row.seq,
        headHash: row.hash,
        epochIndex,
        epochLeaves: [...(head?.epochLeaves ?? []), row.hash],
      }
      if (state.epochLeaves.length >= epochEntries) {
        state = closeEpochInTx(
          tx,
          harness,
          family,
          state.seq,
          state.headHash,
          state.epochIndex,
          state.epochLeaves,
          pendingRefs,
        )
      }
      tx.writeChainHead({ harness, family, ...state, updatedAt: ts })
    })
    families.add(family)
  }

  /** Closes every partial epoch this process's writes opened, one write
   * unit per family, so no data rows stay unanchored. */
  const closePartialEpochs = (): void => {
    for (const family of families) {
      try {
        store.withImmediateWrite((tx) => {
          const head = tx.readChainHead(harness, family)
          if (!head || head.epochLeaves.length === 0) return
          const closed = closeEpochInTx(
            tx,
            harness,
            family,
            head.seq + 1,
            head.headHash,
            head.epochIndex,
            head.epochLeaves,
            pendingRefs,
          )
          tx.writeChainHead({ harness, family, ...closed, updatedAt: now() })
        })
      } catch {
        recordDrop()
      }
    }
  }

  return {
    journalPath: options.dbPath,
    journal(entry: Record<string, unknown>): void {
      try {
        appendEntry(entry)
        clearDegraded()
      } catch {
        recordDrop()
      }
    },
    bindAnchorSinks(sinks: AnchorSink[]): void {
      boundSinks = sinks
    },
    anchor(_trigger: "task-complete" | "session-end", _sessionID?: string): void {
      if (!options.tamper.enabled) return
      closePartialEpochs()
      publishPendingRefs(pendingRefs, boundSinks, (e) => this.journal(e))
    },
    async anchorAsync(
      _trigger: "task-complete" | "session-end",
      _sessionID?: string,
    ): Promise<void> {
      if (!options.tamper.enabled) return
      closePartialEpochs()
      await publishPendingRefsAwait(pendingRefs, boundSinks, (e) => this.journal(e))
    },
    traceEvent(agent: string, event: string, detail: string, sessionID?: string): void {
      if (!options.trace) return
      try {
        store.appendTrace({
          harness,
          ts: now(),
          agent,
          event,
          detail: detail.slice(0, TRACE_DETAIL_BOUND),
          sessionID: sessionID ?? null,
        })
        clearDegraded()
      } catch {
        recordDrop()
      }
    },
  }
}

/** Exposed for the degradation-status surface and tests: reads the persisted
 * dropped-write counter without touching the journaler's latch.
 * @param store The storage port to read through.
 * @returns The persisted dropped-write count (0 when none). */
export function droppedWrites(store: JournalStore): number {
  return readDroppedWrites(store)
}
