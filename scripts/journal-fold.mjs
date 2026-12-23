// Shared folds and small resolvers for the journal-reading CLI surfaces
// (scripts/log.mjs, scripts/ps.mjs, scripts/prov.mjs, scripts/prov-views.mjs,
// scripts/status.mjs, scripts/stats.mjs, scripts/review.mjs).
//
// Every helper is pure over parsed journal entries (the payload objects the
// storage port returns); none of them reads files or the database. The
// database read itself lives in scripts/db.mjs, and the home/config
// resolution the migration engine shares lives in scripts/journal-read.mjs.
//
// This is a plain ESM module outside the 100% coverage gate (bin/ and
// scripts/ never are); the surfaces are exercised by spawn tests
// (tests/cli/*.test.ts).

import * as fs from "node:fs"
import * as path from "node:path"
import { DatabaseSync } from "node:sqlite"

import { DATABASE_FILE_NAME, loadConfigFile, resolveHome } from "./journal-read.mjs"

/**
 * Host session-ID alphabet, length-capped. Standalone-script copy of the
 * canonical constant in src/journal/db-journaler.ts (scripts cannot import TS
 * source; src/state/ledger.ts re-imports the same constant).
 */
export const REPLAY_SESSION_RE = /^[A-Za-z0-9._-]{1,64}$/

/** The default replay tail bound (rows); mirrors the runtime config default. */
export const DEFAULT_REPLAY_TAIL_LINES = 2000

/**
 * The default epoch-close cadence (data rows per Merkle epoch per family);
 * mirrors DEFAULT_EPOCH_ENTRIES in src/util/types.ts (the canonical
 * `tamperEvidence.epochEntries` config default; scripts cannot import TS,
 * and the pair is pinned by tests/cli/script-defaults.test.ts).
 */
export const DEFAULT_EPOCH_ENTRIES = 512

/**
 * Canonical default reviewer agent name; mirrors CANONICAL_REVIEWER_AGENT in
 * src/config/config.ts (the `agents.reviewer` default).
 */
const DEFAULT_REVIEWER_AGENT = "reviewer"

/**
 * Validates a configured or flagged tail bound. Only a finite positive
 * integer is accepted; anything else falls back to the default.
 * @param {unknown} value The raw tail value.
 * @returns {number} The validated tail bound.
 */
export function resolveReplayTailLines(value) {
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_REPLAY_TAIL_LINES
}

/**
 * Validates a configured epoch-close cadence. Only a positive integer is
 * accepted; anything else falls back to the canonical default (the same
 * junk-rejection the tail bound applies).
 * @param {unknown} value The raw `tamperEvidence.epochEntries` value.
 * @returns {number} The validated cadence.
 */
export function resolveEpochEntries(value) {
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_EPOCH_ENTRIES
}

/**
 * Validates a configured retention bound. Only a non-negative integer is
 * accepted; anything else falls back to 0 (unbounded), the canonical
 * `journal.retention.*` default.
 * @param {unknown} value The raw bound value.
 * @returns {number} The validated bound (0 = unbounded).
 */
export function resolveRetentionBound(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0
}

/**
 * Reads the configured retention bounds from the `journal.retention` block,
 * tolerating a missing or malformed block (fail-open).
 * @param {Record<string, unknown> | null} config The parsed config, or null.
 * @returns {{ maxRows: number, maxAgeDays: number }} The validated bounds.
 */
export function retentionBoundsOf(config) {
  const journal =
    config && typeof config.journal === "object" && config.journal !== null ? config.journal : {}
  const retention =
    journal && typeof journal.retention === "object" && journal.retention !== null
      ? journal.retention
      : {}
  return {
    maxRows: resolveRetentionBound(retention.maxRows),
    maxAgeDays: resolveRetentionBound(retention.maxAgeDays),
  }
}

/**
 * Reads the file-configured reviewer agent name (the `agents.reviewer` key),
 * tolerating a missing or malformed `agents` block (fail-open).
 * @param {Record<string, unknown> | null} config The parsed config, or null.
 * @returns {string} The configured reviewer name, or "" when unset.
 */
function fileReviewerOf(config) {
  const agents =
    config &&
    typeof config.agents === "object" &&
    config.agents !== null &&
    !Array.isArray(config.agents)
      ? config.agents
      : {}
  return typeof agents.reviewer === "string" && agents.reviewer ? agents.reviewer : ""
}

