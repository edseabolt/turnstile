/**
 * @fileoverview Dispatch-guard concern: the `task`/`subagent` execute.before
 * path: the dispatch prologue (agent resolution, parent pinning, task-boundary
 * delta age-out, plan-reviewer round bookkeeping, empty-agent telemetry), the
 * guard-and-meter chain (budget, reviewer evidence re-check, executor
 * maintenance classification, plan-gate once-grant, plan/decomposition gates),
 * and the single admitted-dispatch exit. Extracted from `src/hooks/hooks-core.ts`;
 * the shared per-setup state is threaded as one typed state object and the
 * cross-concern helpers stay behind function-typed fields. A deliberate guard
 * block throws `BlockError` for the caller's fail-open catch.
 */

import type { Journaler } from "../journal/journal.ts"
import type { GateLedger } from "../state/ledger.ts"
import type { Gates } from "../gates/gates.ts"
import type { EngagementReason } from "./engagement.ts"
import type { GateState, ToolHookEvent, TurnstileConfig } from "../util/types.ts"
import { agentFromDispatchEvent } from "./child-registration.ts"
import { asSessionID } from "../hooks/delivery.ts"
import {
  MAINTENANCE_MAX_PER_PLAN,
  maintenanceDeclared,
  maintenanceDiffEligible,
  maintenanceMarkerSensitive,
} from "../gates/maintenance.ts"
import { BlockError } from "../gates/gates.ts"
import { ingestPlanEcho } from "../gates/plans-store.ts"
import { isReviewerAgent } from "../config/reviewers.ts"
import { sha256Hex16 } from "../journal/chain.ts"
import { loopSuspendedBlockMessage } from "../gates/gate-messages.ts"
import { waiverCovers } from "../gates/gates-common.ts"
import type { LoopGuard } from "../policy/loop-guard.ts"
import { evictTo } from "../util/bounded.ts"
import * as fs from "node:fs"
import * as path from "node:path"
import { spawnSync } from "node:child_process"

/**
 * The state the dispatch-guard concern reads and mutates: the shared deps,
 * the maps it owns, and the cross-concern helpers it delegates to.
 */
export interface DispatchGuardState {
  /** The resolved plugin configuration. */
  config: TurnstileConfig
  /** The telemetry journal writer. */
  journaler: Journaler
  /** The gate-state ledger (buckets, counters, plan state). */
  ledger: GateLedger
  /** Gate decision service (budget, reviewer, plan, decomposition gates). */
  gates: Gates
  /** Loop-guard cycle counters (the test/review enforcement reads). */
  loopGuard: LoopGuard
  /** Per-session sliding window of streamed child text (aged out per task). */
  deltaWindows: Map<string, string>
  /** Parent → Date.now() of its latest plan-reviewer dispatch. */
  planReviewerDispatch: Map<string, number>
  /** Parent → plan file names from its latest plan-reviewer dispatch. */
  planReviewTarget: Map<string, string[]>
  /** Parent → plan file names from its latest planner dispatch (the
   *  delivered plan's row-name candidates). */
  plannerPlanTarget: Map<string, string[]>
  /** Parent → the reviewer-dispatch attempt counter the decision-time
   *  recheck bumps and passes into the promotion (each refused attempt
   *  re-reads the journal fallback). */
  reviewerDispatchAttempts: Map<string, number>
  /** Parent → Date.now() of its latest admitted planner dispatch (the
   *  planner-plan presence gate's freshness anchor). */
  plannerDispatchAt: Map<string, number>
  /** Parent → the raw prompt of its latest plan-reviewer dispatch (the
   *  plan-verdict pre-bind ingestion body). */
  planReviewPrompt: Map<string, string>
  /** Per-plan maintenance dispatch counters. */
  maintenanceCounts: Map<string, number>
  /** Evicts oldest entries from planReviewerDispatch and plannerDispatchAt past the cap. */
  boundDispatches(): void
  /** Evicts oldest entries from planReviewTarget past the cap. */
  boundTargets(): void
  /** Evicts oldest per-plan maintenance counters past the cap. */
  boundMaintenanceCounts(): void
  /** Evicts the task-window stamps and the decision-time fallback maps (the
   *  attempt counter and the memo) past the shared cap, so the two fallback
   *  maps always evict together. */
  boundTaskWindows(): void
  /** Journals one task/subagent dispatch entry (the canonical copy). */
  recordDispatch(
    sessionID: string,
    agent: string,
    description: string,
    blocked: boolean,
    promptHash: string,
  ): void
  /** Dispatch stamp key (parent + agent) → sha256-16 of that dispatch's
   *  prompt (delivery-time tamper check). */
  dispatchPromptHashes: Map<string, string>
  /** Parents whose pending question has already drawn a deliberate block
   *  (keyed parent + openedAt): the next dispatch after a block is the
   *  user-relayed answer, so it proceeds instead of re-blocking. In-memory
   *  only: after a restart the restored pause blocks once more before
   *  accepting the answer. */
  questionBlocks: Set<string>
  /** Whether reactive enforcement is armed for the session's parent. */
  enforcementArmed(sessionID: string): boolean
  /** Journals one engagement transition row. */
  journalEngagement(sessionID: string, engaged: boolean, reason: EngagementReason): void
  /** Re-evaluates evidence correlation for a parent with a pending PASS. */
  promoteOnEvidence(parent: string, attempt: number): void
  /** Builds the attribution diagnostic for a gate-unverified refusal. */
  evidenceSearch(sid: string): import("../gates/gates.ts").EvidenceSearch
  /** Resolves the project directory via session.get, caching per session. */
  resolveProjectDir(sessionID: string): Promise<string>
  /** Settles a task-dispatch guard catch (observe/suspend/blocked stamp). */
  dispatchBlockOutcome(
    e: unknown,
    sessionID: string,
    agent: string,
    prompt: string,
    description: string,
    waived: boolean,
    promptHash: string,
  ): boolean
}

