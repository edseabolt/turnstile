# Migration: the file journals into the database

[← docs/journal.md](../journal.md)

The database is the only journal store: an install still holding the
legacy file journals (the pre-database `turnstile.jsonl` shared files, the
per-session sinks, the anchor and approval sidecars, the gate-events log,
and the Claude Code telemetry and evidence sinks) converts them with
`migrate` before the plugin starts; the fail-closed startup guard that
forces this lives in [startup-guards](../architecture/startup-guards.md).

```sh
opencode-turnstile migrate [--dry-run] [--home <dir>]
```

`--dry-run` lists what would convert and writes nothing; `--home` overrides
the turnstile home (absolute paths only, resolved as the runtime resolves
its home when unset). With no `--home`, the target home resolves exactly as
the runtime resolves its home: `TURNSTILE_HOME`, then the deprecated
`TURNSTILE_METRICS_DIR`, then the default. A `home` key in the config file
never names the target; the engine scans it as a legacy root instead and
converts what it holds into the runtime home's database. The command refuses
to run while a legacy process holds
a `.pidlock` pidfile with a live holder or a `.lock` mkdir mutex over a
manifest file whose mtime is inside the lock protocol's staleness bound (a
stale mutex is a crashed holder's leftover, stealable by the protocol, and
never blocks), and exits non-zero listing the blocking session keys.

## What converts

- Discovery is by explicit manifest, never a directory scan: only the exact
  file names that hold migratable data, plus their rotation generations
  (`.1`, `.2`, …) and gzip archives (`archive/<name>.*.gz`). The manifest is
  applied to each legacy root in a fixed resolution order (the resolved
  home, with the old flat layout only when the home is explicit; then the
  config-file home a `home` key in the config file names, when set; then
  the pre-upgrade default tree `~/.local/share/turnstile`; then the
  pre-rename default tree `~/.local/share/opencode/metrics`). Root-level
  files predate
  family nesting and attribute to the OpenCode harness; subtree files
  attribute by directory name. Anything else on disk (notes, scratch,
  unknown files) is invisible to migration.
- Conversion is convert-not-move through the storage port: legacy files
  are never deleted, existing database rows never touched. The one
  exception is the explicit [`--prune` pass](migrate-prune.md).
  Per `(harness, family)`, generations are read oldest-first and every
  parsed row is re-chained into the database with its original timestamp
  and payload. The family's first converted row carries the `trust_root`
  stamp, and its `prev_hash` keeps the provenance hash the first legacy
  row declared (empty when the oldest generation is present). Legacy
  `chain-epoch` rows are re-rooted over the re-chained window, and
  migrated anchor rows re-point at the recomputed epoch roots, so the
  verify fold stays ok across the cut.
- Entries families convert before the anchor and approval sidecars do (a
  global entries-first ordering over the discovered sources, walked
  directly instead of regrouped per root), so an anchor re-points within
  the same run even across legacy roots, and the report's per-source
  summaries follow that order. When a run died between a family's
  conversion and the anchors source's
  conversion, the re-run records the family as already migrated and its
  recomputed roots are not in the re-run's map, so the re-point falls back
  to the family's committed `chain-epoch` rows in the database; an anchor
  keeps its declared values only when the database holds no usable epoch
  row for it (a damaged payload, or an epoch the family never committed),
  so a stale root never persists on a re-run.
- Unparseable lines ride as inert chained `migrate-skip` rows so counts
  reconcile, and a torn tail (a final line without a terminating newline,
  left by a crash mid-append) is carried like the legacy readers carry it:
  a parseable torn row converts, an unparseable one rides as its skip
  carrier. A Claude Code session sink's snapshot header (the seven-field
  first line) converts as the family's synthetic first row, carrying the
  header fields in its payload so the replayed state can seed from them.
