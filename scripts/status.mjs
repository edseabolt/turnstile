#!/usr/bin/env node
// Read-only report of turnstile gate/plan state over the JSONL journal.
//
// This is the `turnstile status` surface: it reports, per parent
// session, what the journal says a task currently is — it never touches the
// host, and its only write is `--check-updates`' 24h cache file. It is
// deliberately a plain ESM script outside the 100%
// coverage gate (bin/ and scripts/ never are), and it is exercised by
// tests/cli/status.test.ts via spawn rather than imported.
//
// Journal resolution precedence (mirrors config.ts's env → file → default):
//   TURNSTILE_METRICS_DIR  →  TURNSTILE_CONFIG's metricsDir  →  ~ default
// The journal file is `turnstile.jsonl`; its rotated generations
// (`${journal}.1`, `.2`, …) are walked newest-first with an early stop, so the
// `replayTailLines` replay tail (default 2000) holds across all retained
// generations — replay parity with src/state/ledger.ts.
//
//   opencode-turnstile status            Human-readable table.
//   opencode-turnstile status --json     Machine-readable JSON.
//   opencode-turnstile status --help     This usage. Unknown flags exit 2.
//
// `--check-updates` (opt-in) checks npm for a newer turnstile: the installed
// version comes from the script's own package.json; the registry lookup is
// cached at `<metricsDir>/update-check.json` for 24h so repeated runs stay
// network-free, and failures are never cached. Status also reports the
// loaded plugin version (the newest `setup` row) against the installed one.

import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
// Shared journal-read helpers (plain ESM sibling): the generation walker (with
// the gzip-archive walk CLI surfaces do) and the cross-sink dedupe/parse —
// imported once here rather than re-implemented (DRY).
import { dedupeSinks, parseLine, readFileGenerations } from "./journal-read.mjs"

const USAGE = `Usage: opencode-turnstile status [--json] [--check-updates]

Reports turnstile gate and plan state per parent session, read from the
JSONL journal. Read-only: nothing is written. The journal reflects the last
prompt-cycle; in-memory state can be fresher. The report also compares the
loaded plugin version (the newest setup row) against the installed one.

Options:
  --json            Print machine-readable JSON instead of the table
  --check-updates   Check npm for a newer turnstile (network, cached 24h)
  --help            Show this help`

/**
 * Resolves the default metrics directory (copy of the journaler default so the
 * standalone script needs no TS source). Honors an absolute XDG_DATA_HOME or
 * HOME; anything relative falls back to the OS-provided value.
 * @param {Record<string, string | undefined>} env Environment to consult.
 * @returns {string} The absolute default metrics directory.
 */
function defaultMetricsDir(env) {
  const abs = (v) => (typeof v === "string" && path.isAbsolute(v) ? v : undefined)
  const home = abs(env.HOME) ?? os.homedir()
  const base = abs(env.XDG_DATA_HOME) ?? path.join(home, ".local/share")
  return path.join(base, "opencode", "metrics")
}

/**
 * The default replay tail bound (lines). This mirrors the runtime config
 * default so the standalone script needs no TS source; a configured
 * `replayTailLines` in the config file overrides it.
 */
const DEFAULT_REPLAY_TAIL_LINES = 2000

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
 * @param {string} metricsDir The metrics directory holding the cache file.
 * @returns {{ fetchedAt: number, latest: string } | null} The cache, or null.
 */
function readUpdateCache(metricsDir) {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(metricsDir, "update-check.json"), "utf8"))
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
 * @param {string} metricsDir The metrics directory holding the cache file.
 * @returns {Promise<{ checked: boolean, latest?: string, error?: string }>}
 *     The update-check result block for the status output.
 */