/**
 * Reads the configured epoch-close cadence from the `tamperEvidence` block,
 * tolerating a missing or malformed block (fail-open).
 * @param {Record<string, unknown> | null} config The parsed config, or null.
 * @returns {number} The configured cadence, or the canonical default.
 */
function fileEpochEntriesOf(config) {
  const tamper =
    config &&
    typeof config.tamperEvidence === "object" &&
    config.tamperEvidence !== null &&
    !Array.isArray(config.tamperEvidence)
      ? config.tamperEvidence
      : {}
  return resolveEpochEntries(tamper.epochEntries)
}

/**
 * Reads the user-scope config rows out of the journal database's `config`
 * table (the DB config layer, the layer that replaces the user config file
 * once populated after the AC-10 cutover). The database is opened read-only
 * and never created: a home without a database file resolves no DB layer.
 * Fail-open: a missing table, an unopenable file, or an unparseable row
 * degrades to the file layer exactly as before.
 * @param {NodeJS.ProcessEnv} env The process environment.
 * @param {Record<string, unknown> | null} config The parsed config file (it
 *     may name the home the database lives in).
 * @returns {Record<string, unknown> | null} The DB-layer patch (one parsed
 *     value per row, keyed by the row key), or null when the layer is empty
 *     or unreadable.
 */
function readDbConfigLayer(env, config) {
  const dbPath = path.join(resolveHome(env, config), DATABASE_FILE_NAME)
  if (!fs.existsSync(dbPath)) return null
  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
  } catch {
    return null // unopenable database: fail open to the file layer
  }
  try {
    const rows = db.prepare("SELECT key, value FROM config WHERE scope = 'user'").all()
    const patch = {}
    for (const row of rows) {
      try {
        patch[row.key] = JSON.parse(row.value)
      } catch {
        // An unparseable row is skipped; the remaining rows still resolve.
      }
    }
    return Object.keys(patch).length > 0 ? patch : null
  } catch {
    return null // no config table (fresh or foreign database): file layer
  } finally {
    db.close()
  }
}

/**
 * Resolves the turnstile home, tail bound, reviewer agent name, epoch-close
 * cadence, and retention bounds the read surfaces share. The home resolves
 * through
 * journal-read.mjs's `resolveHome` (mirroring config.ts's env → file →
 * default layering). The other keys resolve through the layered config the
 * loader defines: the DB config layer replaces the user config file once
 * populated, and a DB layer with no rows or an unreadable database fails
 * open to the file layer. Surfaces that don't need a value simply ignore it.
 * @param {NodeJS.ProcessEnv} env The process environment.
 * @param {number | null} tailFlag The `--tail` override, or null.
 * @returns {{ home: string, tailLines: number, reviewerAgent: string, epochEntries: number, retention: { maxRows: number, maxAgeDays: number } }}
 *     The resolved values (`home` is the turnstile home the database lives
 *     in; scripts/db.mjs turns it into the database path).
 */
export function resolveConfig(env, tailFlag) {
  const config = loadConfigFile(env)
  const dbLayer = readDbConfigLayer(env, config)
  const effective = dbLayer ?? config ?? {}
  return {
    home: resolveHome(env, config),
    tailLines: tailFlag ?? resolveReplayTailLines(effective.replayTailLines),
    reviewerAgent: fileReviewerOf(effective) || DEFAULT_REVIEWER_AGENT,
    epochEntries: fileEpochEntriesOf(effective),
    retention: retentionBoundsOf(effective),
  }
}

/**
 * Parses the `--tail` value. A missing or non-positive-integer value is a
 * usage error (exit 2), unlike the config-file path which silently falls
 * back: an explicit flag is a deliberate request.
 * @param {string | undefined} raw The raw flag value.
 * @returns {number} The validated tail bound.
 */
export function parseTailValue(raw) {
  const n = Number(raw)
  if (raw === undefined || !Number.isInteger(n) || n <= 0) {
    throw new Error(`--tail expects a positive integer, got "${raw ?? ""}"`)
  }
  return n
}

/**
 * Validates a positional session ID against the host session-ID shape.
 * @param {string} id The raw positional argument.
 * @returns {string} The validated ID.
 */
export function requireSessionShape(id) {
  if (!REPLAY_SESSION_RE.test(id)) throw new Error(`unknown or malformed session id "${id}"`)
  return id
}

/**
 * Extracts a lexicographic sort key from a parsed entry's `ts` field; a
 * missing or unparseable `ts` sorts oldest.
 * @param {Record<string, unknown>} entry A parsed journal entry.
 * @returns {string} The sort key.
 */
