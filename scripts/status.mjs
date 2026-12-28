#!/usr/bin/env node
// Read-only report of turnstile gate/plan state over the journal database.
//
// This is the `turnstile status` surface: it reports, per parent
// session, what the journal says a task currently is — it never touches the
// host, and its only write is `--check-updates`' 24h cache file. It is
// deliberately a plain ESM script outside the 100%
// coverage gate (bin/ and scripts/ never are), and it is exercised by
// tests/cli/status.test.ts via spawn rather than imported.
//
// Journal source: the SQLite journal database under the resolved turnstile
// home (scripts/db.mjs), read as the per-family replay tail across every
// harness value (replay parity with src/state/ledger.ts). Home resolution
// precedence (mirrors config.ts's env → file → default):
//   TURNSTILE_HOME  →  TURNSTILE_CONFIG's home  →  ~ default
//
//   opencode-turnstile status            Human-readable table.
//   opencode-turnstile status --json     Machine-readable JSON.
//   opencode-turnstile status --help     This usage. Unknown flags exit 2.
//
// `--check-updates` (opt-in) checks npm for a newer turnstile: the installed
// version comes from the script's own package.json; the registry lookup is
// cached at `<home>/opencode/update-check.json` for 24h so repeated runs stay
// network-free, and failures are never cached. Status also reports the
// loaded plugin version (the newest `setup` row) against the installed one.

import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
// Shared folds (waivers, blocked reasons, near misses, token rollups) and
// the journal-database open (DRY; stats.mjs shares them).
import {
  dbPathFor,
  openScriptsDatabase,
  readTailEntries,
  searchMode,
  unopenableDatabaseMessage,
} from "./db.mjs"
import { SCOPE_REKEY_NOTICE, SCOPE_REKEY_NOTICE_KEY } from "../src/journal/schema-upgrade.mjs"
import {
  resolveConfig,
  countGateWaivers,
  countBlockedReasons,
  countMarkerNearMisses,
  tokenRowsOf,
  agentBySessionOf,
  buildTokenUsage,
  fmtSession,
} from "./journal-fold.mjs"
import { emitJson, emitJsonError, runWithRuntimeGuard } from "./envelope.mjs"
import { projectScope } from "../src/journal/project-scope.mjs"

const USAGE = `Usage: opencode-turnstile status [--json] [--check-updates]

Reports turnstile gate and plan state per parent session, read from the
journal database. Read-only: no journal rows are written. The journal
reflects the last
prompt-cycle; in-memory state can be fresher. The report also compares the
loaded plugin version (the newest setup row) against the installed one.

Options:
  --json            Print machine-readable JSON instead of the table
                    (the document carries a config block: the resolved
                    config's layer breakdown and the stale-file notice,
                    rendered by spawning the shared config engine)
  --check-updates   Check npm for a newer turnstile (network, cached 24h)
  --help            Show this help`

/**
 * Suspension-config defaults. These mirror the runtime config defaults in
 * src/config/config.ts (this standalone script cannot import TS source — same
 * precedent as DEFAULT_REPLAY_TAIL_LINES); a configured value in the config
 * file overrides each one.
 */
const DEFAULT_SUSPEND_MARKER = "TURNSTILE OFF:"
const DEFAULT_RESUME_MARKER = "TURNSTILE ON:"
const DEFAULT_ALLOW_SUSPEND = true

/** Age (ms) a cached update-check result stays fresh (24h). */
const UPDATE_CACHE_TTL_MS = 24 * 60 * 60 * 1000

/** Default npm registry URL for the latest-turnstile lookup (tests override via TURNSTILE_UPDATE_URL). */
const DEFAULT_UPDATE_URL = "https://registry.npmjs.org/opencode-turnstile/latest"

/**
 * Local semver subset for the update comparison (standalone-script copy; see
 * the REPLAY_SESSION_RE precedent — this script cannot import TS source).
 * @param {string} s Version string to parse.
 * @returns {{ major: number, minor: number, patch: number } | null} Parsed
 *     core fields, or null when not a strict `major.minor.patch`.
 */
function parseSemverJs(s) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(s ?? ""))
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) } : null
}

/**
 * Numeric three-field compare of two already-parsed semver cores.
 * @param {{ major: number, minor: number, patch: number }} a Left side.
 * @param {{ major: number, minor: number, patch: number }} b Right side.
 * @returns {number} Negative / zero / positive as a <, ==, > b.
 */
function compareCores(a, b) {
  for (const k of ["major", "minor", "patch"]) {
    if (a[k] !== b[k]) return a[k] - b[k]
  }
  return 0
}

/**
 * Reads the installed turnstile version from the script's own package.json.
 * @returns {string | null} The version, or null when unreadable.
 */
function installedVersion() {
  try {
    const pkgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json")
    return JSON.parse(fs.readFileSync(pkgPath, "utf8")).version ?? null
  } catch {
    return null
  }
}

/**
 * Reads the cached update-check result, tolerating missing/malformed files.
 * @param {string} cacheDir The directory holding the cache file.
 * @returns {{ fetchedAt: number, latest: string } | null} The cache, or null.
 */
function readUpdateCache(cacheDir) {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(cacheDir, "update-check.json"), "utf8"))
    return typeof c.fetchedAt === "number" && typeof c.latest === "string"
      ? { fetchedAt: c.fetchedAt, latest: c.latest }
      : null
  } catch {
    return null
  }
}

/**
 * Fetches the latest published turnstile version (fail-open: any network or
 * shape failure returns null and nothing is cached).
 * @param {NodeJS.ProcessEnv} env Environment; TURNSTILE_UPDATE_URL overrides
 *     the registry endpoint (tests stub it with a local server).
 * @returns {Promise<string | null>} The latest version string, or null.
 */
async function fetchLatest(env) {
  try {
    const res = await fetch(env.TURNSTILE_UPDATE_URL || DEFAULT_UPDATE_URL)
    if (!res.ok) return null
    const json = await res.json()
    return typeof json.version === "string" ? json.version : null
  } catch {
    return null
  }
}

/**
 * Runs the opt-in update check: a fresh cache short-circuits the network;
 * otherwise the registry is fetched and a success rewrites the cache
 * (failures are never cached).
 * @param {NodeJS.ProcessEnv} env Environment for the registry URL.
 * @param {string} cacheDir The directory holding the cache file.
 * @returns {Promise<{ checked: boolean, latest?: string, error?: string }>}
 *     The update-check result block for the status output.
 */
async function resolveUpdateCheck(env, cacheDir) {
  const cached = readUpdateCache(cacheDir)
  const fresh = cached && Date.now() - cached.fetchedAt < UPDATE_CACHE_TTL_MS
  const latest = fresh ? cached.latest : await fetchLatest(env)
  if (!fresh && !latest) {
    return { checked: true, error: "update check failed (network or response shape)" }
  }
  if (!fresh && latest) {
    try {
      fs.writeFileSync(
        path.join(cacheDir, "update-check.json"),
        JSON.stringify({ fetchedAt: Date.now(), latest }),
      )
    } catch {
      // an unwritable cache is inert — the check still reports this run
    }
  }
  return { checked: true, latest }
}

/**
 * Host session-ID alphabet, length-capped. Mirrors the canonical constant in
 * src/state/ledger.ts (this standalone script cannot import TS source): a session
 * whose ID fails the shape is not a session — replay parity, so a hostile
 * journal line mints no status row.
 */
