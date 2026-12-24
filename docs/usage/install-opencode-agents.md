# Turnstile: The pipeline agents

The eight agent definitions the pipeline dispatches: how they inherit
models, how to pin one, and the two sanctioned ways to customize the
pipeline.

Parent: docs/usage/install-opencode.md · Children: none · Siblings: install-opencode-clone, install-opencode-skills, install-claude-code

turnstile docs › usage › install-opencode-agents

### Set the agents' models

The eight agent definitions in `agents/` ship **without** a `model:`
frontmatter key. Each subagent therefore runs on the model of the session
that dispatched it (OpenCode v2's documented inheritance rule), so there is
nothing to configure for the common case. The `--print-model-config`
printer covers the six pipeline-stage names; the requirements and reviewer2
agents inherit the dispatching session's model and need no pin.

To pin a specific model per agent, paste a block into
`~/.config/opencode/opencode.json` (**plural** `agents` is the v2 key; v1
used singular `agent`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "agents": {
    "planner": { "model": "oMLX/oQ/Qwen3.8-Flash-Next-oQ6-mtp" },
    "plan-reviewer": { "model": "oMLX/oQ/GLM-5.3-Flash-oQ6-mtp" },
    "executor": { "model": "oMLX/oQ/GLM-5.3-Flash-oQ6-mtp" },
    "test-runner": { "model": "oMLX/oQ/GLM-5.3-Flash-oQ6-mtp" },
    "reviewer": { "model": "oMLX/oQ/GLM-5.3-Flash-oQ6-mtp" },
    "debugger": { "model": "oMLX/oQ/GLM-5.3-Flash-oQ6-mtp" },
  },
}
```

This is the author's actual local setup (a self-hosted oMLX engine serving a GLM model). Frontier hosted models work the same way: any  
`provider/model-id` your OpenCode install lists, e.g.
`anthropic/claude-sonnet-4-5`; they are the right choice if your local
models struggle with the executor or reviewer roles.

Model IDs come from `opencode models` and take the form `provider/modelID`,
with an optional `#variant`. Restarts pick the change up. Because the
shipped definitions are silent on `model:`, a pin you add is the only
definition of that model; there is no merge precedence to reason about.

Copy-mode users: after a `git pull` that changes these definitions, re-run
`npm run install:copy` to pick up the new frontmatter. `npm run
install:check` will report `stale` (not `conflict`) until you do.

### Printing a model config

To generate a `{"agents": {…}}` snippet instead of copying the six agent
names by hand, run the printer. It writes nothing: it short-circuits before
any install work, so the ledger, links, and copies are untouched:

```sh
npm run init -- --print-model-config
```

That prints one entry per agent, each defaulting to a placeholder:

```json
{
  "agents": {
    "planner": "<provider>/<model-id>",
    "plan-reviewer": "<provider>/<model-id>",
    "executor": "<provider>/<model-id>",
    "test-runner": "<provider>/<model-id>",
    "reviewer": "<provider>/<model-id>",
    "debugger": "<provider>/<model-id>"
  }
}
```

Seed individual agents with repeatable `--model` seeds. A bare
`provider/model` (optionally `#variant`) seeds all six; `name=` seeds one.
Model ids may be multi-segment (providers require interior slashes, e.g.
`oMLX/oQ/GLM-5.3-Flash-oQ4-mtp`), so the model body is everything after the
first slash.

```sh
npm run init -- --print-model-config \
  --model planner=oMLX/oQ/Qwen3.8-Flash-Next-oQ4-mtp \
  --model executor=oMLX/oQ/Qwen3.8-27B-oQ8-mtp
```

Add `--validate` to cross-check every concrete seed against
`opencode models` and exit 1 naming a model it does not list; placeholder
seeds are skipped. `--model` and `--validate` are only valid with
`--print-model-config`: given without it, install.mjs prints an actionable
message and exits 2.

Paste the output into `~/.config/opencode/opencode.json` (see
[Set the agents' models](#set-the-agents-models)).

### Customizing the pipeline agents

The agent definitions are opinionated on purpose: turnstile recognizes and
clamps them by name, and the marker contract in the agent prompts is what
the plugin enforces against. Editing the installed files is therefore not a
supported customization path: symlink installs share the repo file, and copy
installs conflict on the next sync.

Two sanctioned ways to change the pipeline:

- **Bring your own agents.** Add your own agent definitions (any names) to
  `~/.config/opencode/agents/`; the installer never touches files it does
  not own. Then point turnstile at them via
  `~/.config/opencode/turnstile.json`: `agents.planReviewer`,
  `agents.reviewer`, `agents.executor`, `agents.testRunner`,
  `agents.planner`, `agents.requirements`, and
  `agents.debugger` take the names turnstile should recognize, clamp, and
  hold to the marker contract. Your agents get the same gates the shipped
  ones do. Gate authority follows these configured names, not the agent's
  role: an agent that runs the test suite under a custom name (e.g. `build`)
  must be configured as `agents.testRunner` (`agents.bareOutput` then
  derives); otherwise its `GATE:` markers are journaled as `suppressed` and
  the gate stays red.
- **Fork the repo.** To change the pipeline content itself, fork and edit
  `agents/*.md` there; your installer serves your fork.

One coupling to know when customizing either way: the plan text lives in the
journal database's plan store (the `approvals` table's draft rows), not in a
plans directory, so there is no plans path to reconfigure; the plan name
travels in the dispatch prompt, and the agents are instructed to honor the
names the dispatch carries (see `agents/planner.md`).
