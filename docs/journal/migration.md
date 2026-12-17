# Migration: the file journals into the database

The database is the only journal store. An install that still holds the
legacy file journals (the pre-database `turnstile.jsonl` shared files, the
per-session sinks, the anchor and approval sidecars, the gate-events log,
and the Claude Code telemetry and evidence sinks) converts them with the
`migrate` command before the plugin starts:

```sh
opencode-turnstile migrate [--dry-run] [--home <dir>]
```

`--dry-run` lists what would convert and writes nothing; `--home` overrides
the turnstile home (absolute paths only, the same resolution the runtime
uses when unset). The command refuses to run while a legacy process holds a
`.pidlock` pidfile with a live holder or a `.lock` mkdir mutex over a
manifest file whose mtime is inside the lock protocol's staleness bound (a
stale mutex is a crashed holder's leftover, stealable by the protocol
itself, and never blocks), and exits non-zero listing the blocking session
keys.

## What converts

Discovery is by explicit manifest, never a directory scan: only the exact
file names that hold migratable data, plus their rotation generations
(`.1`, `.2`, …) and gzip archives (`archive/<name>.*.gz`), are read. The
manifest is applied to each legacy root in a fixed resolution order (the
resolved home, with the old flat layout only when the home is explicit;
then the pre-upgrade default tree `~/.local/share/turnstile`; then the
pre-rename default tree `~/.local/share/opencode/metrics`). Root-level
files in the legacy trees predate family nesting and attribute to the
OpenCode harness; subtree files attribute by directory name. Anything else
on disk (notes, scratch, unknown files) is invisible to migration.

