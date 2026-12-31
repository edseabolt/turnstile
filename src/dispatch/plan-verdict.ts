/**
 * @fileoverview Plan-verdict concern: stamping a plan-reviewer verdict's
 * approval against the current plan store (binding the plan identity),
 * journaling the attributed `plan` entry, recording the durable approval,
 * and applying the reset-at-capture scope rule when the bound plan changes.
 * Extracted from `src/hooks/hooks-core.ts`; the shared per-setup state is threaded
 * as one typed state object. Never throws (fail-open callers guard the
 * capture paths).
 */

import type { Journaler } from "../journal/journal.ts"
import type { GateLedger } from "../state/ledger.ts"
import type { GateState } from "../util/types.ts"
import type { Gates } from "../gates/gates.ts"
import { approvalResetsScope } from "../state/task-scope.ts"
import { projectScope, sanitizePlanName } from "../state/ledger.ts"
import { carriesDecomposition, ingestStrictDraftPlan } from "../gates/plans-store.ts"

/**
 * The state the plan-verdict concern reads and mutates: the shared deps and
 * the cross-concern helpers it delegates to.
 */
export interface PlanVerdictState {
  /** The telemetry journal writer. */
  journaler: Journaler
  /** The gate-state ledger (buckets + the durable approval store). */
  ledger: GateLedger
  /** Gate decision service (plan-store signature + binding resolution). */
  gates: Gates
  /** Parent → plan file names from its latest plan-reviewer dispatch. */
  planReviewTarget: Map<string, string[]>
  /** Parent → the raw dispatch prompt of its latest plan-reviewer dispatch
   *  (the ingestion body for the round's pre-bind candidate ingestion). */
  planReviewPrompt: Map<string, string>
  /** Resolves the project directory via session.get, caching per session. */
  resolveProjectDir(sessionID: string): Promise<string>
  /** Clears a session's entire intent-nudge state. */
  clearIntentNudge(sessionID: string): void
  /** Clears the session's one-shot plan-name ask latch. */
  clearPlanNameAsk(sessionID: string): void
  /** Arms the one-shot plan-name ask latch for the parent. */
  armPlanNameAsk(sessionID: string): void
  /** Performs a full task-scope reset for a parent. */
  resetTaskScope(sessionID: string, merge?: boolean, preserveDispatchTracking?: boolean): void
  /** Whether the proactive plan-review ask is enabled (config.planReviewAsk). */
  planReviewAsk: boolean
  /** Arms the one-shot proactive plan-review ask latch for the parent. */
  armPlanReviewAsk(sessionID: string, file: string): void
}

/**
 * The unbound-approval fallback binding: when the dispatch prompt's
 * candidates resolve no plan (the issue-597 case: a reviewer APPROVE whose
 * dispatch names no resolvable plan), the approval binds to the project's
 * sole plan row so it still lands durably. Zero plan rows no-ops (the
 * approval stays unbound, fail-open as before); multiple rows stay unbound
 * (the store is ambiguous); a sole row whose text carries no
 * `## Decomposition` marker is refused too (matching the Claude Code
 * adapter's `soleDecomposedPlan` rule), so the approval stays unbound and
 * journals `unbound`/`unbound-no-candidates`; exactly one decomposed row
 * binds to that row's name and content key. Fail-open: an unreadable store
 * reads as no fallback.
 * @param st The plan-verdict state.
 * @param projectDir The current project directory (the scope key).
 * @returns The fallback identity, or null when no sole row resolves.
 */
function solePlanRowFallback(
  st: PlanVerdictState,
  projectDir: string,
): { name: string; key: string } | null {
  try {
    const rows = st.journaler.store
      .approvalsForProject(st.journaler.harness, projectScope(projectDir))
      .filter(
        (r) => r.plan !== null && sanitizePlanName(r.name) !== "" && carriesDecomposition(r.plan),
      )
    if (rows.length !== 1) return null
    return { name: rows[0]!.name, key: rows[0]!.key }
  } catch {
    return null
  }
}

/**
 * The binding-reason strings a plan APPROVE can journal: `bound` (the
 * binding resolved through the primary rules), `sole-row-fallback` (the
 * reviewer-only sole plan row resolved it), `unbound-no-candidates` (nothing
 * bound and the candidates list was empty), and `unbound` (nothing bound
 * otherwise). A BLOCK approval journals no reason.
 */
type PlanBindingReason = "bound" | "sole-row-fallback" | "unbound-no-candidates" | "unbound"