const REPLAY_SESSION_RE = /^[A-Za-z0-9._-]{1,64}$/

/**
 * Upper bound on a journaled VERDICT marker string. Mirrors the canonical
 * bound in src/state/ledger.ts: an oversized marker is treated like an absent one
 * (the existing empty-marker handling), never as a live verdict.
 */
const MAX_REPLAY_MARKER_LEN = 512

/**
 * Upper bound on a journaled observe-mode counter. Mirrors the canonical
 * bound in src/state/ledger.ts (this standalone script cannot import TS source): a
 * real period stays far below it, so anything larger — or non-integer — is
 * hostile padding, not a count, and the line folds nothing.
 */
const MAX_REPLAY_OBSERVE_COUNT = 1_000_000

/**
 * Upper bound on a journaled plan file name, and its path-free alphabet.
 * Mirrors the canonical bound/alphabet in src/state/ledger.ts: an over-length,
 * path-carrying, or hostile name degrades to the unbound empty name (replay
 * parity — a bound plan identity that fails its shape is unbound).
 */
const MAX_REPLAY_NAME_LEN = 128
const PLAN_NAME_RE = /^[A-Za-z0-9._-]+$/

/**
 * Sanitizes a raw journaled plan name for the task-scope fold (standalone
 * copy of ledger.ts's sanitizePlanName).
 * @param {unknown} plan The raw `plan` field of a journal line.
 * @returns {string} The sanitized name, or "" when unbound/malformed.
 */
function planNameOf(plan) {
  return typeof plan === "string" && plan.length >= 1 && plan.length <= MAX_REPLAY_NAME_LEN
    ? PLAN_NAME_RE.test(plan)
      ? plan
      : ""
    : ""
}

/**
 * Resolves the update-check cache directory: the OpenCode family root under
 * the turnstile home (the cache file's historical location, kept so an
 * existing cache survives the journal's move into the database).
 * @param {string} home The turnstile home.
 * @returns {string} The cache directory.
 */
function updateCacheDir(home) {
  return path.join(home, "opencode")
}

/**
 * Resolves the config file path the config layer uses (env override → home
 * default). The default resolves under the environment's absolute `HOME`
 * (the OS home otherwise), the same env-derived rule the loader and migrate
 * discovery follow.
 * @param {NodeJS.ProcessEnv} env The process environment.
 * @returns {string} Absolute path to the turnstile config file.
 */
function resolveConfigPath(env) {
  const home = typeof env.HOME === "string" && path.isAbsolute(env.HOME) ? env.HOME : os.homedir()
  return env.TURNSTILE_CONFIG ?? path.join(home, ".config", "opencode", "turnstile.json")
}

/**
 * Reads and parses the config file the config layer uses, silently tolerating
 * a missing or malformed file (fail-open). Returns `null` when nothing usable
 * is present.
 * @param {NodeJS.ProcessEnv} env The process environment.
 * @returns {Record<string, unknown> | null} The parsed config object, or null.
 */
function loadConfigFile(env) {
  const configPath = resolveConfigPath(env)
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"))
    return cfg && typeof cfg === "object" && !Array.isArray(cfg) ? cfg : null
  } catch {
    return null // missing/unreadable/malformed config: fall through to the default.
  }
}

/**
 * Validates a configured `observeSessions` period. Only an integer ≥ 0 is
 * accepted; anything else falls back to 0 (observe mode off) so the observe
 * header line degrades to the in-period rendering rather than misphasing or
 * crashing (mirrors the runtime config's junk rejection — except this script
 * journals nothing, so the fallback is silent).
 * @param {unknown} value The raw `observeSessions` from the config file.
 * @returns {number} The validated period.
 */
function resolveObserveSessions(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0
}

/**
 * Resolves the suspension block for the `--json` document: the resolved
 * `allowSuspend` kill-switch, the suspend/resume markers, the config path
 * consulted, and whether that file was present. Values come from the config
 * file (env → file → default precedence via `loadConfigFile`); a non-empty
 * string marker or a strictly-`false` `allowSuspend` overrides the defaults —
 * junk values fall back silently (fail-open, same as the tail bound).
 * @param {NodeJS.ProcessEnv} env The process environment.
 * @returns {{ allowSuspend: boolean, suspendMarker: string, resumeMarker: string, configPath: string, configFilePresent: boolean }} The suspension block.
 */
function resolveSuspension(env) {
  const configPath = resolveConfigPath(env)
  const config = loadConfigFile(env)
  const marker = (v, dflt) => (typeof v === "string" && v ? v : dflt)
  return {
    allowSuspend: config?.allowSuspend === false ? false : DEFAULT_ALLOW_SUSPEND,
    suspendMarker: marker(config?.suspendMarker, DEFAULT_SUSPEND_MARKER),
    resumeMarker: marker(config?.resumeMarker, DEFAULT_RESUME_MARKER),
    configPath,
    configFilePresent: fs.existsSync(configPath),
  }
}

/**
 * Resolves the `--json` document's `config` block: the resolved config's
 * layer breakdown and stale-file notice, rendered by spawning the same TS
 * engine entry `config show` uses (`scripts/config-main.ts` via
 * `node --experimental-strip-types`; this script never imports
 * `node:sqlite` itself). A spawn failure or unparseable output resolves the
 * block to `null` (fail-open; the rest of the report is unaffected).
 * @param {NodeJS.ProcessEnv} env The process environment (forwarded so the
 *     engine resolves the same home and config file).
 * @returns {Record<string, unknown> | null} The config block, or null.
 */
function resolveConfigBlock(env) {
  const engineEntry = path.join(path.dirname(fileURLToPath(import.meta.url)), "config-main.ts")
  const res = spawnSync(
    process.execPath,
    ["--experimental-strip-types", engineEntry, "show", "--json"],
    { encoding: "utf8", env },
  )
  if (res.error !== undefined || (res.status ?? 1) !== 0) return null
  try {
    return JSON.parse(res.stdout)
  } catch {
    return null
  }
}

/**
 * Resolves the replay tail bound and observe period the status surface uses.
 * The home resolves through the shared chain (journal-fold.mjs's
 * `resolveConfig`: env-only, `TURNSTILE_HOME` then the deprecated
 * `TURNSTILE_METRICS_DIR` then the default, the runtime's rule); the config
 * file is re-read here for the observe period (fail-open, same as the tail
 * bound).
 * @param {NodeJS.ProcessEnv} env The process environment.
 * @returns {{ home: string, tailLines: number, observeSessions: number }}
 *     The resolved values.
 */
function resolveStatusConfig(env) {
  const shared = resolveConfig(env, null)
  const config = loadConfigFile(env)
  return {
    home: shared.home,
    tailLines: shared.tailLines,
    observeSessions: resolveObserveSessions(config?.observeSessions),
  }
}

/**
 * Accumulator for one parent session, seeded to the empty status state.
 * @returns {Record<string, unknown>} Fresh session accumulator.
 */
function freshSession() {
  return {
    lastGateResult: null,
    hasGatePass: false,
    lastPlanResult: null,
    hasPlanVerdict: false,
    planApproval: { effective: null, verdict: null, source: null, promptApproval: false },
    lastGate: { marker: "", ts: "" },
    lastVerdict: { marker: "", ts: "" },
    waivers: [],
    dispatches: 0,
    blocks: 0,
    maintenance: 0,
    permissionAsks: 0,
    permissionDecisions: { once: 0, always: 0, reject: 0 },
    stickyRelease: null,
    activePlan: "",
    taskComplete: false,
    suspended: false,
    suppressedMarkers: 0,
  }
}

