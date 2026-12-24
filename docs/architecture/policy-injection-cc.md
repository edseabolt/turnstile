# Policy injection on Claude Code

On Claude Code the same orchestrator policy reaches the parent through the
`UserPromptSubmit` hook, injected once per session instead of once per task.

Parent: docs/architecture/policy-injection.md · Children: none · Siblings: gates, gates-lifecycle, gates-dispatch, gates-tool, gates-modes, gates-review-credit, gates-opt-ins, hooks, hooks-session, hooks-tool, hooks-permission-events, claude-code, claude-code-gates, claude-code-review-capture, claude-code-plan-approval, claude-code-hooks, startup-guards, task-flow, persistence, persistence-cc, policy-injection, policy-status-tail, security, invariants, positioning

turnstile docs › architecture › policy-injection-cc

The admission body
(`src/adapter/claude-code/prompt-admission.ts`) composes the head with
`ccPolicyHeadFor` (`src/policy/policy.ts`) from the same shared section
builders the OpenCode injection uses, with two substitutions: the waiver
line carries the CC waiver lifecycle (session-scoped: recorded once,
restored on replay, its scope deciding the reviewer-ensemble waiver
decision, with no per-stage consumption metering and no next-prompt reset),
and the three host-specific sections are omitted (the escalation permission
prompt, the worktree/commit landing gate, and the OpenCode trace paths:
none of them enforce on Claude Code, whose hook registration covers
Task/write dispatches and stops only). The
composed head lands under Claude Code's verified 10,000-char
`additionalContext` cap; a longer head would degrade to a 2,000-char
preview, so the cap is pinned by a test against the shared sections
growing (the maximal both-conditional-sections-on shape included).

Delivery is the allow verdict's `context` field (`src/adapter/core.ts`):
the enforcement wiring returns `{action: "allow", context: <head>}` from
the admission, and the CLI prints it as
`{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":…}}`,
the shape Claude Code reads model-facing context from. A context-less
allow prints the plain verdict JSON as before.

The latch differs by host: OpenCode injects once per task (the flag clears
on each new prompt), while CC injects once per session. CC's minimal
profile has no task-boundary signal to reset the latch on, so the latch
clears only when a plan-review reject retires the task scope; a second
task started in the same CC session by a plain prompt does not re-receive
the head. A `policy` row journals the injection and restores the latch on
replay, so a restart never re-injects.

With the plugin **off**, none of this prose is present anywhere; there is no
AGENTS.md block to fall back on. That is the deliberate tradeoff: loss-proof
by construction while the plugin loads, and a known, documented gap when it
does not.

A legacy variant once wrote a managed contract block into
`~/.config/opencode/AGENTS.md`. That block is now orphaned: the plugin no
longer reads or manages it, and it will coexist with the injected policy
(duplicate prose until removed). There is deliberately no installer to remove
it; turnstile no longer owns that file, so it never rewrites it. Delete the
section between the `<!-- turnstile:start -->` and `<!-- turnstile:end -->`
sentinels by hand, once; after that, the injected policy is the single source
of orchestrator policy for the session.
