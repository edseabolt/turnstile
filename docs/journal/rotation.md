# Journal rotation and the legacy file world

Rotation and the legacy file trees are file-era machinery: the live
journal is the SQLite database (see
[the journal file layout](file-layout.md)), and the migration converts
these files (see [migration](migration.md)). This page describes the file
world the migration converts.

Parent: docs/journal.md · Children: none · Siblings: file-layout, entry-types, retention, replay, evidence, evidence-badge, chain, chain-verification, anchors, anchors-plugin-sink, migration

turnstile docs › journal › rotation

## Rotation

The journaler appends on the hot path without stat or rename: `journal()`
only appends and advances a per-file counter. The rotate-then-rename
sequence runs once per the internal rotation cadence (512 appends),
only under a created `<file>.lock` atomic-mkdir mutex, so two concurrent
sessions never both rename the shared file.

Disk usage stays bounded at `(N + 1) × maxBytes`, plus at most
rotation cadence × ~2 KB` of overshoot between the size check and
the rename. A contended lock or any rotation error is swallowed (fail-open).

The journaler steals a leftover `<file>.lock` from a crash once its mtime
passes the staleness bound (10 s), journaling a `rotation-lock-stale:`
`error` entry, so rotation resumes instead of stopping forever; a freshly
held lock is still skipped silently while journaling keeps appending. The
lock is released (rmdir) when the guarded write returns; a lock left
behind means a crashed process and disappears on the next contended write
past the bound. The durable approved-plan store's lock is retired with the
sidecar, and the Claude Code adapter's pidfile locks are retired with its
file sinks (the database serializes both).

One bounded race remains: a writer that opens the path across the rename
may land an entry in a generation past the current file, but the replay
scan walks all retained generations, so such an entry simply joins the
tail window when it is read back (the window is small and clock-free).
Files rotate at 5 MB, 5 generations: each journal family was bounded at
(1 current + 5 generations) × 5 MB, about 30 MB per family and about
60 MB for the two families. With per-session segmentation on, each live
session added its own `sessions/<parentID>.jsonl` with the same per-file
bounds. Those bounds describe the files the migration converts; the live
database's size control is retention (see [retention](retention.md)).

## Archive-on-rotate

By default (5 archived generations), rotation archives the
outgoing final generation instead of destroying it: the generation is
gzip-compressed into `archive/` next to the journal file (for
per-session sinks, `sessions/archive/`). At most
5 archives are kept per file family (about 2.5 MB per journal; worst case
about 65 MB total); the
oldest is deleted when the bound is exceeded (the archive depth is an
internal default, not a user key).
In the database world, `opencode-turnstile prov --verify` and the CLI
surfaces fold the database's journal families (the harness is a data key
on every row); the archived generations are legacy-file machinery the
migration converts. Archiving starts with the first
rotation after the feature is present; history pruned before then is
not recoverable (no backfill).

## Per-session sink rules

Each `sessions/<parentID>.jsonl` file carries the same rotation bounds as
the shared file (5 MB, 5 generations, same lock cadence and stale-lock
steal). The steal's `rotation-lock-stale:` error row always appends to the
shared `turnstile.jsonl`, even when the contended file is a session sink.
Aggregate retention and boot read cost scale with the live session count:
per-file bounds are equivalent, but the file count grows with sessions
(accepted; the shared-file bound alone is unchanged).

Read-side path resolution was file-world machinery: `journalPathFor`
returned the session sink only for an ID matching the replay-session shape
rule (`REPLAY_SESSION_RE`); any other ID resolved to the shared
`turnstile.jsonl`, mirroring `sinkFor`. The live read path resolves rows
in the journal database instead.

## Symlink rejection

A symlinked journal file is never appended to, rotated, or archived;
writes to it are dropped (fail-open, no throw). Before each append the
sink checks the target with `lstat` and refuses a non-regular file, and
rotation skips renaming a symlinked live file or generation into the
generation chain, so a hostile target is never promoted or read into the
archive. A missing file is not a symlink: the next append creates it. The
check is memoized per file per process and re-checked after an append
failure.

## The legacy files

The pre-database files the migration converts, beyond the rotation
machinery above:

- **`turnstile.jsonl`** (legacy channel): the pre-database shared journal.
  Nothing writes to it: the last writer (the pre-journaler config-error
  sink) is gone; config warnings and errors surface as load warnings and
  journal through the database journaler, and the plugin never creates the
  `<home>/opencode/` directory. The boot replay reads the database (see
  [replay](replay.md)). The migration converts the file into the database
  (see [migration](migration.md)); the startup guard blocks a session
  start while it sits unmigrated beside an empty database.
- **`sessions/<parentID>.jsonl`** (legacy channel): the pre-database
  per-session sinks, same legacy status as the shared file.
- **`approved-plans.jsonl`** (legacy channel): the pre-database durable
  store of bound plan-reviewer approvals. Nothing writes the sidecar
  anymore; the migration converts it into the database's `approvals`
  table, and the approval semantics are unchanged (see
  [the file layout](file-layout.md)).
- **`gate-events.log`** (retired machinery): the pre-database trace file.
  Trace rows land in the database's `trace_events` table now; the
  migration converts the file, and no surface reads it anymore.
- **`anchors.jsonl`** (legacy, read-only): the pre-database session-state
  anchor store. Nothing writes it anymore; the migration converts it into
  the database's `anchors` table (see [migration](migration.md)), which
  the CLI mirror reads now.
