/**
 * @fileoverview Orchestrator-side turnstile policy, built from the resolved
 * config for runtime injection by the plugin (prepended into the parent
 * session's task/subagent result). This is the runtime source of truth, not a
 * file written to AGENTS.md at install: a fresh install can never lose
 * orchestrator policy because the plugin supplies it whenever it is loaded.
 * Per-agent instruction lines live in each `agents/<name>.md`. Marker wire
 * format is unchanged; the plugin parses markers from output text regardless
 * of which layer told the agent to emit them. Every GATE:/VERDICT: example
 * uses `<n>` placeholders so an echoed copy never parses into a real
 * gate/verdict: `parseMarkers` runs on any session text. The enforcement
 * numbers (loop caps, dispatch budget), the prompt markers, and the journal
 * paths are interpolated from config so the injected prose always matches the
 * mechanical enforcement.
 */

import type { IntentKind } from "../dispatch/intent.ts"
import type { TurnstileConfig } from "../util/types.ts"

/** The config slice the orchestrator policy text interpolates. */
export type PolicyConfig = Pick<
  TurnstileConfig,
  | "maxReviewerRounds"
  | "maxPlannerRounds"
  | "maxPlanReviewerRounds"
  | "maxTestRunnerRounds"
  | "maxTotalDispatches"
  | "waiverMarker"
  | "approvalMarker"
  | "planUserReview"
  | "planReviewAsk"
  | "requirementsPhase"
  | "maxRequirementsRounds"
  | "planReviewAcceptMarker"
  | "planReviewRejectMarker"
  | "questionCancelMarker"
  | "home"
  | "reviewEnsembleDiversity"
>

/**
 * Opening paragraph: provenance of the injected policy (runtime, not a file
 * on disk) and the unchanged marker wire format.
 * @returns The opening paragraph text.
 */
function openingSection(): string {
  return `Orchestrator policy is injected by the turnstile plugin (this runtime policy, not a file on disk): a fresh install can never lose it, because the plugin supplies it whenever it is loaded. Per-agent instruction lines live in each agents/<name>.md. Marker wire format is unchanged; the plugin parses markers from output text no matter which layer told the agent to emit them.`
}

/**
 * Pipeline order line: the stage order the continuation imperative dispatches
 * through. With `requirementsPhase` on, the optional pre-planner requirements
 * leg is named with its trivial-task skip criterion; the default line stays
 * byte-identical to the historical fixed string.
 * @param c The resolved config slice (the phase switch).
 * @returns The pipeline order line.
 */
function pipelineOrderSection(c: PolicyConfig): string {
  return c.requirementsPhase
    ? `Pipeline order: requirements → planner → plan-reviewer → executor → test-runner → reviewer (the requirements leg runs only for non-trivial tasks; trivial ones, such as small fixes, renames, and doc/config changes, skip it).`
    : `Pipeline order: planner → plan-reviewer → executor → test-runner → reviewer.`
}

/**
 * Continuation imperative line: dispatch the next pipeline stage in the same
 * turn, treat a user's named dispatch list as a subset of the pipeline, end
 * at reviewer approval plus the landing gate, and obey the PIPELINE: status
 * line.
 * @returns The continuation imperative line.
 */
function continuationSection(): string {
  return `Continuation (imperative): whenever a child result arrives and the task has no reviewer APPROVE yet, dispatch the next agent in the order above in the same turn; the user's named dispatch list is a subset of the pipeline, not a replacement for it: follow the full order; the task ends at reviewer approval plus the landing gate, not at implementation completion; obey the PIPELINE: status line appended to each pipeline task result.`
}

/**
 * Waivers and approvals line: waiver/approval markers are user-authored
 * prompt literals; scoping by configured agent names, per-stage waiver
 * allowances, and the prohibition on fabricating or relaying markers. The
 * marker literals are interpolated from config.
 * @param c The resolved config slice (prompt markers).
 * @returns The waivers and approvals line.
 */
