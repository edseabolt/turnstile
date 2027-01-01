/**
 * @fileoverview Claude Code two-gate minimal profile: the plan gate (a
 * PreToolUse deny on an Agent/task dispatch while the plan store holds a
 * plan row that lacks approval) and the review gate (child result/stop marker capture with a
 * size-banded transcript fallback and a stop surface that never blocks: the
 * Stop hook fires for the parent session, which has no marker of its own).
 * The plan gate reuses the shared DB-backed plan store (`src/gates/plans-store.ts`)
 * for its plan-row scan; the marker regexes are imported from
 * `src/markers/markers.ts`, never duplicated. Both gates return
 * `GateVerdict`s: a deliberate `BlockError` maps to a block verdict (the
 * core's before-phase mapping); every internal error is journaled and
 * allows (fail-open).
 */
import { BlockError } from "../../gates/gates.ts"
import {
  bindingForScan,
  contentKeyPlanMatches,
  issueNumberPlanMatches,
  planEchoTextForScan,
  promptPlanNames,
  referencedPlans,
} from "../../gates/plan-gate-status.ts"
import { plannerPlanUnrecordedMessage } from "../../gates/plan-gate-enforce.ts"
import { stripEchoedMarkerLines } from "../../markers/gate-markers-parse.ts"
import {
  carriesPlanShape,
  createPlansScanCache,
  planEchoKeys,
  planEchoTarget,
  PLANNER_DELIVERY_DROPPED,
  planStoreHoldsPlans,
  resolvePlanRowName,
  type PlansScan,
  type PlansStorePort,
} from "../../gates/plans-store.ts"
import type { JournalStore } from "../../journal/store.ts"
import type { DurablePlanApprovalState } from "../../state/ledger.ts"
import { CC_HARNESS } from "./db-state.ts"
import {
  GATE_RE,
  VERDICT_RE,
  gateResultOf,
  normalizeMarker,
  verdictResultOf,
} from "../../markers/markers.ts"
import { ALLOW } from "../core.ts"
import type { GateVerdict, HarnessEvent } from "../core.ts"
import type { TranscriptStat } from "./identity.ts"
import type { ShimTelemetryRow } from "./shim.ts"

/** The largest child payload band parsed directly: 30 KB in bytes. */
export const CC_CAPTURE_MAX_BYTES = 30 * 1024

/**
 * The durable plan-approval port the plan gate probes and the approval
 * captures record through. Structurally satisfied by the ledger's
 * `createApprovalStore` return (the shared durable store boundary owns the
 * sanitize, parse, scope, and key-scheme logic); the narrower shape keeps
 * the adapter decoupled from the full ledger.
 */
export interface CcApprovalStore {
  /**
   * Probes the durable approval store for a plan identity. The trailing
   * `sessionID` and `opts` parameters mirror the ledger's signature; the
   * plan gate probes read-only (`opts.rekey: false`), so no write can nest
   * inside a hook cycle's write unit.
   */
  planApprovalState(
    name: string,
    key: string,
    wholeKey: string,
    projectDir: string,
    sessionID?: string,
    opts?: { rekey?: boolean },
  ): DurablePlanApprovalState
  /** Records a durable, project-scoped approval for a plan identity;
   *  `provenance` is who approved it ("human" or "reviewer"). */
  recordPlanApprovalDurable(
    name: string,
    key: string,
    projectDir: string,
    provenance?: "human" | "reviewer",
  ): void
}

/**
 * The deps the plan gate reads. The approved-plan name is the session's
 * recorded approval (captured by the review gate's verdict credit); an
 * empty string means nothing is approved.
 */
export interface PlanGateDeps {
  /** The plan-store scan cache (the project's plan rows, DB-backed). */
  plans: { get(projectDir: string): PlansScan }
  /** The approved plan name, or "" when no approval is recorded. */
  approvedPlan: string
  /**
   * The approved plan's spec-region content key at approval time, replayed
   * from the approval row (`planKey`); "" when the approval is unbound or
   * the row is a legacy shape with no journaled key.
   */
  approvedPlanKey: string
  /**
   * The absolute project directory the durable approval scope is keyed
   * under (the probe's project scope).
   */
  projectDir: string
  /** The durable plan-approval port (probed read-only by the gate). */
  approvals: CcApprovalStore
  /**
   * True while the session has seen an approval literal that bound to no
   * plan (the block message names the binding requirement); absent or false
   * leaves the message unchanged.
   */
  unboundApproval?: boolean
  /** The dispatch's target subagent type ("" when the payload names none). */
  targetAgent: string
  /** True while the session holds a credited plan-reviewer verdict approval. */
  hasPlanVerdict: boolean
  /** The dispatch prompt text ("" when the payload carries none). */
  prompt: string
  /** The storage port holding the Claude Code journal families (the
   * admission-time plan echo's plan-store port binds from it). */
  store: JournalStore
  /**
   * True while the user plan-review pause is pending (the plan-reviewer
   * block arm); absent or false leaves the arm inert.
   */
  planReviewPending?: boolean
  /** The configured plan-review accept literal (the pending block message). */
  planReviewAcceptMarker?: string
  /** The configured plan-review reject literal (the pending block message). */
  planReviewRejectMarker?: string
  /** Appends one telemetry row to the family-wide telemetry sink (telemetry.jsonl). */
  journalTelemetry(row: ShimTelemetryRow): void
  /**
   * Queues one decided plan ingestion for the caller's post-commit flush
   * (the plan store's write cannot run nested inside the cycle's write unit).
   */
  queueIngestion(target: { name: string; body: string }): void
}

/**
 * Reads the round's concatenated plan echo text at review time: the named
 * plans' contents from the memoized plan-store scan cache, joined by the
 * shared core reader (`planEchoTextForScan`). Fail open: a scan fault
 * journals one telemetry row and yields "" (nothing to strip), so the
 * review gate never throws on an unreadable plan store.
 * @param deps The deps the plan-store port and telemetry seam bind from.
 * @param projectDir The current project directory.
 * @param names The plan names the round's dispatch targeted.
 * @returns The concatenated plan contents, "" when nothing is readable.
 */
export function planEchoTextForCandidates(
  deps: CcPlansPortDeps,
  projectDir: string,
  names: string[],
): string {
  let scan: PlansScan
  try {
    scan = plansCacheFor(deps).get(projectDir)
  } catch (e) {
    try {
      deps.journalTelemetry({ type: "error", error: `claude-code plan echo: ${String(e)}` })
    } catch {
      // The seam itself failed: the loss stays silent (fail-open).
    }
    return ""
  }
  return planEchoTextForScan(scan, names)
}

