# Tamper evidence: the journal hash chain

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
verdict; verification is described below, anchor sinks in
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

**Verification.** `verifyJournalChain` (`src/journal/verify.ts`) folds the
journal database over the storage port: every distinct `(harness, family)`
pair folds oldest-first, the fold re-derives each row's hash and each
epoch's Merkle root, and the report names the first broken link
(`<harness>/<family>:<seq position>: prevHash|seq|hash mismatch` or an
epoch root/head mismatch). Family labels are the composite
`<harness>/<family>` (for example `opencode/shared`), so two harnesses
sharing a family name cannot collide in the report or in the anchor
cross-check. Epoch indices are monotonic per family, so a `source#epoch`
ref identity is stable for the anchor cross-check.

Every database row is chained (the journaler writes no unchained rows and
allocates `seq` from 1), so the fold has no unchained-row class. A
family's first row folds as a **trust root** only when it carries the
`trust_root` stamp (its `prev_hash` carries out-of-database provenance: the
first converted row of a migrated family, or the oldest survivor after a
retention cut). There the prevHash continuity and expected-seq checks are
waived for that row only (its own hash and a plausible `seq` are still
verified), and the epoch window in progress there is incomplete until the
next committed epoch: its declared root is recorded as declared, because
the window's earliest data rows lie outside the database. An unstamped
first row with an empty `prev_hash` is a genuine chain start, not a trust
root: continuity holds naturally, the expected seq is the adapter's first
allocation (the port allocates per-family `seq` from 1), and the first
epoch window is root-verified like any complete window: the same treatment
the file-world fold gave fresh families. Any other first row folds broken
(`prevHash mismatch`): deleting a prefix of rows without leaving a stamped
boundary is detected, so truncation cannot masquerade as a legitimate
family start. The stamp is a column, not payload, so it sits outside the
hash; a writer able to stamp a truncated family can also re-chain rows
wholesale, which only the external anchor sinks detect.

When `tamperEvidence.verifyOnSessionEnd` is `true` (default `false`), the
session-idle handler runs it once per session and journals the
`chain-verify` verdict, toasting on failure. That shrinks the detection
window from "whenever someone runs the CLI" to one session. The same check
is available offline: `opencode-turnstile prov --verify` folds the chain
and verifies the epoch refs against the configured sinks, exiting 0 on an
intact anchored chain, 1 on the first broken link or any unanchored ref,
and 2 on usage errors.

Row-level inclusion proofs (`prov --verify --session <id>`) are described in
[anchors.md](anchors.md).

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
  flush discards pending drops stamped at or before it: those belong to
  the window the startup announcement already counted, so a degraded
  window is announced once instead of resurrecting the counter at every
  session start.
- **No file locks.** The `withFileLock` primitive is gone from the runtime:
  the Claude Code adapter's state cycle runs its read-replay-decide-append
  window inside one serialized database write unit, and no file lock exists
  (the database serializes writers). The journal append path itself holds
  no file lock, and the durable approved-plan store lives in the database's
  serialized write units.

Rows are chained unconditionally in the database journaler
(`tamperEvidence.enabled` gates the anchor fan-out and verified replay,
not the chain write), so the forking analysis applies to every row. The
default-off consequence: with `enabled: false` closed epochs are committed
but never published, so `prov --verify` (and `verifyOnSessionEnd`) report
their refs unanchored regardless of the flag (verification checks the
anchor stores, not the switch). Running verification without enabling the
fan-out is not a meaningful configuration.

**Differential characterization** (integration-tested in
`tests/journal/tamper-matrix.test.ts`): for each mutation of a captured honest
journal, built through the real write path with a rotation generation and a
task-completion anchor, the observed `prov --verify` verdict must equal the
characterized verdict, so a detector regression (false negative or false
positive) fails loudly:

