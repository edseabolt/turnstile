---
name: turnstile-review
description: Render a per-task review bundle (plan verdicts, decomposition evidence, files touched, gate history, reviewer verdicts, recovery rows) via the turnstile CLI. Use when the user asks to review a task, see what the journal backs for a task, or audit a task's plan-delta evidence chain.
---

# Turnstile review

Render the per-task review bundle via the CLI. Read-only over the journal
sinks: it writes nothing (no journal row, unlike `evidence --out`) and never
touches the trace file, so it works with `trace: false`.

## When to use

- Answering "what did this task claim, and what does the journal back it
  with?" for one task.
- Auditing a task's plan-delta evidence chain: plan verdicts, decomposition
  items with per-item evidence, files touched, gate history, reviewer
  verdicts, recovery rows.
- A pre-review check of which reviewer verdicts actually credit.

## Steps

1. Detect context: inside the turnstile repo use `node bin/cli.mjs review`;
   elsewhere `npx opencode-turnstile review`. Name the task with a session
   ID, or use `review latest` (the default) for the most recent session.
2. The bundle renders as Markdown; empty sections show an explicit "none"
   line rather than disappearing. If the user asks for machine-readable
   output, add `--json`.
3. If the user names any other options (e.g. `--tail 100`, `--plans-dir
<path>`), forward them verbatim to the invocation; if the CLI rejects
   one, surface the usage error verbatim; never retry blind, never drop
   the flag.

## Reading the bundle

- The header names the task, the journal window, and the sink files read.
- The Decomposition section reads the bound plan file from the configured
  plans directory (config key `plansDir`, default `.opencode/plans/`) under
  the cwd. When the session's config or the dispatch prompt names a different
  plans path, pass it as `--plans-dir <path>` (step 3). When the file is
  absent or the plan row is unbound, the section says so honestly and the
  rest still renders.
- Files touched that match no plan item are grouped explicitly.
- Reviewer verdicts carry a credited/uncredited label and a final credit
  state; a refusal stamp keeps the credit red until a human-grant clear.

For the full flag reference, see `docs/usage/status.md` in the turnstile
repo ("The review bundle" section); do not duplicate it here.