export function tsKey(entry) {
  const ts = entry.ts
  return typeof ts === "string" && !Number.isNaN(Date.parse(ts)) ? ts : ""
}

/**
 * Sorts parsed entries oldest-first by their `ts` key (missing/unparseable
 * sorts oldest). The sort is stable, so rows sharing a timestamp keep their
 * append (row-id) order, the same merge rule the ledger's replay uses.
 * @param {Record<string, unknown>[]} entries Parsed journal entries, any order.
 * @returns {Record<string, unknown>[]} The entries, oldest-first.
 */
export function tsSorted(entries) {
  return [...entries].sort((a, b) => {
    const ka = tsKey(a)
    const kb = tsKey(b)
    return ka === kb ? 0 : ka < kb ? -1 : 1
  })
}

/**
 * Renders a timestamp as HH:MM:SS (UTC-less, verbatim from the ISO string;
 * an unparseable ts renders as `--:--:--`).
 * @param {unknown} ts The raw `ts` field.
 * @returns {string} The clock text.
 */
export function clockOf(ts) {
  if (typeof ts !== "string" || Number.isNaN(Date.parse(ts))) return "--:--:--"
  return ts.slice(11, 19)
}

/**
 * Truncates one rendered field value to a bounded length so a long prompt
 * cannot blow out the rendered row.
 * @param {string} value The raw field value.
 * @param {number} max The maximum rendered length.
 * @returns {string} The value, ellipsized when over the bound.
 */
export function truncateField(value, max) {
  return value.length <= max ? value : `${value.slice(0, max)}…`
}

/**
 * Marker length bound for credited verdicts; mirrors the replay fold's
 * MAX_REPLAY_MARKER_LEN in src/state/ledger.ts (a longer marker is a shape drop).
 */
export const MAX_REPLAY_MARKER_LEN = 512

/**
 * Folds the final gate state with the replay flip rule (status.mjs parity):
 * last PASS/FAIL wins; an enforce-mode `verified:false` PASS never flips.
 * Note: status.mjs's gate fold is not migrated onto this helper: its fold is
 * embedded in a multi-purpose per-session aggregate (waivers, last markers,
 * plan scope) with a different accumulator shape, so the deferral is recorded
 * here rather than forced.
 * @param {Record<string, unknown>[]} entries Parsed journal entries, oldest-first.
 * @returns {"PASS" | "FAIL" | "none"} The final gate state.
 */
export function finalGateState(entries) {
  let gate = "none"
  for (const e of entries) {
    if (e.type !== "gate") continue
    if (e.result !== "PASS" && e.result !== "FAIL") continue
    const flips = !(e.result === "PASS" && e.verified === false && e.mode !== "flag")
    if (flips) gate = e.result
  }
  return gate
}

/**
 * Folds the credited-approval status the way the replay fold does
 * (src/state/ledger.ts foldVerdict/foldEnsemble/restoreReviewApprovals/
 * restoreHumanGrants): last task-result verdict wins, and a shape-invalid
 * marker (non-string or over the marker bound) is dropped, so the previous
 * verdict stays intact. `ensemble` rows carry the last-wins refusal stamp:
 * `refusedApprove:true` stamps a refusal, `refusedApprove:false` is a
 * human-grant clear, and an absent field un-stamps a prior refusal
 * (foldEnsemble parity). Credited when either the final stamp is an explicit
 * human-grant clear (independent of any verdict, like restoreHumanGrants) or
 * the last task-result verdict is APPROVE, unrefused, and attributed to the
 * configured reviewer agent.
 *
 * Two deliberate divergences from the replay fold, both recorded here:
 * first, this fold counts only `verdict` rows with `source === "task-result"`
 * where the replay fold also credits `source === "subagent-synthetic"` rows
 * (foldVerdict in src/state/ledger.ts), so a synthetic verdict keeps the
 * approval across a restart but not in this log view; second, a verdict row
 * with an absent or non-string `agent` falls back to crediting, where the
 * replay fold requires the exact reviewer name (the restore-time comparison
 * against `reviewerAgent`): legacy unattributed rows stay visible as credited
 * in the log rather than silently "no".
 * @param {Record<string, unknown>[]} entries Parsed journal entries, oldest-first.
 * @param {string} reviewerAgent The configured reviewer agent name.
 * @returns {"yes" | "no"} Whether the approval stands credited.
 */
