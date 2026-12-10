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
manifest file, and exits non-zero listing the blocking session keys.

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
never deleted and existing database rows are never touched. Per
`(harness, family)`, generations are read oldest-first and every parsed row
is re-chained into the database with its original timestamp and payload.
The family's first converted row carries the `trust_root` stamp, and its
`prev_hash` keeps the provenance hash the first legacy row declared (empty
when the oldest generation is present). Legacy `chain-epoch` rows are
re-rooted over the re-chained window, and migrated anchor rows re-point at
the recomputed epoch roots, so the verify fold stays ok across the cut.
Unparseable lines ride as inert chained `migrate-skip` rows so counts
reconcile. Trace files become `trace_events` rows (never entries); the CC
evidence sink becomes `evidence` rows with recomputed content-addressed
`bundle_id` values; the approval sidecar becomes `approvals` rows; the
user-level config file becomes `config` rows stamped `layer = 'migrated'`
(the home-resolving keys are ignored: the home never comes from the
database).

Rebrand-era copies (the same family present at a legacy tree root and in
its `opencode/` subtree) dedup: a row whose `(ts, type, payload)` a
previously converted source in the same run already carried is skipped, and
the summary reports `rows / duplicates / skip` per source so the overlap is
visible.

The migration is idempotent through `meta` rows keyed `migration:<root>`
(and one for the config file): a source recorded there is skipped on a
re-run, and the stamp lands after each source so an interrupted run re-runs
only the unrecorded ones. The report ends with a per-family verify fold of
the converted database.

## The startup guards

Plugin setup runs two guards once per process, before the journaler is
constructed. They are the plugin's only fail-closed paths: the fail-open
contract governs hook bodies and still holds everywhere else. Both share
one bypass, `TURNSTILE_SKIP_STARTUP_GUARDS=1` (the documented escape hatch
for CI containers that intentionally start empty or read-only):

- **Migration guard**: when the database is absent or holds zero `entries`
  rows and any manifest legacy file exists at the resolved home or the
  legacy roots, the session start fails with one actionable message:
  `turnstile: existing file journal detected at <path>; run
"opencode-turnstile migrate" before starting.` A root recorded as
  migrated in `meta` does not re-fire the guard (a completed migration with
  zero converted rows stays quiet), and a database that already holds
  entries is left alone.
- **Writability probe**: the database is opened and must take writes. On
  failure (bad path, permissions, read-only home, corrupted file) the
  session start fails naming the path and the errno:
  `<db path> not writable: <errno>; fix permissions or set TURNSTILE_HOME`.
  A fresh install with no legacy files creates its database here and runs
  normally.

Because the probe runs every session start, a session that went degraded
mid-flight is announced at the next start: either the probe now fails (the
cause persists), or the probe passes but the persisted dropped-writes
counter is non-zero and surfaces a one-line notice
(`turnstile: previous session dropped N journal writes (degraded); see
"opencode-turnstile status"`). The counter is read and then reset at
announcement time, so N is the window since the last announcement and a
clean window announces nothing.