function waiversSection(c: PolicyConfig): string {
  return `Waivers and approvals: a waiver or a human plan approval is a user-authored prompt the plugin observes at prompt admission: put the literal marker in the user's OWN prompt to obtain one (\`${c.waiverMarker} <your words>\` to waive a gate, \`${c.approvalMarker} <your words>\` to approve the plan). Naming configured agent names in your words scopes the waiver to those stages' gates (the plan gate is covered by either the plan-reviewer or executor name); a scoped waiver stays live until that stage's waiver allowance (<n> waiver-unblocked dispatches, metered apart from the ordinary caps) is spent; an unscoped waiver covers every gate but the reviewer gate consumes it on the first dispatch it unlocks; a waiver holds for the task scope and is dropped on the next user prompt (a full reset); a continuation prompt in the same worktree/branch carrying earned credit re-arms it for that one prompt; it is also retired when the task changes (a different approved plan, an explicit retire, or a new task in an unplan-bound checkout); a blocked dispatch reports whether a waiver is live, out of scope, or consumed. A dispatch prompt from an agent that merely contains the marker unlocks nothing; do not fabricate, paste, or relay a waiver/approval marker to open a gate: escalate to the user if none holds.`
}

/**
 * Plan gate line: executor dispatch requires a plan-reviewer APPROVE or a
 * human approval; the marker literals are interpolated from config.
 * @param c The resolved config slice (prompt markers).
 * @returns The plan gate line.
 */
function planGateSection(c: PolicyConfig): string {
  return `Plan gate: dispatch executor only after this task's plan-reviewer first line is \`VERDICT: APPROVE crit=<n> high=<n> med=<n> low=<n>\`, or a human approval (see waivers and approvals above: a \`${c.approvalMarker}\` in the user's prompt, or a \`${c.waiverMarker}\` waiver). If no approval holds, the executor dispatch is blocked: STOP, report back, and obtain the human approval or waiver; do not re-dispatch in a loop or attempt to bypass or auto-approve. Plan changes invalidate the approval (re-plan, then re-dispatch plan-reviewer before resuming executor work). Write the plan to the turnstile plan store (the database), not to a file; the executor and reviewers read it from there.`
}

/**
 * Human-approval escalation line: the plan-gate permission prompt exists only
 * under `escalation: "ask"` and is a human decision point to answer honestly.
 * @returns The human-approval escalation line.
 */
function escalationSection(): string {
  return `Human-approval escalation: only with \`escalation: "ask"\` configured does a red plan gate surface OpenCode's permission prompt; it appears with the plan file + head and the human decides the outcome (reply \`always\` to approve, \`once\` for a single dispatch, or \`reject\`); under the default \`escalation: "block"\` no prompt appears and the release channels are the human approval and waiver markers above. Respond to any prompt honestly, do not attempt to bypass it or auto-approve.`
}

/**
 * Dispatch gate line: the reviewer gate's GATE: PASS requirement and cap,
 * the per-stage loop caps, and the total dispatch budget: all interpolated
 * from config.
 * @param c The resolved config slice (caps and budget).
 * @returns The dispatch gate line.
 */
function dispatchGateSection(c: PolicyConfig): string {
  return `Dispatch gate: dispatch reviewer only after this task's test-runner first line is \`GATE: PASS tests=<n> passed=<n> failed=<n>\`, or an explicit user waiver (from the user's prompt, per waivers and approvals); max ${c.maxReviewerRounds} reviewer dispatches per task (waived dispatches don't count toward the cap; a new task resets it; a reviewer-scoped waiver stays live until its own allowance (${c.maxReviewerRounds} waiver-unblocked dispatches) is spent, then the round-limit escalates), then escalate the open findings to the user. Loop caps: per task the plugin also caps \`planner\`, \`plan-reviewer\`, and \`test-runner\` dispatches (${c.maxPlannerRounds}/${c.maxPlanReviewerRounds}/${c.maxTestRunnerRounds}) and a total dispatch budget (${c.maxTotalDispatches}); a blocked dispatch means the pipeline is looping: STOP, escalate to the user, do not re-dispatch; waived dispatches are exempt; a new task resets all counters.`
}

/**
 * Marker parsing line: the machine-parseable first lines each stage emits,
 * all numeric fields as `<n>` placeholders.
 * @returns The marker parsing line.
 */