/**
 * Journals one `plan-binding` entry naming why an approval bound the way it
 * did: written whenever the binding resolved through a fallback or resolved
 * nothing, so a silent mis-bind stays diagnosable (on the reviewer verdict
 * path after the `plan` entry, on the human approval path before it).
 * Telemetry only: never throws into the caller (the capture paths are
 * fail-open), and replay-inert (`parseReplayEntry` returns null for
 * unlisted types).
 * @param st The plan-verdict state.
 * @param sessionID The parent session the approval bound for.
 * @param reason The binding reason.
 * @param candidates The deduped candidates the binding resolved from.
 * @param plan The bound plan name ("" when nothing bound).
 */
function journalPlanBindingBody(
  st: PlanVerdictState,
  sessionID: string,
  reason: PlanBindingReason,
  candidates: string[],
  plan: string,
): void {
  st.journaler.journal({
    type: "plan-binding",
    sessionID,
    reason,
    candidates: [...new Set(candidates)],
    plan,
  })
}

/**
 * Stamps a plan-reviewer verdict's approval against the current plan-store
 * signature so a later re-plan is detectable at dispatch time. An APPROVE
 * against an unreadable dir stamps "" (unknown): the approval is accepted
 * once and stamped on the next enforcing dispatch (fail-open). An APPROVE
 * also binds the plan identity from the dispatch prompt's candidates: a
 * unique existing mention sets `approvedPlan`/`approvedPlanKey` (per-plan
 * staleness); an absent, ambiguous, or unreadable binding falls back to the
 * project's sole plan row (see {@link solePlanRowFallback}, reviewer
 * verdicts only: a human approval never falls back), and when that
 * resolves nothing too, the approval stays unbound (the dir-signature rule
 * applies). A BLOCK clears the stamp and the identity (hygiene). Mutates
 * `s` in place and returns why the binding resolved as it did (`""` for a
 * BLOCK): `bound`, `sole-row-fallback`, `unbound-no-candidates`, or
 * `unbound`.
 * @param st The plan-verdict state.
 * @param s The session's gate state (mutated).
 * @param result The verdict result ("APPROVE" or "BLOCK").
 * @param projectDir The current project directory (for the plan-store scan).
 * @param candidates The plan names extracted from the dispatch prompt
 *     (the round's binding candidates).
 * @param ingestText The raw text the candidates were extracted from (the
 *     dispatch or approval prompt): each not-yet-recorded candidate is
 *     ingested from it under the strict plan shape (a fenced
 *     `## Decomposition` block or a whole text carrying the marker) before
 *     the binding resolves, so a plan supplied outside the planner is in the
 *     store by the time it binds; a dispatch prompt with no plan-shaped body
 *     ingests nothing.
 * @param human True when the approval came from the human release channel
 *     (the human arm never takes the sole-row fallback).
 * @returns The binding reason, or "" for a BLOCK.
 */
function stampPlanApprovalBody(
  st: PlanVerdictState,
  s: GateState,
  result: string,
  projectDir: string,
  candidates: string[],
  ingestText: string,
  human: boolean,
): PlanBindingReason | "" {
  if (result === "APPROVE") {
    // Pre-bind ingestion from the RAW candidate names (unfiltered by the
    // scan), under the strict plan shape: a plan-shaped body lands as a
    // draft row first, so the binding below resolves against a scan that
    // already holds it. A prompt with no plan-shaped body ingests nothing.
    // Skipped when no ingestion body is threaded (the human-binding arm:
    // its capture site already ingested the prompt).
    if (ingestText !== "") {
      ingestStrictDraftPlan(st.journaler, projectDir, [...new Set(candidates)], ingestText)
    }
    s.plansSignature = st.gates.plansSignature(projectDir) ?? ""
    s.approvalRowSet = st.gates.plansRowSet(projectDir)
    const primary = st.gates.planApprovalBinding(projectDir, candidates, ingestText)
    const b = primary ?? (human ? null : solePlanRowFallback(st, projectDir))
    s.approvedPlan = b?.name ?? ""
    s.approvedPlanKey = b?.key ?? ""
    if (b !== null) return primary !== null ? "bound" : "sole-row-fallback"
    return [...new Set(candidates)].length === 0 ? "unbound-no-candidates" : "unbound"
  }
  s.plansSignature = ""
  s.approvalRowSet = ""
  s.approvedPlan = ""
  s.approvedPlanKey = ""
  return ""
}