/**
 * The deps slice the plan-store port binds from: the journal database's
 * storage port and the telemetry sink the fail-open rows ride.
 */
export interface CcPlansPortDeps {
  /** The storage port (the approvals table reads and writes). */
  store: JournalStore
  /** Appends one telemetry row to the family-wide telemetry sink. */
  journalTelemetry(row: ShimTelemetryRow): void
}
/**
 * Builds the plan-store port over the CC journal families: harness
 * `claude-code`, the deps' storage port, and the telemetry sink cast to the
 * port's record shape (the fail-open rows are `{type:"error", error}`).
 * @param deps The deps the port binds from.
 * @returns The plan-store port.
 */
export function plansPort(deps: CcPlansPortDeps): PlansStorePort {
  return {
    harness: CC_HARNESS,
    store: deps.store,
    journal: (e) => deps.journalTelemetry(e as unknown as ShimTelemetryRow),
  }
}
/** One built plan-store scan cache, memoized per storage port. */
type PlansCache = ReturnType<typeof createPlansScanCache>
/** The per-store memo: one cache instance per journal database. */
const plansCaches = new WeakMap<JournalStore, PlansCache>()
/**
 * Returns the plan-store scan cache for the deps' journal database, built
 * once per store and memoized, so every surface (plan gate, admission
 * binding, verdict credit) reads the same instance's cache cell.
 * @param deps The deps the port binds from.
 * @returns The memoized scan cache.
 */
export function plansCacheFor(deps: CcPlansPortDeps): PlansCache {
  let cache = plansCaches.get(deps.store)
  if (cache === undefined) {
    cache = createPlansScanCache(plansPort(deps))
    plansCaches.set(deps.store, cache)
  }
  return cache
}
/**
 * Resolves the plan name a verdict approval captures: the sole decomposed
 * plan in the scan. Zero or multiple decomposed plans yield "" (the
 * approval stays unnamed), so the plan gate stays red rather than guessing
 * which plan the reviewer approved.
 * @param scan The current plan-store scan.
 * @returns The sole decomposed plan name, or "".
 */
export function soleDecomposedPlan(scan: PlansScan): string {
  return scan.decomp.size === 1 ? [...scan.decomp][0]! : ""
}
/**
 * Resolves the plan identity a verdict approval binds, by the first rule
 * that resolves: a unique decomposed plan whose filename carries one of the
 * dispatch prompt's issue numbers (when issues are given), else the
 * journaled dispatch candidates intersected with the current scan's decomposed rows
 * (`bindingForScan`, the OpenCode `planApprovalBinding` rule), else the sole
 * decomposed plan (the pre-existing CC fallback), else nothing. The rule
 * that resolved rides the return so a fallback-bound approval is
 * distinguishable from a candidates-bound one.
 * @param candidates The plan names the plan-reviewer dispatch prompt
 *     mentioned (replayed from the session's `plan-target` row).
 * @param scan The current plan-store scan.
 * @param issues The issue numbers the dispatch prompt named (replayed from
 *     the session's `plan-target` row; empty when the row predates the
 *     field).
 * @returns The bound identity with its rule, or null when nothing binds.
 */
export function boundVerdictApproval(
  candidates: string[],
  scan: PlansScan,
  issues: string[] = [],
): {
  name: string
  key: string
  provenance: "reviewer"
  rule: "issue" | "candidates" | "sole-decomposed"
} | null {
  const issueHits = issueNumberPlanMatches(issues, scan)
  if (issueHits.length === 1) {
    // The unique issue match is a scan member, so its key exists.
    return {
      name: issueHits[0]!,
      key: scan.fileKeys.get(issueHits[0]!)!,
      provenance: "reviewer",
      rule: "issue",
    }
  }
  const bound = bindingForScan(scan, candidates)
  if (bound !== undefined) return { ...bound, provenance: "reviewer", rule: "candidates" }
  const sole = soleDecomposedPlan(scan)
  // The sole plan is a scan member, so its key exists.
  if (sole !== "") {
    return {
      name: sole,
      key: scan.fileKeys.get(sole)!,
      provenance: "reviewer",
      rule: "sole-decomposed",
    }
  }
  return null
}
/**
 * The plan gate: denies an executor dispatch while the plan store holds any
 * plan row and no approval covers it (the cross-host invariant with the
 * OpenCode plan-approval gate: an empty store allows; a `## Decomposition`
 * block, a below-trigger canonical `No decomposition:` declaration, or a
 * marker-less row is pending).
 * Two credit channels green the gate before that deny, mirroring the
 * OpenCode dispatch guard (`planGateStatus` in
 * `src/gates/plan-gate-status.ts`): a credited plan-reviewer verdict
 * approval held in the session state, and a dispatch prompt naming exactly
 * one existing decomposed plan the session's approval covers. The gate is
 * executor-scoped, mirroring the OpenCode dispatch guard (the plan-approval
 * and decomposition gates run only on the executor branch): the
 * plan-reviewer dispatch that earns the approval, and every other pipeline
 * stage, dispatch freely. A dispatch of any other tool, an after-phase
 * event, or an empty plan store allows. An unreadable plans
 * dir fails open (journaled).
 * @param event The harness event to enforce.
 * @param deps The plan-gate deps.
 * @returns The enforcement verdict.
 */
export function planGate(event: HarnessEvent, deps: PlanGateDeps): GateVerdict {
  if (event.kind !== "tool" || event.phase !== "before") return ALLOW
  if (event.toolName !== "Agent" && event.toolName !== "Task") return ALLOW
  try {
    return planGateDecision(deps)
  } catch (e) {
    if (e instanceof BlockError) return { action: "block", message: e.message, gate: e.cause }
    deps.journalTelemetry({ type: "error", error: `claude-code plan gate: ${String(e)}` })
    return ALLOW
  }
}

/**
 * Builds the plan-review-pending block message: the OpenCode pause prose
 * (`planReviewPendingBlockBody` in `src/dispatch/dispatch-guard.ts`), the
 * same second-source precedent the plan-gate block message documents.
 * @param deps The plan-gate deps (the plan store and the two literals).
 * @returns The block message.
 */
function planReviewPendingMessage(deps: PlanGateDeps): string {
  return (
    `BLOCKED by turnstile: user plan review is enabled (planUserReview) and the planner ` +
    `wrote a plan for this task. Present the plan (in the turnstile plan store) to ` +
    `the user for review; plan changes go back through the planner. Dispatch this ` +
    `plan-reviewer only after the user's OWN prompt contains ` +
    `${deps.planReviewAcceptMarker} (accept; the plan is accepted as recorded in the ` +
    `plan store), or ${deps.planReviewRejectMarker} to abort/regenerate without a ` +
    `reviewer round. Do not fabricate or relay these markers.`
  )
}