export function finalPlanApproval(entries, reviewerAgent) {
  let approved = false
  let lastAgent = null
  let refused = null
  for (const e of entries) {
    if (e.type === "ensemble") {
      refused = e.refusedApprove === true ? true : e.refusedApprove === false ? false : null
    } else if (e.type === "verdict" && e.source === "task-result") {
      if (typeof e.marker !== "string" || e.marker.length > MAX_REPLAY_MARKER_LEN) continue
      approved = e.marker.includes("APPROVE")
      lastAgent = typeof e.agent === "string" ? e.agent : null
    }
  }
  if (refused === false) return "yes"
  const agentOk = lastAgent === null || lastAgent === reviewerAgent
  return approved && agentOk && refused !== true ? "yes" : "no"
}

/**
 * Folds the per-agent dispatch rounds of one parent from its `dispatch` rows
 * (blocked attempts are excluded: they never started a child).
 * @param {Record<string, unknown>[]} entries Parsed journal entries, oldest-first.
 * @param {string} sessionID The parent session ID.
 * @returns {Map<string, { round: number, lastDispatchTs: number }>} Per agent:
 *     the 1-based dispatch ordinal and the epoch-ms timestamp of the last
 *     unblocked dispatch (an internal value; inFlightChildren converts it to
 *     an ISO-8601 string at the emit boundary).
 */
export function childRounds(entries, sessionID) {
  const rounds = new Map()
  for (const e of entries) {
    if (e.type !== "dispatch" || e.sessionID !== sessionID || e.blocked === true) continue
    if (typeof e.agent !== "string" || !e.agent) continue
    const ts = typeof e.ts === "string" ? Date.parse(e.ts) : NaN
    const prev = rounds.get(e.agent)
    rounds.set(e.agent, {
      round: (prev?.round ?? 0) + 1,
      lastDispatchTs: Number.isNaN(ts) ? (prev?.lastDispatchTs ?? 0) : ts,
    })
  }
  return rounds
}

/**
 * Derives the in-flight view of one parent's pipeline children: an agent is
 * `running` when no `verdict` row attributed to that agent follows its last
 * unblocked dispatch, else `done` (aged from the completing verdict). A
 * crashed child over-reports `running` with a growing age; the age field
 * keeps that legible.
 * @param {Record<string, unknown>[]} entries Parsed journal entries, oldest-first.
 * @param {string} sessionID The parent session ID.
 * @param {number} nowMs The current epoch-ms clock (injected for testability).
 * @returns {{ agent: string, round: number, lastDispatchTs: string, ageSeconds: number, state: "running" | "done" }[]} The children, sorted by last dispatch time (oldest first); `lastDispatchTs` is an ISO-8601 string (the envelope contract forbids epoch-ms).
 */
export function inFlightChildren(entries, sessionID, nowMs) {
  const rounds = childRounds(entries, sessionID)
  if (rounds.size === 0) return []
  const doneAt = doneAtByAgent(entries)
  const rows = []
  for (const [agent, { round, lastDispatchTs }] of rounds) {
    const doneTs = doneAt.get(agent)
    const completed = doneTs !== undefined && doneTs >= lastDispatchTs
    const ageMs = completed ? nowMs - doneTs : nowMs - lastDispatchTs
    rows.push({
      agent,
      round,
      dispatchMs: lastDispatchTs,
      lastDispatchTs: new Date(lastDispatchTs).toISOString(),
      ageSeconds: Math.max(0, Math.floor(ageMs / 1000)),
      state: completed ? "done" : "running",
    })
  }
  return rows.sort((a, b) => a.dispatchMs - b.dispatchMs).map(({ dispatchMs: _, ...row }) => row)
}

/**
 * Collects the last verdict timestamp per agent from `verdict` rows (a
 * verdict row's `agent` names the child that produced it; rows without one
 * complete nothing).
 * @param {Record<string, unknown>[]} entries Parsed journal entries, oldest-first.
 * @returns {Map<string, number>} agent → epoch-ms of its last verdict.
 */
function doneAtByAgent(entries) {
  const doneAt = new Map()
  for (const e of entries) {
    if (e.type !== "verdict" || typeof e.agent !== "string") continue
    const ts = typeof e.ts === "string" ? Date.parse(e.ts) : NaN
    if (Number.isNaN(ts)) continue
    doneAt.set(e.agent, Math.max(doneAt.get(e.agent) ?? 0, ts))
  }
  return doneAt
}