/**
 * The dispatch-prompt-hash stamp key: the dispatching parent joined with the
 * resolved agent name. Keying by parent alone would let two concurrent
 * dispatches (parallel task calls in one message) overwrite each other's
 * stamp and cause a spurious tamper row on the first child's delivery; the
 * agent name is available at both dispatch time (agentFromDispatchEvent) and
 * delivery time (agentFromDeliveryEvent), so the pair disambiguates.
 * @param sessionID The dispatching parent session.
 * @param agent The resolved agent name.
 * @returns The composite stamp key.
 */
export function dispatchStampKey(sessionID: string, agent: string): string {
  return `${sessionID}\u0000${agent}`
}

/**
 * Records one parent's plan-reviewer round bookkeeping: the dispatch time for
 * the plausibility join and the prompt's plan mentions as the round's
 * approval-binding candidates. Last-wins; a prompt reset clears both (see the
 * prompt hook), so a verdict is only plausible, and only bindable, within
 * the parent's current task scope. Bounded by boundDispatches/boundTargets.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching parent session.
 * @param agent The resolved agent name.
 * @param prompt The dispatch prompt.
 */
function recordPlanReviewDispatch(
  st: DispatchGuardState,
  sessionID: string,
  agent: string,
  prompt: string,
): void {
  if (agent !== st.config.agents.planReviewer) return
  st.planReviewerDispatch.set(sessionID, Date.now())
  st.boundDispatches()
  st.planReviewTarget.set(sessionID, st.gates.promptPlanNames(prompt))
  st.planReviewPrompt.set(sessionID, prompt)
  st.boundTargets()
}

/**
 * Journals the empty-agent misconfiguration signal: an empty agent name is
 * the only reliable misconfiguration signal (the host input shape no longer
 * uses subagent_type/agent/subagent, so every gate condition misses).
 * Telemetry only: journaling cannot throw.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param agent The resolved agent name ("" when unresolved).
 */
function journalUnresolvedAgent(st: DispatchGuardState, sessionID: string, agent: string): void {
  if (agent) return
  st.journaler.journal({
    type: "error",
    sessionID,
    error:
      "task dispatch: could not resolve the agent name; does the host input shape still use subagent_type/agent/subagent?",
  })
}

/**
 * Prologue for a `task`/`subagent` dispatch: resolves the agent name and the
 * dispatching session, pins the session against LRU eviction, ages out the
 * previous task's streamed delta windows, extracts the trace-gated
 * description, records plan-reviewer round bookkeeping, and journals the
 * empty-agent misconfiguration signal, then defers the guard-and-journal
 * section to guardedTaskDispatch.
 * @param st The dispatch-guard state.
 * @param event The execute.before tool event (task/subagent shape).
 * @returns A promise resolving when the dispatch is settled.
 */
async function handleTaskDispatchBody(st: DispatchGuardState, event: ToolHookEvent): Promise<void> {
  // Dispatch-input-first resolution is safe here: `event.input` IS the
  // dispatch input (execute.before, no structured result echo exists),
  // so the `event.agent` fallback cannot shadow a child name the way it
  // can on delivery payloads (see agentFromDeliveryEvent).
  const agent = agentFromDispatchEvent(event)
  const sessionID = asSessionID(event?.sessionID)
  // Sessions dispatching guarded subagents are parents by definition: mark
  // before the guards so their state() inserts land pinned against LRU
  // eviction.
  st.ledger.markParent(sessionID)
  // Age out streamed delta windows: the next dispatch is the task boundary,
  // so stale fragments of the previous task's child text must not leak into
  // the new scope (mirrors the prompt-reset pattern of evidence.clear).
  st.deltaWindows.clear()
  const prompt = String(event.input?.prompt ?? "")
  // Prompt descriptions can carry sensitive context; record them only when
  // the trace is enabled (redacted elsewhere: here it is the single copy
  // passed to the dispatch-recording helper).
  const description = st.config.trace ? String(event.input?.description ?? "").slice(0, 200) : ""
  recordPlanReviewDispatch(st, sessionID, agent, prompt)
  journalUnresolvedAgent(st, sessionID, agent)
  const effective = await guardedTaskDispatchBody(st, sessionID, agent, prompt, description)
  // A timeout resume appended its warning line: write the effective prompt
  // back so the dispatched child actually receives it (the guard already
  // re-stamped the tamper anchor for the mutated prompt).
  if (effective !== prompt && event.input) event.input.prompt = effective
  return
}

/**
 * Stamps the planner dispatch's admit-time bookkeeping at the single
 * admitted-dispatch exit: the plan file names the delivered plan lands
 * under (the delivery layer's row-name candidates), and the freshness
 * anchor the planner-plan presence gate compares the plan rows against.
 * Stamped here, not at dispatch attempt, so a planner re-dispatch a guard
 * refuses (a leg cap or the dispatch budget) moves neither: the plan a
 * previous admitted round recorded stays fresh to the presence gate.
 * Bounded by boundTargets/boundDispatches.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching parent session.
 * @param agent The resolved agent name.
 * @param prompt The effective dispatch prompt.
 */
function stampPlannerDispatchBody(
  st: DispatchGuardState,
  sessionID: string,
  agent: string,
  prompt: string,
): void {
  if (agent !== st.config.agents.planner) return
  st.plannerPlanTarget.set(sessionID, st.gates.promptPlanNames(prompt))
  st.plannerDispatchAt.set(sessionID, Date.now())
  st.boundTargets()
  st.boundDispatches()
}

/**
 * The single admitted-dispatch exit: advance the loop counters (the check
 * half ran at guard entry; a refusal never reaches this line, so blocked
 * attempts draw down nothing), stamp the planner dispatch's admit-time
 * bookkeeping, then journal the dispatch at guard exit. Both halves stay
 * paired here so the metering can never run without its journal entry nor
 * the other way around. The waiver verdict is threaded in from the budget
 * guard's admission-time snapshot: the commit never re-reads the waiver,
 * because a later guard (the reviewer gate) may have consumed it in between.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param agent The resolved agent name.
 * @param prompt The effective dispatch prompt (the planner arm's plan-name
 *     candidates source).
 * @param description The trace-gated dispatch description.
 * @param waived The budget guard's admission-time waiver-exemption verdict.
 */
