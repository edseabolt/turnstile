# Files and journals

- Journals live outside the repo under the turnstile home `~/.turnstile`
  (override with the absolute-only `TURNSTILE_HOME`; the
  metrics home; the OpenCode family nests under `opencode/`, the Claude
  Code adapter's under `claude-code/`). Inside the OpenCode family:
  - `turnstile.jsonl`: shared JSONL audit trail (the fallback sink for
    entries without a sessionID); hot path is append-only and rotates
    once per the internal rotation cadence (512 writes) under a
    lock-guarded rename, keeps 5
    generations; pruned generations are gzip-archived under `archive/`
    (default depth 5); a lock left
    behind by a crash between create and remove of
    `<file>.lock` is stolen once its age passes a staleness bound
    (`ROTATION_LOCK_STALE_MS`, 60s) and the rotation proceeds, and journaling
    keeps appending through fresh contention
  - `sessions/<parentID>.jsonl`: per-parent-session segments (when
    per-session segmentation is on, the default); every entry with a resolvable
    parent sessionID appends here, so one session's story reads
    top-to-bottom; same rotation bounds per file. Grep one session's
    history with `rg … ~/.turnstile/opencode/sessions/<parentID>.jsonl`
  - `gate-events.log`: human-readable
    `YYYY-MM-DD HH:MM | agent | event | detail` lines, with an optional
    trailing ` | <sessionID>` segment when the trace line is wired to a
    session (the first four segments are unchanged when it is absent);
    suppressed entirely by `trace: false`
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
- Retention is bounded: each journal family is (1 current + 5 generations)
  × 5 MB ≈ ~30 MB, so the two families together are ≈ ~60 MB, plus gzip
  archives (≤ 5 pruned generations, ~2.5 MB per journal; worst case ~65 MB
  total). With
  per-session segmentation on, each live
  session adds its own `sessions/<parentID>.jsonl` with the same per-file
  bounds, so aggregate retention and boot replay read cost scale with the
  live session count. Rotate overshoot is another
  the 512-append rotation cadence × ~2 KB per journal,
  taken between the size check and the rename on the lock tick.
- `.opencode/plans/*.md` containing `## Decomposition` are load-bearing:
  their presence activates the executor chunk-citation gate.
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