/**
 * Builds the no-approval block message: the same prose the decision body
 * carried before the credit channels were added (the OpenCode plan gate's
 * block prose, `src/gates/plan-gate-enforce.ts`, `blockPlanGate`, is the
 * second source of the wording). After an unbound approval the message
 * appends the binding clause naming the re-statement shape. The clause's
 * example names the default `PLAN APPROVED:` literal, unlike the
 * approval-time notice, which uses the configured `approvalMarker`: the
 * deps carry no marker today and widening their surface for prose is not
 * worth the coupling, consistent with the default verdict-marker prose the
 * base message already hardcodes.
 * @param deps The plan-gate deps (the plan store and the unbound flag are
 *     read from them).
 * @returns The block message.
 */
function noPlanApprovalMessage(deps: PlanGateDeps): string {
  const base =
    "BLOCKED by turnstile: no plan approval for the plan(s) in the " +
    `turnstile plan store. Dispatch the plan-reviewer subagent first; proceed with ` +
    "executor only after its first line is " +
    "`VERDICT: APPROVE crit=<n> high=<n> med=<n> low=<n>`."
  if (deps.unboundApproval !== true) return base
  return (
    base +
    ` An approval literal was captured earlier, but it named no plan in the ` +
    `turnstile plan store, so it bound to nothing. Re-state the approval with the ` +
    `plan name, for example: PLAN APPROVED: <plan-name>.md.`
  )
}

/**
 * Builds the stale-approval block message: the bound approval's plan no
 * longer matches the content approved (edited or removed since the
 * approval), so the approval must be re-earned. The prose mirrors the
 * no-approval message's register.
 * @param deps The plan-gate deps (the approved plan's name is read from
 *     them).
 * @returns The block message.
 */
function staleApprovalMessage(deps: PlanGateDeps): string {
  return (
    "BLOCKED by turnstile: the approved plan " +
    deps.approvedPlan +
    " no longer matches its approved content (the plan was edited or " +
    "removed since the approval). Dispatch the plan-reviewer subagent " +
    "again; proceed with executor only after its first line is " +
    "`VERDICT: APPROVE crit=<n> high=<n> med=<n> low=<n>`."
  )
}

/**
 * Journals one echo-path fault through the telemetry seam: the shared
 * fail-open sink for the echo decision and the attribution guard. The seam
 * is the error reporter; a seam that throws has nowhere safer to report
 * to, so the row's loss stays silent (fail-open).
 * @param deps The plan-gate deps (the telemetry seam is read from them).
 * @param e The caught error.
 * @param stage The faulting stage's label in the row's error prefix ("echo"
 *     for the echo decision, "attribution" for the attribution guard).
 */
function journalEchoFault(deps: PlanGateDeps, e: unknown, stage: string): void {
  try {
    deps.journalTelemetry({ type: "error", error: `claude-code plan ${stage}: ${String(e)}` })
  } catch {
    // The seam itself failed: the loss stays silent (fail-open).
  }
}

/**
 * The plan-reviewer echo decision: the prompt's fenced plan is decided
 * (body and row name) and queued for the post-commit flush, so a recovery
 * dispatch blocked by the pending pause still lands its plan row (the
 * OpenCode dispatch guard's same unconditional echo; the write itself
 * cannot run inside the cycle's write unit). Wrapped fail-open: an echo
 * fault journals and reads as a faulted outcome, so the caller falls
 * through to the pause check and the deliberate block still fires
 * (planGate's outer catch would allow any non-BlockError, which would turn
 * the fail-toward-strict pause into an allow).
 * @param deps The plan-gate deps.
 * @returns The decided echo target (null when the prompt carries no
 *     decidable plan) and whether the decision faulted.
 */
function planReviewerEchoDecision(deps: PlanGateDeps): {
  target: { name: string; body: string } | null
  faulted: boolean
} {
  try {
    const target = planEchoTarget(
      plansPort(deps),
      deps.projectDir,
      promptPlanNames(deps.prompt),
      deps.prompt,
    )
    if (target !== null) {
      deps.queueIngestion(target)
    }
    return { target, faulted: false }
  } catch (e) {
    journalEchoFault(deps, e, "echo")
    return { target: null, faulted: true }
  }
}

/**
 * The plan-reviewer branch of the plan gate: the admission-time echo runs
 * first (see {@link planReviewerEchoDecision}), then the attribution guard,
 * then the user plan-review pause. The guard blocks a dispatch whose prompt
 * embeds plan-shaped content in a fenced code block matching no stored row:
 * the plan the reviewer
 * would review is absent from the plan store, and a concurrent session's
 * row cannot stand in for it (the OpenCode presence gate's attribution arm
 * minus the freshness anchor this path does not have). A resolved echo
 * target means the plan lands post-commit (no block); a faulted echo
 * decision fails open. The guard precedes the pause check
 * (fail-toward-strict): a scan fault inside it journals and falls through
 * to the pause instead of skipping it.
 * @param deps The plan-gate deps.
 * @returns The allow verdict, or throws the deliberate block.
 * @throws BlockError when the embedded plan matches no stored row, or when
 *     the user plan-review pause is pending.
 */
function planReviewerGateDecision(deps: PlanGateDeps): GateVerdict {
  const { target, faulted } = planReviewerEchoDecision(deps)
  if (!faulted && target === null) {
    try {
      const keys = planEchoKeys(deps.prompt)
      if (
        keys.length > 0 &&
        contentKeyPlanMatches(keys, deps.plans.get(deps.projectDir)).length === 0
      ) {
        throw new BlockError(plannerPlanUnrecordedMessage(), "plan-gate")
      }
    } catch (e) {
      if (e instanceof BlockError) throw e
      journalEchoFault(deps, e, "attribution")
    }
  }
  // The user plan-review pause: while pending, the plan-reviewer dispatch is
  // blocked until the user's own prompt carries an accept or reject literal
  // (fail-toward-strict, consistent with the plan-approval gate it precedes).
  if (deps.planReviewPending === true) {
    throw new BlockError(planReviewPendingMessage(deps), "plan-gate")
  }
  return ALLOW
}

