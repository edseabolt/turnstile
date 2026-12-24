# Configuration

Defaults live in code (`src/config/config.ts`); override via
`~/.config/opencode/turnstile.json`, environment variables, or both.
The full key table, the guarded key interactions, and the test-overlap gate live in [the configuration reference](configuration-reference.md).

Parent: docs/usage.md · Children: configuration-reference · Siblings: markers, install-opencode, install-opencode-clone, install-opencode-agents, install-opencode-skills, install-claude-code, cli, features, waivers, worked-session, field-tested, differential-characterization, sandboxed-e2e

turnstile docs › usage › configuration

**Quick start: copy the example config**,
[`examples/turnstile.example.json`](../../examples/turnstile.example.json) to
`~/.config/opencode/turnstile.json` and edit from there. Every key in it is
optional and matches the code defaults; delete any key to fall back to the
default. One key is deliberately omitted from the example:

- `home`: computed at load time (`~/.turnstile`, overridable with the
  `TURNSTILE_HOME` environment variable; the OpenCode family nests under
  `opencode/` inside it). The home never comes from a config layer
  (opening the database to read the config table requires knowing the
  home), so a `home` key in the config file or the database is a
  validation error the loader reports and ignores

Copying the example is safe as-is: its `agents.bareOutput: []` IS the code
default in effect, because the loader re-derives the list when it resolves to
an empty one.

The example also carries `gateMarker` / `verdictMarker` verbatim so you can
see the format; leave them alone unless you are intentionally changing the
marker syntax (the shipped subagent definitions emit the canonical markers).

**Schema**: `schemas/turnstile.schema.json` ships with the package and
describes every key in the reference card's table. To get editor completion, point your
config at the shipped schema with a `$schema` key (an absolute path to the
installed package's schema file):

```json
{
  "$schema": "/abs/path/to/opencode-turnstile/schemas/turnstile.schema.json"
}
```

The `$schema` key is ignored at load when it is a string (a non-string
warns; it is not a turnstile key), and validation itself runs inside
`mergeConfig` (per-key merge arms in `src/config/config-merge.ts`, the value rules
and resolved invariants in `src/config/config-validate.ts`); the schema is an
editor and documentation artifact, not a runtime validator.

Precedence: defaults < database config layer < config file < project file
(`.opencode/turnstile.json`, found by walking up from the working directory
to the repository root) < env. Once the database's config table holds user
rows (written by `migrate` or `config set`), the config file is skipped
entirely: a pre-migration file left in place is stale, and every load
surfaces a one-line notice saying so until the file is deleted. The plugin
reads config once, at setup; restart sessions to apply. The project layer
carries per-repository policy (stricter gates, tool policy); it resolves
once at plugin load from the launch directory, like every layer.
`TURNSTILE_PROJECT_CONFIG` names the project file directly (absolute paths
only; a relative value is ignored with a warning).

Both hosts read the same layers. The Claude Code shim resolves the database
config table too: its config resolution opens the same read-only
config-table store for the resolved home, hands it to the loader, and closes
it after the synchronous load. Fail-open: when the store cannot open (a
corrupt or unreadable database file), the resolution proceeds with an empty
database layer, and the warning rides the returned warnings for the caller
to journal when the journaler can open (a corrupt home database fails the
startup writability probe first).

> **Unknown keys fail the load:** starting with this version, a typo in
> either config file stops the plugin from loading and the error names each
> unknown key and points at the schema; fix or remove the named keys and
> restart. An unknown key (not defined in `schemas/turnstile.schema.json`,
> top-level or inside a sub-object, from any layer) fails the plugin load:
> the load throws, naming every unknown key, and nothing journals on a
> failed load (the throw is the report). On a successful load the collected
> warnings journal through the journaler at construction, so a typo such as
> `maxReviewerRound` can never silently disable the intended knob.
> Legacy removed keys (`handsOnGate`, `toolPolicy.mode`, `gitGates.mode`,
> `metricsDir`, the per-file rotation keys
> `journalMaxBytes`/`journalMaxGenerations`/`journalArchiveGenerations`/
> `journalRotateEveryEntries`, and `journalPerSession`) are exempt: they
> carry an informational "removed" warning naming the replacement (`home`;
> the per-family journal partitioning with retention configured via
> `journal.retention.maxRows`/`maxAgeDays`) and do not fail the load. The
> warning fires once per merge layer carrying the key (a key set in both
> the file and the project layer warns twice). On both hosts, a stale
> database config row carrying one of the five retired file-journal keys is
> pruned (at the next session end on the OpenCode host, at the next hook
> invocation on the Claude Code host; see
> [journal retention](../journal/retention.md)), so the warning stops once
> the row is gone. Invalid _values_ for known keys and unreadable config
> files also stay soft warnings; the hard failure is about unknown keys
> only.

Invalid values for known keys are journaled, and
summarized once into the session context on the first tool result after
load: a `[turnstile] config:` block naming up to 5 warnings (beyond that,
`(N more; see the journal)`) and the journal path, with the full list in the
journal (fail-open); a malformed config file never breaks the host.

Environment variables (override the file):

- `TURNSTILE_TRACE=0|1|true|false`: disable/enable the `trace_events` trace
  rows (anything
  else is warned about and ignored)
- `TURNSTILE_HOME=<dir>`: relocate the turnstile home (absolute paths only;
  a relative or empty value is warned about and ignored, leaving the default
  home in place)
- `TURNSTILE_METRICS_DIR=<dir>`: deprecated, not a live setting. A
  read-only alias for `TURNSTILE_HOME`: it warns and maps to the turnstile
  home, honored only when `TURNSTILE_HOME` is unset (absolute paths only;
  a relative or empty value is warned about and ignored)
- `TURNSTILE_CONFIG=<path>`: use a different config file (a `home` key in
  that file follows the same never-honored rule as the default file)
- `TURNSTILE_PROJECT_CONFIG=<path>`: name the project config file directly
  (absolute paths only; a relative or empty value is warned about and
  ignored, falling back to the `.opencode/turnstile.json` walk-up)
- `TURNSTILE_HARNESS=opencode|claude-code`: the harness data key a journaler
  created without an explicit harness argument writes and reads under. This
  is the out-of-plugin escape hatch: a script or subagent one-liner that
  records a plan or approval from inside a Claude Code session sets
  `claude-code` so the row lands in the Claude Code partition instead of the
  OpenCode default. An unknown value throws instead of silently falling
  back; the two adapters always pass their harness explicitly and never
  consult this variable. This is not a config key: it has no file-layer
  equivalent, because it is an input to journaler construction, not a
  layered-config override. The value match is exact and untrimmed, so a
  sloppy shell export (` claude-code`, `Claude-Code`) fails loudly rather
  than keying rows to the wrong partition.

## Reading and writing the config: the `config` subcommand

`opencode-turnstile config show` renders the resolved config through the
same loader the plugin uses, with the layer breakdown: the keys each layer
contributed (database, config file, project file, environment), the
stale-file notice when one applies, and the fully resolved config.
`config show --json` prints the same facts machine-readable; the
`status --json` `config` block embeds the identical document.

`opencode-turnstile config set <key> <value>` upserts a database-layer row
(an ordinary database transaction; no lock file). The value parses as JSON
(`config set trace false`, `config set maxReviewerRounds 3`); a value that
does not parse stores as a JSON string (`config set trace my/value`).
A value whose type does not fit the key is rejected at write time (the
same per-key rules the loader applies at merge time), so a wrong-typed
value can never sit in the table silently ignored.
An unknown key is rejected against the config schema, and `home` is
rejected outright (see the pin above). Restart sessions to apply.
