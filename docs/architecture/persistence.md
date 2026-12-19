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
`getApproval`) by both harnesses: the OpenCode dispatch path records the
bound plan at verdict time, and the Claude Code adapter records it after
the hook cycle commits and probes the record (read-only) in its plan
gate. Each record carries a `provenance` label (`"reviewer"` or
`"human"`, informational only; see
[the file-layout doc](../journal/file-layout.md)). The session-state anchor store is the database's
`anchors` table. Size
control for the journal is the retention feature
(`journal.retention.maxRows` / `maxAgeDays`): the step in
`src/journal/retention.mjs` cuts the oldest rows per `(harness, family)` at
every session end (and via the `retention` CLI), with the approval/evidence
carve-out protecting referenced rows (see
[the retention doc](../journal/retention.md)); the retired file-rotation
machinery no longer sets any bound. `replayTailLines` (default 2000)
bounds the boot window.
The standalone `evidence` emitter is the one external writer: each
artifact write appends one chained `event:"emit"` row, records one
content-addressed bundle row in the `evidence` table (record-stamped in the
same write unit), and mirrors the artifact to
`sessions/<parentID>/evidence.json` beside the session's sink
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
rather than losing it). The reset and the counter's flush each run inside
one serialized write unit, and the reset stamps a timestamp that discards
pending drops from the announced window, so a concurrent process's stale
flush cannot resurrect the counter. A transient lock-contention failure
(SQLITE_BUSY/SQLITE_LOCKED) counts the dropped write without latching
degradation; only non-contention failures latch (see
[journal/chain.md](../journal/chain.md)). The database open itself carries
three hard stops of the same family: the version guard (the shared
admission in `src/journal/version-gate.mjs`: a version newer than the
build, below the oldest upgrade step, or unparseable is refused; an
upgradeable older version is upgraded in place on a read-write open and
refused with one-time-upgrade guidance on a read-only one), the
foreign-table
guard, and the table-shape check (`assertTableShapes` in
`src/journal/shape-guard.mjs`), which refuses a file whose version stamp
matches but whose table columns do not match the DDL this build ships (see
[journal/migration.md](../journal/migration.md)). These startup and open
checks are the plugin's only fail-closed paths; every hook body stays
fail-open.

The full catalog lives in [journal/entry-types.md](../journal/entry-types.md). It lists every entry
type with its replay fold, the file layout, rotation
mechanics, and the tamper-evidence hash chain.

## Claude Code journal family

The Claude Code adapter writes into the same database as the OpenCode
plugin, under the `claude-code` harness data key. There are no CC-specific
files: the per-session state and the telemetry rows are ordinary chained
journal rows, and the startup guards and journaler wiring are the same ones
the OpenCode plugin runs.

- **Per-`sessionKey` state families**: one family per Claude Code session
  (the sanitized session key is the family rule, reused verbatim from
  `identity.ts`). The state cycle (`src/adapter/claude-code/state-cycle.ts`)
  runs one read-replay-modify-write decision inside a single
  `withImmediateWrite` unit: the full family replays per cycle (no cursor),
  the newest `cc-snapshot` row seeds the four enforcement-bearing identity
  fields (epoch, transcript fingerprint, capabilities digest,
  applied-event cursor), the ordinary entries fold in chronological order
  deduped by eventId, and the cycle appends its earned rows plus one
  `cc-snapshot` row whenever any of those fields changed. Event ids are
  allocated from the family's chain sequence inside the write unit, never
  from row count.
- **Telemetry rows**: the shim's rows (`unmatched-agent-type`,
  `lock-overrun`, `capture-fallback`, `invalid-verdict`, `error`,
  `leg-already-credited`, `stop-credit-relay`) journal as
  ordinary chained rows through the journaler into the `claude-code/shared`
  family, the same journaled-telemetry surface the OpenCode side uses. Rows
  emitted while the state cycle's write unit is open are queued and journal
  through the same seam after the unit commits or fails: a journal append
  inside the unit would nest a second `BEGIN IMMEDIATE` on the same
  connection, which fails and drops the row. The cycle's own `lock-overrun`
  row journals after the flush, so it reads last. They
  never enter a session family, so the state fold never sees them. The
  `lock-overrun` row keeps its historical name: it now records a state
  cycle that could not run (a busy-timeout give-up under the shim's
  wall-clock budget, or any storage fault, whose message the row carries),
  and the row shape is unchanged for telemetry consumers.
- **Serialization cost and growth**: the cycle's gate evaluation runs
  inside its `BEGIN IMMEDIATE` write unit, which serializes writers across
  every family in the database, so a long gate scan (a large plan store) can
  delay other sessions' writers, and a busy-timeout loser fails open with
  its gate skipped. Family growth is unbounded in this design: a changing
  transcript fingerprint appends a `cc-snapshot` row per hook call, and the
  open epoch's leaf list is re-read and re-written on every append, until
  the retention boundary owns size control.
- **No file locks**: the pidfile protocol (`lock-pidfile.ts`,
  `lock-acquire.ts`) is deleted. Cross-process serialization is exclusively
  the database's: `BEGIN IMMEDIATE` covers the read-replay-decide-append
  window for a family. The pidfile liveness probe survives only inside the
  migration engine (`src/journal/migrate.ts`) as a legacy-process check: a
  live holder's `.pidlock` still refuses a migration.

### Design decisions

- **Transcript fingerprint and idempotent apply.** The fingerprint is path
  plus size plus mtime, so it changes on every transcript append. Replay
  apply MUST therefore be idempotent per eventId: the eventId dedup protects
  row identity (the same row is never applied twice), not apply-side
  effects; a fingerprint change resets the cursor and forces a full
  re-replay, and only per-eventId idempotence keeps that re-replay from
  double-applying.
- **Epochs close at the configured cadence on both CC write paths.**
  The state cycle's appends and the hook journaler's telemetry rows
  both take `tamperEvidence.epochEntries`, so CC families commit
  `chain-epoch` rows and Merkle roots like OpenCode families. The hook
  shim resolves the configured anchor sinks for harness `claude-code`
  at deps build and drains pending refs (publish without a partial
  close) at the end of every hook invocation; the state cycle hands
  its committed epoch refs to the journaler's fan-out. Every publish
  path first re-queues committed-but-unanchored epoch refs (the
  stranded-ref heal, witnessed by the `anchors` table when a
  `session-state` sink is bound), so a ref stranded by a process
  killed before its drain anchors on the next invocation. A family's
  open tail epoch folds ok and stays unanchored until it fills (the
  same residual the anchor cadence bounds on OpenCode).
- **Snapshot rows are the persistence channel, not a header.** The old
  seven-field sink header is retired: its payload shape survives inside the
  `cc-snapshot` rows (the same shape the migration engine synthesizes, so
  the migration's content dedup recognizes live rows), but only the four
  enforcement-bearing fields are read back; the sequence counter lives in
  the family's chain head.