/**
 * The plan-gate decision body: the plan-reviewer branch (echo, attribution
 * guard, pause), then executor scoping, then the executor verdict. Split
 * from {@link planGate} so the fail-open tail stays the only try/catch.
 *
 * Note: the block messages paraphrase the OpenCode plan gate's block prose
 * (`src/gates/plan-gate-enforce.ts`, `blockPlanGate`) and the user-review
 * pause prose (`planReviewPendingBlockBody` in
 * `src/dispatch/dispatch-guard.ts`), second sources of the same wording;
 * the presence message itself is the one shared builder
 * (`plannerPlanUnrecordedMessage`).
 * @param deps The plan-gate deps.
 * @returns The allow verdict, or throws the deliberate block.
 * @throws BlockError when a stored plan lacks approval, or when a
 *     plan-reviewer dispatch is attempted while the user plan-review pause
 *     is pending.
 */
function planGateDecision(deps: PlanGateDeps): GateVerdict {
  if (deps.targetAgent === "plan-reviewer") return planReviewerGateDecision(deps)
  // Executor-scoped: the plan-reviewer (and any other stage) must be
  // dispatchable while the gate is red, or the approval could never be
  // earned (the same scoping as the OpenCode dispatch guard's executor
  // branch).
  if (deps.targetAgent !== "executor") return ALLOW
  return executorPlanVerdict(deps, deps.plans.get(deps.projectDir))
}

/**
 * The executor branch of the plan gate: no stored plan greens the gate;
 * a credited verdict greens unless the bound approval is stale; otherwise a
 * dispatch prompt naming exactly one existing plan resolves that
 * plan as active, which a live durable record greens even without session
 * credit, and the session's approval greens only when it is not stale; with
 * no resolvable mention the bound plan name covers the rest under the same
 * staleness guard; anything else blocks.
 * @param deps The plan-gate deps.
 * @param scan The current plan-store scan.
 * @returns The allow verdict, or throws the deliberate block.
 * @throws BlockError when a stored plan lacks approval, or when a bound
 *     approval no longer matches its plan's content.
 */
function executorPlanVerdict(deps: PlanGateDeps, scan: PlansScan): GateVerdict {
  if (!planStoreHoldsPlans(scan)) return ALLOW
  if (deps.hasPlanVerdict) return creditedPlanVerdict(deps, scan)
  const active = promptActivePlan(deps.prompt, scan)
  if (active !== "" && durablePlanState(active, deps, scan) === "live") return ALLOW
  if (active !== "" && active === deps.approvedPlan && !approvalStale(deps, scan)) {
    return ALLOW
  }
  if (
    active === "" &&
    deps.approvedPlan !== "" &&
    scan.names.includes(deps.approvedPlan) &&
    !approvalStale(deps, scan)
  ) {
    return ALLOW
  }
  throw new BlockError(noPlanApprovalMessage(deps), "plan-gate")
}

/**
 * The credited-verdict arm of the executor branch: an unbound credit (no
 * captured plan name, the legacy accept-once shape) greens unchanged; a
 * bound credit greens only while the plan's content still matches the
 * approval-time key, and blocks with the stale message otherwise.
 * @param deps The plan-gate deps (the approved plan and its key).
 * @param scan The current plan-store scan.
 * @returns The allow verdict, or throws the deliberate block.
 * @throws BlockError when the bound approval is stale.
 */
function creditedPlanVerdict(deps: PlanGateDeps, scan: PlansScan): GateVerdict {
  if (deps.approvedPlan === "") return ALLOW
  if (approvalStale(deps, scan)) {
    throw new BlockError(staleApprovalMessage(deps), "plan-gate")
  }
  return ALLOW
}

/**
 * Probes the durable approval store for a prompt-named plan, read-only: the
 * probe runs inside the hook cycle's write unit, so the re-key write (and
 * its chained journal append) is skipped (`rekey: false`) and a content-
 * verified legacy record still reports `live`.
 * @param name The plan file name the dispatch prompt resolved.
 * @param deps The plan-gate deps (the port and the project scope).
 * @param scan The current plan-store scan (the candidate content keys).
 * @returns The durable approval state for the plan.
 */
function durablePlanState(
  name: string,
  deps: PlanGateDeps,
  scan: PlansScan,
): DurablePlanApprovalState {
  // The prompt-resolved name is a scan member, so both keys exist.
  return deps.approvals.planApprovalState(
    name,
    scan.fileKeys.get(name)!,
    scan.wholeFileKeys.get(name)!,
    deps.projectDir,
    undefined,
    { rekey: false },
  )
}

/**
 * Decides whether the session's bound approval is stale: the approval-time
 * spec key is compared against the plan's current key, so an edited or
 * removed plan (an `undefined` current key) reads stale. An approval with no
 * journaled key (an unbound or legacy-row approval) is never stale: with
 * nothing to compare, the OpenCode accept-once rule for an unstampable
 * approval applies.
 * @param deps The plan-gate deps (the approved plan and its key).
 * @param scan The current plan-store scan.
 * @returns True when the bound approval no longer matches its plan's content.
 */
function approvalStale(deps: PlanGateDeps, scan: PlansScan): boolean {
  const k = deps.approvedPlanKey
  return k !== "" && scan.fileKeys.get(deps.approvedPlan) !== k
}

/**
 * Resolves the single plan a dispatch prompt names: the prompt's existing
 * plan mentions over all scan names, matching the OpenCode gate's
 * `resolveBlockers` (a below-trigger plan with a live durable record must
 * resolve the same way a decomposed one does); zero or multiple distinct
 * mentions resolve nothing (the strict fallback), so an ambiguous prompt
 * can never green the gate.
 * @param prompt The dispatch prompt text.
 * @param scan The current plan-store scan.
 * @returns The single named plan, or "".
 */
function promptActivePlan(prompt: string, scan: PlansScan): string {
  const relevant = referencedPlans(prompt, scan)
  return relevant.length === 1 ? relevant[0]! : ""
}

/**
 * One review-gate capture: the child output channel(s) for a child result
 * or stop surface. Both fields are lenient at the wire.
 */
export interface ReviewCapture {
  /** The payload's output: a single message string or a multi-message array. */
  output?: unknown
  /** The `agent_transcript_path` fallback channel. */
  transcriptPath?: unknown
  /** The payload's `last_assistant_message` fallback channel. */
  finalMessage?: unknown
  /** True when the surface is Stop (vs a child result). */
  isStop?: boolean
}

/**
 * The deps the review gate reads. The transcript reader and the credit and
 * verdict-row seams are injected so the gate stays host-free.
 */