async function resolveUpdateCheck(env, metricsDir) {
  const cached = readUpdateCache(metricsDir)
  const fresh = cached && Date.now() - cached.fetchedAt < UPDATE_CACHE_TTL_MS
  const latest = fresh ? cached.latest : await fetchLatest(env)
  if (!fresh && !latest) {
    return { checked: true, error: "update check failed (network or response shape)" }
  }
  if (!fresh && latest) {
    try {
      fs.writeFileSync(
        path.join(metricsDir, "update-check.json"),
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
 * Resolves the config file path the config layer uses (env override → home
 * default).
 * @param {NodeJS.ProcessEnv} env The process environment.
 * @returns {string} Absolute path to the turnstile config file.
 */
function resolveConfigPath(env) {
  return env.TURNSTILE_CONFIG ?? path.join(os.homedir(), ".config", "opencode", "turnstile.json")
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
 * Validates a configured `replayTailLines`. Only a finite positive integer is
 * accepted; anything else falls back to the default so the script can never
 * slice past the start of the line array (mirrors the runtime config's junk
 * rejection — except this script journals nothing, so the fallback is silent).
 * @param {unknown} value The raw `replayTailLines` from the config file.
 * @returns {number} The validated tail bound.
 */
function resolveReplayTailLines(value) {
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_REPLAY_TAIL_LINES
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

/** Counts waiver applications recorded for the plan and reviewer gates. */
function countGateWaivers(lines) {
  const counts = { plan: 0, reviewer: 0 }
  for (const line of dedupeSinks(lines)) {
    const entry = parseLine(line)
    if (entry?.result !== "WAIVED") continue
    if (typeof entry.sessionID !== "string" || !REPLAY_SESSION_RE.test(entry.sessionID)) continue
    if (entry.type === "plan") counts.plan++
    if (entry.type === "gate") counts.reviewer++
  }
  return counts.plan || counts.reviewer ? counts : null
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
 * Resolves both the metrics directory and the replay tail bound the status
 * surface uses. The config file is parsed once (silently-failing, fail-open)
 * and always supplies the replay tail bound and the observe period; the
 * TURNSTILE_METRICS_DIR env overrides only the metrics directory (precedence
 * env → file → default).
 * @param {NodeJS.ProcessEnv} env The process environment.
 * @returns {{ metricsDir: string, replayTailLines: number, observeSessions: number }} The resolved values.
 */
function resolveConfig(env) {
  const config = loadConfigFile(env)
  const envDir =
    typeof env.TURNSTILE_METRICS_DIR === "string" && env.TURNSTILE_METRICS_DIR
      ? env.TURNSTILE_METRICS_DIR
      : ""
  const fileDir =
    config && typeof config.metricsDir === "string" && config.metricsDir ? config.metricsDir : ""
  const metricsDir = envDir || fileDir || defaultMetricsDir(env)
  return {
    metricsDir,
    replayTailLines: resolveReplayTailLines(config?.replayTailLines),
    observeSessions: resolveObserveSessions(config?.observeSessions),
  }
}

/**
 * Reads the journal's retained generations as a single oldest-first line
 * stream: a newest-first generation walk over `turnstile.jsonl`, then the
 * same walk over every `sessions/` file family (every directory entry maps
 * to its family root — `p1.jsonl.2` roots at `p1.jsonl` — and the set of
 * roots is deduplicated, so each generation is visited exactly once by its
 * own family's walk, including a fully rotated family whose current file is
 * absent). Each family's walk is delegated to `readFileGenerations`, which
 * continues into the family's gzip-archived generations (`archive/*.gz`)
 * while the tail bound is unmet — so archived rows are visible to every
 * consumer of this stream (the aggregate, the files list, and the token
 * rollup). The merged lines are ordered by their `ts` field
 * (missing/unparseable sorts oldest) and the global tail is kept, so the
 * stream satisfies the `replayTailLines` tail bound the runtime replay uses
 * and the status flags stay replay-parity. Silently tolerates missing
 * generations and an unreadable sessions dir.
 * @param {string} journalPath Absolute path of `turnstile.jsonl`.
 * @param {string} sessionsDir Absolute path of the per-session journal dir.
 * @param {number} tailLines The replay tail bound in lines to keep.
 * @returns {{ files: string[], lines: string[] }} The files read (oldest-first
 *     basenames) and their tail-bounded lines, oldest-first.
 */
function readJournal(journalPath, sessionsDir, tailLines) {
  if (tailLines <= 0) return { files: [], lines: [] }
  const blocks = readFileGenerations(journalPath, tailLines)
  let sessionFiles = []
  try {
    sessionFiles = [
      ...new Set(
        fs
          .readdirSync(sessionsDir)
          .filter((name) => /\.jsonl(\.\d+)?$/.test(name))
          .map((name) => path.join(sessionsDir, name.replace(/(\.\d+)+$/, ""))),
      ),
    ]
  } catch {
    // No sessions dir (legacy layout) or unreadable: read the shared file only.
  }
  for (const file of sessionFiles) blocks.push(...readFileGenerations(file, tailLines))
  const lines = blocks.flatMap((b) => b.lines)
  lines.sort((a, b) => {
    const ka = tsKey(a)
    const kb = tsKey(b)
    return ka === kb ? 0 : ka < kb ? -1 : 1
  })
  return {
    files: blocks.map((b) => b.name),
    lines: lines.slice(-tailLines),
  }
}

/**
 * Extracts a lexicographic sort key from a journal line's `ts` field. A
 * missing or unparseable `ts` sorts oldest (empty string).
 * @param {string} line A raw JSONL journal line.
 * @returns {string} The sort key.
 */
function tsKey(line) {
  try {
    const ts = JSON.parse(line).ts
    return typeof ts === "string" && !Number.isNaN(Date.parse(ts)) ? ts : ""
  } catch {
    return ""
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

/** Counts distinct blocked events by their structured reason code. */
function countBlockedReasons(entries) {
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
function countMarkerNearMisses(entries) {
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
 * @returns {{ sessions: Map<string, Record<string, unknown>>, observe: { seen: number, observed: number, wouldBlocks: number }, rekeys: Array<{ ts: string, plan: string }>, suppressedTotal: number, markerNearMisses: { total: number, byDay: Record<string, number> }, blockedReasons: Array<[string, number]> }}
 *     sessionID → accumulator, plus the folded observe-mode state, the
 *     `plan-rekey` rows (the durable-store scheme-migration audit), and the
 *     global suppressed marker-attempt total.
 */
function aggregate(lines) {
  const sessions = new Map()
  const observe = { seen: 0, observed: 0, wouldBlocks: 0 }
  const rekeys = []
  const telemetryEntries = dedupeSinks(lines).map(parseLine)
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

  for (const line of lines) {
    let e
    try {
      e = JSON.parse(line)
    } catch {
      continue // malformed line: skip, replay-parity.
    }
    if (!e || typeof e !== "object" || Array.isArray(e)) continue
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
  }
}

// Local fold helpers: standalone scripts cannot import src/, so this fold is
// duplicated in status.mjs and log.mjs; a third consumer triggers the repo's
// three-strike DRY rule — extract to journal-read.mjs then.
/** The token-count fields a `token-usage` row carries (cost sits beside them). */
const TOKEN_FIELDS = ["input", "output", "reasoning", "cacheRead", "cacheWrite"]

/**
 * Coerces a raw token/cost field to a number: a missing, non-numeric, or
 * non-finite value is 0 (a malformed row renders zeros, it is not dropped).
 * @param {unknown} v The raw field value.
 * @returns {number} The numeric value, or 0.
 */
function numOr0(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : 0
}

/**
 * Fresh zeroed token totals (the five token counts plus host-computed cost).
 * @returns {Record<string, number>} The zeroed totals.
 */
function zeroTokenTotals() {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }
}

/**
 * Adds one `token-usage` row's tokens and cost into a totals accumulator.
 * @param {Record<string, number>} into The accumulator to add into.
 * @param {Record<string, unknown>} e The parsed `token-usage` row.
 * @returns {Record<string, number>} The accumulator.
 */
function addTokenRow(into, e) {
  const tokens = e.tokens && typeof e.tokens === "object" ? e.tokens : {}
  for (const k of TOKEN_FIELDS) into[k] += numOr0(tokens[k])
  into.cost += numOr0(e.cost)
  return into
}

/**
 * Filters raw journal lines to `token-usage` rows, deduped across sinks (a
 * row parent-keyed into a session sink can also sit in the shared file; the
 * full-line identity dedupe counts it once).
 * @param {string[]} lines Raw journal lines from all walked sinks.
 * @returns {Record<string, unknown>[]} The parsed token-usage rows.
 */
function tokenRowsOf(lines) {
  return dedupeSinks(lines)
    .map(parseLine)
    .filter((e) => e !== null && e.type === "token-usage")
}

/**
 * Folds token-usage rows per source session: each session keeps its
 * per-message sum and its session-rollup sum separately, so the caller can
 * prefer the rollup (a per-message session also flushes a rollup at
 * `session.idle` — counting both would double-count). The last seen
 * `parentID` wins (it is constant per session).
 * @param {Record<string, unknown>[]} rows Parsed token-usage rows.
 * @returns {Map<string, { rollup: Record<string, number>, perMessage: Record<string, number>, hasRollup: boolean, parentID: string }>}
 *     sessionID → per-source totals and parent.
 */
function sessionTokensOf(rows) {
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
function groupByParent(sessionAcc) {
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
 * attribution is best-effort (a child-edge row rotated out of the journal
 * window degrades to `"parent"`).
 * @param {unknown[]} lines Raw journal lines (all sinks, oldest-first).
 * @returns {Map<string, string>} sessionID → agent name.
 */
function agentBySessionOf(lines) {
  const agents = new Map()
  for (const e of dedupeSinks(lines).map(parseLine)) {
    if (e === null || e.type !== "child-edge") continue
    if (typeof e.sessionID === "string" && e.sessionID && typeof e.agent === "string" && e.agent) {
      agents.set(e.sessionID, e.agent)
    }
  }
  return agents
}

/**
 * Builds the `tokenUsage` JSON block from raw token-usage rows.
 * @param {Record<string, unknown>[]} rows Parsed token-usage rows.
 * @param {Map<string, string>} agentBySession sessionID → stage agent (from
 *     agentBySessionOf; sessions absent from the map group under "parent").
 * @returns {{ byParent: Record<string, Record<string, number>>, byStage: Record<string, Record<string, number>>, total: Record<string, number> }}
 *     The rollup block (byParent keyed by parentID, byStage keyed by agent).
 */
function buildTokenUsage(rows, agentBySession = new Map()) {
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
 * Renders the table-mode token rollup: one line per task root plus a total
 * line, token counts raw and cost with four decimals, then one `tokens by
 * stage` line per pipeline-stage agent (best-effort attribution via
 * `child-edge` rows; sessions without one group under `parent`).
 * @param {{ byParent: Record<string, Record<string, number>>, byStage: Record<string, Record<string, number>>, total: Record<string, number> }} tokenUsage
 *     The rollup block (from buildTokenUsage).
 * @returns {string} The rollup lines, newline-joined.
 */
function renderTokenLines(tokenUsage) {
  const fmt = (t) =>
    `in ${t.input} out ${t.output} reason ${t.reasoning} cacheR ${t.cacheRead} ` +
    `cacheW ${t.cacheWrite}  $${t.cost.toFixed(4)}`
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
 * Truncates a session ID for a table cell (JSON keeps the full ID).
 * @param {string} id The raw session ID.
 * @returns {string} The display ID.
 */
function fmtSession(id) {
  return id.length > 12 ? `${id.slice(0, 9)}…` : id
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
 * @param {string} metricsDir The metrics directory holding the cache file.
 * @returns {Promise<string>} The update line, or "".
 */
async function updateLine(metricsDir) {
  const update = await resolveUpdateCheck(process.env, metricsDir)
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
function newestSetupRow(lines) {
  let best = null
  for (const e of dedupeSinks(lines).map(parseLine)) {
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
 * Entry point. Parses args, resolves the journal, aggregates, and prints.
 * @param {string[]} argv Arguments after the `status` subcommand.
 * @returns {Promise<number>} The process exit code.
 */
async function main(argv) {
  let flags
  try {
    flags = parseArgs(argv)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    process.stderr.write(`${msg}\n`)
    process.stderr.write("usage: opencode-turnstile status [--json] [--check-updates]\n")
    return 2
  }
  if (flags.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }

  const { metricsDir, replayTailLines, observeSessions } = resolveConfig(process.env)
  const journalPath = path.join(metricsDir, "turnstile.jsonl")
  const { files, lines } = readJournal(
    journalPath,
    path.join(metricsDir, "sessions"),
    replayTailLines,
  )

  const base = {
    journal: journalPath,
    files,
    noJournal: files.length === 0,
    suspension: resolveSuspension(process.env),
    sessions: {},
  }

  const advisory = autoacceptAdvisory(process.env)

  if (files.length === 0) {
    // Read-only no-op: nothing recorded yet.
    if (flags.json) {
      const update = flags.checkUpdates
        ? await resolveUpdateCheck(process.env, metricsDir)
        : undefined
      process.stdout.write(
        `${JSON.stringify({ ...base, ...(update ? { update } : {}), ...(advisory ? { advisories: [advisory] } : {}) }, null, 2)}\n`,
      )
    } else {
      let text = `No turnstile journal yet at ${journalPath} — nothing to report.\n`
      if (flags.checkUpdates) text += `${await updateLine(metricsDir)}\n`
      if (advisory) text += `${advisory}\n`
      process.stdout.write(text)
    }
    return 0
  }

  const { sessions, observe, rekeys, suppressedTotal, markerNearMisses, blockedReasons } =
    aggregate(lines)
  for (const [id, a] of sessions) {
    base.sessions[id] = a
  }

  const waiverCounts = countGateWaivers(lines)
  const tokenRows = tokenRowsOf(lines)
  const tokenUsage =
    tokenRows.length > 0 ? buildTokenUsage(tokenRows, agentBySessionOf(lines)) : null

  const update = flags.checkUpdates ? await resolveUpdateCheck(process.env, metricsDir) : undefined
  const setupRow = newestSetupRow(lines)
  const pluginLoad = pluginLoadDoc(setupRow)
  if (flags.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ...base,
          ...(tokenUsage ? { tokenUsage } : {}),
          ...(markerNearMisses.total ? { markerNearMisses } : {}),
          ...(blockedReasons.length ? { blockedReasons: Object.fromEntries(blockedReasons) } : {}),
          ...(pluginLoad ? { pluginLoad } : {}),
          ...(waiverCounts ? { waiverCounts } : {}),
          ...(update ? { update } : {}),
          ...(advisory ? { advisories: [advisory] } : {}),
        },
        null,
        2,
      )}\n`,
    )
  } else {
    let table = renderTable(
      sessions,
      journalPath,
      observe,
      observeSessions,
      rekeys,
      suppressedTotal,
    )
    if (blockedReasons.length) {
      const reasons = blockedReasons.map(([reason, count]) => `${reason}=${count}`).join(", ")
      table += `\nblocked events by reason: ${reasons}`
    }
    if (markerNearMisses.total) table += `\nmarker near misses: ${markerNearMisses.total}`
    if (tokenUsage) table += `\n${renderTokenLines(tokenUsage)}`
    if (waiverCounts) {
      table += `\nwaiver events by gate: plan=${waiverCounts.plan}, reviewer=${waiverCounts.reviewer}`
    }
    const loaded = loadedPluginLine(setupRow)
    if (loaded) table += `\n${loaded}`
    if (update) {
      const line = updateLineText(update)
      if (line) table += `\n${line}`
    }
    if (advisory) table += `\n${advisory}`
    process.stdout.write(`${table}\n`)
  }
  return 0
}

main(process.argv.slice(2)).then((code) => process.exit(code ?? 0))
