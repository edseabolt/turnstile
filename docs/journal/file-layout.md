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

- **`turnstile.jsonl`**: the shared, always-on audit trail. Entries without
  a resolvable parent sessionID land here.
- **`sessions/<parentID>.jsonl`**: the per-session sink (the default, when
  per-session segmentation is on). Every entry with a resolvable parent sessionID
  (via the ledger's `parentOf` map) appends here instead of the shared file,
  so one session's dispatches, verdicts, gates, blocks, and waivers read
  top-to-bottom in one file. Entries without a sessionID, or with an ID
  failing the session-ID shape rule, land in the shared `turnstile.jsonl`.
- **`sessions/<parentID>/evidence.json`**: the local evidence mirror written
  by the standalone `evidence` emitter on every `--out` artifact write
  (best-effort): the same bytes as the committed artifact, co-located with
  the producing session's sink for audit.
- **`archive/`** (and **`sessions/archive/`**): gzip-archived pruned
  generations, one directory per journal family. By default
  (5 archived generations) rotation archives the outgoing final
  generation instead of destroying it; at most 5
  archives are kept per family (0 disables). Cold storage only: replay
  never reads it, verify and the CLI surfaces do.
- **`gate-events.log`**: human-readable trace, only when `trace:true`.
- **`<file>.lock`**: transient lock directories (never data): one per
  guarded file (`turnstile.jsonl.lock`, a session sink's `.lock`, the
  sidecar's `.lock`), the atomic mkdir mutex of the cross-process append,
  sidecar, and rotation protocol. A lock older than its staleness bound
  (10 s for appends and the sidecar, 60 s for rotation) is stolen once as a
  crashed holder's; the steal is journaled. Released (rmdir) when the
  guarded write returns; a lock left behind means a crashed process and
  disappears on the next contended write past the bound.
- **`turnstile.db`**: the journal database (the one SQLite database per
  turnstile home, at the home root; see [the chain doc](chain.md)). The
  session-state anchor store lives here as the `anchors` table, written
  only when `tamperEvidence.enabled` is `true` (see
  [tamper evidence: the hash chain](chain.md) and
  [anchors](anchors.md)): one row per published epoch ref, recorded by the
  `session-state` sink at the task-completion and session-end triggers.
- **`anchors.jsonl`** (legacy, read-only): the pre-database session-state
  anchor store. Nothing writes it anymore; the migration feature will
  convert it, and the CLI mirror still reads it until the scripts port to
  the database.
- **`approved-plans.jsonl`**: the durable approved-plan store (beside the
  journal by default; the factory's injected option redirects it). Each line
  is one record: a plan file name, its content key, and the project scope
  the approval was recorded under (derived from the resolved project
  directory). Writes run inside an advisory `<file>.lock` mutex with an
  in-lock re-read (see [the chain doc](chain.md)); lock contention degrades
  to an unchained write with a journaled `journal-lock:` row.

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
  in-memory, sidecar append, and one replay-inert `plan-rekey` journal row
  with `reason: "durable-key-scheme"` (chained through the journaler on a
  journaler-backed ledger; under per-session segmentation it routes to the
  owning session's sink). A record matching neither key leaves
  the plan pending with cause `durable-key-stale`: the enforcing dispatch
  journals the blocked row with that reason and a recovery message (one
  re-approval re-keys it) instead of the `no-plan-verdict` never-approved
  message.

  At boot the ledger loads the store. A missing file is a silent empty;
  another read error is journaled once and degrades to empty. The in-memory
  map is last-wins per (project, plan), capped at 256 records, and rewritten
  on eviction.

  A record is written when a _bound_ plan-reviewer APPROVE credits the gate.
  An unbound approval records nothing: human releases, prompts naming no
  single plan, a reviewer approval whose dispatch named no resolvable plan.

  A plan whose name and content key still match a record under the current
  project is not _pending_: the plan gate stays green for it even after the
  journal's APPROVE line has aged out of the replay window and across prompt
  resets. The exemption is re-derived from the sidecar, not the session
  bucket. A dispatch whose resolved plan is not pending is exempt even while
  unrelated plans stay pending.

  A record restores no session bucket itself (`hasPlanVerdict` and kin
  remain replay-only). An edited or replaced plan (content-key mismatch) or
  another project's plan stays pending. Read or write failures are
  fail-open: journaled, never blocking.