export interface ReviewGateDeps {
  /**
   * Reads a transcript file and returns its final assistant message's
   * text, or null when the file carries none. Never called with a path
   * that is not a non-empty string.
   */
  readFinalAssistantMessage(transcriptPath: string): string | null
  /**
   * Stats a transcript file, or null when the file does not exist or is
   * unreadable.
   */
  transcriptStat(transcriptPath: string): TranscriptStat | null
  /** Records earned credit for one marker (the gate's or a reviewer's). */
  recordCredit(kind: "gate" | "verdict", marker: string): void
  /** Journals one relayed or captured BLOCK verdict (a valid, credit-free verdict row). */
  recordBlockVerdict(marker: string): void
  /** Appends one telemetry row to the family-wide telemetry sink (telemetry.jsonl). */
  journalTelemetry(row: ShimTelemetryRow): void
  /**
   * True when an unreadable capture allows instead of re-prompting: the
   * caller resolved the child surface as unattributed (a SubagentStop the
   * attribution queue cannot place), so the pre-attribution short-circuit
   * behavior (allow) is kept. Absent or false keeps the re-prompt.
   */
  unreadableAllow?: boolean
  /**
   * The round's concatenated plan echo text; empty or absent means nothing
   * to strip.
   */
  planEchoText?: string
}

/**
 * The review gate: captures the child output (directly when the payload is
 * a single message within the 30 KB band, else from the transcript's final
 * assistant message) and records the markers it finds. A `GATE: PASS` or
 * `VERDICT: APPROVE` earns credit; a `VERDICT: BLOCK` journals a valid,
 * credit-free verdict row so the blocked verdict stays on the audit trail
 * (the plan gate stays red). The gate never blocks a stop: the Stop hook
 * fires for the parent session's own stop, the parent has no marker of its
 * own, and the anti-fabrication rule forbids it writing one, so plan-approval
 * enforcement stays at the dispatch gate. A capture whose leg transcript
 * path does not stat takes the same unreadable verdict path (the verdict
 * semantics are unchanged); on a child surface an unreadable
 * capture is a re-prompt block; on a stop it allows.
 * @param capture The capture to enforce.
 * @param deps The review-gate deps.
 * @returns The enforcement verdict.
 */
export function reviewGate(capture: ReviewCapture, deps: ReviewGateDeps): GateVerdict {
  const text = captureResultText(captureText(capture, deps))
  if (text === null) return unreadableVerdict(capture, deps)
  emitMarkerFindings(markerFindings(sanitizePlanEcho(text, deps)), deps)
  return ALLOW
}

/**
 * Strips plan-echoed marker lines from captured text before the parse: the
 * same shared-core sanitizer the OpenCode path uses, fed the round's plan
 * echo text. Empty or absent echo text is a no-op.
 * @param text The captured text to sanitize.
 * @param deps The review-gate deps (the plan echo text).
 * @returns The sanitized text.
 */
function sanitizePlanEcho(text: string, deps: ReviewGateDeps): string {
  const echo = deps.planEchoText ?? ""
  return echo === "" ? text : stripEchoedMarkerLines(text, echo, GATE_RE, VERDICT_RE)
}

/**
 * The unreadable-capture arm: on a child surface the host is re-prompted
 * (the capture channels may yet recover), unless the caller resolved the
 * surface as unattributed (`unreadableAllow`, the unattributed SubagentStop
 * that short-circuited to allow before attribution existed); on a stop the
 * capture is allowed (the stop surface never blocks).
 * @param capture The capture whose channels were unreadable.
 * @param deps The review-gate deps (the unreadableAllow override).
 * @returns The re-prompt or allow verdict.
 */
function unreadableVerdict(capture: ReviewCapture, deps: ReviewGateDeps): GateVerdict {
  if (capture.isStop !== true && deps.unreadableAllow !== true) {
    return repromptBlock("neither the payload output nor the agent transcript could be read")
  }
  return ALLOW
}

/**
 * The tagged capture-text result: the resolved text, a leg transcript path
 * that does not stat (the host named a transcript file that does not
 * exist; the final-message text rides along for the consumers' policies),
 * or no readable channel.
 */
export type CaptureTextResult =
  | { channel: "text"; text: string }
  | { channel: "missing-leg"; path: string; finalText: string | null }
  | { channel: "unreadable" }

/**
 * The text a capture result carries for the marker parse: the resolved
 * text, or the final-message text a missing-leg capture kept (the marker
 * parse proceeds on it exactly as it did before the missing-leg channel
 * existed). Null when nothing readable rides the result.
 * @param result The capture result.
 * @returns The text to parse, or null.
 */
function captureResultText(result: CaptureTextResult): string | null {
  if (result.channel === "text") return result.text
  if (result.channel === "missing-leg") return result.finalText
  return null
}

/**
 * Resolves the text the marker parse runs over: the payload output when it
 * is a single message within the size band, else the transcript's final
 * assistant message (never the whole transcript, so a marker in an earlier
 * message cannot false-PASS), else the payload's `last_assistant_message`
 * final-text channel. A transcript path that does not stat journals the
 * missing-leg row in the transcript channel and resolves the missing-leg
 * channel, carrying the final-message text so each consumer applies its
 * own policy (the review gate parses it, the planner capture skips); a
 * failed transcript read is journaled and falls through to the
 * final-message channel; the unreadable channel when no channel resolves.
 * @param capture The capture to read.
 * @param deps The review-gate deps.
 * @returns The tagged capture result.
 */
function captureText(
  capture: ReviewCapture,
  deps: Pick<ReviewGateDeps, "readFinalAssistantMessage" | "journalTelemetry" | "transcriptStat">,
): CaptureTextResult {
  const texts = normalizeOutput(capture.output)
  if (texts.length === 1 && Buffer.byteLength(texts[0]!, "utf8") <= CC_CAPTURE_MAX_BYTES) {
    return { channel: "text", text: texts[0]! }
  }
  const fromTranscript = transcriptText(capture, texts, deps)
  if (fromTranscript !== null) return fromTranscript
  const fromFinal = finalMessageText(capture)
  if (fromFinal !== null) return { channel: "text", text: fromFinal }
  return { channel: "unreadable" }
}

/**
 * Resolves the transcript channel: null before any telemetry when the
 * capture names no path, else the journaled fallback decision followed by
 * the stat check (a path that does not stat journals the
 * `leg-transcript-missing` row and resolves the missing-leg channel
 * without a read, carrying the final-message text), else the final
 * assistant message read (a failed or empty read journals and yields
 * null, falling through to the final-message channel).
 * @param capture The capture to read.
 * @param texts The normalized payload-output texts (the fallback reason).
 * @param deps The review-gate deps.
 * @returns The transcript channel's result, or null when the capture names
 *     no path or the transcript yielded nothing.
 */
