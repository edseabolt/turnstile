# Journal file layout

## The metrics home

The metrics home is a parent directory shared by both harnesses. The
default is `~/.turnstile` (`TURNSTILE_HOME` when that env var is set to an
absolute path). The OpenCode journals nest under
`<home>/opencode/` and the Claude Code adapter's journals under
`<home>/claude-code/`, flat inside each. An explicit
config `home` value is the same parent
home and nests identically; a relative value is ignored and the default
applies.

Reads cover more than writes, on the standalone CLI surfaces only (the
`evidence`, `review`, `status`, `stats`, and `prov` commands). Besides the
resolved family roots, those commands walk the pre-rename default trees
under `$XDG_DATA_HOME/opencode/metrics` (defaulting to
`~/.local/share/opencode/metrics`; both its `opencode/` and `claude-code/`
subtrees) and the pre-upgrade default tree `$XDG_DATA_HOME/turnstile`
(defaulting to `~/.local/share/turnstile`; both harness subtrees) so
journals written by an older install stay visible, and, only while an
explicit home is set, the old flat explicit layout (`<home>/sessions/`,
`<home>/turnstile.jsonl`). Runtime replay and verify do not fall back:
they read the resolved family root only, so removing `XDG_DATA_HOME` from
the environment strands the legacy trees for the CLI surfaces the same way
an explicit-root change strands an explicit home.
Writes go to the resolved family roots only; there is no one-time
migration. For reads, a session id present in several trees is read from
every tree that holds it (a session whose rows straddle a rename folds
completely); for emit routing, the first tree in the fixed order wins:
resolved OpenCode, resolved Claude Code, pre-rename OpenCode, pre-rename
Claude Code, pre-upgrade default OpenCode, pre-upgrade default Claude
Code, old explicit flat.

## OpenCode family layout (`<home>/opencode/`)

- **`turnstile.jsonl`** (legacy channel): the pre-database shared journal.
  Nothing journals to it since the DB journaler; pre-journaler config
  errors (`journalConfigError`) still append, and the CLI surfaces still
  read it until the script rewrites. The boot replay reads the database
  (see [replay](replay.md)). The migration converts the file into the
  database (see [migration](migration.md)); the startup guard blocks a
  session start while it sits unmigrated beside an empty database.
- **`sessions/<parentID>.jsonl`** (legacy channel): the pre-database
  per-session sinks, same append and read status as the shared file.
- **`sessions/<parentID>/evidence.json`**: the local evidence mirror written
  by the standalone `evidence` emitter on every `--out` artifact write
  (best-effort): the same bytes as the committed artifact, co-located with
  the producing session's sink for audit.
- **`archive/`** (and **`sessions/archive/`**) (retired machinery):
  gzip-archived pruned generations of the rotation era. Nothing creates
  them anymore; existing archives stay readable by the CLI surfaces until
  the migration feature converts or retires them.
- **`gate-events.log`** (retired machinery): the pre-database trace file.
  Trace rows land in the database's `trace_events` table now; the legacy
  file is only read back by the not-yet-ported surfaces.
- **`<file>.lock`** (retired machinery): transient lock directories
  (never data), the atomic mkdir mutex of the file-era guarded appends. The
  durable approved-plan store's lock is retired with the sidecar (the
  database serializes its writes); the CC adapter's locks remain until its
  database port. A lock older than its staleness bound (10 s) is stolen
  once as a crashed holder's; the steal is journaled. Released (rmdir) when
  the guarded write returns; a lock left behind means a crashed process and
  disappears on the next contended write past the bound.
- **`turnstile.db`**: the journal database (the one SQLite database per
  turnstile home, at the home root; see [the chain doc](chain.md)). The
  session-state anchor store lives here as the `anchors` table, written
  only when `tamperEvidence.enabled` is `true` (see
  [tamper evidence: the hash chain](chain.md) and
  [anchors](anchors.md)): one row per published epoch ref, recorded by the
  `session-state` sink at the task-completion and session-end triggers.
- **`anchors.jsonl`** (legacy, read-only): the pre-database session-state
  anchor store. Nothing writes it anymore; the migration converts it into
  the database's `anchors` table (see [migration](migration.md)), and the
  CLI mirror still reads it until the scripts port to the database.
- **the `approvals` table** (inside `turnstile.db`): the durable
  approved-plan store. One row per record, keyed `(harness, project, key)`:
  the plan's content key, the project scope the approval was recorded under
  (derived from the resolved project directory), and the record JSON (the
  plan file name, its content key, and a `scheme` tag). Two same-project
  records whose plan content shares one content key intentionally collapse,
  last write wins: the read path verifies a plan by its content key, so a
  name-keyed identity would split records the read path cannot tell apart.

  New records carry a `scheme: "spec"` tag; the key is the plan's
  spec-region sha256. A record without the tag was written under the legacy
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

  A record is written when a _bound_ plan-reviewer APPROVE credits the gate.
  An unbound approval records nothing: human releases, prompts naming no
  single plan, a reviewer approval whose dispatch named no resolvable plan.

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
