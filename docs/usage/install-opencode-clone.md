# Turnstile: Developing from a clone

Build turnstile from this repository and keep the installed artifacts in
sync with your checkout: the two install modes, conflicts, updates, and the
model pins.

Parent: docs/usage/install-opencode.md · Children: none · Siblings: install-opencode-agents, install-opencode-skills, install-claude-code

turnstile docs › usage › install-opencode-clone

### From a clone

This repo is the source of truth for what lands in `~/.config/opencode`:
the plugin and the pipeline agent definitions are installed per the manifest
in `install.json`; unowned files in the target directories are never
touched. Two install modes:

A manifest entry may name a directory as its source (the plugin's `src/`
tree ships this way): the directory installs file-by-file (recursive,
sorted), so each file is individually ledger-recorded (copy) or linked
(link), removed by uninstall, and reported by check.

|                           | Symlink (default)                                   | Copy (`--copy`)                                         |
| ------------------------- | --------------------------------------------------- | ------------------------------------------------------- |
| Best for                  | developing turnstile                                | general use, dotfiles repos that reject foreign links   |
| How targets point at repo | symlinks into the checkout                          | real copies                                             |
| After `git pull`          | nothing to do; edits are live on next session start | re-run `npm run init -- --copy` to re-sync              |
| Editing installed files   | edit the repo; links share it                       | edit the repo; user-edited copies conflict on next sync |

```sh
git clone <repo-url> && cd turnstile
npm install              # typescript + @types/node, for typechecking
npm run init             # symlink mode
# or: npm run install:copy
npm run install:check    # verify installed state; exit 1 on drift (gates local CI)
```

A target that differs from the repo is a **conflict**: `install` fails with
a per-path summary. Re-run with `--force` to back the file up
(`<name>.bak.<timestamp>`) and replace it. Conflicts mean:

- symlink mode: a real file (or a link pointing outside the repo) sits at a
  manifest target and differs from the source, typically pre-existing files
  or hand edits.
- copy mode: an installed copy was edited after install (the ledger can tell
  user edits from repo updates), or an untracked real file sits at a target.

Copy mode records everything it installed in
`~/.config/opencode/.turnstile-install.json` (the ledger: destination mapped
to source, content hash, package version, and install mode). The ledger
makes re-syncs safe: repo updates re-copy cleanly and user edits fail
loudly. It also lets the installer remove copies whose manifest entry was
deleted. Deleting the ledger turns every copy into an untracked file the
installer will refuse to touch.

### Updating

Symlink mode: because everything is linked into the checkout, updating is
just:

```sh
git pull            # in this repo
npm install         # only if dependencies changed
```

then restart OpenCode sessions (or `opencode service restart`) so the
running server reloads the plugin. There is no separate install step for
code or agent changes; the links are already live. Re-run `npm run init`
only when the **set** of artifacts changes (a new agent added to
`install.json`, an artifact removed or moved): it creates, fixes, or removes
repo-owned links to match the manifest.

Copy mode adds one extra step, because copies do not follow the repo:

```sh
git pull            # in this repo
npm install         # only if dependencies changed
npm run init -- --copy   # re-sync: re-copies changed files, skips clean ones
```

then restart OpenCode sessions. Unchanged files are skipped; changed ones
are re-copied; user-edited copies conflict and wait for `--force`.

Shared caveats:

- Symlinks point at the clone's absolute path. Do not move, rename, or
  delete the checkout; if you relocate it, re-run `npm run init`.
- `npm run install:check` reports drift between the manifest and what is
  actually installed. There is no `install:agents:check`: the orchestrator
  policy is injected from code (`src/policy/policy.ts`), not a manifest-managed
  template, so nothing to verify there. `npm run ci:installed` is now just
  `install:check`. These install checks must run after `npm run init` on a
  machine with artifacts installed; a fresh clone has nothing to check. The
  host chain (`npm run ci` = `npm run ci:host`) covers lint, format:check,
  typecheck, check:markers, and test without the install checks. GitHub CI
  runs `npm run ci:host`, the host chain only, because a runner has no
  installs to check. Verify a copy install with
  `npm run install:check -- --copy`.