function allowDispatchBody(
  st: DispatchGuardState,
  sessionID: string,
  agent: string,
  prompt: string,
  description: string,
  waived: boolean,
  promptHash: string,
): void {
  stampPlannerDispatchBody(st, sessionID, agent, prompt)
  st.gates.countDispatch(sessionID, st.ledger, agent, waived)
  st.recordDispatch(sessionID, agent, description, false, promptHash)
}

/**
 * A task dispatch's pre-guard budget half: the per-leg and total-dispatch
 * budget guard. The plan-gate once-grant is consumed only inside the
 * executor branch (after maintenance classification), so a dispatch that
 * rides the maintenance path never burns a user's one-shot approval it never
 * needed, and a blocked dispatch cannot consume the grant (the budget guard
 * runs first; a BlockError from it propagates to the caller's settle).
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param agent The resolved agent name.
 * @returns The budget guard's waiver-exemption verdict.
 */
function dispatchBudgetBody(st: DispatchGuardState, sessionID: string, agent: string): boolean {
  return st.gates.guardDispatchBudget(sessionID, st.ledger, agent)
}

/**
 * Consumes the executor's plan-gate once-grant when one is pending and this
 * is an executor dispatch, and reports whether the dispatch is thereby
 * admitted. A once-granted human approval (from a `permission.replied`
 * reply) grants exactly ONE EXECUTOR dispatch past the plan gate and is
 * cleared immediately, so a stale grant cannot outlive the single dispatch
 * it was given for. Scoped to the executor dispatch class: the grant exists
 * solely to release the plan-gate block, so any other agent leaves it
 * pending and still runs its own guards. execute.before consults only
 * hasPlanVerdict / pendingOnceGrant: never humanApproval, which is
 * provenance only.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param agent The resolved agent name.
 * @returns True when the once-grant was consumed (the dispatch is admitted).
 */
function consumePlanGrantBody(st: DispatchGuardState, sessionID: string, agent: string): boolean {
  if (
    agent === st.config.agents.executor &&
    st.ledger.state(sessionID).pendingOnceGrant.plan !== ""
  ) {
    // Consume the plan-gate once grant (a `permission.replied` `once`):
    // clears just `.plan` so a landing `.landing` grant, if any, survives
    // for the push it was given for.
    st.ledger.state(sessionID).pendingOnceGrant.plan = ""
    return true
  }
  return false
}

/**
 * Bumps the parent's reviewer-dispatch attempt counter and returns it: the
 * attempt number the decision-time journal fallback scopes its
 * once-per-attempt memo with (each refused dispatch attempt re-reads; a
 * same-attempt retry does not). Bounded through the shared task-window
 * bound, so the attempt counter and the fallback memo always evict
 * together.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching parent session.
 * @returns The bumped attempt number (1 on the parent's first dispatch).
 */
function nextReviewerAttempt(st: DispatchGuardState, sessionID: string): number {
  const attempt = (st.reviewerDispatchAttempts.get(sessionID) ?? 0) + 1
  st.reviewerDispatchAttempts.set(sessionID, attempt)
  st.boundTaskWindows()
  return attempt
}

/**
 * Decision-time re-check for a reviewer dispatch: edges may have resolved
 * since the last promotion opportunity (a session.get lookup, a stream
 * event); re-runs the correlation against the fully resolved ledger at the
 * exact moment of enforcement, repairing from the shared journal when the
 * in-memory maps hold neither the child's execution nor its edge (another
 * instance journaled them after this instance booted), then lets the guard
 * name what it searched when it refuses.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 */
function reviewerDecisionRecheckBody(
  st: DispatchGuardState,
  sessionID: string,
  agent: string,
): void {
  st.promoteOnEvidence(sessionID, nextReviewerAttempt(st, sessionID))
  st.gates.guardReviewerDispatch(sessionID, st.ledger, agent, st.evidenceSearch(sessionID))
}

/**
 * The executor's plan/decomposition guards: resolves the project dir,
 * enforces the plan-approval gate against it, then the decomposition
 * requirement.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param prompt The dispatch prompt.
 */
async function enforceExecutorGatesBody(
  st: DispatchGuardState,
  sessionID: string,
  prompt: string,
): Promise<void> {
  const dir = await st.resolveProjectDir(sessionID)
  st.gates.enforcePlanApproval(sessionID, dir, st.ledger, prompt)
  st.gates.enforceDecomposition(sessionID, prompt, dir, st.ledger)
}

/**
 * Runs the repo's `scripts/check-markers.mjs` guard: the marker-drift CI
 * check, executed against the project's current tree. A missing script, a
 * non-zero exit, or a run exceeding the 10s spawn timeout fails the guard
 * (fail closed: a timed-out spawn reports `status === null`), a
 * marker-validated surface then cannot qualify for a maintenance dispatch.
 * @param projectDir The project directory to run the guard in.
 * @returns True when the guard exists and passes.
 */
function markerGuardPasses(projectDir: string): boolean {
  const script = path.join(projectDir, "scripts", "check-markers.mjs")
  if (!fs.existsSync(script)) return false
  const r = spawnSync(process.execPath, [script], {
    cwd: projectDir,
    encoding: "utf8",
    timeout: 10_000,
  })
  return r.status === 0
}

/**
 * Lists the working-tree's changed files: tracked modifications/staging
 * (`git diff --name-only HEAD`) plus untracked non-ignored files (`git
 * ls-files --others --exclude-standard`: gitignored plan files stay out,
 * so a progress-only plan edit never disqualifies). Any probe failure (git
 * absent, unborn HEAD, non-zero exit) returns null: the caller treats that
 * as ineligible (fail closed).
 * @param projectDir The repository directory to probe.
 * @returns The repo-relative changed paths, or null on probe failure.
 */
