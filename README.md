# turnstile

[![ci](https://github.com/edseabolt/turnstile/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/edseabolt/turnstile/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/opencode-turnstile)](https://www.npmjs.com/package/opencode-turnstile)
[![coverage](https://img.shields.io/badge/coverage-100%25%20lines%20%C2%B7%20branches%20%C2%B7%20funcs-brightgreen)](package.json)
[![deps](https://img.shields.io/badge/runtime%20dependencies-0-brightgreen)](package.json)
[![license](https://img.shields.io/npm/l/opencode-turnstile)](LICENSE)

## What turnstile is

**Gates the runtime enforces, not requests the model can ignore.** Turnstile
is an [OpenCode](https://opencode.ai) v2 plugin that runs your work through
an enforced pipeline: planner → plan-reviewer → executor → test-runner →
reviewer. Like its namesake, an agent cannot proceed until each stage pays
the toll: a plan approval, a green test run, a credited review. Every
decision lands in the journal, one SQLite database per machine, appended by
every gate and reviewer verdict. You never type any of this: the subagents
emit the marker lines, turnstile checks them, and your only vocabulary is
plain prompts.

![turnstile runs the ensemble end to end: planner, plan-reviewer, executor, test-runner, reviewer, with blocked dispatches (red) until the plan approval and verified test evidence flip each gate green, and every decision lands in the journal database](docs/images/demo.svg)

The same gates also run on Claude Code through command hooks instead of a
promise plugin; the adapter, its gate profile, and its compatibility matrix
live in [`docs/architecture/claude-code.md`](docs/architecture/claude-code.md).

Turnstile is a speed bump and an audit trail, not a security boundary; the
threat model and the limits are in
[`docs/architecture/security.md`](docs/architecture/security.md).

## Install (OpenCode)

Runtime requirement: Node >= 22.13, the first version where the builtin
`node:sqlite` module ships unflagged; the journal database uses it.

Pick one way to install; do not combine the plugin-array path with the CLI
install:

1. **Plugin only**: add `"plugins": ["opencode-turnstile"]` to
   `~/.config/opencode/opencode.json` and restart. Gates enforce; the
   pipeline agent definitions are not installed (recognition is by dispatch
   name, not by installed files, so the gates still fire).
2. **Full install**: `npx opencode-turnstile init` installs the plugin and
   the pipeline agent definitions into `~/.config/opencode`.
3. **From a clone**: clone the repo and run `npm run init` (symlink mode)
   so installed artifacts stay live against your edits.

Turnstile has no npm lifecycle hooks: installing the package never writes to
`~/.config/opencode`; that happens only when you run an explicit command.
After installing or upgrading, restart every OpenCode process that hosts
sessions (the TUI or desktop app, and any persistent service such as
`opencode serve` or an ACP provider): a running host keeps the previously
loaded plugin module.

Install modes, conflicts, upgrades, uninstall, and per-agent model pins are
covered in [`docs/usage/install-opencode.md`](docs/usage/install-opencode.md).

## Install (Claude Code adapter)

Two routes; pick one:

1. **Plugin directory**: load the adapter from a checkout with
   `claude --plugin-dir <checkout>/claude-code`. This route gets the hook
   wiring, the pipeline agent definitions, and the skill bodies through the
   directory's symlinks to the repository's `agents/` and `skills/`.
2. **Settings merge**: copy the hook block from `claude-code/hooks/hooks.json`
   into your project's `.claude/settings.json`, or merge its five hook
   surfaces into the hooks you already run. The relative command path
   resolves only when your project is the turnstile checkout itself; from
   any other project, rewrite each command to an absolute path into the
   checkout.

The adapter's gate profile, compatibility matrix, and distribution decision
are in [`docs/architecture/claude-code.md`](docs/architecture/claude-code.md);
route details, scope, and the smoke check are in
[`docs/usage/install-claude-code.md`](docs/usage/install-claude-code.md).

## Verify the install

```sh
npx opencode-turnstile check
```

Exit 0 means the files on disk are installed and consistent; run it after
installing and after any upgrade. To confirm what
a running host actually loaded (a process keeps the previously loaded plugin
module until it restarts), read the newest `setup` row in the journal
database:

```sh
opencode-turnstile status | grep "loaded plugin"
```

If that line's version is older than the installed package, a process still
runs the old module: restart it. No `loaded plugin` line at all means the
heartbeat row carried no version (observed on symlink installs): restart
the host and re-check, or read the newest `setup` row in the journal
database directly.

Verify a clone with:

```sh
npm install
npm run ci            # lint, format, typecheck, marker drift, doc links, 100% coverage gate
npm run ci:installed  # install-drift check; run after `npm run init`
```

Both commands are deterministic: a red run is a real gap, not a flake.

## Documentation map

[`docs/index.md`](docs/index.md) is the documentation root: the card map and
the navigation contract every card under `docs/` follows.

- [`docs/architecture.md`](docs/architecture.md): the architecture reference
  (gates, hooks, persistence, policy injection; section files under
  `docs/architecture/`, with rendered diagrams).
- [`docs/usage.md`](docs/usage.md): the usage reference (installing,
  configuration, opt-in features, waivers, the CLI).
- [`docs/journal.md`](docs/journal.md): the journal reference (entry types,
  replay, retention, tamper evidence, evidence badges).
- [`docs/modules.md`](docs/modules.md): the authoritative module map (every
  file under `src/` with its responsibility).
- [SECURITY.md](SECURITY.md): journal sensitivity and trust model.
- [`docs/usage/markers.md`](docs/usage/markers.md): the canonical marker
  examples the parser is validated against live there; this README carries
  none.
