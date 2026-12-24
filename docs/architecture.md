# Turnstile: Architecture

Turnstile is an enforced agent pipeline: a promise-plugin adapter for
OpenCode v2 and a command-hook adapter for Claude Code, both mechanically
enforcing an agent
pipeline (**planner → plan-reviewer → executor → test-runner → reviewer**; an
optional, default-off requirements leg may precede the planner) by
interposing on the host's hook surface: every dispatch, read, shell call, and
user prompt is checked against per-parent gate state before it is allowed to
proceed. Enforcement is fail-open except for deliberate
`BLOCKED by turnstile:` errors.

Parent: docs/index.md · Children: gates, hooks, claude-code, startup-guards, task-flow, persistence, persistence-cc, policy-injection, policy-injection-cc, policy-status-tail, security, invariants, positioning · Siblings: usage, journal

turnstile docs › architecture

Three ideas explain the whole plugin:

1. **A contract of markers.** Pipeline subagents emit machine-checkable first
   lines: the test-runner emits
   `GATE: PASS tests=<n> passed=<n> failed=<n>`; the reviewers emit
   `VERDICT: APPROVE|BLOCK crit=<n> high=<n> med=<n> low=<n>` (see
   `agents/test-runner.md`, `agents/reviewer.md`, `agents/plan-reviewer.md`).
   The planner emits no marker. Instead it produces numbered `AC-n` /
   `chunk-N` entries that the executor must cite and the plan gate scans for
   (`## Decomposition` in the journal database's plan store).
2. **Per-parent gate state.** Every session that admits a user prompt becomes a
   _parent_ (`ledger.markParent`). Gate flags, round counters, and the read
   budget all key off the parent via the `childToParent` edge map. A
   subagent's reads and dispatches draw down its parent's budget, never its
   own.
3. **Fail-open plumbing, fail-toward-strict enforcement.** Hook bodies catch
   their own errors and journal them; only deliberate `BlockError` decisions
   reach the host. Where evidence can go stale (plan edits), the plugin
   invalidates approvals rather than trusting them.

This document is the entry point to the architecture reference. The module
map (one boundary per file under `src/`, dependencies one way, no cycles)
lives in [modules.md](modules.md), with the
[d01-modules diagram](images/d01-modules.svg). d01 is a curated view: it
shows the boundary spine, not every file; `docs/modules.md` is the complete
map. The host-facing seam is the
`src/adapter/` boundary: a host-free gate core (`HarnessEvent` in,
`GateVerdict` out) plus the OpenCode vendor adapter that maps the v2 hook
payloads onto it; the entry point the host loads is `opencode/turnstile.ts`.

## Contents

| Section                                           | File                                                                                     |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Gate state machine (hub: what each gate blocks)   | [architecture/gates.md](architecture/gates.md)                                           |
| Gate lifecycle (keying, reset, carry, arming)     | [architecture/gates-lifecycle.md](architecture/gates-lifecycle.md)                       |
| Gate dispatch guards                              | [architecture/gates-dispatch.md](architecture/gates-dispatch.md)                         |
| Gate tool guards                                  | [architecture/gates-tool.md](architecture/gates-tool.md)                                 |
| Gate modes and overlays                           | [architecture/gates-modes.md](architecture/gates-modes.md)                               |
| Reviewer credit and ensemble                      | [architecture/gates-review-credit.md](architecture/gates-review-credit.md)               |
| Opt-in pipeline gates                             | [architecture/gates-opt-ins.md](architecture/gates-opt-ins.md)                           |
| Hooks: where the plugin intercepts the host (hub) | [architecture/hooks.md](architecture/hooks.md)                                           |
| Session hooks                                     | [architecture/hooks-session.md](architecture/hooks-session.md)                           |
| Tool hooks                                        | [architecture/hooks-tool.md](architecture/hooks-tool.md)                                 |
| Permission and event hooks                        | [architecture/hooks-permission-events.md](architecture/hooks-permission-events.md)       |
| Claude Code adapter (hub)                         | [architecture/claude-code.md](architecture/claude-code.md)                               |
| Claude Code gates                                 | [architecture/claude-code-gates.md](architecture/claude-code-gates.md)                   |
| Claude Code review capture                        | [architecture/claude-code-review-capture.md](architecture/claude-code-review-capture.md) |
| Claude Code plan approval binding                 | [architecture/claude-code-plan-approval.md](architecture/claude-code-plan-approval.md)   |
| Claude Code hook surfaces                         | [architecture/claude-code-hooks.md](architecture/claude-code-hooks.md)                   |
| Startup guards and open-path hard stops           | [architecture/startup-guards.md](architecture/startup-guards.md)                         |
| A task, end to end                                | [architecture/task-flow.md](architecture/task-flow.md)                                   |
| Persistence: journal and restart                  | [architecture/persistence.md](architecture/persistence.md)                               |
| The Claude Code journal family                    | [architecture/persistence-cc.md](architecture/persistence-cc.md)                         |
| Policy injection                                  | [architecture/policy-injection.md](architecture/policy-injection.md)                     |
| Policy injection on Claude Code                   | [architecture/policy-injection-cc.md](architecture/policy-injection-cc.md)               |
| The PIPELINE status tail                          | [architecture/policy-status-tail.md](architecture/policy-status-tail.md)                 |
| Security posture and limits                       | [architecture/security.md](architecture/security.md)                                     |
| Design invariants                                 | [architecture/invariants.md](architecture/invariants.md)                                 |
| Positioning: how turnstile fits the ecosystem     | [architecture/positioning.md](architecture/positioning.md)                               |

For day-to-day operation (worked session, waivers, install, configuration),
see [usage.md](usage.md).
