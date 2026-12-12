---
name: turnstile-log
description: Show the recent turnstile journal (gate passes, reviewer verdicts, suspensions, refusals, recovery) and search its history via the turnstile CLI. Use when the user asks to see the turnstile journal, gate history, recent enforcement log entries, or to search past journal entries by text.
---

# Turnstile log

Read the turnstile journal database via the CLI. Read-only: never modify
config or the journal from this skill.

## Steps

1. Detect context: inside the turnstile repo use `node bin/cli.mjs log`;
   elsewhere `npx opencode-turnstile log`. It reads the journal database
   (the one SQLite database under the turnstile home) and renders one
   session's timeline, defaulting to the most recent session when no
   sessionID is given.
2. The CLI defaults the tail to the configured replay bound; default to
   `--tail 50` unless the user says otherwise. If the user names any other
   options (e.g. `--tail 100`, a sessionID, `--json`), forward them verbatim
   to the invocation; if the CLI rejects one, surface the usage error
   verbatim; never retry blind, never drop the flag.
3. Pretty-print entry types (GATE / VERDICT / suspended / refused /
   recovery).

## Searching history

For free-text historical queries (a marker text, a plan name, an error
message), use the search subcommand instead of reading files: there is no
journal file to grep, the history lives in the journal database.

    opencode-turnstile search "VERDICT: APPROVE"     # free-text query
    opencode-turnstile search "tests=12" --type gate # entries of one type
    opencode-turnstile search "flaky" --json         # machine-readable rows

Filters: `--harness <h>` scopes to one harness, `--type <t>` to one entry
type, `--since <ts>` / `--until <ts>` bound the timestamps (ISO 8601). On a
runtime whose SQLite build lacks full-text search, the command degrades to a
sequential scan automatically and `status` reports the degraded mode.
