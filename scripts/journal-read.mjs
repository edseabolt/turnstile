// Shared read-only helpers for the journal-reading CLI surfaces
// (scripts/log.mjs, scripts/ps.mjs, scripts/prov.mjs, scripts/prov-views.mjs).
//
// These were standalone copies duplicated across the surfaces; they now live
// here once (DRY). Every helper is fail-open: missing files, malformed lines,
// and unreadable directories contribute nothing rather than throwing. None of
// these write anything — the journal sinks are read-only from here.
//
// This is a plain ESM module outside the 100% coverage gate (bin/ and
// scripts/ never are); the surfaces are exercised by spawn tests
// (tests/cli/log.test.ts, tests/cli/prov-cli.test.ts, tests/cli/prov-views.test.ts).

import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as zlib from "node:zlib"

/**
 * Host session-ID alphabet, length-capped. Standalone-script copy of the
 * canonical constant in src/journal/journal-sinks.ts (scripts cannot import TS
 * source; src/state/ledger.ts re-imports the same constant).
 */
export const REPLAY_SESSION_RE = /^[A-Za-z0-9._-]{1,64}$/

/** The default replay tail bound (lines); mirrors the runtime config default. */
export const DEFAULT_REPLAY_TAIL_LINES = 2000

/**
 * Canonical default reviewer agent name; mirrors CANONICAL_REVIEWER_AGENT in
 * src/config/config.ts (the `agents.reviewer` default).
 */
const DEFAULT_REVIEWER_AGENT = "reviewer"

/**
 * Resolves the default metrics directory (standalone copy of the journaler
 * default; honors an absolute XDG_DATA_HOME or HOME).
 * @param {Record<string, string | undefined>} env Environment to consult.
 * @returns {string} The absolute default metrics directory.
 */
export function defaultMetricsDir(env) {
  const abs = (v) => (typeof v === "string" && path.isAbsolute(v) ? v : undefined)
  const home = abs(env.HOME) ?? os.homedir()
  const base = abs(env.XDG_DATA_HOME) ?? path.join(home, ".local/share")
  return path.join(base, "opencode", "metrics")
}

/**
 * Reads and parses the config file the config layer uses, silently tolerating
 * a missing or malformed file (fail-open). Standalone copy of the config
 * loader (scripts cannot import TS source).
 * @param {NodeJS.ProcessEnv} env The process environment.
 * @returns {Record<string, unknown> | null} The parsed config object, or null.
 */
export function loadConfigFile(env) {
  const configPath =
    env.TURNSTILE_CONFIG ?? path.join(os.homedir(), ".config", "opencode", "turnstile.json")
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"))
    return cfg && typeof cfg === "object" && !Array.isArray(cfg) ? cfg : null
  } catch {
    return null // missing/unreadable/malformed config: fall through to the default.
  }
}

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
 * Reads the file-configured reviewer agent name (the `agents.reviewer` key),
 * tolerating a missing or malformed `agents` block (fail-open).
 * @param {Record<string, unknown> | null} config The parsed config file, or null.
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
 * Resolves the metrics directory, tail bound, and reviewer agent name
 * (precedence env → file → default, mirroring config.ts). The reviewer key
 * is the timeline fold's need; surfaces that don't use it simply ignore it.
 * @param {NodeJS.ProcessEnv} env The process environment.
 * @param {number | null} tailFlag The `--tail` override, or null.
 * @returns {{ metricsDir: string, tailLines: number, reviewerAgent: string }}
 *     The resolved values.
 */
export function resolveConfig(env, tailFlag) {
  const config = loadConfigFile(env)
  const envDir =
    typeof env.TURNSTILE_METRICS_DIR === "string" && env.TURNSTILE_METRICS_DIR
      ? env.TURNSTILE_METRICS_DIR
      : ""
  const fileDir =
    config && typeof config.metricsDir === "string" && config.metricsDir ? config.metricsDir : ""
  return {
    metricsDir: envDir || fileDir || defaultMetricsDir(env),
    tailLines: tailFlag ?? resolveReplayTailLines(config?.replayTailLines),
    reviewerAgent: fileReviewerOf(config) || DEFAULT_REVIEWER_AGENT,
  }
}

