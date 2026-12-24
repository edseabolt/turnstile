# Tool hooks

The `tool.hook` surfaces: the `execute.before` guard chain that gates
dispatches, reads, and shell calls, and the `execute.after` observation
pass that never blocks.

Parent: docs/architecture/hooks.md · Children: none · Siblings: gates, gates-lifecycle, gates-dispatch, gates-tool, gates-modes, gates-review-credit, gates-opt-ins, hooks-session, hooks-permission-events, claude-code, claude-code-gates, claude-code-review-capture, claude-code-plan-approval, claude-code-hooks, startup-guards, task-flow, persistence, persistence-cc, policy-injection, policy-injection-cc, policy-status-tail, security, invariants, positioning

turnstile docs › architecture › hooks-tool

## `execute.before` (all gating lives here)

- `task`/`subagent`: dispatch budget (16 total), per-leg caps
  (planner 3 / plan-reviewer 3 / test-runner 4 / requirements 2, the last
  consulted only while `requirementsPhase` is on), plan-approval gate,
  decomposition gate, reviewer gate (green tests + round cap 2), one-shot
  grants; a waiver-covered dispatch additionally journals one `prov:waiver`
  decision-ledger row at its gate site ([persistence](persistence.md)); the counters advance at guard
  exit, only for admitted dispatches. The gate semantics live in
  [gates-dispatch](gates-dispatch.md).
- `read`: parent-keyed read horizon (warn at 8 whole-file reads, once per
  task; block at 15; [gates-dispatch](gates-dispatch.md#read-horizon)).
- `bash`/`shell`, evaluated in order: bash denylist, then commit-message
  lint, then hands-on bash telemetry + write-shaped bash gate, then the
  landing gate. The gate semantics (the hands-on ladder and its
  exemptions, the plan-impact advisory, the landing gate with the
  empty-diff exemption and the evidence-freshness arm) live in
  [gates-tool](gates-tool.md). Chain facts this card owns: the
  empty-diff exemption defaults on (ref-equality with upstream; force
  pushes always gate; `false` opts out); a registered pipeline child's
  own file-writing bash is the executor's own work and never gates
  (keyed off the event's agent name with the child-to-parent edge +
  emitter fallback behind it, `resolveChildStatus`, fail-closed on an
  unresolved agent, after the telemetry row is journaled).
- `write`/`edit`: a guard chain, evaluated in order. Tool-class matching
  goes through the `tool-normalize.ts` predicates, so host-side renames
  route to the same chain: OpenCode v2.4.4 delivers file edits as
  `tool: "patch"` (formerly `apply_patch`) with an apply-patch
  `patchText` body; the target paths are parsed from the
  `*** Add/Update/Delete File:` headers (plus the `*** Move to:` rename
  target) and the added `+` lines become the secret-scan payload, and
  the per-target guards fan out over every path in a multi-file patch
  while the hands-on ladder runs once. The chain steps (denylist first,
  scratch exemption, child exemption, plan-impact advisory) and their
  gate semantics live in [gates-tool](gates-tool.md).

The deliberate blocks above (bash denylist, commit lint, landing gate,
including its evidence-freshness arm) all
rethrow through the same `guardedToolBefore` choke point in `setup.ts`,
which is also where a session's gate suspension takes them: while
suspended, the BlockError is journaled (`type:"suspended"`,
`event:"would-block"`) and the tool call proceeds
([gates-modes](gates-modes.md#gate-suspension-overlay)).

## `execute.after` (observation only, never blocks)

First surfaces any
config-validation warnings once per load (a `[turnstile] config:` block
prepended to the first string-output result, journaled `type:"config"`), then
surfaces pending near-miss marker diagnostics once per prompt batch (a
`[turnstile] marker:` block prepended to the first string-output result of a
parent with a parked hit, journaled `type:"marker"` / `surfaced`), then
runs the tool-kind loop guard for every non-task tool under
`loopGuard.enabled` (the (threshold+1)-th identical call, same tool plus a
hash of the arguments and counted per calling session, has its result rewritten
into a synthetic `[turnstile] loop suspended:` failure with a
`turnstile:"loop-suspended"` metadata stamp and journals `loop-suspended` +
`blocked` (reason `tool-loop-suspended`, kind `tool`); fail-open, an internal
error journals `type:"error"` and the real result stands). The loop guard's
thresholds and recovery live in
[gates-modes](gates-modes.md#loop-guard-loop-suspensions).

Every tool event
also feeds the write/edit-surface liveness self-check (`surface-selfcheck.ts`):
a session that crosses 25 tool events with zero write/edit-class events
journals one `write-edit-surface-silent` compat row, and an unrecognized tool
name whose input carries file-ish keys (`path`/`filePath`/`patchText`/
`content`/`newString`) journals `unknown-write-like-tool` once per name:
both telemetry only, the loud signal that a host-side tool rename has made
the write/edit surface unreachable.

It then
parses markers out of task deliveries, attributes plan verdicts, credits reviewer
approval (ensemble-gated); both on the delivery's agent, resolved through the
child-to-parent edge + host session record when the dispatch input names none;
appends the per-delivery `PIPELINE:` status tail
(skipped when the delivery's agent is not a pipeline stage), prepends the
orchestrator policy head once per task (the first pipeline delivery reads
head+tail, later deliveries tail-only),
corrects the read counter charge down when a read produced no string output
(`execute.before` charged it on the guard).

Finally it promotes an `unverifiedPass`
when a correlated exit-0 test execution appears (the same correlation
re-checks when a child-to-parent edge resolves late (a background dispatch, via
`session.created` or `session.get`) and again at reviewer-dispatch time,
bounded to the parent's current task window (stamped at prompt admission)).
