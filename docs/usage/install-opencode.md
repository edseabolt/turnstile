# Turnstile: Installing on OpenCode

Install, verify, upgrade, and uninstall the turnstile plugin and its
pipeline agent definitions on the OpenCode host.

Parent: docs/usage.md · Children: install-opencode-clone, install-opencode-agents, install-opencode-skills · Siblings: install-claude-code, markers, waivers, cli, features

turnstile docs › usage › install-opencode

Three ways to install; pick one, and do not combine the plugin-array path
with the CLI install.

1. **Zero-config enforcement (plugin only).** Add the package to your
   OpenCode config's plugin array and restart:

   ```json
   { "plugins": ["opencode-turnstile"] }
   ```

   turnstile loads and enforces its gates, injecting the orchestrator policy
   into the parent session at runtime; nothing is written to any
   instructions file. The pipeline agent definitions are not installed by
   this option alone (recognition is by dispatch _name_, not by installed
   files, so the gates still fire).

2. **Full install via the CLI.** `npx opencode-turnstile init` installs the
   plugin and the pipeline agent definitions into `~/.config/opencode`
   (`plugins`, `agents`, `skills`).

3. **Develop from a clone.** Clone this repo and run `npm run init`
   (symlink mode) so installed artifacts stay live against your edits.
   Inside a git clone, `npm run init` also activates the evidence hook
   family; see [../journal/evidence-badge.md](../journal/evidence-badge.md).

### No postinstall

Turnstile has **no** npm lifecycle hook (`postinstall`, etc.). Installing
`opencode-turnstile` as a dependency never writes to `~/.config/opencode`;
it only makes the gates available through the plugin array. Everything else
(the agent definitions) happens only when you run an explicit command. This
is deliberate: writes to your config directory are opt-in, not automatic.

### Modes

`init` auto-detects an install mode: a git checkout installs by linking (the
working tree stays the source of truth, so edits are live); an `npx` package
install copies files (the installed files are the source of truth). Override
with `--link` or `--copy`:

```sh
npx opencode-turnstile init --copy
```

Copy mode records the mode it used in the ledger (alongside each entry's
source, hash, and version); symlink mode deletes ledger entries rather than
recording them. `check` does not read the mode from the ledger; it
re-resolves it on each run from the CLI flag, then the manifest, then
filesystem auto-detection, so it stays consistent across reruns.

### Check

`npx opencode-turnstile check` verifies the installed state against the
manifest and exits 0 (clean) or 1 (drift). A copy install whose recorded
version is older than the published package is reported as a warning
(`check: outdated <dest> (installed X, package Y)`) and does not fail the
check. Running `init` on a content-identical destination refreshes the
recorded version in place (`install: version stamp updated <dest> (was X,
now Y)`), clearing the warning without rewriting any files.

The check is load-aware, not just presence-aware: after the per-entry pass
it dynamically imports every manifest `verify` path (the installed plugin
entry point by default) through a child `node --experimental-strip-types`,
printing `check: loadable <file>` when the whole import graph resolves and
failing with `check: unloadable <file> — <reason>` when it does not.
`init` applies the same probe to what it just installed, so a missing
module tree fails the install that caused it.

### Upgrade

The plugin updates with your dependency manager (`npm update
opencode-turnstile`, or your registry's equivalent). Re-run `check` to see
whether anything is outdated or drifted, then `init` to re-sync only what
changed: `npx opencode-turnstile init --copy` for package installs,
`npm run init -- --copy` from a clone. The injected orchestrator policy
travels with the plugin, so re-syncing the plugin re-supplies it; there is
no separate contract block to re-sync.

### Uninstall

`npx opencode-turnstile uninstall` reverses the install: it removes
ledger-owned copies and repo-owned symlinks and stops injecting the
orchestrator policy. It is idempotent and ownership-aware: files it never
installed (untracked files, symlinks pointing outside the repo) are left
alone, and a second run is a clean no-op. Injected policy is gone the moment
the plugin is unloaded; a legacy contract block once written by hand into
`~/.config/opencode/AGENTS.md` is not owned by turnstile and is removed
separately; see
[Policy injection](../architecture/policy-injection.md).

### Retired paths

The manifest also carries a `retired` list: destinations turnstile once
installed but no longer ships (for example the old `turnstile-suspend` and
`turnstile-setup` skills, or the command files from when `status` and `log`
were slash commands). `init`, `check`, and `uninstall` sweep these paths on
every run, so upgrading removes the stale installed copies automatically:
repo-owned symlinks (including links whose repo target is gone) and
ledger-owned copies are removed; anything unowned is reported and left
alone. Between the upgrade and the next `init`, `check` (and
`npm run install:check`) reports the drift and exits non-zero.

The remaining surfaces live in three child cards: developing from a clone
and keeping it synced ([install-opencode-clone.md](install-opencode-clone.md)),
the pipeline agents' models and their sanctioned customization
([install-opencode-agents.md](install-opencode-agents.md)), and the twelve
vendored skills ([install-opencode-skills.md](install-opencode-skills.md)).
