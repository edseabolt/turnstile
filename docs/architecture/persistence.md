# Persistence: journal and restart

How enforcement state outlives a process: the one SQLite database per
turnstile home, what writes it, and how the boot replay folds it back into
gate state.

Parent: docs/architecture.md · Children: persistence-cc · Siblings: gates, gates-lifecycle, gates-dispatch, gates-tool, gates-modes, gates-review-credit, gates-opt-ins, hooks, hooks-session, hooks-tool, hooks-permission-events, claude-code, claude-code-gates, claude-code-review-capture, claude-code-plan-approval, claude-code-hooks, startup-guards, task-flow, policy-injection, policy-injection-cc, policy-status-tail, security, invariants, positioning

turnstile docs › architecture › persistence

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

The Claude Code adapter writes its own journal families into the same
database; their state cycle, telemetry rows, and design decisions live in
[persistence-cc](persistence-cc.md).
