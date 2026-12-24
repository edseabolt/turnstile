# Turnstile: Usage

Day-to-day operation of the turnstile plugin: a worked session from planner
to landing, the opt-in features, waivers and approvals, installing and
maintaining the plugin on both hosts, the CLI over the journal, and the
configuration reference.

Parent: docs/index.md · Children: markers, install-opencode, install-opencode-clone, install-opencode-agents, install-opencode-skills, install-claude-code, cli, features, configuration, configuration-reference, waivers, approvals-escalation, worked-session, worked-session-continued, field-tested, differential-characterization, sandboxed-e2e, sandboxed-e2e-real · Siblings: architecture, journal

turnstile docs › usage

Turnstile is an OpenCode v2 promise-plugin
(`{ tool.hook, session.hook, permission.hook, event.subscribe }`): the
orchestrator policy is injected at runtime by the plugin, and nothing is
written to any instructions file. For how the plugin works inside (hook
surface, gate state machine, policy injection), see
[`architecture.md`](architecture.md); the module map lives in
[`modules.md`](modules.md) and the journal catalog in
[`journal.md`](journal.md).

## Contents

| Section                                                   | File                                                                             |
| --------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Markers (canonical examples)                              | [usage/markers.md](usage/markers.md)                                             |
| A worked session                                          | [usage/worked-session.md](usage/worked-session.md)                               |
| A worked session, continued (review, landing, follow-ons) | [usage/worked-session-continued.md](usage/worked-session-continued.md)           |
| Opt-in features                                           | [usage/features.md](usage/features.md)                                           |
| Waivers                                                   | [usage/waivers.md](usage/waivers.md)                                             |
| Plan approvals and escalation                             | [usage/approvals-escalation.md](usage/approvals-escalation.md)                   |
| Installing on OpenCode                                    | [usage/install-opencode.md](usage/install-opencode.md)                           |
| Developing from a clone                                   | [usage/install-opencode-clone.md](usage/install-opencode-clone.md)               |
| The pipeline agents (models, customization)               | [usage/install-opencode-agents.md](usage/install-opencode-agents.md)             |
| Vendored skills                                           | [usage/install-opencode-skills.md](usage/install-opencode-skills.md)             |
| Installing on Claude Code                                 | [usage/install-claude-code.md](usage/install-claude-code.md)                     |
| The CLI (all subcommands, JSON envelope)                  | [usage/cli.md](usage/cli.md)                                                     |
| CLI reference (per-command detail)                        | [usage/cli-reference.md](usage/cli-reference.md)                                 |
| Configuration                                             | [usage/configuration.md](usage/configuration.md)                                 |
| Configuration reference (full key table)                  | [usage/configuration-reference.md](usage/configuration-reference.md)             |
| Field-tested on itself                                    | [usage/field-tested.md](usage/field-tested.md)                                   |
| Differential characterization harness (worked example)    | [usage/differential-characterization.md](usage/differential-characterization.md) |
| Sandboxed e2e suite                                       | [usage/sandboxed-e2e.md](usage/sandboxed-e2e.md)                                 |
| Sandboxed e2e: the real tier                              | [usage/sandboxed-e2e-real.md](usage/sandboxed-e2e-real.md)                       |

## Marker examples

The canonical marker examples live in
[usage/markers.md](usage/markers.md); every other doc on this hub carries
template-style `<n>` forms only.

## Proactive plan-review ask

The `planReviewAsk` semantics are documented once, in
[usage/features.md](usage/features.md) (canonical home; the README section
summarizes it).