/**
 * Parses the `--tail` value. A missing or non-positive-integer value is a
 * usage error (exit 2), unlike the config-file path which silently falls
 * back — an explicit flag is a deliberate request.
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
 * Lists a family's archived generations newest-first (reverse
 * lexicographic), or nothing when the archive dir is missing/unreadable.
 * @param {string} file Absolute path of the current journal file.
 * @returns {string[]} The archive `.gz` paths, newest-first.
 */
function archivePathsNewestFirst(file) {
  try {
    const dir = path.join(path.dirname(file), "archive")
    const base = path.basename(file)
    return fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(`${base}.`) && name.endsWith(".gz"))
      .sort()
      .reverse()
      .map((name) => path.join(dir, name))
  } catch {
    return [] // no archive dir (opt-out or nothing rotated yet)
  }
}

/**
 * Reads one journal file family (current file plus rotated generations, then
 * the family's gzip-archived generations) as oldest-first blocks: a
 * newest-first walk stopping at the first missing generation, continuing
 * into the archives while the tail bound is unmet, silently tolerating
 * missing or corrupt files.
 * @param {string} file Absolute path of the current journal file.
 * @param {number} tailLines The per-file tail bound in lines to keep.
 * @returns {{ name: string, lines: string[] }[]} The blocks, oldest-first.
 */
export function readFileGenerations(file, tailLines) {
  const blocks = []
  let generation = fs.existsSync(file) ? 0 : 1
  for (;;) {
    const gen = generation === 0 ? file : `${file}.${generation}`
    if (!fs.existsSync(gen)) break
    blocks.unshift({
      name: path.basename(gen),
      lines: fs.readFileSync(gen, "utf8").split("\n").filter(Boolean),
    })
    if (blocks.reduce((total, b) => total + b.lines.length, 0) >= tailLines) break
    generation++
  }
  if (blocks.reduce((total, b) => total + b.lines.length, 0) >= tailLines) return blocks
  for (const archive of archivePathsNewestFirst(file)) {
    try {
      const lines = zlib
        .gunzipSync(fs.readFileSync(archive))
        .toString("utf8")
        .split("\n")
        .filter(Boolean)
      blocks.unshift({ name: `archive/${path.basename(archive)}`, lines })
    } catch {
      // corrupt archive: contributes nothing
    }
  }
  return blocks
}

/**
 * Extracts a lexicographic sort key from a journal line's `ts` field; a
 * missing or unparseable `ts` sorts oldest.
 * @param {string} line A raw JSONL journal line.
 * @returns {string} The sort key.
 */
export function tsKey(line) {
  try {
    const ts = JSON.parse(line).ts
    return typeof ts === "string" && !Number.isNaN(Date.parse(ts)) ? ts : ""
  } catch {
    return ""
  }
}

/**
 * Parses one journal line into an entry, or null when malformed or not a
 * plain object (fail-open).
 * @param {string} line A raw JSONL journal line.
 * @returns {Record<string, unknown> | null} The parsed entry, or null.
 */
export function parseLine(line) {
  try {
    const e = JSON.parse(line)
    return e && typeof e === "object" && !Array.isArray(e) ? e : null
  } catch {
    return null
  }
}

/**
 * Lists every per-session sink family in the sessions directory (current
 * files only; their rotated generations are walked by readFileGenerations).
 * Fail-open: a missing or unreadable sessions directory yields nothing.
 * @param {string} metricsDir The metrics directory.
 * @returns {string[]} Absolute paths of the current per-session files.
 */
export function sessionSinkPaths(metricsDir) {
  try {
    return fs
      .readdirSync(path.join(metricsDir, "sessions"))
      .filter((name) => /\.jsonl$/.test(name) && !/\.jsonl\.\d+$/.test(name))
      .sort()
      .map((name) => path.join(metricsDir, "sessions", name))
  } catch {
    return [] // no sessions dir (legacy layout) or unreadable: shared file only
  }
}