| #   | Mutation                                                                                    | Expected result                                                                                                                       | Caught by                                                                                                                                            |
| --- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | none (control)                                                                              | verify passes                                                                                                                         | none                                                                                                                                                 |
| 1   | edit one row's payload                                                                      | fail, first broken link reported                                                                                                      | chain fold                                                                                                                                           |
| 2   | delete a row                                                                                | fail                                                                                                                                  | chain fold                                                                                                                                           |
| 3   | insert a fabricated row                                                                     | fail                                                                                                                                  | chain fold                                                                                                                                           |
| 4   | reorder rows                                                                                | fail                                                                                                                                  | chain fold / epoch root                                                                                                                              |
| 5   | fork (branch from an interior row)                                                          | fail                                                                                                                                  | chain fold / epoch root                                                                                                                              |
| 6   | rewrite-all with recomputed chain                                                           | chain folds clean, anchor check fails                                                                                                 | anchor                                                                                                                                               |
| 7   | edit rows within the un-anchored tail                                                       | **passes** (documented residual hole, bounded by the anchor cadence)                                                                  | none                                                                                                                                                 |
| 8   | truncate-and-continue (recurring-cleaner attack: truncate, keep logging into a fresh chain) | fail: previously published epoch roots become underivable from the current file, even though the new chain folds clean and re-anchors | anchor (CLI surfaces it via the unanchored-ref check against the retained store; missing-root detection confirmed at the `verifyJournalChain` level) |
| 9   | commit a wrong epoch root (row re-hashed honestly)                                          | fail: the per-record fold stays clean, so only the epoch-root check catches it                                                        | chain fold / epoch root                                                                                                                              |

Row 7 is deliberate: characterizing what the mechanism _cannot_ see is part
of the verification. Its scope is bounded by the anchoring trigger:
anything written after the last task-completion/session-end anchor is
unverifiable until the next one; if the anchor cadence changes,
re-characterize row 7.

Row 8 differs from a mid-file deletion (row 2): the surviving file is
internally valid from a new genesis, so only the anchor comparison catches
it. The harness also confirms a second task-completion anchor after the
truncation re-anchors the fresh chain without masking row 8's failure.

Row 9 isolates the epoch-root limb specifically: the tampered `chain-epoch`
row is re-hashed honestly, so rows 1–5's per-record detection is bypassed by
construction and the mismatch is attributable to the root/head check alone.
Integrity ≠ fidelity: a chain-valid journal that recorded fabricated
execution hashes fine and passes every row; detecting that class needs
ground-truth correlation outside the journal (out of scope here).

**Honesty caveats.** Integrity is not fidelity: the chain proves the
journal bytes are unchanged since they were written; it cannot prove the
_content_ was true (a gate that lied at write time hashes just as cleanly).
Detection latency is bounded by verification, not by chaining: an attacker
who controls the host can recompute the whole chain and forge the
host-domain `session-state` anchor too. Only the repo- and external-domain
sinks raise the cost above "edit two files", and nothing here stops a
determined host-level adversary (that is the tamper matrix's problem, out
of scope here).

Deletion and rotation semantics: anchor refs outlive the rows they vouch
for, so absence detection keys on the committed root (with the monotonic
epoch index as a bound), not on the ref's presence in the fold. An anchored
ref is reported absent only when its root matches no retained epoch AND its
index is at or above the family's lowest retained index, meaning a gap
within, or truncation of, retained history.

An anchored epoch whose commit
row has rotated out entirely is satisfied silently: after that row is
pruned, absence is undetectable, the same trust domain as journal deletion.
Steady-state `verify` exit 0 is the expected signal; a red verify means
either genuine truncation within retained history or a store/journal
mismatch worth investigating.

One deletion caveat remains: because a retention cut or migration stamps
the oldest surviving row as the trust root, deleting a prefix resets the
chain root there, the same trust domain as deleting the journal outright
(unstamped prefix deletion, by contrast, folds broken). And verify over an
empty or wholly deleted journal with an empty anchor store is vacuously
ok: absence of rows is not evidence of integrity. That is why the anchors
live in a second store (or sink domain) that still names the epochs the
deleted journal should have contained. With anchors retained, that
deletion is exactly what the absence check reports.
