# Tamper evidence: the journal hash chain

The chain fields every journaled row carries, the epochs that batch them,
and the database-level serialization that keeps concurrent appends from
forking the chain.

Parent: docs/journal.md · Children: none · Siblings: file-layout, entry-types, rotation, retention, replay, evidence, evidence-badge, chain-verification, anchors, anchors-plugin-sink, migration

turnstile docs › journal › chain

Every journaled row in the database journaler carries three chain fields
appended after the payload: `seq` (per-family monotonic counter, allocated
by the storage port from 1), `prevHash`
(the previous row's hash, `""` for the first), and `hash`, the SHA-256 over
the canonical JSON (RFC 8785-style: sorted keys, no whitespace) of
`{prevHash, ts, payload}` (`src/journal/chain.ts`, `node:crypto` only, zero runtime
dependencies). Editing, deleting, or reordering any row breaks every hash
after it.

The file journaler had one deliberately unchained row class, defined by
origin, not payload: rows written from inside the chained path itself
while that path was degraded (the degraded append's unchained entry and
the rotation lock's `rotation-lock-stale:` row). Chaining them would
recurse: the chained append is what failed. The DB journaler has no such
class: a degraded write is dropped and counted in `meta`, never written
unchained. Ledger-side rows whose payload happens to begin with
`journal-lock:` (for example the approval-lock error row) are not
unchained either: they are written from `src/state/ledger.ts` and are
chained like every other ledger row.

Epochs batch the chain for verification and
[anchoring](anchors.md). Every `epochEntries`
data rows (default 512, matching the rotation cadence), the journaler
appends a `chain-epoch` row, itself chained like any other, carrying
`{source, epoch, count, root, head}`. The `root` is the Merkle root over
the epoch's data-row hashes (pairwise `sha256(a + b)`, an odd trailing node
hashed with itself, the single survivor hashed with itself once more). The
`head` is the epoch's last data-row hash. Two more entry types ride the
chain: `chain-epoch` (the commit above) and `chain-verify` (the session-end
verdict; verification is described in
[chain-verification.md](chain-verification.md), anchor sinks in
[anchors.md](anchors.md)).

Claude Code families close epochs at the same configured cadence: both
CC write paths (the hook journaler and the state cycle) take
`tamperEvidence.epochEntries`, and each hook invocation drains the closed
refs to the configured sinks before it exits.

**Stranded refs and the heal.** The pending-ref list is in-memory, so a
writer killed between an inline epoch close and its publish leaves a
committed `chain-epoch` ref that no sink received. Every publish path (the
task-completion anchor, the session-end anchor, and the Claude Code drain)
re-queues committed-but-unanchored refs first: `chain-epoch` rows whose
`(harness, source, epoch)` identity has no matching `anchors`-table row are
re-published, so the next invocation heals a stranded epoch. A re-publish
is a no-op at the session-state sink once it lands (`INSERT OR IGNORE` on
the identity key), and a publish that fails retries on the next publish
path instead of stranding permanently. The `anchors` table is written only
by the `session-state` sink, so the heal runs only when that sink is bound.
Enabling tamper evidence after history has accumulated lands in the same
heal: epochs closed while the flag was off stay unanchored until the next
publish path runs, so the red verify clears on the next Claude Code
invocation (or the next OpenCode task completion or session end), not at
the moment the flag changes.
That is the residual window, stated honestly: a git-only selection has no
store that records what it received, so the heal cannot bound a re-publish
and does not run; a ref stranded before its git publish there stays
unanchored until something republishes it manually, and verify reports the
family red in the meantime. The heal itself is fail-open: a read problem
journals an `anchor-heal:` error row and the publish path continues.

**Cross-process append serialization.** Two OpenCode instances sharing a
turnstile home append to the same journal database. Without coordination,
both could read the same chain head and both append, forking the chain (two
rows with the same `seq` and `prevHash`), which the verify fold reports as
broken. The append path closes that window at the database layer
(`src/journal/db-journaler.ts` over the storage port in
`src/journal/store.ts`):

- Every chained append runs inside one serialized write unit
  (`withImmediateWrite`, rendered by SQLite as `BEGIN IMMEDIATE`): the
  chain head is read from the `chain_heads` table, the row hash is computed,
  the row is inserted, and the head is upserted, all inside the unit. The
  database serializes writers; there is no file-lock machinery and no
  in-process cache to revalidate. A concurrent writer waits (bounded by
  `busy_timeout`) and then reads the committed head.
- **Fail-open degradation.** When the write unit cannot commit within the
  busy bound, or an insert fails, the write is dropped, not blocked. A
  transient lock-contention failure (SQLITE_BUSY or SQLITE_LOCKED after
  the busy timeout) counts the dropped write but does not latch: the next
  write retries from scratch, so one busy blip cannot amplify into a
  sustained degraded window. Only non-contention failures latch: a sticky
  in-process latch suppresses further write attempts behind a bounded
  reset probe, and the latch clears on the next successful operation. No
  row is ever written unchained: a degraded append leaves no partial row
  behind, so the next successful append continues from the committed head
  instead of forking.
- **Serialized dropped-writes counter.** The counter's flush and the
  startup reset each run inside one `withImmediateWrite` unit (the
  transaction view exposes `getMeta`/`setMeta`), so a concurrent flush and
  reset serialize at the database level. The reset stamps a reset
  timestamp (both stamps come from the one canonical `now()` helper, so
  the lexical comparison is well-defined across processes), and a later
  flush discards pending drops stamped at or before it: those belong to the
  window the startup announcement already counted, so a degraded
  window is announced once instead of resurrecting the counter at every
  session start.
- **No file locks.** The `withFileLock` primitive is gone from the runtime:
  the Claude Code adapter's state cycle runs its read-replay-decide-append
  window inside one serialized database write unit, and no file lock exists
  (the database serializes writers). The journal append path itself holds
  no file lock, and the durable approved-plan store lives in the database's
  serialized write units.

How the chain is verified (the fold, the trust-root stamp, the
differential tamper matrix, and the deletion semantics) lives in
[chain-verification.md](chain-verification.md).
