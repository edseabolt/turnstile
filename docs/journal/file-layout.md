# Turnstile: Journal file layout

Where the turnstile journal lives on disk: the one SQLite database per
turnstile home, and the legacy file trees the migration engine converts.

Parent: docs/journal.md · Children: none · Siblings: entry-types, rotation, retention, replay, chain, anchors, migration

turnstile docs › journal › file-layout

## The metrics home

The metrics home is a parent directory shared by both harnesses. The
default is `~/.turnstile` (`TURNSTILE_HOME` when that env var is set to an
absolute path). The OpenCode legacy journals nest under `<home>/opencode/`
and the Claude Code legacy journals under `<home>/claude-code/`, flat
inside each; both trees are migration sources only (the live journal for
both harnesses is the database at the home root). An explicit
config `home` value is the same parent
home and nests identically; a relative value is ignored and the default
applies.

The standalone CLI read surfaces (the `evidence`, `review`, `status`,
`stats`, `log`, `ps`, `prov`, and `prov-views` commands) read the journal
database at the home root (`<home>/turnstile.db`); the harness is a data
key on every row. A writer outside the two adapters (a script or subagent
one-liner) declares its harness with the `TURNSTILE_HARNESS` environment
variable: a journaler created without an explicit harness argument reads it
instead of defaulting to `opencode`, and an unknown value throws (see
[configuration.md](../usage/configuration.md)). They no longer walk the
legacy JSONL trees, rotation
generations, gzip archives, or `anchors.jsonl`. The read surfaces open the
database read-write, so a first read on a fresh home creates the database
file (about 190 KB, plus `-shm`/`-wal` side files while it is open); no
journal rows are written by a read. The legacy trees below
describe what the migration engine converts (see
[migration](migration.md)); they are not read paths anymore.

## OpenCode family layout (`<home>/opencode/`)

- **`turnstile.jsonl`** (legacy channel): the pre-database shared journal.
  Nothing writes to it: the last writer (the pre-journaler config-error
  sink) is gone; config warnings and errors surface as load warnings and
  journal through the database journaler, and the plugin never creates the
  `<home>/opencode/` directory. The boot replay reads the
  database (see [replay](replay.md)). The migration converts the file into
  the database (see [migration](migration.md)); the startup guard blocks a
  session start while it sits unmigrated beside an empty database.
- **`sessions/<parentID>.jsonl`** (legacy channel): the pre-database
  per-session sinks, same legacy status as the shared file.
- **`approved-plans.jsonl`** (legacy channel): the pre-database durable
  store of bound plan-reviewer approvals. Nothing writes the sidecar
  anymore; the migration converts it into the database's `approvals` table
  (below), and the approval semantics are unchanged (see that bullet).
- **`sessions/<parentID>/evidence.json`**: the local evidence mirror written
  by the standalone `evidence` emitter on every `--out` artifact write
  (best-effort): the same bytes as the committed artifact, co-located with
  the producing session's sink for audit.
- **`archive/`** (and **`sessions/archive/`**) (retired machinery):
  gzip-archived pruned generations of the rotation era. Nothing creates
  them anymore, and the CLI surfaces no longer read them; the migration
  converts or retires them. The legacy trees were bounded by rotation
  rather than retention: each journal family was (1 current + 5
  generations) x 5 MB (about 30 MB per family, about 60 MB for the two
  families), plus the gzip archives (at most 5 pruned generations, about
  2.5 MB per journal; worst case about 65 MB total), and with per-session
  segmentation on, each live session added its own
  `sessions/<parentID>.jsonl` with the same per-file bounds. Those bounds
  describe the files the migration converts; the live database's size
  control is retention (see [retention](retention.md)).
- **`gate-events.log`** (retired machinery): the pre-database trace file.
  Trace rows land in the database's `trace_events` table now; the migration
  converts the file, and no surface reads it anymore.
- **`<file>.lock`** (retired machinery): transient lock directories
  (never data), the atomic mkdir mutex of the file-era guarded appends. The
  durable approved-plan store's lock is retired with the sidecar, and the
  Claude Code adapter's pidfile locks are retired with its file sinks (the
  database serializes both). A lock older than its staleness bound (10 s) is stolen
  once as a crashed holder's; the steal is journaled. Released (rmdir) when
  the guarded write returns; a lock left behind means a crashed process and
  disappears on the next contended write past the bound.
- **`turnstile.db`**: the journal database (the one SQLite database per
  turnstile home, at the home root; see [the chain doc](chain.md)). The
  session-state anchor store lives here as the `anchors` table, written
  only when `tamperEvidence.enabled` is `true` (see
  [tamper evidence: the hash chain](chain.md) and
  [anchors](anchors.md)): one row per published epoch ref, recorded by the
  `session-state` sink at the task-completion and session-end triggers. An
  open refuses a file whose version stamp, table set, or table column
  shapes do not match this build's schema (see
  [migration](migration.md) for the open guards).
- **`anchors.jsonl`** (legacy, read-only): the pre-database session-state
  anchor store. Nothing writes it anymore; the migration converts it into
  the database's `anchors` table (see [migration](migration.md)), which the
  CLI mirror reads now.