function markerParsingSection(): string {
  return `Marker parsing (orchestrator): the test-runner emits a machine-parseable first line, one of \`GATE: PASS tests=<n> passed=<n> failed=<n>\` or \`GATE: FAIL tests=<n> passed=<n> failed=<n>\`; a reviewer and a plan-reviewer each emit \`VERDICT: APPROVE crit=<n> high=<n> med=<n> low=<n>\` or \`VERDICT: BLOCK crit=<n> high=<n> med=<n> low=<n>\` on their first line. All numeric fields are <n> placeholders. Repeating the same tool call, the same failing gate, or the same BLOCK verdict past the configured loopGuard thresholds suspends the loop: change the approach or escalate instead of retrying. A \`loop-suspended\` journal row means a child (or this session) repeated the same tool call or gate cycle past its threshold: do not re-dispatch a child so suspended without changing the dispatch prompt.`
}

/**
 * Reviewer ensemble line: two reviewer dispatches per task under
 * `reviewEnsemble: enforce`, waived reviews released only by the human, and
 * the finding-merge rules. Under an active `reviewEnsembleDiversity` mode
 * the line leads with the dispatch instruction: dispatch the two ensemble
 * reviews with distinct identities, and a duplicate identity refuses the
 * approval.
 * @param c The resolved config slice (the diversity mode).
 * @returns The reviewer ensemble line.
 */
function ensembleSection(c: PolicyConfig): string {
  const diversity =
    c.reviewEnsembleDiversity === "off"
      ? ""
      : c.reviewEnsembleDiversity === "agent"
        ? ' Dispatch the two ensemble reviews as distinct agents from `agents.reviewerSet` (never the same agent twice): under `reviewEnsembleDiversity: "agent"` a duplicate identity refuses the approval and leaves the landing gate red.'
        : ' Dispatch the two ensemble reviews with distinct models (never the same model twice): under `reviewEnsembleDiversity: "model"` a duplicate identity refuses the approval and leaves the landing gate red.'
  return `Reviewer ensemble: dispatch two reviewer subagents on the same diff (each a reviewer from the configured reviewer set, \`agents.reviewerSet\`, whose default is the configured \`agents.reviewer\` name plus the shipped second reviewer \`reviewer2\`); turnstile mechanically counts unwaived reviewer dispatches per task (the \`{type:"ensemble"}\` journal entry, carrying the running count) and, under \`reviewEnsemble: enforce\` (default) refuses to consider the task reviewed: the landing gate stays red until the user's explicit approval (waiver) or the human release, and the refusal lifts only once the second dispatch has been journaled; waived dispatches never satisfy the ensemble: a waived review is still released only by the human, never by the reviewer verdict; merge one finding per file+symbol at max severity; a singleton CRITICAL/HIGH blocks only after re-reading the cited location; LOW singletons become UNCONFIRMED notes.${diversity}`
}

/**
 * Worktree/commit line: work in the current checkout, commit with a
 * conventional message, and the landing gate's reviewer-APPROVE requirement
 * for push/PR.
 * @returns The worktree/commit line.
 */
