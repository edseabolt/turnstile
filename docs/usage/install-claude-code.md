# Turnstile: Installing on Claude Code

Install the turnstile adapter on Claude Code through the plugin directory
or a settings merge, and verify the load.

Parent: docs/usage.md · Children: none · Siblings: install-opencode, markers, waivers, cli, features

turnstile docs › usage › install-claude-code

The Claude Code adapter installs without the OpenCode flow. Two routes;
pick one.

### Route 1: plugin directory (recommended)

Clone this repository and point Claude Code at the plugin directory:

```sh
claude --plugin-dir <checkout>/claude-code
```

The directory carries the hook wiring (`hooks/hooks.json`), the plugin
manifest (`.claude-plugin/plugin.json`), and `claude-code/agents` and
`claude-code/skills` as symlinks to the repository's `agents/` and
`skills/`, so both harnesses consume the same agent definitions and skill
bodies; edit a template in `agents/` or a skill in `skills/` and both see
the change.

Verify the load:

```sh
claude --plugin-dir <checkout>/claude-code plugin details turnstile
```

Expect `Agents (8), Skills (12), Hooks (5)` (the skills amendment in
[ADR 0001](../architecture/claude-code.md) records the original
11-skill measurement; the twelfth skill raises the count). That output was
measured on CLI 2.1.x; a different CLI version may format it differently.

Note for Windows clones with `core.symlinks=false`: the `claude-code/agents`
and `claude-code/skills` symlinks materialize as plain text files and Claude
Code loads 0 agents and 0 skills, silently. Contributors on such clones need
`core.symlinks=true` (see the Claude Code card).

### Route 2: settings merge

Copy the hook block from `claude-code/hooks/hooks.json` into your project's
`.claude/settings.json`. The surfaces are `PreToolUse` on `Task` and the
write tools, `PostToolUse` on `Bash`, `SubagentStop`, `Stop`, and
`UserPromptSubmit`; each invokes
`claude-code/bin/turnstile-hook.ts`, which reads one payload from stdin and
prints the verdict JSON (a block is exit 2).

The relative command path resolves only when the project directory is the
turnstile checkout itself. If your project is not the checkout, rewrite each
command to an absolute path into the checkout. A wrong path makes each hook
exit non-zero without blocking: `node` reports "Cannot find module" and exits
1, and Claude Code treats the error as non-blocking, so the failure surfaces
only as an easy-to-miss transient hook error in the verbose transcript.
Enforcement is quietly absent during normal work.

Route 2 installs hooks only. To get the eight pipeline agent definitions,
copy or link `agents/*.md` into your project's `.claude/agents/`; to get the
skill bodies, copy or link each `skills/<name>/` directory into
`.claude/skills/<name>/` (for example `cp -R skills/* .claude/skills/`).
Claude Code discovers skills at `.claude/skills/<name>/SKILL.md`, so a flat
copy of the `SKILL.md` files collides and loads 0 skills silently (Route 1
gets both through the symlinks).

State lives in the one journal database per home (`~/.turnstile/turnstile.db`
by default); Claude Code rows carry the `claude-code` harness data key and
share the database and hash chain with the OpenCode journal. One
environment variable tunes the adapter: `TURNSTILE_SHIM_BUDGET_MS` (the
wall-clock ceiling in milliseconds for one hook invocation; default 5000,
hard ceiling 60000, and only plain decimal digits are accepted, with an
absent, malformed, zero, or out-of-range value falling back to the
default).

### Scope and smoke check

The `init`/`check` installer is OpenCode-only by design; it never writes to
`~/.claude`. Claude Code installation is checkout-based; see
[ADR 0001](../architecture/claude-code.md) for the distribution
decision and its revisit trigger.

After installing on either route, run the probe suite as a smoke check:

```sh
node --experimental-strip-types scripts/probe/run.mjs
```

The probe suite is pinned to the CLI minor line (2.1.x): a drift off that
line fails the probe
run. That is a drift guard, not an install defect (see the header of
`scripts/probe/run.mjs`).
