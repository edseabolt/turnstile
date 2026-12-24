# Hooks: where the plugin intercepts the host

The host-facing seam, the compatibility guard run before any registration,
and the eight interception points the plugin registers, each linked to the
card that details it.

Parent: docs/architecture.md · Children: hooks-session, hooks-tool, hooks-permission-events, claude-code · Siblings: gates, gates-lifecycle, gates-dispatch, gates-tool, gates-modes, gates-review-credit, gates-opt-ins, claude-code-gates, claude-code-review-capture, claude-code-plan-approval, claude-code-hooks, startup-guards, task-flow, persistence, persistence-cc, policy-injection, policy-injection-cc, policy-status-tail, security, invariants, positioning

turnstile docs › architecture › hooks

The host-facing seam is the `src/adapter/` boundary. The entry point the host
loads (`opencode/turnstile.ts`) is a thin factory; the OpenCode vendor adapter
(`src/adapter/opencode-adapter.ts`) maps the v2 hook payloads onto the
host-free `HarnessEvent` envelope and maps `GateVerdict`s back to host
outcomes (the sanctioned `BLOCKED by turnstile:` throw, forced asks, mutated
drafts). The core (`src/adapter/core.ts`) routes each event to the same hook
bodies described below, so the enforcement behavior is adapter-independent.

Before any registration, `setup(h)` runs the host-compat guard
(`src/hooks/host-compat.ts`): the host version (`app.version`) is compared against
the shipped range (`HOST_COMPAT`, >= 2.0.22 and < 3.0.0). An **incompatible**
host is journaled (`type:"compat"`, `event:"incompatible"`), toasted with the
upgrade instruction, and turnstile degrades to a full no-op: no hook is
registered and the heartbeat carries `compat:"incompatible"`. An **unknown**
host (version unreadable or unparseable) enforces as usual and journals a
one-time `compat` warning (`event:"unknown-host"`); its heartbeat reads
`compat:"unknown"`. A **compatible** host proceeds byte-identically to the
pre-guard behavior with `compat:"compatible"` on the heartbeat. The guard is
fail-open: evaluation or toast failures are journaled, never thrown.

`setup(h)` then registers eight interception points, each tracked for disposal and
counted into the load heartbeat (`type:"setup"`). The hook bodies live in the
per-surface modules named below; `setup.ts` wires them and owns the lifecycle.

![Hook surface](../images/d02-hooks.svg)

## The eight interception points

| Surface                      | Module                | What it does                                                                                                                                           | Detail                                                                                    |
| ---------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `session.hook` `prompt`      | `hooks-session.ts`    | the single deduped prompt-admission body: reset, waiver/approval capture, suspend/resume, near-miss diagnostics, intent nudge, decision-ledger capture | [hooks-session](hooks-session.md#prompt-prompt-admission)                                 |
| `session.hook` `generate`    | `hooks-session.ts`    | decoding clamps (reviewer/plan-reviewer temperature 0; executor/test-runner/debugger at most 0.2)                                                      | [hooks-session](hooks-session.md#generate-decoding-clamps)                                |
| `session.hook` `context`     | `hooks-session.ts`    | primary-turn policy injection, clamps, parent guard, posture line                                                                                      | [hooks-session](hooks-session.md#context-primary-turn-surface)                            |
| `session.hook` `compaction`  | `hooks-session.ts`    | preservation demand plus the de-tokenized live gate-state snapshot                                                                                     | [hooks-session](hooks-session.md#compaction-gate-state-snapshot)                          |
| `tool.hook` `execute.before` | `hooks-tool.ts`       | the guard chain over task dispatches, reads, bash/shell, and write/edit                                                                                | [hooks-tool](hooks-tool.md#executebefore-all-gating-lives-here)                           |
| `tool.hook` `execute.after`  | `hooks-tool.ts`       | observation only: warning surfacing, loop guard, marker parse, credit, policy tail                                                                     | [hooks-tool](hooks-tool.md#executeafter-observation-only-never-blocks)                    |
| `permission.hook` `evaluate` | `hooks-permission.ts` | forces the interactive asks for the plan, landing, and hands-on latches; never blocks                                                                  | [hooks-permission-events](hooks-permission-events.md#permissionhookevaluate-never-blocks) |
| `event.subscribe`            | `hooks-events.ts`     | child edges, streamed marker parsing, ask/reply bookkeeping, session-end summary, token usage                                                          | [hooks-permission-events](hooks-permission-events.md#eventsubscribe-loop)                 |

## Gate semantics live on the gates cards

This card records where each surface fires. What the surfaces enforce is
the gate state machine's business: the per-gate blocks and escapes live in
[gates](gates.md) and its child cards, the state lifecycle in
[gates-lifecycle](gates-lifecycle.md), and the overlays (observe period,
suspension, loop guard) in [gates-modes](gates-modes.md).

On Claude Code the plugin runs as a command-hook shim with its own
surfaces; see [claude-code](claude-code.md).