function worktreeCommitSection(): string {
  return `Worktree/commit: git worktrees will be used, but it does not matter how they get created; work inside the checkout and branch your session starts in; do not create/add/remove worktrees, switch branches, merge, or open PRs unless the user explicitly asks (these operations ride the host permission \`ask\`; turnstile's default denylist is empty and a configured \`bashDeny\` rule may deny them mechanically). On success, commit the change set with a conventional message: turnstile mechanically validates each subject as \`type(scope)!: subject\` (a \`-F\`/\`-t\`/\`--edit\`/interactive commit is uninspectable and blocked; pass it with \`git commit -m '<subject>'\`) and stop; if a worktree is in use, assert a \`WORKTREE:\` header for logging. Pushing this branch or a PR lands it on a shared remote, so with \`gitGates:\` on (default) the landing gate (\`git push\`) waits for this task's reviewer verdict \`VERDICT: APPROVE crit=<n> high=<n> med=<n> low=<n>\` (a reviewer-delivered verdict only; streamed child text does not satisfy it); a repeat push without approval arms the one-shot ask latch and raises the permission prompt in BOTH \`escalation\` modes, and the human decides the outcome (reply \`always\` for a standing approval, \`once\` for a single push, or \`reject\`; the block-throw is only the no-human fallback, in which case the task needs a waiver or reviewer verdict); do not attempt to bypass or auto-approve. Evidence refresh (same rule in agents/executor.md): before every push that adds commits to an open PR (and before opening one), refresh the evidence bundle: run \`evidence --task latest --out .turnstile/evidence.json --emit-if-stale\` (it writes the sibling \`.md\` too, and skips the write when the committed badge is still fresh); if it wrote, \`git add .turnstile/evidence.json .turnstile/evidence.md\` into the commit you push (exit 3 is a write too: a volatile-only refresh the post-merge hook suppresses, so commit the pair yourself before pushing). After any operation that moves the branch head after an emit (a rebase, a merge from base, a force-push, or a new commit), run the same command once more; a fresh result is a no-op. The landing gate enforces this mechanically: a journaled gate-state change after the last emit marks the task's evidence dirty, and an approved push is blocked (\`BLOCKED by turnstile: … evidence …\`) until the emit runs again; only the user may disable the check (set \`gitGates.evidenceFreshGate: false\`). CI flags a stale committed badge, and a stale notice is treated like a red gate. With the session id in the environment, \`latest\` is this session's own task, so a concurrent checkout's journal activity cannot be emitted. After committing the evidence pair, before pushing, re-read the committed \`.turnstile/evidence.json\` and assert its \`task\` handle equals the task handle this session's emit reported (the \`task\` field of the emitted document). A noTask emit (the document's \`task\` field is null) means this session has no journaled task: do not commit the evidence pair; stop and ask the user, or re-emit with an explicit \`--task\`. On a mismatch: re-emit the bundle once, \`git add\` and re-commit the pair, and re-check; a second mismatch means another writer is racing the same checkout: stop, report the two handles, and ask the user; never loop. On a non-fast-forward push rejection: rebase onto the updated base, re-emit the evidence per the refresh rule above, re-commit the refreshed pair, and push once more; one retry only, then stop and report. A push blocked by the landing gate (no reviewer verdict yet) is not a collision: it must not trigger the retry path: obtain the verdict or a waiver as the gate instructs, then push.`
}

/**
 * Trace line: the SQLite journal's read surfaces and the plugin-off trace
 * append, anchored at the configured turnstile home.
 * @param c The resolved config slice (turnstile home).
 * @returns The trace line.
 */
function traceSection(c: PolicyConfig): string {
  const home = c.home
  return `Trace: read history with \`opencode-turnstile search "<query>"\`, \`opencode-turnstile follow\`, and \`opencode-turnstile log\` (the SQLite journal under ${home}; scope with \`--harness\`). Plugin-off tracing: append a row with \`opencode-turnstile trace --agent <agent> --event <event> --detail "<detail>" [--session <sessionID>]\`; it lands in the same trace store the plugin writes.`
}

/**
 * Verification line: the host chain (npm run ci) and the install-drift chain
 * (npm run ci:installed) and when each runs.
 * @returns The verification line.
 */
function verificationSection(): string {
  return `Verification: the host chain (npm run ci, which is npm run ci:host) covers lint, format:check, typecheck, check:markers, and test on a fresh checkout and writes nothing under ~/.config; the install-drift chain (npm run ci:installed, which is npm run install:check) runs after npm run init, where a machine already has artifacts installed to check.`
}

/**
 * The signal description each intent kind carries in the nudge prose.
 * @returns The record of per-kind signal descriptions.
 */
function intentNudgeSignals(): Record<IntentKind, string> {
  return {
    issue: "a GitHub issue reference",
    "plan-ref": "a plan-file reference",
    dispatch: "a plan-dispatch request",
    work: "imperative work verbs addressed at the code",
  }
}

/**
 * Builds the advisory pipeline-entry nudge for one detected intent signal,
 * prepended to the first tool delivery after the intent was admitted. The
 * prose deliberately quotes no marker syntax (no waiver/gate/approval
 * literals): it is advisory guidance, and keeping the literals out of this
 * module leaves the marker-drift validated source set unchanged.
 * @param kind The detected intent signal kind.
 * @returns The nudge text prepended ahead of the delivery text.
 */
