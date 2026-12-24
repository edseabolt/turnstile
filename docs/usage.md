# Turnstile: Usage

Day-to-day operation of the turnstile plugin: a worked session from planner
to landing, waivers and approvals in full, installing and maintaining the
plugin, the complete configuration reference, journals and retention, and
the `status` command (with the `log` timeline, the `ps` live pipeline view,
and the `review` bundle, the read-only CLI surfaces over the journal). Turnstile is an OpenCode v2 promise-plugin
(`{ tool.hook, session.hook, permission.hook, event.subscribe }`): the
orchestrator policy is injected at runtime by the plugin, and nothing is
written to any instructions file. For how the plugin works inside (hook
surface, gate state machine, policy injection), see
[`architecture.md`](architecture.md);
the module map lives in [`modules.md`](modules.md) and the journal catalog
in [`journal.md`](journal.md).

## Contents

| Section                                                | File                                                                             |
| ------------------------------------------------------ | -------------------------------------------------------------------------------- |
| A worked session                                       | [usage/worked-session.md](usage/worked-session.md)                               |
| Waivers and approvals                                  | [usage/waivers.md](usage/waivers.md)                                             |
| Installing on OpenCode                                 | [usage/install-opencode.md](usage/install-opencode.md)                           |
| Installing on Claude Code                              | [usage/install-claude-code.md](usage/install-claude-code.md)                     |
| Configuration                                          | [usage/configuration.md](usage/configuration.md)                                 |
| Files and journals                                     | [usage/files-and-journals.md](usage/files-and-journals.md)                       |
| Status                                                 | [usage/status.md](usage/status.md)                                               |
| Live pipeline view (`ps`)                              | [usage/status.md](usage/status.md)                                               |
| Review bundle (`review`)                               | [usage/status.md](usage/status.md)                                               |
| Aggregate rollups (`stats`)                            | [usage/status.md](usage/status.md)                                               |
| Field-tested on itself                                 | [usage/field-tested.md](usage/field-tested.md)                                   |
| Differential characterization harness (worked example) | [usage/differential-characterization.md](usage/differential-characterization.md) |
| Sandboxed e2e suite                                    | [usage/sandboxed-e2e.md](usage/sandboxed-e2e.md)                                 |

## Marker quick-reference

The canonical marker examples live in
[usage/markers.md](usage/markers.md).

## Proactive plan-review ask

With `planReviewAsk: true` (default `false`, OpenCode host only), you do
not need to watch for the reviewer's verdict: after a plan-reviewer
`VERDICT: APPROVE` bound to a plan, the next task dispatch raises a host
permission ask naming the plan file. Reply `always` to approve the plan
durably (the same human-provenance record a `PLAN APPROVED:` prompt
writes), `once` to release just that dispatch, or `reject` to keep the
plan gate red. The ask fires once per approval; a restart between the
approval and the dispatch skips it. See
[architecture/gates.md](architecture/gates.md) and the README's
[Proactive plan-review ask](../README.md#proactive-plan-review-ask-opt-in)
section.