Conversion is convert-not-move through the storage port: legacy files are
never deleted and existing database rows are never touched. The one
exception is the explicit `--prune` pass (see "Pruning the converted
sources" below), which deletes exactly the sources a meta row records as
converted, after the same run's verify folds clean. Per
`(harness, family)`, generations are read oldest-first and every parsed row
is re-chained into the database with its original timestamp and payload.
The family's first converted row carries the `trust_root` stamp, and its
`prev_hash` keeps the provenance hash the first legacy row declared (empty
when the oldest generation is present). Legacy `chain-epoch` rows are
re-rooted over the re-chained window, and migrated anchor rows re-point at
the recomputed epoch roots, so the verify fold stays ok across the cut.
Every entries family converts before the anchor and approval sidecars do
(a global entries-first ordering over the discovered sources, which the
conversion walks directly instead of regrouping per root), so an anchor
re-points within the same run even when its family converts under a
different legacy root, and the report's per-source summaries follow that
same conversion order. When a run died between a family's conversion and
the anchors source's conversion, the re-run records the family as already
migrated and its recomputed roots are not in the re-run's map, so the
re-point falls back to the family's committed `chain-epoch` rows read from
the database; an anchor keeps its declared values only when the database
holds no usable epoch row for it (a damaged payload, or an epoch the
family never committed), so a stale legacy root never persists on a
re-run. Unparseable lines ride as inert chained
`migrate-skip` rows so counts reconcile, and a torn tail (a final line
without a terminating newline, left by a crash mid-append) is carried like
the legacy readers carry it: a parseable torn row converts, an
unparseable one rides as its skip carrier. A Claude Code session sink's
snapshot header (the seven-field first line) converts as the family's
synthetic first row, carrying the header fields in its payload so the
replayed state can seed from them. Trace files become `trace_events` rows
(never entries); the CC evidence sink becomes `evidence` rows with
recomputed content-addressed `bundle_id` values; the approval sidecar
becomes `approvals` rows keyed per `(harness, project, content key)`, the
sidecar's `(project, plan)` identity plus the content key, so the same
plan content approved under two projects survives as two records, and a
re-approval within one identity is last-wins (matching the sidecar's
fold, identical re-copies counting as duplicates). The identity is the
content key, not the plan name: two same-project records whose plan
content shares one content key (one plan content approved under two
names) intentionally collapse to one record, last file order wins,
because the approval read path verifies a plan by its content key; the
user-level config
file becomes `config` rows stamped `layer = 'migrated'` (the
home-resolving keys are ignored: the home never comes from the database,
and keys no config-schema key bears are skipped and counted in the
report, so a typo key never becomes a row the loader silently drops).

Rebrand-era copies (the same family present at a legacy tree root and in
its `opencode/` subtree) dedup: a data row whose `(ts, type, payload)` a
previously converted source in the same run already carried is skipped,
an epoch row dedups by its legacy identity (its timestamp plus the epoch
it declares; the recomputed root and head cannot be part of the identity
because conversion recomputes them), and the skip carriers and snapshot
rows dedup by their stable content (the raw line, the header fields). The
same checks cover an earlier run whose meta stamp was lost: a row the
database already holds is skipped, so a crash between a family's commit
and its stamp never appends that family twice. The non-entry kinds mark
their existing rows the same way: a trace row the database already holds
is not re-appended (the trace table has no unique key, so a duplicate
would be permanent), an anchor or evidence bundle the database already
holds counts as a duplicate (the store would silently no-op), and an
approval whose stored name and scheme match an already-stored row counts as
a duplicate (the upsert would be a silent no-op). A generation file that
cannot be read (a corrupt gzip archive) contributes zero rows and is
counted per source as `generations unreadable`, so the summary reconciles
honestly.

The migration is idempotent through `meta` rows keyed `migration:<root>`
(and one for the config file): a source recorded there is skipped on a
re-run, and the stamp lands after each source so an interrupted run re-runs
only the unrecorded ones. The approvals sidecar is the one exception: a
recorded approvals source re-runs on every migration, because its
per-record dedup (a stored row with the same name and scheme counts as a
duplicate, the upsert would be a silent no-op) makes the conversion
idempotent, and skipping it would strand records the sidecar gained after
its home's migration run. That window is real: a ledger version that still
wrote the sidecar while entries lived in the database leaves approvals there that no
later run would otherwise convert, and the plan gate would re-block those
plans as never approved. The cost of the re-run is one sidecar re-read;
records already stored count as duplicates in the report, never as new
rows. The `--dry-run` listing consults the same meta
stamps (the approvals sidecar likewise excepted) and, when the database
already exists, opens it read-only (never created, never written) to seed
the dedup set from the rows it holds, so
an already-migrated home's dry run reports `already` and the dedup counts
the live run would produce. The report ends with a per-family verify fold
of the converted database, checked the way the verify surface checks it: a
broken family fold or an anchored epoch the surviving journal cannot vouch
for (an anchor whose epoch was never converted and sits at or above the
family's oldest converted epoch) is reported, and the command exits `3`
when that happens (exit `0` on a clean run, `1` on a failure, `2` on a
usage error).

One verify failure does not self-heal: an anchor recorded while its family's
file was absent keeps the legacy root the sidecar declared, and the run that
recorded it stamped the anchors sidecar as completed. Every later run skips
that sidecar, so the stale root is never re-pointed, and the verify fold
reports `root mismatch (reforged commit?)` for the anchor (exit `3`) on
every run, even after the family's file reappears. The state is permanent
for that anchor until you repair the database (`turnstile.db` at the
turnstile home) by hand:

1. Delete the stale row from the `anchors` table (the row whose
   `(harness, source, epoch, sink)` names the anchored epoch).
2. To have the anchor re-point at the recomputed root, also drop the anchors
   sidecar's path from the `migration:<root>` meta row and re-run the
   migration with the family's file present: the re-run records the anchor
   at the recomputed root and stamps the sidecar again.
3. When the anchored history is gone for good, deleting the row alone is
   enough: nothing then claims an epoch the journal cannot vouch for, and
   the meta stamp keeps later runs from re-recording it.

## Pruning the converted sources

`migrate --prune` turns convert-not-move's operator step into a first-class
pass: after a clean conversion it deletes the legacy files the migration
already converted, so the legacy trees do not have to be cleaned by hand.

    opencode-turnstile migrate --prune [--dry-run] [--home <dir>]

The pass deletes exactly what the `migration:<root>` meta rows record, one
recorded file at a time: the current files, their rotated generations, and
their gzip archives, plus the user config file when its own meta row attests
that the conversion preserved every key. A config that declares `home` or
`metricsDir` (keys the database layer never carries), carries keys no config
schema key bears, or failed to parse is never deleted: its stamp records the
drop, and the file stays on disk (listed under `kept`). It never deletes a
whole tree: anything else on disk (notes,
scratch, unknown files, manifest files without a stamp) is invisible to the
pass and survives. The turnstile home itself (the directory holding
`turnstile.db`) is never removed; recorded files under it are. After the
recorded files go, directories the pass emptied are removed bottom-up up to
and including the legacy root, and only when a directory is empty: a
directory that still holds anything, including foreign content, is left
alone.

The pass is gated: it runs only when the same run's post-conversion verify
folds ok. A broken verify prunes nothing and the report says why (exit `3`,
the converted-but-broken code, unchanged). A re-run with `--prune` after a
prior verified run prunes the recorded paths the same way (every skippable
source reports `already` and the verify still folds). `--dry-run` lists what would
be deleted and deletes nothing; a dry run runs no verify, so its listing is
ungated. A deletion that fails (permissions, or a recorded path that is no
longer a regular file) is reported per path in the prune summary and never
crashes the run. The exit codes stay: `0` on a clean run, `1` on a thrown
failure (nothing ran), `2` on a usage error, `3` on a broken verify (the
prune runs nothing), and `4` when the prune completed with per-path errors.

The pass trusts the meta stamps as of the migration run. A config file
edited or recreated after its conversion is deleted as recorded by a later
`--prune`, because the run that would re-read it reports `already` and
skips conversion: re-run `migrate` first whenever the config changed since
its conversion, and treat `--dry-run --prune` as the pre-flight. For the
same reason, a home stamped by an engine version that recorded no
generation paths lists only the recorded current file on a dry run; the
live run backfills the generation paths first and may delete more than
that listing showed. Run `migrate` once before `--dry-run --prune` on such
a home and the listing is complete.

After a prune, the deprecated `TURNSTILE_METRICS_DIR` alias resolves to an
empty home and every read through it fails open; the pre-rename default
tree holds nothing for the migration engine to discover. Neither needs any
change. The startup migration guard also cannot fire
after a prune: its trip condition is legacy manifest files beside an absent
or empty database, and a pruned install has neither.

## The startup guards

Plugin setup runs two guards once per process, before the journaler is
constructed. They are the plugin's only fail-closed paths: the fail-open
contract governs hook bodies and still holds everywhere else. Both share
one bypass, `TURNSTILE_SKIP_STARTUP_GUARDS=1` (the documented escape hatch
for CI containers that intentionally start empty or read-only):

- **Migration guard**: when the database is absent or holds zero `entries`
  rows and any manifest legacy file exists at the resolved home or the
  legacy roots, or the user config file exists (a config-only install), the
  session start fails with one actionable message:
  `turnstile: existing file journal detected at <path>; run
"opencode-turnstile migrate" before starting.` A config-only install names
  the file as the user config instead:
  `turnstile: existing user config detected at <path>; …`. A root recorded as
  migrated in `meta` does not re-fire the guard (a completed migration with
  zero converted rows stays quiet; the config conversion stamps the
  config file's own meta row, so a migrated config-only install passes on
  every later start), and a database that already holds
  entries is left alone.
- **Writability probe**: the database is opened and must take writes. On
  failure (bad path, permissions, read-only home, corrupted file) the
  session start fails naming the path and the errno, with advice that
  matches the failure class: `<db path> not writable: <errno>; fix
permissions or set TURNSTILE_HOME` for an errno failure; for a failure
  without one (a corrupted or foreign database file, whose own detail is
  carried in place of the errno) `<db path> not writable: <detail>; resolve
the error detail above or set TURNSTILE_HOME`. A fresh install with no
  legacy files creates its database here and runs normally.

Because the probe runs every session start, a session that went degraded
mid-flight is announced at the next start: either the probe now fails (the
cause persists), or the probe passes but the persisted dropped-writes
counter is non-zero and surfaces a one-line notice
(`turnstile: previous session dropped N journal writes (degraded); see
"opencode-turnstile status"`). The counter is read by the guards and reset
only after the announcement is delivered (journaled and toasted), so N is
the window since the last announcement, a clean window announces nothing,
and a crash between the announcement and its reset repeats the
announcement at the next start rather than losing it.

## The open guards

Every database open runs the guards its path admits: a fresh init runs
the foreign-table guard, a stamped file the version and shape guards, a
read-only peek the version and shape guards. The version guard refuses a
stamp this build does not carry, the foreign-table guard refuses a file
holding tables turnstile does not create, and the table-shape guard
(`assertTableShapes` in `src/journal/shape-guard.mjs`) compares every core
table's `PRAGMA table_info` columns against the column map `schema.mjs`
derives from the DDL. The shape guard catches a database whose stamp and
tables disagree: a file written by a source tree where the version bump
and the DDL change landed in different edits (the hook-fired open of a
mid-implementation tree), a mixed-version install, or a hand edit. The
refusal names the mismatched table, both column lists, and the fix:
`turnstile: database at <path> is stamped schema version N, but its
<table> table has columns (<actual>) where this build declares
(<expected>). The stamp and the tables disagree. Move or delete the file
and re-run setup.` The guard is stamped-file prevention, not a check of
the fresh-init path: a versionless file that already holds tables is
adopted by the fresh init (foreign-table guard aside) and re-stamped with
the current version over whatever shapes it carries, so a wrong-shaped
table there is detected on the next open, not prevented. The evidence
auto-refresh hook avoids creating such a file: it skips the re-emit while
`src/journal/schema.mjs` or `scripts/db.mjs` is dirty in the working tree.
