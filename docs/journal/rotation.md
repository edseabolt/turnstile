# Journal rotation and per-session sinks

Rotation and the per-session sinks are legacy file-era machinery: the live
journal is the SQLite database (see
[the journal file layout](file-layout.md)), and the migration converts
these files. This page describes the file world the migration converts.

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
passes the staleness bound (journaling a `rotation-lock-stale:` `error`
entry), so rotation resumes instead of stopping forever; a freshly held lock
is still skipped silently while journaling keeps appending.

One bounded race remains: a writer that opens the path across the rename may
land an entry in a generation past the current file, but the replay scan
walks all retained generations, so such an entry simply joins the tail
window when it is read back (the window is small and clock-free). Files
rotate at 5 MB, 5 generations.

## Archive-on-rotate

By default (5 archived generations), rotation archives the
outgoing final generation instead of destroying it: the generation is
gzip-compressed into `archive/` next to the journal file (for
per-session sinks, `sessions/archive/`). At most
5 archives are kept per file family; the
oldest is deleted when the bound is exceeded. Set
(the archive depth is an internal default, not a user key).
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
