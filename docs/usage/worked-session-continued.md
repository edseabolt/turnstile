# A worked session, continued

[← docs/usage/worked-session.md](worked-session.md)

The second half of [the worked session](worked-session.md): the test gate
is green and the executor's chunks are cited; the reviewer ensemble,
the landing gate, and the opt-in features remain.

**Prompt continues: reviewer, twice.** The **reviewer** is gated on the
verified pass and capped at `maxReviewerRounds` (default 2) dispatches per
task. Under the default `reviewEnsemble:enforce`, a reviewer APPROVE does
not credit the landing gate until `reviewEnsembleSize` (default 2) unwaived
reviewer dispatches are counted; the orchestrator dispatches the reviewer a
second time (unwaived), and only then does the approval carry.

A reviewer running on a waived dispatch never counts toward the ensemble:
a fully waived review leaves the landing gate red regardless of the verdict.

**Landing.** With a credited reviewer approval held, the landing gate
releases `git push` and it goes through. A push without approval is
refused (`"reason":"no-landing-approval"`) and a repeat attempt arms the
one-shot ask latch and forces the interactive human permission ask in BOTH
`escalation` modes (the block-throw is only the no-human fallback); the
gate also releases on your explicit `PLAN APPROVED:` prompt marker or an
earned reviewer verdict.

Commit subjects are linted as conventional
commits (`gitGates.commitMessages: true`, the default): `git commit -m` must
match `<type>(<scope>)?: <subject>`: type one of
`feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert`, an optional
`(scope)`, a separator followed by a space (`: `, `! `, or `!: `), a subject of
1–72 characters, and at most
one body line. An invalid subject blocks the commit, and the block message
names exactly what was wrong; after `gitGates.commitRetryThreshold` (default 3)
failed attempts within `gitGates.commitRetryWindowMs` (default 60000 ms) in the
same session, the block also carries a full canonical example.

Gates are always
enforced; there is
no audit-only mode. The opt-outs are per-feature: `gitGates.landingGate:
false` disables the landing gate, `gitGates.commitMessages: false`
disables commit lint, and `TURNSTILE OFF:` suspends everything for the
session (config is read once at setup).

**Prompt 2: a new task.** Your next prompt resets the session's gate state
(a restart-restored flag survives exactly the resume prompt, then reverts;
`replayGrace`). Earned state from issue #42 does not leak into the next
task; the pipeline starts over. Exception: continuation carry (default on)
carries earned flags across a prompt whose worktree/branch fingerprint is
unchanged (gate-scoped, earned state only, never an unearned approval).

An
interrupted review is recovered the same way: after a plan-bound task's test
gate went green, the next prompt re-admitted in the same worktree/branch
carries the green gate, the dispatch count, and the plan approval, so an
aborted reviewer can be re-dispatched without re-running the test-runner,
provided a reviewer dispatch was already counted (or a round waived) and no
approval was credited yet. The recovered scope then persists like any live
plan-bound green task, bounded by the ensemble cap and the landing gate.
Set
`continuationCarry: false` to restore a clean cycle every prompt.

### Dormant until engaged

By default turnstile sleeps. It arms when your prompt provides a plan (a
`PLAN APPROVED:` marker or a plan-file reference) or asks to run the
planner/pipeline, and it sleeps again when the task completes, when you type
`TURNSTILE OFF:`, or when a new prompt starts without continuation credit.
Set `"alwaysEnforce": true` in `~/.config/opencode/turnstile.json` to
restore the legacy always-armed behavior.

While dormant, the reactive gates (dispatch guards, hands-on and bash-write
ladders, landing gate, commit lint, read horizon) do not block; only the
user-configured denylists (`toolPolicy.bashDeny` / `toolPolicy.pathDeny`)
and the audit telemetry keep running, and a strong implementation-intent
prompt surfaces the existing one-time advisory nudge. Every engagement
transition journals a `type:"engagement"` row, and a restart restores the
last journaled value.

### User plan review (opt-in)

The canonical semantics live in [features.md](features.md). In this
session's terms: set `"planUserReview": true` in
`~/.config/opencode/turnstile.json` to insert
a human checkpoint between the planner and the plan-reviewer: after the
planner dispatch is admitted, the plan-reviewer dispatch is blocked with a
`BLOCKED by turnstile:` message naming the pending plan, and you resolve
the pause from your own prompt: `PLAN REVIEWED:` accepts the plan as
recorded in the plan store (to change the plan, send revisions back
through the planner; a re-recorded draft supersedes the old rows and
invalidates the approval, and the re-armed pause makes the plan-reviewer
review the new draft before executor work resumes), `PLAN REJECTED:`
rejects it (the task scope is retired with no counted plan-reviewer
dispatch; a new planner dispatch re-arms the pause).

A pause armed by an earlier planner dispatch stays armed until you accept or
reject, even if you switch to a plan you wrote yourself (`PLAN APPROVED:`);
the pending accept/reject literal is still required before the next
plan-reviewer dispatch.
The literals work only in your own prompt, waivers do not bypass the pause,
and the pending state survives both a restart (journal replay) and the next
prompt's task-scope boundary. `planReviewAcceptMarker` /
`planReviewRejectMarker` rename the literals (defaults `PLAN REVIEWED:` /
`PLAN REJECTED:`).

### Requirements phase (opt-in)

The canonical semantics live in [features.md](features.md). In this
session's terms: set `"requirementsPhase": true` in
`~/.config/opencode/turnstile.json` to
insert an optional, ungated requirements leg before the planner for
non-trivial tasks: the orchestrator first dispatches the `requirements`
subagent with your request verbatim, and it returns a spec: objective,
explicit and implied requirements, constraints, non-goals, numbered
acceptance criteria `AC-1…AC-n`, and Open Questions each marked **blocking**
or **non-blocking**. If any Open Question remains, the orchestrator presents
them to you and stops; your written answers are folded into the spec (an
"use your judgment" answer is recorded as an explicit delegation with its
scope), and only then is the planner dispatched, with the finalized spec
passed verbatim at the top of its dispatch prompt.

If you need the spec as
a file, name a path under `.opencode/requirements/` in the dispatch prompt;
the requirements agent writes it there and still returns it verbatim.
Trivial tasks (small
fixes, renames, doc/config changes) skip the leg.

The phase is soft: it emits no marker and no gate. The only enforcement
surface is a loop cap, `maxRequirementsRounds` (default 2) dispatches per
task inside the total dispatch budget with waived dispatches exempt; if the
spec keeps coming back without converging, the orchestrator escalates to you.
`agents.requirements` renames the agent (default `requirements`).
