# Gate tool guards

The gates that interpose on tool calls: pushes, file writes, shell
commands, and the content those payloads carry.

Parent: docs/architecture/gates.md · Children: none · Siblings: gates-lifecycle, gates-dispatch, gates-modes, gates-review-credit, gates-opt-ins, hooks, hooks-session, hooks-tool, hooks-permission-events, claude-code, claude-code-gates, claude-code-review-capture, claude-code-plan-approval, claude-code-hooks, startup-guards, task-flow, persistence, persistence-cc, policy-injection, policy-injection-cc, policy-status-tail, security, invariants, positioning

turnstile docs › architecture › gates-tool

## Landing gate and evidence freshness

`guardLanding` blocks `git push` while the parent lacks
`hasReviewApprove`. A repeat attempt (or a credited first attempt)
journals the permission ask and arms the latch in BOTH `escalation`
modes (a within-TTL dedupe hit takes the block path, the no-human
fallback). A live user waiver whose scope covers the effective reviewer
set (or unscoped) releases the push before the empty-diff probe and
journals the `tool` row with `exempt:"waiver"`, so an out-of-scope or
consumed waiver still falls through to the ladder. The landing permission
arm (`evaluateLandingArm`) is inert under the same coverage, mirroring
the hands-on arm.

Escapes: a reviewer `VERDICT: APPROVE`, a `PLAN APPROVED:` prompt,
permission `always` or a `once` grant, a user waiver covering the
effective reviewer set (unscoped covers every stage), and a provable
empty diff (`emptyDiffExempt`). With `evidenceFreshGate` on (default), an
approved release is additionally withheld while the evidence bundle is
stale: a journaled `gate`/`plan`/`verdict` row exists after the last
`event:"emit"` row. The `evidence-stale` block names the re-emit command
and never increments `landingBlocks` or arms the ask. The pending
`once`-grant release (`consumeLandingGrant` early return in
`src/hooks/bash-write-guard.ts`) sits before `guardLanding` entirely, so
it is not freshness-gated either.

## Hands-on and bash-write ladder

`guardHandsOn` blocks parent-session and non-pipeline-subagent
`write`/`edit`. It is always on. A registered pipeline child never gates:
a configured pipeline agent name on the event exempts, with the
child-to-parent edge + emitter fallback behind it via
`resolveChildStatus`, fail-closed on an unresolved agent. Plan approval
does not release it.

`guardBashWrite` (`toolPolicy.bashWriteGate`, default true) extends the
ladder to confident file-writing bash commands (`cat > f`, `echo x >> f`,
`tee f`, `sed -i`/`--in-place`, `cp`/`mv`/`dd`/`truncate`/`touch`).
Output capture (`> /dev/null`, `npm test > log`), `2>&1`,
heredoc-bearing commands (`cat <<EOF`: body lines are stdin data, so the
command is observed, never gated), `tee /dev/null`/fd-dup operands, and
`dd of=/dev/...` never gate. Every write-shaped command journals
`handsOn` telemetry via `observeBashWrite`. A repeat attempt journals the
permission ask and arms the latch in BOTH `escalation` modes (a
within-TTL dedupe hit takes the block path, the no-human fallback).

Escapes: `handsOnRelease` (permission `always`),
`pendingOnceGrant.handsOn`, a `userWaiver` covering `executor` (unscoped
covers every stage).

## Plan-impact advisory

While a plan is bound and the session is engaged, gate-tier work
overlapping the plan's scope is allowed with an advisory instead of the
block:

- Bash arm (containment matching on the command text): while a plan is
  bound, a gate-tier write command is first classified against the plan's
  scope by the plan-impact advisory; an overlapping command is allowed
  with a journaled `plan-impact` row instead of the block, and
  `planImpactStrict: true` delegates structural overlap back into the
  ladder (the block restores).
- Write/edit arm (equality matching on the path; the plan file itself is
  always structural): the advisory runs after the once-grant consume. An
  overlapping target is allowed with a journaled `plan-impact` row and a
  one-shot advisory prepended to the next delivery instead of the block.
  `planImpactStrict: true` restores the block for structural overlap
  only. An equality target outside the project dir classifies
  `uninspectable` and falls through to the hands-on ladder with no
  journal row.

With no plan bound the hands-on ladder is unchanged.

## Tool policy

`guardBash` / `guardCommitMessage` / `guardPath` enforce the
user-configured denylists: denied git operations (worktree, branch
switch, merge, `gh pr`) and non-conforming commit subjects. The
denylists default empty: configuring a rule is what turns it on.
`TURNSTILE OFF:` suspends session-wide.

## CI/CD protected class

`guardCicdPath` / `guardCicdBashWrite` enforce the built-in CI/CD
configuration protected class (`toolPolicy.cicdGuard`, default true):
parent `write`/`edit` targets and write-shaped bash redirect/`tee`
targets (via `collectBashWriteTargets`) matching `cicdPaths` ⊕
`cicdExtraPaths`: `.github/workflows/`, `.github/CODEOWNERS`,
`.gitlab-ci.yml`, `.circleci/`, `.drone.yml`, `Jenkinsfile`,
`azure-pipelines.yml`, `.travis.yml` by default. The class enforces
regardless of arming (like the denylists) and after the child/scratch
exemptions, so a registered child session's planned edits are never
blocked (any edge-registered subagent, mirroring the hands-on exemption).
A match journals `{type:"blocked", reason:"cicd-guard", rule:<index>,
list:<source list>}` and throws. Heredoc body lines are never targets
(the bash arm skips the simples marked as body lines, while the heredoc
operator-carrying simple keeps its redirect/`tee` targets collectable, so
`cat > f <<EOF` into a protected path blocks). Reads (`cat
.github/workflows/ci.yml`) and `/dev`/output-capture targets never match.
`cp`/`mv`/`sed -i`/`touch`/`dd` destinations are not extracted (they
still hit the hands-on ladder for parents).

Escapes: `toolPolicy.cicdAllow` (checked before the class; anchor a
pattern on the repo's directory name to scope a global-config exemption
to one repository); `cicdGuard: false`. A `pathDeny` match still blocks
(deny wins).

## Secret write guard

`guardSecretWrite` blocks or advises on a write/edit/bash payload whose
content matches a secret pattern (the compiled built-ins plus
`secrets.patterns` extras, from `src/util/secret-patterns.ts`). The
write/edit arm scans `input.content` ?? `input.newString` (new content
only; `oldString` is already on disk) before the child/scratch
exemptions, so a pipeline child's write is covered too. The bash arm
scans the full command text (heredoc bodies ride inside it). The
tool-call payload only is scanned, never a file read.

`secrets.writeGuard: "advise"` (default) journals
`{type:"tool", secretWrite:true, pattern:<index>}` and stashes one
advisory nudge for the next delivery. `enforce` journals
`{type:"blocked", reason:"secret-write"}` and throws. `off` disables.
With `secrets.entropy` on, a no-match write carrying a high-entropy
literal journals an advisory-only `entropy:true` row that never blocks.

Escapes: `secrets.writeGuard: "off"`; `TURNSTILE OFF:` suspends
session-wide.