/**
 * Validates the two running totals an `observe` or `would-block` line
 * carries. Both must be integers within the replay counter bound (a real
 * period stays far below it; anything larger or non-integer is hostile
 * padding, not a count) — the all-or-nothing shape src/state/ledger.ts's replay
 * validation uses, deliberately parallel because this standalone script
 * cannot import TS source. A line whose counters fail folds nothing (status
 * is observation-only, so a dropped line is silent here rather than
 * journaled).
 * @param {Record<string, unknown>} entry The parsed `observe`/`would-block` line.
 * @returns {{ observed: number, wouldBlocks: number } | null} The validated
 *     totals, or null when either fails its shape.
 */
function observeCountsOf(entry) {
  const { observed, wouldBlocks } = entry
  if (!Number.isInteger(observed) || observed < 0 || observed > MAX_REPLAY_OBSERVE_COUNT) {
    return null
  }
  if (!Number.isInteger(wouldBlocks) || wouldBlocks < 0 || wouldBlocks > MAX_REPLAY_OBSERVE_COUNT) {
    return null
  }
  return { observed, wouldBlocks }
}

/**
 * Counts suppressed marker-attempt rows per session: a `type:"suppressed"`
 * row with `kind:"gate"` or `kind:"verdict"` is a rejected-channel marker
 * attempt (an unauthorized emitter or channel tried to mint state); a
 * `kind:"replay"` row is a replay drop, not an injection attempt, and is
 * excluded. Any other type folds nothing.
 * @param {Record<string, unknown>[]} entries Parsed journal entries.
 * @returns {{ bySession: Map<string, number>, total: number }} sessionID →
 *     attempt count, plus the global total.
 */
function suppressedMarkerCounts(entries) {
  const bySession = new Map()
  let total = 0
  for (const e of entries) {
    if (e === null || e.type !== "suppressed") continue
    if (e.kind !== "gate" && e.kind !== "verdict") continue
    const sid = typeof e.sessionID === "string" ? e.sessionID : ""
    if (sid === "" || !REPLAY_SESSION_RE.test(sid)) continue
    bySession.set(sid, (bySession.get(sid) ?? 0) + 1)
    total++
  }
  return { bySession, total }
}

/**
 * Aggregates the journal lines into per-session status. Replays the same
 * gate/plan last-wins rules as ledger.ts's replayGatePasses: a trailing
 * `GATE: FAIL` keeps the gate red, a `verified:false` PASS never
 * flips, and a `type:plan` APPROVE restores plan approval. Malformed lines are
 * skipped, and lines whose sessionID fails the replay session-ID shape check
 * are skipped before any fold, for parity with replayGatePasses (status is
 * observation-only, so a dropped line is silent here rather than journaled).
 * Verdict markers over the replay marker bound degrade to "" (they then flow
 * into the empty-marker BLOCK fallback below). Parent-keyed.
 *
 * Maintenance lines (`type:"maintenance"`) count admitted dispatches
 * (`capped` falsy) into the MNT column; a `capped:true` attempt row folds
 * nothing (its block is already counted by the guard's `blocked` entry).
 *
 * Suspension lines (`type:"suspended"`) fold last-wins like ledger.ts's
 * foldSuspended: `action:"off"` marks the session suspended, `action:"on"`
 * clears it, an `event:"would-block"` audit entry folds inert, and an unknown
 * action folds nothing (a hostile action must not toggle the flag).
 *
 * Observe-mode lines fold in parallel with the ledger replay: last-wins on
 * the two running totals (every line carries both, so the last stamped line
 * restores the whole period), a `kind:"summary"` marker folds inert (its only
 * replay role is the one-shot summary probe, never the totals), and a line
 * whose counters fail validation folds nothing. `observe.seen` marks that the
 * journal holds observe-mode entries at all — the report's observe header
 * line renders only then, so journals without them stay byte-identical.
 * @param {string[]} lines Journal lines, oldest-first.
 *
 * Suppressed marker-attempt rows (`type:"suppressed"` with `kind:"gate"` or
 * `"verdict"`) count per session into `suppressedMarkers` via
 * {@link suppressedMarkerCounts}; they mutate no state and stay outside the
 * replay-parity fold (replay-inert by design).
 * @returns {{ sessions: Map<string, Record<string, unknown>>, observe: { seen: number, observed: number, wouldBlocks: number }, rekeys: Array<{ ts: string, plan: string }>, suppressedTotal: number, markerNearMisses: { total: number, byDay: Record<string, number> }, blockedReasons: Array<[string, number]>, waiverCounts: { plan: number, reviewer: number } | null }}
 *     sessionID → accumulator, plus the folded observe-mode state, the
 *     `plan-rekey` rows (the durable-store scheme-migration audit), and the
 *     global suppressed marker-attempt total.
 */
