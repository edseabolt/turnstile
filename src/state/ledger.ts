/**
 * @fileoverview Ledger boundary: the LRU-capped session maps behind the gate
 * bookkeeping (child→parent edges, the child verdict store, and live-parent
 * eviction protection) plus journal replay so a completed task's `GATE: PASS`
 * survives restarts, the observe-mode period state (per-session admission
 * phases plus the running would-block totals) survives the same way, the
 * session-level gate suspension map (prompt-marker suspend/resume, last-wins
 * replay) survives the same way, and a
 * bounded durable approved-plan store so a bound plan approval survives
 * replay-aging, a process restart, and a new-task-scope reset. Sidecar
 * records carry a key-scheme tag: a legacy whole-file-keyed record whose
 * bytes still match is honored and transparently re-keyed to the current
 * spec-region scheme on first content-verified touch (journaled
 * `plan-rekey`). On a parent's
 * task-scope reset, also releases that parent's registered children's metering
 * counters. Pure bookkeeping; no enforcement decisions here.
 */

import { evictTo } from "../util/bounded.ts"
import type { TurnstileConfig } from "../util/types.ts"
import type { ChildVerdict, GateState } from "../util/types.ts"
import { now } from "../util/time.ts"
import { REPLAY_SESSION_RE } from "../journal/db-journaler.ts"
import type { Journaler } from "../journal/journal.ts"
import { verdictResultOf } from "../markers/markers.ts"
import { mergeAfterReplay, newState } from "./state.ts"
import {
  cap,
  createCreditTrace,
  createLedgerRegistry,
  promote,
  type CreditTrace,
  type LedgerRegistry,
} from "./ledger-registry.ts"
import type { StickyReleaseKind } from "../gates/gates-common.ts"
import type { ApprovalRow, EntryRow, JournalStore } from "../journal/store.ts"
import { verifyReplayRows } from "./replay-verify.ts"
import {
  legacyProjectScope as legacyProjectScopeOf,
  projectScope as projectScopeOf,
  projectScopes as projectScopesOf,
} from "../journal/project-scope.mjs"

/**
 * The slice of the journaler the ledger needs: the chained `journal` append
 * (chained under tamper evidence), the storage port its reads go through
 * (the boot replay and the durable approval store), and the harness data key
 * scoping those reads. Declared here so the ledger depends on the journal
 * boundary's type without importing its factory.
 */
type LedgerJournaler = Pick<Journaler, "journal" | "store" | "harness">

/**
 * The observe-mode admission phase of a session: `observe` (gate decisions
 * are computed and journaled but not enforced), `enforce` (normal
 * enforcement), or `off` (the configured period is 0: observe mode
 * disabled).
 */
export type ObservePhase = "observe" | "enforce" | "off"

/** Live gate bookkeeping shared by the gate, marker, and wiring layers. */
export interface GateLedger {
  /** Child→parent session-ID mapping; readable for membership checks. */
  childToParent: Map<string, string>
  /**
   * True when the boot replay's tail bound skipped a line that carried
   * gate-pass or task-result verdict approval state (see
   * `docs/journal/replay.md`).
   * @returns The truncation flag recorded at boot.
   */
  replayTruncated(): boolean
  /**
   * The number of journal rows the boot replay dropped (malformed payloads,
   * unusable session IDs, shape-invalid entries, chain-verify failures).
   * Display/diagnostic surface: the same drops the boot journals as
   * `suppressed`/`replay` telemetry rows, countable without parsing them
   * back out of the journal.
   * @returns The dropped-row count recorded at boot.
   */
  replayDrops(): number
  /**
   * Returns the gate state for a parent session, creating an empty one on
   * first access.
   * @param sessionID The parent session ID.
   * @returns The session's mutable gate state.
   */
  state(sessionID: string): GateState
  /**
   * Returns the gate state for a session without creating one, for read-only
   * checks that must not insert a fresh bucket into the LRU (e.g. promotion
   * lookups for unknown bash sessions).
   * @param sessionID The session ID to look up.
   * @returns The session's mutable gate state, or `undefined` when none exists.
   */
  peek(sessionID: string): GateState | undefined
  /**
   * Stamps the parent's bucket with the epoch ms of a journaled gate-state
   * change: the evidence-dirty marker the landing gate's freshness arm
   * compares against the newest journaled `event:"emit"` evidence row.
   * Minting the bucket is intended: the session just journaled a state
   * change, so it is active.
   * @param sessionID The parent session ID whose evidence went stale.
   */
  markEvidenceDirty(sessionID: string): void
  /**
   * Resets a session's gate state for a task-scope change (a plan-approval
   * binding a different plan, a task retire, or a planless worktree
   * change: a same-scope prompt never reaches it). The first prompt after a
   * restart carries the journal-replayed
   * flags forward with a single-prompt grace (values, not provenance: a live
   * GATE: FAIL after replay is carried as false). The grace-carry set is
   * representative, not exhaustive: the restart-sticky flags (`hasGatePass`,
   * `hasPlanVerdict`, `hasReviewApprove`, `humanApproval`, `handsOnRelease`,
   * `stickyRelease`, the paired `reviewerDispatches`), the waiver family
   * (`userWaiver`, `userWaiverScope`, `userWaiverConsumed`,
   * `reviewWaiverRounds`), and the plan identity fields (`plansSignature`,
   * `approvedPlan`/`approvedPlanKey`, `activePlan`) carried while
   * `hasPlanVerdict` holds. `mergeAfterReplay` in `src/state/state-carry.ts` is the
   * authority for the exact carry set. Every other reset is a full
   * reset (fresh flags; `reviewRounds`/`plannerRounds`/
   * `planReviewerRounds`/`testRunnerRounds`/`requirementsRounds`/`totalDispatches`/`reads`/`seen`/
   * `seenFrom`/`suppressedPending` are always fresh). Fail-open: pure object map
   * operations.
   *
   * The optional `merge` argument overrides the grace-arm decision: true
   * forces the merge (the grace carry even without an armed `replayGrace`
   * is never used today (callers pass the armed flag)), false forces a
   * clean rebuild (a reset-at-capture plan approval must not carry the old
   * scope's releases through an armed grace), and undefined keeps the
   * default (merge iff the bucket's `replayGrace` is armed).
   *
   * With continuation carry enabled, a continuation prompt (the same
   * worktree/branch, `taskFingerprint` unchanged) re-arms `replayGrace` on
   * the reset so the restart-sticky flags carry forward too: values, not
   * provenance, the same single-prompt grace the restart-resume path grants.
   * The carry is CREDIT-SCOPED: an earned `hasGatePass` or
   * `hasReviewApprove` (each paired with `reviewerDispatches`) survives, so
   * a continuation before any `GATE: PASS` or reviewer `VERDICT: APPROVE`
   * starts a clean cycle. `taskFingerprint` is stamped by setup after the
   * reset, so a fresh bucket starts empty and the next carry predicate keys
   * off the just-stamped identity.
   *
   * A scope-changing prompt also releases the session's registered children:
   * their stored verdict evidence is dropped and their metering counters are
   * cleared (see `clearMeteringCounters`), so a cap-exhausted child is
   * re-dispatchable after the parent's next task boundary.
   *
   * The credit-bearing reviewer APPROVE trace (`markCreditedApproval` /
   * `hasCreditedApproval`) is a deliberate exception to this reset: it is
   * bucket-free provenance, not a bucket flag, so the task-scope reset that drops
   * `hasReviewApprove` leaves it intact (the window the landing gate reads to
   * escalate a credited session's first push. A refusal stamp suppresses the
   * mark at restore (replay) time, never at read time, so this reset performs
   * no refusal re-check.
   * @param sessionID The parent session ID to reset.
   * @returns The number of registered child buckets whose metering counters
   *     were non-fresh before clearing (0 for a no-op release).
   */
  resetState(sessionID: string, merge?: boolean): number
  /**
   * Maps a session to its parent, falling back to the session itself when
   * no parent edge is known.
   * @param sessionID The (possibly undefined) session ID.
   * @returns The parent session ID, the session ID itself, or an empty
   *     string for nullish input.
   */
  parentOf(sessionID: string | undefined): string
  /**
   * Records a resolved child→parent edge. The edge is journaled as a
   * `child-edge` row (carrying the child's resolved emitter agent when one
   * is supplied) whenever it is new or changed: the data the setup re-seed
   * replays after a plugin reload wipes the in-memory map (the re-seed path). An
   * unchanged re-set is silent (idempotent registrations stay journaled
   * once). An agent upgrade (a previously agent-less row gaining a resolved
   * agent, or an agent change) re-journals: the journaled agent feeds the
   * post-reload emitter re-seed, so it must never be frozen empty; an empty
   * agent never downgrades a journaled one. Both IDs and the optional agent
   * must already be validated by the caller; journaling is fail-open
   * (the journaler never throws).
   * @param sessionID The child session ID.
   * @param parentID The parent session ID.
   * @param agent The child's resolved emitter agent name, or "" when
   *     unresolved (the journaled row then omits the field).
   */
  setParent(sessionID: string, parentID: string, agent?: string): void
  /**
   * Re-applies the child→parent edges restored by the boot replay's
   * `child-edge` fold (last-wins per child over the replay tail), rebuilding
   * the in-memory map after a plugin reload without journaling (a re-seed
   * must not re-append the rows it just folded, or every restart would grow
   * the journal and re-reseed forever). Each restored edge marks its parent
   * live and is LRU-capped like a live registration.
   * @returns The restored edges as `{ child, parent, agent }` records, in
   *     replay order; empty when the tail held no `child-edge` rows.
   */
  reseedEdges(): Array<{ child: string; parent: string; agent: string }>
  /**
   * Applies one journaled child→parent edge without journaling (the
   * decision-time journal fallback's repair; a repair must not re-append the
   * row it folded). LRU-capped like a live registration; marks the parent
   * live.
   * @param sessionID The child session ID.
   * @param parentID The parent session ID.
   * @param agent The child's resolved emitter agent, or "" when unresolved.
   */
  restoreEdge(sessionID: string, parentID: string, agent?: string): void
  /**
   * Evidence hits restored by the boot replay's `evidence` fold (last-wins
   * journaled timestamp per session over the replay tail), pending the wiring
   * layer's restore into the evidence tracker (`restoreHit`). Like
   * `reseedEdges`, a re-seed must not re-append the rows it just folded, so
   * the restore never journals. The restored hits carry no test-file tokens
   * (tokens were never journaled), so a restart-degraded overlap computation
   * shows `executed:0` and the overlap rule skips as `no-test-files` rather
   * than violating.
   * @returns The restored hits as `{ session, ts }` records, in replay order;
   *     empty when the tail held no `evidence` rows.
   */
  reseedEvidence(): Array<{ session: string; ts: number }>
  /**
   * Registers a session as a live parent so the `states` cap never evicts
   *  its bucket while it stays tracked. Registration is the
   *  eviction-protection signal; refreshed by every prompt, guarded
   *  dispatch, task delivery, edge resolution, and root-session event, so an
   *  active parent re-registers long before the registry's LRU churn can evict
   *  it (bounded by `maxTrackedParents`). No-op on an empty id.
   * @param sessionID The parent session ID.
   */
  markParent(sessionID: string): void
  /**
   * Whether a session is a currently-registered live parent (membership with
   *  LRU promotion: the registry is LRU by use).
   * @param sessionID The session ID to test.
   * @returns True when the session is a registered live parent.
   */
  isParent(sessionID: string): boolean
  /**
   * Returns the most-recently-admitted live parent (the MRU of the registry,
   * which `markParent` promotes to the end on), or "" when none is registered.
   * Used as a fallback when a compaction payload carries no `sessionID`: the
   * most-recently-active parent is otherwise unresolvable. Fail-open: the
   * registry is never mutated, so this reads without an LRU reorder.
   * @returns The last admitted parent session ID, or "" when the registry is empty.
   */
  lastParent(): string
  /**
   *
   * Overwrites the child's latest `VERDICT:` marker observation and its
   * provenance source label. Recording is verdict-kind only (only `VERDICT:`
   * markers are ever stored; never `GATE:`) and is conditioned on the caller
   * having emitter authority for the verdict kind (the authority decision lives
   * in the wiring layer (`src/hooks/setup.ts`), not here; the ledger itself stays
   * agent-agnostic). The plan gate is the sole consumer, and because
   * attribution is keyed by child ID this cannot leak a verdict to a different
   * child or let a GATE-only child suppress a plan-reviewer bare-output violation.
   *
   * Returns whether the stored observation actually changed (its `marker` or
   * `source` differed from the prior entry): the setup/store layer journals a
   * streamed verdict observation iff this is true, so per (child, marker,
   * source) first-sight journaling is owned here rather than by the parent
   * bucket's dedup set.
   * @param childID The child session ID.
   * @param marker The last `VERDICT:` marker observed in the child's text.
   * @param source Pipeline provenance label the marker was observed in.
   * @returns True when the stored `marker` or `source` changed; false on an
   *     identical re-record (a dedup hit for streamed sources).
   */
  recordChildVerdict(childID: string, marker: string, source: string): boolean
  /**
   * Returns the child's latest `VERDICT:` marker observation, or an empty
   * verdict (`{ marker: "", source: "", recordedAt: 0 }`) when the child has
   * none. Touches the child to keep it most-recently-used (LRU).
   * @param childID The child session ID.
   * @returns The stored observation, or the empty verdict default.
   */
  childVerdict(childID: string): ChildVerdict
  /**
   * Snapshot of children with a stored (non-empty) verdict, as
   * `{ child, verdict }` copies. Pure read: never promotes and never caps, so
   * it is safe to call from the attribution layer without disturbing the LRU
   * order (the plausibility scan reads, never writes).
   * @returns A new array of `{ child, verdict }` pairs with non-empty verdicts.
   */
  evidencedChildren(): Array<{ child: string; verdict: ChildVerdict }>
  /**
   * Whether (and why) a plan identity lacks a durable approval recorded for
   * this project. The store holds records keyed by project scope, plan name,
   * and content key under a key scheme: the current scheme hashes the plan's
   * spec region (`"spec"` tag); the legacy scheme (untagged, written before
   * per-record scheme tags existed)
   * hashed the whole file. A record is `live` when its key equals the plan's
   * spec-region key (the current scheme) or its whole-file key (the legacy
   * scheme: a whole-file match proves the approved bytes are byte-identical,
   * so honoring it widens nothing); the first such match transparently
   * re-keys the record to the current scheme (in-memory, an approvals-table
   * upsert, and one replay-inert `plan-rekey` journal row). A record matching neither key
   * is `stale-key`: the plan was edited after approval, or the record cannot
   * prove the spec region unchanged; one cheap re-approval re-keys it. A
   * durable approval is a fact about a plan file's bytes (recorded when a
   * bound plan approval was captured) that lives outside the journal replay
   * window and the session bucket, so it survives replay-aging, a process
   * restart, and a new-task-scope reset. All arguments are sanitized before
   * the lookup; an unbound (empty) name or spec key reports `absent`, and a
   * bad-shaped whole key skips the legacy arm.
   * @param name The plan file name (path-free).
   * @param key The plan file's spec-region sha256 content key (current scheme).
   * @param wholeKey The plan file's whole-file sha256 key (legacy scheme).
   * @param projectDir The project directory the identity is checked under.
   * @param sessionID Optional journal-row provenance for the re-key row;
   *     omitted or failing the replay ID shape, the row carries no sessionID.
   * @param opts Optional probe mode: `rekey: false` runs the probe read-only
   *     (no transparent re-key write; see {@link planApprovalStateOf}); the
   *     default re-keys a content-verified legacy record.
   * @returns `live` when a record covers the identity (after any re-key),
   *     `stale-key` when a record matches neither key, `absent` otherwise.
   */
  planApprovalState(
    name: string,
    key: string,
    wholeKey: string,
    projectDir: string,
    sessionID?: string,
    opts?: { rekey?: boolean },
  ): DurablePlanApprovalState
  /**
   * Records a durable approval for a plan identity under a project: the bound
   * identity (name + content key) plus the project scope, persisted as one
   * row in the database `approvals` table through the storage port
   * (`upsertApproval`); a re-record overwrites the row in place, and the
   * in-memory probe cache, not the table, is what is bounded. All access
   * fails open: a failed write journals one error and leaves the in-memory
   * store without the record (the non-durable wall keeps applying), and
   * never throws; a bad-shaped argument is dropped without any write.
   * @param name The plan file name (path-free).
   * @param key The plan file's sha256 content key.
   * @param projectDir The project directory the approval was recorded under.
   * @param provenance Who approved the plan ("human" or "reviewer");
   *     omitted leaves the row's provenance column null. Informational
   *     only: no gate reads it, durability keys on the scheme column.
   */
  recordPlanApprovalDurable(
    name: string,
    key: string,
    projectDir: string,
    provenance?: "human" | "reviewer",
  ): void
  /**
   * Marks a parent session's reviewer APPROVE as credit-bearing: the fact
   * that a non-refused credit was earned for this session (a live mechanical
   * credit or a human `always` release) or restored from replay. The
   * `hasReviewApprove` flag lives on the session bucket, which a task-scope reset
   * rebuilds; the journal-recorded credit outlives that reset, so the ledger
   * carries this provenance bucket-free. It is the ledger's signal for the
   * landing gate's credit-driven escalation (a credited session's first push
   * arms the human ask instead of throwing `no-landing-approval`). Re-marks
   * are idempotent; LRU-capped like the other session maps.
   * @param sessionID The parent session ID the credit is bound to.
   */
  markCreditedApproval(sessionID: string): void
  /**
   * Whether a parent session carries a credit-bearing reviewer APPROVE mark
   * (see `markCreditedApproval`). Refusal-stamped credits are never marked, so
   * this reports the journaled provenance, not the live bucket flag.
   * @param sessionID The parent session ID to test.
   * @returns True when the session carries an earned credit mark.
   */
  hasCreditedApproval(sessionID: string): boolean
  /**
   * Returns the observe-mode admission phase for a session, stamping it when
   * the session is seen for the first time: the running `observed` total
   * increments once per unseen session ID, and the stamped phase is
   * `observe` while the total stays within the configured period, `enforce`
   * past it. `isNew` marks a first-time stamp: the caller journals exactly
   * one `observe` entry per new session (every stamp, not just the
   * completing one. The journaled session IDs ARE the admission dedup set at
   * replay: a stamp that never reaches the journal means a restart re-folds
   * a shorter set and re-increments the `observed` total for a session it
   * already counted, corrupting the period boundary. `completed` marks the
   * period boundary (the total just crossed the configured count on this
   * unseen session ID). A session journaled as admitted (a surviving
   * `would-block` line) but lacking a phase stamp restores its `observe`
   * phase without re-incrementing (a suppression presupposes an
   * observe-phase stamp that aged out of the replay tail). With a configured
   * period of 0, or for an empty session ID, the phase is `off` and nothing
   * is stamped.
   * @param sessionID The parent session ID to look up or stamp.
   * @returns The phase, whether this call stamped it, and whether the
   *     period just completed on this stamp.
   */
  observePhase(sessionID: string): { phase: ObservePhase; isNew: boolean; completed: boolean }
  /**
   * Records one suppressed enforcement decision: increments the running
   * would-block total and returns both running totals for the stamped
   * `would-block` entry. The session is also recorded as admitted: its
   * suppression presupposes an observe-phase stamp, and re-recording keeps
   * the dedup set whole when the stamp's line ages out of the replay tail.
   * @param sessionID The session whose decision was suppressed.
   * @returns The running `observed` and `wouldBlocks` totals.
   */
  noteWouldBlock(sessionID: string): { observed: number; wouldBlocks: number }
  /**
   * Returns the running observe-mode totals plus `pendingSummary`: true once
   * the `observed` total passes the configured period and no journaled
   * end-of-period summary marker exists in the replayed tail: the surfaced
   * summary is journaled as a `kind:"summary"` marker, so it never re-fires
   * after a restart.
   * @returns The totals and the pending-summary probe.
   */
  observeCounts(): { observed: number; wouldBlocks: number; pendingSummary: boolean }
  /**
   * Sets (or clears) a parent session's gate suspension. When on, the
   * session's enforcement decisions keep computing and journaling but every
   * deliberate block is suppressed (observe-like). Keyed per parent; the map
   * is LRU-capped at `maxSessions` like the other session maps. No-op on an
   * empty id.
   * @param sessionID The parent session ID.
   * @param on True to suspend, false to resume.
   */
  setSuspended(sessionID: string, on: boolean): void
  /**
   * Whether a parent session's gate enforcement is currently suspended (with
   * LRU promotion: the map is LRU by use).
   * @param sessionID The parent session ID to test.
   * @returns True when the session is suspended.
   */
  isSuspended(sessionID: string): boolean
  /**
   * Clears a session's gate state for a fresh start with NO restart-sticky
   * carry: the delete→new→cap→release-children sequence of `resetState` with
   * the `replayGrace` merge disabled (the suspension/resume fresh-start
   * contract: credit earned before the clear never rehydrates, even on the
   * grace prompt).
   * @param sessionID The parent session ID to clear.
   * @returns The number of registered child buckets whose metering counters
   *     were non-fresh before clearing (0 for a no-op release).
   */
  clearState(sessionID: string): number
}