- Trace files become `trace_events` rows (never entries); the CC evidence
  sink becomes `evidence` rows with recomputed content-addressed `bundle_id`
  values; the approval sidecar becomes `approvals` rows keyed per
  `(harness, project, content key)` (the sidecar's `(project, plan)` identity
  plus the content key), and a re-approval within one identity is last-wins
  (matching the sidecar's fold; identical re-copies count as duplicates). The
  content key, not the plan name, is the identity: same-project records whose
  plan content shares one content key collapse to one, last file order wins,
  because the approval read path verifies a plan by its content key. The
  sidecar's `project` value is a scope token computed before the project
  scope canonicalized through symlinks. The approval read paths probe that
  pre-canonicalization scope of the current project directory as a fallback
  and re-key a matched record to the current scope, so an imported approval
  binds without a re-approval. The
  user-level config file becomes `config` rows stamped `layer = 'migrated'`;
  the home-resolving keys are ignored (the home never comes from the
  database), and keys no config-schema key bears are skipped and counted in
  the report, so a typo key never becomes a silently dropped row.

## Deduplication

- Rebrand-era copies (the same family present at a legacy tree root and in
  its `opencode/` subtree) dedup against previously converted sources in
  the same run: a data row by its `(ts, type, payload)`, an epoch row by
  its legacy identity (timestamp plus the declared epoch; the recomputed
  root and head cannot be part of the identity because conversion
  recomputes them), and skip carriers and snapshot rows by their stable
  content (the raw line, the header fields).
- The same checks cover an earlier run whose meta stamp was lost: a row
  the database already holds is skipped, so a crash between a family's
  commit and its stamp never appends that family twice. A trace row the
  database already holds is not re-appended (the trace table has no unique
  key, so a duplicate would be permanent); an anchor or evidence bundle
  the database already holds counts as a duplicate (the store would
  silently no-op); an approval whose stored name and scheme match an
  already-stored row counts as a duplicate (a silent upsert no-op).
- A generation file that cannot be read (a corrupt gzip archive)
  contributes zero rows and is counted per source as
  `generations unreadable`, so the summary reconciles.

## Idempotency and the verify fold

The migration is idempotent through `meta` rows keyed `migration:<root>`
(and one for the config file): a recorded source is skipped on a re-run
only when its content is unchanged since the stamp. Each stamp records,
for every path it names, the size and modification time stat'ed
immediately before the converter read the file, and a re-run skips a
source only when a fresh stat matches the recorded fingerprint; a source
that grew after its stamp (a still-open legacy session appended rows)
re-runs, the rows the database already holds dedup, and only the new rows
convert. A stamp written by an engine that recorded no fingerprints reads
as unverified: the next run re-runs the source once (a no-op for
already-converted rows) and re-stamps it with fingerprints, which is also
the recovery path for a home whose rows were appended after an older
engine's conversion. The stamp lands after each source so an interrupted
run re-runs only the unrecorded ones. The approvals sidecar is the one
exception: it
re-runs on every migration, because its per-record dedup makes the
conversion idempotent and skipping it would strand records the sidecar
gained after its home's migration run: a ledger that still wrote the
sidecar while entries lived in the database leaves approvals that no
later run would otherwise convert, and the plan gate would re-block those
plans as never approved. The re-run costs one sidecar re-read;
records already stored count as duplicates in the report, never as new
rows.

The `--dry-run` listing consults the same meta stamps and the same content
fingerprints (approvals likewise excepted) and, when the database already
exists, opens it
read-only (never created, never written) to seed the dedup set from its
rows, so an already-migrated home's dry run reports `already` and the
dedup counts the live run would produce. The report ends with a
per-family verify fold of the converted database, checked as the
verify surface checks it: a broken family fold or an anchored epoch the
surviving journal cannot vouch for (an anchor whose epoch was never
converted and sits at or above the family's oldest converted epoch) is
reported; the command exits `3` (exit `0` on a clean run, `1` on a
failure, `2` on a usage error).

One verify failure does not self-heal: an anchor recorded while its
family's file was absent keeps the legacy root the sidecar declared, and
every later run skips the stamped anchors sidecar, so the root is never
re-pointed and the verify fold reports `root mismatch (reforged commit?)`
(exit `3`) on every run, even after the file reappears. Repair the
database (`turnstile.db` at the turnstile home) by hand:

1. Delete the stale row from the `anchors` table (the row whose
   `(harness, source, epoch, sink)` names the anchored epoch).
2. To re-point the anchor at the recomputed root, also drop the anchors
   sidecar's path from the `migration:<root>` meta row and re-run with the
   family's file present: the re-run records the anchor at the recomputed
   root and stamps the sidecar again.
3. When the anchored history is gone for good, deleting the row alone is
   enough: nothing then claims an epoch the journal cannot vouch for, and
   the meta stamp prevents re-recording.

## Pruning the converted sources

After a clean conversion, `migrate --prune` deletes the converted legacy
files; the pass lives in [migrate-prune](migrate-prune.md).