function aggregate(entries) {
  const sessions = new Map()
  const observe = { seen: 0, observed: 0, wouldBlocks: 0 }
  const rekeys = []
  const telemetryEntries = entries
  const suppressed = suppressedMarkerCounts(telemetryEntries)
  const markerNearMisses = countMarkerNearMisses(telemetryEntries)
  const blockedReasons = countBlockedReasons(telemetryEntries)
  const forSession = (id) => {
    let a = sessions.get(id)
    if (!a) {
      a = freshSession()
      sessions.set(id, a)
    }
    return a
  }

  for (const e of telemetryEntries) {
    if (!e) continue
    const sid = e.sessionID
    if (typeof sid !== "string" || !REPLAY_SESSION_RE.test(sid)) continue
    const a = forSession(sid)
    const type = e.type
    const result = e.result

    if (type === "gate") {
      // Gate flags restored exactly like replayGatePasses: last flipping result
      // wins; an unverified PASS neither flips here nor at runtime.
      if (result === "PASS" || result === "FAIL") {
        const flips = !(result === "PASS" && e.verified === false && e.mode !== "flag")
        if (flips) {
          a.lastGateResult = result
          a.hasGatePass = result === "PASS"
        }
      }
      if (result === "WAIVED") {
        a.waivers.push({
          channel: typeof e.channel === "string" ? e.channel : "",
          waiver: typeof e.waiver === "string" ? e.waiver : "",
        })
      } else if (typeof e.marker === "string" && e.marker) {
        a.lastGate.marker = e.marker
        a.lastGate.ts = typeof e.ts === "string" ? e.ts : ""
      }
    } else if (type === "plan") {
      // Plan flags restored like replayGatePasses: last APPROVE/BLOCK wins.
      if (result === "APPROVE" || result === "BLOCK") {
        a.lastPlanResult = result
        a.hasPlanVerdict = result === "APPROVE"
        a.planApproval.effective = result
        a.planApproval.verdict = result
        a.planApproval.source = typeof e.source === "string" ? e.source : null
        // A `PLAN APPROVED:` in the user prompt is journaled as a type:plan
        // APPROVE (source "session-prompt"); replay restores it like any plan
        // APPROVE above, and the status display surfaces the human provenance.
        if (result === "APPROVE" && e.source === "session-prompt") {
          a.planApproval.promptApproval = true
        }
        // Task-scope fold, mirroring ledger.ts's applyPlanApprovalScope: a
        // binding APPROVE (a path-free plan name within the replay bound)
        // establishes the active task's plan; a DIFFERENT name — or a
        // re-approval after a completion — restarts the scope (sticky
        // release cleared, retire cleared). An unbound approval folds
        // nothing into the scope.
        if (result === "APPROVE") {
          const name = planNameOf(e.plan)
          if (name !== "" && (name !== a.activePlan || a.taskComplete)) {
            a.stickyRelease = null
            a.taskComplete = false
            a.activePlan = name
          }
        }
      } else if (result === "WAIVED") {
        a.waivers.push({ channel: typeof e.channel === "string" ? e.channel : "", waiver: "" })
      }
    } else if (type === "task-complete") {
      // Task-retire fold, mirroring ledger.ts's foldTaskComplete: the retire
      // clears the sticky release within the current scope and marks the
      // task complete (a later plan APPROVE restarts the scope).
      a.stickyRelease = null
      a.taskComplete = true
    } else if (type === "verdict") {
      // VERDICT: APPROVE/BLOCK observations (plan-reviewer verdict markers).
      const marker =
        typeof e.marker === "string" && e.marker.length <= MAX_REPLAY_MARKER_LEN ? e.marker : ""
      if (marker) {
        a.lastVerdict.marker = marker
        a.lastVerdict.ts = typeof e.ts === "string" ? e.ts : ""
      }
      if (marker.includes("APPROVE")) {
        a.planApproval.effective = "APPROVE"
        a.planApproval.verdict = "APPROVE"
      } else {
        a.planApproval.effective = "BLOCK"
        a.planApproval.verdict = "BLOCK"
      }
      a.planApproval.source = typeof e.source === "string" ? e.source : a.planApproval.source
    } else if (type === "suspended") {
      // Suspension fold (see the function doc): last-wins, mirroring
      // ledger.ts's foldSuspended — refused refusals, would-block audits,
      // and unknown actions fold nothing.
      if (e.event === "would-block" || e.refused === true) continue
      if (e.action === "off") a.suspended = true
      else if (e.action === "on") a.suspended = false
    } else if (type === "dispatch") {
      // A blocked attempt was never executed — its block is already counted by
      // the guard's `blocked` entry, so exclude the `blocked:true` stamp from
      // the dispatches counter (no double count).
      if (e.blocked !== true) a.dispatches++
    } else if (type === "maintenance") {
      // Maintenance dispatch fold: admitted maintenance dispatches count in
      // their own column (bookkeeping rides the lighter path, so it is not
      // an implementation dispatch); a `capped:true` attempt row is already
      // visible through the blocked entry the escalation journals.
      if (e.capped !== true) a.maintenance++
    } else if (type === "blocked") {
      a.blocks++
    } else if (type === "permission") {
      if (e.action === "ask") {
        a.permissionAsks++
      } else if (e.decision === "once" || e.decision === "always" || e.decision === "reject") {
        a.permissionDecisions[e.decision]++
      }
      // Sticky-decision fold, mirroring ledger.ts's foldStickyDecision:
      // only scope:"task" decision rows (standing `always` grants, waiver
      // captures) with a kind on the ledger's allowlist participate,
      // recording the release within the current task scope; ask rows
      // (`action`), audit rows (`event`), legacy scope-less rows, and
      // kinds outside plan/landing/hands-on/waiver fold nothing (a
      // malformed kind restores nothing at replay, so it must render as
      // no release here either).
      if (
        e.action === undefined &&
        e.event === undefined &&
        e.scope === "task" &&
        (e.kind === "plan" || e.kind === "landing" || e.kind === "hands-on" || e.kind === "waiver")
      ) {
        if (e.decision === "always" || e.decision === "waiver") {
          a.stickyRelease = e.decision === "waiver" ? "waiver" : (e.kind ?? "")
        } else if (e.decision === "once" || e.decision === "reject") {
          a.stickyRelease = null
        }
      }
    } else if (type === "observe" || type === "would-block") {
      // Observe-mode fold (see the function doc): the line is present no
      // matter which counter checks pass, so `seen` marks the header line;
      // then the summary marker folds inert and a counter-invalid line folds
      // nothing.
      observe.seen++
      if (type === "observe" && e.kind === "summary") continue
      const counts = observeCountsOf(e)
      if (counts === null) continue
      observe.observed = counts.observed
      observe.wouldBlocks = counts.wouldBlocks
    } else if (type === "plan-rekey") {
      // Durable-store scheme-migration audit row: collected for the report's
      // advisory line (observation-only — it folds no session state).
      rekeys.push({
        ts: typeof e.ts === "string" ? e.ts : "",
        plan: typeof e.plan === "string" ? e.plan : "",
      })
    }
  }

  // Suppressed marker attempts are display-only counts, folded after the
  // state replay so a session with only suppressed rows still surfaces.
  for (const [sid, n] of suppressed.bySession) forSession(sid).suppressedMarkers = n

  return {
    sessions,
    observe,
    rekeys,
    suppressedTotal: suppressed.total,
    markerNearMisses,
    blockedReasons,
    waiverCounts: countGateWaivers(telemetryEntries),
  }
}

/**
 * Computes the cache-hit rate for a token totals record:
 * cacheRead / (input + cacheRead), where `input` is the non-cached input
 * component. Returns null when there is no cache activity (`cacheRead` is
 * zero, which also covers a zero denominator): the segment is omitted
 * rather than printing a meaningless 0.0%.
 * @param {Record<string, number>} t The token totals record.
 * @returns {number|null} The rate in [0, 1], or null.
 */
function cacheHitRate(t) {
  return t.cacheRead > 0 ? t.cacheRead / (t.input + t.cacheRead) : null
}

/**
 * Adds the derived `cacheHitRate` to every record of a tokenUsage block
 * (byParent, byStage, total). The key is always present so the JSON shape
 * is stable; `null` marks a record without cache activity.
 * @param {{ byParent: Record<string, Record<string, number>>, byStage: Record<string, Record<string, number>>, total: Record<string, number> }} block
 *     The rollup block (from buildTokenUsage).
 * @returns {typeof block} A new block with `cacheHitRate` on each record.
 */
function withCacheHitRates(block) {
  const withRate = (t) => ({ ...t, cacheHitRate: cacheHitRate(t) })
  const byParent = Object.fromEntries(
    Object.entries(block.byParent).map(([k, t]) => [k, withRate(t)]),
  )
  const byStage = Object.fromEntries(
    Object.entries(block.byStage ?? {}).map(([k, t]) => [k, withRate(t)]),
  )
  return { byParent, byStage, total: withRate(block.total) }
}

/**
 * Renders the table-mode token rollup: one line per task root plus a total
 * line, token counts raw and cost with four decimals, then one `tokens by
 * stage` line per pipeline-stage agent (best-effort attribution via
 * `child-edge` rows; sessions without one group under `parent`). Lines with
 * a non-zero denominator carry a `cacheHit <pct>%` segment (one decimal;
 * `cacheRead / (input + cacheRead)`); lines without cache activity
 * (`cacheRead` zero, which covers a zero denominator) omit it.
 * @param {{ byParent: Record<string, Record<string, number>>, byStage: Record<string, Record<string, number>>, total: Record<string, number> }} tokenUsage
 *     The rollup block (from buildTokenUsage).
 * @returns {string} The rollup lines, newline-joined.
 */