/**
 * Upper bound on a replayed VERDICT marker string (a real marker fits
 *  well under this; anything longer is hostile padding). */
const MAX_REPLAY_MARKER_LEN = 512
/** Upper bound on a replayed plan file name (a path-free file name).
 *  Exported for the plan store, whose derived names must fit the same cap. */
export const MAX_REPLAY_NAME_LEN = 128
/** Upper bound on a replayed plan-store signature string. */
const MAX_REPLAY_SIG_LEN = 4096
/** sha256 hex: the shape of a journaled per-plan content key. */
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
/** Alphabet of a path-free plan file name (length bounded separately by
 *  `MAX_REPLAY_NAME_LEN`). */
const PLAN_NAME_RE = /^[A-Za-z0-9._-]+$/
/** Cap on per-dropped-line telemetry entries per boot; the overflow is
 *  journaled as one summary entry instead (bounded writes, like
 *  maxTrackedNearMiss elsewhere in the codebase). */
const MAX_REPLAY_TELEMETRY = 16
/** Cap on durable approval records remembered in the probe cache; over the
 *  cap the oldest entry is evicted (bounded memory, like the session maps).
 *  The durable records themselves live in the `approvals` table, which needs
 *  no cap here: an eviction only forgets the stale-key cache entry, never a
 *  durable record. */
const MAX_APPROVAL_RECORDS = 256
/** Upper bound on a replayed emitter agent name (a real agent name fits
 *  well under this; anything longer is hostile padding). */
const MAX_REPLAY_AGENT_LEN = 128
/** Upper bound on a replayed task fingerprint (an internal worktree/branch
 *  identity string; anything longer is hostile padding). */
const MAX_REPLAY_FP_LEN = 1024

/** Shape of a stored project scope token (a `projectScope` output). */
const PROJECT_SCOPE_RE = /^[0-9a-f]{16}$/
/** Upper bound on a replayed observe-mode counter (a real period stays far
 *  below this; anything larger is hostile padding). */
const MAX_REPLAY_OBSERVE_COUNT = 1_000_000

/**
 * One replay line rejected by validation, awaiting its telemetry entry.
 * `sessionID` is present only when the value already passed the shape check
 * (hostile bytes are never echoed back into the journal).
 */
interface ReplayDrop {
  reason:
    | "malformed"
    | "session-id"
    | "entry-shape"
    | "count-invalid"
    | "ensemble-identity-invalid"
    | "unverified"
  sessionID?: string
}

/** Eleven replay maps: nine last-wins stores, one per replayed entry kind,
 *  plus childEdges and scopeFolds.
 *  Observe-mode entries (`observe`/`would-block`) fold directly into the
 *  passed-in period state instead of a map here. The task-scope fold
 *  (`scopeFolds`) is NOT last-wins: it is the ordered per-session scope
 *  record the journal-ordered walk maintains from the plan-APPROVE,
 *  sticky-decision, and `task-complete` row families, and only its FINAL
 *  record is restored. `lastGateFp` parallels `lastGateResult` for the same
 *  `gate` entry kind: the last recorded flip's task fingerprint.
 *  `lastVerdictAgent` parallels `lastReviewVerdict` for the same `verdict`
 *  entry kind: the emitting agent of the last folded verdict (sanitized;
 *  `""` when the row carried no usable `agent`). */
interface ReplayMaps {
  lastGateResult: Map<string, string>
  /** The last recorded flip's task fingerprint (sanitized; absent when the
   *  row carried no usable `fp`). */
  lastGateFp: Map<string, string>
  lastPlanResult: Map<
    string,
    { result: string; plan: unknown; planKey: unknown; sig: unknown; plansRows: unknown }
  >
  lastReviewVerdict: Map<string, string>
  /** The last folded verdict's emitting agent (sanitized; `""` when the row
   *  carried no usable `agent`). */
  lastVerdictAgent: Map<string, string>
  lastEnsemble: Map<string, number>
  /** Last-wins ensemble identities per session (`ensemble-identity` rows,
   *  appended in journal order, clamped to the ensemble size keeping the
   *  newest). */
  lastEnsembleIdentities: Map<string, { agent: string; model: string }[]>
  lastRefusedApprove: Map<string, boolean>
  /** Last-wins engagement value per session (the `engagement` entry kind). */
  lastEngagement: Map<string, boolean>
  /** Last-wins `plan-review` action per session (`pause`/`accept`/`reject`). */
  lastPlanReview: Map<string, string>
  /** Last-wins `question` fold per session: the pending text ("" cleared)
   *  and the open row's epoch ms (0 cleared). */
  lastQuestion: Map<string, { pending: string; openedAt: number }>
  /** Restored child→parent edges (last-wins per child), for the setup re-seed. */
  childEdges: Map<string, { parent: string; agent: string }>
  /** Restored evidence hits (last-wins journaled timestamp per session), for
   *  the wiring layer's restore into the evidence tracker. */
  lastEvidence: Map<string, number>
  /** Ordered per-session task-scope fold (see {@link ScopeFold}). */
  scopeFolds: Map<string, ScopeFold>
}

/**
 * One ordered task-scope fold record for one session, maintained in journal
 * order by the replay walk from the three scope row families: a plan APPROVE
 * carrying a bound plan name establishes `activePlan` (a DIFFERENT name, or a
 * re-approval after a completion, restarts the scope (releases cleared,
 * retire cleared); a sticky decision row records the standing human release
 * within the current scope; a `task-complete` row clears the release and
 * marks the task retired. Only the FINAL record is restored, so a completion
 * supersedes earlier releases and a later approval restarts the scope.
 */
interface ScopeFold {
  /** The active task's plan identity (path-free name; "" unbound). */
  activePlan: string
  /** True once a `task-complete` row retired the task. */
  taskComplete: boolean
  /** The sticky human release within the current scope, or null. */
  sticky: StickyDecisionRow | null
}

/**
 * A fresh empty scope fold record.
 * @returns The empty record.
 */
function emptyScopeFold(): ScopeFold {
  return { activePlan: "", taskComplete: false, sticky: null }
}

/**
 * One folded sticky decision row: a task-scoped standing human release
 * journaled through the decision-row family. `stages` is present only for
 * waiver rows (the parsed waiver stage scope; empty = unscoped).
 */
interface StickyDecisionRow {
  /** The decision kind: `always` (a gate ask) or `waiver` (prompt capture). */
  decision: "always" | "waiver"
  /** The released surface: `plan`, `landing`, `hands-on`, or `waiver`. */
  kind: StickyReleaseKind
  /** Waiver stage scope (agent names); empty array = unscoped. */
  stages: string[]
}

/**
 * The observe-mode period state: the per-session admission phases, the
 * admitted-session dedup set, the running totals, and the end-of-period
 * summary marker. Restored last-wins by the boot replay and mutated at
 * runtime by the ledger's observe methods. The phase map, dedup set, and
 * totals are deliberately uncapped: evicting an admitted session ID would
 * let a later re-admission re-increment the `observed` total and corrupt
 * the period boundary (the double-count guard), so nothing here is subject
 * to the session-bucket LRU.
 */
interface ObservePeriod {
  /** Per-session admission phase (stamped `observe` entries only). */
  phases: Map<string, "observe" | "enforce">
  /** Journaled session IDs (admission stamps + would-blocks): the
   *  admission dedup set (see `observePhase`). */
  admitted: Set<string>
  /** Total admitted sessions (last-wins from the replayed tail). */
  observed: number
  /** Total suppressed blocks (last-wins from the replayed tail). */
  wouldBlocks: number
  /** True when the replayed tail holds a journaled summary marker. */
  summary: boolean
}

/**
 * A fresh empty observe-period state (the boot replay fills it).
 * @returns The empty period state.
 */
function newObservePeriod(): ObservePeriod {
  return { phases: new Map(), admitted: new Set(), observed: 0, wouldBlocks: 0, summary: false }
}

/** One durable approved-plan record (one `approvals` table row): the bound
 *  plan identity plus the project scope it was recorded under. */
interface ApprovalRecord {
  /** The plan file name (path-free, sanitized). */
  name: string
  /** The plan file's sha256 content key (sanitized). */
  key: string
  /** The project scope token (16 hex chars; see `projectScope`). */
  project: string
  /** Key scheme: "spec" = spec-region sha256 (current); absent = legacy
   *  whole-file sha256 (legacy untagged form) or an unknown-scheme record. */
  scheme?: "spec"
  /** Who approved the plan: "human" or "reviewer"; absent on pre-provenance
   *  rows (informational only, never read by a gate). */
  provenance?: "human" | "reviewer"
}

/**
 * Whether a plan identity is covered by a durable approval: `live` (a record
 * matches the spec key or the legacy whole-file key, content-verified),
 * `stale-key` (this process remembers a record for the plan's name that
 * matches neither key: the plan was edited after its in-process approval),
 * or `absent` (no usable record).
 */
export type DurablePlanApprovalState = "live" | "stale-key" | "absent"

/**
 * Fresh empty replay maps (the last-wins stores the boot replay fills).
 * @returns The empty map set.
 */
function newReplayMaps(): ReplayMaps {
  return {
    lastGateResult: new Map(),
    lastGateFp: new Map(),
    lastPlanResult: new Map(),
    lastReviewVerdict: new Map(),
    lastVerdictAgent: new Map(),
    lastEnsemble: new Map(),
    lastEnsembleIdentities: new Map(),
    lastRefusedApprove: new Map(),
    lastEngagement: new Map(),
    lastPlanReview: new Map(),
    lastQuestion: new Map(),
    childEdges: new Map(),
    lastEvidence: new Map(),
    scopeFolds: new Map(),
  }
}

/**
 * Journals one `replay` error telemetry row for a broken replay chain or an
 * unreadable replay read. The row appends through the journaler, chained
 * under tamper evidence; the journaler routes the sessionID-less row to the
 * shared journal itself. Fail-open.
 * @param journaler The ledger's journaler.
 * @param detail The family label and fold detail for a broken chain; omitted
 *     for the message-free unreadable-read row.
 */
function journalReplayError(journaler: LedgerJournaler, detail?: string): void {
  journaler.journal(
    detail === undefined
      ? { type: "replay", error: true }
      : { type: "replay", error: true, detail },
  )
}

/**
 * Journals one `replay-truncated` audit row for a boot replay whose per-family
 * tail bound skipped a row that carried gate-pass or task-result approval
 * state (see {@link rowCarriesApproval}). Exactly one row per boot. The row
 * appends through the journaler, chained under tamper evidence. Fail-open.
 * The row is replay-inert and status-inert by construction:
 * `parseReplayEntry` returns `null` for unknown types, so it folds nothing on
 * the next boot.
 * @param journaler The ledger's journaler.
 * @param tailLines The per-family tail bound the row records.
 */
function journalReplayTruncated(journaler: LedgerJournaler, tailLines: number): void {
  journaler.journal({ type: "replay-truncated", tailLines })
}

/**
 * Classifies one parsed replay row: does it carry gate-pass or task-result
 * verdict approval state? A `type:"gate"` row whose result is `PASS` and
 * whose enforce-unverified flavor did not flip at runtime (`verified ===
 * false` with `mode !== "flag"` never flipped) carries a pass; a
 * `type:"verdict"` row with `source:"task-result"` and an APPROVE marker
 * carries an approval. Attribution and refusal stamps are deliberately not
 * re-checked: the truncation flag is observability, not enforcement, and
 * over-reporting a skipped non-counted approval is benign (its history aged
 * out either way).
 *
 * Parity counterpart: `skippedCarriesApproval` in `scripts/journal-read.mjs`
 * (the CLI surfaces mirror this predicate by the documented
 * parity-duplication precedent).
 * @param entry The parsed payload of the candidate row.
 * @returns True when the row carried restorable approval state.
 */
function rowCarriesApproval(entry: Record<string, unknown>): boolean {
  if (entry.type === "gate") {
    return entry.result === "PASS" && !(entry.verified === false && entry.mode !== "flag")
  }
  if (entry.type === "verdict" && entry.source === "task-result") {
    return typeof entry.marker === "string" && verdictResultOf(entry.marker) === "APPROVE"
  }
  return false
}

/**
 * Parses one stored row's payload and classifies it through
 * {@link rowCarriesApproval}. A corrupt payload (a raw-database write)
 * classifies as not approval-carrying.
 * @param row The stored row older than a family's tail window.
 * @returns True when the row carried restorable approval state.
 */
function skippedRowCarriesApproval(row: EntryRow): boolean {
  try {
    const parsed: unknown = JSON.parse(row.payload)
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false
    return rowCarriesApproval(parsed as Record<string, unknown>)
  } catch {
    return false
  }
}

/**
 * Returns whether one family's tail bound skipped a row that carried
 * gate-pass or task-result approval state. The tail read keeps only the last
 * `tailLines` rows per family, so the skipped rows are invisible to the fold;
 * this probe reads the family's rows (transient: they are classified and
 * discarded, never folded) and checks the ones strictly below the window's
 * first sequence number. The per-family `seq` is the true append order, so
 * the filter is sequence-based, not timestamp-based: a cross-writer clock
 * skew that puts a skipped row's `ts` inside the window must not hide it. The
 * count guard skips the read entirely for a family whose whole history fits
 * the window, which bounds the probe's cost the same way the tail read is
 * bounded. Fail-open: a throwing probe read (an I/O error, corruption past
 * the open-time version check) journals one message-free `replay` error row
 * and reports no truncation instead of failing the boot; the family's
 * already-read tail rows still fold.
 * @param store The storage port to read through.
 * @param harness The harness data key.
 * @param family The family key.
 * @param familyRows The family's tail-window rows, oldest-first (non-empty).
 * @param journaler The ledger's journaler (the read-failure `replay` error
 *     row appends through it, chained).
 * @returns True when a skipped row carried restorable approval state.
 */
function familySkipsApproval(
  store: JournalStore,
  harness: string,
  family: string,
  familyRows: EntryRow[],
  journaler: LedgerJournaler,
): boolean {
  const boundary = familyRows[0]!
  try {
    if (store.countEntries({ harness, family }) <= familyRows.length) return false
    const older = store.readEntries({ harness, family })
    return older.some((r) => r.seq < boundary.seq && skippedRowCarriesApproval(r))
  } catch {
    journalReplayError(journaler)
    return false
  }
}

/**
 * Groups stored rows by family, keeping each family's rows oldest-first and
 * the families in first-seen (global id) order.
 * @param rows The stored rows, oldest-first.
 * @returns One row list per family, in first-seen order.
 */
function groupByFamily(rows: EntryRow[]): Map<string, EntryRow[]> {
  const byFamily = new Map<string, EntryRow[]>()
  for (const row of rows) {
    const list = byFamily.get(row.family)
    if (list === undefined) byFamily.set(row.family, [row])
    else list.push(row)
  }
  return byFamily
}