function gitWorkingTreeFiles(projectDir: string): string[] | null {
  const diff = spawnSync("git", ["diff", "--name-only", "HEAD"], {
    cwd: projectDir,
    encoding: "utf8",
  })
  const untracked = spawnSync("git", ["ls-files", "--others", "--exclude-standard"], {
    cwd: projectDir,
    encoding: "utf8",
  })
  if (diff.error || diff.status !== 0 || untracked.error || untracked.status !== 0) return null
  return [...diff.stdout.split("\n"), ...untracked.stdout.split("\n")].filter(
    (s) => s.trim() !== "",
  )
}

/**
 * Approval freshness for a maintenance dispatch: the session must carry a
 * live bound approval (verdict + bound plan + key), the prompt must declare
 * maintenance scope for that plan, and the bound approval must still cover
 * the plan's CURRENT spec region (same spec-slice key shape as capture and
 * reconcile: one extractor; a spec edit reconcile has not yet observed, or
 * an unresolvable binding, is stale; fail closed).
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param prompt The dispatch prompt text.
 * @returns The approved plan name and its project dir, or null when the
 *     dispatch is ordinary work.
 */
async function maintenanceApprovalFresh(
  st: DispatchGuardState,
  sessionID: string,
  prompt: string,
): Promise<{ plan: string; dir: string } | null> {
  const s = st.ledger.state(sessionID)
  // The maintenance path skips plan-reviewer *re*-approval: it requires a
  // live bound approval to skip at all. No verdict, no bound plan, or a
  // stale one (already dropped by reconcile) is ordinary work.
  if (!s.hasPlanVerdict || s.approvedPlanKey === "") return null
  const plan = s.approvedPlan
  if (!maintenanceDeclared(prompt, plan, st.gates.promptPlanNames(prompt))) return null
  const dir = await st.resolveProjectDir(sessionID)
  if (st.gates.planApprovalBinding(dir, [plan])?.key !== s.approvedPlanKey) return null
  return { plan, dir }
}

/**
 * The whole-diff eligibility probe for a maintenance dispatch: lists the
 * working-tree's changed files, runs the marker guard only when a
 * marker-validated surface is touched, and applies the pure eligibility
 * rules.
 * @param st The dispatch-guard state.
 * @param dir The session's project directory.
 * @returns True when every touched file is an allowed surface.
 */
function maintenanceDiffAllowed(st: DispatchGuardState, dir: string): boolean {
  const files = gitWorkingTreeFiles(dir)
  const needsGuard = files !== null && files.some(maintenanceMarkerSensitive)
  return maintenanceDiffEligible(files, needsGuard ? markerGuardPasses(dir) : false)
}

/**
 * Meters one admitted-scope maintenance dispatch against the per-plan cap:
 * under the cap, a slot is consumed and the admitted row journaled; at the
 * cap, the capped attempt row is journaled and nothing is consumed.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param plan The maintenance dispatch's active plan.
 * @returns `"admit"` (a slot was consumed) or `"capped"` (the caller
 *     escalates like any blocked dispatch).
 */
function meterMaintenanceCap(
  st: DispatchGuardState,
  sessionID: string,
  plan: string,
): "admit" | "capped" {
  const count = st.maintenanceCounts.get(plan) ?? 0
  if (count >= MAINTENANCE_MAX_PER_PLAN) {
    st.journaler.journal({ type: "maintenance", sessionID, plan, capped: true })
    return "capped"
  }
  st.maintenanceCounts.set(plan, count + 1)
  st.boundMaintenanceCounts()
  st.journaler.journal({ type: "maintenance", sessionID, plan, capped: false })
  return "admit"
}

/**
 * Classifies an executor dispatch as maintenance or ordinary work, and
 * meters the per-plan maintenance cap. Returns `"admit"` (an admitted
 * `{type:"maintenance", capped:false}` row was journaled and a cap slot
 * consumed), `"capped"` (the `capped:true` attempt row was journaled; the
 * caller escalates like any blocked dispatch), or `"ordinary"` (the
 * ordinary gates apply). Any internal error fails open to `"ordinary"` with
 * a journaled error entry: classification must never block a dispatch by
 * itself; the ordinary gates still run.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param prompt The dispatch prompt text.
 * @returns The classification verdict.
 */
async function classifyMaintenanceDispatchBody(
  st: DispatchGuardState,
  sessionID: string,
  prompt: string,
): Promise<"admit" | "capped" | "ordinary"> {
  try {
    const fresh = await maintenanceApprovalFresh(st, sessionID, prompt)
    if (fresh === null) return "ordinary"
    if (!maintenanceDiffAllowed(st, fresh.dir)) return "ordinary"
    return meterMaintenanceCap(st, sessionID, fresh.plan)
  } catch (e) {
    st.journaler.journal({ type: "error", sessionID, error: `maintenance classification: ${e}` })
    return "ordinary"
  }
}

/**
 * Escalates a cap-exceeded maintenance dispatch: journals the
 * `maintenance-capped` blocked row and throws the deliberate
 * `BLOCKED by turnstile:` error (the ordinary block vocabulary, so the
 * caller's settle stamps and re-throws it like any guard block).
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param plan The plan whose cap is spent.
 */
function maintenanceCappedBlockBody(
  st: DispatchGuardState,
  sessionID: string,
  plan: string,
): never {
  st.journaler.journal({
    type: "blocked",
    sessionID,
    agent: st.config.agents.executor,
    reason: "maintenance-capped",
    plan,
  })
  throw new BlockError(
    `BLOCKED by turnstile: the maintenance dispatch cap (${MAINTENANCE_MAX_PER_PLAN}) is spent ` +
      `for plan "${plan}": dispatch the ${st.config.agents.planReviewer} subagent for a ` +
      `re-review, or obtain an explicit user waiver (a user prompt this task must contain ` +
      `the literal marker '${st.config.waiverMarker}' followed by the user's words).`,
    "plan-gate",
  )
}