function renderTokenLines(tokenUsage) {
  const fmt = (t) => {
    const rate = cacheHitRate(t)
    const hit = rate === null ? "" : ` cacheHit ${(rate * 100).toFixed(1)}%`
    return (
      `in ${t.input} out ${t.output} reason ${t.reasoning} cacheR ${t.cacheRead} ` +
      `cacheW ${t.cacheWrite}${hit}  $${t.cost.toFixed(4)}`
    )
  }
  const out = []
  for (const [parent, t] of Object.entries(tokenUsage.byParent)) {
    out.push(`tokens: ${fmtSession(parent)}  ${fmt(t)}`)
  }
  out.push(`tokens: total  ${fmt(tokenUsage.total)}`)
  for (const [stage, t] of Object.entries(tokenUsage.byStage ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    out.push(`tokens by stage: ${stage.padEnd(8)}  ${fmt(t)}`)
  }
  return out.join("\n")
}

/**
 * Renders the task-scope cell: the active task's plan name, suffixed ` done`
 * once the task retired (a GATE: PASS flip or a taskDoneMarker prompt), or
 * `·` while no plan is bound (the planless fingerprint fallback has no
 * journaled identity). Long names truncate for the cell; JSON keeps the
 * full name in `activePlan`.
 * @param {Record<string, unknown>} a The session accumulator.
 * @returns {string} The SCOPE cell text.
 */
function fmtScope(a) {
  if (a.activePlan === "") return "·"
  const name = a.activePlan.length > 14 ? `${a.activePlan.slice(0, 11)}…` : a.activePlan
  return a.taskComplete ? `${name} done` : name
}

/**
 * Renders the human-readable table. The REL column surfaces the folded
 * sticky-release state (the last-wins sticky decision row: `plan`,
 * `landing`, `hands-on`, `waiver`, or `·` when none). When the journal holds observe-mode
 * entries, the report gains one extra line right below the header line with
 * the folded phase and running period totals — journals without observe
 * entries render byte-identically to before (the observe argument carries
 * `seen: 0` and no line is emitted). When the journal holds `plan-rekey`
 * rows (the durable-store scheme migration), one advisory line naming the
 * re-keyed plans renders under the observe line — journals without them
 * render byte-identically to before (the rekeys argument is empty). When the
 * journal holds suppressed marker-attempt rows (`type:"suppressed"` with
 * `kind:"gate"`/`"verdict"`), one footer line with the global total renders
 * after the table: journals without them render byte-identically (the
 * suppressedTotal argument is 0).
 * @param {Map<string, Record<string, unknown>>} sessions Aggregated sessions.
 * @param {string} journalPath The journal file path for the header.
 * @param {{ seen: number, observed: number, wouldBlocks: number }} observe The folded observe-mode state.
 * @param {number} observeSessions The configured observe period (from the config file).
 * @param {Array<{ ts: string, plan: string }>} rekeys The folded `plan-rekey` rows.
 * @param {number} suppressedTotal The global suppressed marker-attempt total.
 * @returns {string} The table text.
 */
function renderTable(sessions, journalPath, observe, observeSessions, rekeys, suppressedTotal) {
  const rows = [...sessions.entries()].map(([id, a]) => ({
    session: fmtSession(id),
    gate: a.hasGatePass ? "PASS" : "red",
    plan: a.hasPlanVerdict ? "APPROVE" : (a.planApproval.effective ?? "·"),
    verdict: a.planApproval.effective ?? "·",
    wv: a.waivers.length,
    dis: a.dispatches,
    mnt: a.maintenance,
    bl: a.blocks,
    ask: a.permissionAsks,
    dec: a.permissionDecisions.once + a.permissionDecisions.always + a.permissionDecisions.reject,
    rel: a.stickyRelease === null ? "·" : String(a.stickyRelease),
    sus: a.suspended ? "OFF" : "·",
    scope: fmtScope(a),
  }))

  const headers = [
    "SESSION",
    "GATE",
    "PLAN",
    "VERDICT",
    "WV",
    "DIS",
    "MNT",
    "BLK",
    "PERM",
    "REL",
    "SUS",
    "SCOPE",
  ]
  const cells = [
    (r) => r.session,
    (r) => r.gate,
    (r) => r.plan,
    (r) => r.verdict,
    (r) => String(r.wv),
    (r) => String(r.dis),
    (r) => String(r.mnt),
    (r) => String(r.bl),
    (r) => `${r.ask}/${r.dec}`,
    (r) => r.rel,
    (r) => r.sus,
    (r) => r.scope,
  ]

  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => cells[i](r).length)))
  const line = (vals) =>
    vals
      .map((v, i) => v.padEnd(widths[i]))
      .join("  ")
      .replace(/\s+$/, "")

  const out = [`turnstile status — ${journalPath}`]
  if (observe.seen > 0) {
    // `enforce` once the folded total passes the configured period, `observe`
    // while the period is still running (a default-period journal holds no
    // observe entries, so this line never renders there).
    const phase = observe.observed > observeSessions ? "enforce" : "observe"
    out.push(
      `observe: ${phase} ${observe.observed}/${observeSessions} sessions, ${observe.wouldBlocks} would-blocks`,
    )
  }
  if (rekeys.length > 0) {
    // The durable-store scheme migration is observable: one advisory line
    // naming the re-keyed plans (capped, with a +N more suffix). First-seen
    // dedupe: two sessions re-keying the same legacy record journal two rows
    // for one plan, and the advisory names each plan once.
    const names = [...new Set(rekeys.map((r) => r.plan))]
    const shown = names.slice(0, 5).join(", ")
    const more = names.length > 5 ? ` +${names.length - 5} more` : ""
    out.push(
      `plan approvals re-keyed to the spec-region scheme (durable-key-scheme): ${shown}${more}`,
    )
  }
  if (rows.length === 0) {
    out.push("(no sessions recorded yet)")
  } else {
    out.push(line(headers))
    for (const r of rows) out.push(line(cells.map((c) => c(r))))
  }
  if (suppressedTotal > 0) {
    // Rejected-channel marker attempts are observable: one
    // footer line, only when the journal holds at least one, so
    // suppression-free journals render byte-identically to before.
    out.push(`suppressed marker attempts: ${suppressedTotal} (see the journal, type:"suppressed")`)
  }
  out.push("", "journal reflects the last prompt-cycle; in-memory state can be fresher.")
  return out.join("\n")
}

/**
 * Parses the status arguments. Recognizes --json, --help, and
 * --check-updates; anything else is an unknown flag and fails with exit
 * code 2.
 * @param {string[]} argv Arguments after the `status` subcommand.
 * @returns {{ json: boolean, help: boolean, checkUpdates: boolean }} Parsed flags.
 */
function parseArgs(argv) {
  const json = argv.includes("--json")
  const help = argv.includes("--help")
  const checkUpdates = argv.includes("--check-updates")
  for (const a of argv) {
    if (a === "--json" || a === "--help" || a === "--check-updates") continue
    throw new Error(`unknown argument "${a}"`)
  }
  return { json, help, checkUpdates }
}

/**
 * Builds the human-readable update line for the table output. Reports a newer
 * published turnstile when one exists, or a one-line failure note when the
 * check failed; anything else (installed is current or unparsable) renders
 * nothing — the default output without the flag stays byte-identical.
 * @param {{ checked: boolean, latest?: string, error?: string }} update The
 *     update-check result block.
 * @returns {string} The update line, or "" when there is nothing to report.
 */
function updateLineText(update) {
  if (update?.error) return `update: ${update.error}`
  const installed = parseSemverJs(installedVersion())
  const latest = parseSemverJs(update?.latest)
  if (!installed || !latest || compareCores(latest, installed) <= 0) return ""
  return `update: a newer turnstile (${update.latest}) is available — npm i opencode-turnstile@latest`
}