export function intentNudge(kind: IntentKind): string {
  return (
    `[turnstile] Advisory reminder (not a block): the user's latest prompt reads as ` +
    `implementation work (signal: ${intentNudgeSignals()[kind]}). Before editing code, ` +
    `enter the pipeline: create or choose a plan in the plan store and ` +
    `dispatch the planner subagent to begin it, then follow the pipeline order through ` +
    `reviewer approval. If this is not implementation work, ignore this reminder.`
  )
}
/**
 * Builds the one-shot orchestrator warning for a dropped planner plan: the
 * parent's next injected context carries it (the OpenCode context draft, or
 * the Claude Code `admitPrompt` additional context), so an unrecorded plan
 * is never presented as ready. Host-shared: this module is the single prose
 * source for both hosts' surfacing channels. The prose deliberately quotes
 * no marker syntax (no waiver/gate/approval literals), keeping the
 * marker-drift validated source set unchanged.
 * @param reason The recorder's drop reason.
 * @returns The warning text injected ahead of the parent's context.
 */
export function plannerDropNudge(reason: string): string {
  return (
    `[turnstile] planner plan NOT recorded (${reason}): do not present the plan as ready. ` +
    `Re-dispatch the planner, or carry the full plan in the plan-reviewer dispatch prompt ` +
    `(a ## Decomposition block, or the canonical No decomposition line for a below-trigger plan) ` +
    `so it records.`
  )
}

/**
 * Builds the plan-impact advisory for one classified parent tool call,
 * prepended to the next delivery after the classification journaled. The
 * prose deliberately quotes no marker syntax (no waiver/gate/approval
 * literals): it is advisory guidance, keeping the marker-drift validated
 * source set unchanged.
 * @param plan The path-free active plan name.
 * @param impact The classification ("advisory" or "structural").
 * @returns The advisory text prepended ahead of the delivery text.
 */
export function planImpactAdvisory(plan: string, impact: "advisory" | "structural"): string {
  if (impact === "advisory") {
    return (
      `[turnstile] plan-impact: this edit overlaps plan "${plan}" outside its ` +
      `## Decomposition block. Plan steps may go stale; the reviewer will flag the ` +
      `drift, or take a waiver now if you want it recorded as accepted.`
    )
  }
  return (
    `[turnstile] plan-impact: this edit touches files or the decomposition of plan ` +
    `"${plan}". A replan is required for the pipeline to stay authoritative: ` +
    `re-dispatch the planner scoped to this delta, or take a waiver now to proceed ` +
    `without one.`
  )
}

/**
 * User plan-review line: present the planner's plan to the user and stop
 * until they accept or reject via their own prompt. Appended only when
 * `planUserReview` is on, so the default policy text stays byte-identical.
 * The literals are deliberately written WITHOUT backticks so the line can
 * never be mistaken for (or trip) a marker template in the marker-drift
 * check.
 * @param c The resolved config slice (the two literals).
 * @returns The user plan-review line.
 */
function planUserReviewSection(c: PolicyConfig): string {
  return (
    `User plan review: after the planner writes the plan, present the plan name ` +
    `(and a short summary) to the user and STOP; the plan-reviewer dispatch is blocked ` +
    `until the user's own prompt contains ${c.planReviewAcceptMarker} (accept; the plan ` +
    `is accepted as recorded in the plan store) or ` +
    `${c.planReviewRejectMarker} (abort/regenerate). These literals work only in the ` +
    `user's own prompt; waivers do not bypass this pause.`
  )
}

/**
 * Unbound plan-approval advisory: tells the orchestrator the last plan
 * reviewer's approval could not be matched to a plan row, and that naming
 * the plan file in the next prompt records the approval durably. Consumed
 * one-shot by the plan-name ask latch (see `pendingPlanNameAsk` in
 * `src/hooks/hooks-core.ts`); written without backticks and quoting no
 * marker syntax (the planReviewAskSection precedent).
 * @returns The unbound plan-approval advisory line.
 */