function transcriptText(
  capture: ReviewCapture,
  texts: string[],
  deps: Pick<ReviewGateDeps, "readFinalAssistantMessage" | "journalTelemetry" | "transcriptStat">,
): CaptureTextResult | null {
  const transcriptPath = typeof capture.transcriptPath === "string" ? capture.transcriptPath : ""
  if (transcriptPath === "") return null
  deps.journalTelemetry({ type: "capture-fallback", reason: captureFallbackReason(texts) })
  if (deps.transcriptStat(transcriptPath) === null) {
    const path = transcriptPath.slice(0, 200)
    deps.journalTelemetry({ type: "leg-transcript-missing", path })
    return { channel: "missing-leg", path, finalText: finalMessageText(capture) }
  }
  try {
    const text = deps.readFinalAssistantMessage(transcriptPath)
    return text === null ? null : { channel: "text", text }
  } catch (e) {
    deps.journalTelemetry({
      type: "error",
      error: `claude-code review gate: transcript read failed: ${String(e)}`,
    })
    return null
  }
}

/**
 * Resolves the final-message channel: the payload's `last_assistant_message`
 * when it is a non-empty string, else null.
 * @param capture The capture to read.
 * @returns The final message text, or null.
 */
function finalMessageText(capture: ReviewCapture): string | null {
  return typeof capture.finalMessage === "string" && capture.finalMessage !== ""
    ? capture.finalMessage
    : null
}
/**
 * Captures a planner stop's delivered plan as a plan-store draft: the
 * capture text resolves the same way the review gate's marker parse does
 * (the payload output when it is a single message within the size band,
 * else the child transcript's final assistant message, else the payload's
 * `last_assistant_message` final-text channel), the shape check
 * admits the plan shape (`carriesPlanShape`: the Decomposition heading at
 * either level, or the canonical no-decomposition declaration a
 * below-trigger plan carries), and the row name
 * resolves through the shared rule ({@link resolvePlanRowName}). A dropped
 * delivery (unreadable or empty output, no plan-shaped body, no resolvable
 * name) journals a `planner plan delivery dropped` error row naming the
 * reason (the `PLANNER_DELIVERY_DROPPED` prefix, the same wording the
 * OpenCode delivery path journals, so one journal search finds both hosts'
 * drops) and reports it. A missing-leg capture (the payload-named leg
 * transcript does not stat) reports the skip outcome with no journaling
 * beyond the row the transcript channel already wrote: a missing file says
 * nothing about the planner, so no drop is recorded. Never throws, never
 * blocks: the caller queues a recorded draft for the post-commit flush, a
 * drop for the parent's next-prompt warning, and a skip for nothing.
 * @param capture The review capture (the plan-text channels).
 * @param candidates The plan names the planner's dispatch prompt named.
 * @param projectDir The current project directory (the scope key).
 * @param deps The capture and plan-store seams.
 * @returns The recorded draft (name and body), the drop reason, or the
 *     skip outcome.
 */
export function capturePlannerPlan(
  capture: ReviewCapture,
  candidates: string[],
  projectDir: string,
  deps: Pick<ReviewGateDeps, "readFinalAssistantMessage" | "journalTelemetry" | "transcriptStat"> &
    CcPlansPortDeps,
): { name: string; body: string } | { dropped: string } | { skipped: true } {
  const result = captureText(capture, deps)
  if (result.channel === "missing-leg") return { skipped: true }
  const text = result.channel === "text" ? result.text : null
  if (text === null) {
    deps.journalTelemetry({ type: "error", error: `${PLANNER_DELIVERY_DROPPED} unreadable output` })
    return { dropped: "unreadable output" }
  }
  if (text === "") {
    deps.journalTelemetry({ type: "error", error: `${PLANNER_DELIVERY_DROPPED} empty output` })
    return { dropped: "empty output" }
  }
  if (!carriesPlanShape(text)) {
    deps.journalTelemetry({
      type: "error",
      error: `${PLANNER_DELIVERY_DROPPED} no plan-shaped body`,
    })
    return { dropped: "no plan-shaped body" }
  }
  const name = resolvePlanRowName(plansPort(deps), projectDir, candidates, text)
  if (name === "") {
    deps.journalTelemetry({ type: "error", error: `${PLANNER_DELIVERY_DROPPED} no plan name` })
    return { dropped: "no plan name" }
  }
  return { name, body: text }
}

/**
 * Names why the direct payload capture was not used (the capture-fallback
 * telemetry row's reason field).
 * @param texts The normalized payload messages.
 * @returns The fallback reason.
 */
function captureFallbackReason(texts: string[]): string {
  if (texts.length === 0) return "no payload output"
  if (texts.length === 1) return "oversized payload output"
  return "multi-message payload output"
}

/**
 * Normalizes the payload output into its message strings: a string is one
 * message; an array contributes its string entries (a multi-message
 * output); anything else is no output.
 * @param output The payload output (lenient at the wire).
 * @returns The message strings.
 */
function normalizeOutput(output: unknown): string[] {
  if (typeof output === "string") return [output]
  if (Array.isArray(output)) return output.filter((t): t is string => typeof t === "string")
  return []
}

/**
 * One parsed marker's classification: which regex matched, the canonical
 * (decoration-stripped) match text, and the result its capture group
 * classifies to (the credit rule and the BLOCK-row rule share this one
 * parse). The marker field is the shape every journal row and relay
 * comparison consumes.
 */
type MarkerFinding = { kind: "gate" | "verdict"; marker: string; result: string }

/**
 * Classifies the captured text's markers: the last `GATE_RE` and last
 * `VERDICT_RE` match, each with the result its canonical capture carries
 * (`gateResultOf` / `verdictResultOf`, imported, never duplicated). The
 * match text is canonicalized (`normalizeMarker`, imported) before it is
 * returned, so journaled rows carry decoration-free marker text; the result
 * classification still reads the raw match, which the result-of helpers
 * already handle in either shape.
 * @param text The captured text to scan.
 * @returns The findings (empty when neither regex matched).
 */
function markerFindings(text: string): MarkerFinding[] {
  const findings: MarkerFinding[] = []
  const gate = lastMatch(text, GATE_RE)
  if (gate !== null) {
    findings.push({ kind: "gate", marker: normalizeMarker(gate), result: gateResultOf(gate) })
  }
  const verdict = lastMatch(text, VERDICT_RE)
  if (verdict !== null) {
    findings.push({
      kind: "verdict",
      marker: normalizeMarker(verdict),
      result: verdictResultOf(verdict),
    })
  }
  return findings
}