/**
 * Async wrapper producing the table-mode update line for the empty-journal
 * path (the check must run before the line can render).
 * @param {string} cacheDir The directory holding the cache file.
 * @returns {Promise<string>} The update line, or "".
 */
async function updateLine(cacheDir) {
  const update = await resolveUpdateCheck(process.env, cacheDir)
  return updateLineText(update)
}

/**
 * Detects a host CLI config that auto-answers permission asks. Reads
 * `~/.config/opencode/cli.json` (read-only, fail-open like every other read
 * here) and reports when `session.permissions` is `"autoaccept"` — with that
 * setting the human decision points turnstile's permission-ask gates rely on
 * are rubber-stamped (the landing gate's human release, the plan-gate
 * escalation, the ensemble's human release), degrading those gates to
 * delays. Missing or malformed config reports nothing.
 * @param {Record<string, string | undefined>} env The process environment.
 * @returns {string} The advisory line, or "" when nothing is detected.
 */
function autoacceptAdvisory(env) {
  const configPath =
    typeof env.TURNSTILE_CLI_CONFIG === "string" && env.TURNSTILE_CLI_CONFIG
      ? env.TURNSTILE_CLI_CONFIG
      : path.join(os.homedir(), ".config", "opencode", "cli.json")
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"))
    if (cfg?.session?.permissions !== "autoaccept") return ""
    return (
      `advisory: session.permissions is "autoaccept" in ${configPath} — permission asks are ` +
      `answered automatically, so the landing gate's human release, the plan-gate escalation, ` +
      `and the ensemble's human release are rubber-stamped; those gates degrade to delays`
    )
  } catch {
    return "" // missing/unreadable/malformed host config: nothing to report.
  }
}

/**
 * Finds the newest usable setup heartbeat row in the journal lines. Lines are
 * ts-ordered oldest-first, so the last qualifying row wins. Setup rows carry
 * no sessionID, so this scans raw lines directly rather than going through
 * `aggregate()` (which skips sessionID-less entries).
 * @param {string[]} lines Journal lines, oldest-first (from readJournal).
 * @returns {{ version: string, ts: string } | null} The newest row with a
 *     parseable version, or null when none exists (fail-open).
 */
function newestSetupRow(entries) {
  let best = null
  for (const e of entries) {
    if (e === null || e.type !== "setup") continue
    if (typeof e.version !== "string" || parseSemverJs(e.version) === null) continue
    best = e
  }
  return best === null
    ? null
    : { version: best.version, ts: typeof best.ts === "string" ? best.ts : "" }
}

/**
 * Builds the loaded-plugin advisory line for table mode: a restart warning
 * when the loaded version is older than the installed one, a quiet-positive
 * line otherwise, and nothing when there is no usable row.
 * @param {{ version: string, ts: string } | null} row The newest setup row.
 * @returns {string} The line, or "" when there is nothing to report.
 */
function loadedPluginLine(row) {
  const installed = parseSemverJs(installedVersion())
  const loaded = row === null ? null : parseSemverJs(row.version)
  if (!row || !loaded || !installed) return ""
  if (compareCores(loaded, installed) < 0) {
    const at = row.ts !== "" ? ` at ${row.ts}` : ""
    return `loaded plugin: ${row.version}${at} — RESTART OPENCODE (installed: ${installedVersion()})`
  }
  return `loaded plugin: ${row.version} (current)`
}

/**
 * Builds the `pluginLoad` JSON block from the newest setup row, or null when
 * there is no usable row or the installed version is unreadable.
 * @param {{ version: string, ts: string } | null} row The newest setup row.
 * @returns {{ loadedVersion: string, loadedAt: string, installedVersion: string, stale: boolean } | null} The block, or null.
 */
function pluginLoadDoc(row) {
  const installed = parseSemverJs(installedVersion())
  const loaded = row === null ? null : parseSemverJs(row.version)
  if (!row || !loaded || !installed) return null
  return {
    loadedVersion: row.version,
    loadedAt: row.ts,
    installedVersion: installedVersion(),
    stale: compareCores(loaded, installed) < 0,
  }
}

/**
 * Builds the `--json` document with a stable key set: every key is always
 * present, with `[]`/`{}` empties for collections and `null` for absent
 * single objects (the envelope contract in scripts/envelope.mjs).
 * @param {Record<string, unknown>} base The base document (journal, files,
 *     noJournal, suspension, sessions).
 * @param {{ tokenUsage: object | null, markerNearMisses: { total: number },
 *     blockedReasons: Array<[string, number]>, pluginLoad: object | null,
 *     waiverCounts: object | null, update: object | null, advisory: string,
 *     config: object | null, replayTruncated: number | false,
 *     search: "full-text" | "sequential-scan" | null,
 *     planJournalRefs: Record<string, Record<string, unknown>> }
 *     parts The conditional aggregates.
 * @returns {Record<string, unknown>} The stable-key JSON document.
 */
function statusJsonDoc(base, parts) {
  return {
    ...base,
    tokenUsage: parts.tokenUsage,
    markerNearMisses: parts.markerNearMisses,
    blockedReasons: Object.fromEntries(parts.blockedReasons),
    pluginLoad: parts.pluginLoad,
    waiverCounts: parts.waiverCounts,
    update: parts.update,
    config: parts.config,
    advisories: parts.advisory === "" ? [] : [parts.advisory],
    // Polymorphic truncation key: `false` when the walk evicted nothing,
    // `{tailLines: N}` (the walked bound) otherwise.
    replayTruncated: parts.replayTruncated === false ? false : { tailLines: parts.replayTruncated },
    // The search mode the open probed (null when no database was opened).
    search: parts.search,
    // The newest `type:plan` journal row per plan name (the per-plan
    // approval provenance references; `base.plans` carries the rows).
    planJournalRefs: Object.fromEntries(parts.planJournalRefs ?? new Map()),
  }
}

/**
 * Reads the global journal tail for the status window, fail-open: an absent
 * or unreadable database is an empty tail, but a database file that exists
 * and cannot be opened surfaces the open error's guidance instead of the
 * misleading no-journal note. Also resolves the search mode the open
 * reported (the FTS capability probe), so the status can surface a runtime
 * whose search degrades to the sequential scan.
 * @param {string} home The turnstile home.
 * @param {number} replayTailLines The configured replay tail bound.
 * @returns {{ entries: Record<string, unknown>[], truncated: number | false,
 *     search: "full-text" | "sequential-scan" | null, rekeyNotice: string | null }}
 *     The tail entries oldest-first, the truncation marker, the search mode
 *     (null when no database was opened), and the one-time scope-rekey
 *     notice (null when the flag is absent or unreadable).
 */
function readStatusTail(home, replayTailLines) {
  try {
    const db = openScriptsDatabase(process.env, home)
    try {
      const flag = db.store.getMeta(SCOPE_REKEY_NOTICE_KEY)
      return {
        ...readTailEntries(db.store, replayTailLines),
        search: searchMode(db.store),
        rekeyNotice: flag === null ? null : SCOPE_REKEY_NOTICE,
        plans: readPlanApprovals(db.store),
      }
    } finally {
      db.close()
    }
  } catch (e) {
    const msg = unopenableDatabaseMessage(process.env, home, e)
    if (msg !== null) process.stderr.write(`${msg}\n`)
    return { entries: [], truncated: false, search: null, rekeyNotice: null, plans: [] }
  }
}

