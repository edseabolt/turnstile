# Claude Code adapter

How turnstile runs on Claude Code: a command-hook shim with a declarative
registration and a minimal two-gate enforcement profile.

Parent: docs/architecture.md · Children: claude-code-gates, claude-code-review-capture, claude-code-plan-approval, claude-code-hooks · Siblings: gates, gates-lifecycle, gates-dispatch, gates-tool, gates-modes, gates-review-credit, gates-opt-ins, hooks, hooks-session, hooks-tool, hooks-permission-events, task-flow, persistence, persistence-cc, policy-injection, policy-injection-cc, policy-status-tail, security, invariants, positioning

turnstile docs › architecture › claude-code

Turnstile also runs on Claude Code through a command-hook shim instead of a
promise plugin. Registration is declarative: `claude-code/hooks/hooks.json`
binds the gate-relevant surfaces only (`PreToolUse` on `Task` and the write
tools, `PostToolUse` on `Bash`, `SubagentStop`, `Stop`, and
`UserPromptSubmit`) to
`claude-code/bin/turnstile-hook.ts`, a thin CLI that reads one payload from
stdin, enforces it, and prints the verdict JSON. A block maps to Claude
Code's deny contract: exit 2, the blocking JSON
(`{"decision":"block","reason":…}`) on stdout, and the reason on stderr. Any
internal error fails open (allow, exit 0); only a deliberate
`BLOCKED by turnstile:` block denies.

On Claude Code the adapter runs a minimal profile
(`src/adapter/claude-code/profile.ts` plus
`src/adapter/claude-code/prompt-admission.ts`) instead of the full gate set:
two gates plus prompt admission and policy injection. The "two-gate" name
the profile historically carried still describes the gates, but not the
whole story: the adapter also runs the prompt-admission captures and the
policy injection described in [claude-code-hooks](claude-code-hooks.md).

- [claude-code-gates](claude-code-gates.md): the plan gate, the user
  plan-review pause, and the proactive plan-review ask.
- [claude-code-review-capture](claude-code-review-capture.md): the review
  gate, the planner plan-store capture, and reviewer ensemble counting.
- [claude-code-plan-approval](claude-code-plan-approval.md): the name-based
  plan-approval binding design decision, the state-cycle wiring, and
  replay leniency.
- [claude-code-hooks](claude-code-hooks.md): the shim's payload
  translation, config resolution, token-usage harvest, bash-run evidence,
  and the `UserPromptSubmit` captures.

Installation lives in
[usage/install-claude-code](../usage/install-claude-code.md). The
end-to-end CC sequence is diagrammed in
[d06](../images/d06-cc-task-flow.svg).
