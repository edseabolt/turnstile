# Waivers

Turnstile reads a waiver only from the user's OWN prompt: the plugin
observes it at prompt admission, never from an agent's dispatch prompt. A
marker inside an agent-composed prompt must never unlock a gate, so the
channel is checked, not the text.

Parent: docs/usage.md · Children: none · Siblings: markers, install-opencode, install-opencode-clone, install-opencode-agents, install-opencode-skills, install-claude-code, cli, cli-reference, features, configuration, configuration-reference, approvals-escalation, worked-session, worked-session-continued, field-tested, differential-characterization, sandboxed-e2e, sandboxed-e2e-real

turnstile docs › usage › waivers

### Observe mode

`observeSessions: N` runs the first N admitted parent sessions as an
adoption period: every gate keeps computing and journaling exactly as
before, but the deliberate `BLOCKED by turnstile:` throw is suppressed:
the decision is journaled as a `would-block` entry and the call proceeds,
metered like an admitted dispatch. When the next session admits past the
boundary, the period completes and enforcement switches on; the first
string-output delivery after it carries a once-per-load `[turnstile]
observe:` block reporting the would-have-blocked counts, and that
surfacing is journaled so a restart never re-fires it.

The default
`observeSessions: 0` enforces from the first session, byte-identical to
the pre-observe behavior. Fail-toward-enforce: if the observe phase read
itself fails, the error is journaled and the block proceeds. The
summary's counts are read at injection time, so sessions admitted between
period completion and the first delivery shift the reported totals
slightly (cosmetic drift, accepted). A boot that replays a completed
period whose summary never surfaced re-arms the block even if the current
config has since been disarmed (`observeSessions: 0`); at most one block
per load, accepted behavior.

### Prompt-channel waiver

Put the literal marker `USER WAIVER:` in the text of your prompt to waive a
gate. Your words may name configured agent stages to scope the waiver: the
grammar is literal configured stage names (any of the `config.agents` values:
`planner`, `plan-reviewer`, `executor`, `test-runner`, `reviewer`,
`debugger`, `requirements`), matched case-insensitively. The plan gate is covered by either its plan-reviewer or
executor stage name; a name with no guarded gate (e.g. `debugger`) names
nothing the waiver covers; the block message self-explains at runtime.

Two lifecycles:

- An **unscoped** waiver covers every gate, but the reviewer gate consumes
  it on the first dispatch it unlocks.
- A **scoped** waiver stays live until that stage's waiver allowance is
  spent (for the reviewer gate, max 2 waiver-unblocked dispatches, metered
  separately from the ordinary dispatch caps in the `reviewWaiverRounds`
  gate-state counter, capped by `maxReviewerRounds`).

A new user prompt drops the waiver; a blocked dispatch reports whether a
waiver is out of scope or consumed.

A waiver-admitted reviewer dispatch never counts toward the reviewer
ensemble: under `reviewEnsemble: enforce` a fully waived review leaves
the landing gate red, because the waived verdict itself never credits
it. The landing gate is waiver-releasable, but only by you: a
`USER WAIVER:` in your prompt whose scope covers the effective reviewer
set (unscoped, or naming a configured reviewer) releases `git push` and
journals the release as a waiver exemption. An executor- or
planner-scoped waiver does not reach the landing gate; there the push
falls through to the normal ladder: the credited reviewer verdict, your
`PLAN APPROVED:` marker, your permission reply under
`escalation: "ask"`, or the empty-diff exemption.

Only the reviewer stage meters waiver exemptions; a waiver covering another
stage exempts that leg's loop cap and the total dispatch budget without
counting: by design, a planner-scoped waiver permits an unbounded planner
loop within the task; the bound is the user's own prompt.

### How the plugin sees your prompt

Capture happens at prompt admission on whichever host channel carries it:
the `session` prompt hook, or the correlated `session.inbox.enqueued`
admission (same message id, same marker, same journal shapes). A prompt
delivered on neither channel is journaled as one distinguishing error rather
than failing silently.

Human plan approvals, the permission-prompt escalation ladders, and stale
approvals live in
[approvals-escalation](approvals-escalation.md).
