# Files and journals

- Journals live outside the repo under the turnstile home `~/.turnstile`
  (override with the absolute-only `TURNSTILE_HOME`; the
  metrics home; the OpenCode family nests under `opencode/`, the Claude
  Code adapter's under `claude-code/`). The live journal is the one SQLite
  database per home, `<home>/turnstile.db`; see
  [the journal file layout](../journal/file-layout.md) for the
  authoritative layout. The files below are the legacy file layout that
  the migration engine converts (see
  [migration](../journal/migration.md)); nothing journals to them anymore:
  - `turnstile.jsonl` (legacy channel): the pre-database shared JSONL
    audit trail (the fallback sink for entries without a sessionID);
    append-only, rotating once per the internal rotation cadence (512
    writes) under a lock-guarded rename, keeping 5 generations, with
    pruned generations gzip-archived under `archive/` (default depth 5)
  - `sessions/<parentID>.jsonl` (legacy channel): the pre-database
    per-parent-session segments (when per-session segmentation was on,
    the default); every entry with a resolvable parent sessionID appended
    here, so one session's story read top-to-bottom; same rotation bounds
    per file. Read one session's history with
    `opencode-turnstile log <sessionID>`
  - `gate-events.log` (retired machinery): the pre-database
    human-readable trace file of
    `YYYY-MM-DD HH:MM | agent | event | detail` lines, with an optional
    trailing ` | <sessionID>` segment when the trace line was wired to a
    session (the first four segments are unchanged when it is absent);
    suppressed entirely by `trace: false`. Trace rows land in the
    database's `trace_events` table now, and the plugin-off append is the
    `opencode-turnstile trace` subcommand
  - `approved-plans.jsonl` (legacy channel): the pre-database durable
    store of bound plan-reviewer approvals. The live durable approval
    store is the `approvals` table inside `turnstile.db` (see
    [the journal file layout](../journal/file-layout.md)); nothing writes
    the sidecar anymore, and the migration converts it into the database
    (see [migration](../journal/migration.md)). The approval semantics are
    unchanged: a plan whose name and content key still match a record for
    the current project is not _pending_ (the plan gate stays green for it
    even after its journal APPROVE line has aged out of `replayTailLines`
    and across prompt resets); an edited or replaced plan (key mismatch)
    stays pending; a record matching neither key blocks with the
    `durable-key-stale` reason and a one-re-approval recovery message.
    Fail-open: read/write errors are journaled and the gate degrades to
    journal-replay semantics
- Retention of the legacy file journals was bounded by rotation: each
  journal family was (1 current + 5 generations) × 5 MB ≈ ~30 MB, so the
  two families together were ≈ ~60 MB, plus gzip archives (≤ 5 pruned
  generations, ~2.5 MB per journal; worst case ~65 MB total). With
  per-session segmentation on, each live session added its own
  `sessions/<parentID>.jsonl` with the same per-file bounds. Those bounds
  describe the files the migration converts. The live journal is the
  database, and its size control is retention: the configured
  `journal.retention.maxRows` / `maxAgeDays` bounds (both `0` = unbounded)
  drop the oldest rows per journal family at every session end, with the
  approval/evidence carve-out protecting rows that durable approval and
  evidence state still references. `opencode-turnstile retention` applies
  the same cuts on demand (`--dry-run` reports the boundaries without
  deleting); see [the retention doc](../journal/retention.md). Retention
  bounds the `entries` table only: the `evidence` bundles, `trace_events`,
  and `anchors` tables have no pruning surface yet and grow unbounded
  (bounding them is a separate decision).
- The journal database's plan store (the `approvals` table's draft rows)
  is load-bearing: a row whose text contains `## Decomposition` activates
  the executor chunk-citation gate.
- The journal also carries `{type:"ensemble", sessionID, agent, count}`
  entries: one per unwaived `task -> reviewer` dispatch, carrying the
  running `count`. Under `reviewEnsemble: enforce`, declining a
  single-reviewer APPROVE adds a `refusedApprove:true` stamp to the last
  `ensemble` entry and a `blocked` entry (`reason:"ensemble-incomplete"`,
  carrying `count` and `need: 2`). A human `always` release journals
  `refusedApprove:false` to clear the stamp. Each type is replayed at boot
  and contributes to the `replayTailLines` tail (default 2000): the last
  `ensemble` entry per session sets `reviewerDispatches`, and when it is
  stamped `refusedApprove:true` replay does not re-credit that APPROVE's
  `hasReviewApprove` on restart. When the landing gate is already released,
  a later APPROVE delivery is credited without a stamp: the release (human
  grant or mechanical) is never re-stamped as a refusal.