/**
 * The loop-suspension dispatch guard: when the session's live cycle for the
 * kind has reached the configured threshold, journals the `loop-suspended`
 * and `blocked` rows and throws the deliberate block naming the target,
 * count, threshold, and what kept failing. A waiver covering the kind's
 * stage exempts the guard.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param kind The suspended loop kind (`test` or `review`).
 * @param edge The session's registered parent (undefined when none).
 * @param s The parent's gate state (waiver read + block message).
 */
function guardLoopSuspension(
  st: DispatchGuardState,
  sessionID: string,
  kind: "test" | "review",
  edge: string | undefined,
  s: GateState,
): void {
  if (!st.config.loopGuard.enabled) return
  const threshold = st.config.loopGuard[kind].threshold
  const agent = kind === "test" ? st.config.agents.executor : st.config.agents.reviewer
  if (waiverCovers(s, [agent])) return
  const cycle = st.loopGuard.cycle(kind, sessionID)
  if (cycle === null || cycle.count < threshold) return
  st.journaler.journal({
    type: "loop-suspended",
    sessionID,
    agent,
    kind,
    target: cycle.target,
    cycles: cycle.count,
    threshold,
  })
  st.journaler.journal({
    type: "blocked",
    sessionID,
    agent,
    reason: "loop-suspended",
    kind,
    target: cycle.target,
    cycles: cycle.count,
  })
  throw new BlockError(
    loopSuspendedBlockMessage(st.config, kind, cycle.text, cycle.count, threshold, edge, s),
    "loop-guard",
  )
}

/**
 * Runs the loop-suspension guard wrapped fail-open: an internal error
 * journals and falls through (dispatch allowed): only the deliberate
 * block rethrows for the outer fail-open catch.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param kind The suspended loop kind (`test` or `review`).
 */
function loopSuspensionFailOpen(
  st: DispatchGuardState,
  sessionID: string,
  kind: "test" | "review",
): void {
  try {
    guardLoopSuspension(
      st,
      sessionID,
      kind,
      st.ledger.childToParent.get(sessionID),
      st.ledger.state(sessionID),
    )
  } catch (e) {
    if (e instanceof BlockError) throw e
    st.journaler.journal({ type: "error", sessionID, error: `loop-guard: ${e}` })
  }
}

/**
 * The executor branch of the guard chain: maintenance classification first
 * (an admitted dispatch is allowed without touching the plan gates; a capped
 * one escalates), then the deferred plan-gate once-grant consume (an
 * ordinary dispatch released by the grant skips the gates), then the
 * plan/decomposition guards.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param agent The resolved agent name.
 * @param prompt The dispatch prompt.
 * @param description The trace-gated dispatch description.
 * @param waived The budget guard's waiver-exemption verdict.
 * @returns True when the dispatch was admitted inside this arm (the caller
 *     returns without the ordinary admit exit).
 */
async function guardExecutorDispatch(
  st: DispatchGuardState,
  sessionID: string,
  agent: string,
  prompt: string,
  description: string,
  waived: boolean,
  promptHash: string,
): Promise<boolean> {
  const maintenance = await classifyMaintenanceDispatchBody(st, sessionID, prompt)
  if (maintenance === "admit") {
    allowDispatchBody(st, sessionID, agent, prompt, description, waived, promptHash)
    return true
  }
  if (maintenance === "capped") {
    maintenanceCappedBlockBody(st, sessionID, st.ledger.state(sessionID).approvedPlan)
  }
  // Test-kind loop suspension: a maintenance admit never reaches this line;
  // a waiver-covered executor dispatch is exempted inside the guard.
  loopSuspensionFailOpen(st, sessionID, "test")
  if (consumePlanGrantBody(st, sessionID, agent)) {
    allowDispatchBody(st, sessionID, agent, prompt, description, waived, promptHash)
    return true
  }
  await enforceExecutorGatesBody(st, sessionID, prompt)
  return false
}

/**
 * The dormant-until-engaged arm of a task dispatch: a dormant session's
 * dispatch is allowed without touching the plan gates, except an actual
 * planner dispatch, which engages the pipeline first (R2's dispatch trigger).
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param agent The resolved agent name.
 * @param prompt The effective dispatch prompt.
 * @param description The trace-gated dispatch description.
 * @returns True when the dispatch was settled inside this arm (the caller
 *     returns without running the guard chain).
 */
function dormantDispatchArm(
  st: DispatchGuardState,
  sessionID: string,
  agent: string,
  prompt: string,
  description: string,
  promptHash: string,
): boolean {
  if (st.enforcementArmed(sessionID)) return false
  const s = st.ledger.state(sessionID)
  if (agent === st.config.agents.planner && !s.engaged) {
    s.engaged = true
    st.journalEngagement(sessionID, true, "dispatch-request")
    // Fall through to the full guard chain: the planner dispatch that
    // armed enforcement is itself governed.
    return false
  }
  allowDispatchBody(st, sessionID, agent, prompt, description, false, promptHash)
  if (isReviewerAgent(st.config.agents, agent)) {
    // Symmetry with the engaged path: the ensemble counter and its journal
    // entry live outside countDispatch, so the dormant arm must count the
    // reviewer leg explicitly or a mid-task engagement drop wedges the
    // landing gate (reviewerDispatches stays 0 at APPROVE time).
    st.gates.countReviewerEnsemble(sessionID, st.ledger, agent)
  }
  return true
}