/**
 * Merges stored rows ts-ordered for the cross-family fold. An ISO-8601 `ts`
 * is lexicographically sortable; the sort is stable, so rows sharing a
 * timestamp keep their append (global id) order. That stable ts-ordered merge
 * is what makes the per-sessionID last-wins folds family-independent: a
 * session's rows fold in append order whichever families they were read from
 * (a migrated home can split a session's rows across families, legacy
 * shared-file rows carrying sessionIDs into family "shared"). The `ts` merge
 * only preserves the observe-mode global totals' last-wins behavior.
 * @param rows The collected rows, family by family.
 * @returns The merged rows, oldest-first by timestamp.
 */
function mergeTsOrdered(rows: EntryRow[]): EntryRow[] {
  return [...rows].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))
}

/**
 * Reads the replay window: the last `tailLines` rows of every family the
 * harness wrote, through the storage port's per-family tail. Each family's
 * tail is probed for skipped approval-carrying rows (the truncation flag),
 * optionally chain-verified before it joins the merge, and the collected
 * rows are merged ts-ordered.
 * @param store The storage port to read through.
 * @param harness The harness data key scoping the read.
 * @param tailLines The per-family tail bound in rows (non-positive reads
 *     nothing).
 * @param journaler The ledger's journaler (the `replay` error rows append
 *     through it, chained).
 * @param verifyReplay When true, each family's tail is chain-verified and
 *     only verified rows are collected; each broken family journals one
 *     `replay` error row with the fold detail and its excluded rows are
 *     pushed into `drops` as `unverified`. When false, every row folds.
 * @param drops The accumulator the `unverified` drops are pushed to
 *     (verification mode only).
 * @param trunc The mutable truncation accumulator: set to `hit: true` when
 *     any per-family bound skipped a row that carried approval state (see
 *     {@link familySkipsApproval}).
 * @returns The tail-window rows, oldest-first by timestamp (empty when
 *     nothing is read). Fail-open: a throwing tail read journals one
 *     message-free `replay` error row and returns an empty window instead of
 *     failing the boot (the two fail-closed startup guards are the only
 *     fail-closed paths).
 */
function readReplayRows(
  store: JournalStore,
  harness: string,
  tailLines: number,
  journaler: LedgerJournaler,
  verifyReplay: boolean,
  drops: ReplayDrop[],
  trunc: { hit: boolean },
): EntryRow[] {
  if (tailLines <= 0) return []
  let byFamily: Map<string, EntryRow[]>
  try {
    byFamily = groupByFamily(store.readEntries({ harness, tailPerFamily: tailLines }))
  } catch {
    journalReplayError(journaler)
    return []
  }
  const collected: EntryRow[] = []
  for (const [family, familyRows] of byFamily) {
    if (familySkipsApproval(store, harness, family, familyRows, journaler)) trunc.hit = true
    if (!verifyReplay) {
      collected.push(...familyRows)
      continue
    }
    const verdict = verifyReplayRows(familyRows, `${harness}/${family}`)
    collected.push(...verdict.verified)
    // The verdict's detail already names the composite family label; the
    // row carries it unprefixed to avoid a doubled `<harness>/<family>:`.
    if (verdict.broken) journalReplayError(journaler, verdict.detail)
    for (let i = 0; i < verdict.dropped; i++) drops.push({ reason: "unverified" })
  }
  return mergeTsOrdered(collected)
}

/**
 * Parses one stored row's payload for the boot replay.
 * @param payload The row's stored payload JSON (the entry's data fields).
 * @returns The parsed record when `payload` is a JSON object of a replay-typed
 *     kind (`gate`, `plan`, `verdict`, `ensemble`, `observe`,
 *     `would-block`, `suspended`, `child-edge`, `evidence`, `permission`); `"malformed"` when
 *     the payload does not parse to an object record (a JSON error, a
 *     non-object, or an array); and `null` for every other, replay-inert
 *     row (any other entry type): inert rows stay inert without
 *     telemetry, exactly as before. `permission` rows are admitted for the
 *     sticky-decision fold only (see {@link foldStickyDecision}); ask rows,
 *     forced-ask consumes, and other `permission` audit flavors fold inert.
 */
function parseReplayEntry(payload: string): Record<string, unknown> | "malformed" | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return "malformed"
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "malformed"
  const entry = parsed as Record<string, unknown>
  if (
    entry.type !== "gate" &&
    entry.type !== "plan" &&
    entry.type !== "verdict" &&
    entry.type !== "ensemble" &&
    entry.type !== "ensemble-identity" &&
    entry.type !== "observe" &&
    entry.type !== "would-block" &&
    entry.type !== "suspended" &&
    entry.type !== "child-edge" &&
    entry.type !== "evidence" &&
    entry.type !== "permission" &&
    entry.type !== "task-complete" &&
    entry.type !== "engagement" &&
    entry.type !== "plan-impact" &&
    entry.type !== "plan-review" &&
    entry.type !== "question"
  ) {
    return null
  }
  return entry
}

/**
 * Folds a `gate` entry into the last-wins result and fingerprint maps. Only
 * `PASS`/`FAIL` replay (a `WAIVED` or other sub-kind stays inert). The
 * flipping-entry rule: an enforce-mode unverified PASS never flipped (nor did
 * it at runtime), so it is not recorded as the deciding last result; a
 * flag-mode unverified PASS DID flip at runtime and restores green; a
 * field-less legacy PASS restores (fail-open, documented). The task
 * fingerprint is last-wins on PASS and FAIL alike (a trailing FAIL's
 * fingerprint is restored even though the gate stays red, so a later
 * recovery sees the right identity); the enforce-unverified early return
 * folds neither result nor fingerprint.
 * @param entry The parsed `gate` entry.
 * @param lastGateResult The last-wins gate-result map to fill.
 * @param lastGateFp The last-wins gate-fingerprint map to fill.
 * @param sessionID The validated session ID.
 */
function foldGate(
  entry: Record<string, unknown>,
  lastGateResult: Map<string, string>,
  lastGateFp: Map<string, string>,
  sessionID: string,
): void {
  const result = entry.result
  if (result === "PASS") {
    if (entry.verified === false && entry.mode !== "flag") return
    recordGateFlip(lastGateResult, lastGateFp, sessionID, result, entry.fp)
    return
  }
  if (result === "FAIL") recordGateFlip(lastGateResult, lastGateFp, sessionID, result, entry.fp)
}

/**
 * Records one flipping gate result last-wins: the result always, and the
 * sanitized task fingerprint only when the row carries a non-empty one (a
 * legacy row without `fp` leaves a previously folded fingerprint standing).
 * @param lastGateResult The last-wins gate-result map to fill.
 * @param lastGateFp The last-wins gate-fingerprint map to fill.
 * @param sessionID The validated session ID.
 * @param result The flipping result (`PASS` or `FAIL`).
 * @param fp The raw `fp` field of the gate entry.
 */
function recordGateFlip(
  lastGateResult: Map<string, string>,
  lastGateFp: Map<string, string>,
  sessionID: string,
  result: string,
  fp: unknown,
): void {
  lastGateResult.set(sessionID, result)
  const fingerprint = sanitizeFingerprint(fp)
  if (fingerprint !== "") lastGateFp.set(sessionID, fingerprint)
}

/**
 * Applies a bound plan approval to the session's ordered scope fold: a
 * binding APPROVE establishes `activePlan`; a DIFFERENT name, or a
 * re-approval after a completion, restarts the scope (release cleared, retire
 * cleared). An unbound approval (`""`) is a no-op for scope. Sanitizes the
 * raw journaled name through `sanitizePlanName`.
 * @param maps The replay maps holding the scope folds.
 * @param sessionID The validated session ID.
 * @param plan The raw `plan` field of the plan entry.
 */
function applyPlanApprovalScope(maps: ReplayMaps, sessionID: string, plan: unknown): void {
  const name = sanitizePlanName(plan)
  if (name === "") return
  const fold = maps.scopeFolds.get(sessionID) ?? emptyScopeFold()
  if (name !== fold.activePlan || fold.taskComplete) {
    fold.sticky = null
    fold.taskComplete = false
    fold.activePlan = name
    maps.scopeFolds.set(sessionID, fold)
    // A scope-restarting approval begins a new task: the prior scope's
    // ensemble count and refusal stamp are task-scoped and must not carry
    // (the runtime reset-at-capture approval rebuilds a fresh bucket).
    clearEnsembleReplay(maps, sessionID)
  }
}

/**
 * Folds a `plan` entry into the last-wins result map and the ordered scope
 * fold. Only `APPROVE`/`BLOCK` replay (a `WAIVED`/`STALE` or other sub-kind
 * stays inert). The identity fields (plan/planKey/plansSig) are stored raw;
 * the restore loop sanitizes them; a bound APPROVE additionally drives the
 * scope fold (see {@link applyPlanApprovalScope}).
 * @param entry The parsed `plan` entry.
 * @param maps The replay maps to fill.
 * @param sessionID The validated session ID.
 */
function foldPlan(entry: Record<string, unknown>, maps: ReplayMaps, sessionID: string): void {
  const result = entry.result
  if (result !== "APPROVE" && result !== "BLOCK") return
  maps.lastPlanResult.set(sessionID, {
    result,
    plan: entry.plan,
    planKey: entry.planKey,
    sig: entry.plansSig,
    plansRows: entry.plansRows,
  })
  if (result === "APPROVE") applyPlanApprovalScope(maps, sessionID, entry.plan)
}

/**
 * Sanitizes a replayed emitter agent name: a string within the length bound.
 * Anything else (a non-string or an over-length value) degrades to the
 * empty agent, which matches no configured reviewer name (a degraded
 * attribution is inert, never a drop). The agent is only ever
 * equality-compared against the configured reviewer name, so the length
 * bound is the only defense needed; never throws.
 * @param agent The raw `agent` field of a replayed verdict or child-edge
 *     entry.
 * @returns The agent name, or `""` when unattributed.
 */
export function sanitizeReplayAgent(agent: unknown): string {
  if (typeof agent !== "string" || agent.length > MAX_REPLAY_AGENT_LEN) return ""
  return agent
}

/**
 * Folds a `verdict` entry into the last-wins verdict and agent maps. Only
 * delivery-attributed sources are credited: `task-result` (the foreground
 * execute.after delivery) and `subagent-synthetic` (the background
 * `session.inbox.enqueued` subagent completion, which credits the same way
 * at runtime), so a verdict streamed in child text never restores the flag
 * (this is how the invariant holds across a restart too), and a trailing
 * `VERDICT: BLOCK` leaves the flag off (the recency
 * boundary is the last verdict, not task reset). The marker must be a string
 * within the marker bound; a shape violation is a drop, never a silent skip
 * (a hostile marker never folded at runtime either). The emitting agent is
 * folded last-wins beside the verdict (sanitized; a legacy row without
 * `agent` degrades to `""`), so the restore can credit only the verdicts the
 * configured reviewer agent emitted.
 * @param entry The parsed `verdict` entry.
 * @param lastReviewVerdict The last-wins verdict map to fill.
 * @param lastVerdictAgent The last-wins verdict-agent map to fill.
 * @param sessionID The validated session ID.
 * @returns A shape drop for an invalid marker, or `null` when folded or inert.
 */
function foldVerdict(
  entry: Record<string, unknown>,
  lastReviewVerdict: Map<string, string>,
  lastVerdictAgent: Map<string, string>,
  sessionID: string,
): ReplayDrop | null {
  if (entry.source !== "task-result" && entry.source !== "subagent-synthetic") return null
  const marker = entry.marker
  if (typeof marker !== "string" || marker.length > MAX_REPLAY_MARKER_LEN) {
    return { reason: "entry-shape", sessionID }
  }
  lastReviewVerdict.set(sessionID, verdictResultOf(marker))
  lastVerdictAgent.set(sessionID, sanitizeReplayAgent(entry.agent))
  return null
}

/**
 * Clears the session's ensemble replay state (count, identities, refusal
 * stamp) at a task boundary: the ensemble count and refusal stamp are
 * task-scoped at runtime (freshCounters zeroes them on every task-scope
 * reset), so journal rows from a prior task scope must not restore into the
 * next task's bucket. Later (new-task) ensemble rows re-populate the maps in
 * ts order.
 * @param maps The replay maps holding the ensemble state.
 * @param sessionID The validated session ID.
 */
function clearEnsembleReplay(maps: ReplayMaps, sessionID: string): void {
  maps.lastEnsemble.delete(sessionID)
  maps.lastEnsembleIdentities.delete(sessionID)
  maps.lastRefusedApprove.delete(sessionID)
}

/**
 * Decides whether a retired task's ensemble state must survive the
 * task-complete fold for the interrupted-review recovery carry: a green
 * gate, at least one counted dispatch, and no credited approval (neither a
 * reviewer-attributed APPROVE verdict nor a human grant clear). Mirrors the
 * runtime `isInterruptedReview` over the replay maps; the waived-rounds
 * witness is not replay-restorable, so the dispatch count is the only
 * witness here. The verdict clause mirrors the credited-approval semantics of
 * `restoreReviewApprovals`: an APPROVE keeps the count only when it would NOT
 * be credited there (i.e. it carries an explicit refusal stamp
 * `refusedApprove:true`, or it is attributed to an agent other than the
 * configured reviewer). A credited APPROVE means the review completed, so the
 * count is cleared like any other completed task. The verdict comparison is a
 * raw string compare (not `verdictResultOf`): the map already stores the
 * classified result.
 * @param maps The replay maps holding the ensemble state.
 * @param sessionID The validated session ID.
 * @param reviewerAgent The configured reviewer agent name a credited verdict
 *     must be attributed to (same value `restoreReviewApprovals` compares).
 * @returns `true` when the retired task's count is the recovery carry's witness.
 */
function replayInterruptedReview(
  maps: ReplayMaps,
  sessionID: string,
  reviewerAgent: string,
): boolean {
  const verdictCredited =
    maps.lastReviewVerdict.get(sessionID) === "APPROVE" &&
    maps.lastRefusedApprove.get(sessionID) !== true &&
    maps.lastVerdictAgent.get(sessionID) === reviewerAgent
  return (
    maps.lastGateResult.get(sessionID) === "PASS" &&
    (maps.lastEnsemble.get(sessionID) ?? 0) >= 1 &&
    !verdictCredited &&
    maps.lastRefusedApprove.get(sessionID) !== false
  )
}

/**
 * Folds an `ensemble` entry into the last-wins count map. The count must be
 * a non-negative integer; a count above the ensemble size clamps to it
 * (enforcement only tests `>= reviewEnsembleSize`, so the clamped restore
 * is enforcement-equivalent), and a non-integer or negative count is a drop.
 * The entry's explicit `refusedApprove` stamp follows the last valid entry:
 * an explicit refusal, an explicit human-grant clear, or an absent field
 * (which un-stamps a prior refusal, matching the runtime rule).
 * @param entry The parsed `ensemble` entry.
 * @param lastEnsemble The last-wins count map to fill.
 * @param lastRefusedApprove The last-wins refusal-stamp map to fill.
 * @param sessionID The validated session ID.
 * @param size The configured reviewer ensemble size
 *     (`config.reviewEnsembleSize`).
 * @returns A count drop for an invalid count, or `null` when folded.
 */
function foldEnsemble(
  entry: Record<string, unknown>,
  lastEnsemble: Map<string, number>,
  lastRefusedApprove: Map<string, boolean>,
  sessionID: string,
  size: number,
): ReplayDrop | null {
  const count = entry.count
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
    return { reason: "count-invalid", sessionID }
  }
  lastEnsemble.set(sessionID, Math.min(count, size))
  if (entry.refusedApprove === true) lastRefusedApprove.set(sessionID, true)
  else if (entry.refusedApprove === false) lastRefusedApprove.set(sessionID, false)
  else lastRefusedApprove.delete(sessionID)
  return null
}

/**
 * Folds an `ensemble-identity` entry into the per-session identity list.
 * The `agent` and `model` fields must be strings when present (a row
 * carrying a non-string identity field is dropped); the row appends
 * `{agent, model}` (absent fields as `""`) to the session's list, clamped
 * to the ensemble size keeping the newest entries (enforcement only reads
 * the newest `reviewEnsembleSize` identities).
 * @param entry The parsed `ensemble-identity` entry.
 * @param maps The last-wins maps to fill.
 * @param sessionID The validated session ID.
 * @param size The configured reviewer ensemble size
 *     (`config.reviewEnsembleSize`).
 * @returns An identity drop for a non-string field, or `null` when folded.
 */
function foldEnsembleIdentity(
  entry: Record<string, unknown>,
  maps: ReplayMaps,
  sessionID: string,
  size: number,
): ReplayDrop | null {
  if (entry.agent !== undefined && typeof entry.agent !== "string")
    return { reason: "ensemble-identity-invalid", sessionID }
  if (entry.model !== undefined && typeof entry.model !== "string")
    return { reason: "ensemble-identity-invalid", sessionID }
  const list = maps.lastEnsembleIdentities.get(sessionID) ?? []
  list.push({
    agent: typeof entry.agent === "string" ? entry.agent : "",
    model: typeof entry.model === "string" ? entry.model : "",
  })
  maps.lastEnsembleIdentities.set(sessionID, list.slice(Math.max(0, list.length - size)))
  return null
}

/**
 * Validates and extracts the `observed`/`wouldBlocks` pair carried by an
 * observe-mode replay entry: both must be non-negative integers within the
 * counter bound (a real period stays far below it; anything larger or
 * non-integer is hostile padding, not a count).
 * @param entry The parsed `observe` or `would-block` entry.
 * @returns The validated counts, or `null` when either fails its shape.
 */
function validateObserveCounts(
  entry: Record<string, unknown>,
): { observed: number; wouldBlocks: number } | null {
  const { observed, wouldBlocks } = entry
  if (
    typeof observed !== "number" ||
    !Number.isInteger(observed) ||
    observed < 0 ||
    observed > MAX_REPLAY_OBSERVE_COUNT
  ) {
    return null
  }
  if (
    typeof wouldBlocks !== "number" ||
    !Number.isInteger(wouldBlocks) ||
    wouldBlocks < 0 ||
    wouldBlocks > MAX_REPLAY_OBSERVE_COUNT
  ) {
    return null
  }
  return { observed, wouldBlocks }
}