export function planNameAskSection(): string {
  return (
    `[turnstile] Unbound plan approval: the last plan reviewer approved a plan that ` +
    `could not be matched to a plan row. Name the approved plan file in your next ` +
    `prompt (its .md row name) so the approval is recorded durably. Until the ` +
    `name is recorded, the approval applies to this session only.`
  )
}
/**
 * Proactive plan-review ask line: tells the orchestrator the host itself will
 * raise the plan-approval ask after the reviewer approves, so the orchestrator
 * answers it instead of improvising. Appended only when `planReviewAsk` is
 * on, so the default policy text stays byte-identical. Written without
 * backticks and quoting no marker syntax (the planUserReviewSection
 * precedent); the feature is OpenCode-host-only, so the Claude Code head
 * omits it.
 * @returns The proactive plan-review ask line.
 */
function planReviewAskSection(): string {
  return (
    `Proactive plan review: after the plan reviewer approves a plan, the host ` +
    `will ask the user to approve the plan file before the first executor ` +
    `dispatch. Answer the ask; do not fabricate approval markers on the ` +
    `user's behalf.`
  )
}

/**
 * Requirements-phase line: the pre-planner spec extraction choreography:
 * dispatch, Open Questions relay, verbatim spec hand-off, and the loop cap.
 * Appended only when `requirementsPhase` is on, so the default policy text
 * stays byte-identical. Deliberately written without backticks and quoting no
 * marker syntax (the planUserReviewSection precedent).
 * @param c The resolved config slice (the phase switch and the leg cap).
 * @returns The requirements-phase line.
 */
function requirementsPhaseSection(c: PolicyConfig): string {
  return (
    `Requirements phase: for a non-trivial task, dispatch the requirements ` +
    `subagent FIRST with the user's request verbatim; it returns a spec ` +
    `(# Objective, # Explicit Requirements, # Implied Requirements, ` +
    `# Constraints, # Non-Goals, numbered acceptance criteria AC-1…AC-n, ` +
    `and # Open Questions each marked blocking or non-blocking). If any ` +
    `Open Question remains, present them to the user and stop; fold their ` +
    `written answers into the spec (a "use your judgment" answer is ` +
    `recorded as an explicit delegation) and only then dispatch the ` +
    `planner, passing the finalized spec VERBATIM at the top of the ` +
    `planner dispatch prompt. Trivial tasks (small fixes, renames, ` +
    `doc/config changes) skip the leg. The leg emits no marker and is ` +
    `capped at ${c.maxRequirementsRounds} dispatches per task inside the ` +
    `total dispatch budget; if the spec keeps coming back without ` +
    `converging, escalate to the user. If the task needs the spec on disk, ` +
    `name a path under .opencode/requirements/ in the dispatch prompt; the ` +
    `requirements agent writes the spec file there and still returns it ` +
    `verbatim.`
  )
}

/**
 * Executor-question line: the executor may stop its task result with a
 * `QUESTION:` marker stating the decision needed; the pipeline pauses until
 * the user answers (relayed as the next dispatch prompt) or cancels with the
 * configured literal. Unconditional: the marker syntax is a validated source,
 * so the line is always present (the planUserReviewSection precedent is the
 * conditional variant). The cancel literal is interpolated from config so the
 * prose matches the mechanical capture.
 * @param c The resolved config slice (the cancel literal).
 * @returns The executor-question line.
 */
function questionSection(c: PolicyConfig): string {
  return (
    `Questions (executor): when a decision exceeds your authority or the plan's ` +
    `information, the executor may stop its task result with a first line ` +
    `\`QUESTION: <text>\` stating the decision needed. The pipeline pauses for ` +
    `that task until the user answers; the orchestrator relays the question to ` +
    `the user, then re-dispatches with the answer as the dispatch prompt, or ` +
    `the user cancels with \`${c.questionCancelMarker}\`. Do not guess past a ` +
    `\`QUESTION:\`-worthy ambiguity, and do not emit \`QUESTION:\` for decisions ` +
    `the plan already answers.`
  )
}