/**
 * Folds what the parent is blocked waiting on, precedence-ordered: an
 * approved plan awaiting the executor (only when the current ensemble refusal
 * stamp is not set, mirroring `finalPlanApproval`) outranks a pending reviewer
 * ensemble, which outranks a failing test gate, then a green gate, then idle.
 * Derived
 * only from the journal tail; fail-open (no rows → the idle string).
 * @param {Record<string, unknown>[]} entries Parsed journal entries for the
 *     session, oldest-first.
 * @returns {string} The wait-state text.
 */
export function parentWaitState(entries) {
  let lastDispatchTs = 0
  let lastVerdict = null // { approved, ts }
  let lastEnsemble = null // { refusedApprove, ts }
  let lastGate = null // { result, ts }
  for (const e of entries) {
    const ts = typeof e.ts === "string" && !Number.isNaN(Date.parse(e.ts)) ? Date.parse(e.ts) : 0
    if (e.type === "dispatch" && e.blocked !== true) lastDispatchTs = Math.max(lastDispatchTs, ts)
    else if (e.type === "verdict" && e.source === "task-result") {
      lastVerdict = { approved: typeof e.marker === "string" && e.marker.includes("APPROVE"), ts }
    } else if (e.type === "ensemble") {
      lastEnsemble = {
        refusedApprove:
          e.refusedApprove === true ? true : e.refusedApprove === false ? false : null,
        ts,
      }
    } else if (e.type === "gate" && (e.result === "PASS" || e.result === "FAIL")) {
      const flips = !(e.result === "PASS" && e.verified === false && e.mode !== "flag")
      if (flips) lastGate = { result: e.result, ts }
    }
  }
  return waitStateFrom(lastDispatchTs, lastVerdict, lastEnsemble, lastGate)
}

/**
 * Renders the wait-state text from the folded last-row states (the
 * precedence chain of {@link parentWaitState}, split out to keep both
 * functions small).
 * @param {number} lastDispatchTs Epoch-ms of the last unblocked dispatch.
 * @param {{ approved: boolean, ts: number } | null} lastVerdict The last
 *     task-result verdict.
 * @param {{ refusedApprove: boolean | null, ts: number } | null} lastEnsemble
 *     The last ensemble row.
 * @param {{ result: string, ts: number } | null} lastGate The last
 *     gate-state flip.
 * @returns {string} The wait-state text.
 */
function waitStateFrom(lastDispatchTs, lastVerdict, lastEnsemble, lastGate) {
  if (
    lastVerdict?.approved &&
    lastVerdict.ts > lastDispatchTs &&
    lastEnsemble?.refusedApprove !== true
  ) {
    return "plan approved — awaiting executor dispatch"
  }
  if (lastEnsemble !== null) {
    if (lastEnsemble.refusedApprove === true) return "reviewer ensemble pending (refusal recorded)"
    const creditedAfter = lastVerdict !== null && lastVerdict.ts > lastEnsemble.ts
    if (!creditedAfter && lastEnsemble.refusedApprove !== false) {
      return "reviewer ensemble pending"
    }
  }
  if (lastGate?.result === "FAIL") return "test gate failing — awaiting executor marker retry"
  if (lastGate?.result === "PASS") {
    const afterGate =
      lastDispatchTs > lastGate.ts ||
      (lastVerdict !== null && lastVerdict.ts > lastGate.ts) ||
      (lastEnsemble !== null && lastEnsemble.ts > lastGate.ts)
    if (!afterGate) return "gate green — task complete or awaiting next prompt"
  }
  return "idle / no recent pipeline activity"
}

/**
 * Collects the child session IDs of one parent from `child-edge` rows. A
 * child-keyed row carries the child session ID, so a session-tree read must
 * walk the child's rows too. IDs failing the host session-ID shape are
 * dropped (a hostile journal row mints no tree member).
 * @param {Record<string, unknown>[]} entries Parsed journal entries.
 * @param {string} sessionID The parent session ID.
 * @returns {Set<string>} The valid child IDs whose parent is the session.
 */
export function childIDsOf(entries, sessionID) {
  const children = new Set()
  for (const e of entries) {
    if (
      e.type === "child-edge" &&
      e.parent === sessionID &&
      typeof e.sessionID === "string" &&
      REPLAY_SESSION_RE.test(e.sessionID)
    ) {
      children.add(e.sessionID)
    }
  }
  return children
}