/**
 * Folds an `observe` entry into the period state. An end-of-period summary
 * marker (`kind:"summary"`) folds inert: it is exempt from the phase check
 * and sets only the summary flag (the `pendingSummary` probe), never the
 * per-session phase, the dedup set, or the totals. A plain admission stamp
 * requires an exact `observe`/`enforce` phase and records the session as
 * admitted. The totals are last-wins.
 * @param entry The parsed `observe` entry.
 * @param period The period state to fill.
 * @param sessionID The validated session ID.
 * @returns A drop record for invalid counts or a bad phase, or `null` when
 *     folded (a summary marker folds with no drop).
 */
function foldObserve(
  entry: Record<string, unknown>,
  period: ObservePeriod,
  sessionID: string,
): ReplayDrop | null {
  const counts = validateObserveCounts(entry)
  if (counts === null) return { reason: "count-invalid", sessionID }
  if (entry.kind === "summary") {
    period.summary = true
    return null
  }
  if (entry.phase !== "observe" && entry.phase !== "enforce") {
    return { reason: "entry-shape", sessionID }
  }
  period.phases.set(sessionID, entry.phase)
  period.admitted.add(sessionID)
  period.observed = counts.observed
  period.wouldBlocks = counts.wouldBlocks
  return null
}

/**
 * Folds a `would-block` entry into the period state: records the session as
 * admitted (its suppression presupposes an observe-phase stamp) and applies
 * last-wins to the totals. The entry's `cause` is audit-only and never
 * folded.
 * @param entry The parsed `would-block` entry.
 * @param period The period state to fill.
 * @param sessionID The validated session ID.
 * @returns A count drop for invalid counters, or `null` when folded.
 */
function foldWouldBlock(
  entry: Record<string, unknown>,
  period: ObservePeriod,
  sessionID: string,
): ReplayDrop | null {
  const counts = validateObserveCounts(entry)
  if (counts === null) return { reason: "count-invalid", sessionID }
  period.admitted.add(sessionID)
  period.observed = counts.observed
  period.wouldBlocks = counts.wouldBlocks
  return null
}

/**
 * Folds a `suspended` entry into the suspension map: an `action:"off"` sets
 * the session suspended, an `action:"on"` clears it (both last-wins, so the
 * later marker in a restart's replay tail decides). Two flavors fold inert:
 * they record a refusal or a suppression, never a suspension change: a
 * `refused:true` entry (the `allowSuspend:false` refusal journal, which never
 * touched ledger state and must not resurrect a suspension after a restart)
 * and the `event:"would-block"` audit entry. Any other (missing or unknown)
 * action is a shape drop: a hostile action must not silently toggle the flag.
 * @param entry The parsed `suspended` entry.
 * @param suspended The suspension map to fill.
 * @param sessionID The validated session ID.
 * @returns A shape drop for an invalid action, or `null` when folded (or the
 *     audit flavor, which folds nothing and drops nothing).
 */
function foldSuspended(
  entry: Record<string, unknown>,
  suspended: Map<string, true>,
  sessionID: string,
): ReplayDrop | null {
  if (entry.event === "would-block" || entry.refused === true) return null
  if (entry.action !== "off" && entry.action !== "on") {
    return { reason: "entry-shape", sessionID }
  }
  if (entry.action === "off") suspended.set(sessionID, true)
  else suspended.delete(sessionID)
  return null
}

/** Upper bound on a replayed sticky decision row's stage list (a real
 *  waiver scope names a handful of pipeline stages; anything longer is
 *  hostile padding). */
const MAX_REPLAY_STAGES = 16

/**
 * Sanitizes a replayed waiver stage list: an array of bounded strings. Any
 * non-array shape, a non-string element, or an over-length element degrades
 * the whole scope to unscoped (the consumer's `waiverCovers` treats an
 * empty scope as covering every stage, so a degraded restore stays a live
 * release (fail-open in the release direction, which is what the human
 * granted; the stage names are never an enforcement input beyond matching).
 * @param stages The raw `stages` field of a sticky waiver row.
 * @returns The sanitized stage names (empty when unscoped or degraded).
 */
function sanitizeStickyStages(stages: unknown): string[] {
  if (!Array.isArray(stages)) return []
  const names: string[] = []
  for (const stage of stages) {
    if (typeof stage !== "string" || stage.length < 1 || stage.length > MAX_REPLAY_AGENT_LEN) {
      return []
    }
    names.push(stage)
  }
  return names.slice(0, MAX_REPLAY_STAGES)
}

/**
 * Folds a `permission` decision row into the session's ordered scope fold
 * (the sticky release within the current scope). Three flavors fold inert
 * without a drop: any row carrying `action` (an ask row) or `event` (a
 * forced-ask consume, a latch-steal, a suspicion, an unrecorded reply):
 * audit rows, never decisions. A legacy decision row without `scope`
 * (pre-sticky rows stay replay-inert, exactly as before this fold existed).
 * A row with `scope:"task"` and a valid decision/kind pair folds; anything
 * else (a non-allowlisted decision, a bad kind, a wrong scope) is a shape
 * drop: a hostile row must not silently decide a release.
 * @param entry The parsed `permission` entry.
 * @param maps The replay maps to fill.
 * @param sessionID The validated session ID.
 * @returns A shape drop for an invalid sticky row, or `null` when folded or
 *     inert.
 */
function foldStickyDecision(
  entry: Record<string, unknown>,
  maps: ReplayMaps,
  sessionID: string,
): ReplayDrop | null {
  if (entry.action !== undefined || entry.event !== undefined) return null
  if (entry.scope === undefined) return null // legacy decision row: replay-inert as before
  if (entry.scope !== "task") return { reason: "entry-shape", sessionID }
  const decision = entry.decision
  if (decision !== "always" && decision !== "waiver") return { reason: "entry-shape", sessionID }
  const kind = entry.kind
  if (kind !== "plan" && kind !== "landing" && kind !== "hands-on" && kind !== "waiver") {
    return { reason: "entry-shape", sessionID }
  }
  const fold = maps.scopeFolds.get(sessionID) ?? emptyScopeFold()
  fold.sticky = {
    decision,
    kind,
    stages: decision === "waiver" ? sanitizeStickyStages(entry.stages) : [],
  }
  maps.scopeFolds.set(sessionID, fold)
  return null
}

/**
 * Folds a `task-complete` entry into the session's ordered scope fold: the
 * explicit/implicit retire clears the sticky human release within the
 * current scope and marks the task complete, so the FINAL restored record
 * carries the retirement (a later plan APPROVE restarts the scope). The
 * optional `plan` field is audit-only (the retired plan's name, when bound)
 * and is not validated into state.
 * @param entry The parsed `task-complete` entry.
 * @param maps The replay maps to fill.
 * @param sessionID The validated session ID.
 * @param reviewerAgent The configured reviewer agent name, threaded to the
 *     interrupted-review predicate (see `replayInterruptedReview`).
 */
function foldTaskComplete(maps: ReplayMaps, sessionID: string, reviewerAgent: string): void {
  const fold = maps.scopeFolds.get(sessionID) ?? emptyScopeFold()
  fold.sticky = null
  fold.taskComplete = true
  maps.scopeFolds.set(sessionID, fold)
  // A completed task's ensemble state is task-scoped: the count and refusal
  // stamp must not restore into the next task's bucket, unless the review
  // was interrupted mid-flight, where the count is the recovery carry's
  // witness (isInterruptedReview on the restored bucket).
  if (!replayInterruptedReview(maps, sessionID, reviewerAgent)) clearEnsembleReplay(maps, sessionID)
}

/**
 * Folds a `child-edge` entry into the re-seed edge map (last-wins per child).
 * The parent ID must pass the host session-ID shape (a hostile parent is a
 * drop, never folded); the emitter agent is optional: a non-string or
 * over-length value degrades to "" (the re-seed then skips the emitter
 * cache for that child) without dropping the edge.
 * @param entry The parsed `child-edge` entry.
 * @param maps The last-wins maps to fill.
 * @param sessionID The validated child session ID.
 * @returns A session-id drop for an invalid parent, or `null` when folded.
 */
function foldChildEdge(
  entry: Record<string, unknown>,
  maps: ReplayMaps,
  sessionID: string,
): ReplayDrop | null {
  const parent = entry.parent
  if (typeof parent !== "string" || !REPLAY_SESSION_RE.test(parent)) {
    return { reason: "session-id", sessionID }
  }
  const agent = entry.agent
  maps.childEdges.set(sessionID, {
    parent,
    agent: sanitizeReplayAgent(agent),
  })
  return null
}

/**
 * Upper bound on a replayed evidence timestamp string (a real ISO stamp fits
 * comfortably; a hostile payload is rejected before parsing).
 */
const MAX_REPLAY_EVIDENCE_TS_LEN = 64

/**
 * Sanitizes a replayed evidence hit timestamp: a finite non-negative number
 * floors to its integer epoch-ms value, and an ISO stamp string (the shape
 * the journaler writes) parses to its epoch-ms value; anything else (hostile,
 * missing, or unparseable) degrades to 0, which the tracker's max-merge
 * treats as "no timestamp advance" without dropping the hit.
 * @param ts The raw `ts` field of a replayed `evidence` row.
 * @returns The sanitized epoch-ms timestamp (0 when unusable).
 */
export function sanitizeReplayEvidenceTs(ts: unknown): number {
  if (typeof ts === "number") {
    if (!Number.isFinite(ts) || ts < 0) return 0
    return Math.floor(ts)
  }
  if (typeof ts === "string" && ts.length > 0 && ts.length <= MAX_REPLAY_EVIDENCE_TS_LEN) {
    const parsed = Date.parse(ts)
    if (!Number.isNaN(parsed) && parsed >= 0) return parsed
  }
  return 0
}

/**
 * Folds an `evidence` row into the last-wins hit map: only `event:"observed"`
 * rows with `exit === 0` fold (exactly the shape `correlateBashEvidence`
 * journals for a recorded hit); any other event or a non-zero exit is
 * fold-inert. The row's `ts` is sanitized (see
 * {@link sanitizeReplayEvidenceTs}).
 * @param entry The parsed `evidence` entry.
 * @param maps The last-wins maps to fill.
 * @param sessionID The validated session ID the hit was journaled under.
 * @returns Always null (the row folds or is inert; never dropped).
 */
function foldEvidence(
  entry: Record<string, unknown>,
  maps: ReplayMaps,
  sessionID: string,
): ReplayDrop | null {
  if (entry.event !== "observed" || entry.exit !== 0) return null
  maps.lastEvidence.set(sessionID, sanitizeReplayEvidenceTs(entry.ts))
  return null
}

/**
 * One per-kind replay fold arm: folds a parsed journal entry of a known
 * `type` into the last-wins maps / period state, returning the kind's drop
 * record (or `null` when the entry folded).
 */
type ReplayFoldArm = (
  entry: Record<string, unknown>,
  maps: ReplayMaps,
  sessionID: string,
  period: ObservePeriod,
  suspended: Map<string, true>,
  reviewerAgent: string,
  ensembleSize: number,
) => ReplayDrop | null

/** Folds an `engagement` row: last-wins boolean per session. */
function foldEngagement(
  entry: Record<string, unknown>,
  maps: ReplayMaps,
  sessionID: string,
): ReplayDrop | null {
  const engaged = entry.engaged
  if (typeof engaged === "boolean") maps.lastEngagement.set(sessionID, engaged)
  return null
}

/**
 * Folds a `plan-review` row: last-wins action per session, recorded only for
 * the three lifecycle literals (`pause`/`accept`/`reject`); a hostile or
 * unknown action drops the record (fold-inert, like a non-boolean
 * engagement field).
 * @param entry The parsed `plan-review` entry.
 * @param maps The replay maps holding the last-wins plan-review map.
 * @param sessionID The validated session ID.
 * @returns Always null (the row folds or is inert; never dropped).
 */
function foldPlanReview(
  entry: Record<string, unknown>,
  maps: ReplayMaps,
  sessionID: string,
): ReplayDrop | null {
  const action = entry.action
  if (action === "pause" || action === "accept" || action === "reject") {
    maps.lastPlanReview.set(sessionID, action)
  }
  return null
}

/**
 * Sanitizes a replayed question text: a non-empty string within the name
 * length bound. Anything else degrades to the empty text (the pause then
 * blocks with an empty quoted question rather than a hostile payload).
 * @param question The raw `question` field of a replayed `question` row.
 * @returns The question text, or "" when unusable.
 */
function sanitizeQuestion(question: unknown): string {
  if (
    typeof question !== "string" ||
    question.length < 1 ||
    question.length > MAX_REPLAY_NAME_LEN
  ) {
    return ""
  }
  return question
}

/**
 * Folds a `question` row: last-wins per session. An `open` row records the
 * pending text and the row `ts` (epoch ms, the timeout clock's anchor, so a
 * restart does not reset it); an `answer`/`cancel`/`timeout` row records the
 * cleared pair. A suppressed open (an audit-only observation from a
 * non-executor emitter) folds nothing. Unknown actions and hostile fields
 * are fold-inert.
 * @param entry The parsed `question` entry.
 * @param maps The replay maps holding the last-wins question map.
 * @param sessionID The validated session ID.
 * @returns Always null (the row folds or is inert; never dropped).
 */
function foldQuestion(
  entry: Record<string, unknown>,
  maps: ReplayMaps,
  sessionID: string,
): ReplayDrop | null {
  const action = entry.action
  if (action === "open") {
    if (entry.authority === "suppressed") return null
    const ts =
      typeof entry.ts === "string" && !Number.isNaN(Date.parse(entry.ts)) ? Date.parse(entry.ts) : 0
    maps.lastQuestion.set(sessionID, { pending: sanitizeQuestion(entry.question), openedAt: ts })
    return null
  }
  if (action === "answer" || action === "cancel" || action === "timeout") {
    maps.lastQuestion.set(sessionID, { pending: "", openedAt: 0 })
  }
  return null
}

/** Dispatch table for the replay fold: one arm per known entry `type`.
 *  Unknown types (and the inert `plan-impact` rows) fall through to the
 *  ensemble arm via the `foldReplayLine` fallback, matching the historical
 *  if-chain's tail. */
const REPLAY_FOLDS: Record<string, ReplayFoldArm> = {
  gate: (entry, maps, sessionID) => {
    foldGate(entry, maps.lastGateResult, maps.lastGateFp, sessionID)
    return null
  },
  plan: (entry, maps, sessionID) => {
    foldPlan(entry, maps, sessionID)
    return null
  },
  verdict: (entry, maps, sessionID) =>
    foldVerdict(entry, maps.lastReviewVerdict, maps.lastVerdictAgent, sessionID),
  observe: (entry, _maps, sessionID, period) => foldObserve(entry, period, sessionID),
  "would-block": (entry, _maps, sessionID, period) => foldWouldBlock(entry, period, sessionID),
  suspended: (entry, _maps, sessionID, _period, suspended) =>
    foldSuspended(entry, suspended, sessionID),
  "child-edge": (entry, maps, sessionID) => foldChildEdge(entry, maps, sessionID),
  evidence: (entry, maps, sessionID) => foldEvidence(entry, maps, sessionID),
  permission: (entry, maps, sessionID) => foldStickyDecision(entry, maps, sessionID),
  "task-complete": (_entry, maps, sessionID, _period, _suspended, reviewerAgent) => {
    foldTaskComplete(maps, sessionID, reviewerAgent)
    return null
  },
  engagement: (entry, maps, sessionID) => foldEngagement(entry, maps, sessionID),
  "plan-review": (entry, maps, sessionID) => foldPlanReview(entry, maps, sessionID),
  question: (entry, maps, sessionID) => foldQuestion(entry, maps, sessionID),
  "plan-impact": () => null,
  "ensemble-identity": (entry, maps, sessionID, _period, _suspended, _reviewerAgent, size) =>
    foldEnsembleIdentity(entry, maps, sessionID, size),
}

/**
 * Folds one parsed replay-typed journal entry into the replay state, by
 * dispatching on `entry.type` through `REPLAY_FOLDS`; unknown types fall to
 * the ensemble arm (the historical if-chain's fallback).
 * @param entry The parsed replay-typed entry.
 * @param maps The last-wins maps to fill.
 * @param sessionID The validated session ID.
 * @param period The observe-mode period state to fill (observe-mode kinds
 *     only).
 * @param suspended The suspended-session map to fill (`suspended` kind only).
 * @param reviewerAgent The configured reviewer agent name, threaded to the
 *     `task-complete` fold's interrupted-review predicate.
 * @param ensembleSize The configured reviewer ensemble size, threaded to the
 *     ensemble folds' clamp/window.
 * @returns The kind's drop record, or `null` when the entry folded (or is an
 *     inert sub-kind, which folds nothing and drops nothing).
 */
function foldReplayLine(
  entry: Record<string, unknown>,
  maps: ReplayMaps,
  sessionID: string,
  period: ObservePeriod,
  suspended: Map<string, true>,
  reviewerAgent: string,
  ensembleSize: number,
): ReplayDrop | null {
  const fold = REPLAY_FOLDS[entry.type as string]
  if (fold) return fold(entry, maps, sessionID, period, suspended, reviewerAgent, ensembleSize)
  return foldEnsemble(entry, maps.lastEnsemble, maps.lastRefusedApprove, sessionID, ensembleSize)
}

/**
 * Journals one `suppressed`-style telemetry entry per dropped replay row,
 * capped at `MAX_REPLAY_TELEMETRY` per-row entries plus a single summary
 * entry naming the suppressed remainder when the cap is exceeded (bounded
 * writes: a hostile journal cannot force unbounded appends per boot). The
 * entries are replay-inert and status-inert by construction: neither the
 * boot replay nor the status chain reads a `kind:"replay"` row. The rows
 * append through the journaler (chained under tamper evidence); the
 * journaler is fail-open by contract, so this never throws.
 * @param journaler The ledger's journaler.
 * @param drops The dropped rows, oldest-first.
 */