/**
 * The optional identity/stamp fields a plan APPROVE journals so replay can
 * re-validate it: a bound approval carries its plan name + content key; a
 * stamped approval carries the path-free plan-store signature. An unbound or
 * unstampable approval journals neither field, so legacy-shaped lines are
 * unchanged. Pure read of `s`.
 * @param s The session's gate state (already stamped by stampPlanApproval).
 * @returns The spreadable fields to append to a `type:"plan"` APPROVE entry.
 */
function planApprovalStampFieldsBody(s: GateState): {
  plan?: string
  planKey?: string
  plansSig?: string
  plansRows?: string
} {
  return {
    ...(s.approvedPlan !== "" ? { plan: s.approvedPlan, planKey: s.approvedPlanKey } : {}),
    ...(s.plansSignature !== "" ? { plansSig: s.plansSignature } : {}),
    ...(s.approvalRowSet !== "" ? { plansRows: s.approvalRowSet } : {}),
  }
}

/**
 * The shared tail of the two plan-approval credit sites: records the bound
 * plan identity (name + content key) durably under the project, outside the
 * session bucket and the journal replay window, so the approval survives
 * replay aging, a restart, and a task-scope reset. An unbound approval
 * records nothing: a human prompt approval binds no plan identity, and a
 * reviewer approval whose dispatch named no resolvable plan stays
 * session-scoped. The ledger sanitizes its arguments and fails open, so
 * this never throws.
 * @param st The plan-verdict state.
 * @param s The session's gate state (stamped by stampPlanApproval).
 * @param projectDir The project directory the approval is recorded under.
 * @param provenance Who approved the plan ("human" or "reviewer"), persisted
 *     to the row's provenance column (informational only).
 */
function recordDurablePlanApprovalBody(
  st: PlanVerdictState,
  s: GateState,
  projectDir: string,
  provenance: "human" | "reviewer",
): void {
  if (s.approvedPlan === "") return
  st.ledger.recordPlanApprovalDurable(s.approvedPlan, s.approvedPlanKey, projectDir, provenance)
}

/**
 * The reset-at-capture rebuild: snapshots the just-stamped identity, rebuilds
 * the task scope CLEAN (no grace merge: `resetState`'s merge arm would carry
 * the old scope's releases into the new one whenever the boot-replay grace is
 * still armed), and re-applies the identity to the fresh bucket. The
 * worktree identity is not task scope: the clean rebuild must not wipe the
 * fingerprint, or a later interrupted-review recovery carry would find none
 * to match against.
 * @param st The plan-verdict state.
 * @param sessionID The parent session the approval binds for.
 * @param s The bucket stamped by the binding (its identity is saved).
 * @param s0 The pre-stamp bucket (its task fingerprint is saved).
 * @returns The fresh bucket carrying the re-applied identity.
 */
function reapplyStampAfterScopeReset(
  st: PlanVerdictState,
  sessionID: string,
  s: GateState,
  s0: GateState,
): GateState {
  const savedPlan = s.approvedPlan
  const savedKey = s.approvedPlanKey
  const savedSig = s.plansSignature
  const savedRowSet = s.approvalRowSet
  const savedFingerprint = s0.taskFingerprint
  // preserveDispatchTracking: the planner dispatch stamp and plan-name
  // candidates are dispatch-scoped evidence for this task's planner→
  // plan-reviewer pipeline; a reset-at-capture approval is a mid-task
  // rebuild, so the plan-store presence gate stays armed across it.
  st.resetTaskScope(sessionID, false, true)
  const fresh = st.ledger.state(sessionID)
  fresh.approvedPlan = savedPlan
  fresh.approvedPlanKey = savedKey
  fresh.plansSignature = savedSig
  fresh.approvalRowSet = savedRowSet
  fresh.taskFingerprint = savedFingerprint
  return fresh
}