/**
 * Arms the user-review pause at planner-dispatch admit time: a planner
 * dispatch is the moment a plan-writing round begins, so the pause survives
 * the next prompt boundary regardless of task-scope reset (the flag is in
 * the `carryStickyFlags` set). Inert unless `planUserReview` is on; a
 * re-plan re-arms naturally (an already-pending flag journals nothing).
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 */
function armPlanReviewBody(st: DispatchGuardState, sessionID: string): void {
  if (!st.config.planUserReview) return
  const s = st.ledger.state(sessionID)
  if (s.planReviewPending) return
  s.planReviewPending = true
  st.journaler.journal({ type: "plan-review", sessionID, action: "pause" })
}

/**
 * The user-review pause arm for a plan-reviewer dispatch: while the pending
 * flag holds (and `planUserReview` is on), the dispatch is blocked with a
 * deliberate `BLOCKED by turnstile:` error naming the plan store and both
 * literals: fail-toward-strict, consistent with the plan-approval gate it
 * precedes. Returns without throwing when the feature is off or nothing is
 * pending; otherwise journals the blocked row and throws (never returns
 * normally while pending).
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 */
function planReviewPendingBlockBody(st: DispatchGuardState, sessionID: string): void {
  if (!st.config.planUserReview) return
  if (!st.ledger.state(sessionID).planReviewPending) return
  st.journaler.journal({
    type: "blocked",
    sessionID,
    agent: st.config.agents.planReviewer,
    reason: "plan-review-pending",
  })
  throw new BlockError(
    `BLOCKED by turnstile: user plan review is enabled (planUserReview) and the planner ` +
      `recorded a plan for this task in the turnstile plan store. Present the plan to ` +
      `the user for review; plan changes go back through the planner. Dispatch this ` +
      `${st.config.agents.planReviewer} only after the user's OWN prompt contains ` +
      `${st.config.planReviewAcceptMarker} (accept; the plan is accepted as recorded in ` +
      `the plan store), or ${st.config.planReviewRejectMarker} to abort/regenerate ` +
      `without a reviewer round. Do not fabricate or relay these markers.`,
    "plan-gate",
  )
}

/**
 * Decides whether a pending question has aged past its configured timeout.
 * Pure so the timeout decision is testable without a clock.
 * @param openedAt Epoch ms the question was opened (0 = no clock).
 * @param now Epoch ms now.
 * @param minutes The configured timeout in minutes (0 = never times out).
 * @returns True when the timeout is armed, the clock is known, and the age
 *     exceeds the timeout.
 */
function questionTimedOut(openedAt: number, now: number, minutes: number): boolean {
  return minutes > 0 && openedAt > 0 && now - openedAt > minutes * 60_000
}

/**
 * The question-pause stamp key: the parent joined with the question's open
 * time. Keying by the open time (not the parent alone) keeps a re-asked
 * question's block state separate from a previous question's, so a stale
 * entry can never pre-answer a new question.
 * @param sessionID The dispatching parent session.
 * @param openedAt Epoch ms the pending question was opened.
 * @returns The composite stamp key.
 */
function questionBlockKey(sessionID: string, openedAt: number): string {
  return `${sessionID}\u0000${openedAt}`
}

/**
 * The timeout-resume arm: clears the pending question, journals the
 * `timeout` row, and returns the dispatch prompt with the warning line
 * appended (the caller writes the effective prompt back to the host input).
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param blockKey The question's block stamp key (cleared with the pause).
 * @param s The parent's gate state (mutated: both question fields clear).
 * @param prompt The dispatch prompt.
 * @returns The warning-appended dispatch prompt.
 */
function questionTimeoutResumeBody(
  st: DispatchGuardState,
  sessionID: string,
  blockKey: string,
  s: GateState,
  prompt: string,
): string {
  const question = s.questionPending
  s.questionPending = ""
  s.questionOpenedAt = 0
  st.questionBlocks.delete(blockKey)
  st.journaler.journal({ type: "question", sessionID, action: "timeout" })
  return (
    `${prompt}\n[turnstile] question timed out unanswered; resuming: ` +
    `the executor's question was: ${question}`
  )
}

/**
 * The answer-capture arm: this dispatch's prompt IS the answer relayed from
 * the user after the deliberate block. Clears both question fields, deletes
 * the block stamp, journals the `answer` row (first 200 chars of the
 * prompt), and returns the prompt verbatim.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param blockKey The question's block stamp key (cleared with the pause).
 * @param s The parent's gate state (mutated: both question fields clear).
 * @param prompt The dispatch prompt.
 * @returns The dispatch prompt, verbatim.
 */
function questionAnswerBody(
  st: DispatchGuardState,
  sessionID: string,
  blockKey: string,
  s: GateState,
  prompt: string,
): string {
  s.questionPending = ""
  s.questionOpenedAt = 0
  st.questionBlocks.delete(blockKey)
  st.journaler.journal({
    type: "question",
    sessionID,
    action: "answer",
    answer: prompt.slice(0, 200),
  })
  return prompt
}

/**
 * The executor-question pause arm for ANY task dispatch while a question is
 * pending. The first dispatch after the question opened is blocked with a
 * deliberate `BLOCKED by turnstile:` error naming the question (the
 * orchestrator relays it to the user); the next dispatch after that block is
 * the user-relayed answer: both fields clear, an `answer` row journals, and
 * the dispatch proceeds with the prompt verbatim. A pending question aged
 * past `questionTimeoutMinutes` resolves per `questionTimeoutAction`:
 * `resume` clears the pause, journals `timeout`, and proceeds with a warning
 * line appended to the dispatch prompt; `hold` keeps blocking. Returns the
 * (possibly warning-appended) prompt to dispatch; throws only the
 * deliberate block.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param agent The resolved agent name (the blocked row's agent).
 * @param prompt The dispatch prompt.
 * @returns The effective dispatch prompt (warning-appended on a timeout
 *     resume; otherwise verbatim).
 */