/**
 * Reads the current directory's plan-store rows across both harness
 * families (read-only): one entry per `approvals` row, the surface the
 * per-plan approval provenance section renders. Fail-open: an unreadable
 * read yields no rows.
 * @param {object} store The storage port of an open journal database.
 * @returns {Array<Record<string, unknown>>} The plan rows, `updated_at` order.
 */
function readPlanApprovals(store) {
  const project = projectScope(process.cwd())
  const rows = []
  for (const harness of ["opencode", "claude-code"]) {
    try {
      rows.push(...store.approvalsForProject(harness, project))
    } catch {
      return []
    }
  }
  return rows.sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : 0))
}

/**
 * Folds the most recent `type:plan` journal row per plan name: the reference
 * the per-plan approval provenance section prints beside each plan row.
 * @param {Record<string, unknown>[]} entries Parsed journal entries, oldest-first.
 * @returns {Map<string, Record<string, unknown>>} Plan name → its newest
 *     journal row (`ts`, `sessionID`, `result`).
 */
function planJournalRefsOf(entries) {
  const refs = new Map()
  for (const e of entries) {
    if (e.type !== "plan" || typeof e.plan !== "string" || e.plan === "") continue
    refs.set(e.plan, {
      ts: typeof e.ts === "string" ? e.ts : "",
      sessionID: typeof e.sessionID === "string" ? e.sessionID : null,
      result: typeof e.result === "string" ? e.result : "?",
    })
  }
  return refs
}

/**
 * Emits the no-journal status (nothing recorded yet): the JSON doc or the
 * text note, with the update-check and advisory lines appended to the text.
 * @param {{ json: boolean, checkUpdates: boolean }} flags The parsed flags.
 * @param {{ journal: string, noJournal: boolean, suspension: unknown, sessions: object }} base
 *     The status document base.
 * @param {string} home The turnstile home.
 * @param {string | null} advisory The auto-accept advisory line, or null.
 * @param {Record<string, unknown> | null} configBlock The JSON config block,
 *     or null for the text output.
 * @param {"full-text" | "sequential-scan" | null} search The search mode the
 *     open probed (null when no database was opened).
 */
async function emitNoJournalStatus(flags, base, home, advisory, configBlock, search) {
  if (flags.json) {
    const update = flags.checkUpdates
      ? await resolveUpdateCheck(process.env, updateCacheDir(home))
      : null
    emitJson(
      "status",
      statusJsonDoc(base, {
        tokenUsage: null,
        markerNearMisses: { total: 0, byDay: {} },
        blockedReasons: [],
        pluginLoad: null,
        waiverCounts: null,
        update,
        advisory,
        config: configBlock,
        replayTruncated: false,
        search,
        planJournalRefs: new Map(),
      }),
    )
  } else {
    let text = `No turnstile journal yet at ${base.journal} — nothing to report.\n`
    if (flags.checkUpdates) text += `${await updateLine(updateCacheDir(home))}\n`
    if (advisory) text += `${advisory}\n`
    process.stdout.write(text)
  }
}

/**
 * Renders the human-readable status table with its trailing advisory lines
 * (blocked reasons, near misses, tokens, waivers, truncation, plugin load,
 * update, auto-accept advisory).
 * @param {Map<string, object>} v.sessions The aggregated per-session rows.
 * @param {string} v.dbPath The database path, for the table header.
 * @param {boolean} v.observe The observe-period flag.
 * @param {number} v.observeSessions The configured observe-session count.
 * @param {number} v.rekeys The plan-rekey count.
 * @param {number} v.suppressedTotal The suppressed-approval count.
 * @param {{ total: number, byDay: object }} v.markerNearMisses The near-miss counts.
 * @param {[string, number][]} v.blockedReasons The blocked-event reason counts.
 * @param {Record<string, number> | null} v.tokenUsage The token usage, or null.
 * @param {Record<string, number> | null} v.waiverCounts The waiver counts, or null.
 * @param {number | false} v.truncated The replay truncation marker.
 * @param {"full-text" | "sequential-scan" | null} v.search The search mode
 *     the open probed (null when no database was opened).
 * @param {Array<Record<string, unknown>>} v.plans The cwd project's plan
 *     store rows (empty when the database holds none).
 * @param {Map<string, Record<string, unknown>>} v.planJournalRefs The newest
 *     `type:plan` journal row per plan name.
 * @param {object | null} v.setupRow The newest setup row, or null.
 * @param {{ checked: boolean, latest?: string, error?: string } | null} v.update
 *     The update-check result, or null.
 * @param {string | null} v.advisory The auto-accept advisory line, or null.
 * @returns {string} The rendered table.
 */
function renderStatusText(v) {
  let table = renderTable(
    v.sessions,
    v.dbPath,
    v.observe,
    v.observeSessions,
    v.rekeys,
    v.suppressedTotal,
  )
  if (v.blockedReasons.length) {
    const reasons = v.blockedReasons.map(([reason, count]) => `${reason}=${count}`).join(", ")
    table += `\nblocked events by reason: ${reasons}`
  }
  if (v.markerNearMisses.total) table += `\nmarker near misses: ${v.markerNearMisses.total}`
  if (v.tokenUsage) table += `\n${renderTokenLines(v.tokenUsage)}`
  if (v.waiverCounts) {
    table += `\nwaiver events by gate: plan=${v.waiverCounts.plan}, reviewer=${v.waiverCounts.reviewer}`
  }
  if (v.truncated !== false) {
    table += `\nreplay: tail truncated at ${v.truncated} lines; older gate passes exist but were not replayed`
  }
  if (v.search === "sequential-scan") {
    table += `\nsearch: sequential scan (full-text index unavailable on this runtime)`
  }
  const loaded = loadedPluginLine(v.setupRow)
  if (loaded) table += `\n${loaded}`
  table += renderPlanApprovalsSection(v.plans, v.planJournalRefs)
  if (v.update) {
    const line = updateLineText(v.update)
    if (line) table += `\n${line}`
  }
  if (v.advisory) table += `\n${v.advisory}`
  return table
}

/**
 * Renders the per-plan approval provenance section: one line per plan-store
 * row of the current directory's project (name, scheme, provenance,
 * updated-at) plus the newest `type:plan` journal row reference for that
 * plan. Provenance null (a draft row or a pre-provenance database) renders
 * as `-`. Empty when the project holds no plan rows.
 * @param {Array<Record<string, unknown>>} plans The plan store rows.
 * @param {Map<string, Record<string, unknown>>} planJournalRefs The newest
 *     `type:plan` journal row per plan name.
 * @returns {string} The section text ("" when there are no rows).
 */
function renderPlanApprovalsSection(plans, planJournalRefs) {
  if (!plans || plans.length === 0) return ""
  const lines = []
  for (const r of plans) {
    const provenance = r.provenance ?? "-"
    const ref = planJournalRefs.get(r.name)
    const journal = ref
      ? ` · journal ${ref.result} ${ref.sessionID ?? "?"} @ ${ref.ts}`
      : " · journal -"
    lines.push(
      `- ${r.name} · scheme ${r.scheme ?? "-"} · provenance ${provenance} · updated ${r.updatedAt}${journal}`,
    )
  }
  return `\nplan approvals (current project):\n${lines.join("\n")}`
}