function journalReplayDrops(journaler: LedgerJournaler, drops: ReplayDrop[]): void {
  if (drops.length === 0) return
  for (const drop of drops.slice(0, MAX_REPLAY_TELEMETRY)) {
    journaler.journal({
      type: "suppressed",
      kind: "replay",
      reason: drop.reason,
      ...(drop.sessionID !== undefined ? { sessionID: drop.sessionID } : {}),
    })
  }
  if (drops.length > MAX_REPLAY_TELEMETRY) {
    journaler.journal({
      type: "suppressed",
      kind: "replay",
      event: "summary",
      dropped: drops.length,
    })
  }
}

/**
 * Returns the session's bucket (minting a fresh one when absent) and tags it
 * with replay grace: the one-prompt survival window for the first
 * post-restart prompt. Both restore loops touch the same bucket object when
 * a session has both a gate and a plan result, so the tag is set idempotently.
 * @param states The session→state map to populate.
 * @param sessionID The session whose bucket is restored.
 * @returns The bucket, tagged and stored.
 */
function graceBucket(states: Map<string, GateState>, sessionID: string): GateState {
  const s = states.get(sessionID) ?? newState()
  s.replayGrace = true
  states.set(sessionID, s)
  return s
}

/**
 * Re-marks a restored bucket's evidence dirty. Replay never clears the
 * flag: the fold does not compare the restored state's timestamp against
 * the last emit row's, so a restart conservatively demands one fresh emit
 * before the next approved push (`--emit-if-stale` makes that a no-op when
 * the bundle is already current). Fail-toward-strict by design.
 * @param s The restored bucket to stamp.
 */
function markRestoredEvidenceDirty(s: GateState): void {
  s.evidenceDirtyAt = Date.now()
}

/**
 * Restores the last flipping `GATE: PASS` per session (a trailing
 * `GATE: FAIL` keeps the gate red), tagging each bucket with replay grace.
 * A PASS whose fold recorded a task fingerprint stamps it onto the bucket,
 * so the restart-recovery carry matches the same worktree/branch identity
 * the live path stamped; a legacy row (no `fp`) restores the empty
 * fingerprint, byte-compatible with pre-fingerprint journals.
 * @param states The session→state map to populate.
 * @param lastGateResult The replayed last-wins gate results.
 * @param lastGateFp The replayed last-wins gate fingerprints (sanitized).
 */
function restoreGatePasses(
  states: Map<string, GateState>,
  lastGateResult: Map<string, string>,
  lastGateFp: Map<string, string>,
): void {
  for (const [sessionID, result] of lastGateResult) {
    if (result !== "PASS") continue
    const s = graceBucket(states, sessionID)
    s.hasGatePass = true
    markRestoredEvidenceDirty(s)
    const fp = lastGateFp.get(sessionID) ?? ""
    if (fp !== "") s.taskFingerprint = fp
  }
}

/**
 * Restores the last plan `APPROVE` per session with its sanitized bound
 * identity (a field-less, over-length, or malformed-shape field degrades to
 * the unbound/unstamped value; legacy lines replay unchanged). A restored
 * bound verdict is validated against the current plan store immediately on
 * the next enforcing dispatch, stricter than the unbound accept-once rule.
 * @param states The session→state map to populate.
 * @param lastPlanResult The replayed last-wins plan results.
 */
function restorePlanVerdicts(
  states: Map<string, GateState>,
  lastPlanResult: ReplayMaps["lastPlanResult"],
): void {
  for (const [sessionID, entry] of lastPlanResult) {
    if (entry.result !== "APPROVE") continue
    const s = graceBucket(states, sessionID)
    s.hasPlanVerdict = true
    markRestoredEvidenceDirty(s)
    s.approvedPlan = sanitizePlanName(entry.plan)
    s.approvedPlanKey = sanitizePlanKey(entry.planKey)
    s.plansSignature = sanitizePlansSig(entry.sig)
    s.approvalRowSet = sanitizePlansSig(entry.plansRows)
  }
}

/**
 * Restores the last `task-result` `VERDICT: APPROVE` per session,
 * refusal-suppressed and agent-attributed: a session whose last counted
 * ensemble entry stamped `refusedApprove:true` (the runtime refused to credit
 * that APPROVE because fewer than two dispatches were counted) is not
 * re-credited on restart; an explicit clear (`refusedApprove:false`) or an
 * absent field both let the verdict through: only an explicit refusal
 * suppresses it. A verdict not attributed to the configured reviewer agent,
 * a plan-reviewer verdict, a legacy unattributed row, or a hostile/degraded
 * agent, never credits the landing gate either: the live path credits only
 * reviewer deliveries, so replay must not over-credit a verdict another
 * pipeline agent emitted.
 * @param states The session→state map to populate.
 * @param lastReviewVerdict The replayed last-wins reviewer verdicts.
 * @param lastVerdictAgent The replayed last-wins verdict agents (sanitized).
 * @param lastRefusedApprove The replayed last-wins refusal stamps.
 * @param reviewerAgent The configured reviewer agent name a credited verdict
 *     must be attributed to.
 * @param creditedApprovals The bucket-free credit trace to stamp with each
 *     restored, non-refused credit (the mark outlives a later task-scope reset).
 */
function restoreReviewApprovals(
  states: Map<string, GateState>,
  lastReviewVerdict: Map<string, string>,
  lastVerdictAgent: Map<string, string>,
  lastRefusedApprove: Map<string, boolean>,
  reviewerAgent: string,
  creditedApprovals: Map<string, number>,
): void {
  for (const [sessionID, result] of lastReviewVerdict) {
    if (result !== "APPROVE") continue
    if (lastRefusedApprove.get(sessionID) === true) continue
    if (lastVerdictAgent.get(sessionID) !== reviewerAgent) continue
    const s = graceBucket(states, sessionID)
    s.hasReviewApprove = true
    markRestoredEvidenceDirty(s)
    creditedApprovals.set(sessionID, Date.now())
  }
}

/**
 * A human always-grant releases the landing gate by stamping the last
 * ensemble entry `refusedApprove:false` (a clear). Restores the flag so a
 * human release survives restart, independent of any verdict, since a human
 * release outranks the mechanical ensemble. A still-refused session (last
 * entry `refusedApprove:true`) falls through and is not re-credited.
 * @param states The session→state map to populate.
 * @param lastRefusedApprove The replayed last-wins refusal stamps.
 * @param creditedApprovals The bucket-free credit trace to stamp with each
 *     restored human grant (the mark outlives a later task-scope reset).
 */
function restoreHumanGrants(
  states: Map<string, GateState>,
  lastRefusedApprove: Map<string, boolean>,
  creditedApprovals: Map<string, number>,
): void {
  for (const [sessionID, refused] of lastRefusedApprove) {
    if (refused !== false) continue
    const s = graceBucket(states, sessionID)
    s.hasReviewApprove = true
    markRestoredEvidenceDirty(s)
    creditedApprovals.set(sessionID, Date.now())
  }
}

/**
 * Restores the ordered per-session scope fold into the replayed buckets: the
 * FINAL scope record decides: the active plan identity, the retire stamp,
 * and the sticky human release within the current scope (a `task-complete`
 * row cleared it, so a completed task restores no release). Each released
 * surface's flag is stamped to mirror its runtime grant path exactly: a
 * `plan` grant stamps the plan-gate release pair (`hasPlanVerdict` + the
 * `humanApproval` provenance), a `landing` grant stamps `hasReviewApprove`
 * and credits the bucket-free credit trace (escalation provenance, mirroring
 * the live reply path), a `hands-on` grant stamps `handsOnRelease`, and a
 * `waiver` stamps the waiver family (`userWaiver` as the redacted presence
 * marker, the sanitized stage scope, and the `stickyRelease` provenance).
 * Buckets ride the same replay-grace window as the other restore loops.
 * @param states The session→state map to populate.
 * @param maps The filled replay maps.
 * @param creditedApprovals The bucket-free credit trace stamped by the
 *     landing sticky grant (its provenance for escalation).
 */
function restoreScopeFolds(
  states: Map<string, GateState>,
  maps: ReplayMaps,
  creditedApprovals: Map<string, number>,
): void {
  for (const [sessionID, fold] of maps.scopeFolds) {
    const s = graceBucket(states, sessionID)
    s.activePlan = fold.activePlan
    s.taskComplete = fold.taskComplete
    if (fold.taskComplete || fold.sticky === null) continue
    const row = fold.sticky
    if (row.decision === "waiver") {
      s.userWaiver = "<present>"
      s.userWaiverScope = row.stages
      s.stickyRelease = true
      continue
    }
    if (row.kind === "plan") {
      s.hasPlanVerdict = true
      s.humanApproval = true
      markRestoredEvidenceDirty(s)
    } else if (row.kind === "landing") {
      s.hasReviewApprove = true
      markRestoredEvidenceDirty(s)
      creditedApprovals.set(sessionID, Date.now())
    } else if (row.kind === "hands-on") {
      s.handsOnRelease = true
    }
  }
}

/**
 * Restores the last ensemble count per session (already clamped to the
 * ensemble size at fold time). A session that also had a flag restored
 * carries replay grace from the loops above, so it survives the grace prompt
 * together with its count; an ensemble-only line restores the bare count
 * with no grace and no one-prompt carry.
 * @param states The session→state map to populate.
 * @param lastEnsemble The replayed last-wins ensemble counts.
 * @param lastEnsembleIdentities The replayed per-session ensemble identity
 *     lists (clamped to the restored count, newest kept).
 */
function restoreEnsembleCounts(
  states: Map<string, GateState>,
  lastEnsemble: Map<string, number>,
  lastEnsembleIdentities: Map<string, { agent: string; model: string }[]>,
): void {
  for (const [sessionID, count] of lastEnsemble) {
    const s = states.get(sessionID) ?? newState()
    s.reviewerDispatches = count
    // Clamp the replayed identity list to the restored count, keeping the
    // newest entries: the diversity check pairs the list with the count, so
    // a longer list (e.g. identities from a prior task scope) must not
    // satisfy a shorter restored count.
    const identities = lastEnsembleIdentities.get(sessionID)
    if (identities) {
      s.reviewerEnsembleIdentities = identities.slice(Math.max(0, identities.length - count))
    }
    states.set(sessionID, s)
  }
}

/**
 * Restores the last-wins engagement value per session (the dormant-until-
 * engaged pipeline switch). A hostile non-boolean field was already dropped
 * at fold time, so the map holds booleans only; a session with no engagement
 * row keeps its fresh dormant bucket.
 * @param states The session→state map to populate.
 * @param lastEngagement The replayed last-wins engagement values.
 */
function restoreEngagement(
  states: Map<string, GateState>,
  lastEngagement: Map<string, boolean>,
): void {
  for (const [sessionID, engaged] of lastEngagement) {
    const s = graceBucket(states, sessionID)
    s.engaged = engaged
  }
}

/**
 * Restores the last-wins `plan-review` action per session: `pause` re-arms
 * the user-review pending flag; `accept` and `reject` restore it cleared (a
 * reject also journaled `task-complete`, whose scope fold retires the task:
 * mergeAfterReplay then returns a fresh bucket, so the retired task never
 * carries the flag).
 * @param states The session→state map to populate.
 * @param lastPlanReview The replayed last-wins plan-review actions.
 */
function restorePlanReview(
  states: Map<string, GateState>,
  lastPlanReview: Map<string, string>,
): void {
  for (const [sessionID, action] of lastPlanReview) {
    graceBucket(states, sessionID).planReviewPending = action === "pause"
  }
}

/**
 * Restores the last-wins `question` fold per session: an `open` row re-arms
 * the pending question with its original clock; an `answer`/`cancel`/
 * `timeout` row restores it cleared.
 * @param states The session→state map to populate.
 * @param lastQuestion The replayed last-wins question folds.
 */
function restoreQuestions(
  states: Map<string, GateState>,
  lastQuestion: Map<string, { pending: string; openedAt: number }>,
): void {
  for (const [sessionID, q] of lastQuestion) {
    const s = graceBucket(states, sessionID)
    s.questionPending = q.pending
    s.questionOpenedAt = q.openedAt
  }
}

/**
 * Runs the restore loops in order (gate, plan, verdict, human-grant,
 * scope fold, ensemble, engagement, plan-review) over the replayed maps.
 * @param states The session→state map to populate.
 * @param maps The filled replay maps.
 * @param reviewerAgent The configured reviewer agent name a credited verdict
 *     must be attributed to (see `restoreReviewApprovals`).
 * @param creditedApprovals The bucket-free credit trace stamped by the
 *     verdict/human-grant restore loops (their provenance for escalation).
 */
function restoreBuckets(
  states: Map<string, GateState>,
  maps: ReplayMaps,
  reviewerAgent: string,
  creditedApprovals: Map<string, number>,
): void {
  restoreGatePasses(states, maps.lastGateResult, maps.lastGateFp)
  restorePlanVerdicts(states, maps.lastPlanResult)
  restoreReviewApprovals(
    states,
    maps.lastReviewVerdict,
    maps.lastVerdictAgent,
    maps.lastRefusedApprove,
    reviewerAgent,
    creditedApprovals,
  )
  restoreHumanGrants(states, maps.lastRefusedApprove, creditedApprovals)
  restoreScopeFolds(states, maps, creditedApprovals)
  restoreEnsembleCounts(states, maps.lastEnsemble, maps.lastEnsembleIdentities)
  restoreEngagement(states, maps.lastEngagement)
  restorePlanReview(states, maps.lastPlanReview)
  restoreQuestions(states, maps.lastQuestion)
}

/**
 * Sanitizes a replayed task fingerprint: a string within the length bound.
 * Anything else (a non-string, an empty value, or an over-length one)
 * degrades to the empty fingerprint (the restore then leaves the bucket
 * unstamped). The fingerprint is an internal worktree/branch identity that
 * is only ever equality-compared, so the length bound is the only defense
 * needed; never throws.
 * @param fp The raw `fp` field of a replayed gate entry.
 * @returns The fingerprint, or `""` when unstamped.
 */
export function sanitizeFingerprint(fp: unknown): string {
  if (typeof fp !== "string" || fp.length < 1 || fp.length > MAX_REPLAY_FP_LEN) return ""
  return fp
}

/**
 * Sanitizes a replayed bound plan file name: a path-free name within the
 * length bound. Anything else (a path separator, hostile bytes, an
 * over-length value, or a non-string) degrades to the unbound empty name.
 * Exported for the plan store, which applies the same name alphabet to
 * recorded plan rows.
 * @param plan The raw `plan` field of a replayed plan entry.
 * @returns The bound name, or `""` when unbound.
 */
export function sanitizePlanName(plan: unknown): string {
  if (typeof plan !== "string" || plan.length < 1 || plan.length > MAX_REPLAY_NAME_LEN) return ""
  return PLAN_NAME_RE.test(plan) ? plan : ""
}

/**
 * Sanitizes a replayed bound plan content key: a sha256 hex digest (the
 * journaled key is always a content hash). Anything else degrades to the
 * unbound empty key. Exported for the plan store (same key shape).
 * @param planKey The raw `planKey` field of a replayed plan entry.
 * @returns The bound key, or `""` when unbound.
 */
export function sanitizePlanKey(planKey: unknown): string {
  if (typeof planKey !== "string" || !SHA256_HEX_RE.test(planKey)) return ""
  return planKey
}

/**
 * Sanitizes a replayed plan-store signature or row set: a string within the
 * length bound (its `name:sha256hex,…` shape is revalidated against the live
 * dir scan at dispatch). Anything else degrades to the empty stamp, which
 * keeps the approval on the documented accept-once path.
 * @param sig The raw `plansSig` or `plansRows` field of a replayed plan entry.
 * @returns The stamp, or `""` when unstamped.
 */
function sanitizePlansSig(sig: unknown): string {
  if (typeof sig !== "string" || sig.length > MAX_REPLAY_SIG_LEN) return ""
  return sig
}

/**
 * Journals one `approval ledger:` error entry for a failed durable-approval
 * operation (one per failed operation, bounded). The entries are replay-inert
 * and status-inert by construction: neither the boot replay nor the status
 * chain reads them for state. The row appends through the journaler, chained
 * under tamper evidence. Fail-open.
 * @param journaler The ledger's journaler.
 * @param detail The failure detail (no plan content, no prompt text).
 */
function journalApprovalLedgerError(journaler: LedgerJournaler, detail: string): void {
  journaler.journal({ type: "error", error: `approval ledger: ${detail}` })
}

/**
 * The durable store's project identity: the shared canonicalized scope hash
 * (`src/journal/project-scope.mjs`, the single source the CLI plan search
 * imports too). Exported for the plan store, which scopes its rows under
 * the same identity.
 * @param projectDir The project directory to scope under.
 * @returns The 16-hex-char scope token.
 */
export function projectScope(projectDir: string): string {
  return projectScopeOf(projectDir)
}

/**
 * The project scope as it was computed before the path canonicalized through
 * symlinks (the shared legacy token, `src/journal/project-scope.mjs`). The
 * approval read paths probe it as a fallback so pre-canonicalization records
 * still bind.
 * @param projectDir The project directory to scope under.
 * @returns The 16-hex-char legacy scope token.
 */
export function legacyProjectScope(projectDir: string): string {
  return legacyProjectScopeOf(projectDir)
}

/**
 * The scope tokens a read over one project directory must cover: the
 * canonical token first, then the legacy token when the realpath differs
 * (the shared pair rule, `src/journal/project-scope.mjs`).
 * @param projectDir The project directory to scope under.
 * @returns The tokens, canonical first, no duplicates.
 */
export function projectScopes(projectDir: string): string[] {
  return projectScopesOf(projectDir)
}

/**
 * Validates one stored approval row's columns into a durable approval record,
 * or null when a column fails its shape check (the path-free plan-name
 * alphabet, the sha256-hex key, the 16-hex-char project scope). A `scheme`
 * column of exactly `"spec"` tags the record as spec-region-keyed; any other
 * value (including null and unknown strings) degrades to the legacy
 * whole-file scheme, so the dual-key match still applies and nothing is
 * dropped that could legitimately match. The stored row is untrusted input: a
 * torn or hostile row sanitizes away rather than throwing.
 * @param row The stored approval row.
 * @returns The validated record, or null when a column is malformed.
 */
