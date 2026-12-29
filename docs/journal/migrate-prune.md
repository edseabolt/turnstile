# Pruning the converted sources

[← docs/journal/migration.md](migration.md)

`migrate --prune` deletes the legacy files a completed migration already
converted, so the legacy trees do not have to be cleaned by hand.

    opencode-turnstile migrate --prune [--dry-run] [--home <dir>]

The pass deletes exactly what the `migration:<root>` meta rows record, one
recorded file at a time: the current files, their rotated generations, and
their gzip archives, plus the user config file when its own meta row
attests that the conversion preserved every key. A config that declares
`home` or `metricsDir` (keys the database layer never carries), carries
keys no config schema key bears, or failed to parse is never deleted: its
stamp records the drop, and the file stays on disk (listed under `kept`).
It never deletes a whole tree: anything else on disk (notes, scratch,
unknown files, manifest files without a stamp) is invisible to the pass
and survives. The turnstile home itself (the directory holding
`turnstile.db`) is never removed; recorded files under it are. After the
recorded files go, directories the pass emptied are removed bottom-up up
to and including the legacy root, and only when a directory is empty: a
directory that still holds anything, including foreign content, is left
alone.

The pass is gated: it runs only when the same run's post-conversion verify
folds ok. A broken verify prunes nothing and the report says why (exit
`3`, the converted-but-broken code, unchanged). A re-run with `--prune`
after a prior verified run prunes the recorded paths the same way (every
skippable source reports `already` and the verify still folds).
`--dry-run` lists what would be deleted and deletes nothing; a dry run
runs no verify, so its listing is ungated. A deletion that fails
(permissions, or a recorded path that is no longer a regular file) is
reported per path in the prune summary and never crashes the run. The
exit codes stay: `0` on a clean run, `1` on a thrown failure (nothing
ran), `2` on a usage error, `3` on a broken verify (the prune runs
nothing), and `4` when the prune completed with per-path errors.

The pass trusts the meta stamps as of the migration run, and checks them
against the file at deletion time: a recorded journal source whose size or
modification time no longer matches the fingerprint its stamp recorded is
never deleted (the stamp attests what the converter read, so a mismatch
means the file holds rows the database has not seen); it is listed under
`kept`, and a plain `migrate` run converts its new rows first. A config
file edited or recreated after its conversion is deleted as recorded by a
later `--prune`, because the config conversion runs once and its stamp
carries no fingerprint: re-run `migrate` first whenever the config changed
since its conversion, and treat `--dry-run --prune` as the pre-flight. For
the same reason, a home stamped by an engine version that recorded no
generation paths or no content fingerprints lists only the recorded
current file on a dry run; the live run backfills the generation paths and
the fingerprints first and may delete more than that listing showed. Run
`migrate` once before `--dry-run --prune` on such a home and the listing
is complete.

After a prune, the deprecated `TURNSTILE_METRICS_DIR` alias resolves to an
empty home and every read through it fails open; the pre-rename default
tree holds nothing for the migration engine to discover. Neither needs any
change. The startup migration guard also cannot fire after a prune: its
trip condition is legacy manifest files beside an absent or empty
database, and a pruned install has neither (see
[startup-guards](../architecture/startup-guards.md)).
