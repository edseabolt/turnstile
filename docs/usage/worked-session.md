# A worked session

The annotated transcript of the pipeline running on a real task, with the
journal entries behind each step.

Parent: docs/usage.md · Children: worked-session-continued · Siblings: features, waivers, cli, configuration

turnstile docs › usage › worked-session

![turnstile, the enforced pipeline: requirements (optional) → planner → plan gate (VERDICT: APPROVE or human approval) → executor (cites chunk-N / AC-n) → test-runner → test gate (GATE: PASS) → reviewer ×2 → review gate (VERDICT: APPROVE ensemble) → landing gate → push](../images/hero.svg)

Assume a fresh task on a repo with the plugin installed
(`npx opencode-turnstile init`) and OpenCode restarted.

**Prompt 1: start from the planner.** You paste the issue and ask for the
pipeline explicitly, but even a plain "fix X" prompt routes through the
injected orchestrator policy:

```text
Work on issue #42 (flaky retry in the upload path). Start from the planner:
produce a plan with a decomposition, then run the pipeline through review.
```

What happens, mechanically:

- The prompt is admitted (`session.hook("prompt")` → `admitPrompt`): the
  session becomes a _parent_, prior gate state resets (a new prompt is a new
  task), no waiver/approval literals are found.
- The orchestrator dispatches the **planner** (loop cap: 3 per task). The
  planner writes a plan with numbered `AC-n` / `chunk-N` entries under
  `## Decomposition` into the journal database's plan store.
- The planner's delivery comes back with the status tail:

```text
PIPELINE: planner=done plan=PENDING tests=RED reviewer=0/2
next=plan-reviewer: dispatch the next agent in this same turn
```

- Journal entries: a `dispatch` entry for the planner, a `policy` entry
  recording the injected orchestrator policy head (`injected:true`).

**Prompt continues in the same turn: plan-reviewer.** The orchestrator
dispatches the **plan-reviewer**. Two outcomes:

- `VERDICT: APPROVE crit=…`: the approval flips `hasPlanVerdict`, journaled
  as a `verdict` entry, and the executor gate goes green.
- `VERDICT: BLOCK crit=…`: the orchestrator sends the plan back to the
  planner for revision; the newest dispatched plan-reviewer round wins when
  the revised plan is re-reviewed. Nothing is dead-ended; you just watch it
  iterate (or stop it with a plain prompt).

The delivery tail now reads:

```text
PIPELINE: plan-reviewer=done plan=APPROVED tests=RED reviewer=0/2
next=executor: dispatch the next agent in this same turn
```

**Prompt continues: executor.** The **executor** dispatch is allowed only
because the plan gate is green. Two gates bind it:

- _Decomposition gate_: the executor's result must cite `chunk-N` / `AC-n`
  entries from the plan's `## Decomposition` block; implementation traces
  to the plan. A result that cites nothing is journaled as a violation.
- The executor is temperature-clamped ≤ 0.2 (as are test-runner and
  debugger).

Had the plan not been approved, the dispatch would have failed before the
subagent session was created:

```text
BLOCKED by turnstile: no plan approval for "<plan path>". Dispatch the
plan-reviewer subagent first; proceed with executor only after the
plan-reviewer's first line is `VERDICT: APPROVE crit=<n> high=<n> med=<n>
low=<n>`, or obtain an explicit user waiver (a user prompt this task must
contain the literal marker 'USER WAIVER:' followed by the user's words).
```

With no approval holding, the first executor attempt escalates:
under the default `escalation: "block"` it blocks outright, while
`escalation: "ask"` raises it to you as an interactive permission ask naming
the plan file and its head (`always` = approved for the task, `once` = one
dispatch, `reject` = gate stays red).

**Prompt continues: test-runner.** The **test-runner** runs the suite and
emits its marker as the first line of its output:

```text
GATE: PASS tests=<n> passed=<n> failed=<n>
```

The marker may be wrapped in markdown backticks (inline or inside a fenced
code block); the parser credits the backticked form identically. A marker
that is missing or malformed keeps the gate red.

Under the default `gateEvidence:enforce`, that marker only flips the gate
when a real exit-0 test execution exists in this task's bash/shell history
(matched against `evidencePattern`). A pass claimed without a run is held
as `unverifiedPass` and promoted the moment the execution is journaled,
including when a background child's edge resolves late. A `GATE: FAIL`
latest-wins: it un-greens an earlier PASS and sends the orchestrator back to
the executor.

**Diagnosing a red gate.** A `no-gate-pass` block despite a real green test
run usually means the marker was emitted by an agent turnstile does not
contract for gate markers, so the marker was journaled as `suppressed`
instead of flipping state. Check the journal database with
`opencode-turnstile log` for entries with
`type:"suppressed", kind:"gate"`: the `reason` field names the cause:
`emitter agent unresolved` (the emitting session's agent could not be
resolved) versus `agent not contracted for kind` (the agent is known but is
not the configured emitter for gate markers, e.g. a test runner named
`build` without `agents.testRunner` set). The fix is configuration, not
marker retry: set `agents.testRunner` (and the other `agents.*` names if
your pipeline uses custom names) as described in
[Installing on OpenCode](install-opencode-agents.md#customizing-the-pipeline-agents),
then re-run.

The session continues in
[the second half](worked-session-continued.md): the reviewer ensemble, the
landing gate, commit lint, and the follow-on prompts (continuation carry,
dormant-until-engaged, user plan review, the requirements phase).