function questionPendingBlockBody(
  st: DispatchGuardState,
  sessionID: string,
  agent: string,
  prompt: string,
): string {
  const s = st.ledger.state(sessionID)
  if (s.questionPending === "") return prompt
  const blockKey = questionBlockKey(sessionID, s.questionOpenedAt)
  if (questionTimedOut(s.questionOpenedAt, Date.now(), st.config.questionTimeoutMinutes)) {
    if (st.config.questionTimeoutAction === "resume") {
      return questionTimeoutResumeBody(st, sessionID, blockKey, s, prompt)
    }
  } else if (st.questionBlocks.has(blockKey)) {
    return questionAnswerBody(st, sessionID, blockKey, s, prompt)
  }
  st.questionBlocks.add(blockKey)
  st.journaler.journal({ type: "blocked", sessionID, agent, reason: "question-pending" })
  throw new BlockError(
    `BLOCKED by turnstile: the executor asked a question and the pipeline is paused ` +
      `until you answer. Relay the decision by re-dispatching with the answer as the ` +
      `dispatch prompt, or cancel with ${st.config.questionCancelMarker} in your own ` +
      `prompt. The executor's question was: ${s.questionPending}`,
    "question-pause",
  )
}

/**
 * Guard-and-meter-and-journal section of a task dispatch: the budget guard,
 * the reviewer evidence guard, and the executor branch, then the counters
 * advance and the dispatch entry is recorded at the admitted exit (a blocked
 * attempt draws down nothing; stamped `blocked:true` only on a deliberate
 * BlockError, which is re-thrown for the outer fail-open catch). The
 * dispatch prompt's sha256-16 is computed once here and threaded through
 * every admit/block exit, and recorded per child for the delivery-time
 * tamper check.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param agent The resolved agent name.
 * @param prompt The dispatch prompt.
 * @param description The trace-gated dispatch description.
 * @returns The effective dispatch prompt: verbatim, or the timeout-resume
 *     warning appended (the caller writes it back to the host dispatch
 *     input so the child actually receives it).
 */
async function guardedTaskDispatchBody(
  st: DispatchGuardState,
  sessionID: string,
  agent: string,
  prompt: string,
  description: string,
): Promise<string> {
  let waived = false
  let promptHash = sha256Hex16(prompt)
  // Tamper-check anchor keyed parent + agent (concurrent dispatches stay
  // distinct); bounded like the other per-session maps.
  st.dispatchPromptHashes.set(dispatchStampKey(sessionID, agent), promptHash)
  evictTo(st.dispatchPromptHashes, st.config.maxSessions)
  try {
    if (dormantDispatchArm(st, sessionID, agent, prompt, description, promptHash)) return prompt
    waived = dispatchBudgetBody(st, sessionID, agent)
    if (isReviewerAgent(st.config.agents, agent)) {
      // Review-kind loop suspension sits before the evidence recheck: a
      // wedged review loop is named before the recheck runs.
      loopSuspensionFailOpen(st, sessionID, "review")
      reviewerDecisionRecheckBody(st, sessionID, agent)
    }
    // The planner-plan presence gate runs first (a plan the store never
    // received is the recording gap, not a review pause), then the
    // user-review pause, whose message presumes a recorded plan. Both sit
    // after the reviewer recheck and before the executor branch; unreachable
    // while dormant (arming implies engagement).
    // Fail-open: only the deliberate blocks throw.
    if (agent === st.config.agents.planReviewer) {
      await planStorePresenceFailOpen(st, sessionID, prompt)
      // The recovery-gap echo: the presence gate's echo skips a session
      // whose planner dispatch anchor a task-scope reset deleted, while the
      // user-review pause stays sticky across that boundary. The gate's own
      // echo only runs for a session with an anchor (the gate is
      // anchor-scoped), so this second call covers the anchor-less shape
      // with the same unconditional write: a prompt naming an existing row
      // supersedes it in place, stale or fresh.
      if (st.plannerDispatchAt.get(sessionID) === undefined) {
        await ingestPlanEchoFailOpen(st, sessionID, prompt)
      }
      planReviewPauseFailOpen(st, sessionID)
    }
    // The question pause covers every pipeline dispatch (block, then the
    // user-relayed answer); unreachable while dormant. Fail-open likewise.
    const answered = questionPauseFailOpen(st, sessionID, agent, prompt)
    if (answered !== prompt) {
      prompt = answered
      promptHash = restampMutatedPrompt(st, sessionID, agent, prompt)
    }
    return await admitAfterPauses(st, sessionID, agent, prompt, description, waived, promptHash)
  } catch (e) {
    if (st.dispatchBlockOutcome(e, sessionID, agent, prompt, description, waived, promptHash)) {
      return prompt
    }
    throw e
  }
}

/**
 * The post-pause admit path: the executor branch (plan-approval,
 * decomposition, and executor-specific gates) and the planner's plan-review
 * arm, then the single admitted-dispatch exit. Split from
 * `guardedTaskDispatchBody` so the guard chain and the admit exits stay
 * readable side by side.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param agent The resolved agent name.
 * @param prompt The effective dispatch prompt.
 * @param description The trace-gated dispatch description.
 * @param waived The budget guard's admission-time waiver-exemption verdict.
 * @param promptHash The effective prompt's sha256-16.
 * @returns The effective dispatch prompt (verbatim here; the parameter
 *     threads through for a uniform exit shape).
 */
async function admitAfterPauses(
  st: DispatchGuardState,
  sessionID: string,
  agent: string,
  prompt: string,
  description: string,
  waived: boolean,
  promptHash: string,
): Promise<string> {
  if (
    agent === st.config.agents.executor &&
    (await guardExecutorDispatch(st, sessionID, agent, prompt, description, waived, promptHash))
  ) {
    return prompt
  }
  if (agent === st.config.agents.planner) planReviewArmFailOpen(st, sessionID)
  allowDispatchBody(st, sessionID, agent, prompt, description, waived, promptHash)
  return prompt
}