/**
 * Dedupes raw journal lines that appear in more than one sink. A row is
 * parent-keyed into `sessions/<id>.jsonl` while `journalPerSession` routing
 * is active but may also exist in the shared `turnstile.jsonl` (routing
 * changed mid-session, or a legacy `journalPerSession:false` layout), so a
 * row identity present in both sinks must be counted once. Identity is the
 * row's full JSON text — journal writes are append-only and unmodified, so
 * two copies of one row serialize identically, while two genuinely distinct
 * events never do.
 * @param {string[]} lines Raw journal lines from all walked sinks.
 * @returns {string[]} The lines with cross-sink duplicates removed,
 *     first occurrence kept (sink order is oldest-generation first).
 */
export function dedupeSinks(lines) {
  const seen = new Set()
  return lines.filter((line) => {
    if (seen.has(line)) return false
    seen.add(line)
    return true
  })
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
 * Deduplicates journal lines across sinks and parses each row, keeping the
 * malformed-line sentinels: the result may contain `null` entries, which
 * callers filter or skip.
 * @param {string[]} lines Raw journal lines from all walked sinks.
 * @returns {(Record<string, unknown> | null)[]} Parsed entries, deduped,
 *     oldest-first.
 */
export function telemetryEntriesOf(lines) {
  return dedupeSinks(lines).map(parseLine)
}

/**
 * Filters raw journal lines to ledger rows (`prov:*` plus `gate`/`verdict`),
 * ts-orders them (missing or
 * unparseable sorts oldest), and keeps the tail bound.
 * @param {string[]} lines Raw JSONL journal lines from the walked sinks.
 * @param {number} tailLines The tail bound in ledger rows.
 * @returns {Record<string, unknown>[]} The parsed ledger entries, oldest-first.
 */
export function provEntriesOf(lines, tailLines) {
  const prov = dedupeSinks(lines).filter((line) => isLedgerRow(parseLine(line)))
  prov.sort((a, b) => {
    const ka = tsKey(a)
    const kb = tsKey(b)
    return ka === kb ? 0 : ka < kb ? -1 : 1
  })
  return prov.slice(-tailLines).map(parseLine).filter(Boolean)
}

/**
 * Reads the ledger-row lines (`prov:*` plus `gate`/`verdict`) for one
 * explicit session: its per-session sink
 * family plus the shared file filtered to that session. Fail-open:
 * unreadable files contribute nothing.
 * @param {string} metricsDir The metrics directory.
 * @param {string} sessionID The requested session ID.
 * @param {number} tailLines The tail bound in lines.
 * @returns {{ files: string[], lines: string[] }} The files read
 *     (oldest-first basenames) and the raw matching lines.
 */
export function readSessionProvLines(metricsDir, sessionID, tailLines) {
  const sessionBlocks = readFileGenerations(
    path.join(metricsDir, "sessions", `${sessionID}.jsonl`),
    tailLines,
  )
  const sharedBlocks = readFileGenerations(path.join(metricsDir, "turnstile.jsonl"), tailLines)
  const sharedLines = sharedBlocks
    .flatMap((b) => b.lines)
    .filter((line) => {
      const e = parseLine(line)
      return e !== null && e.sessionID === sessionID
    })
  return {
    files: [...sessionBlocks, ...sharedBlocks].map((b) => b.name),
    lines: [...sessionBlocks.flatMap((b) => b.lines), ...sharedLines],
  }
}

/**
 * Reads the ledger-row lines (`prov:*` plus `gate`/`verdict`) across every
 * per-session sink plus the shared
 * file (the no-sessionID walk). Fail-open: unreadable files contribute
 * nothing.
 * @param {string} metricsDir The metrics directory.
 * @param {number} tailLines The tail bound in lines.
 * @returns {{ files: string[], lines: string[] }} The files read
 *     (oldest-first basenames) and the raw matching lines.
 */
export function readAllProvLines(metricsDir, tailLines) {
  const files = []
  const lines = []
  for (const sink of sessionSinkPaths(metricsDir)) {
    const blocks = readFileGenerations(sink, tailLines)
    files.push(...blocks.map((b) => b.name))
    lines.push(...blocks.flatMap((b) => b.lines))
  }
  const sharedBlocks = readFileGenerations(path.join(metricsDir, "turnstile.jsonl"), tailLines)
  files.push(...sharedBlocks.map((b) => b.name))
  lines.push(...sharedBlocks.flatMap((b) => b.lines))
  return { files, lines }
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
 * Note: status.mjs's gate fold is not migrated onto this helper — its fold is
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
 * restoreHumanGrants): only `verdict` rows with `source === "task-result"`
 * count, last task-result verdict wins, and a shape-invalid marker (non-string
 * or over the marker bound) is dropped — the previous verdict stays intact.
 * `ensemble` rows carry the last-wins refusal stamp: `refusedApprove:true`
 * stamps a refusal, `refusedApprove:false` is a human-grant clear, and an
 * absent field un-stamps a prior refusal (foldEnsemble parity).
 * Credited when either the final stamp is an explicit human-grant clear
 * (independent of any verdict, like restoreHumanGrants) or the last
 * task-result verdict is APPROVE, unrefused, and attributed to the configured
 * reviewer agent. Deliberate simplification: a verdict row with an absent or
 * non-string `agent` falls back to crediting, where the replay fold requires
 * the exact reviewer name (legacy unattributed rows stay visible as credited
 * in the log rather than silently "no").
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
 * Picks the newest per-session journal sink by mtime (ties and stat failures
 * fall back to the lexicographically-last entry). Shared by the log and ps
 * surfaces, which previously carried line-for-line copies of this fold.
 * @param {string[]} paths Absolute paths of the current per-session files.
 * @returns {string} The chosen session ID (basename without `.jsonl`), or ""
 *     when the list is empty.
 */
export function newestSinkSessionID(paths) {
  let best = ""
  let bestKey = -1
  for (const p of [...paths].sort()) {
    let mtime = 0
    try {
      mtime = fs.statSync(p).mtimeMs
    } catch {
      // unreadable stat: mtime 0, lexicographic order still applies
    }
    if (mtime >= bestKey) {
      bestKey = mtime
      best = path.basename(p).replace(/\.jsonl$/, "")
    }
  }
  return best
}

/**
 * Finds the last distinct sessionID in the shared journal's tail (fail-open:
 * any read or parse problem yields ""). This is the shared-file fallback both
 * log and ps use for `journalPerSession: false` legacy layouts with no
 * per-session sinks.
 * @param {string} journalPath Absolute path of the shared journal file.
 * @param {number} tailLines How many trailing lines to scan.
 * @returns {string} The last distinct session ID, or "".
 */
export function lastSharedSessionID(journalPath, tailLines) {
  try {
    const lines = fs.readFileSync(journalPath, "utf8").split("\n").filter(Boolean).slice(-tailLines)
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const sid = JSON.parse(lines[i]).sessionID
        if (typeof sid === "string" && REPLAY_SESSION_RE.test(sid)) return sid
      } catch {
        // malformed line: keep scanning backwards
      }
    }
  } catch {
    // missing/unreadable shared journal: nothing recorded
  }
  return ""
}