function approvalRecordFromRow(row: ApprovalRow): ApprovalRecord | null {
  const name = sanitizePlanName(row.name)
  const key = sanitizePlanKey(row.key)
  const project = PROJECT_SCOPE_RE.test(row.project) ? row.project : ""
  if (name === "" || key === "" || project === "") return null
  // A `draft` row is the plan store's unapproved body, never an approval:
  // only the tagged spec shape and the legacy untagged shapes read back.
  if (row.scheme === "draft") return null
  // Provenance is untrusted stored input: anything but the two known labels
  // degrades to absent (the surfaces render null as "-").
  const provenance =
    row.provenance === "human" || row.provenance === "reviewer" ? row.provenance : undefined
  return row.scheme === "spec"
    ? { name, key, project, scheme: "spec", provenance }
    : { name, key, project, provenance }
}

/**
 * Replays the journal's tail so completed `GATE: PASS` entries restore
 * gate state after a restart. Reads each family's last `tailLines` rows
 * through the storage port (`readEntries` with `tailPerFamily`), merged
 * ts-ordered; drops malformed rows. Only the *last flipping*
 * gate result per session decides the restored state, mirroring the runtime
 * latest-wins rule (a trailing `GATE: FAIL` keeps the gate red). Fail-open
 * by construction: each family read is guarded (an unreadable family read
 * journals a `replay` error entry and is excluded, see `readReplayRows`),
 * and the folds and the telemetry appends never throw.
 *
 * Replay treats the journal as untrusted input: a sessionID must match the
 * host shape or its line is dropped (never echoed back into the journal), a
 * non-`task-result` verdict is inert, an oversized verdict marker is a shape
 * drop, an ensemble count above the ensemble size clamps to it (a
 * non-integer or negative count is a drop), and a bound plan identity
 * degrades to the unbound value when it fails its shape (a name with path
 * separators or over-length, a non-sha256 key, an over-length signature).
 * An `observe` stamp requires an exact `observe`/`enforce` phase (a bad
 * phase is a shape drop), an end-of-period `kind:"summary"` marker is
 * exempt from the phase check and folds inert (it sets only the summary
 * probe), and an `observe` or `would-block` line requires both counters to
 * be non-negative integers within the counter bound (a violation is a count
 * drop). Each dropped line journals one replay-inert `suppressed` telemetry
 * entry (capped per boot, with a summary entry for the overflow) so
 * truncation and forgery are observable.
 *
 * A replayed `suspended` entry restores the session's gate suspension
 * last-wins: `action:"off"` re-suspends, `action:"on"` resumes (a restart
 * mid-suspension stays suspended: no silent re-enforcement); the
 * `event:"would-block"` audit flavor folds inert, and a missing or unknown
 * action is a shape drop. The restored map is LRU-capped after replay like
 * the other session maps.
 *
 * A replayed `child-edge` entry (last-wins per child) parks the restored
 * edge for the setup re-seed: the parent ID must pass the host session-ID
 * shape (a hostile parent is a session-id drop) and the optional emitter
 * agent degrades to "" when non-string or over-length. The restored edges
 * are applied later by the ledger's `reseedEdges` (never during replay),
 * so a reload re-applies them exactly once.
 * @param states The session→state map to populate.
 *
 * A replayed green is journaled audited evidence, not runtime proof: the
 * flipping-entry filter skips enforce-mode `verified:false` PASSes (they
 * never flipped at runtime, so they must not restore), while flag-mode
 * `verified:false` PASSes restore green (they DID flip at runtime) and
 * field-less legacy PASSes restore (fail-open). `unverifiedPass` is never
 * restored here and is task-scoped like `seen`/`reads`: as a consequence, a
 * runtime `gate-unverified` block (unverified PASS awaiting evidence) can
 * become a `no-gate-pass` block after a restart (same enforcement strength,
 * different diagnostic message. Both restore loops
 * tag the bucket with `replayGrace`: the one-prompt survival window for the
 * first post-restart prompt; both loops touch the same bucket object when a
 * session has both a gate and a plan result, so the tag is set once. A plan
 * APPROVE entry may carry the bound identity fields `plan` (file name) and
 * `planKey` (that file's content hash); when present and well-shaped they
 * restore `approvedPlan`/`approvedPlanKey` (absent, non-string, or
 * malformed-shape → unbound ""). It
 * may also carry `plansSig` (the plan-store content signature stamped at
 * approval); when present and within the length bound it restores
 * `plansSignature`, so a restored
 * unbound verdict is validated against the current dir like a live one: a
 * plan edited while the process was down drops it (`signature-mismatch`
 * STALE) instead of riding the accept-once window. A field-less,
 * over-length, or malformed-shape entry restores the empty stamp, which the
 * grace prompt's
 * executor dispatch accepts once and re-stamps via reconcilePlanStamp:
 * edits _after_ restart still invalidate the restored approval. A
 * restored *bound* verdict is stricter than the unbound accept-once rule: it
 * is validated against the current files immediately on the next enforcing
 * dispatch (bound plan edited or removed → stale, no accept-once window).
 *
 * The reviewer-approval restore is refusal-suppressed: when the last counted
 * reviewer-ensemble entry for a session stamped `refusedApprove:true` (the
 * runtime refused to credit that APPROVE because fewer than two dispatches
 * were counted), replay does not restore `hasReviewApprove` (a refused credit
 * must not re-credit itself across a restart. It is also agent-attributed: a
 * verdict row whose folded `agent` is not the configured reviewer name (a
 * plan-reviewer verdict, a legacy unattributed row, or a hostile/degraded
 * agent) never restores the flag: the live path credits only reviewer
 * deliveries. An explicit clear on that last
 * entry (`refusedApprove:false`, a human grant) instead restores the flag so a
 * human release survives restart; an absent field lets a verdict through. The
 * ensemble count itself is always restored last-wins per session; a session
 * that also had a gate/plan verdict (or a clearing) restored keeps its
 * `replayGrace`, while an ensemble-only count line restores the bare count with
 * no grace and no one-prompt carry.
 * @param states The session→state map to populate.
 * @param journaler The ledger's journaler: the replay reads the journal
 *     database through its storage port (scoped to its harness) and the
 *     replay telemetry rows append chained through it.
 * @param tailLines Maximum number of rows per family replayed; older rows in
 *     each family are skipped.
 * @param creditedApprovals The bucket-free credit trace to stamp with each
 *     restored, non-refused credit (threaded to the restore loops).
 * @param reviewerAgent The configured reviewer agent name a restored
 *     reviewer-approval credit must be attributed to (see
 *     `restoreReviewApprovals`).
 * @param observePeriod The observe-mode period state to fill: the per-session
 *     admission phases, the admitted-session dedup set, the running totals
 *     (last-wins), and the summary-marker probe fold in directly, online, as
 *     the rows are read.
 * @param childEdges The map the restored `child-edge` records (last-wins per
 *     child) are parked into for the setup re-seed; filled at the end of the
 *     walk, never applied here.
 * @param evidenceHits The map the restored `evidence` hits (last-wins
 *     journaled timestamp per session) are parked into for the wiring layer's
 *     restore into the evidence tracker; filled at the end of the walk, never
 *     applied here.
 * @param verifyReplay When true, replay folds only chain-verified rows (see
 *     {@link readReplayRows}); when false, replay is unverified.
 * @param ensembleSize The configured reviewer ensemble size, threaded to the
 *     ensemble folds' clamp/window.
 * @param drops The accumulator the replay's dropped rows are collected into
 *     (the caller surfaces the count through the ledger's `replayDrops`
 *     accessor).
 * @returns True when a family's tail bound skipped a row that carried
 *     gate-pass or task-result approval state (see
 *     {@link familySkipsApproval}); one `replay-truncated` audit row is
 *     journaled when so.
 */
function replayGatePasses(
  states: Map<string, GateState>,
  journaler: LedgerJournaler,
  tailLines: number,
  creditedApprovals: Map<string, number>,
  reviewerAgent: string,
  observePeriod: ObservePeriod,
  suspended: Map<string, true>,
  childEdges: Map<string, { parent: string; agent: string }>,
  evidenceHits: Map<string, number>,
  verifyReplay: boolean,
  ensembleSize: number,
  drops: ReplayDrop[],
): boolean {
  const maps = newReplayMaps()
  const trunc = { hit: false }
  replayJournalTail(
    maps,
    journaler,
    tailLines,
    observePeriod,
    suspended,
    drops,
    verifyReplay,
    reviewerAgent,
    ensembleSize,
    trunc,
  )
  restoreBuckets(states, maps, reviewerAgent, creditedApprovals)
  for (const [child, edge] of maps.childEdges) childEdges.set(child, edge)
  for (const [session, ts] of maps.lastEvidence) evidenceHits.set(session, ts)
  journalReplayDrops(journaler, drops)
  if (trunc.hit) journalReplayTruncated(journaler, tailLines)
  return trunc.hit
}

/**
 * Walks the replay tail (the last `tailLines` rows of every family the
 * harness wrote) and folds every well-formed entry into the replay maps;
 * malformed payloads and entries with unusable session IDs are collected as
 * replay drops for the caller to journal.
 * @param maps The replay maps the entries fold into.
 * @param journaler The ledger's journaler (the read goes through its storage
 *     port, scoped to its harness).
 * @param tailLines How many newest rows per family to walk.
 * @param observePeriod The observe-mode period state.
 * @param suspended The suspension map (fold target).
 * @param drops The accumulator the dropped rows are pushed to.
 * @param verifyReplay When true, each family's rows are chain-verified
 *     before the merge and only verified rows fold (see
 *     {@link readReplayRows}); when false, every well-shaped row folds.
 * @param reviewerAgent The configured reviewer agent name, threaded to the
 *     `task-complete` fold's interrupted-review predicate.
 * @param ensembleSize The configured reviewer ensemble size, threaded to the
 *     ensemble folds' clamp/window.
 * @param trunc The mutable truncation accumulator threaded to the read (see
 *     {@link readReplayRows}).
 */
function replayJournalTail(
  maps: ReturnType<typeof newReplayMaps>,
  journaler: LedgerJournaler,
  tailLines: number,
  observePeriod: ObservePeriod,
  suspended: Map<string, true>,
  drops: ReplayDrop[],
  verifyReplay: boolean,
  reviewerAgent: string,
  ensembleSize: number,
  trunc: { hit: boolean },
): void {
  const rows = readReplayRows(
    journaler.store,
    journaler.harness,
    tailLines,
    journaler,
    verifyReplay,
    drops,
    trunc,
  )
  for (const row of rows) {
    const entry = parseReplayEntry(row.payload)
    if (entry === null) continue
    if (entry === "malformed") {
      drops.push({ reason: "malformed" })
      continue
    }
    const sessionID = entry.sessionID
    if (typeof sessionID !== "string" || !REPLAY_SESSION_RE.test(sessionID)) {
      drops.push({ reason: "session-id" })
      continue
    }
    const drop = foldReplayLine(
      entry,
      maps,
      sessionID,
      observePeriod,
      suspended,
      reviewerAgent,
      ensembleSize,
    )
    if (drop) drops.push(drop)
  }
}

/**
 * The maps and per-instance state one ledger owns: the session buckets, the
 * child-verdict store, the observe-mode period, the suspension map, and the
 * durable approved-plan probe cache. The edge maps and the
 * live-parent registry live in the registry (`src/state/ledger-registry.ts`); the
 * credit trace map in its own creator.
 */
interface LedgerMaps {
  /** The ledger's journaler: the chained telemetry appends, the storage port
   *  the replay and the durable approval store read through, and the harness
   *  scoping those reads. */
  journaler: LedgerJournaler
  /** Session buckets, LRU-capped at `maxSessions`. */
  states: Map<string, GateState>
  /** Latest VERDICT marker observation per child session. */
  childVerdicts: Map<string, ChildVerdict>
  /** Observe-mode period state (see {@link ObservePeriod}). */
  observePeriod: ObservePeriod
  /** Sessions whose gate enforcement is suspended (parent → true). */
  suspended: Map<string, true>
  /** The durable approved-plan probe cache (`project:name` → record): the
   *  stale-key detection's in-process memory. The durable records live in
   *  the `approvals` table; this cache starts empty per boot and fills as
   *  the probe and the record path touch names. */
  approvedPlans: Map<string, ApprovalRecord>
  /** Evidence hits restored by the boot replay's `evidence` fold (last-wins
   *  journaled timestamp per session), exposed by `reseedEvidence`. */
  evidenceHits: Map<string, number>
}

/**
 * Creates the maps and per-instance state one ledger owns. The durable
 * approved-plan store lives in the `approvals` table (read through the
 * journaler's storage port); the probe cache starts empty per boot.
 * @param journaler The ledger's journaler (see {@link LedgerMaps}).
 * @returns The ledger's maps (see {@link LedgerMaps}).
 */
function createLedgerMaps(journaler: LedgerJournaler): LedgerMaps {
  const states = new Map<string, GateState>()
  // Latest VERDICT marker observation per child session (rationale at
  // recordChildVerdict); the observe period and suspension map are restored
  // last-wins by the boot replay (see ObservePeriod).
  const childVerdicts = new Map<string, ChildVerdict>()
  const observePeriod = newObservePeriod()
  const suspended = new Map<string, true>()
  return {
    journaler,
    states,
    childVerdicts,
    observePeriod,
    suspended,
    approvedPlans: new Map(),
    evidenceHits: new Map(),
  }
}

/**
 * The state the observe-cap concern reads and mutates: the configured
 * admission period and the period state it folds into.
 */
interface ObserveCapState {
  /** The configured observe-mode admission period (0 disables). */
  observeSessions: number
  /** The period state (phases, dedup set, totals, summary probe). */
  period: ObservePeriod
}

/**
 * Returns the observe-mode admission phase for a session, stamping it for
 * the first time this process sees it (see the interface doc for the
 * journaled-dedup-set invariant). With a configured period of 0, or for an
 * empty session ID, nothing is stamped and the phase is `off`. A session
 * that already carries a stamped phase returns it unchanged (no re-stamp).
 * A session restored as admitted from replay but lacking a phase stamp
 * (its stamp line aged out of the tail, a surviving `would-block` kept it
 * in the dedup set) restores its `observe` phase without re-incrementing (the double-count guard).
 * @param st The observe-cap state.
 * @param sessionID The parent session ID to look up or stamp.
 * @returns The phase, whether this call stamped it, and whether the period
 *     just completed on this stamp.
 */
function observePhaseOf(
  st: ObserveCapState,
  sessionID: string,
): { phase: ObservePhase; isNew: boolean; completed: boolean } {
  if (st.observeSessions === 0 || !sessionID)
    return { phase: "off", isNew: false, completed: false }
  const stamped = st.period.phases.get(sessionID)
  if (stamped !== undefined) return { phase: stamped, isNew: false, completed: false }
  if (st.period.admitted.has(sessionID)) {
    // A suppression presupposes an observe-phase stamp; restore that phase
    // without re-incrementing (the double-count guard).
    st.period.phases.set(sessionID, "observe")
    return { phase: "observe", isNew: false, completed: false }
  }
  const observed = (st.period.observed += 1)
  const phase = observed <= st.observeSessions ? "observe" : "enforce"
  st.period.phases.set(sessionID, phase)
  st.period.admitted.add(sessionID)
  return { phase, isNew: true, completed: observed === st.observeSessions + 1 }
}

/**
 * Records one suppressed enforcement decision: increments the running
 * would-block total, re-records the session in the admission dedup set (its
 * suppression presupposes an observe-phase stamp, and re-recording keeps the
 * set whole when the stamp's line ages out of the replay tail), and returns
 * both running totals for the stamped `would-block` entry.
 * @param st The observe-cap state.
 * @param sessionID The session whose decision was suppressed.
 * @returns The running `observed` and `wouldBlocks` totals.
 */
function noteWouldBlockIn(
  st: ObserveCapState,
  sessionID: string,
): { observed: number; wouldBlocks: number } {
  st.period.wouldBlocks += 1
  if (sessionID) st.period.admitted.add(sessionID)
  return { observed: st.period.observed, wouldBlocks: st.period.wouldBlocks }
}

/**
 * Returns the running observe-mode totals plus `pendingSummary`: true once
 * the `observed` total passes the configured period and no journaled
 * end-of-period summary marker exists in the replayed tail (see the
 * interface doc: the surfaced summary is journaled as a `kind:"summary"`
 * marker, so it never re-fires after a restart). With a configured period of
 * 0 the total never passes the period, so the probe is always false.
 * @param st The observe-cap state.
 * @returns The totals and the pending-summary probe.
 */
function observeCountsOf(st: ObserveCapState): {
  observed: number
  wouldBlocks: number
  pendingSummary: boolean
} {
  return {
    observed: st.period.observed,
    wouldBlocks: st.period.wouldBlocks,
    pendingSummary: st.period.observed > st.observeSessions && !st.period.summary,
  }
}

/**
 * Creates the observe-mode admission concern: the phase stamping, the
 * would-block recording, and the totals probe, all folding into one period
 * state.
 * @param observeSessions The configured observe-mode admission period.
 * @param observePeriod The period state the boot replay restored.
 * @returns The `observePhase`, `noteWouldBlock`, and `observeCounts` methods.
 */
function createObserveCap(
  observeSessions: number,
  observePeriod: ObservePeriod,
): Pick<GateLedger, "observePhase" | "noteWouldBlock" | "observeCounts"> {
  const st: ObserveCapState = { observeSessions, period: observePeriod }
  return {
    observePhase: (sessionID) => observePhaseOf(st, sessionID),
    noteWouldBlock: (sessionID) => noteWouldBlockIn(st, sessionID),
    observeCounts: () => observeCountsOf(st),
  }
}

/**
 * The state the suspension concern reads and mutates: the LRU cap and the
 * suspension map.
 */