/**
 * Applies a plan-approval's binding and the pinned scope-transition rule:
 * stamps the approval against the current plan store FIRST (the binding name
 * falls out of the stamp), then, when the bound name differs from the
 * bucket's `activePlan` (including the first binding over the planless ""):
 * resets the task scope with a clean (non-merge) rebuild, counters,
 * waiver family, ask latches, evidence, dispatch targets: BEFORE the new
 * scope is used, re-applying the saved stamp identity to the fresh bucket.
 * The clean rebuild matters: `resetState`'s merge arm would carry the old
 * scope's releases into the new one whenever the boot-replay grace is
 * still armed (a reviewer verdict arriving with no parent prompt admitted
 * since the restart). An unbound approval (`""`) is a no-op for scope: no
 * reset, no `activePlan` write (an unbound stamp must not wipe the live
 * identity: the planless fallback would silently revert to per-prompt
 * resets). Either way the approved bucket gets `hasPlanVerdict` (plus
 * `humanApproval` when the capture is human); a bound approval also sets
 * `activePlan` to the bound name.
 * @param st The plan-verdict state.
 * @param sessionID The parent session the approval binds for.
 * @param projectDir The current project directory (for the plan-store scan).
 * @param candidates The plan names the approval's dispatch prompt named.
 * @param human True when the approval provenance is a human prompt marker.
 * @param ingestText The raw text the candidates were extracted from: the
 *     body each not-yet-recorded candidate is ingested from before the
 *     stamp resolves (empty for the human arm, whose capture site already
 *     ingested the prompt).
 * @returns The approved bucket (post-reset when the scope changed) and the
 *     binding reason the stamp resolved.
 */
function applyApprovalBindingWithReason(
  st: PlanVerdictState,
  sessionID: string,
  projectDir: string,
  candidates: string[],
  human: boolean,
  ingestText = "",
): { s: GateState; reason: PlanBindingReason | "" } {
  const s0 = st.ledger.state(sessionID)
  const priorActive = s0.activePlan
  let s = s0
  const reason = stampPlanApprovalBody(st, s, "APPROVE", projectDir, candidates, ingestText, human)
  const bound = s.approvedPlan
  if (approvalResetsScope(priorActive, bound, s0.taskComplete)) {
    s = reapplyStampAfterScopeReset(st, sessionID, s, s0)
  }
  s.hasPlanVerdict = true
  if (human) s.humanApproval = true
  if (bound !== "") s.activePlan = bound
  // The human arm journals here (its only journaling site): a human
  // approval that bound through no fallback journals nothing, and one that
  // bound nothing journals why. A fallback-bound human approval journals
  // only its bound `plan` entry: the human arm never takes the sole-row
  // fallback, so its non-bound reasons are `unbound-no-candidates` and
  // `unbound`.
  if (human && reason !== "" && reason !== "bound") {
    journalPlanBindingBody(st, sessionID, reason, candidates, s.approvedPlan)
  }
  return { s, reason }
}

/**
 * Applies a plan-approval's binding and the pinned scope-transition rule:
 * stamps the approval against the current plan store FIRST (the binding name
 * falls out of the stamp), then, when the bound name differs from the
 * bucket's `activePlan` (including the first binding over the planless ""):
 * resets the task scope with a clean (non-merge) rebuild, counters,
 * waiver family, ask latches, evidence, dispatch targets: BEFORE the new
 * scope is used, re-applying the saved stamp identity to the fresh bucket.
 * The clean rebuild matters: `resetState`'s merge arm would carry the old
 * scope's releases into the new one whenever the boot-replay grace is
 * still armed (a reviewer verdict arriving with no parent prompt admitted
 * since the restart). An unbound approval (`""`) is a no-op for scope: no
 * reset, no `activePlan` write (an unbound stamp must not wipe the live
 * identity: the planless fallback would silently revert to per-prompt
 * resets). Either way the approved bucket gets `hasPlanVerdict` (plus
 * `humanApproval` when the capture is human); a bound approval also sets
 * `activePlan` to the bound name.
 * @param st The plan-verdict state.
 * @param sessionID The parent session the approval binds for.
 * @param projectDir The current project directory (for the plan-store scan).
 * @param candidates The plan names the approval's dispatch prompt named.
 * @param human True when the approval provenance is a human prompt marker.
 * @param ingestText The raw text the candidates were extracted from: the
 *     body each not-yet-recorded candidate is ingested from before the
 *     stamp resolves (empty for the human arm, whose capture site already
 *     ingested the prompt).
 * @returns The approved bucket (post-reset when the scope changed).
 */
function applyApprovalBindingBody(
  st: PlanVerdictState,
  sessionID: string,
  projectDir: string,
  candidates: string[],
  human: boolean,
  ingestText = "",
): GateState {
  return applyApprovalBindingWithReason(st, sessionID, projectDir, candidates, human, ingestText).s
}