/**
 * Compares a marker against a credit entry: the same kind and the same
 * marker text after `normalizeMarker` strips the decoration prefix. The
 * shared predicate behind the stop relay check and the re-fire dedupe.
 * @param kind The marker's credit kind.
 * @param marker The marker text to compare.
 * @param credit The credit entry to compare against.
 * @returns Whether the marker matches the credit.
 */
export function matchesCredit(
  kind: "gate" | "verdict",
  marker: string,
  credit: { kind: "gate" | "verdict"; marker: string },
): boolean {
  return credit.kind === kind && normalizeMarker(credit.marker) === normalizeMarker(marker)
}

/**
 * Emits the parsed markers' effects: a `PASS` / `APPROVE` finding records
 * credit; a `verdict` finding with result `BLOCK` journals the no-credit
 * verdict row; a `gate` finding with result `FAIL` is ignored (there is no
 * gate-fail row shape; the dispatch gate stays the enforcement point).
 * @param findings The parsed marker findings.
 * @param deps The review-gate deps (the credit and verdict-row seams).
 */
function emitMarkerFindings(findings: MarkerFinding[], deps: ReviewGateDeps): void {
  for (const finding of findings) {
    if (finding.result === "PASS" || finding.result === "APPROVE") {
      deps.recordCredit(finding.kind, finding.marker)
    } else if (finding.kind === "verdict" && finding.result === "BLOCK") {
      deps.recordBlockVerdict(finding.marker)
    }
  }
}

/**
 * Applies one re-fired capture's marker effects without ever blocking: the
 * same parse and seams a fresh result uses, with the leg's credited marker
 * deduplicating an identical re-delivery. A null capture text (an unreadable
 * re-fire) applies nothing.
 * @param capture The re-delivered capture.
 * @param deps The review-gate deps (the credit and verdict-row seams).
 * @param credited The leg's credited kind and marker.
 */
export function refireMarkerEffects(
  capture: ReviewCapture,
  deps: ReviewGateDeps,
  credited: { kind: "gate" | "verdict"; marker: string },
): void {
  const text = captureResultText(captureText(capture, deps))
  if (text === null) return
  const findings = markerFindings(sanitizePlanEcho(text, deps)).filter(
    (finding) =>
      (finding.result !== "PASS" && finding.result !== "APPROVE") ||
      !matchesCredit(finding.kind, finding.marker, credited),
  )
  emitMarkerFindings(findings, deps)
}

/**
 * Returns the last regex match in the text, or null when none. `match`
 * with a global regex never advances `lastIndex`.
 * @param text The text to scan.
 * @param re The marker regex (global).
 * @returns The last match, or null.
 */
function lastMatch(text: string, re: RegExp): string | null {
  const matches = text.match(re)
  return matches !== null && matches.length > 0 ? matches[matches.length - 1]! : null
}

/**
 * Builds the re-prompt block verdict: the host surfaces the message to the
 * child, which emits the marker from the recorded result as the first line
 * of its reply (never a restated copy of an earlier count).
 * @param reason The specific reason the marker was not captured.
 * @returns The block verdict carrying the re-prompt message.
 */
function repromptBlock(reason: string): GateVerdict {
  return {
    action: "block",
    gate: "review-gate",
    message:
      `BLOCKED by turnstile: ${reason}. Emit the required marker from the ` +
      "recorded result as the first line of your reply (`GATE: PASS " +
      "tests=<n> passed=<n> failed=<n>` or `VERDICT: APPROVE crit=<n> " +
      "high=<n> med=<n> low=<n>`). Do not fabricate or copy an earlier count.",
  }
}

/**
 * The deps the verdict applier reads: narrower than {@link ReviewGateDeps},
 * so replay paths can apply verdict rows without the capture seams.
 */
export interface VerdictApplierDeps {
  /** Records earned credit for one marker. */
  recordCredit(kind: "gate" | "verdict", marker: string): void
  /** Appends one telemetry row to the family-wide telemetry sink (telemetry.jsonl). */
  journalTelemetry(row: ShimTelemetryRow): void
}

/** The largest invalid-verdict preview kept in a telemetry row, in chars. */
const INVALID_VERDICT_PREVIEW_CHARS = 200

/**
 * Renders one candidate verdict row for the invalid-verdict telemetry row:
 * a string as-is, anything else as its JSON form. A serialization failure
 * (a circular row) is caught by the applier's fail-open tail.
 * @param row The rejected row.
 * @returns The preview text.
 */
function verdictRowPreview(row: unknown): string {
  if (typeof row === "string") return row
  return JSON.stringify(row) ?? String(row)
}

/**
 * The checked verdict-apply body: a row carrying a string `marker` that
 * matches the canonical verdict regex is valid (credit recorded for APPROVE;
 * a BLOCK row is valid but earns no credit here); anything else is a
 * malformed verdict row, journaled `invalid-verdict` and dropped.
 * @param row The candidate verdict row (lenient at the wire).
 * @param deps The applier deps.
 * @returns Whether the row was a valid verdict.
 */
function applyVerdictRowChecked(row: unknown, deps: VerdictApplierDeps): boolean {
  const marker = (row as { marker?: unknown } | null)?.marker
  if (typeof marker === "string" && marker.match(VERDICT_RE) !== null) {
    if (verdictResultOf(marker) === "APPROVE") deps.recordCredit("verdict", marker)
    return true
  }
  deps.journalTelemetry({
    type: "invalid-verdict",
    marker: verdictRowPreview(row).slice(0, INVALID_VERDICT_PREVIEW_CHARS),
  })
  return false
}

/**
 * The adapter's verdict applier: applies one candidate verdict row (a
 * replayed sink row or a captured marker carrier) with fail-open delivery.
 * A malformed verdict row is recorded (`invalid-verdict`, or `error` when
 * even the recording fails) and dropped, never thrown; delivery continues
 * with the next row.
 * @param row The candidate verdict row (lenient at the wire).
 * @param deps The applier deps.
 * @returns Whether the row was a valid verdict.
 */
export function applyVerdictRow(row: unknown, deps: VerdictApplierDeps): boolean {
  try {
    return applyVerdictRowChecked(row, deps)
  } catch (e) {
    try {
      deps.journalTelemetry({ type: "error", error: `claude-code verdict applier: ${String(e)}` })
    } catch {
      // fail-open delivery: a dead sink never breaks the applier
    }
    return false
  }
}