/**
 * Folds the populated journal tail into the status pieces: the per-session
 * aggregate (copied into `base.sessions`), the token usage, and the newest
 * setup row with its plugin-load doc.
 * @param {Record<string, unknown>[]} entries Parsed journal entries, oldest-first.
 * @param {{ journal: string, noJournal: boolean, suspension: unknown, sessions: object }} base
 *     The status document base (its `sessions` is filled in place).
 * @returns {{ sessions: Map<string, object>, observe: boolean, rekeys: number, suppressedTotal: number, markerNearMisses: object, blockedReasons: [string, number][], waiverCounts: object | null, tokenUsage: object | null, setupRow: object | null, pluginLoad: object | null }}
 *     The folded pieces the emitters consume.
 */
function foldStatus(entries, base) {
  const folded = aggregate(entries)
  for (const [id, a] of folded.sessions) {
    base.sessions[id] = a
  }
  const tokenRows = tokenRowsOf(entries)
  const tokenUsage =
    tokenRows.length > 0
      ? withCacheHitRates(buildTokenUsage(tokenRows, agentBySessionOf(entries)))
      : null
  const setupRow = newestSetupRow(entries)
  return {
    ...folded,
    tokenUsage,
    setupRow,
    pluginLoad: pluginLoadDoc(setupRow),
    planJournalRefs: planJournalRefsOf(entries),
  }
}

/**
 * Emits the populated status document: the JSON doc or the rendered table.
 * @param {{ json: boolean, checkUpdates: boolean }} flags The parsed flags.
 * @param {{ journal: string, noJournal: boolean, suspension: unknown, sessions: object }} base
 *     The status document base.
 * @param {string} home The turnstile home.
 * @param {Record<string, unknown>[]} entries Parsed journal entries, oldest-first.
 * @param {number | false} truncated The replay truncation marker.
 * @param {string | null} advisory The auto-accept advisory line, or null.
 * @param {Record<string, unknown> | null} configBlock The JSON config block,
 *     or null for the text output.
 * @param {number} observeSessions The configured observe-session count.
 */
async function emitStatus(
  flags,
  base,
  home,
  entries,
  truncated,
  advisory,
  configBlock,
  observeSessions,
  search,
) {
  const folded = foldStatus(entries, base)
  const update = flags.checkUpdates
    ? await resolveUpdateCheck(process.env, updateCacheDir(home))
    : null
  if (flags.json) {
    emitStatusJson(base, folded, update, advisory, configBlock, truncated, search)
  } else {
    emitStatusText(base, observeSessions, folded, truncated, update, advisory, search)
  }
}

/**
 * Emits the populated status document as JSON.
 * @param {{ journal: string, noJournal: boolean, suspension: unknown, sessions: object }} base
 *     The status document base.
 * @param {{ markerNearMisses: object, blockedReasons: [string, number][], waiverCounts: object | null, tokenUsage: object | null, pluginLoad: object | null }} folded
 *     The folded status pieces.
 * @param {{ checked: boolean, latest?: string, error?: string } | null} update
 *     The update-check result, or null.
 * @param {string | null} advisory The auto-accept advisory line, or null.
 * @param {Record<string, unknown> | null} configBlock The JSON config block, or null.
 * @param {number | false} truncated The replay truncation marker.
 * @param {"full-text" | "sequential-scan" | null} search The search mode the
 *     open probed (null when no database was opened).
 */
function emitStatusJson(base, folded, update, advisory, configBlock, truncated, search) {
  emitJson(
    "status",
    statusJsonDoc(base, {
      tokenUsage: folded.tokenUsage,
      markerNearMisses: folded.markerNearMisses,
      blockedReasons: folded.blockedReasons,
      pluginLoad: folded.pluginLoad,
      waiverCounts: folded.waiverCounts,
      update,
      advisory,
      config: configBlock,
      replayTruncated: truncated,
      search,
      planJournalRefs: folded.planJournalRefs,
    }),
  )
}

/**
 * Emits the populated status document as the rendered table.
 * @param {{ journal: string }} base The status document base.
 * @param {number} observeSessions The configured observe-session count.
 * @param {{ sessions: Map<string, object>, observe: boolean, rekeys: number, suppressedTotal: number, markerNearMisses: object, blockedReasons: [string, number][], tokenUsage: object | null, waiverCounts: object | null, setupRow: object | null }} folded
 *     The folded status pieces.
 * @param {number | false} truncated The replay truncation marker.
 * @param {{ checked: boolean, latest?: string, error?: string } | null} update
 *     The update-check result, or null.
 * @param {string | null} advisory The auto-accept advisory line, or null.
 * @param {"full-text" | "sequential-scan" | null} search The search mode the
 *     open probed (null when no database was opened).
 */
function emitStatusText(base, observeSessions, folded, truncated, update, advisory, search) {
  const table = renderStatusText({
    sessions: folded.sessions,
    dbPath: base.journal,
    observe: folded.observe,
    observeSessions,
    rekeys: folded.rekeys,
    suppressedTotal: folded.suppressedTotal,
    markerNearMisses: folded.markerNearMisses,
    blockedReasons: folded.blockedReasons,
    tokenUsage: folded.tokenUsage,
    waiverCounts: folded.waiverCounts,
    truncated,
    setupRow: folded.setupRow,
    update,
    advisory,
    search,
    plans: base.plans,
    planJournalRefs: folded.planJournalRefs,
  })
  process.stdout.write(`${table}\n`)
}

/**
 * Parses the status arguments, reporting usage errors the JSON-aware way.
 * @param {string[]} argv Arguments after the `status` subcommand.
 * @returns {{ flags: { json: boolean, checkUpdates: boolean, help: boolean }, exit: number | null }}
 *     The parsed flags, or the exit code for a usage error (2).
 */
function parseArgsOrUsage(argv) {
  try {
    return { flags: parseArgs(argv), exit: null }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (argv.includes("--json")) emitJsonError("status", "usage", msg)
    process.stderr.write(`${msg}\n`)
    process.stderr.write("usage: opencode-turnstile status [--json] [--check-updates]\n")
    return { flags: null, exit: 2 }
  }
}

/**
 * Entry point. Parses args, resolves the journal, aggregates, and prints.
 * @param {string[]} argv Arguments after the `status` subcommand.
 * @returns {Promise<number>} The process exit code.
 */
async function main(argv) {
  const parsed = parseArgsOrUsage(argv)
  if (parsed.exit !== null) return parsed.exit
  const flags = parsed.flags
  if (flags.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }

  const { home, tailLines: replayTailLines, observeSessions } = resolveStatusConfig(process.env)
  const dbPath = dbPathFor(process.env, home)
  const { entries, truncated, search, rekeyNotice, plans } = readStatusTail(home, replayTailLines)

  const base = {
    journal: dbPath,
    noJournal: entries.length === 0,
    suspension: resolveSuspension(process.env),
    sessions: {},
    plans,
  }

  const advisory = [autoacceptAdvisory(process.env), rekeyNotice]
    .filter((line) => line !== null && line !== "")
    .join("\n")
  const configBlock = flags.json ? resolveConfigBlock(process.env) : null

  if (entries.length === 0) {
    await emitNoJournalStatus(flags, base, home, advisory, configBlock, search)
    return 0
  }
  await emitStatus(
    flags,
    base,
    home,
    entries,
    truncated,
    advisory,
    configBlock,
    observeSessions,
    search,
  )
  return 0
}

runWithRuntimeGuard(
  "status",
  () => process.argv.includes("--json"),
  () => main(process.argv.slice(2)),
).then((code) => process.exit(code ?? 0))