/**
 * Claude Code waiver line: the shared waiver/approval capture semantics with
 * a CC-accurate lifecycle. The OpenCode section's task-scoped lifecycle
 * sentences (dropped on the next user prompt, consumed by the reviewer gate)
 * describe ledger machinery the CC minimal profile does not run: on CC a
 * waiver is recorded once per session, restored on replay, and its scope
 * decides whether a reviewer dispatch counts toward the ensemble; there is
 * no per-stage consumption metering. The marker literals are interpolated
 * from config exactly as in the shared section.
 * @param c The resolved config slice (prompt markers).
 * @returns The Claude Code waiver line.
 */
function ccWaiversSection(c: PolicyConfig): string {
  return (
    `Waivers and approvals: a waiver or a human plan approval is a user-authored prompt ` +
    `literal: put the marker in the user's OWN prompt to obtain one ` +
    `(\`${c.waiverMarker} <your words>\` to waive a gate, \`${c.approvalMarker} <your words>\` ` +
    `to approve the plan). Naming configured agent names in your words scopes the waiver to ` +
    `those stages; an unscoped waiver covers every stage. On this host a waiver is recorded ` +
    `once per session and restored on restart, and its scope decides whether a reviewer ` +
    `dispatch counts toward the reviewer ensemble; there is no per-stage waiver allowance ` +
    `metering. A dispatch prompt from an agent that merely contains the marker unlocks ` +
    `nothing; do not fabricate, paste, or relay a waiver/approval marker to open a gate: ` +
    `escalate to the user if none holds.`
  )
}

/**
 * Builds the Claude Code policy head: the same shared section builders the
 * OpenCode injection uses, with two CC-specific substitutions: the waiver
 * line carries the CC waiver lifecycle (see {@link ccWaiversSection}), and
 * the three host-specific sections are omitted (the escalation permission
 * prompt, the worktree/commit landing gate, and the OpenCode trace paths:
 * none of them enforce on Claude Code, whose hook registration covers
 * Task/write dispatches and stops only). The result must stay under the
 * Claude Code additionalContext cap (10,000 chars): a longer head degrades
 * to a 2,000-char preview and the injection is lost.
 * @param c The resolved config slice the text interpolates.
 * @returns The policy head: opening paragraph, blank line, one line per
 *     included section.
 */
export function ccPolicyHeadFor(c: PolicyConfig): string {
  return [
    openingSection(),
    [
      pipelineOrderSection(c),
      continuationSection(),
      ccWaiversSection(c),
      planGateSection(c),
      dispatchGateSection(c),
      markerParsingSection(),
      ensembleSection(c),
      verificationSection(),
      questionSection(c),
      ...(c.planUserReview ? [planUserReviewSection(c)] : []),
      ...(c.requirementsPhase ? [requirementsPhaseSection(c)] : []),
    ].join("\n"),
  ].join("\n\n")
}

/**
 * Builds the orchestrator policy injected into the parent session per task.
 *
 * One line per concern: the injected block is prepended to the model-facing
 * task output every task, so it costs tokens continuously. Marker examples
 * use `<n>` placeholders (never concrete digits, never a pipe-joined
 * PASS|FAIL) so `parseMarkers` on streamed session text can never mistake an
 * echo for a gate; the enforcement numbers, prompt markers, and journal paths
 * are interpolated from `c` so the prose matches the mechanical caps.
 * @param c The resolved config slice the text interpolates.
 * @returns The policy text: the opening paragraph, a blank line, then one
 *     line per section joined by single newlines.
 */
export function orchestratorPolicyFor(c: PolicyConfig): string {
  return [
    openingSection(),
    [
      pipelineOrderSection(c),
      continuationSection(),
      waiversSection(c),
      planGateSection(c),
      escalationSection(),
      dispatchGateSection(c),
      markerParsingSection(),
      ensembleSection(c),
      worktreeCommitSection(),
      traceSection(c),
      verificationSection(),
      questionSection(c),
      ...(c.planUserReview ? [planUserReviewSection(c)] : []),
      ...(c.planReviewAsk ? [planReviewAskSection()] : []),
      ...(c.requirementsPhase ? [requirementsPhaseSection(c)] : []),
    ].join("\n"),
  ].join("\n\n")
}