/**
 * Folds the per-agent dispatch rounds of one parent from its `dispatch` rows
 * (blocked attempts are excluded — they never started a child).
 * @param {Record<string, unknown>[]} entries Parsed journal entries, oldest-first.
 * @param {string} sessionID The parent session ID.
 * @returns {Map<string, { round: number, lastDispatchTs: number }>} Per agent:
 *     the 1-based dispatch ordinal and the epoch-ms timestamp of the last
 *     unblocked dispatch.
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
 * @returns {{ agent: string, round: number, lastDispatchTs: number, ageSeconds: number, state: "running" | "done" }[]} The children, sorted by last dispatch time (oldest first).
 */
export function inFlightChildren(entries, sessionID, nowMs) {
  const rounds = childRounds(entries, sessionID)
  if (rounds.size === 0) return []
  // Last verdict ts per agent (a verdict row's `agent` names the child that
  // produced it; rows without one complete nothing).
  const doneAt = new Map()
  for (const e of entries) {
    if (e.type !== "verdict" || typeof e.agent !== "string") continue
    const ts = typeof e.ts === "string" ? Date.parse(e.ts) : NaN
    if (Number.isNaN(ts)) continue
    doneAt.set(e.agent, Math.max(doneAt.get(e.agent) ?? 0, ts))
  }
  const rows = []
  for (const [agent, { round, lastDispatchTs }] of rounds) {
    const doneTs = doneAt.get(agent)
    const completed = doneTs !== undefined && doneTs >= lastDispatchTs
    const ageMs = completed ? nowMs - doneTs : nowMs - lastDispatchTs
    rows.push({
      agent,
      round,
      lastDispatchTs,
      ageSeconds: Math.max(0, Math.floor(ageMs / 1000)),
      state: completed ? "done" : "running",
    })
  }
  return rows.sort((a, b) => a.lastDispatchTs - b.lastDispatchTs)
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
 * walk the child's sink too. IDs failing the host session-ID shape are
 * dropped (a hostile journal line mints no tree member).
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
 * Drops exact duplicate lines (a row can exist in both a sink and the shared
 * file after a routing change). This is the set-based form used by the
 * session-tree read; `dedupeSinks` is the same rule under its sink-oriented
 * name.
 * @param {string[]} lines Journal lines, any order.
 * @returns {string[]} The deduplicated lines, first-occurrence order.
 */
export function dedupeLines(lines) {
  return [...new Set(lines)]
}

/**
 * Reads one session's journal tree: the session's per-session sink family,
 * the sink families of the child sessions its shared-file `child-edge` rows
 * name, and the shared file filtered to those sessions (parse-failed lines
 * dropped, fail-open). Merged lines are exact-deduped, `ts`-ordered
 * (missing/unparseable sorts oldest) — a quiet session's rows are not evicted
 * by a hot shared tail because its sink family is walked in full (rotation
 * already bounds it), while the shared file stays within the replay tail.
 * This is the one canonical tree read: the evidence and review surfaces both
 * scope their windows through it.
 * @param {string} metricsDir The resolved metrics directory.
 * @param {string} sessionID The requested parent session ID.
 * @param {number} tailLines The replay tail bound in lines to keep.
 * @returns {{ files: string[], lines: string[] }} The files read (oldest-first
 *     basenames) and the tail-bounded lines, oldest-first.
 */
export function readSessionTreeLines(metricsDir, sessionID, tailLines) {
  if (tailLines <= 0) return { files: [], lines: [] }
  const sessionsDir = path.join(metricsDir, "sessions")
  const sharedBlocks = readFileGenerations(path.join(metricsDir, "turnstile.jsonl"), tailLines)
  const sharedLines = sharedBlocks.flatMap((b) => b.lines)
  const children = childIDsOf(
    sharedLines.map(parseLine).filter((e) => e !== null),
    sessionID,
  )
  const keep = new Set([sessionID, ...children])
  const sinkBlocks = [sessionID, ...children].flatMap((id) =>
    // The sink family is walked in full: it is the session's own record and
    // rotation bounds it, so a hot shared tail can never evict these rows.
    readFileGenerations(path.join(sessionsDir, id + ".jsonl"), Number.POSITIVE_INFINITY),
  )
  const inTree = sharedLines.filter((l) => {
    const e = parseLine(l)
    return e !== null && typeof e.sessionID === "string" && keep.has(e.sessionID)
  })
  // The shared file's contribution honors the replay tail (the sink family
  // does not — it is the session's own record, bounded by rotation).
  const sharedTail = inTree.slice(-tailLines)
  const lines = dedupeLines([...sinkBlocks.flatMap((b) => b.lines), ...sharedTail])
  lines.sort((a, b) => {
    const ka = tsKey(a)
    const kb = tsKey(b)
    return ka === kb ? 0 : ka < kb ? -1 : 1
  })
  return {
    files: [...sinkBlocks, ...sharedBlocks].map((b) => b.name),
    lines,
  }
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
