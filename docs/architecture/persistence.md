# Persistence: journal and restart

![Journal and replay](../images/d05-persistence.svg)

The journal is the plugin's only persistence edge. It lives outside the
repo under the turnstile home `~/.turnstile` (override with the
absolute-only `TURNSTILE_HOME`; the OpenCode family under
`opencode/`). The store is the one SQLite database per home
(`<home>/turnstile.db`): rows are keyed by the harness data key and routed
to the `shared` family or a per-session family (the session-key shape
rule). Bound plan approvals live in the database's `approvals` table,
written and read through the storage port (`upsertApproval` /
`getApproval`), and the session-state anchor store is the database's
`anchors` table. Size
control for the journal arrives with the retention feature
(`journal.retention.maxRows` / `maxAgeDays`); the retired file-rotation
machinery no longer sets any bound. `replayTailLines` (default 2000)
bounds the boot window.
The standalone `evidence` emitter is the one external writer: each
artifact write appends one unchained `event:"emit"` row and mirrors the
artifact to `sessions/<parentID>/evidence.json` beside the session's sink
(best-effort, fail-open).

On restart, `replayGatePasses` (`src/state/ledger.ts`) reads each
family's tail through the storage port (`readEntries` with
`tailPerFamily`, bounded by `replayTailLines`). It merges by `ts` and
folds last-wins per session. It
restores gate flags, verdicts, ensemble counts, the ensemble identity
lists (the `ensemble-identity` rows written at reviewer result delivery
under an active `reviewEnsembleDiversity` mode, folded newest-clamped to
the ensemble size and then to the restored count; the default `off` never
writes or reads them), the observe period, and
the suspension map. The `prov:stated` / `prov:denied` / `prov:waiver` /
`prov:override` decision-ledger rows ride the same journal. Every read
error is fail-open: the journaler records it and never throws.

With `tamperEvidence.enabled` true, replay is chain-verified: each
family's stored rows fold through `verifyReplayRows`
(`src/state/replay-verify.ts`) before the merge, and only chain-verified
rows restore state. A forged unchained row, a hash-mismatch row and its
family tail, and legacy pre-chain rows are excluded as `unverified`
replay drops, and each broken family journals one
`{type:"replay", error:true, detail}` row. With the switch off (the
default), replay is unverified and byte-identical to the pre-chain
behavior; disabling the switch is the recovery valve for a broken chain.
The chain is tamper evidence, not authentication: a writer who controls
the file can recompute a valid tail, so a deliberate full re-forge is
detectable only against the epoch anchors.

Concurrent writers serialize at the database level: the chained journal
append is composed inside one `BEGIN IMMEDIATE` write unit
(`withImmediateWrite` on the storage port), so no file-lock machinery
guards the journal rows. The durable approval records need no lock
either: `upsertApproval` writes one `approvals` table row through the
port (a single atomic upsert statement), and the probe reads it back
with `getApproval`; there is no sidecar file and no cross-process file
lock on the approval path. See
[journal/chain.md](../journal/chain.md) for the locking contract.

Session start is guarded once per process by two deliberate fail-closed
checks (`src/journal/startup-guards.ts`): the migration guard blocks the
start while legacy manifest journal files sit beside an absent or empty
database (`opencode-turnstile migrate` converts them, see
[journal/migration.md](../journal/migration.md)), and the writability probe
blocks a start whose database cannot take writes. A persisted dropped-writes
counter is read at each start and reset after the re-announcement is
delivered, so a degraded session is re-announced once with the window since
the last announcement (a crash before the reset repeats the announcement
rather than losing it). These are
the plugin's only fail-closed paths; every hook body stays fail-open.

The full catalog lives in [journal/entry-types.md](../journal/entry-types.md). It lists every entry
type with its replay fold, the file layout, rotation
mechanics, and the tamper-evidence hash chain.

## Claude Code journal family

The Claude Code adapter keeps its own journal family beside the OpenCode
one, under `~/.turnstile/claude-code/`:

- **Per-`sessionKey` state sinks**: `sessions/<sessionKey>.jsonl`, one per
  Claude Code session. The first line of the current file is the snapshot
  header (`CcSnapshotHeader`): the session key, the identity epoch, the
  transcript fingerprint, the applied-event cursor (`lastAppliedEventId`),
  the event-id sequence counter (`lastSequence`), the byte offset where the
  first replay row begins, and the capabilities digest. Replay walks the
  generations newest-first, ignores a torn tail, dedups rows by eventId
  within the replay scope, and seeds the sequence counter by a max-scan over
  all sink rows (never row count).
- **Telemetry sink**: `telemetry.jsonl`, one file for the whole family. The
  telemetry rows (`unmatched-agent-type`, `lock-overrun`,
  `lock-unavailable`, `lock-unsupported`, `capture-fallback`,
  `invalid-verdict`, `error`) are excluded from the replay tail (they never
  enter a state sink, so replay never folds them) but counted toward
  rotation sizing: the telemetry sink rotates under the same shared policy
  as the state sinks (5 MB, 5 generations, gzip archive parity).
- **Pidfile locks**: `sessions/<sessionKey>.jsonl.pidlock`, the guard for
  each state sink's locked read-replay-modify-write cycle.

### The pidfile lock protocol

The state lock is a unified pidfile protocol on Linux, macOS, and Windows
(`src/adapter/claude-code/lock-pidfile.ts`, `lock-acquire.ts`): an atomic
`O_EXCL` create (unique temp file plus hardlink, so a concurrent acquirer
never observes an empty pidfile) carrying the holder pid, liveness checked
with `kill(pid, 0)` (`EPERM` counts as alive: on Windows it means a live
process the caller may not signal). A dead or unparseable holder is stolen
on the first contended acquire; a live holder is never stolen, whatever its
age. Acquisition retries within the shim budget; an overrun, an unsupported
platform, and a non-`EEXIST` create failure (a filesystem without hardlink
support) each fail open with their own telemetry row. This unified protocol
supersedes the plan's flock-on-Linux half of the lock acceptance criterion:
the user requires Windows, and Windows has no flock equivalent without
native modules, so one pidfile protocol serves all three platforms.

**PID-reuse recovery.** A crashed holder's pidfile can be wedged by pid
reuse: until the recycled process exits, its pid looks alive and the lock is
never stolen, so the observable is repeated `lock-overrun` telemetry rows on
that session. The remedy is manual: delete
`sessions/<sessionKey>.jsonl.pidlock`; the next acquire recreates it. The
pidfile lives beside the per-session sink, so the blast radius is one
session.

### Design decisions

- **Transcript fingerprint and idempotent apply.** The fingerprint is path
  plus size plus mtime, so it changes on every transcript append. Replay
  apply MUST therefore be idempotent per eventId: the eventId dedup protects
  row identity (the same row is never applied twice), not apply-side
  effects; a fingerprint change resets the cursor and forces a full
  re-replay, and only per-eventId idempotence keeps that re-replay from
  double-applying.
- **Pending continuations are caller-held.** The pending-continuation list
  is in-process state held by the caller, not journaled. Records must be
  epoch-scoped (a continuation armed in one epoch never resolves in a later
  one) and persisted by the wiring chunk, which owns the durable store.
- **Row-history compaction is deliberately deferred.** The sink's row
  history grows with the session; the growth bound is the rotation policy
  (5 MB per generation, 5 generations), not a compaction pass. When
  compaction is implemented, the header's `lastAppliedEventId` is the
  compaction point: rows at or before the cursor are droppable because the
  cursor records they were applied.