/**
 * Extracts the final assistant turn's text from a CC transcript's JSONL
 * contents: the last line whose `message.role` is `assistant`, with its
 * `content` rendered (a string as-is; an array as its text blocks joined,
 * plus the string fields of any `SubagentHandback` tool_use input). When
 * that final message carries a `SubagentHandback` tool_use block, the
 * immediately preceding assistant message's text is appended: the handback
 * harness delivers the leg's final prose one assistant turn before the
 * handback call, so that turn is part of the same final turn for capture.
 * Any other final assistant message with no renderable text (for example a
 * Bash tool_use-only turn) yields null rather than falling back to an
 * earlier assistant message: a marker in an earlier message can never be
 * credited outside the handback shape. Malformed lines are skipped; a
 * transcript with no assistant message yields null.
 * @param transcriptJsonl The transcript file contents (JSONL).
 * @returns The final assistant turn text, or null when there is none.
 */
export function finalAssistantMessage(transcriptJsonl: string): string | null {
  let last: RenderedAssistant | null = null
  let prev: RenderedAssistant | null = null
  for (const line of transcriptJsonl.split("\n")) {
    if (line.trim() === "") continue
    const parsed = assistantTextOf(line)
    if (parsed !== null) {
      prev = last
      last = parsed
    }
  }
  if (last === null) return null
  if (!last.hasHandback) return last.text
  return handbackTurnText(last, prev)
}

/**
 * Joins a handback final turn's rendered texts in chronological order: the
 * immediately preceding assistant message's text first, then the handback
 * message's own text. The marker parsing takes the last regex match, so
 * this order makes the newest marker win over an older one quoted in the
 * preceding prose. Pieces join with "\n" so the line-anchored marker
 * regexes keep matching; when neither message rendered any text the result
 * is null.
 * @param last The final assistant message's rendering (handback-bearing).
 * @param prev The preceding assistant message's rendering, or null.
 * @returns The joined turn text, or null when both texts are null.
 */
function handbackTurnText(last: RenderedAssistant, prev: RenderedAssistant | null): string | null {
  const parts = [prev === null ? null : prev.text, last.text].filter((t): t is string => t !== null)
  return parts.length > 0 ? parts.join("\n") : null
}

/**
 * Parses one transcript line into the assistant-message shape, or null when
 * the line is not JSON, not an object, or not an assistant message. The
 * rendered text is null when the assistant message carries no renderable
 * content; "not an assistant line" and "assistant with no text" stay
 * distinct so the caller can stop its scan at the last assistant line.
 * @param line The transcript line to parse.
 * @returns The message shape (`{text, hasHandback}`), or null when not an
 * assistant line.
 */
function assistantTextOf(line: string): RenderedAssistant | null {
  try {
    const v: unknown = JSON.parse(line)
    if (typeof v !== "object" || v === null) return null
    const message = (v as { message?: unknown }).message
    if (typeof message !== "object" || message === null) return null
    const m = message as { role?: unknown; content?: unknown }
    if (m.role !== "assistant") return null
    return renderContent(m.content)
  } catch {
    return null
  }
}

/** One assistant message's rendering: its text and its handback presence. */
interface RenderedAssistant {
  /** The rendered text, or null when nothing rendered. */
  text: string | null
  /** True when the content carries a `SubagentHandback` tool_use block. */
  hasHandback: boolean
}

/**
 * Renders one assistant message's content: a string as-is; an array as its
 * `{type: "text", text}` blocks joined, plus the string fields of any
 * `SubagentHandback` tool_use input; anything else as null. Both rendering
 * concerns (text blocks and handback inputs) live here so a handback
 * report's marker text reaches the capture path without changing marker
 * syntax.
 * @param content The message content (lenient at the wire).
 * @returns The rendering with the text (possibly null) and the handback flag.
 */
function renderContent(content: unknown): RenderedAssistant {
  if (typeof content === "string") return { text: content, hasHandback: false }
  if (!Array.isArray(content)) return { text: null, hasHandback: false }
  return renderBlocks(content)
}

/**
 * Renders an array content's blocks: the text blocks' joined text and the
 * handback inputs' joined text are combined when both exist, joined with
 * "\n" so the line-anchored marker regexes keep matching. `hasHandback`
 * tracks the block's presence, not whether its input rendered anything: a
 * handback block with an empty input still opens the one-message window,
 * because the leg's prose may live in the preceding assistant turn alone.
 * @param content The message content blocks (lenient at the wire).
 * @returns The rendering with the text (possibly null) and the handback flag.
 */
function renderBlocks(content: unknown[]): RenderedAssistant {
  const text = textBlocksText(content)
  const handback = handbackInputsText(content)
  const hasHandback = content.some((block) => isHandbackBlock(block))
  if (text === null) return { text: handback, hasHandback }
  if (handback === null) return { text, hasHandback }
  return { text: `${text}\n${handback}`, hasHandback: true }
}

/**
 * Decides whether one content block is a `SubagentHandback` tool_use block.
 * The exact tool name match keeps the false-positive surface minimal: a
 * `Bash` command string that quotes a marker is never rendered.
 * @param block The content block to check (lenient at the wire).
 * @returns True when the block is a `SubagentHandback` tool_use block.
 */
function isHandbackBlock(block: unknown): boolean {
  if (typeof block !== "object" || block === null) return false
  const b = block as { type?: unknown; name?: unknown }
  return b.type === "tool_use" && b.name === "SubagentHandback"
}

/**
 * Collects an array content's text blocks: each block's `text` string when
 * the block is an object with `type` "text".
 * @param content The message content blocks (lenient at the wire).
 * @returns The text blocks joined, or null when there are none.
 */
function textBlocksText(content: unknown[]): string | null {
  const parts = content
    .map((block) =>
      typeof block === "object" &&
      block !== null &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
        ? (block as { text: string }).text
        : null,
    )
    .filter((t): t is string => t !== null)
  return parts.length > 0 ? parts.join("") : null
}

/**
 * Collects the own string-valued properties of every `SubagentHandback`
 * tool_use input in an array content. A handback block with a missing or
 * non-object input contributes nothing.
 * @param content The message content blocks (lenient at the wire).
 * @returns The handback input strings joined with "\n", or null when there
 * are none.
 */
function handbackInputsText(content: unknown[]): string | null {
  const parts: string[] = []
  for (const block of content) {
    if (!isHandbackBlock(block)) continue
    const input = (block as { input?: unknown }).input
    if (typeof input !== "object" || input === null) continue
    for (const value of Object.values(input)) {
      if (typeof value === "string") parts.push(value)
    }
  }
  return parts.length > 0 ? parts.join("\n") : null
}