/**
 * Picks the session of the most recently journaled row (the database
 * counterpart of the file readers' newest-sink-by-mtime pick: the newest row
 * belongs to the session that was written last). Rows without a shape-valid
 * sessionID are skipped.
 * @param {Record<string, unknown>[]} entries Parsed journal entries, oldest-first.
 * @returns {string} The newest session ID, or "" when none is recorded.
 */
export function newestSessionIDOf(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const sid = entries[i].sessionID
    if (typeof sid === "string" && REPLAY_SESSION_RE.test(sid)) return sid
  }
  return ""
}

/**
 * Renders a duration in seconds as compact relative age text ("just now",
 * "45s ago", "2m ago", "3h ago", "5d ago").
 * @param {number} seconds The age in seconds (negative clamps to zero).
 * @returns {string} The relative age text.
 */
export function relativeAgeOf(seconds) {
  const s = Math.max(0, Math.floor(seconds))
  if (s < 10) return "just now"
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

/**
 * Truncates a session ID for a table cell (JSON keeps the full ID).
 * @param {string} id The raw session ID.
 * @returns {string} The display ID.
 */
export function fmtSession(id) {
  return id.length > 12 ? `${id.slice(0, 9)}…` : id
}

/** Counts waiver applications recorded for the plan and reviewer gates. */
export function countGateWaivers(entries) {
  // The gate dimension of waiverBreakdown is this fold's single source; the
  // null shape (no plan or reviewer waiver) is status's "no waivers" signal.
  const { byGate } = waiverBreakdown(entries)
  return byGate.plan || byGate.reviewer ? byGate : null
}

/** Counts distinct blocked events by their structured reason code. */
export function countBlockedReasons(entries) {
  const counts = new Map()
  for (const entry of entries) {
    if (entry?.type !== "blocked") continue
    if (typeof entry.sessionID !== "string" || !REPLAY_SESSION_RE.test(entry.sessionID)) continue
    const reason =
      typeof entry.reason === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(entry.reason)
        ? entry.reason
        : "unspecified"
    counts.set(reason, (counts.get(reason) ?? 0) + 1)
  }
  return [...counts].sort(
    ([left, leftCount], [right, rightCount]) => rightCount - leftCount || left.localeCompare(right),
  )
}

/** Counts marker near misses by UTC day without carrying marker text into the report. */
export function countMarkerNearMisses(entries) {
  const byDay = new Map()
  let total = 0
  for (const entry of entries) {
    if (entry?.type !== "marker" || entry.event !== "near-miss") continue
    const time = typeof entry.ts === "string" ? Date.parse(entry.ts) : NaN
    if (!Number.isFinite(time)) continue
    const day = new Date(time).toISOString().split("T")[0]
    byDay.set(day, (byDay.get(day) ?? 0) + 1)
    total++
  }
  return { total, byDay: Object.fromEntries([...byDay].sort()) }
}

/**
 * Upper bound on a worktree fingerprint string folded from a `gate`/`plan`
 * row's `fp` field (mirrors the plan-name bound in src/state/ledger.ts): an
 * over-length or non-string `fp` degrades to the `"(none)"` bucket.
 */
const MAX_WAIVER_FP_LEN = 128

/**
 * Folds waiver rows into per-gate and per-worktree breakdowns. The gate
 * dimension is the fold {@link countGateWaivers} derives its counts from
 * (plan/gate WAIVED rows
 * with a shape-valid sessionID); the worktree dimension keys on the row's
 * `fp` field (the task fingerprint = worktree/branch identity the ledger
 * stamps on gate rows). Rows without a usable `fp` (including journals whose
 * gate rows predate the field) group under `"(none)"`, the designed
 * degradation.
 * @param {Record<string, unknown>[]} entries Parsed journal entries, oldest-first.
 * @returns {{ byGate: { plan: number, reviewer: number }, byWorktree: Record<string, number>, total: number }}
 *     The waiver breakdown (byGate counts are always present; byWorktree is
 *     empty when no waiver row carries a usable `fp`).
 */
export function waiverBreakdown(entries) {
  const byGate = { plan: 0, reviewer: 0 }
  const byWorktree = new Map()
  let total = 0
  for (const entry of entries) {
    if (entry?.result !== "WAIVED") continue
    if (typeof entry.sessionID !== "string" || !REPLAY_SESSION_RE.test(entry.sessionID)) continue
    if (entry.type === "plan") byGate.plan++
    else if (entry.type === "gate") byGate.reviewer++
    else continue
    total++
    const fp =
      typeof entry.fp === "string" && entry.fp.length >= 1 && entry.fp.length <= MAX_WAIVER_FP_LEN
        ? entry.fp
        : "(none)"
    byWorktree.set(fp, (byWorktree.get(fp) ?? 0) + 1)
  }
  return { byGate, byWorktree: Object.fromEntries([...byWorktree].sort()), total }
}

/** The token-count fields a `token-usage` row carries (cost sits beside them). */
export const TOKEN_FIELDS = ["input", "output", "reasoning", "cacheRead", "cacheWrite"]

/**
 * Coerces a raw token/cost field to a number: a missing, non-numeric, or
 * non-finite value is 0 (a malformed row renders zeros, it is not dropped).
 * @param {unknown} v The raw field value.
 * @returns {number} The numeric value, or 0.
 */
export function numOr0(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : 0
}

/**
 * Fresh zeroed token totals (the five token counts plus host-computed cost).
 * @returns {Record<string, number>} The zeroed totals.
 */
export function zeroTokenTotals() {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }
}