/**
 * The reviewer arm's binding-reason tail: a fallback-bound or unbound APPROVE
 * journals why it bound the way it did, after the `plan` entry (the
 * unreadable-store case already journals its own `plan store unreadable`
 * error row). A candidates- or issue-bound approval journals nothing.
 * @param st The plan-verdict state.
 * @param sid The parent session the approval bound for.
 * @param result The verdict result ("APPROVE" or "BLOCK").
 * @param reason The binding reason the stamp resolved ("" for a BLOCK).
 * @param candidates The round's binding candidates.
 * @param approvedPlan The bound plan name ("" when nothing bound).
 */
function journalReviewerBindingReason(
  st: PlanVerdictState,
  sid: string,
  result: "APPROVE" | "BLOCK",
  reason: PlanBindingReason | "",
  candidates: string[],
  approvedPlan: string,
): void {
  if (result === "APPROVE" && reason !== "" && reason !== "bound") {
    journalPlanBindingBody(st, sid, reason, candidates, approvedPlan)
  }
}

/**
 * The verdict-stamping arm of `journalPlanApproval`: an APPROVE applies the
 * reset-at-capture scope rule (a binding different from the bucket's
 * activePlan rebuilds the task scope before the new identity is used); a
 * BLOCK only stamps the hygiene clear.
 * @param st The plan-verdict state.
 * @param sessionID The parent session the approval binds for.
 * @param s The parent's gate state (`hasPlanVerdict` already set).
 * @param result The verdict result ("APPROVE" or "BLOCK").
 * @param projectDir The current project directory.
 * @param candidates The round's binding candidates.
 * @param ingestText The raw text the candidates were extracted from (the
 *     plan-reviewer dispatch prompt): the body each not-yet-recorded
 *     candidate is ingested from before the stamp resolves. Empty for the
 *     human-binding arm, whose capture site already ingested the prompt.
 * @returns The approved bucket (post-reset when the scope changed) and the
 *     binding reason ("" for a BLOCK).
 */
function stampPlanVerdict(
  st: PlanVerdictState,
  sessionID: string,
  s: GateState,
  result: "APPROVE" | "BLOCK",
  projectDir: string,
  candidates: string[],
  ingestText: string,
): { approved: GateState; reason: PlanBindingReason | "" } {
  if (result === "APPROVE") {
    const applied = applyApprovalBindingWithReason(
      st,
      sessionID,
      projectDir,
      candidates,
      false,
      ingestText,
    )
    return { approved: applied.s, reason: applied.reason }
  }
  stampPlanApprovalBody(st, s, result, projectDir, candidates, ingestText, false)
  return { approved: s, reason: "" }
}

/**
 * Arms the proactive plan-review ask when the config enables it and the
 * approval is bound to a plan: the next task dispatch consumes the latch
 * into a host permission ask naming the plan file. Fail-open: an arming
 * error is journaled, never thrown (the verdict credit must not depend on
 * the ask path).
 * @param st The plan-verdict state.
 * @param sid The parent session the approval bound for.
 * @param approved The approved bucket (its `approvedPlan` is the bound file).
 */
function armPlanReviewAskIfBound(st: PlanVerdictState, sid: string, approved: GateState): void {
  if (!st.planReviewAsk || approved.approvedPlan === "") return
  try {
    st.armPlanReviewAsk(sid, approved.approvedPlan)
  } catch (e) {
    st.journaler.journal({
      type: "error",
      sessionID: sid,
      error: `plan-review ask arm failed: ${String(e)}`,
    })
  }
}
/**
 * Arms the plan-name ask when a reviewer APPROVE stays unbound: the next
 * parent-facing delivery carries the advisory line asking the orchestrator
 * to name the approved plan, whose prompt then binds through the human
 * path. Fail-open: an arming error is journaled, never thrown (the verdict
 * credit must not depend on the ask path).
 * @param st The plan-verdict state.
 * @param sid The parent session the approval bound for.
 * @param reason The binding reason the stamp resolved.
 */
