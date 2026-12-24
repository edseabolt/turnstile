# Turnstile: Vendored skills

The twelve skills a full install ships into `~/.config/opencode/skills/`,
each a thin wrapper over one CLI surface.

Parent: docs/usage/install-opencode.md · Children: none · Siblings: install-opencode-clone, install-opencode-agents, install-claude-code

turnstile docs › usage › install-opencode-skills

### Vendored skills

The full install ships twelve skills into `~/.config/opencode/skills/`:

| Skill                  | What it does                                                                                                                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `turnstile-init`       | Install, check, uninstall, or inspect the turnstile install (`init` / `check` / `uninstall` / `status`).                                                                                           |
| `turnstile-off`        | Compose a copy-ready suspend prompt for **you** to send (see below).                                                                                                                               |
| `turnstile-on`         | Compose a copy-ready resume prompt for **you** to send.                                                                                                                                            |
| `turnstile-evidence`   | Publish or inspect an evidence bundle (`evidence`, [cli](cli.md)).                                                                                                                                 |
| `turnstile-config`     | Show which config keys are overridden vs default, read-only.                                                                                                                                       |
| `turnstile-status`     | Run `status` and present the result readably; forwards options the user names (e.g. `--json`).                                                                                                     |
| `turnstile-stats`      | Run `stats` and present the rollups readably (near-miss rate, waiver frequency, block reasons, token/cost per task); forwards options the user names (e.g. `--json`).                              |
| `turnstile-log`        | Tail the journal database via `log` (default: the configured `replayTailLines`); forwards options the user names.                                                                                  |
| `turnstile-migrate`    | Guide a legacy JSONL journal migration via `migrate` (`--dry-run` first, convert on your OK, `--prune` only on explicit confirmation); read-only except for the migration itself.                  |
| `turnstile-prov`       | Report the decision ledger via `prov` (`prov:stated` prompts, `prov:denied` denials, `prov:waiver` waivers, plus the `gate`/`verdict` credit rows with their producer identity); forwards options. |
| `turnstile-prov-views` | Show derived views over the decision ledger via `prov-views` (origin labels, chatter noise rate, taste-drift, per-model producer aggregation); forwards options.                                   |
| `turnstile-review`     | Render a per-task review bundle via `review` (plan verdicts, decomposition evidence, gate history, reviewer verdicts); read-only; forwards options.                                                |

Derived views (origin labels, noise rate, taste-drift, and the per-model
aggregation of the `gate`/`verdict` credit rows, where rows without an
observed model group under "(unknown)") are available offline
via `opencode-turnstile prov-views`; they read the same ledger rows and
never mutate them.

The on/off skills never send the suspend/resume markers themselves: the
markers are honored only from user-typed prompts, so an agent relaying one
does nothing. Instead the skill reads the resolved suspension config from
`status --json`'s `suspension` block:

```json
"suspension": {
  "allowSuspend": true,
  "suspendMarker": "TURNSTILE OFF:",
  "resumeMarker": "TURNSTILE ON:",
  "configPath": "~/.config/opencode/turnstile.json",
  "configFilePresent": true
}
```

A worked `turnstile-off` flow: the skill runs `status --json`, reads
`suspendMarker` and `allowSuspend` from the block, and hands you a
copy-ready prompt: "Send this yourself (do not let the agent send it):
`<suspendMarker> <your reason>`". If your config sets `allowSuspend: false`
(the kill switch), the skill says so and stops; it does not compose a
prompt that would be refused. A renamed marker (`suspendMarker` in the [configuration](configuration.md)
table) is picked up automatically because the value always comes from the
CLI, never from the skill text. All twelve skills forward
any options you name to the CLI verbatim and surface usage errors instead
of retrying.