/**
 * Adds one `token-usage` row's tokens and cost into a totals accumulator.
 * @param {Record<string, number>} into The accumulator to add into.
 * @param {Record<string, unknown>} e The parsed `token-usage` row.
 * @returns {Record<string, number>} The accumulator.
 */
export function addTokenRow(into, e) {
  const tokens = e.tokens && typeof e.tokens === "object" ? e.tokens : {}
  for (const k of TOKEN_FIELDS) into[k] += numOr0(tokens[k])
  into.cost += numOr0(e.cost)
  return into
}

/**
 * Filters parsed entries to `token-usage` rows.
 * @param {Record<string, unknown>[]} entries Parsed journal entries.
 * @returns {Record<string, unknown>[]} The token-usage rows.
 */
export function tokenRowsOf(entries) {
  return entries.filter((e) => e !== null && e.type === "token-usage")
}

/**
 * Folds token-usage rows per source session: each session keeps its
 * per-message sum and its session-rollup sum separately, so the caller can
 * prefer the rollup (a per-message session also flushes a rollup at
 * `session.idle`; counting both would double-count). The last seen
 * `parentID` wins (it is constant per session).
 * @param {Record<string, unknown>[]} rows Parsed token-usage rows.
 * @returns {Map<string, { rollup: Record<string, number>, perMessage: Record<string, number>, hasRollup: boolean, parentID: string }>}
 *     sessionID → per-source totals and parent.
 */
export function sessionTokensOf(rows) {
  const acc = new Map()
  for (const e of rows) {
    const sid = typeof e.sessionID === "string" && e.sessionID ? e.sessionID : ""
    if (sid === "") continue
    let a = acc.get(sid)
    if (!a) {
      a = {
        rollup: zeroTokenTotals(),
        perMessage: zeroTokenTotals(),
        hasRollup: false,
        parentID: "",
      }
      acc.set(sid, a)
    }
    if (typeof e.parentID === "string" && e.parentID) a.parentID = e.parentID
    if (e.event === "session-rollup") {
      a.hasRollup = true
      addTokenRow(a.rollup, e)
    } else {
      addTokenRow(a.perMessage, e)
    }
  }
  return acc
}

/**
 * Groups per-session token totals by task root: each session counts once,
 * from its rollup when it flushed one, else from its per-message rows; a
 * session without a `parentID` groups under its own sessionID. Also folds
 * the grand total.
 * @param {Map<string, { rollup: Record<string, number>, perMessage: Record<string, number>, hasRollup: boolean, parentID: string }>} sessionAcc
 *     sessionID → per-source totals and parent (from sessionTokensOf).
 * @returns {{ byParent: Map<string, Record<string, number>>, total: Record<string, number> }}
 *     parentID → `{ sessions, ...totals }`, plus the grand total.
 */
export function groupByParent(sessionAcc) {
  const byParent = new Map()
  const total = zeroTokenTotals()
  for (const [sid, a] of sessionAcc) {
    const parent = a.parentID !== "" ? a.parentID : sid
    let entry = byParent.get(parent)
    if (!entry) {
      entry = { sessions: 0, ...zeroTokenTotals() }
      byParent.set(parent, entry)
    }
    const totals = a.hasRollup ? a.rollup : a.perMessage
    entry.sessions++
    for (const k of [...TOKEN_FIELDS, "cost"]) {
      entry[k] += totals[k]
      total[k] += totals[k]
    }
  }
  return { byParent, total }
}