/**
 * Re-stamps the tamper anchor for a mutated dispatch prompt: a timeout
 * resume appended its warning line to the dispatched prompt, so the
 * delivery-time echo check (tool-hooks-after) and the dispatch entry must
 * hash the effective prompt, not the original.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param agent The resolved agent name.
 * @param prompt The effective (mutated) dispatch prompt.
 * @returns The effective prompt's sha256-16 (the new anchor value).
 */
function restampMutatedPrompt(
  st: DispatchGuardState,
  sessionID: string,
  agent: string,
  prompt: string,
): string {
  const promptHash = sha256Hex16(prompt)
  st.dispatchPromptHashes.set(dispatchStampKey(sessionID, agent), promptHash)
  return promptHash
}

/**
 * Runs the question pause wrapped fail-open: an internal error journals and
 * falls through (dispatch allowed, prompt verbatim): only the deliberate
 * block rethrows for the outer fail-open catch.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param agent The resolved agent name.
 * @param prompt The dispatch prompt.
 * @returns The effective dispatch prompt (see questionPendingBlockBody).
 */
function questionPauseFailOpen(
  st: DispatchGuardState,
  sessionID: string,
  agent: string,
  prompt: string,
): string {
  try {
    return questionPendingBlockBody(st, sessionID, agent, prompt)
  } catch (e) {
    if (e instanceof BlockError) throw e
    st.journaler.journal({ type: "error", sessionID, error: `question pause: ${e}` })
    return prompt
  }
}

/**
 * Runs the planner-plan presence gate wrapped fail-open: a session whose
 * parent never dispatched a planner in the current task scope returns
 * immediately (behavior unchanged); otherwise the gate decides against the
 * project dir and the prompt's plan candidates. An internal error journals
 * and falls through (dispatch allowed): only the deliberate block rethrows
 * for the outer fail-open catch.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param prompt The dispatch prompt.
 */
async function planStorePresenceFailOpen(
  st: DispatchGuardState,
  sessionID: string,
  prompt: string,
): Promise<void> {
  try {
    const plannerDispatchAt = st.plannerDispatchAt.get(sessionID)
    if (plannerDispatchAt === undefined) return
    const projectDir = await st.resolveProjectDir(sessionID)
    const candidates = [
      ...new Set([
        ...st.gates.promptPlanNames(prompt),
        ...(st.plannerPlanTarget.get(sessionID) ?? []),
      ]),
    ]
    st.gates.enforcePlannerPlanRecorded(
      sessionID,
      projectDir,
      plannerDispatchAt,
      candidates,
      prompt,
    )
  } catch (e) {
    if (e instanceof BlockError) throw e
    st.journaler.journal({ type: "error", sessionID, error: `plan-store gate: ${e}` })
  }
}

/**
 * Ingests the dispatch prompt's fenced plan echo for a session whose
 * planner dispatch anchor is gone, wrapped fail-open: the presence gate's
 * echo skips exactly this session (a task-scope reset deletes the anchor
 * while the user-review pause stays sticky), so a recovery plan-reviewer
 * dispatch's plan would otherwise never reach the store. An internal error
 * journals and falls through (dispatch allowed); only the deliberate blocks
 * rethrow.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 * @param prompt The dispatch prompt.
 */
async function ingestPlanEchoFailOpen(
  st: DispatchGuardState,
  sessionID: string,
  prompt: string,
): Promise<void> {
  try {
    const projectDir = await st.resolveProjectDir(sessionID)
    const candidates = [
      ...new Set([
        ...st.gates.promptPlanNames(prompt),
        ...(st.plannerPlanTarget.get(sessionID) ?? []),
      ]),
    ]
    ingestPlanEcho(st.journaler, projectDir, candidates, prompt)
  } catch (e) {
    st.journaler.journal({ type: "error", sessionID, error: `plan echo: ${e}` })
  }
}
/**
 * Runs the plan-reviewer user-review pause wrapped fail-open: an internal
 * error journals and falls through (dispatch allowed): only the deliberate
 * block rethrows for the outer fail-open catch.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 */
function planReviewPauseFailOpen(st: DispatchGuardState, sessionID: string): void {
  try {
    planReviewPendingBlockBody(st, sessionID)
  } catch (e) {
    if (e instanceof BlockError) throw e
    st.journaler.journal({ type: "error", sessionID, error: `plan-review gate: ${e}` })
  }
}

/**
 * Arms the plan-review pause for a planner dispatch wrapped fail-open: an
 * internal error journals and falls through (dispatch allowed). The arm
 * body never throws a deliberate block today; if it ever does, the error is
 * journaled like any other internal failure rather than blocking.
 * @param st The dispatch-guard state.
 * @param sessionID The dispatching session ID.
 */
function planReviewArmFailOpen(st: DispatchGuardState, sessionID: string): void {
  try {
    armPlanReviewBody(st, sessionID)
  } catch (e) {
    st.journaler.journal({ type: "error", sessionID, error: `plan-review arm: ${e}` })
  }
}

/**
 * Creates the dispatch-guard concern bound to the factory's shared state.
 * The bodies live at module level; the factory only builds the state object.
 * @param st The dispatch-guard state (see {@link DispatchGuardState}).
 * @returns The dispatch-guard methods the shared context exposes.
 */
export function createDispatchGuard(st: DispatchGuardState): {
  handleTaskDispatch(event: ToolHookEvent): Promise<void>
  guardedTaskDispatch(
    sessionID: string,
    agent: string,
    prompt: string,
    description: string,
  ): Promise<string>
  allowDispatch(
    sessionID: string,
    agent: string,
    prompt: string,
    description: string,
    waived: boolean,
    promptHash: string,
  ): void
} {
  return {
    handleTaskDispatch: (event) => handleTaskDispatchBody(st, event),
    guardedTaskDispatch: (sessionID, agent, prompt, description) =>
      guardedTaskDispatchBody(st, sessionID, agent, prompt, description),
    allowDispatch: (sessionID, agent, prompt, description, waived, promptHash) =>
      allowDispatchBody(st, sessionID, agent, prompt, description, waived, promptHash),
  }
}
