# Turnstile: The CLI

[← docs/usage.md](../usage.md)

The `opencode-turnstile` command line is the single entry point over the
journal database and the install: twenty subcommands, each read-only or
explicitly a write, each with a human table by default and a JSON document
under `--json`.

Run it as `npx opencode-turnstile <command>` from any directory, or
`node bin/cli.mjs <command>` inside this repo. An unknown command prints the
usage text and exits 2. Usage errors exit 2; runtime failures exit 1; a
command that did its job exits 0.

## Commands

| Command       | What it does                                                                                                                                                                                                | Kind          |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `status`      | Per-session gate and plan state from the journal (`--check-updates` checks npm for a newer release)                                                                                                         | read-only     |
| `ps`          | The live pipeline view: children in flight and what the parent waits on                                                                                                                                     | read-only     |
| `evidence`    | A shareable evidence summary for one task (`--out` writes the artifact files)                                                                                                                               | read-only     |
| `review`      | The per-task review bundle: plan verdicts, decomposition evidence, gate history, reviewer verdicts                                                                                                          | read-only     |
| `stats`       | Aggregate rollups: near-miss rate, waiver frequency, block reasons, token and cost per task                                                                                                                 | read-only     |
| `log`         | One session's chronological journal timeline                                                                                                                                                                | read-only     |
| `search`      | Free-text search over the journal entries                                                                                                                                                                   | read-only     |
| `prov`        | The decision-provenance ledger: journaled human decisions                                                                                                                                                   | read-only     |
| `prov-views`  | Derived views over the decision ledger (origin labels, chatter rate, taste drift)                                                                                                                           | read-only     |
| `plans`       | Search the plan store, or list unapproved draft rows (`--drafts`)                                                                                                                                           | read-only     |
| `follow`      | Print journal entries from a named cursor's persisted resume point (at-least-once)                                                                                                                          | writes cursor |
| `trace`       | Append one trace event row; usable with the plugin off                                                                                                                                                      | write         |
| `config`      | Show or set the user-level config in the journal database's config table                                                                                                                                    | write         |
| `migrate`     | Convert the legacy file journals into the journal database                                                                                                                                                  | write         |
| `retention`   | Apply the configured journal retention cuts (runs at every session end with the plugin on)                                                                                                                  | write         |
| `plans-prune` | Select and delete unapproved draft plan-store rows that carry no plan shape (no `## Decomposition` heading and no `No decomposition:` declaration); approved rows are never auto-selected (default dry-run) | write         |
| `init`        | Install or sync artifacts into `~/.config/opencode`                                                                                                                                                         | write         |
| `check`       | Verify installed artifacts against the install manifest                                                                                                                                                     | read-only     |
| `uninstall`   | Remove the installed artifacts (manifest-owned files only)                                                                                                                                                  | write         |
| `version`     | Print the installed package version                                                                                                                                                                         | read-only     |

"Read-only" means no journal rows are written. The read surfaces still open
the journal database read-write, so a first read on a fresh home creates the
database file (see [the journal file layout](../journal/file-layout.md)).
The one other write a read-only command can make is `status
--check-updates`' 24-hour cache file, an opt-in npm lookup whose failures
are never cached.

## The JSON envelope

Every subcommand that supports `--json` prints exactly one JSON document on
stdout with this shape:

```json
{ "schema": 1, "generatedAt": "<ISO-8601>", "command": "<name>", "data": { ... } }
```

The contract rules:

- `schema` is the contract version. Keys are added only; a rename or removal
  is a breaking change and bumps `schema`.
- Timestamps are ISO-8601 strings; epoch milliseconds are never emitted.
- Collection-valued keys are always present: empty is `[]` (arrays) or `{}`
  (maps), never `null` and never omitted. Optional single objects emit as
  `null` when absent so the key set stays stable.
- Keys are camelCase. With `--json`, stdout carries exactly one JSON
  document; human-facing notices go to stderr.
- Errors print an error envelope
  (`{ "schema", "generatedAt", "command", "error": { "code", "message" } }`)
  on stdout with a nonzero exit (`usage` exits 2, `journal-read` and
  `internal` exit 1).

The `evidence` exception: `--out` writes the bare artifact (its own
`turnstile-evidence/v1` schema); only stdout output carries the envelope.

On an unreadable journal database the surfaces deliberately split: `status`,
`stats`, and `log` fold an empty journal and exit 0 (printing the open
error's guidance on stderr first, so the fix it names is not hidden behind a
"no journal yet" note), while `prov` and `ps` surface the error envelope and
exit 1.

Per-command detail (flags, output blocks, worked examples) lives in
[cli-reference.md](cli-reference.md).