function armPlanNameAskIfUnbound(
  st: PlanVerdictState,
  sid: string,
  reason: PlanBindingReason | "",
): void {
  if (reason !== "unbound" && reason !== "unbound-no-candidates") return
  try {
    st.armPlanNameAsk(sid)
  } catch (e) {
    st.journaler.journal({
      type: "error",
      sessionID: sid,
      error: `plan-name ask arm failed: ${String(e)}`,
    })
  }
}
/**
 * The shared journal+trace pair for the two attributed arms of
 * `attributePlanVerdict`: stamps the plan approval against the current
 * plan store (so replay re-validates it), sets the parent's plan-verdict
 * flag, journals the `plan` entry keyed on the parent with `raw` = the
 * attributed child, and traces the verdict. The stamp runs before the
 * journal so the journaled line already carries the dir signature. (The
 * human-prompt approval journal keeps its own position in prompt admission
 * and does not route through this helper.)
 * @param st The plan-verdict state.
 * @param sid The parent session the `plan` entry is keyed on.
 * @param raw The attributed child session ID for the entry's `raw` field.
 * @param result The verdict result ("APPROVE" or "BLOCK").
 * @param journalMarker The marker text to journal (each arm applies its own
 *     "<none>" fallback; the attributed arm's marker is always non-empty).
 * @param source The provenance label for the winning pipeline.
 * @param traceMarker The marker text for the trace event (each arm applies
 *     its own "<no verdict marker>" fallback).
 */
async function journalPlanApprovalBody(
  st: PlanVerdictState,
  sid: string,
  raw: string,
  result: "APPROVE" | "BLOCK",
  journalMarker: string,
  source: string,
  traceMarker: string,
): Promise<void> {
  const candidates = st.planReviewTarget.get(sid) ?? []
  const s = st.ledger.state(sid)
  s.hasPlanVerdict = result === "APPROVE"
  const projectDir = await st.resolveProjectDir(sid)
  const { approved, reason } = stampPlanVerdict(
    st,
    sid,
    s,
    result,
    projectDir,
    candidates,
    st.planReviewPrompt.get(sid) ?? "",
  )
  st.journaler.journal({
    type: "plan",
    sessionID: sid,
    raw,
    result,
    marker: journalMarker,
    source,
    // Bound identity (so replay restores it) and the stamped dir signature
    // (so replay re-validates against the current plan store); an unbound or
    // unstampable approval spreads nothing (legacy lines unchanged).
    ...planApprovalStampFieldsBody(approved),
  })
  // A fallback-bound or unbound APPROVE journals why it bound the way it
  // did, after the `plan` entry (the unreadable-store case already journals
  // its own `plan store unreadable` error row).
  journalReviewerBindingReason(st, sid, result, reason, candidates, approved.approvedPlan)
  st.journaler.traceEvent("plan-reviewer", "verdict", traceMarker, sid)
  if (result === "APPROVE") {
    // The attributed task has its plan: clear the intent-nudge latch exactly
    // like the human-marker approval arm, so a later task's detected intents
    // can nudge again. The plan-name ask clears beside it when the approval
    // bound; an unbound approval re-arms it (the ask is the unbound path's
    // advisory outcome).
    st.clearIntentNudge(sid)
    st.clearPlanNameAsk(sid)
    armPlanReviewAskIfBound(st, sid, approved)
    armPlanNameAskIfUnbound(st, sid, reason)
  }
  recordDurablePlanApprovalBody(st, approved, projectDir, "reviewer")
}

/**
 * Creates the plan-verdict concern bound to the factory's shared state.
 * The bodies live at module level; the factory only builds the state object.
 * @param st The plan-verdict state (see {@link PlanVerdictState}).
 * @returns The plan-verdict methods the shared context exposes.
 */
export function createPlanVerdict(st: PlanVerdictState): {
  planApprovalStampFields(s: GateState): {
    plan?: string
    planKey?: string
    plansSig?: string
    plansRows?: string
  }
  recordDurablePlanApproval(
    s: GateState,
    projectDir: string,
    provenance: "human" | "reviewer",
  ): void
  applyApprovalBinding(
    sessionID: string,
    projectDir: string,
    candidates: string[],
    human: boolean,
  ): GateState
  journalPlanApproval(
    sid: string,
    raw: string,
    result: "APPROVE" | "BLOCK",
    journalMarker: string,
    source: string,
    traceMarker: string,
  ): Promise<void>
} {
  return {
    planApprovalStampFields: (s) => planApprovalStampFieldsBody(s),
    recordDurablePlanApproval: (s, projectDir, provenance) =>
      recordDurablePlanApprovalBody(st, s, projectDir, provenance),
    applyApprovalBinding: (sessionID, projectDir, candidates, human) =>
      applyApprovalBindingBody(st, sessionID, projectDir, candidates, human),
    journalPlanApproval: (sid, raw, result, journalMarker, source, traceMarker) =>
      journalPlanApprovalBody(st, sid, raw, result, journalMarker, source, traceMarker),
  }
}