/**
 * Collects the pipeline-stage agent per session from `child-edge` rows (last
 * row wins, same as the `parentID` handling in `sessionTokensOf`). Sessions
 * with no child-edge row attribute to `"parent"` at the fold site; stage
 * attribution is best-effort (a child-edge row evicted from the journal
 * window degrades to `"parent"`).
 * @param {Record<string, unknown>[]} entries Parsed journal entries, oldest-first.
 * @returns {Map<string, string>} sessionID → agent name.
 */
export function agentBySessionOf(entries) {
  const agents = new Map()
  for (const e of entries) {
    if (e === null || e.type !== "child-edge") continue
    if (typeof e.sessionID === "string" && e.sessionID && typeof e.agent === "string" && e.agent) {
      agents.set(e.sessionID, e.agent)
    }
  }
  return agents
}

/**
 * Builds the `tokenUsage` JSON block from parsed token-usage rows.
 * @param {Record<string, unknown>[]} rows Parsed token-usage rows.
 * @param {Map<string, string>} agentBySession sessionID → stage agent (from
 *     agentBySessionOf; sessions absent from the map group under "parent").
 * @returns {{ byParent: Record<string, Record<string, number>>, byStage: Record<string, Record<string, number>>, total: Record<string, number> }}
 *     The rollup block (byParent keyed by parentID, byStage keyed by agent).
 */
export function buildTokenUsage(rows, agentBySession = new Map()) {
  const sessionAcc = sessionTokensOf(rows)
  const { byParent, total } = groupByParent(sessionAcc)
  const byStage = new Map()
  for (const [sid, a] of sessionAcc) {
    const stage = agentBySession.get(sid) ?? "parent"
    let entry = byStage.get(stage)
    if (!entry) {
      entry = { sessions: 0, ...zeroTokenTotals() }
      byStage.set(stage, entry)
    }
    const totals = a.hasRollup ? a.rollup : a.perMessage
    entry.sessions++
    for (const k of [...TOKEN_FIELDS, "cost"]) entry[k] += totals[k]
  }
  return {
    byParent: Object.fromEntries(byParent),
    byStage: Object.fromEntries(byStage),
    total,
  }
}

/**
 * Whether a parsed journal row belongs to the decision-ledger surface: the
 * `prov:*` human-decision rows plus the child-produced `gate`/`verdict`
 * credit rows (which carry the optional producer-identity fields).
 * @param {Record<string, unknown> | null} e The parsed row.
 * @returns {boolean} True when the row renders on the ledger surfaces.
 */
function isLedgerRow(e) {
  if (e === null || typeof e.type !== "string") return false
  return e.type.startsWith("prov:") || e.type === "gate" || e.type === "verdict"
}

/**
 * Filters parsed entries to ledger rows (`prov:*` plus `gate`/`verdict`),
 * ts-orders them (missing or unparseable sorts oldest), and keeps the tail
 * bound.
 * @param {Record<string, unknown>[]} entries Parsed journal entries.
 * @param {number} tailLines The tail bound in ledger rows.
 * @returns {Record<string, unknown>[]} The ledger entries, oldest-first.
 */
export function provEntriesOf(entries, tailLines) {
  return tsSorted(entries.filter((e) => isLedgerRow(e))).slice(-tailLines)
}

/**
 * Returns whether any of the journal rows evicted by a tail bound carried
 * gate-pass or task-result verdict approval state. Parity counterpart of
 * `skippedRowCarriesApproval` in `src/state/ledger.ts` (the CLI surfaces mirror
 * the ledger's predicate by the documented parity-duplication precedent);
 * the verdict marker check mirrors the aggregate's `includes("APPROVE")`
 * fold rather than the ledger's full marker regex.
 * @param {Record<string, unknown>[]} skipped The rows dropped by a tail bound, oldest-first.
 * @returns {boolean} True when any skipped row carried approval state.
 */
export function skippedCarriesApproval(skipped) {
  return skipped.some((e) => {
    if (!e) return false
    if (e.type === "gate") {
      return e.result === "PASS" && !(e.verified === false && e.mode !== "flag")
    }
    if (e.type === "verdict" && e.source === "task-result") {
      return typeof e.marker === "string" && e.marker.includes("APPROVE")
    }
    return false
  })
}
