# Design invariants

The standing rules every enforcement surface obeys, and the contract facts
that hold across both harnesses.

Parent: docs/architecture.md · Children: none · Siblings: gates, gates-lifecycle, gates-dispatch, gates-tool, gates-modes, gates-review-credit, gates-opt-ins, hooks, hooks-session, hooks-tool, hooks-permission-events, claude-code, claude-code-gates, claude-code-review-capture, claude-code-plan-approval, claude-code-hooks, startup-guards, task-flow, persistence, persistence-cc, policy-injection, policy-injection-cc, policy-status-tail, security, positioning

turnstile docs › architecture › invariants

- **Fail-open vs BLOCKED.** Enforcement is fail-open: every hook body journals
  internal errors and proceeds, and the plugin always loads. Two bounded
  exceptions fail closed at session startup, before the journaler exists: the
  migration guard (legacy manifest journals beside an absent or empty
  database) and the writability probe (a database that cannot take writes)
  throw out of setup with messages naming the fix; both honor
  `TURNSTILE_SKIP_STARTUP_GUARDS=1` (`src/journal/startup-guards.ts`). Only `BlockError`
  reaches the host, and only from deliberate gate decisions, which throw
  `BLOCKED by turnstile:`. One enforcement input nuances the direction: the
  landing gate's evidence-freshness check reads the journal through a
  fail-open port, so a read failure degrades to "no emit rows found", which
  keeps the dirty flag standing and blocks the push (fail-toward-strict,
  the same direction as the landing ladder's host-reject path). A
  degraded-write window leans the same way: a state-change row the journaler
  drops still stamps the flag, and the stamp self-heals on the next emit.
  In that window the emit row itself cannot land and the flag cannot
  clear; the fresh-skip run signals the drop with exit 1, and the block
  text routes the escape through the human: the agent reports
  the block and stops, and the user may set
  `gitGates.evidenceFreshGate: false`.
- **Parent-keyed state.** Reads, round counts, and gate flags count against
  the parent, resolved asynchronously via `childToParent`; unresolved edges
  journal a fallback signal rather than mis-keying.
- **Provenance-scoped, stage-aware waivers.** `USER WAIVER:` / `PLAN APPROVED:`
  are honored only from the user's own prompt (hook or inbox stream, deduped
  by message id); agent-composed dispatch prompts containing those literals
  are inert. Waiver scope is literal configured stage names, not intent
  parsing: the configured agent names named in the waiver text scope it to
  those stages' gates (the plan gate is covered by either the plan-reviewer
  or executor name).

  An unscoped waiver covers every gate, but the reviewer
  gate consumes it on the first dispatch it unlocks; a scoped waiver stays
  live until that stage's waiver allowance is spent, metered separately
  from the ordinary dispatch caps. The family rides the same one-prompt
  replay grace (a restart resume or a `continuationCarry` re-admission) and
  is otherwise dropped on a new prompt.

  The landing gate rides the same waiver coverage decision as the reviewer
  gate: a live waiver covering the effective reviewer set (unscoped, or
  naming a configured reviewer) releases `git push` before the empty-diff
  probe and journals the `tool` row with `exempt:"waiver"`; the landing
  permission arm is inert under the same coverage. An out-of-scope or
  consumed waiver falls through to the ladder. Waiver and empty-diff
  releases sit below the approval branch, so neither is freshness-gated:
  a human decision and a provable no-op outrank evidence staleness. Human
  origination is preserved either way: a waiver exists only in the user's
  own prompt, so code lands only on a human signal (waiver, plan approval,
  permission reply) or a credited reviewer verdict.

- **Latest-wins markers.** A `GATE: FAIL` un-greens an earlier PASS, within
  and across texts; dedup is per parent with first-sight provenance;
  cross-child duplicate observations are suppressed (counted, not silently
  dropped).
- **Fail-toward-strict on stale evidence.** Stale approvals are invalidated
  rather than trusted: a bound approval goes stale when its own plan is
  edited (`plan-edited`) or removed (`plan-missing`); an unbound approval
  goes stale on any plan-store content-signature change
  (`signature-mismatch`). Restart grace survives exactly one prompt
  (`replayGrace`).
- **Marker drift is mechanically checked.** The marker regexes in
  `src/markers/markers.ts`, the examples in `README.md`, the `docs/usage.md` index,
  and `agents/*.md`, the policy prose in `src/policy/policy.ts`, and
  `scripts/evidence.mjs`'s MARKER_OK copy are validated together by
  `scripts/check-markers.mjs` (wired into `npm run ci`), including negative
  probes that reject near-miss marker text.

## Contract facts

- **Zero runtime dependencies.** The package ships with none;
  devDependencies are tooling only.
- **Docs authority.** `docs/architecture.md` (with the section files under
  `docs/architecture/`) is the authoritative reference for enforced
  contracts; the doc comment atop `opencode/turnstile.ts` summarizes it.
- **Host API shape.** The host API is the OpenCode v2 promise-plugin shape
  (`{ tool.hook, session.hook, permission.hook, event.subscribe }`, with the
  permission hook registered when the host exposes it).
- **Host compatibility is checked at setup** against the shipped range
  (`HOST_COMPAT` in `src/hooks/host-compat.ts`); an incompatible host
  toasts the upgrade instruction and registers no hooks (a full no-op,
  which is fail-open).
