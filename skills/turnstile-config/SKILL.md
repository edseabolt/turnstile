---
name: turnstile-config
description: Show the user's resolved turnstile configuration through the config read surfaces (the layer breakdown showing which keys come from the database, the config file, the project file, and the environment, plus any config warnings) without editing anything. Use when the user asks what their turnstile config is or why a setting behaves the way it does.
---

# Turnstile config

Display the user's turnstile configuration read-only. Never apply edits by
hand: point at `examples/turnstile.example.json` (every key except the
computed `home`) and the config table in `docs/usage/configuration.md`, and
use `config set <key> <value>` for changes.

## Steps

1. Show the resolved config with the layer breakdown: run
   `opencode-turnstile config show` (inside the turnstile repo use
   `node bin/cli.mjs config show`; `--json` prints the same facts
   machine-readable). The report lists each layer's contributed keys:
   the database layer (`db`), the config file, the project file, and the
   environment, followed by the fully resolved config. If the database
   layer is empty and no config file exists, report "all defaults in
   effect" alongside the full block from step 2.

2. Report the complete resolved config every time: include the full
   resolved-config block verbatim (every key and value the CLI printed),
   never a summary, a "notable keys" subset, or a prose paraphrase. A
   user comparing behavior against their setup needs every key, including
   the ones at their defaults.

3. Read the resolved config through the same surfaces, never from the raw
   config file: once the database holds user rows, a pre-migration config
   file is stale and ignored (the report carries a one-line stale-file
   notice saying so; advise deleting the file). The `status --json`
   `config` block carries the same breakdown and notice when you already
   have a status document open (inside the turnstile repo use
   `node bin/cli.mjs status --json`; elsewhere
   `npx opencode-turnstile status --json`).

4. Compare the layer keys against the defaults table
   (docs/usage/configuration.md) and mark each key as overridden (naming
   the layer that overrides it) or default. The mark-up supplements the
   full block from step 2; it never replaces it.

5. The `home` key never comes from a config layer: it resolves from the
   code default (`~/.turnstile`) and the `TURNSTILE_HOME` environment
   variable only, and a `home` key in the config file or the database is a
   validation error the loader reports and ignores.

6. Surface any `[turnstile] config:` warnings from the journal. The actual
   wording is `config: unknown key "…" ignored` or
   `config: invalid value for "…"; keeping default`.

7. If the user asks for a change, use `config set <key> <value>` (the value
   parses as JSON; a plain word stores as a string). An unknown key is
   rejected against the config schema, and a value whose type does not fit
   the key is rejected too (the loader's per-key rules); surface the
   rejection verbatim instead of writing the key some other way.

8. If the user names any config or status options, forward them to the CLI
   invocation. If the CLI rejects an option, surface the usage error
   verbatim; never retry blind, never drop the flag.
