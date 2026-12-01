---
name: turnstile-stats
description: Run the turnstile stats CLI and present the result readably (near-miss rate over time, waiver frequency per gate and per worktree, gate-fail reason breakdown, token/cost per task). Use when the user asks for turnstile stats, trends, waiver frequency, block reasons, or cost/token rollups.
---

# Turnstile stats

Run the turnstile stats CLI and present the result readably. Read-only: never
modify config or journals from this skill.

## Steps

1. Detect context: inside the turnstile repo use `node bin/cli.mjs stats`;
   elsewhere `npx opencode-turnstile stats`.
2. If the user names any stats options (e.g. `--json`), forward them
   verbatim to the CLI invocation. If the CLI prints a usage error, show
   it to the user; do not retry or drop flags.
3. Present the result: the near-miss rate by day, waiver frequency per
   gate and per worktree, the blocked-reason breakdown, and token/cost
   per task.