interface SuspensionState {
  /** The LRU cap for the suspension map. */
  maxSessions: number
  /** Sessions whose gate enforcement is suspended (parent → true). */
  suspended: Map<string, true>
}

/**
 * Sets (or clears) a parent session's gate suspension (see the interface
 * doc). Setting is LRU-touched and capped at `maxSessions`; clearing just
 * deletes. No-op on an empty id.
 * @param st The suspension state.
 * @param sessionID The parent session ID.
 * @param on True to suspend, false to resume.
 */
function setSuspendedIn(st: SuspensionState, sessionID: string, on: boolean): void {
  if (!sessionID) return
  if (!on) {
    st.suspended.delete(sessionID)
    return
  }
  promote(st.suspended, sessionID)
  st.suspended.set(sessionID, true)
  cap(st.suspended, st.maxSessions)
}

/**
 * Whether a parent session's gate enforcement is currently suspended, with
 * LRU promotion (the map is LRU by use).
 * @param st The suspension state.
 * @param sessionID The parent session ID to test.
 * @returns True when the session is suspended.
 */
function isSuspendedIn(st: SuspensionState, sessionID: string): boolean {
  if (!st.suspended.has(sessionID)) return false
  promote(st.suspended, sessionID)
  return true
}

/**
 * Creates the suspension concern: set/clear and probe over one suspension
 * map, LRU-capped at `maxSessions` (only admitted parents set it, so no
 * extra bound is needed). The bodies live at module level; the factory only
 * builds the state object.
 * @param maxSessions The LRU cap for the suspension map.
 * @param suspended The suspension map the boot replay restored.
 * @returns The `setSuspended` and `isSuspended` methods.
 */
function createSuspension(
  maxSessions: number,
  suspended: Map<string, true>,
): Pick<GateLedger, "setSuspended" | "isSuspended"> {
  const st: SuspensionState = { maxSessions, suspended }
  return {
    setSuspended: (sessionID, on) => setSuspendedIn(st, sessionID, on),
    isSuspended: (sessionID) => isSuspendedIn(st, sessionID),
  }
}

/**
 * The state the bucket-store concern reads and mutates: the session buckets,
 * their LRU cap, the registry's eviction-protection predicate, and the
 * child-release sweep the resets trigger.
 */
interface BucketStoreState {
  /** Session buckets, LRU-capped at `maxSessions`. */
  states: Map<string, GateState>
  /** The LRU cap for the bucket map. */
  maxSessions: number
  /** The registry's live-parent predicate (eviction protection). */
  isParent: (sessionID: string) => boolean
  /** The registry's child-release sweep (triggered by every reset). */
  releaseChildren: (sessionID: string) => number
}

/**
 * The shared body of `resetState`/`clearState`: deletes the session's
 * bucket, rebuilds it (merging the restart-sticky flags when both the
 * merge flag and the prior bucket's `replayGrace` are set), re-caps the
 * LRU, and releases the parent's registered children. Written once so the
 * two callers cannot drift.
 * @param st The bucket-store state.
 * @param sessionID The parent session ID to reset.
 * @param merge Whether the rebuild may merge restart-sticky flags (only
 *     when the prior bucket carries `replayGrace`).
 * @returns The number of registered child buckets freed (0 for a no-op).
 */
function resetBucket(st: BucketStoreState, sessionID: string, merge: boolean): number {
  const prior = st.states.get(sessionID)
  st.states.delete(sessionID)
  st.states.set(sessionID, merge && prior?.replayGrace ? mergeAfterReplay(prior) : newState())
  cap(st.states, st.maxSessions, st.isParent)
  return st.releaseChildren(sessionID)
}

/**
 * Returns the gate state for a session, creating an empty one on first
 * access, with LRU promotion and a re-cap on insertion.
 * @param st The bucket-store state.
 * @param sessionID The parent session ID.
 * @returns The session's mutable gate state.
 */
function stateOf(st: BucketStoreState, sessionID: string): GateState {
  promote(st.states, sessionID)
  let s = st.states.get(sessionID)
  if (!s) {
    s = newState()
    st.states.set(sessionID, s)
    cap(st.states, st.maxSessions, st.isParent)
  }
  return s
}

/**
 * Resets a session's gate state for a task-scope change. The
 * restart-sticky merge arm carries the replayed flags through the first
 * post-restart prompt (the one-prompt grace); an explicit `merge`
 * argument overrides the armed-grace default (a reset-at-capture
 * approval forces false: no old-scope carry).
 * @param st The bucket-store state.
 * @param sessionID The parent session ID to reset.
 * @param merge Optional merge override (undefined keeps the armed default).
 * @returns The number of registered child buckets freed (0 for a no-op).
 */
function resetStateIn(st: BucketStoreState, sessionID: string, merge?: boolean): number {
  return resetBucket(st, sessionID, merge ?? st.states.get(sessionID)?.replayGrace ?? false)
}

/**
 * Creates the session-bucket store: the get-or-create, the pure read, and
 * the two reset shapes over one bucket map. The bodies live at module
 * level; the factory only builds the state object.
 * @param deps The bucket map, cap, protection predicate, and release sweep.
 * @returns The `state`, `peek`, `resetState`, and `clearState` methods.
 */
function createBucketStore(
  deps: BucketStoreState,
): Pick<GateLedger, "state" | "peek" | "markEvidenceDirty" | "resetState" | "clearState"> {
  const st = deps
  return {
    state: (sessionID) => stateOf(st, sessionID),
    /**
     * Returns the gate state for a session without creating one, for
     * read-only checks that must not insert a fresh bucket into the LRU.
     * Pure read: no insertion, no LRU reorder.
     * @param sessionID The session ID to look up.
     * @returns The session's mutable gate state, or `undefined` when none exists.
     */
    peek(sessionID: string): GateState | undefined {
      return st.states.get(sessionID)
    },
    markEvidenceDirty: (sessionID) => {
      stateOf(st, sessionID).evidenceDirtyAt = Date.now()
    },
    resetState: (sessionID, merge) => resetStateIn(st, sessionID, merge),
    /**
     * Fresh start: the same rebuild sequence with the merge arm disabled,
     * so no credit (including the restart-sticky flags) rehydrates after a
     * suspension or resume clear.
     * @param sessionID The parent session ID to clear.
     * @returns The number of registered child buckets freed (0 for a no-op).
     */
    clearState(sessionID: string): number {
      return resetBucket(st, sessionID, false)
    },
  }
}

/**
 * The state the verdict-store concern reads and mutates: the LRU cap and
 * the verdict map.
 */
interface VerdictStoreState {
  /** The LRU cap for the verdict map. */
  maxSessions: number
  /** Latest VERDICT marker observation per child session. */
  childVerdicts: Map<string, ChildVerdict>
}

/**
 * Records one VERDICT marker observation for a child session. `changed`
 * = the marker or source actually moved; the setup layer journals a
 * streamed verdict observation iff this is true (per (child, marker,
 * source) first-sight dedup). LRU promotion + cap are unchanged; the
 * recordedAt stamp refreshes on every re-observation (the plausibility
 * join keeps a verdict plausible while its parent's task is live).
 * @param st The verdict-store state.
 * @param childID The child session ID.
 * @param marker The observed VERDICT marker.
 * @param source The observation source.
 * @returns True when the marker or source changed (journal the entry).
 */
function recordChildVerdictIn(
  st: VerdictStoreState,
  childID: string,
  marker: string,
  source: string,
): boolean {
  const prev = st.childVerdicts.get(childID) ?? { marker: "", source: "", recordedAt: 0 }
  const changed = prev.marker !== marker || prev.source !== source
  promote(st.childVerdicts, childID)
  st.childVerdicts.set(childID, { marker, source, recordedAt: Date.now() })
  cap(st.childVerdicts, st.maxSessions)
  return changed
}

/**
 * Returns a child session's latest verdict observation, with LRU
 * promotion; the empty verdict when none is recorded.
 * @param st The verdict-store state.
 * @param childID The child session ID.
 * @returns The child's verdict (empty when unrecorded).
 */
function childVerdictOf(st: VerdictStoreState, childID: string): ChildVerdict {
  promote(st.childVerdicts, childID)
  return st.childVerdicts.get(childID) ?? { marker: "", source: "", recordedAt: 0 }
}

/**
 * Snapshot of every recorded verdict carrying a marker: no LRU
 * promotion, no cap (pure read for the attribution scan). Returns copies
 * so callers cannot mutate the store in place.
 * @param st The verdict-store state.
 * @returns The `{ child, verdict }` records, insertion order.
 */
function evidencedChildrenOf(
  st: VerdictStoreState,
): Array<{ child: string; verdict: ChildVerdict }> {
  const out: Array<{ child: string; verdict: ChildVerdict }> = []
  for (const [child, v] of st.childVerdicts)
    if (v.marker !== "") out.push({ child, verdict: { ...v } })
  return out
}

/**
 * Creates the child-verdict store: the record (with first-sight change
 * detection), the promote-on-read lookup, and the attribution snapshot, over
 * one LRU-capped map. The bodies live at module level; the factory only
 * builds the state object.
 * @param maxSessions The LRU cap for the verdict map.
 * @param childVerdicts The verdict map (shared with the registry's release
 *     sweep, which clears entries on a parent's task boundary).
 * @returns The `recordChildVerdict`, `childVerdict`, and `evidencedChildren`
 *     methods.
 */
function createVerdictStore(
  maxSessions: number,
  childVerdicts: Map<string, ChildVerdict>,
): Pick<GateLedger, "recordChildVerdict" | "childVerdict" | "evidencedChildren"> {
  const st: VerdictStoreState = { maxSessions, childVerdicts }
  return {
    recordChildVerdict: (childID, marker, source) =>
      recordChildVerdictIn(st, childID, marker, source),
    childVerdict: (childID) => childVerdictOf(st, childID),
    evidencedChildren: () => evidencedChildrenOf(st),
  }
}

/**
 * The state the durable approval store reads and mutates: the journaler (the
 * storage port the `approvals` table is read and written through, plus the
 * error and plan-rekey telemetry appends) and the probe cache.
 */
export interface ApprovalStoreState {
  /** The ledger's journaler (see {@link LedgerMaps}). */
  journaler: LedgerJournaler
  /** The durable approved-plan probe cache (`project:name` → record). */
  approvedPlans: Map<string, ApprovalRecord>
}

/**
 * Reads one durable approval row through the port, validating its stored
 * record. Fail-open: a database read failure journals one `approval ledger:`
 * error and reads as absent (the non-durable wall then applies), and a
 * corrupt or shape-invalid record reads as absent.
 * @param st The approval-store state.
 * @param project The record's project scope.
 * @param key The content key to look up.
 * @returns The validated record, or null when absent, corrupt, or unreadable.
 */
function readApprovalRecord(
  st: ApprovalStoreState,
  project: string,
  key: string,
): ApprovalRecord | null {
  let row: ApprovalRow | null
  try {
    row = st.journaler.store.getApproval(st.journaler.harness, project, key)
  } catch (e) {
    journalApprovalLedgerError(st.journaler, `probe failed: ${e}`)
    return null
  }
  if (row === null) return null
  return approvalRecordFromRow(row)
}

/**
 * Upserts one durable approval row through the port. Fail-open: a database
 * write failure journals one `approval ledger:` error and reports false (the
 * caller fails toward the non-durable wall). The write path only persists
 * tagged (spec-scheme) records: the two callers construct the record with
 * `scheme: "spec"`, and an untagged stored record reaches the table only
 * through the migration's port writes; a re-key then normalizes it through
 * this helper to the tagged shape.
 * @param st The approval-store state.
 * @param record The tagged record to persist.
 * @returns True when the write landed.
 */
function upsertApprovalRecord(
  st: ApprovalStoreState,
  record: ApprovalRecord & { scheme: "spec" },
): boolean {
  try {
    st.journaler.store.upsertApproval({
      harness: st.journaler.harness,
      project: record.project,
      key: record.key,
      name: record.name,
      scheme: record.scheme,
      updatedAt: now(),
      // The row's primary key is the plan's spec-region hash, so the
      // approved row and the draft row it approves are the same row: the
      // existing text (the draft body) is carried through verbatim, and a
      // first approval of a pre-upgrade textless row stays textless.
      createdAt: now(),
      plan:
        st.journaler.store.getApproval(st.journaler.harness, record.project, record.key)?.plan ??
        null,
      provenance: record.provenance ?? null,
      names: [],
    })
    return true
  } catch (e) {
    journalApprovalLedgerError(st.journaler, `persist failed: ${e}`)
    return false
  }
}

/**
 * Deletes one durable approval row through the port (the re-key's removal of
 * the superseded legacy row). Fail-open: a failure journals one `approval
 * ledger:` error and leaves the row in place; the spec-keyed row is
 * authoritative, so a lingering legacy row only costs a later re-key probe.
 * @param st The approval-store state.
 * @param project The record's project scope.
 * @param key The content key of the row to delete.
 */
function deleteApprovalRecord(st: ApprovalStoreState, project: string, key: string): void {
  try {
    st.journaler.store.deleteApproval(st.journaler.harness, project, key)
  } catch (e) {
    journalApprovalLedgerError(st.journaler, `delete failed: ${e}`)
  }
}

/**
 * Remembers a record in the probe cache under its (project, name) identity:
 * delete+set keeps the entry most-recent, and the cache is trimmed to
 * `MAX_APPROVAL_RECORDS` (bounded memory, like the session maps). An
 * eviction only forgets a stale-key detection memory, never a durable
 * record (those live in the `approvals` table).
 * @param st The approval-store state (cache mutated in place).
 * @param record The record to remember.
 */
function rememberApprovalRecord(st: ApprovalStoreState, record: ApprovalRecord): void {
  const mapKey = `${record.project}:${record.name}`
  st.approvedPlans.delete(mapKey)
  st.approvedPlans.set(mapKey, record)
  evictTo(st.approvedPlans, MAX_APPROVAL_RECORDS)
}

/**
 * Re-keys a content-verified legacy (or untagged) approval record to the
 * current spec scheme: upserts the re-keyed row (the table's identity is the
 * content key, so this is a new row, or the same row rewritten when the
 * record was untagged under the spec key), deletes the superseded legacy row
 * when it sits under a different key, refreshes the probe cache, and
 * journals one replay-inert `plan-rekey` row. Fail-open: a persist failure
 * leaves the legacy row in place (the content match was real, so the verdict
 * stays live), and the next scan retries; the error itself is journaled by
 * `upsertApprovalRecord`.
 * @param st The approval-store state.
 * @param record The matched record (legacy whole-file or untagged).
 * @param key The plan's current spec-region sha256 key.
 * @param sessionID The journal-row provenance; omitted (or failing the
 *     replay ID shape) leaves the field off the row.
 */
function rekeyApprovalRecord(
  st: ApprovalStoreState,
  record: ApprovalRecord,
  key: string,
  sessionID?: string,
): void {
  const updated: ApprovalRecord & { scheme: "spec" } = {
    name: record.name,
    key,
    project: record.project,
    scheme: "spec",
    // A re-key is not a new approval: the record's existing provenance
    // (or absence, on a pre-provenance row) carries through.
    provenance: record.provenance,
  }
  if (!upsertApprovalRecord(st, updated)) return
  // A same-key re-key (an untagged record normalized to the tagged shape)
  // overwrote its own row; only a genuinely different key leaves a
  // superseded row to delete.
  if (record.key !== key) deleteApprovalRecord(st, record.project, record.key)
  rememberApprovalRecord(st, updated)
  journalPlanRekey(st, record.name, "durable-key-scheme", record.key, key, sessionID)
}

/**
 * Journals the `plan-rekey` row for a transparently re-keyed durable
 * approval record; the row's `sessionID` is omitted when the caller's
 * provenance ID is missing or fails the replay ID shape. The row appends
 * through the journaler (chained under tamper evidence; under per-session
 * routing it lands in the owning session's family).
 * @param st The approval-store state.
 * @param plan The re-keyed record's plan name.
 * @param reason What the re-key normalized: `durable-key-scheme` (a
 *     whole-file or untagged key moved to the spec scheme) or
 *     `durable-project-scope` (a record moved from the legacy scope token to
 *     the canonical one).
 * @param from The identity the record re-keyed from (the content key under
 *     the key-scheme reason, the scope token under the scope reason).
 * @param to The identity the record re-keyed to.
 * @param sessionID The journal-row provenance; omitted (or failing the
 *     replay ID shape) leaves the field off the row.
 */
function journalPlanRekey(
  st: ApprovalStoreState,
  plan: string,
  reason: "durable-key-scheme" | "durable-project-scope",
  from: string,
  to: string,
  sessionID?: string,
): void {
  const sid =
    typeof sessionID === "string" && REPLAY_SESSION_RE.test(sessionID) ? sessionID : undefined
  st.journaler.journal({
    type: "plan-rekey",
    ...(sid !== undefined ? { sessionID: sid } : {}),
    plan,
    reason,
    from,
    to,
  })
}

/**
 * Probes the durable approval store for a plan: the `approvals` table is
 * read through the port under the plan's two candidate content keys (the
 * spec-region key first, then the legacy whole-file key), each across every
 * scope token the project directory covers (the canonical token first, then
 * the pre-canonicalization legacy token, see `projectScopes`), so a record
 * is found by what it verifies, not by the plan's name. `live` when either
 * key matches (a live legacy record is transparently re-keyed to the current
 * scheme, see `rekeyApprovalRecord`; a record found under the legacy scope
 * token is transparently re-keyed to the canonical scope, see
 * `rekeyApprovalScope`); `stale-key` when the probe found nothing but this
 * process still remembers a record for the plan's name (the plan was edited
 * after its in-process approval; across a restart the cache is empty and the
 * verdict degrades to `absent`, with enforcement identical and only the
 * diagnostic cause differing); `absent` otherwise.
 * @param st The approval-store state.
 * @param name The plan file name.
 * @param key The plan's current spec-region sha256 key.
 * @param wholeKey The plan's current whole-file sha256 key.
 * @param projectDir The current project directory (the scope key).
 * @param sessionID Optional journal-row provenance for the re-key.
 * @param opts Optional probe mode: `rekey: false` runs the probe read-only
 *     (a content-verified legacy or untagged record reports `live` without
 *     the transparent re-key write); the default re-keys as before. The
 *     read-only mode exists for the Claude Code plan gate, whose probe runs
 *     inside a hook cycle's write unit where a chained append would nest a
 *     second immediate transaction.
 * @returns The durable approval state for the plan.
 */
