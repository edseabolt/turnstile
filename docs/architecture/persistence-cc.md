# The Claude Code journal family

[← docs/architecture/persistence.md](persistence.md)

How the Claude Code adapter persists state: the same database as the
OpenCode plugin, one family per session, with the state cycle as the only
writer inside a serialized write unit.

The Claude Code adapter writes into the same database as the OpenCode
plugin, under the `claude-code` harness data key. There are no CC-specific
files: the per-session state and the telemetry rows are ordinary chained
journal rows, and the startup guards and journaler wiring are the same ones
the OpenCode plugin runs.

- **Per-`sessionKey` state families**: one family per Claude Code session
  (the sanitized session key is the family rule, reused verbatim from
  `identity.ts`). The state cycle (`src/adapter/claude-code/state-cycle.ts`)
  runs one read-replay-modify-write decision inside a single
  `withImmediateWrite` unit: a `cc-snapshot` row carrying a serialized
  state at a positive replay cursor seeds the state and folds only the rows
  after the cursor (the port's `afterSequence` suffix read); otherwise the
  newest `cc-snapshot` row seeds the four enforcement-bearing identity
  fields (epoch, transcript fingerprint, capabilities digest,
  applied-event cursor) and the ordinary entries fold in chronological
  order deduped by eventId (the full-family fold: the fallback on a first
  load, a legacy snapshot, or a deserialize failure). The cycle appends its
  earned rows plus one `cc-snapshot` row whenever any of those fields
  changed; the persisted snapshot advances the replay cursor to the family
  head before the cycle's own rows (a cycle's rows reach the state through
  their replay, not through the live event) and carries the serialized
  state at that point (`src/adapter/claude-code/state-serialize.ts`), both
  committing inside the same write unit so cursor and state never diverge
  from the committed rows. Event ids are
  allocated from the family's chain sequence inside the write unit, never
  from row count.
- **Post-flush drain snapshot**: the durable-approval and plan-ingestion
  queues ride the serialized state, and the post-commit flush records them
  through their own ports. A flush that recorded at least one entry
  persists the drained state as the family's newest `cc-snapshot` (the
  cycle's own snapshot header with the post-flush serialization; the replay
  cursor stays where the cycle left it, so the cycle's rows still replay and
  restore the state the live event leaves to its rows), so the queues do not
  re-flush on every later cycle. At-least-once recovery is untouched: a
  crash before the drained snapshot lands leaves the older snapshot's
  queues in place and the idempotent flush retries them; a drained-snapshot
  fault journals one `drained snapshot:` error row and never escapes
  enforcement.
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

## Design decisions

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
  the family's chain head. The replay-cursor fields extend the same shape:
  `replayCursor` (the chain sequence the serialized state was folded
  through) and `state` (the serialized session state at that point) ride
  leniently — absent or mistyped restores as cursor 0, no state, the
  full-family fold — so migration-synthesized rows and older writers stay
  readable. The serialized state is bounded by construction: the queues and
  legs it carries are consumed, not accumulated, and retention prunes old
  snapshot rows.
