// Shared read-only helpers for the journal-reading CLI surfaces
// (scripts/log.mjs, scripts/ps.mjs, scripts/prov.mjs, scripts/prov-views.mjs,
// scripts/status.mjs, scripts/stats.mjs).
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
 * canonical constant in src/journal/journal-fs.ts (scripts cannot import TS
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
 * Resolves the default turnstile home (standalone one-line copy of
 * `defaultTurnstileHome` in src/journal/journal.ts, the canonical source;
 * the pair is checked by test). The home is the parent directory shared by
 * both harnesses: OpenCode journals nest under `<home>/opencode` and Claude
 * Code journals under `<home>/claude-code`. Honors an absolute HOME;
 * anything relative falls back to the OS-provided home. XDG_DATA_HOME no
 * longer influences the default.
 * @param {Record<string, string | undefined>} env Environment to consult.
 * @returns {string} The absolute default turnstile home.
 */
export function defaultMetricsDir(env) {
  const abs = (v) => (typeof v === "string" && path.isAbsolute(v) ? v : undefined)
  const home = abs(env.HOME) ?? os.homedir()
  return path.join(home, ".turnstile")
}

/**
 * Resolves the pre-rename default metrics root (standalone one-line copy of
 * `legacyDefaultMetricsDir` in src/journal/journal.ts, the canonical source;
 * the pair is checked by test). Read fallback only: the read surfaces walk
 * this tree so journals written by an older install stay visible; nothing
 * writes here.
 * @param {Record<string, string | undefined>} env Environment to consult.
 * @returns {string} The absolute legacy default metrics directory.
 */
export function legacyDefaultMetricsDir(env) {
  const abs = (v) => (typeof v === "string" && path.isAbsolute(v) ? v : undefined)
  const home = abs(env.HOME) ?? os.homedir()
  const base = abs(env.XDG_DATA_HOME) ?? path.join(home, ".local/share")
  return path.join(base, "opencode", "metrics")
}

/**
 * Resolves the pre-upgrade default metrics tree (the default home before the
 * turnstile home moved to `~/.turnstile`): `$XDG_DATA_HOME/turnstile`, or
 * `~/.local/share/turnstile` without XDG. Read fallback only: the read
 * surfaces walk this tree so a pre-upgrade default install's journals stay
 * visible; nothing writes here.
 * @param {Record<string, string | undefined>} env Environment to consult.
 * @returns {string} The absolute pre-upgrade default metrics directory.
 */
export function oldDefaultMetricsDir(env) {
  const abs = (v) => (typeof v === "string" && path.isAbsolute(v) ? v : undefined)
  const home = abs(env.HOME) ?? os.homedir()
  const base = abs(env.XDG_DATA_HOME) ?? path.join(home, ".local/share")
  return path.join(base, "turnstile")
}

/**
 * Whether the home came from an explicit source (an absolute `TURNSTILE_HOME`
 * or deprecated `TURNSTILE_METRICS_DIR` env, or an absolute config `home` /
 * legacy `metricsDir` key) rather than the default; relative values mirror
 * the runtime layer (warned about and ignored, never explicit). The old
 * explicit layout nested the OpenCode journals flat at the configured root,
 * so the read side walks `<home>/sessions/` and `<home>/turnstile.jsonl` as
 * a legacy fallback only while an explicit home is set.
 * @param {Record<string, string | undefined>} env Environment to consult.
 * @returns {boolean} True when the home is explicitly configured.
 */
export function isExplicitHome(env) {
  const abs = (v) => (typeof v === "string" && path.isAbsolute(v) && v ? v : undefined)
  if (abs(env.TURNSTILE_HOME) || abs(env.TURNSTILE_METRICS_DIR)) return true
  const config = loadConfigFile(env)
  return !!(config && (abs(config.home) || abs(config.metricsDir)))
}

/**
 * The metrics home behind an OpenCode family root. The nesting rule makes
 * the family root `<home>/opencode` (env and config homes nest identically),
 * so the home is always the root's parent directory.
 * @param {string} metricsDir The resolved OpenCode family root.
 * @returns {string} The parent metrics home.
 */
function homeOfFamilyRoot(metricsDir) {
  return path.dirname(metricsDir)
}

/**
 * Lists the per-tree `sessions/` directories the read side walks, in the
 * fixed resolution order: the resolved OpenCode family, the resolved Claude
 * Code family, the pre-rename OpenCode tree, the pre-rename Claude Code
 * tree, the pre-upgrade default OpenCode and Claude Code trees, and — only
 * when the home came from an explicit source — the old explicit flat
 * OpenCode layout. A path appearing twice (a legacy root equal
 * to a resolved root) is deduplicated, so each directory is visited once and
 * reads are deterministic: a session id present in several trees resolves to
 * the first tree in this order.
 * @param {string} home The metrics home (the OpenCode family root's parent).
 * @param {Record<string, string | undefined>} env Environment for the legacy
 *     default tree and the explicit-source detection.
 * @returns {string[]} Absolute paths of the sessions directories, fixed order.
 */
export function listSinkFamilies(home, env = process.env) {
  const legacy = legacyDefaultMetricsDir(env)
  const oldDefault = oldDefaultMetricsDir(env)
  const families = [
    path.join(home, "opencode", "sessions"),
    path.join(home, "claude-code", "sessions"),
    path.join(legacy, "sessions"),
    path.join(legacy, "claude-code", "sessions"),
    path.join(oldDefault, "opencode", "sessions"),
    path.join(oldDefault, "claude-code", "sessions"),
  ]
  if (isExplicitHome(env)) families.push(path.join(home, "sessions"))
  return [...new Set(families)]
}

/**
 * Lists the shared journal files the read side walks across the trees: the
 * resolved OpenCode family's `turnstile.jsonl`, the pre-rename tree's, the
 * pre-upgrade default tree's, and — only when the home came from an explicit
 * source — the old explicit flat layout's. The Claude Code family has no shared `turnstile.jsonl` (its rows
 * live in per-session sinks and the dedicated evidence sink), so it
 * contributes none.
 * @param {string} home The metrics home (the OpenCode family root's parent).
 * @param {Record<string, string | undefined>} env Environment for the legacy
 *     default tree and the explicit-source detection.
 * @returns {string[]} Absolute paths of the shared journal files, fixed order.
 */
function listSharedJournals(home, env = process.env) {
  const legacy = legacyDefaultMetricsDir(env)
  const oldDefault = oldDefaultMetricsDir(env)
  const paths = [
    path.join(home, "opencode", "turnstile.jsonl"),
    path.join(legacy, "turnstile.jsonl"),
    path.join(oldDefault, "opencode", "turnstile.jsonl"),
  ]
  if (isExplicitHome(env)) paths.push(path.join(home, "turnstile.jsonl"))
  return [...new Set(paths)]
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
 * Resolves the turnstile home the read surface reads: an absolute
 * `TURNSTILE_HOME` wins, then an absolute config `home`, then the deprecated
 * absolute `TURNSTILE_METRICS_DIR`, then an absolute legacy config
 * `metricsDir`, then the legacy XDG default. Mirrors the runtime env/file
 * layering in src/config/config.ts. Exported for the migration engine, which
 * resolves the same home the read surfaces resolve (the one caller outside
 * this module).
 * @param {Record<string, string | undefined>} env The process environment.
 * @param {Record<string, unknown> | undefined} [config] The parsed config
 *     file; the caller's config file is read when omitted.
 * @returns {string} The absolute turnstile home.
 */
export function resolveHome(env, config = loadConfigFile(env)) {
  const abs = (v) => (typeof v === "string" && path.isAbsolute(v) ? v : undefined)
  const file = (key) =>
    config && typeof config[key] === "string" && config[key] ? config[key] : undefined
  return (
    abs(env.TURNSTILE_HOME) ??
    abs(file("home")) ??
    abs(env.TURNSTILE_METRICS_DIR) ??
    abs(file("metricsDir")) ??
    defaultMetricsDir(env)
  )
}

/**
 * Resolves the metrics home, tail bound, and reviewer agent name (the home via the shared chain, mirroring
 * config.ts). The returned `metricsDir` is
 * the OpenCode family root (`<home>/opencode`): the home is the parent
 * directory shared by both harnesses, and every consumer's
 * `path.join(metricsDir, "turnstile.jsonl")` / `<metricsDir>/sessions`
 * joins keep working unchanged against the family root. The reviewer key
 * is the timeline fold's need; surfaces that don't use it simply ignore it.
 * @param {NodeJS.ProcessEnv} env The process environment.
 * @param {number | null} tailFlag The `--tail` override, or null.
 * @returns {{ metricsDir: string, tailLines: number, reviewerAgent: string }}
 *     The resolved values (`metricsDir` is the OpenCode family root).
 */
export function resolveConfig(env, tailFlag) {
  const config = loadConfigFile(env)
  const home = resolveHome(env, config)
  return {
    metricsDir: path.join(home, "opencode"),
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
 * Lists every per-session sink family current file across all the trees the
 * read side covers (the families from `listSinkFamilies`, in its fixed
 * order; their rotated generations are walked by readFileGenerations).
 * Fail-open: a missing or unreadable sessions directory contributes nothing.
 * @param {string} metricsDir The resolved OpenCode family root.
 * @returns {string[]} Absolute paths of the current per-session files.
 */
export function sessionSinkPaths(metricsDir) {
  const home = homeOfFamilyRoot(metricsDir)
  const paths = []
  for (const dir of listSinkFamilies(home)) {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (/\.jsonl$/.test(name) && !/\.jsonl\.\d+$/.test(name)) {
          paths.push(path.join(dir, name))
        }
      }
    } catch {
      // Absent or unreadable family tree: contributes nothing.
    }
  }
  return paths.sort()
}

/**
 * Resolves every sessions directory that holds one session's sink family,
 * in `listSinkFamilies`' fixed order (so the resolved OpenCode family sorts
 * before a legacy tree on an id collision). A session whose rows straddle
 * trees — written before a home rename, say — has its family in more than
 * one directory, and a complete read must walk all of them; the fixed order
 * decides emit routing, not read completeness.
 * @param {string} metricsDir The resolved OpenCode family root.
 * @param {string} sessionID The requested session ID.
 * @returns {string[]} Absolute paths of the holding sessions directories,
 *     fixed order; empty when no tree holds the family.
 */
export function familyDirsHolding(metricsDir, sessionID) {
  const dirs = []
  for (const dir of listSinkFamilies(homeOfFamilyRoot(metricsDir))) {
    try {
      const has = fs
        .readdirSync(dir)
        .some((n) => n === sessionID + ".jsonl" || n.startsWith(sessionID + ".jsonl."))
      if (has) dirs.push(dir)
    } catch {
      // Absent or unreadable tree: try the next one.
    }
  }
  return dirs
}

/**
 * Resolves the sessions directories that hold one session's sink family,
 * falling back to the resolved OpenCode family's sessions directory when no
 * tree has the family (the read side always has a directory to probe).
 * @param {string} metricsDir The resolved OpenCode family root.
 * @param {string} sessionID The requested session ID.
 * @returns {string[]} Absolute paths of the sessions directories, fixed order.
 */
function familyDirsFor(metricsDir, sessionID) {
  const dirs = familyDirsHolding(metricsDir, sessionID)
  return dirs.length > 0 ? dirs : [path.join(metricsDir, "sessions")]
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
 * explicit session: its per-session sink family (resolved across every tree
 * in the fixed order) plus the shared files filtered to that session.
 * Fail-open: unreadable files contribute nothing.
 * @param {string} metricsDir The resolved OpenCode family root.
 * @param {string} sessionID The requested session ID.
 * @param {number} tailLines The tail bound in lines.
 * @returns {{ files: string[], lines: string[] }} The files read
 *     (oldest-first basenames) and the raw matching lines.
 */
export function readSessionProvLines(metricsDir, sessionID, tailLines) {
  const sessionBlocks = familyDirsFor(metricsDir, sessionID).flatMap((dir) =>
    readFileGenerations(path.join(dir, `${sessionID}.jsonl`), tailLines),
  )
  const sharedBlocks = listSharedJournals(homeOfFamilyRoot(metricsDir)).flatMap((file) =>
    readFileGenerations(file, tailLines),
  )
  const sharedLines = sharedBlocks
    .flatMap((b) => b.lines)
    .filter((line) => {
      const e = parseLine(line)
      return e !== null && e.sessionID === sessionID
    })
  return {
    files: [...new Set([...sessionBlocks, ...sharedBlocks].map((b) => b.name))],
    lines: [...sessionBlocks.flatMap((b) => b.lines), ...sharedLines],
  }
}

/**
 * Reads the ledger-row lines (`prov:*` plus `gate`/`verdict`) across every
 * per-session sink in every tree plus the shared files (the no-sessionID
 * walk). Fail-open: unreadable files contribute nothing.
 * @param {string} metricsDir The resolved OpenCode family root.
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
  const sharedBlocks = listSharedJournals(homeOfFamilyRoot(metricsDir)).flatMap((file) =>
    readFileGenerations(file, tailLines),
  )
  files.push(...new Set(sharedBlocks.map((b) => b.name)))
  lines.push(...sharedBlocks.flatMap((b) => b.lines))
  return { files, lines }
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
 * @returns {{ files: string[], lines: string[], truncated: number | false }}
 *     The files read (oldest-first basenames), their tail-bounded lines
 *     oldest-first, and the truncation signal: `false` when no tail bound
 *     evicted a gate-pass or approval-carrying line, otherwise the walked
 *     bound (the `replayTailLines` value). Self-detected during this walk
 *     (the same two slice points the ledger's replay classifies), never from
 *     a journaled `replay-truncated` row (that row is one-per-boot audit
 *     only and ages out of the tail).
 */
export function readJournal(journalPath, sessionsDir, tailLines) {
  if (tailLines <= 0) return { files: [], lines: [], truncated: false }
  const blocks = readFileGenerations(journalPath, tailLines)
  let truncated = familyTruncated(blocks, tailLines)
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
  for (const file of sessionFiles) {
    const family = readFileGenerations(file, tailLines)
    blocks.push(...family)
    if (!truncated) truncated = familyTruncated(family, tailLines)
  }
  const lines = blocks.flatMap((b) => b.lines)
  lines.sort((a, b) => {
    const ka = tsKey(a)
    const kb = tsKey(b)
    return ka === kb ? 0 : ka < kb ? -1 : 1
  })
  const skipped = lines.length > tailLines ? lines.slice(0, -tailLines) : []
  if (!truncated && skippedCarriesApproval(skipped)) truncated = tailLines
  return {
    files: blocks.map((b) => b.name),
    lines: lines.slice(-tailLines),
    truncated,
  }
}

/**
 * Returns whether a per-family tail bound evicted an approval-carrying line:
 * the family's collected lines beyond the bound, classified by
 * `skippedCarriesApproval`.
 * @param {Array<{ name: string, lines: string[] }>} blocks The family's
 *     blocks, oldest-first.
 * @param {number} tailLines The per-family tail bound in lines.
 * @returns {number | false} The walked bound when the family's skipped
 *     lines carried approval state, else `false`.
 */
function familyTruncated(blocks, tailLines) {
  const all = blocks.flatMap((b) => b.lines)
  const skipped = all.length > tailLines ? all.slice(0, -tailLines) : []
  return skippedCarriesApproval(skipped) ? tailLines : false
}

/**
 * Returns whether any of the skipped journal lines carried gate-pass or
 * task-result verdict approval state. Parity counterpart of
 * `skippedCarriesApproval` in `src/state/ledger.ts` (the CLI surfaces mirror
 * the ledger's predicate by the documented parity-duplication precedent);
 * the verdict marker check mirrors the aggregate's `includes("APPROVE")`
 * fold rather than the ledger's full marker regex.
 * @param {string[]} skipped The lines dropped by a tail bound, oldest-first.
 * @returns {boolean} True when any skipped line carried approval state.
 */
function skippedCarriesApproval(skipped) {
  return skipped.some((line) => {
    const e = parseLine(line)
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
      dispatchMs: lastDispatchTs,
      lastDispatchTs: new Date(lastDispatchTs).toISOString(),
      ageSeconds: Math.max(0, Math.floor(ageMs / 1000)),
      state: completed ? "done" : "running",
    })
  }
  return rows.sort((a, b) => a.dispatchMs - b.dispatchMs).map(({ dispatchMs: _, ...row }) => row)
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
 * Filters raw journal lines to those whose parsed `sessionID` is in `keep`
 * (parse-failed lines dropped, fail-open).
 * @param {string[]} lines Raw journal lines.
 * @param {Set<string>} keep The session IDs to keep.
 * @returns {string[]} The lines belonging to a kept session.
 */
function linesForSessions(lines, keep) {
  return lines.filter((l) => {
    const e = parseLine(l)
    return e !== null && typeof e.sessionID === "string" && keep.has(e.sessionID)
  })
}

/**
 * Reads the Claude Code adapter's dedicated evidence sink (append-only emit
 * rows carrying sessionID/ts stamps), filtered to the kept sessions and
 * bounded by the replay tail.
 * @param {string} home The metrics home.
 * @param {Set<string>} keep The session IDs to keep.
 * @param {number} tailLines The replay tail bound in lines.
 * @returns {{blocks: {name: string, lines: string[]}[], lines: string[]}} The
 *     file blocks read and the filtered lines.
 */
function ccEvidenceSinkRead(home, keep, tailLines) {
  const blocks = readFileGenerations(
    path.join(home, "claude-code", "evidence", "evidence.jsonl"),
    tailLines,
  )
  return {
    blocks,
    lines: linesForSessions(
      blocks.flatMap((b) => b.lines),
      keep,
    ),
  }
}

/**
 * Reads one session's journal tree: the session's per-session sink family
 * (walked in EVERY tree that holds it, in `listSinkFamilies`' fixed order —
 * a session whose rows straddle the resolved and a legacy tree is read
 * completely, and the resolved family wins an id collision), the sink
 * families of the child sessions its shared-file `child-edge` rows name, the
 * shared files filtered to those sessions, and the Claude Code adapter's
 * dedicated evidence sink filtered the same way (parse-failed lines dropped,
 * fail-open). Merged lines are exact-deduped, `ts`-ordered
 * (missing/unparseable sorts oldest) — a quiet session's rows are not evicted
 * by a hot shared tail because its sink family is walked in full (rotation
 * already bounds it), while the shared files stay within the replay tail.
 * This is the one canonical tree read: the evidence and review surfaces both
 * scope their windows through it.
 * @param {string} metricsDir The resolved OpenCode family root.
 * @param {string} sessionID The requested parent session ID.
 * @param {number} tailLines The replay tail bound in lines to keep.
 * @returns {{ files: string[], lines: string[] }} The files read (oldest-first
 *     basenames) and the tail-bounded lines, oldest-first.
 */
export function readSessionTreeLines(metricsDir, sessionID, tailLines) {
  if (tailLines <= 0) return { files: [], lines: [] }
  const home = homeOfFamilyRoot(metricsDir)
  const { sharedBlocks, keep } = sharedScope(home, sessionID, tailLines)
  const sinkBlocks = sinkFamilyBlocks(home, metricsDir, keep)
  const sharedLines = sharedBlocks.flatMap((b) => b.lines)
  const inTree = linesForSessions(sharedLines, keep)
  const cc = ccEvidenceSinkRead(home, keep, tailLines)
  // The shared files' contribution honors the replay tail (the sink family
  // does not — it is the session's own record, bounded by rotation).
  const lines = dedupeLines([
    ...sinkBlocks.flatMap((b) => b.lines),
    ...inTree.slice(-tailLines),
    ...cc.lines.slice(-tailLines),
  ])
  lines.sort((a, b) => {
    const ka = tsKey(a)
    const kb = tsKey(b)
    return ka === kb ? 0 : ka < kb ? -1 : 1
  })
  return {
    files: [...new Set([...sinkBlocks, ...sharedBlocks, ...cc.blocks].map((b) => b.name))],
    lines,
  }
}

/**
 * Reads the shared journal blocks for one session's tree and resolves the
 * session set they scope: the session itself plus the child sessions its
 * shared-file `child-edge` rows name.
 * @param {string} home The metrics home.
 * @param {string} sessionID The requested parent session ID.
 * @param {number} tailLines The replay tail bound in lines.
 * @returns {{ sharedBlocks: {name: string, lines: string[]}[], keep:
 *     Set<string> }} The shared blocks read and the session IDs in scope.
 */
function sharedScope(home, sessionID, tailLines) {
  const sharedBlocks = listSharedJournals(home).flatMap((file) =>
    readFileGenerations(file, tailLines),
  )
  const sharedLines = sharedBlocks.flatMap((b) => b.lines)
  const children = childIDsOf(
    sharedLines.map(parseLine).filter((e) => e !== null),
    sessionID,
  )
  return { sharedBlocks, keep: new Set([sessionID, ...children]) }
}

/**
 * Reads the sink families of a set of sessions across every tree that holds
 * them: each family is walked in full (it is the session's own record and
 * rotation bounds it, so a hot shared tail can never evict these rows).
 * @param {string} home The metrics home.
 * @param {string} metricsDir The resolved OpenCode family root (the fallback
 *     family dir's base when no tree holds a family).
 * @param {Set<string>} ids The session IDs whose sink families to read.
 * @returns {{name: string, lines: string[]}[]} The file blocks, walk order.
 */
function sinkFamilyBlocks(home, metricsDir, ids) {
  const idList = [...ids]
  const familyDirs = [...new Set(idList.flatMap((id) => familyDirsFor(metricsDir, id)))]
  return familyDirs.flatMap((dir) =>
    idList.flatMap((id) =>
      readFileGenerations(path.join(dir, id + ".jsonl"), Number.POSITIVE_INFINITY),
    ),
  )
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
 * stamps on gate rows). Rows without a usable `fp` — including journals whose
 * gate rows predate the field — group under `"(none)"`, the designed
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
 * Filters raw journal lines to `token-usage` rows, deduped across sinks (a
 * row parent-keyed into a session sink can also sit in the shared file; the
 * full-line identity dedupe counts it once).
 * @param {string[]} lines Raw journal lines from all walked sinks.
 * @returns {Record<string, unknown>[]} The parsed token-usage rows.
 */
export function tokenRowsOf(lines) {
  return telemetryEntriesOf(lines).filter((e) => e !== null && e.type === "token-usage")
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
 * attribution is best-effort (a child-edge row rotated out of the journal
 * window degrades to `"parent"`).
 * @param {unknown[]} lines Raw journal lines (all sinks, oldest-first).
 * @returns {Map<string, string>} sessionID → agent name.
 */
export function agentBySessionOf(lines) {
  const agents = new Map()
  for (const e of telemetryEntriesOf(lines)) {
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