- **the `approvals` table** (inside `turnstile.db`): the durable
  approved-plan store. One row per record, keyed `(harness, project, key)`:
  the plan's content key and the project scope the approval was recorded
  under (derived from the resolved project directory), plus the plan file
  name (`name` column) and the scheme tag (`scheme` column, `"spec"` or
  null) as first-class columns. The plan store is load-bearing beyond
  approvals: a draft row whose text contains `## Decomposition` activates
  the executor chunk-citation gate, so plans recorded here are enforcement
  inputs, not scratch files. Two same-project
  records whose plan content shares one content key intentionally collapse,
  last write wins: the read path verifies a plan by its content key, so a
  name-keyed identity would split records the read path cannot tell apart.
  The `provenance` column records who granted the approval: `"reviewer"`
  (a plan-reviewer APPROVE), `"human"` (a human release or prompt
  admission), or null (a draft row, a pre-provenance row from before the
  column existed, or an approval recorded by an older writer). The label is
  informational only, surfaced by the `status` and `review` CLIs: it never
  affects the verdict, and only a `scheme: "spec"` record satisfies the
  plan gate.

  New rows carry `scheme = 'spec'`; the key is the plan's
  spec-region sha256. A row without the tag was written under the legacy
  whole-file scheme, or an unknown newer scheme. A record covers a plan when
  its key equals the file's spec-region key or its whole-file key; then the
  plan is not pending. The whole-file key is the sha256 of the file's bytes
  at the current plans scan. A cached scan may reflect the bytes at its last
  refresh rather than the current file. A progress-only edit leaves the
  spec region (and the cached scan signature) unchanged, so a legacy record
  can be honored across such an edit, and the re-key it performs writes the
  current spec key.

  The first legacy match is transparently re-keyed to the current scheme:
  the re-keyed row is upserted under the spec key, the superseded legacy
  row is deleted, and one replay-inert `plan-rekey` journal row with
  `reason: "durable-key-scheme"` is journaled (chained through the
  journaler; under per-session routing it lands in the owning session's
  family). The probe reads the table under the plan's two candidate content
  keys (spec key first, then whole-file key), so a record is found by what
  it verifies, not by the plan's name. A record matching neither key leaves
  the plan pending with cause `never-approved` at the table probe; the
  `durable-key-stale` cause (the enforcing dispatch's distinct reason and
  recovery message) applies within the process that recorded the approval,
  whose probe cache still remembers the record the edited plan no longer
  matches.

  A record is written when a _bound_ plan-reviewer APPROVE credits the
  gate (provenance `"reviewer"`), or when a human release or prompt
  admission records one (provenance `"human"`). An unbound reviewer
  approval falls back to the project's sole plan row: when the plan store
  holds exactly one text-bearing row for the project, the approval binds to
  it; with zero or multiple rows it records nothing. Human releases and
  prompt admissions never fall back: they record only when they name a
  single resolvable plan.

- **the `evidence` table** (inside `turnstile.db`): the first-class evidence
  bundle store. One row per emitted artifact bundle, keyed
  `(harness, session_id, bundle_id)` with the content-addressed `bundle_id`
  (the truncated sha256 of the canonical bundle document), so a re-recorded
  identical bundle is a no-op and concurrent emitters never collide: the
  database serializes writers and the primary key dedups. The standalone
  `evidence` emitter records one row on every `--out` artifact write (the
  artifact document itself, redacted by construction) and stamps `recorded_at`
  (the artifact-write time) in the same serialized write unit; a re-record
  re-stamps the existing row instead of duplicating it. The table records
  the emit, not a git lifecycle: committing or pushing the artifact files
  is a git fact the journal does not track. Stdout output, `--validate`,
  and a degraded emit record nothing. The migration converts the legacy
  Claude Code evidence sink into the same rows (see
  [migration](migration.md)).

  Upgrade note: the legacy `approved-plans.jsonl` sidecar converts once per
  migration run, but the migration never treats the sidecar as finished
  (see [migration](migration.md)): every run re-reads it, and records the
  database does not hold yet still convert. A home that migrated while a
  ledger version still wrote the sidecar keeps working: the approvals the
  sidecar gained between that migration and this upgrade convert on the
  next migration run instead of being stranded behind the meta stamp (the
  plan gate would otherwise re-block them as never approved). Records
  already stored count as duplicates in the report, so re-approval of an
  unchanged plan costs nothing.

  A plan whose content key still matches a record under the current
  project is not _pending_: the plan gate stays green for it even after the
  journal's APPROVE row has aged out of the replay window and across prompt
  resets. The exemption is re-derived from the durable record, not the
  session bucket. A dispatch whose resolved plan is not pending is exempt
  even while unrelated plans stay pending.

  A record restores no session bucket itself (`hasPlanVerdict` and kin
  remain replay-only). An edited or replaced plan (content-key mismatch) or
  another project's plan stays pending. Read or write failures are
  fail-open: journaled, never blocking.