function planApprovalStateOf(
  st: ApprovalStoreState,
  name: string,
  key: string,
  wholeKey: string,
  projectDir: string,
  sessionID?: string,
  opts?: { rekey?: boolean },
): DurablePlanApprovalState {
  const n = sanitizePlanName(name)
  const k = sanitizePlanKey(key)
  if (n === "" || k === "") return "absent"
  const scopes = projectScopesOf(projectDir)
  const canonical = scopes[0]!
  const spec = probeApprovalRecord(st, scopes, k)
  if (spec !== null) {
    if (spec.scope === canonical && spec.record.scheme === "spec") {
      rememberApprovalRecord(st, spec.record)
      return "live"
    }
    return rekeyApprovalHit(st, spec, k, canonical, sessionID, opts)
  }
  const whole = sanitizePlanKey(wholeKey)
  if (whole !== "") {
    const legacy = probeApprovalRecord(st, scopes, whole)
    if (legacy !== null) return rekeyApprovalHit(st, legacy, k, canonical, sessionID, opts)
  }
  return scopes.some((s) => st.approvedPlans.has(`${s}:${n}`)) ? "stale-key" : "absent"
}

/**
 * Reads the approval record for one content key across the project's scope
 * tokens in order (canonical first, then the legacy token), returning the
 * first validated hit with the token it sat under, or null when no scope
 * holds the key.
 * @param st The approval-store state.
 * @param scopes The scope tokens to probe, canonical first.
 * @param key The content key to look up.
 * @returns The hit (record and its scope token), or null.
 */
function probeApprovalRecord(
  st: ApprovalStoreState,
  scopes: string[],
  key: string,
): { record: ApprovalRecord; scope: string } | null {
  for (const scope of scopes) {
    const record = readApprovalRecord(st, scope, key)
    if (record !== null) return { record, scope }
  }
  return null
}

/**
 * Settles one probed approval hit that is not already live in its stored
 * shape: read-only mode (`rekey: false`) remembers the record under its own
 * scope and reports `live` without writing; the default re-keys the hit so
 * it sits under the canonical scope and the current spec scheme. A hit
 * already under the canonical scope re-keys through the existing key-scheme
 * path (`rekeyApprovalRecord`); a hit under the legacy scope token re-keys
 * through the scope path (`rekeyApprovalScope`), composing the
 * whole-file-to-spec key normalization into the same write when the hit
 * carried the legacy key.
 * @param st The approval-store state.
 * @param hit The probed record and the scope token it sat under.
 * @param key The plan's current spec-region sha256 key.
 * @param canonical The project's canonical scope token.
 * @param sessionID Optional journal-row provenance for the re-key.
 * @param opts Optional probe mode (see {@link planApprovalStateOf}).
 * @returns Always `live` (the content match was real).
 */
function rekeyApprovalHit(
  st: ApprovalStoreState,
  hit: { record: ApprovalRecord; scope: string },
  key: string,
  canonical: string,
  sessionID?: string,
  opts?: { rekey?: boolean },
): "live" {
  if (opts?.rekey === false) {
    rememberApprovalRecord(st, hit.record)
    return "live"
  }
  if (hit.scope === canonical) rekeyApprovalRecord(st, hit.record, key, sessionID)
  else rekeyApprovalScope(st, hit.record, key, hit.scope, canonical, sessionID)
  return "live"
}

/**
 * Re-keys an approval record found under the project's legacy scope token to
 * the canonical scope: upserts the record under the canonical token (tagged
 * spec, carrying the target key so a whole-file-keyed hit composes the key
 * normalization into the same write), deletes the superseded legacy-scope
 * row, refreshes the probe cache, and journals one replay-inert `plan-rekey`
 * row recording the scope move. Fail-open: a persist failure leaves the
 * legacy row in place (the content match was real, so the verdict stays
 * live), and the next probe retries; the error itself is journaled by
 * `upsertApprovalRecord`.
 * @param st The approval-store state.
 * @param record The matched record (as stored under the legacy scope).
 * @param key The target content key (the record's own key for a spec-key
 *     hit, the plan's spec-region key for a whole-file-key hit).
 * @param fromScope The legacy scope token the record sat under.
 * @param toScope The canonical scope token to move the record to.
 * @param sessionID Optional journal-row provenance for the re-key.
 */
function rekeyApprovalScope(
  st: ApprovalStoreState,
  record: ApprovalRecord,
  key: string,
  fromScope: string,
  toScope: string,
  sessionID?: string,
): void {
  const updated: ApprovalRecord & { scheme: "spec" } = {
    name: record.name,
    key,
    project: toScope,
    scheme: "spec",
    // A re-key is not a new approval: the record's existing provenance
    // (or absence, on a pre-provenance row) carries through.
    provenance: record.provenance,
  }
  if (!upsertApprovalRecord(st, updated)) return
  // The callers only reach this helper for a record under the legacy token,
  // so the superseded row is always a different row than the upsert's.
  deleteApprovalRecord(st, fromScope, record.key)
  rememberApprovalRecord(st, updated)
  journalPlanRekey(st, record.name, "durable-project-scope", fromScope, toScope, sessionID)
}

/**
 * Records a durable, project-scoped plan approval in the `approvals` table.
 * The probe cache is refreshed only after the write lands: an unpersisted
 * record must not exempt in-process (fail toward the non-durable wall), and
 * a stale cache entry keeps the stale-key detection honest.
 * @param st The approval-store state.
 * @param name The plan file name.
 * @param key The plan's spec-region sha256 key.
 * @param projectDir The current project directory (the scope key).
 * @param provenance Who approved the plan ("human" or "reviewer"); omitted
 *     leaves the column null (a pre-provenance-shaped row).
 */
function recordPlanApprovalDurableIn(
  st: ApprovalStoreState,
  name: string,
  key: string,
  projectDir: string,
  provenance?: "human" | "reviewer",
): void {
  const n = sanitizePlanName(name)
  const k = sanitizePlanKey(key)
  if (n === "" || k === "") return
  const record: ApprovalRecord & { scheme: "spec" } = {
    name: n,
    key: k,
    project: projectScope(projectDir),
    scheme: "spec",
    provenance,
  }
  if (!upsertApprovalRecord(st, record)) return
  rememberApprovalRecord(st, record)
}

/**
 * Creates the durable approved-plan store: the project-scoped, content-
 * verified probe (with transparent legacy re-keying, skippable read-only via
 * the probe's `rekey` opt) and the durable record. The bodies live at module
 * level; the factory only builds the state object. Exported so the Claude
 * Code adapter's deps factory builds its approval port over the real CC
 * journaler instead of re-implementing the store (the sanitize, parse,
 * scope, and key-scheme logic stays in this boundary).
 * @param deps The journaler and the probe cache.
 * @returns The `planApprovalState` and `recordPlanApprovalDurable` methods.
 */
export function createApprovalStore(
  deps: ApprovalStoreState,
): Pick<GateLedger, "planApprovalState" | "recordPlanApprovalDurable"> {
  const st = deps
  return {
    planApprovalState: (name, key, wholeKey, projectDir, sessionID, opts) =>
      planApprovalStateOf(st, name, key, wholeKey, projectDir, sessionID, opts),
    recordPlanApprovalDurable: (name, key, projectDir, provenance) =>
      recordPlanApprovalDurableIn(st, name, key, projectDir, provenance),
  }
}

/**
 * Runs the boot replay over the ledger's maps and applies the post-replay
 * LRU caps. Replay runs before capping so the restored set honors the LRU
 * cap too; the credit trace is capped once after replay (restore marks take
 * a boot-time stamp, and the map is bounded like the other session maps).
 * The observe period folds in online during the replay (see
 * `replayGatePasses`), and the suspension map folds the same way (last-wins
 * `action:"off"|"on"`).
 * @param maps The ledger's maps.
 * @param creditedApprovals The credit trace's provenance map.
 * @param isParent The registry's live-parent predicate (eviction protection).
 * @param reseededEdges The registry's replay-restored edge map (fold target).
 * @param evidenceHits The replay-restored evidence-hit map (fold target; the
 *     wiring layer restores it into the evidence tracker).
 * @param maxSessions The LRU cap for the session-keyed maps.
 * @param replayTailLines How many tail rows of each family the replay walks.
 * @param reviewerAgent The canonical reviewer agent name for replay folds.
 * @param ensembleSize The configured reviewer ensemble size, threaded to the
 *     ensemble folds' clamp/window.
 * @param verifyReplay When true, replay folds only chain-verified rows (see
 *     {@link createLedgerForConfig}); when false, replay is unverified.
 * @returns True when a family's tail bound skipped a row that carried
 *     gate-pass or task-result approval state (see {@link replayGatePasses}).
 */
function replayLedgerMaps(
  maps: LedgerMaps,
  creditedApprovals: Map<string, number>,
  isParent: (sessionID: string) => boolean,
  reseededEdges: Map<string, { parent: string; agent: string }>,
  evidenceHits: Map<string, number>,
  maxSessions: number,
  replayTailLines: number,
  reviewerAgent: string,
  ensembleSize: number,
  verifyReplay: boolean,
): { truncated: boolean; drops: ReplayDrop[] } {
  const drops: ReplayDrop[] = []
  const truncated = replayGatePasses(
    maps.states,
    maps.journaler,
    replayTailLines,
    creditedApprovals,
    reviewerAgent,
    maps.observePeriod,
    maps.suspended,
    reseededEdges,
    evidenceHits,
    verifyReplay,
    ensembleSize,
    drops,
  )
  cap(maps.states, maxSessions, isParent)
  cap(creditedApprovals, maxSessions)
  cap(maps.suspended, maxSessions)
  return { truncated, drops }
}

/**
 * Builds the ledger's parent-edge registry with the documented bound: 4× the
 * states cap, floored at 256 so a small cap still tracks an active fleet of
 * registered parents.
 * @param maps The ledger's maps (the registry shares the bucket and verdict
 *     maps for the child-release sweep, and its journaler carries the
 *     `child-edge` rows).
 * @param maxSessions The LRU cap for the session-keyed maps.
 * @returns The registry capability (see {@link LedgerRegistry}).
 */
function bootLedgerRegistry(maps: LedgerMaps, maxSessions: number): LedgerRegistry {
  return createLedgerRegistry({
    maxSessions,
    maxTrackedParents: Math.max(256, maxSessions * 4),
    journaler: maps.journaler,
    states: maps.states,
    childVerdicts: maps.childVerdicts,
  })
}

/**
 * The evidence re-seed view re-exposed on the ledger: the replay-restored
 * hits, copied out in replay order (pure read; the map is never drained, so
 * a second call returns the same set).
 * @param evidenceHits The replay-restored hit map (see {@link LedgerMaps}).
 * @returns The ledger-shaped `reseedEvidence` partial.
 */
function ledgerEvidenceView(evidenceHits: Map<string, number>): Pick<GateLedger, "reseedEvidence"> {
  return {
    reseedEvidence: () => [...evidenceHits].map(([session, ts]) => ({ session, ts })),
  }
}

/**
 * The parent-edge registry views re-exposed on the ledger: edge resolution,
 * parent marking/lookup, and the setup re-seed hook.
 * @param registry The parent-edge registry capability.
 * @returns The registry's edge views as a ledger-shaped partial.
 */
function ledgerEdgeViews(
  registry: LedgerRegistry,
): Pick<
  GateLedger,
  | "childToParent"
  | "parentOf"
  | "setParent"
  | "restoreEdge"
  | "reseedEdges"
  | "markParent"
  | "isParent"
  | "lastParent"
> {
  const {
    childToParent,
    markParent,
    isParent,
    lastParent,
    parentOf,
    setParent,
    restoreEdge,
    reseedEdges,
  } = registry
  return {
    childToParent,
    parentOf,
    setParent,
    restoreEdge,
    reseedEdges,
    markParent,
    isParent,
    lastParent,
  }
}

/**
 * Composes the live ledger object from the concern stores: the registry's
 * edge surface, the bucket store, the verdict store, the durable approval
 * store, the credit trace, and the observe/suspension concerns. Pure
 * assembly: every method's behavior lives in its concern creator.
 * @param maps The ledger's maps.
 * @param registry The parent-edge registry capability.
 * @param credit The credit-trace capability.
 * @param maxSessions The LRU cap for the session-keyed maps.
 * @param observeSessions The observe-mode admission period (0 disables).
 * @returns The live gate ledger (see {@link GateLedger}).
 */
function composeLedger(
  maps: LedgerMaps,
  registry: LedgerRegistry,
  credit: CreditTrace,
  maxSessions: number,
  observeSessions: number,
  replayTruncated: boolean,
  replayDropCount: number,
): GateLedger {
  return {
    ...ledgerEdgeViews(registry),
    ...ledgerEvidenceView(maps.evidenceHits),
    ...createBucketStore({
      states: maps.states,
      maxSessions,
      isParent: registry.isParent,
      releaseChildren: registry.releaseChildren,
    }),
    ...createVerdictStore(maxSessions, maps.childVerdicts),
    ...createApprovalStore({
      journaler: maps.journaler,
      approvedPlans: maps.approvedPlans,
    }),
    ...credit,
    ...createObserveCap(observeSessions, maps.observePeriod),
    ...createSuspension(maxSessions, maps.suspended),
    replayTruncated: () => replayTruncated,
    replayDrops: () => replayDropCount,
  }
}

/**
 * The per-test knobs that override the factory's config-derived defaults.
 * Each field is optional and wins over its config default; the fields the
 * positional signature carried that have no DB meaning (`sessionsDir`,
 * `approvalLedgerPath`) are gone: per-session families are database rows and
 * durable approvals are `approvals` table rows seeded through the port's
 * `upsertApproval`.
 */
export interface LedgerOverrides {
  /** The LRU cap for the session-keyed maps (config `maxSessions`). */
  maxSessions?: number
  /** The per-family replay tail bound (config `replayTailLines`). */
  replayTailLines?: number
  /** Whether the boot replay folds only chain-verified rows (config
   *  `tamperEvidence.enabled`, the value the production site passes). */
  verifyReplay?: boolean
  /** The observe-mode admission period (config `observeSessions`). */
  observeSessions?: number
  /** The canonical reviewer agent name for replay folds (config
   *  `agents.reviewer`). */
  reviewerAgent?: string
  /** The reviewer ensemble size for the replay folds' clamp/window (config
   *  `reviewEnsembleSize`). */
  reviewEnsembleSize?: number
}

/**
 * Creates the live gate ledger from the resolved config and the journaler:
 * the session buckets, the parent-edge registry, the credit trace, and the
 * observe/suspension/verdict/approval concern stores, restored from the
 * journal database's replay before the LRU caps are applied. Both session
 * maps are LRU-capped at `maxSessions` (promote-on-touch); beyond the cap
 * the least-recently-used entry is evicted. A replayed bucket evicted before
 * its grace prompt loses the one-prompt survival (fail-toward-strict);
 * without the tag the next prompt is an ordinary full reset. Live parents
 * register via `markParent` (per prompt, guarded dispatch, task delivery,
 * edge resolution, and root-session event); a registered parent is never
 * evicted from `states` while it stays in the bounded registry: leaked child
 * buckets only evict each other. Protection never creates a bucket (minting
 * is unchanged) and boot replay stays strict (the registry is empty at
 * replay, so the `replayGrace` loss behavior is unchanged).
 *
 * The scalar knobs derive from the resolved config (each overridable through
 * `overrides`, each override winning over its config default): `maxSessions`
 * from `config.maxSessions`, `replayTailLines` from `config.replayTailLines`,
 * `observeSessions` from `config.observeSessions`, `reviewerAgent` from
 * `config.agents.reviewer`, `reviewEnsembleSize` from
 * `config.reviewEnsembleSize`, and `verifyReplay` from
 * `config.tamperEvidence.enabled` (the value the production site passes).
 * The journaler carries both the chained telemetry appends and the reads:
 * the boot replay and the durable approval store read through its storage
 * port, scoped to its harness.
 * @param config The resolved plugin configuration.
 * @param journaler The journaler the ledger appends through and reads
 *     through.
 * @param overrides Optional per-test knobs overriding the config defaults
 *     (see {@link LedgerOverrides}).
 * @returns The live gate ledger (see {@link GateLedger}).
 */
export function createLedgerForConfig(
  config: TurnstileConfig,
  journaler: LedgerJournaler,
  overrides?: LedgerOverrides,
): GateLedger {
  const maxSessions = overrides?.maxSessions ?? config.maxSessions
  const replayTailLines = overrides?.replayTailLines ?? config.replayTailLines
  const verifyReplay = overrides?.verifyReplay ?? config.tamperEvidence.enabled
  const observeSessions = overrides?.observeSessions ?? config.observeSessions
  const reviewerAgent = overrides?.reviewerAgent ?? config.agents.reviewer
  // The override skips the loader's validation, so an invalid value (0, a
  // fraction, a negative) falls back to the config value, which the loader
  // already guards to a positive integer.
  const overrideSize = overrides?.reviewEnsembleSize
  const ensembleSize =
    overrideSize !== undefined && Number.isInteger(overrideSize) && overrideSize >= 1
      ? overrideSize
      : config.reviewEnsembleSize
  const maps = createLedgerMaps(journaler)
  const registry = bootLedgerRegistry(maps, maxSessions)
  const credit = createCreditTrace({ maxSessions })
  const { truncated, drops } = replayLedgerMaps(
    maps,
    credit.creditedApprovals,
    registry.isParent,
    registry.reseededEdges,
    maps.evidenceHits,
    maxSessions,
    replayTailLines,
    reviewerAgent,
    ensembleSize,
    verifyReplay,
  )
  return composeLedger(
    maps,
    registry,
    credit,
    maxSessions,
    observeSessions,
    truncated,
    drops.length,
  )
}
