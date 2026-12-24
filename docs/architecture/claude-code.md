# Claude Code adapter

How turnstile runs on Claude Code: a command-hook shim with a declarative
registration and a minimal two-gate enforcement profile.

Parent: docs/architecture.md · Children: claude-code-gates, claude-code-review-capture, claude-code-plan-approval, claude-code-hooks · Siblings: gates, gates-lifecycle, gates-dispatch, gates-tool, gates-modes, gates-review-credit, gates-opt-ins, hooks, hooks-session, hooks-tool, hooks-permission-events, startup-guards, task-flow, persistence, persistence-cc, policy-injection, policy-injection-cc, policy-status-tail, security, invariants, positioning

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
end-to-end CC sequence:

![Claude Code task flow](../images/d06-cc-task-flow.svg)

## Decision record: plugin distribution

Folded from ADR 0001 (accepted 2026-12, decided before any Claude Code
plugin artifact was published; the standalone ADR file is retired):

- Decision: distribute via `--plugin-dir` pointing at the repository's
  `claude-code/` directory (or an installed copy of it). Do not publish a
  marketplace in v1.
- Why: the repository is zero-runtime-dependency and has no publish
  infrastructure. A marketplace adds registry review, versioning, and a
  publishing surface before the adapter has demonstrated the live-session
  acceptance criterion from issue #173. A local plugin directory needs
  none of that and works from a source checkout.
- Revisit when: external users need to install without a repository
  checkout, or when the D4 sandboxed e2e lands and a pinned-version
  distribution becomes worth its publishing cost.

Two amendments followed, both reducing the shipped set to one copy per
file:

- Agents: `claude-code/agents` is a committed relative symlink to
  `../agents`, so `agents/*.md` is the only copy of each agent definition
  and no render step exists. A pinned-CLI check (2.1.334) verified that
  the symlinked plugin loads all 8 agents and tolerates the OpenCode
  frontmatter keys on subagent files; the known limitation is a Windows
  clone with `core.symlinks=false`, which materializes the symlink as a
  plain text file and loads 0 agents silently.
- Skills: `claude-code/skills` is a committed relative symlink to
  `../skills`, one copy of each skill body, with the same Windows caveat.
  The pinned CLI (2.1.337, re-checked after the twelfth vendored skill)
  reports `Agents (8), Skills (12), Hooks (5)`.

## OpenCode host compatibility

Setup checks the OpenCode host against the shipped range (`HOST_COMPAT` in
`src/hooks/host-compat.ts`):

| OpenCode host       | turnstile (current) | Status                                                                                             |
| ------------------- | ------------------- | -------------------------------------------------------------------------------------------------- |
| ≥ 2.0.22, < 3.0.0   | 0.19.x              | Supported (tested: 2.0.22, 2.0.27, 2.0.29, 2.2.0, 2.2.5, 2.2.7, 2.3.0, 2.3.2, 2.4.1, 2.4.3, 2.4.4) |
| ≥ 3.0.0 or < 2.0.22 | all                 | Refuses to enforce at setup; upgrade turnstile                                                     |
| version unreadable  | all                 | Enforces; one-time journal warning                                                                 |

2.4.1 is verified for the token-usage surface; the 2.0.x event contract is
preserved by construction and cannot be live-verified where only 2.4.1 is
installed. On an incompatible host turnstile toasts the upgrade
instruction and registers no hooks (a full no-op: fail-open).
