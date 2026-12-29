---
name: turnstile-migrate
description: Migrate legacy JSONL turnstile journals into the journal database via opencode-turnstile migrate (dry-run first, convert with the user's OK, prune only on explicit confirmation). Use when the user reports a startup block telling them to run opencode-turnstile migrate, asks to migrate legacy journals, or asks what migrate does.
---

# Turnstile migrate

Run the one write-heavy maintenance command, `opencode-turnstile migrate`,
with its safety rails. Inside the turnstile repo use
`node bin/cli.mjs migrate`; elsewhere `npx opencode-turnstile migrate`.
Forward any flags the user names verbatim; if the CLI rejects one, surface
the usage error verbatim; never retry blind.

## What migration does

- Convert, not move: rows already in the database are untouched; legacy
  lines are re-chained with their original timestamps and payloads.
- The trust-root marker is stamped per family.
- Unparseable lines are carried as inert `migrate-skip` rows so counts
  reconcile.
- The legacy config file's keys become config-table rows with
  `layer = 'migrated'`.
- A run stamps a `migration:<path>` meta row per migrated source (legacy
  root or config file), recording each file's size and mtime when it is
  converted; re-runs skip a recorded source only while the file is
  unchanged, so an interrupted run recovers by re-running, and rows a
  still-open legacy session appended after an earlier conversion convert
  on the next migrate run.

## Config-file home upgraders

A `home` key in the config file is a validation error the runtime never
honors. Migration targets the runtime home (`TURNSTILE_HOME` or the
default) regardless, and scans the config-file home as a legacy root:
journals found there convert into the runtime home's `turnstile.db`, and
`--prune` (explicit confirmation only) deletes them there. Never point
`--home` at the config-file home to "fix" a guard block; that recreates
the split-brain this note describes. A user who already ran an older
migrate may have rows stranded in a database under the config-file home:
check for `<config-home>/turnstile.db` and re-run migrate from the legacy
files rather than declaring history lost.

## Run order

1. Always start with a dry run and show the user the would-convert list:

       opencode-turnstile migrate --dry-run

2. Run the real conversion only after the user OKs the list:

       opencode-turnstile migrate

3. Offer `--prune` as a separate, explicitly confirmed step. It deletes the
   legacy files the `meta` rows record as converted, and only after the
   same run's verify folds clean. Never pass `--prune` without the user's
   explicit confirmation that deletion is wanted. Show the user
   `opencode-turnstile migrate --dry-run --prune` first; it lists exactly
   what would be deleted. If the config file changed since its conversion,
   or the home was stamped by an older engine, re-run `migrate` first: the
   live prune backfills generation paths and may delete more than an
   earlier listing showed.

## Flags and refusals

`--home <dir>` overrides the turnstile home; absolute paths only, the CLI
refuses a relative path. The CLI refuses to run while a legacy session
holds a lock or live pidfile; close that session first, then re-run.

## Exit codes

0 success; 1 error (the stderr line names it, including the live-session
refusal); 2 usage error; 3 the conversion landed but verify found broken
families (the report names them); 4 `--prune` ran but some deletions
failed (the report names the paths).

## Guard context

When the user reports a startup block about migration, the thrown message
reads `turnstile: existing file journal detected at <path>; run
"opencode-turnstile migrate" before starting.` (a config-only install says
`existing user config`). This skill is the playbook: read the message, run
`--dry-run`, convert with the user's OK, then have the user restart the
session.

## Never do

- Never write the database by any other means: no ad-hoc scripts against
  `turnstile.db`.
- Never prune without explicit confirmation.
- Never touch legacy files by hand.
