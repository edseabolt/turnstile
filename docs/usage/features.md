# Turnstile: Opt-in features

Four features extend the default pipeline, each off by default and each
turned on with one config key: a human plan-review checkpoint, a proactive
permission ask after plan approval, an optional requirements leg before the
planner, and session suspend/resume.

Parent: docs/usage.md · Children: none · Siblings: markers, cli, waivers

turnstile docs › usage › features

## User plan review (`planUserReview`, default `false`)

Set `"planUserReview": true` in `~/.config/opencode/turnstile.json` to
insert a human checkpoint between the planner and the plan-reviewer: after
the planner dispatch is admitted, the plan-reviewer dispatch is blocked
with a `BLOCKED by turnstile:` message naming the pending plan, and you
resolve the pause from your own prompt. `PLAN REVIEWED:` accepts the plan
as recorded in the plan store (to change the plan, send revisions back
through the planner; a re-recorded draft supersedes the old rows and
invalidates the approval, and the re-armed pause makes the plan-reviewer
review the new draft before executor work resumes). `PLAN REJECTED:`
rejects it: the task scope is retired with no counted plan-reviewer
dispatch, and a new planner dispatch re-arms the pause.

A pause armed by an earlier planner dispatch stays armed until you accept
or reject, even if you switch to a plan you wrote yourself (`PLAN
APPROVED:`); the pending accept/reject literal is still required before the
next plan-reviewer dispatch. The literals work only in your own prompt,
waivers do not bypass the pause, and the pending state survives both a
restart (journal replay) and the next prompt's task-scope boundary.
`planReviewAcceptMarker` / `planReviewRejectMarker` rename the literals
(defaults `PLAN REVIEWED:` / `PLAN REJECTED:`).

## Proactive plan-review ask (`planReviewAsk`, default `false`)

With `planReviewAsk: true`, turnstile asks you directly after the
plan-reviewer approves: the next task dispatch raises a host permission ask
naming the plan file, before the first executor dispatch. Reply `always`
to approve the plan durably (the plan-store row flips `draft` to `spec`
with human provenance, the same record a `PLAN APPROVED:` prompt writes),
`once` to release exactly that dispatch, or `reject` to deny it.

The ask fires regardless of the plan gate's color, so the reply's meaning
depends on that color: on a green gate a `reject` is advisory only (the
dispatch proceeds, and the denial is journaled as a prov-denied row), while
on a red gate the gate stays red. The ask fires once per reviewer approval
and is in-memory: a restart between the approval and the dispatch skips it
(fail-open). The mode is OpenCode-host-only: the Claude Code adapter shares
the config key but implements no ask surface for it. Unlike
`planUserReview`, the pipeline is never paused waiting for you; the ask is
a prompt surface on top of the automated flow.

## Requirements phase (`requirementsPhase`, default `false`)

Set `"requirementsPhase": true` to insert an optional, ungated requirements
leg before the planner for non-trivial tasks: the orchestrator first
dispatches the `requirements` subagent with your request verbatim, and it
returns a spec: objective, explicit and implied requirements, constraints,
non-goals, numbered acceptance criteria `AC-1...AC-n`, and Open Questions
each marked **blocking** or **non-blocking**. If any Open Question remains,
the orchestrator presents them to you and stops; your written answers are
folded into the spec (an "use your judgment" answer is recorded as an
explicit delegation with its scope), and only then is the planner
dispatched, with the finalized spec passed verbatim at the top of its
dispatch prompt.

If you need the spec as a file, name a path under `.opencode/requirements/`
in the dispatch prompt; the requirements agent writes it there and still
returns it verbatim. Trivial tasks (small fixes, renames, doc or config
changes) skip the leg. The phase is soft: it emits no marker and no gate.
The only enforcement surface is a loop cap, `maxRequirementsRounds`
(default 2) dispatches per task inside the total dispatch budget with
waived dispatches exempt; if the spec keeps coming back without
converging, the orchestrator escalates to you. `agents.requirements`
renames the agent (default `requirements`).

## Suspend and resume (`TURNSTILE OFF:` / `TURNSTILE ON:`)

Two prompt markers pause enforcement for the whole session, read only from
your own prompt. `TURNSTILE OFF:` suspends blocking: would-be blocks are
journaled as `suspended` audit entries, but nothing throws and no ask is
forced; the suspension survives a restart. `TURNSTILE ON:` resumes
enforcement with fresh task state. When both markers appear in one prompt,
the later one wins.

Config: `suspendMarker` / `resumeMarker` rename the literals, and
`allowSuspend: false` disables both (the kill switch). Inspect the live
state with `opencode-turnstile status`: its `--json` `suspension` block
carries the resolved markers and file presence, the surface the
`turnstile-off` / `turnstile-on` skills read (see
[cli-reference.md](cli-reference.md)).
