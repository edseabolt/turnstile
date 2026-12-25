#!/usr/bin/env node
// Shareable, schema-versioned summary of one task's journaled evidence.
//
// This is the `turnstile evidence` surface: it derives, for a single task, a
// whitelist projection of the journal database that is safe to publish. It is
// deliberately a plain ESM script outside the 100% coverage gate (bin/ and
// scripts/ never are), and it is exercised by tests/cli/evidence-cli.test.ts via
// spawn rather than import.
//
// The document is built key by key — that is the redaction mechanism — so a
// journal field cannot leak into the artifact by omission: only derived
// counts, canonical GATE:/VERDICT: marker lines, a one-way task handle, and
// two shas survive. The raw session ID, prompt text, dispatch descriptions,
// and bash command text never appear.
//
// Journal source: the SQLite journal database under the resolved turnstile
// home (scripts/db.mjs); home resolution precedence (mirrors config.ts's
// env → file → default):
//   TURNSTILE_HOME  →  TURNSTILE_CONFIG's home  →  ~ default
// The read is the per-family replay tail (default 2000) across every harness
// value (replay parity with src/state/ledger.ts). The task window is scoped
// to the task's session tree: the task's rows and the rows of the child
// sessions its `child-edge` rows name, wherever they live; another
// session's journal activity can neither enter the artifact nor refresh its
// freshness signal. `latest` resolves within the emitting session's own
// journal tree when the host provides `OPENCODE_SESSION_ID` (a child-keyed
// emitter resolves to its parent); without it the global tail is scanned,
// where a child-keyed last row (a `child-edge` row) resolves to
// the parent session whose tree the window reads. An explicit `--task` reads
// only that session's tree.
//
//   opencode-turnstile evidence [--task <session|latest>] [--format json|markdown]
//                               [--out <path>] [--validate <path>]
//                               [--emit-if-stale] [--hook <name>] [--help]
//
// `--task` defaults to `latest` (with the host-provided `OPENCODE_SESSION_ID`,
// the emitting session's own last task, resolved to its parent through
// `child-edge` rows when that session is child-keyed; without the variable,
// the session owning the last journaled line in the global tail, resolved the
// same way);
// `--hook <name>` marks a git-hook-fired emit: the emit binds only to the
// emitting session's own task (the `OPENCODE_SESSION_ID`, else the
// `CLAUDE_CODE_SESSION_ID`), and when neither variable carries a well-shaped
// session id the emit is skipped and one `event:"skip"` row is journaled;
// the global tail is never scanned, so a hook can never project another
// session's task into the badge.
// `--format` defaults to `json`. `--out` writes the artifact (and, for a
// `.json` path, the sibling `.md` the Action posts) instead of stdout, and
// journals one chained `event:"emit"` row plus one content-addressed
// evidence bundle row for the task (stdout output journals nothing). The
// one exception: a degraded emit (a scoped-latest
// `noTask`, or a global-tail `noJournal`/`noTask`) prints to stdout and
// writes nothing, so a stale committed artifact is never overwritten by a
// degraded document. `--validate` re-checks a committed artifact and writes
// nothing. An absent
// journal emits a `noJournal` document and exits 0; the default `latest`
// selector with no session rows in the tail emits `noTask` and exits 0, while
// an explicit `--task <id>` naming no session is an input error and exits 2.
// Unknown flags exit 2.
//
// `--emit-if-stale` (requires `--out`, conflicts with `--validate`) gates the
// write on badge staleness: the document's newest journaled timestamp
// (`plan.at`, `tests.at`, or `emittedAt`) is compared with the committer date
// of the latest non-evidence commit, found by walking back from HEAD (bounded
// at 100 commits) to the first commit touching anything outside `.turnstile/`
// — the same rule the CI posting job applies over the GitHub API. A fresh
// badge skips the write only when the artifact on disk still carries the
// fresh document's substantive projection; a journal state change after the
// last emit (a post-emit gate row, say) makes the projections differ and
// forces the full re-emit even though the badge reads fresh. The skip still
// journals the re-affirmation emit row, and a degraded window that drops
// that row exits 1 (the success path exits 0), so re-running after every
// head-moving operation is safe and the emit's own evidence-only commit
// cannot loop. A write the git-date arm forces while the substantive
// projection already matches (only `generatedAt`, `emittedAt`, and the
// journal fields move) exits 3 after the successful write: the volatile-only
// signal a post-merge hook answers by restoring the badge pair instead of
// committing it. Every undecidable case (git absent or
// failing, no parseable timestamp, a walk exhausted on evidence-only
// commits) conservatively emits.

import * as crypto from "node:crypto"
import * as cp from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"

import { loadConfigFile } from "./journal-read.mjs"
import {
  appendChainedEntry,
  openScriptsDatabase,
  readSessionTreeEntries,
  readTailEntries,
  unopenableDatabaseMessage,
} from "./db.mjs"
import { canonicalJson, sha256Hex16 } from "./chain-read.mjs"
import { REPLAY_SESSION_RE, resolveConfig } from "./journal-fold.mjs"
import { emitJson, emitJsonError, runWithRuntimeGuard } from "./envelope.mjs"

const USAGE = `Usage: opencode-turnstile evidence [--task <session|latest>] [--format json|markdown]
                                     [--out <path>] [--validate <path>] [--emit-if-stale]
                                     [--hook <name>] [--help]

Emit a shareable evidence summary for one task. An artifact write (--out)
appends one chained emit event and one evidence bundle row to the journal;
a --emit-if-stale run whose badge reads fresh and whose on-disk artifact
still matches the fresh document's substantive projection skips the write
but still appends the emit event (the freshness re-affirmation); stdout
output is read-only.
The summary is a whitelist projection — derived counts,
canonical marker lines, and shas; session IDs, prompts, and command text never
appear.

Options:
  --task <session|latest>  Task to summarize (default: latest; with
                           OPENCODE_SESSION_ID set, the emitting session's
                           own last task, otherwise the global tail's)
  --hook <name>            Mark a git-hook-fired emit: binds to the emitting
                           session's own task only (OPENCODE_SESSION_ID, else
                           CLAUDE_CODE_SESSION_ID); with no well-shaped
                           session id the emit is skipped, one skip row is
                           journaled, and the global tail is never scanned
  --format json|markdown   Output format (default: json)
  --out <path>             Write to <path> (a .json path also writes the
                           sibling .md) instead of stdout; a noTask emit
                           prints to stdout instead of overwriting <path>
  --validate <path>        Re-check a committed artifact, write nothing
  --emit-if-stale          With --out: write only when the badge is stale
                           (newest journaled timestamp older than the latest
                           non-evidence commit) or the artifact on disk no
                           longer matches the fresh document's substantive
                           projection; a fresh badge with a matching artifact
                           is a no-op that journals the re-affirmation emit
                           row (exit 1 when that row cannot land). A write
                           forced only by the git-date arm while the
                           substantive projection matches exits 3 (the
                           volatile-only signal the git hooks act on).
                           Conflicts with --validate
  --help                   Show this help`

const SCHEMA = "turnstile-evidence/v1"

/**
 * The default reviewer-ensemble size (`config.reviewEnsembleSize` /
 * `DEFAULT_REVIEW_ENSEMBLE_SIZE` in src/state/state.ts). The standalone script
 * cannot import TS source, so the default is copied: under the default
 * `enforce` mode the landing gate credits at the configured number of unwaived
 * reviewer dispatches, so that is the bar the artifact reports against.
 */
const DEFAULT_REVIEW_ENSEMBLE_SIZE = 2

/**
 * Validates a configured `reviewEnsembleSize`, mirroring the loader's
 * positive-integer guard (src/config/config-validate.ts
 * `ensembleSizeWarning`): a value that is not a positive integer falls back
 * to the default (fail-open, same as the ensemble mode).
 * @param {unknown} value The raw `reviewEnsembleSize` from the config file.
 * @returns {number} The validated ensemble size.
 */
function resolveReviewEnsembleSize(value) {
  return Number.isInteger(value) && value >= 1 ? value : DEFAULT_REVIEW_ENSEMBLE_SIZE
}

/**
 * The default `reviewEnsemble` mode (src/config/config.ts). `enforce` requires the
 * full ensemble; `advise` credits a single reviewer APPROVE, so the reported
 * bar is one.
 */
const DEFAULT_REVIEW_ENSEMBLE = "enforce"

/**
 * The staleness walk-back bound and the evidence-only prefix. These mirror
 * the CI posting job's `MAX_WALK = 100` and `.turnstile/` prefix (the
 * parameters are pinned together by tests/cli/script-defaults.test.ts), so
 * the local rule and the CI rule cannot diverge silently.
 */
const MAX_WALK = 100
const EVIDENCE_PREFIX = ".turnstile/"

/**
 * The canonical marker pair, rebuilt from the parser shape in
 * src/markers/markers.ts. A journaled `marker` string is canonicalized
 * (the decoration prefix the marker regexes tolerate is stripped) and
 * emitted only when the canonical text matches verbatim; an oversized
 * or free-text marker (the journaled field is length-bounded) degrades
 * to null, so the artifact carries counts, canonical marker lines, and
 * shas only. Never free text.
 */
const MARKER_OK =
  /^(?:GATE: (?:PASS|FAIL) tests=\d+ passed=\d+ failed=\d+|VERDICT: (?:APPROVE|BLOCK) crit=\d+ high=\d+ med=\d+ low=\d+)$/

/**
 * The decoration prefix the marker regexes tolerate before the
 * `GATE:`/`VERDICT:` token. Written literally because `MARKER_OK` carries no
 * decoration class; pinned to GATE_RE's class in src/markers/markers.ts by
 * the parity test in tests/cli/evidence-cli.test.ts, so the two cannot drift
 * silently.
 */
const DECORATION_PREFIX_RE = /^[`>#*\s]+/

/**
 * Canonicalizes a journaled marker: strips the decoration prefix the marker
 * regexes tolerate, so a decorated `GATE:`/`VERDICT:` match folds as its
 * canonical line. Non-string input yields "" (the fold's existing
 * absent-marker value).
 * @param {unknown} raw The journaled `marker` field.
 * @returns {string} The canonical marker text, or "" when absent.
 */
function canonicalMarker(raw) {
  return typeof raw === "string" ? raw.replace(DECORATION_PREFIX_RE, "") : ""
}

/** The one-way task-handle shape: `t-` plus 8 hex chars. */
const TASK_RE = /^t-[0-9a-f]{8}$/

/** The journal-head sha shape: `sha256:` plus 12 hex chars. */
const HEAD_RE = /^sha256:[0-9a-f]{12}$/

/** ISO-8601 UTC timestamp (or empty: a fold that saw no timestamped entry). */
const TS_RE = /^(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)$/

/** The journaled plan provenance literals the emitter may copy into `plan.source`. */
const SOURCE_OK =
  /^(?:session-prompt|task-result|child-message|child-text|child-text-delta|subagent-synthetic)$/

/** The gate-evidence modes the runtime journals on a gate entry. */
const GATE_MODE_OK = /^(?:enforce|flag|off)$/

/** Plan verdicts and gate results the artifact may carry. */
const PLAN_VERDICT_OK = /^(?:APPROVE|BLOCK|STALE)$/
const TEST_RESULT_OK = /^(?:PASS|FAIL)$/

/**
 * The journal file basenames a legacy artifact may report: the shared file
 * and its rotated generations (`turnstile.jsonl(.N)`), plus every per-session
 * sink. The emitter no longer writes `journal.files` (the database journal
 * has no files to name), but committed artifacts that predate it stay valid.
 */
const JOURNAL_FILE_OK = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.jsonl(?:\.\d+)?$/

/**
 * Keys that must never appear anywhere in a published artifact: they name the
 * journal fields SECURITY.md treats as sensitive. The set is the whole leak
 * surface, so a leak must be deliberately re-keyed to survive it.
 */
const FORBIDDEN_KEYS = new Set(["sessionID", "raw", "command", "description", "waiver", "error"])

/**
 * Validates a configured `reviewEnsemble`. Only the two mode literals are
 * accepted; anything else falls back to the default so the review bar degrades
 * rather than misphasing (mirrors the replay-tail junk rejection).
 * @param {unknown} value The raw `reviewEnsemble` from the config file.
 * @returns {"enforce" | "advise"} The validated ensemble mode.
 */
function resolveReviewEnsemble(value) {
  return value === "advise" ? "advise" : DEFAULT_REVIEW_ENSEMBLE
}

/**
 * The reviewer bar the artifact reports against: the ensemble size the
 * runtime itself credits at, not the dispatch cap — `maxReviewerRounds` bounds
 * how many reviewer dispatches may happen, while the ensemble decides when the
 * review requirement is satisfied (two unwaived dispatches under `enforce`, a
 * single reviewer APPROVE under `advise`). Deriving the bar from the cap made
 * a fully-credited two-dispatch ensemble render `reviewer 2/4` red on any
 * machine whose config raised the cap.
 * @param {"enforce" | "advise"} mode The resolved ensemble mode.
 * @param {number} size The configured ensemble size.
 * @returns {number} The reviewer count the green rule requires.
 */
function ensembleBar(mode, size) {
  return mode === "advise" ? 1 : size
}

/**
 * Resolves the turnstile home, the tail bound, the ensemble mode, and the
 * epoch-close cadence the evidence surface uses. The home, tail bound, and
 * cadence resolve through the shared chain (journal-fold.mjs's
 * `resolveConfig`: the DB config layer over the user config file, env →
 * file → default for the home); the config file is re-read here for the
 * ensemble mode and the ensemble size (fail-open, same as the tail bound).
 * @param {NodeJS.ProcessEnv} env The process environment.
 * @returns {{ home: string, tailLines: number, reviewEnsemble: "enforce" | "advise", reviewEnsembleSize: number, epochEntries: number }}
 *     The resolved values.
 */
function resolveEvidenceConfig(env) {
  const shared = resolveConfig(env, null)
  const config = loadConfigFile(env)
  return {
    home: shared.home,
    tailLines: shared.tailLines,
    reviewEnsemble: resolveReviewEnsemble(config?.reviewEnsemble),
    reviewEnsembleSize: resolveReviewEnsembleSize(config?.reviewEnsembleSize),
    epochEntries: shared.epochEntries,
  }
}

/**
 * True when a journal entry is exit-0 evidence: the journaled `exit` is 0
 * (numeric or the string "0", the string shape tolerating the host's
 * payload variants).
 * @param {Record<string, unknown>} entry A parsed `evidence` journal entry.
 * @returns {boolean} Whether the entry records an exit-0 run.
 */
function isExitZero(entry) {
  const e = entry.exit
  return e === 0 || e === "0"
}

/**
 * The red/green rule for one task: the plan approved, the gate passed, the
 * pass is not an unverified enforce-mode claim, and the reviewer ensemble is
 * complete. The unverified clause is the same rule status.mjs applies, so a
 * PASS with no correlated exit-0 run is reported red.
 * @param {Record<string, unknown>} plan The folded plan section.
 * @param {Record<string, unknown>} tests The folded tests section.
 * @param {Record<string, unknown>} review The folded review section.
 * @returns {boolean} Whether the task is green.
 */
function greenRule(plan, tests, review) {
  return (
    plan.verdict === "APPROVE" &&
    tests.result === "PASS" &&
    !(tests.verified === false && tests.mode !== "flag") &&
    review.approves >= review.expected
  )
}

/**
 * Folds one `ensemble` entry into the task's last-wins ensemble state, mirroring
 * src/state/ledger.ts's `foldEnsemble`: `ensemble` entries carry the RUNNING
 * unwaived-dispatch count, so the state is overwritten (never summed), the
 * count is clamped to the reviewer bar (the configured ensemble size —
 * equal to ledger's `config.reviewEnsembleSize` under the enforce default,
 * smaller under
 * `reviewEnsemble:"advise"`; display-only either way), and the refusal stamp follows the last
 * valid entry — an explicit `true` suppresses the credit, an explicit `false`
 * is the human grant's clearing stamp (a release outranks the mechanical
 * ensemble), and an absent field un-stamps a prior refusal. An invalid count
 * is skipped (fail-open display; the ledger's replay drops it for enforcement).
 * @param {Record<string, unknown>} entry The parsed `ensemble` journal entry.
 * @param {number} expected The reviewer bar to clamp the count against.
 * @param {{ count: number | null, stamp: boolean | undefined }} state The
 *     task's running last-wins ensemble state, updated in place.
 */
function foldEnsembleEntry(entry, expected, state) {
  const count = entry.count
  if (!Number.isInteger(count) || count < 0) return
  state.count = Math.min(count, expected)
  if (entry.refusedApprove === true) state.stamp = true
  else if (entry.refusedApprove === false) state.stamp = false
  else state.stamp = undefined
}

/**
 * The review credit, encoded in the reported approval count so the green rule
 * stays a pure read of the document. Mirrors the runtime's own rule
 * (src/state/ledger.ts `restoreHumanGrants` + the gate's ensemble check): the
 * ensemble is satisfied at the bar with the last stamp not a refusal, or a
 * human release cleared one — a release outranks the mechanical ensemble, so
 * the artifact reports the review requirement as satisfied by the same
 * decision the gate took. When credit is suppressed (a refusal stamp, or the
 * bar unmet) the count is capped under the bar, so `approves >= expected`
 * cannot be true.
 * @param {{ count: number | null, stamp: boolean | undefined }} state The
 *     task's last-wins ensemble state from `foldEnsembleEntry`.
 * @param {number} expected The reviewer bar.
 * @returns {number} The `review.approves` value to emit.
 */
function reviewCredit(state, expected) {
  const humanRelease = state.stamp === false
  const credited =
    humanRelease || (state.count !== null && state.count >= expected && state.stamp !== true)
  if (humanRelease) return expected
  return credited ? Math.min(state.count ?? 0, expected) : Math.min(state.count ?? 0, expected - 1)
}

/**
 * Folds one task's journaled entries into the document's sections, reusing
 * status.mjs's last-wins rules: a trailing `GATE: FAIL` keeps the gate red, an
 * enforce-mode `verified:false` PASS never flips, and a plan BLOCK/STALE keeps
 * the plan red. Malformed lines and lines whose sessionID fails the shape
 * check are skipped before any fold.
 * @param {Record<string, unknown>} acc The task-window accumulator.
 * @returns {{ plan: Record<string, unknown>, tests: Record<string, unknown>, review: Record<string, number>, waivers: number, blocks: number, dispatches: number, nearMisses: number, exitZeroRuns: number, emitTs: string }}
 *     The folded sections, running counts, and the last emit-event timestamp.
 */
function foldTask(acc) {
  let planResult = null
  let planStale = false
  let planSource = null
  let planTs = ""
  let planMarker = ""
  let verdictResult = null
  let verdictMarker = ""
  let verdictTs = ""
  let gateResult = null
  let gateVerified = undefined
  let gateMode = undefined
  let gateMarker = ""
  let gateTs = ""
  let dispatches = 0
  let blocks = 0
  let waivers = 0
  let nearMisses = 0
  let exitZeroRuns = 0
  let emitTs = ""
  // The ensemble fold mirrors src/state/ledger.ts's replay (foldEnsemble +
  // restoreHumanGrants): `ensemble` entries carry the RUNNING dispatch count,
  // so last-wins — not summation — is the honest read. Summing the running
  // counts reported a two-dispatch, fully-credited ensemble as three approvals.
  const ensemble = { count: null, stamp: undefined }

  for (const e of acc.entries) {
    const type = e.type
    const result = e.result
    if (type === "gate") {
      if (result === "PASS" || result === "FAIL") {
        gateResult = result
        const canonical = canonicalMarker(e.marker)
        if (canonical) {
          gateMarker = canonical
          gateTs = typeof e.ts === "string" ? e.ts : ""
        }
        if (e.verified !== undefined) {
          gateVerified = e.verified
          gateMode = e.mode
        }
      } else if (result === "WAIVED") {
        waivers++
      }
    } else if (type === "gate-credit") {
      // The Claude Code adapter's review-gate credit row: the marker is
      // canonicalized before the check, so a decorated `GATE: PASS tests=…`
      // match (the marker regexes tolerate a decoration prefix) folds like a
      // gate PASS with its canonical marker. A non-matching marker sets the
      // PASS but no marker (the tests section's marker stays null).
      gateResult = "PASS"
      const canonical = canonicalMarker(e.marker)
      if (MARKER_OK.test(canonical)) {
        gateMarker = canonical
        gateTs = typeof e.ts === "string" ? e.ts : ""
      }
    } else if (type === "waiver") {
      // The Claude Code adapter's waiver row (`{type:"waiver", stages}`); the
      // OpenCode rows keep their `result:"WAIVED"` branches above.
      waivers++
    } else if (type === "plan") {
      if (result === "APPROVE" || result === "BLOCK" || result === "STALE") {
        planResult = result
        planStale = result === "STALE"
        planSource = typeof e.source === "string" ? e.source : null
        planTs = typeof e.ts === "string" ? e.ts : ""
        planMarker = canonicalMarker(e.marker)
      } else if (result === "WAIVED") {
        waivers++
      }
    } else if (type === "verdict") {
      const marker = canonicalMarker(e.marker)
      const r = marker.includes("APPROVE") ? "APPROVE" : "BLOCK"
      verdictResult = r
      verdictMarker = marker
      verdictTs = typeof e.ts === "string" ? e.ts : ""
      if (typeof e.source === "string" && e.source) planSource = e.source
    } else if (type === "dispatch") {
      if (e.blocked !== true) dispatches++
    } else if (type === "blocked") {
      blocks++
    } else if (type === "evidence") {
      // An `event:"emit"` row records an artifact write: its ts becomes the
      // document's `emittedAt` (last-wins). It carries no `exit`, so
      // `isExitZero` is false and it never counts into `exitZeroRuns`.
      if (e.event === "emit") emitTs = typeof e.ts === "string" ? e.ts : ""
      if (isExitZero(e)) exitZeroRuns++
    } else if (type === "ensemble") {
      foldEnsembleEntry(e, acc.expected, ensemble)
    } else if (type === "marker" && e.event === "near-miss") {
      // Only the detection row counts: the later `event:"surfaced"` row
      // reports the same near-miss, so counting both would double-report.
      nearMisses++
    }
  }

  const verdict = verdictResult ?? planResult ?? null
  // A STALE plan with no other result reports STALE so the document's verdict
  // stays one of the three allowed literals (a stale plan is, by definition,
  // not an approval).
  const shownVerdict = planStale && verdict === null ? "STALE" : verdict
  // The plan marker is the canonical VERDICT/GATE marker: prefer the verdict
  // entry's marker, fall back to the plan entry's marker, else null.
  const planMarkerOut = MARKER_OK.test(verdictMarker)
    ? verdictMarker
    : MARKER_OK.test(planMarker)
      ? planMarker
      : null
  // The review credit is the runtime's own rule, encoded in the count so the
  // green rule stays a pure read of the document (see reviewCredit).
  const approves = reviewCredit(ensemble, acc.expected)
  const plan = {
    verdict: shownVerdict,
    marker: planMarkerOut,
    at: verdictTs || planTs,
    source: planSource,
    stale: planStale,
  }
  const tests = {
    result: gateResult,
    marker: MARKER_OK.test(gateMarker) ? gateMarker : null,
    at: gateTs,
    // A journaled `verified`/`mode` is emitted only when it is one of the
    // whitelisted shapes (a boolean / a gate-evidence mode), degrading to null
    // exactly as the markers do — a hostile string cannot leak into the
    // artifact and fail the document's own --validate.
    verified: typeof gateVerified === "boolean" ? gateVerified : null,
    mode: typeof gateMode === "string" && GATE_MODE_OK.test(gateMode) ? gateMode : null,
    exitZeroRuns,
  }
  return {
    plan,
    tests,
    review: { approves, expected: acc.expected },
    waivers,
    blocks,
    dispatches,
    nearMisses,
    exitZeroRuns,
    emitTs,
  }
}

/**
 * Projects one task window into the `turnstile-evidence/v1` document. The
 * document is built key by key from whitelisted values, so a journal field
 * cannot leak by omission; the task is named by a one-way handle (a sha256
 * of the session ID, truncated) and the journal by the task's last row's
 * chain hash (truncated). The document's `generatedAt` is the wall-clock
 * time the artifact was emitted, distinct from the journal-derived
 * `emittedAt`.
 * @param {{ entries: Record<string, unknown>[], head: string | null, expected: number }} window
 *     The task's journaled entries, the journal-head row hash, and the
 *     reviewer bar.
 * @param {string} sessionID The parent session the task is named after.
 * @returns {Record<string, unknown>} The emitted document.
 */
function buildDoc(window, sessionID) {
  const hash = (s) => crypto.createHash("sha256").update(s).digest("hex")
  const { plan, tests, review, waivers, blocks, dispatches, nearMisses, emitTs } = foldTask(window)
  return {
    schema: SCHEMA,
    generatedAt: new Date().toISOString(),
    noJournal: false,
    noTask: false,
    task: "t-" + hash(sessionID).slice(0, 8),
    green: greenRule(plan, tests, review),
    emittedAt: emitTs || "",
    plan,
    tests,
    review,
    waivers,
    blocks,
    dispatches,
    nearMisses,
    journal: {
      lines: window.lines,
      head: window.head === null ? null : "sha256:" + hash(window.head).slice(0, 12),
    },
  }
}

/**
 * The degraded document emitted when there is no journal or no task in the
 * tail. It carries the schema and the honest flags the validator re-checks.
 * The document's `generatedAt` is the wall-clock time the artifact was
 * emitted, distinct from the journal-derived `emittedAt`.
 * @param {{ noJournal: boolean, noTask: boolean, lines: number, head: string | null, expected: number }} info
 *     The document's flags and the (empty) journal window.
 * @returns {Record<string, unknown>} The degraded document.
 */
function emptyDoc(info) {
  return {
    schema: SCHEMA,
    generatedAt: new Date().toISOString(),
    noJournal: info.noJournal,
    noTask: info.noTask,
    task: null,
    green: false,
    emittedAt: "",
    plan: { verdict: null, marker: null, at: "", source: null, stale: false },
    tests: { result: null, marker: null, at: "", verified: null, mode: null, exitZeroRuns: 0 },
    review: { approves: 0, expected: info.expected },
    waivers: 0,
    blocks: 0,
    dispatches: 0,
    nearMisses: 0,
    journal: { lines: info.lines, head: info.head },
  }
}

/**
 * The red badge's first clause: the first failing dimension in rule order
 * (plan, tests, review), so a red badge names what failed rather than hiding
 * it.
 * @param {Record<string, unknown>} doc The emitted document.
 * @returns {string} The failing-dimension clause.
 */
function redReason(doc) {
  if (doc.plan.verdict !== "APPROVE") {
    if (doc.plan.verdict === "BLOCK") return "plan blocked"
    if (doc.plan.verdict === "STALE") return "plan stale"
    return "plan not approved"
  }
  if (doc.tests.result !== "PASS") return "tests failed"
  if (doc.tests.verified === false && doc.tests.mode !== "flag")
    return "tests claimed but unverified (no correlated exit-0 run)"
  return `review incomplete (${doc.review.approves}/${doc.review.expected})`
}

/**
 * Renders the document's sticky-comment body. This is the single render
 * function: the emitter writes it to the sibling `.md`, and the validator
 * re-renders it from a committed document to require a byte match (posted
 * bytes are therefore validated by construction).
 * @param {Record<string, unknown>} doc The document to render.
 * @returns {string} The Markdown comment body.
 */
function render(doc) {
  const plan = doc.plan
  const tests = doc.tests
  const review = doc.review
  const badge = doc.green ? "✓" : "✗"
  const head2 = doc.green
    ? `> **turnstile ${badge}** — plan approved, tests verified, reviewer ${review.approves}/${review.expected}.`
    : `> **turnstile ${badge}** — ${redReason(doc)}`
  const marks = [
    plan.marker ? `\`${plan.marker}\`` : null,
    tests.marker ? `\`${tests.marker}\`` : null,
  ].filter(Boolean)
  const parts = [`${tests.exitZeroRuns} exit-0 run${tests.exitZeroRuns === 1 ? "" : "s"}`]
  if (doc.task) parts.push(`task \`${doc.task}\``)
  if (doc.journal && doc.journal.head) parts.push(`journal head \`${doc.journal.head}\``)
  let line3 = `> ${marks.join(" · ") || "no canonical marker"} · ${parts.join(" · ")}`
  const extras = []
  if (doc.waivers > 0) extras.push(`· waivers ${doc.waivers}`)
  if (doc.blocks > 0) extras.push(`· blocks ${doc.blocks}`)
  if (doc.nearMisses > 0) extras.push(`· near-misses ${doc.nearMisses}`)
  if (extras.length) line3 += ` ${extras.join(" ")}`
  return [
    "<!-- turnstile:evidence -->",
    head2,
    line3,
    ">",
    "> _Not proof: a correlated claim from the local journal. Ask for the journal to audit._",
  ].join("\n")
}

/**
 * Collects every forbidden key path (the sensitive set) at any depth,
 * including keys nested inside array elements.
 * @param {unknown} node The document (or a subtree) to scan.
 * @param {string} prefix The dotted key path to the subtree.
 * @param {string[]} found Accumulator of offending key paths.
 */
function walkForbidden(node, prefix, found) {
  if (Array.isArray(node)) {
    node.forEach((el, i) => walkForbidden(el, `${prefix}[${i}]`, found))
    return
  }
  if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      const p = prefix ? `${prefix}.${k}` : k
      if (FORBIDDEN_KEYS.has(k)) found.push(p)
      walkForbidden(v, p, found)
    }
  }
}

/**
 * Counts that must be non-negative safe integers.
 * @param {unknown} v The value to check.
 * @returns {boolean} Whether it is a non-negative safe integer.
 */
function isCount(v) {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER
}

/**
 * True when a value is a plain object (not null, not an array) — the shape the
 * three evidence sections must carry for the green rule and the sibling render.
 * `typeof null === "object"`, so the null and array cases are excluded by name.
 * @param {unknown} v The value to check.
 * @returns {boolean} Whether it is a plain object.
 */
function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

/**
 * Applies rule 7 (the per-key shape and pattern checks) to a document,
 * naming every offending key path. This is the same source of truth the
 * emitter's patterns come from, so a re-keyed leak or a smuggled value in a
 * permitted key is caught by construction.
 * @param {Record<string, unknown>} doc The parsed artifact.
 * @returns {string[]} The offending rule names and key paths.
 */
function checkShapes(doc) {
  const v = []
  const str = (x) => typeof x === "string"
  const bool = (x) => typeof x === "boolean"
  // A task document must carry all three sections; a degraded document
  // (noTask/noJournal) is exempt from the section-shape requirement below.
  const taskDoc = !doc.noTask && !doc.noJournal
  const TOP = new Set([
    "schema",
    "generatedAt",
    "noJournal",
    "noTask",
    "task",
    "green",
    "emittedAt",
    "plan",
    "tests",
    "review",
    "waivers",
    "blocks",
    "dispatches",
    "nearMisses",
    "journal",
  ])
  for (const k of Object.keys(doc)) if (!TOP.has(k)) v.push(`unknown key ${k}`)

  if (doc.schema !== SCHEMA) v.push(`schema must be "${SCHEMA}"`)
  if (!str(doc.generatedAt) || !TS_RE.test(doc.generatedAt)) v.push("generatedAt: bad timestamp")
  if (!bool(doc.noJournal) || !bool(doc.noTask)) v.push("noJournal/noTask must be booleans")
  if (doc.task !== null && !TASK_RE.test(doc.task)) v.push(`task ${doc.task}: bad handle`)
  if (!bool(doc.green)) v.push("green must be a boolean")
  // Legacy artifacts predate `emittedAt`; the rule is conditional on the key's
  // presence so they stay valid, and `""` (a fold that saw no emit) is allowed.
  if (
    doc.emittedAt !== undefined &&
    (!str(doc.emittedAt) || (doc.emittedAt !== "" && !TS_RE.test(doc.emittedAt)))
  )
    v.push("emittedAt: bad timestamp")
  // Legacy artifacts predate `nearMisses`; like `emittedAt`, the rule is
  // conditional on the key's presence so they stay valid.
  if (doc.nearMisses !== undefined && !isCount(doc.nearMisses))
    v.push("nearMisses: must be a non-negative integer")

  for (const k of ["waivers", "blocks", "dispatches"])
    if (!isCount(doc[k])) v.push(`${k}: must be a non-negative integer`)

  const PLAN = new Set(["verdict", "marker", "at", "source", "stale"])
  if (isPlainObject(doc.plan)) {
    const p = doc.plan
    for (const k of Object.keys(p)) if (!PLAN.has(k)) v.push(`plan.${k}: unknown key`)
    if (p.verdict !== null && !PLAN_VERDICT_OK.test(p.verdict))
      v.push(`plan.verdict ${p.verdict}: not APPROVE/BLOCK/STALE`)
    if (p.marker !== null && !MARKER_OK.test(p.marker))
      v.push("plan.marker: not a canonical marker")
    // `""` (a fold that saw no plan approval) is allowed, the same allowance
    // `tests.at` has: absent evidence degrades, it does not invalidate the
    // document the emitter just wrote.
    if (!str(p.at) || (p.at !== "" && !TS_RE.test(p.at))) v.push("plan.at: bad timestamp")
    if (p.source !== null && !SOURCE_OK.test(p.source))
      v.push(`plan.source ${p.source}: not a provenance literal`)
    if (!bool(p.stale)) v.push("plan.stale must be a boolean")
  } else if (taskDoc) {
    v.push("plan: must be a plain object")
  }

  const TESTS = new Set(["result", "marker", "at", "verified", "mode", "exitZeroRuns"])
  if (isPlainObject(doc.tests)) {
    const t = doc.tests
    for (const k of Object.keys(t)) if (!TESTS.has(k)) v.push(`tests.${k}: unknown key`)
    if (t.result !== null && !TEST_RESULT_OK.test(t.result))
      v.push(`tests.result ${t.result}: not PASS/FAIL`)
    if (t.marker !== null && !MARKER_OK.test(t.marker))
      v.push("tests.marker: not a canonical marker")
    // `""` (a fold that saw no gate marker) is allowed, the same allowance
    // `emittedAt` has: absent evidence degrades, it does not invalidate the
    // document the emitter just wrote.
    if (!str(t.at) || (t.at !== "" && !TS_RE.test(t.at))) v.push("tests.at: bad timestamp")
    if (t.verified !== null && t.verified !== undefined && !bool(t.verified))
      v.push("tests.verified must be a boolean")
    if (t.mode !== null && t.mode !== undefined && !GATE_MODE_OK.test(t.mode))
      v.push(`tests.mode ${t.mode}: not a gate-evidence mode`)
    if (!isCount(t.exitZeroRuns)) v.push("tests.exitZeroRuns: must be a non-negative integer")
  } else if (taskDoc) {
    v.push("tests: must be a plain object")
  }

  const REV = new Set(["approves", "expected"])
  if (isPlainObject(doc.review)) {
    for (const k of Object.keys(doc.review)) if (!REV.has(k)) v.push(`review.${k}: unknown key`)
    if (!isCount(doc.review.approves)) v.push("review.approves: must be a non-negative integer")
    if (!isCount(doc.review.expected)) v.push("review.expected: must be a non-negative integer")
  } else if (taskDoc) {
    v.push("review: must be a plain object")
  }

  const J = new Set(["files", "lines", "head"])
  if (doc.journal && typeof doc.journal === "object" && !Array.isArray(doc.journal)) {
    for (const k of Object.keys(doc.journal)) if (!J.has(k)) v.push(`journal.${k}: unknown key`)
    // `files` is the legacy file-provenance list: the emitter no longer
    // writes it (the journal has no files to name), but committed artifacts
    // that predate the database journal stay valid.
    if (doc.journal.files !== undefined) {
      if (!Array.isArray(doc.journal.files)) v.push("journal.files must be a list")
      else
        for (const f of doc.journal.files)
          if (!JOURNAL_FILE_OK.test(f)) v.push(`journal.files ${f}: bad basename`)
    }
    if (!isCount(doc.journal.lines)) v.push("journal.lines: must be a non-negative integer")
    if (doc.journal.head !== null && !HEAD_RE.test(doc.journal.head))
      v.push("journal.head: bad sha")
  }

  return v
}

/**
 * Walks every object except `plan`/`tests` and flags a `marker` key there: a
 * marker is legitimate payload under those two keys only, so a marker anywhere
 * else is an unknown key, not a leak (the six forbidden names are a separate
 * rule).
 * @param {unknown} node The subtree to scan (plan/tests are pruned by the caller).
 * @param {string} prefix The dotted key path to the subtree.
 * @param {string[]} found Accumulator of offending key paths.
 */
function walkMarkerKeys(node, prefix, found) {
  if (Array.isArray(node)) {
    node.forEach((el, i) => walkMarkerKeys(el, `${prefix}[${i}]`, found))
    return
  }
  if (node && typeof node === "object") {
    for (const [k, val] of Object.entries(node)) {
      const p = prefix ? `${prefix}.${k}` : k
      if (k === "marker") found.push(`${p}: marker key outside plan/tests`)
      walkMarkerKeys(val, p, found)
    }
  }
}

/**
 * Re-renders a validated document and requires a byte match against the
 * sibling `.md` next to the artifact. The emitter is deterministic and shares
 * this render function, so a hand-edited or re-keyed markdown body fails.
 * @param {Record<string, unknown>} doc The parsed artifact.
 * @param {string} jsonPath The artifact path (to locate the sibling).
 * @returns {string[]} The violation names (empty when the sibling matches).
 */
function checkSiblingMd(doc, jsonPath) {
  const dir = path.dirname(jsonPath)
  const base = path.basename(jsonPath)
  const mdPath = path.join(dir, base.replace(/\.json$/, "") + ".md")
  let sibling
  try {
    sibling = fs.readFileSync(mdPath, "utf8")
  } catch {
    sibling = null
  }
  if (sibling === null) return ["sibling markdown missing"]
  // The emitter always writes the render plus a trailing newline, so the byte
  // match includes it: a hand-trimmed or re-keyed body fails.
  return sibling === render(doc) + "\n" ? [] : ["sibling markdown does not match"]
}

/**
 * Applies every `--validate` rule to a parsed document in order, naming each
 * failing rule. The emitted document always passes: the rules are the emitter
 * contract made checkable. The green rule recomputes from the document's own
 * fields (its `review` section is self-describing), not from local config.
 * @param {Record<string, unknown>} doc The parsed artifact.
 * @param {string} jsonPath The artifact path.
 * @returns {string[]} The failing rule names (empty when the artifact is valid).
 */
function validateDoc(doc, jsonPath) {
  const v = []
  if (doc.schema !== SCHEMA) v.push(`rule1: schema must be "${SCHEMA}"`)
  if (doc.noTask) {
    if (doc.task !== null) v.push("rule2: noTask requires task null")
  } else if (typeof doc.task !== "string" || !TASK_RE.test(doc.task)) {
    v.push("rule2: task is not a t-<8 hex> handle")
  }
  if (doc.noJournal) {
    if (doc.journal && doc.journal.head !== null)
      v.push("rule3: noJournal requires journal.head null")
  } else if (
    doc.journal == null ||
    typeof doc.journal.head !== "string" ||
    !HEAD_RE.test(doc.journal.head)
  ) {
    v.push("rule3: journal.head is not a sha256:<12 hex> value")
  }
  if (typeof doc.green !== "boolean") {
    v.push("rule4: green must be a boolean")
  } else if (!doc.noTask && !doc.noJournal) {
    // The green rule reads plan.verdict / tests.result / review.approves, so it
    // runs only when all three sections are plain objects. `typeof null ===
    // "object"` would otherwise let a null section reach the rule and throw; a
    // non-object section is named by rule7 (checkShapes) instead, so rule4
    // never crashes and never silently skips on a task document.
    if (isPlainObject(doc.plan) && isPlainObject(doc.tests) && isPlainObject(doc.review)) {
      const re = greenRule(doc.plan, doc.tests, doc.review)
      if (doc.green !== re)
        v.push("rule4: green does not match the rule recomputed from the document")
    }
  }
  const forbidden = []
  walkForbidden(doc, "", forbidden)
  for (const p of forbidden) v.push(`rule5: forbidden key ${p}`)
  const shapes = checkShapes(doc)
  if (shapes.length) v.push(`rule7: ${shapes.join("; ")}`)
  const strayMarkers = []
  walkMarkerKeys({ ...doc, plan: undefined, tests: undefined }, "", strayMarkers)
  for (const p of strayMarkers) v.push(`rule6: ${p}`)
  // The sibling re-render reads plan/tests/review fields, so it runs only when
  // those sections are plain objects; a malformed section is already named by
  // rule7, and re-rendering it would throw rather than report.
  if (
    !doc.noTask &&
    !doc.noJournal &&
    isPlainObject(doc.plan) &&
    isPlainObject(doc.tests) &&
    isPlainObject(doc.review)
  ) {
    v.push(...checkSiblingMd(doc, jsonPath))
  }
  return v
}

/**
 * Parses the evidence arguments. Recognizes --task, --format, --out,
 * --validate, --emit-if-stale, --hook, and --help; a conflict or an unknown
 * flag throws (exit 2).
 * @param {string[]} argv Arguments after the `evidence` subcommand.
 * @returns {{ task: string | null, format: string, out: string | null, validate: string | null, emitIfStale: boolean, hook: string | null, help: boolean }} Parsed flags.
 */
function parseArgs(argv) {
  const flags = {
    task: null,
    format: "json",
    out: null,
    validate: null,
    emitIfStale: false,
    hook: null,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const val = () => {
      const v = argv[++i]
      if (v === undefined) throw new Error(`missing value for ${a}`)
      return v
    }
    if (a === "--task") flags.task = val()
    else if (a === "--format") flags.format = val()
    else if (a === "--out") flags.out = val()
    else if (a === "--validate") flags.validate = val()
    else if (a === "--hook") flags.hook = val()
    else if (a === "--emit-if-stale") flags.emitIfStale = true
    else if (a === "--help") flags.help = true
    else throw new Error(`unknown argument "${a}"`)
  }
  if (flags.out !== null && flags.validate !== null)
    throw new Error("--out and --validate are mutually exclusive")
  if (flags.emitIfStale) {
    if (flags.out === null) throw new Error("--emit-if-stale requires --out")
    // A `--validate` conflict is already rejected by the --out/--validate
    // exclusion above (the flag requires --out).
  }
  if (flags.task !== null && !REPLAY_SESSION_RE.test(flags.task) && flags.task !== "latest")
    throw new Error(`unknown task "${flags.task}"`)
  if (flags.format !== "json" && flags.format !== "markdown")
    throw new Error(`unknown format "${flags.format}"`)
  return flags
}

/**
 * Runs the `--validate` path: parse the committed artifact, apply every rule,
 * and report each failing rule on stderr. Writes nothing.
 * @param {string} jsonPath The artifact path.
 * @returns {Promise<number>} The process exit code (0 valid, 1 invalid).
 */
async function runValidate(jsonPath) {
  let raw
  try {
    raw = fs.readFileSync(jsonPath, "utf8")
  } catch {
    process.stderr.write(`cannot read ${jsonPath}\n`)
    return 1
  }
  let doc
  try {
    doc = JSON.parse(raw)
  } catch {
    process.stderr.write(`${jsonPath} is not valid JSON\n`)
    return 1
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    process.stderr.write(`${jsonPath} is not a JSON object\n`)
    return 1
  }
  const problems = validateDoc(doc, jsonPath)
  if (problems.length === 0) {
    process.stdout.write(`OK: ${basePath(jsonPath)} is a valid turnstile-evidence/v1 document\n`)
    return 0
  }
  for (const p of problems) process.stderr.write(`invalid: ${p}\n`)
  return 1
}

/**
 * The base name of a path (for the validation OK line).
 * @param {string} p A file path.
 * @returns {string} The base name.
 */
function basePath(p) {
  return path.basename(p)
}

/**
 * Mirrors the artifact JSON to `<mirrorDir>/<sessionID>/evidence.json` beside
 * the family the emit actually used (the OpenCode family's sessions dir, or
 * the Claude Code adapter's dedicated evidence directory), so the published
 * bytes are co-located with the journal that produced them. Best-effort and
 * fail-open: a failure writes one stderr note and never affects the exit
 * code.
 * @param {string | null} mirrorDir The family directory to mirror under, or
 *     null when the emit append failed (the mirror is skipped: an artifact
 *     must never land in a family tree its emit row did not reach).
 * @param {string} sessionID The task's parent session ID.
 * @param {Record<string, unknown>} doc The document to mirror.
 */
function mirrorArtifact(mirrorDir, sessionID, doc) {
  if (mirrorDir === null) return
  try {
    const mirror = path.join(mirrorDir, sessionID, "evidence.json")
    fs.mkdirSync(path.dirname(mirror), { recursive: true })
    fs.writeFileSync(mirror, JSON.stringify(doc, null, 2) + "\n")
  } catch (e) {
    process.stderr.write(
      `evidence: could not mirror the artifact: ${e instanceof Error ? e.message : String(e)}\n`,
    )
  }
}

/**
 * Writes the document per `--out`/`--format`, creating the destination
 * directory. For a `.json` out path the sibling `.md` is written too (the
 * posted body); otherwise only the requested format is written. A task
 * document (`task !== null`) is additionally mirrored beside the family the
 * emit used; a degraded document mirrors nothing.
 * @param {string} out The `--out` path.
 * @param {string} format The `--format` value.
 * @param {Record<string, unknown>} doc The document to write.
 * @param {string | null} mirrorDir The family directory to mirror under, or
 *     null to skip the mirror (the emit append failed).
 * @param {string | null} sessionID The task's parent session ID, or null.
 * @returns {Promise<number>} The process exit code (0 written, 1 on failure).
 */
async function writeOut(out, format, doc, mirrorDir, sessionID) {
  try {
    const dir = path.dirname(out)
    fs.mkdirSync(dir, { recursive: true })
    const isJson = out.endsWith(".json")
    if (isJson) {
      fs.writeFileSync(out, JSON.stringify(doc, null, 2) + "\n")
      const md = out.slice(0, -".json".length) + ".md"
      fs.writeFileSync(md, render(doc) + "\n")
    } else {
      const text = format === "json" ? JSON.stringify(doc, null, 2) + "\n" : render(doc) + "\n"
      fs.writeFileSync(out, text)
    }
    if (doc.task !== null && sessionID !== null) mirrorArtifact(mirrorDir, sessionID, doc)
    return 0
  } catch (e) {
    process.stderr.write(`cannot write ${out}: ${e instanceof Error ? e.message : String(e)}\n`)
    return 1
  }
}

/**
 * Appends one chained `event:"emit"` journal row for an artifact write. The
 * row routes to the task's own family (the session-keyed family the task's
 * rows live in), stamped with the task rows' harness so a Claude Code task's
 * emit lands under the CC data key. The epoch cadence is the configured
 * `tamperEvidence.epochEntries` (the same key the plugin's journaler reads).
 * Fail-open: an append failure writes a one-line stderr note and the artifact
 * is still emitted (without a fresh `emittedAt`).
 * @param {object | null} db The opened journal database (null when the open
 *     failed: the emit is skipped, the artifact still renders).
 * @param {string} home The turnstile home (the mirror target's base).
 * @param {string} sessionID The task's parent session ID.
 * @param {number} epochEntries The configured epoch-close cadence.
 * @param {string | null} harness The task rows' harness data key (resolved
 *     once by the caller and shared with the bundle row; null skips the
 *     append).
 * @returns {string | null} The mirror directory the emit used, or null when
 *     the append failed.
 */
function journalEmit(db, home, sessionID, epochEntries, harness) {
  if (db === null || harness === null) return null
  try {
    const appended = appendChainedEntry(
      db.store,
      harness,
      sessionID,
      {
        type: "evidence",
        event: "emit",
        sessionID,
      },
      epochEntries,
    )
    if (!appended) {
      process.stderr.write("evidence: could not journal the emit event\n")
      return null
    }
  } catch (e) {
    process.stderr.write(
      `evidence: could not journal the emit event: ${e instanceof Error ? e.message : String(e)}\n`,
    )
    return null
  }
  return mirrorDirFor(home)
}

/**
 * Reads the harness data key of a task's first row (the adapter whose rows
 * the task lives in), defaulting to the OpenCode harness for a task with no
 * rows yet.
 * @param {object} store The storage port to read through.
 * @param {string} sessionID The task's parent session ID.
 * @returns {string} The harness data key.
 */
function harnessOfTask(store, sessionID) {
  const rows = store.readEntries({ sessionID })
  return typeof rows[0]?.harness === "string" ? rows[0].harness : "opencode"
}

/**
 * Resolves a task's harness data key, degrading to null: a closed database
 * or an unreadable store yields a harness-less emit, which journals and
 * records nothing (the same fail-open shape the emit path's inline lookup
 * had before the fresh-skip path needed the lookup too).
 * @param {object | null} db The opened journal database (null when the open
 *     failed).
 * @param {string} sessionID The task's parent session ID.
 * @returns {string | null} The harness data key, or null when unresolvable.
 */
function harnessOfTaskOrNull(db, sessionID) {
  if (db === null) return null
  try {
    return harnessOfTask(db.store, sessionID)
  } catch {
    return null
  }
}

/**
 * Records one evidence bundle row for an artifact write: the row shape and
 * the content addressing are the plain-JS twin of
 * src/journal/evidence-store.ts (scripts cannot import TS); the convention
 * is pinned by tests/cli/evidence-cli.test.ts, which recomputes the bundle
 * ID through src/journal/chain.ts. The insert and the record stamp run
 * inside one `withImmediateWrite` unit, so a concurrent emitter recording
 * the same bundle waits on the write lock and then no-ops on the primary
 * key. An artifact write is the record: the row records the document as
 * written and is stamped recorded at the write time. Fail-open: a failure
 * writes a one-line stderr note and never affects the exit code.
 * @param {object | null} db The opened journal database (null when the open
 *     failed: nothing is recorded).
 * @param {string} harness The task rows' harness data key.
 * @param {string} sessionID The task's parent session ID.
 * @param {Record<string, unknown>} doc The artifact document as written.
 * @returns {void}
 */
function recordBundleRow(db, harness, sessionID, doc) {
  if (db === null) return
  try {
    const recordedAt = new Date().toISOString()
    const docJson = canonicalJson(doc)
    const row = {
      harness,
      sessionID,
      bundleID: sha256Hex16(docJson),
      createdAt: typeof doc.generatedAt === "string" ? doc.generatedAt : recordedAt,
      recordedAt,
      doc: docJson,
    }
    db.store.withImmediateWrite((tx) => {
      tx.recordEvidence(row)
      tx.markEvidenceRecorded(harness, sessionID, row.bundleID, recordedAt)
    })
  } catch (e) {
    process.stderr.write(
      `evidence: could not record the bundle row: ${e instanceof Error ? e.message : String(e)}\n`,
    )
  }
}

/**
 * Resolves the mirror directory: the OpenCode family's sessions dir under
 * the turnstile home (the artifact copy's fixed location; the database has
 * no per-tree family directories to co-locate with).
 * @param {string} home The turnstile home.
 * @returns {string} The mirror directory.
 */
function mirrorDirFor(home) {
  return path.join(home, "opencode", "sessions")
}

/**
 * Builds one task's window from a session-tree-scoped read: the fold entries
 * are the scoped stream's rows whose `sessionID` is the task's (the fold stays
 * parent-keyed: child rows count into `journal.lines` but never into the
 * fold), and `journal.head` is the scoped stream's last row's chain hash (the
 * session-tree tail).
 * @param {{ entries: Record<string, unknown>[], headHash: string | null }} scoped
 *     The scoped read result.
 * @param {string} sid The task's parent session ID.
 * @param {number} bar The reviewer ensemble bar.
 * @returns {{ entries: Record<string, unknown>[], head: string | null,
 *     expected: number, lines: number }} The window.
 */
function taskWindow(scoped, sid, bar) {
  const entries = scoped.entries.filter((e) => e.sessionID === sid)
  return {
    entries,
    head: scoped.headHash,
    expected: bar,
    lines: scoped.entries.length,
  }
}

/**
 * Scans the raw argv for the requested `--format` value without full
 * parsing: the usage-error path runs before (or despite) a successful parse,
 * so an unknown flag later in the line must not mask the format decision
 * that decides whether the error envelope goes to stdout.
 * @param {string[]} argv Arguments after the `evidence` subcommand.
 * @returns {string} The requested format ("json" when absent or malformed).
 */
function requestedFormat(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--format" && i + 1 < argv.length) return argv[i + 1]
    if (typeof argv[i] === "string" && argv[i].startsWith("--format=")) {
      return argv[i].slice("--format=".length)
    }
  }
  return "json"
}

/**
 * The newest parseable journaled timestamp in a document: the max of
 * `plan.at`, `tests.at`, and `emittedAt` (the same triple the CI posting
 * job reads). Unparseable or absent values are skipped; when none parses, the
 * caller conservatively treats the badge as stale.
 * @param {Record<string, unknown>} doc The evidence document.
 * @returns {string | null} The newest timestamp string, or null.
 */
function docNewestTs(doc) {
  const candidates = [doc?.emittedAt, doc?.plan?.at, doc?.tests?.at]
  let newest = null
  for (const c of candidates) {
    if (typeof c !== "string" || c === "" || Number.isNaN(Date.parse(c))) continue
    if (newest === null || Date.parse(c) > Date.parse(newest)) newest = c
  }
  return newest
}

/**
 * The committer date of the latest non-evidence commit, walking back from
 * HEAD in `cwd` (bounded at MAX_WALK). A commit is evidence-only iff its
 * file list is non-empty and every path is under `.turnstile/`; the walk
 * stops at the first non-evidence commit. Fallbacks are conservative (the
 * caller emits): git absent or any git failure returns null; a walk
 * exhausted at the bound with only evidence-only commits returns null too
 * (conservative emit); an empty file list is treated as non-evidence.
 *
 * Deliberate divergence from the CI posting job, which falls back to the
 * head date when its walk is exhausted: a notice is informational, so the
 * head date only risks a spurious notice. Locally the head date would be
 * the head evidence commit's own date, never older than the `emittedAt`
 * that commit carried, so the comparison could never decide "fresh" again
 * and every boundary would re-emit and stack a commit without end. Do not
 * mirror the CI fallback here.
 *
 * @param {string} cwd The working directory the git command runs in.
 * @returns {string | null} The committer date (ISO-strict), or null when
 *     git state cannot be determined.
 */
function latestNonEvidenceCommitDate(cwd) {
  let out
  try {
    out = cp.execFileSync(
      "git",
      ["log", `-${MAX_WALK}`, "--date=iso-strict", "--format=%H %cI", "--name-only", "HEAD"],
      { cwd, encoding: "utf8" },
    )
  } catch {
    return null
  }
  let current = null
  const commits = []
  // git log separates the header from the file list with one blank line but
  // puts no blank line before the next commit's header, so headers are
  // recognized by shape (40-hex sha, space, ISO date), not by position.
  const headerRe = /^[0-9a-f]{40} (\S+)$/
  for (const line of out.split("\n")) {
    if (line === "") continue
    const m = line.match(headerRe)
    if (m !== null) {
      if (current !== null) commits.push(current)
      current = { date: m[1], files: [] }
    } else if (current !== null) {
      current.files.push(line)
    }
  }
  if (current !== null) commits.push(current)
  if (commits.length === 0) return null
  for (const c of commits) {
    if (c.files.length === 0) return c.date
    if (!c.files.every((f) => f.startsWith(EVIDENCE_PREFIX))) return c.date
  }
  // Walk exhausted on evidence-only commits: undecidable, so the caller
  // conservatively emits (see the divergence note in the doc comment above).
  return null
}

/**
 * The `--emit-if-stale` gate: true when the document's newest journaled
 * timestamp is not older than the latest non-evidence commit, so the write
 * is skipped (one stdout line, nothing written or journaled). Any
 * undecidable case (no parseable timestamp, git failure) returns false: the
 * caller emits, which is always safe.
 * @param {Record<string, unknown>} doc The document the emit would write.
 * @param {string} cwd The working directory the git walk runs in.
 * @returns {boolean} True when the badge is fresh and the emit is skipped.
 */
function badgeIsFresh(doc, cwd) {
  const ts = docNewestTs(doc)
  if (ts === null) return false
  const compared = latestNonEvidenceCommitDate(cwd)
  if (compared === null || Number.isNaN(Date.parse(compared))) return false
  if (Date.parse(ts) < Date.parse(compared)) return false
  process.stdout.write(
    `evidence: fresh (newest journaled ${ts} is not older than the latest ` +
      `non-evidence commit ${compared}); not re-emitting\n`,
  )
  return true
}

/**
 * The journal-head clause `render` appends to its third line, and the only
 * rendered text that drifts between a committed artifact and a fresh build
 * (each re-affirmation emit row moves the head without an artifact rewrite).
 */
const RENDERED_HEAD_CLAUSE = / · journal head `sha256:[0-9a-f]{12}`/

/**
 * Copies a document without its volatile fields: `generatedAt` is the write's
 * wall clock, and `emittedAt` plus the journal head/lines advance with every
 * re-affirmation emit row the skip path itself appends (each run's row moves
 * them without an artifact rewrite, so comparing them would re-emit on every
 * other run). What remains is the substantive projection a committed
 * artifact must match for the fresh-skip to be truthful.
 * @param {Record<string, unknown>} doc The document to project.
 * @returns {Record<string, unknown>} The substantive projection.
 */
function substantiveProjection(doc) {
  const rest = { ...doc }
  delete rest.generatedAt
  delete rest.emittedAt
  delete rest.journal
  return rest
}

/**
 * Masks the rendered journal-head clause on both sides of a markdown
 * comparison, so the volatile head cannot force a re-emit.
 * @param {string} text The rendered body (or the file's bytes).
 * @returns {string} The text without the head clause.
 */
function stripRenderedHead(text) {
  return text.replace(RENDERED_HEAD_CLAUSE, "")
}

/**
 * Compares a fresh document's substantive projection against a parsed JSON
 * artifact. Field-by-field via the canonical form, so a key-order difference
 * never reads as drift.
 * @param {Record<string, unknown>} doc The freshly built document.
 * @param {string} text The artifact file's bytes.
 * @returns {boolean | null} True/false on a decided comparison, null when
 *     the artifact does not parse to an object (the caller re-emits).
 */
function jsonArtifactMatches(doc, text) {
  try {
    const onDisk = JSON.parse(text)
    if (onDisk === null || typeof onDisk !== "object" || Array.isArray(onDisk)) return null
    return (
      canonicalJson(substantiveProjection(doc)) === canonicalJson(substantiveProjection(onDisk))
    )
  } catch {
    return null // an unparseable artifact fails toward a full re-emit
  }
}

/**
 * Decides whether the artifact at `out` already carries the fresh document's
 * substantive projection, so the `--emit-if-stale` skip is truthful: the
 * re-affirmation row it journals asserts the on-disk bundle reflects the
 * journal's current state, not just git freshness. A `.json` artifact is
 * parsed and projected; any other artifact is compared against the fresh
 * render with the volatile journal-head clause masked on both sides. A
 * missing, unreadable, or unparseable artifact fails toward a full re-emit,
 * never toward a skip.
 * @param {Record<string, unknown>} doc The freshly built document.
 * @param {string} out The artifact path (--out).
 * @returns {boolean} True when the artifact matches and the skip may stand.
 */
function artifactMatchesProjection(doc, out) {
  let text
  try {
    text = fs.readFileSync(out, "utf8")
  } catch {
    return false // missing or unreadable: re-emit
  }
  if (out.endsWith(".json")) {
    return jsonArtifactMatches(doc, text) === true
  }
  const expected = render({ ...doc, journal: { ...doc.journal, head: null } })
  return stripRenderedHead(text) === stripRenderedHead(expected)
}

/**
 * The fresh-skip path: the on-disk artifact already carries the journal's
 * substantive state, so the write is skipped and one re-affirmation emit row
 * is journaled (the signal the landing gate's freshness arm reads). The row
 * is the path's entire effect, so a degraded window that drops it must be
 * checkable: the command exits 1 after the append's own stderr note, while
 * the success path exits 0.
 * @param {object | null} db The opened journal database.
 * @param {string} home The turnstile home.
 * @param {string} taskSid The task's parent session ID.
 * @param {number} epochEntries The configured epoch-close cadence.
 * @param {string | null} harness The task rows' harness data key.
 * @returns {number} 0 when the re-affirmation row landed, 1 when it did not.
 */
function reaffirmSkip(db, home, taskSid, epochEntries, harness) {
  if (journalEmit(db, home, taskSid, epochEntries, harness) !== null) return 0
  process.stderr.write(
    "evidence: the re-affirmation emit row could not be journaled " +
      "(a degraded database window); the artifact was left unchanged\n",
  )
  return 1
}

/**
 * Entry point. Parses args, resolves the journal, selects the task, folds and
 * renders the document, and prints or writes it (or validates, when given).
 * @param {string[]} argv Arguments after the `evidence` subcommand.
 * @returns {Promise<number>} The process exit code.
 */
async function main(argv) {
  let flags
  try {
    flags = parseArgs(argv)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    // The default format is json, so the error envelope goes to stdout
    // unless markdown was explicitly requested.
    if (requestedFormat(argv) !== "markdown") emitJsonError("evidence", "usage", msg)
    process.stderr.write(`${msg}\n`)
    process.stderr.write(USAGE.replace(/^/gm, "  ") + "\n")
    return 2
  }
  if (flags.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }

  const { home, tailLines, reviewEnsemble, reviewEnsembleSize, epochEntries } =
    resolveEvidenceConfig(process.env)
  const bar = ensembleBar(reviewEnsemble, reviewEnsembleSize)
  // The emitter's session id, when the environment provides a well-shaped
  // one: the OpenCode host variable first, then the Claude Code adapter's
  // (a UUID `CLAUDE_CODE_SESSION_ID` is already in the shared shape). An
  // absent or ill-shaped value is null (fail-open: interactive `latest`
  // falls back to the global tail scan; a `--hook` emit skips instead).
  const emitter = emitterSessionId()

  if (flags.validate !== null) {
    return runValidate(flags.validate)
  }

  let db = null
  let dbOpenError = false
  try {
    db = openScriptsDatabase(process.env, home)
  } catch (e) {
    // Fail-open either way (every path degrades honestly), but a database
    // file that exists and cannot be opened must surface the open error's
    // guidance instead of a misleading unknown-task note downstream. This is
    // the one print point; emitExplicitTask suppresses its unknown-task note
    // through the flag.
    const msg = unopenableDatabaseMessage(process.env, home, e)
    if (msg !== null) {
      dbOpenError = true
      process.stderr.write(`${msg}\n`)
    }
  }
  try {
    const taskArg = flags.task ?? "latest"
    // An explicit task reads only that session's tree (no global scan), so a
    // quiet session's rows are emitted even when a hot tail evicted them.
    // Each emit is awaited before returning so the bundle row it records on
    // success lands before the finally closes the database.
    if (taskArg !== "latest") {
      return await emitExplicitTask(flags, db, home, taskArg, bar, epochEntries, dbOpenError)
    }
    // A hook-fired emit never scans the global tail (#605): without a
    // well-shaped emitter id it skips and journals the skip reason instead.
    if (flags.hook !== null && emitter === null) {
      return emitHookSkip(db, flags.hook, epochEntries)
    }
    if (emitter !== null) {
      return await emitEmitterTask(flags, db, home, emitter, bar, epochEntries)
    }
    return await emitLatestTask(flags, db, home, tailLines, bar, epochEntries)
  } finally {
    db?.close()
  }
}

/**
 * Emits one task's window: the shared artifact-write path (staleness gate,
 * emit journaling, tree re-read) and the stdout path. An artifact write
 * journals one emit event, then the tree is re-read so the emit row is
 * inside the folded window and `journal.head` reflects the post-append tail;
 * a re-read that comes back empty keeps the pre-append window (fail-open).
 * A `--emit-if-stale` run whose badge reads fresh skips the artifact write
 * only when the on-disk artifact still carries the fresh document's
 * substantive projection (a journal state change after the last emit makes
 * the projections differ and falls through to the full re-emit below, so the
 * re-affirmation row lands only when the committed bundle really reflects
 * current journal state). The skip still journals the emit event: the row is
 * the re-affirmation signal
 * the landing gate's freshness arm reads, so a state change journaled after
 * the last real emit is clearable by the prescribed recovery command. A
 * successful artifact write also records one content-addressed evidence
 * bundle row (the document as written, push-stamped in the same write unit);
 * the stdout path journals nothing.
 * @param {{ out: string | null, emitIfStale: boolean, format: string }} flags
 *     The parsed flags.
 * @param {object | null} db The opened journal database.
 * @param {string} home The turnstile home.
 * @param {string} taskSid The task's parent session ID.
 * @param {{ entries: Record<string, unknown>[], head: string | null, expected: number, lines: number }} window
 *     The task's folded window.
 * @param {number} bar The reviewer ensemble bar.
 * @param {number} epochEntries The configured epoch-close cadence.
 * @returns {Promise<number>} The process exit code (0 written or skipped,
 *     1 degraded re-affirmation, 3 volatile-only refresh).
 */
async function emitTaskWindow(flags, db, home, taskSid, window, bar, epochEntries) {
  if (flags.out !== null) {
    const harness = harnessOfTaskOrNull(db, taskSid)
    let volatileOnly = false
    if (flags.emitIfStale) {
      const fresh = buildDoc(window, taskSid)
      // Projection first: a mismatch must fall through to the full re-emit
      // before badgeIsFresh prints its "not re-emitting" line.
      volatileOnly = artifactMatchesProjection(fresh, flags.out)
      if (volatileOnly && badgeIsFresh(fresh, process.cwd())) {
        return reaffirmSkip(db, home, taskSid, epochEntries, harness)
      }
    }
    const mirrorDir = journalEmit(db, home, taskSid, epochEntries, harness)
    const reread = readTaskTree(db, taskSid)
    if (reread.entries.length > 0) window = taskWindow(reread, taskSid, bar)
    const doc = buildDoc(window, taskSid)
    const written = await emit(flags, doc, mirrorDir, taskSid)
    if (written === 0 && harness !== null) recordBundleRow(db, harness, taskSid, doc)
    if (written !== 0) return written
    if (volatileOnly) {
      process.stdout.write(
        "evidence: volatile-only refresh (the substantive projection already " +
          "matches; only generatedAt, emittedAt, and the journal fields moved)\n",
      )
      return 3
    }
    return 0
  }
  return emit(flags, buildDoc(window, taskSid), mirrorDirFor(home), taskSid)
}

/**
 * Emits one explicit task's document. An explicit id that names no session is
 * an input error (exit 2), not an empty result: it fails loudly so a mistyped
 * id is never mistaken for "no task".
 * @param {{ out: string | null, emitIfStale: boolean, format: string }} flags
 *     The parsed flags.
 * @param {object | null} db The opened journal database.
 * @param {string} home The turnstile home.
 * @param {string} taskArg The explicit task session ID.
 * @param {number} bar The reviewer ensemble bar.
 * @param {number} epochEntries The configured epoch-close cadence.
 * @param {boolean} dbOpenError Whether the database is present but could not
 *     be opened (its guidance is already on stderr from main's open, so the
 *     misleading unknown-task note is suppressed).
 * @returns {Promise<number>} The process exit code.
 */
async function emitExplicitTask(flags, db, home, taskArg, bar, epochEntries, dbOpenError) {
  const scoped = readTaskTree(db, taskArg)
  if (scoped.entries.length === 0) {
    if (!dbOpenError) process.stderr.write(`unknown task "${taskArg}"\n`)
    process.stderr.write(USAGE.replace(/^/gm, "  ") + "\n")
    return 2
  }
  return emitTaskWindow(
    flags,
    db,
    home,
    taskArg,
    taskWindow(scoped, taskArg, bar),
    bar,
    epochEntries,
  )
}

/**
 * Emits the emitter-scoped `latest` document (a well-shaped
 * OPENCODE_SESSION_ID): the emitting session's own tree, with the
 * `child-edge` parent resolution for parity with the global path (the fold
 * rows are parent-keyed). A session with no journaled rows emits `noTask`
 * rather than a foreign task.
 * @param {{ out: string | null, emitIfStale: boolean, format: string }} flags
 *     The parsed flags.
 * @param {object | null} db The opened journal database.
 * @param {string} home The turnstile home.
 * @param {string} emitter The emitting session ID.
 * @param {number} bar The reviewer ensemble bar.
 * @param {number} epochEntries The configured epoch-close cadence.
 * @returns {Promise<number>} The process exit code.
 */
async function emitEmitterTask(flags, db, home, emitter, bar, epochEntries) {
  const scoped = readTaskTree(db, emitter)
  if (scoped.entries.length === 0) {
    const doc = emptyDoc({
      noJournal: false,
      noTask: true,
      lines: 0,
      head: null,
      expected: bar,
    })
    // A degraded emit with --out would overwrite a previously good committed
    // artifact with a red, task-null document. Print to stdout instead: the
    // caller sees the honest noTask signal, and the artifact file is left
    // byte-unchanged. The explicit `--task` path is untouched.
    return emitDegraded(flags, doc, mirrorDirFor(home))
  }
  let taskSid = emitter
  for (const e of scoped.entries) {
    if (
      e.type === "child-edge" &&
      e.sessionID === emitter &&
      typeof e.parent === "string" &&
      REPLAY_SESSION_RE.test(e.parent)
    ) {
      taskSid = e.parent
      break
    }
  }
  const window = taskWindow(readTaskTree(db, taskSid), taskSid, bar)
  return emitTaskWindow(flags, db, home, taskSid, window, bar, epochEntries)
}

/**
 * Resolves the emitting session's id from the environment: the OpenCode host
 * variable when well-shaped, else the Claude Code adapter's (a UUID
 * `CLAUDE_CODE_SESSION_ID` sanitizes to itself, so the raw value already
 * matches the shared shape rule). An absent or ill-shaped value is null.
 * @returns {string | null} The well-shaped emitter session id, or null.
 */
function emitterSessionId() {
  for (const raw of [process.env.OPENCODE_SESSION_ID, process.env.CLAUDE_CODE_SESSION_ID]) {
    if (typeof raw === "string" && REPLAY_SESSION_RE.test(raw)) return raw
  }
  return null
}

/**
 * The hook-mode skip path: a git-hook-fired emit with no well-shaped emitter
 * id writes nothing and journals one `event:"skip"` row in the shared family
 * (no session id, so the row is fold-inert for gate state), instead of
 * falling back to the global journal tail (#605: a hook badge commit must
 * never project another session's task). Fail-open: a journal failure is a
 * one-line stderr note and the exit code stays 0, so the git operation is
 * never blocked.
 * @param {object | null} db The opened journal database (null: the append
 *     cannot land, one stderr note is written instead).
 * @param {string} hook The hook name the emitter was invoked with.
 * @param {number} epochEntries The configured epoch-close cadence.
 * @returns {number} The process exit code (always 0).
 */
function emitHookSkip(db, hook, epochEntries) {
  if (db === null) {
    process.stderr.write("evidence: could not journal the hook skip event\n")
  } else {
    try {
      const appended = appendChainedEntry(
        db.store,
        "opencode",
        "shared",
        { type: "evidence", event: "skip", reason: "no-emitter-session", hook },
        epochEntries,
      )
      if (!appended) {
        process.stderr.write("evidence: could not journal the hook skip event\n")
      }
    } catch (e) {
      process.stderr.write(
        `evidence: could not journal the hook skip event: ${e instanceof Error ? e.message : String(e)}\n`,
      )
    }
  }
  process.stderr.write(
    `evidence: hook ${hook} skipped: no emitting session id; not falling back to the global journal tail\n`,
  )
  return 0
}

/**
 * Emits the global-tail `latest` document (no well-shaped emitter id): the
 * newest session in the tail names the task, resolved through `child-edge`
 * rows to its parent. An empty database emits the noJournal document.
 * @param {{ out: string | null, emitIfStale: boolean, format: string }} flags
 *     The parsed flags.
 * @param {object | null} db The opened journal database.
 * @param {string} home The turnstile home.
 * @param {number} tailLines The replay tail bound in rows.
 * @param {number} bar The reviewer ensemble bar.
 * @param {number} epochEntries The configured epoch-close cadence.
 * @returns {Promise<number>} The process exit code.
 */
async function emitLatestTask(flags, db, home, tailLines, bar, epochEntries) {
  const { entries, headHash } = readGlobalTail(db, tailLines)
  if (entries.length === 0) {
    const doc = emptyDoc({
      noJournal: true,
      noTask: false,
      lines: 0,
      head: null,
      expected: bar,
    })
    return emitDegraded(flags, doc, mirrorDirFor(home))
  }
  const taskSid = latestTaskSession(entries)
  if (taskSid === null) {
    const doc = emptyDoc({
      noJournal: false,
      noTask: true,
      lines: entries.length,
      head: headHash,
      expected: bar,
    })
    return emitDegraded(flags, doc, mirrorDirFor(home))
  }
  const window = taskWindow(readTaskTree(db, taskSid), taskSid, bar)
  return emitTaskWindow(flags, db, home, taskSid, window, bar, epochEntries)
}

/**
 * Scans the global tail for the newest session and resolves the task it
 * names: a child-keyed last row (a `child-edge` row) names the child, but
 * the fold rows (gate/verdict/plan) are parent-keyed, so the session
 * resolves to its parent and the scoped tree read covers the rows that
 * carry the freshness signal. An unresolved id (no edge row) is used as-is.
 * @param {Record<string, unknown>[]} entries The global tail, oldest-first.
 * @returns {string | null} The task's parent session ID, or null when the
 *     tail holds no shape-valid session.
 */
function latestTaskSession(entries) {
  const parentOf = new Map()
  let last = null
  for (const e of entries) {
    const sid = e.sessionID
    if (typeof sid !== "string" || !REPLAY_SESSION_RE.test(sid)) continue
    if (e.type === "child-edge" && typeof e.parent === "string" && REPLAY_SESSION_RE.test(e.parent))
      parentOf.set(sid, e.parent)
    last = sid
  }
  return last === null ? null : (parentOf.get(last) ?? last)
}

/**
 * Reads one task's session tree through the opened database (fail-open: an
 * unreadable or absent database is an empty tree).
 * @param {object | null} db The opened journal database.
 * @param {string} sessionID The requested parent session ID.
 * @returns {{ entries: Record<string, unknown>[], headHash: string | null }}
 *     The tree's entries oldest-first and its last row's chain hash.
 */
function readTaskTree(db, sessionID) {
  if (db === null) return { entries: [], headHash: null }
  try {
    return readSessionTreeEntries(db.store, sessionID)
  } catch {
    return { entries: [], headHash: null }
  }
}

/**
 * Reads the global tail across every harness and family (fail-open: an
 * unreadable or absent database is an empty tail).
 * @param {object | null} db The opened journal database.
 * @param {number} tailLines The per-family tail bound in rows.
 * @returns {{ entries: Record<string, unknown>[], headHash: string | null }}
 *     The tail-bounded entries oldest-first and the last row's chain hash.
 */
function readGlobalTail(db, tailLines) {
  if (db === null) return { entries: [], headHash: null }
  try {
    return readTailEntries(db.store, tailLines)
  } catch {
    return { entries: [], headHash: null }
  }
}

/**
 * Emits a degraded document (noTask or noJournal) without touching `--out`:
 * a degraded emit with `--out` would overwrite a previously good committed
 * artifact with a red, task-null document. Prints to stdout instead, so the
 * caller sees the honest degraded signal and the artifact stays byte-unchanged.
 * @param {{ out: string | null, format: string }} flags The parsed flags.
 * @param {Record<string, unknown>} doc The degraded document.
 * @param {string} mirrorDir The family directory a task emit would mirror
 *     under (unused by a degraded document, which mirrors nothing).
 * @returns {Promise<number>} The process exit code.
 */
async function emitDegraded(flags, doc, mirrorDir) {
  if (flags.out !== null) return emit({ ...flags, out: null }, doc, mirrorDir, null)
  return emit(flags, doc, mirrorDir, null)
}

/**
 * Prints or writes the document per the flags. `--out` writes (stdout stays
 * empty); otherwise the requested format goes to stdout. A task document
 * written with `--out` is also mirrored beside the session's sink.
 * @param {{ out: string | null, format: string }} flags The parsed flags.
 * @param {Record<string, unknown>} doc The document.
 * @param {string | null} mirrorDir The family directory to mirror under, or
 *     null when the emit append failed or no routing resolved (the mirror is
 *     skipped; the artifact itself still writes).
 * @param {string | null} sessionID The task's parent session ID, or null for
 *     a degraded document (which mirrors nothing).
 * @returns {Promise<number>} The process exit code.
 */
async function emit(flags, doc, mirrorDir, sessionID) {
  if (flags.out !== null) return writeOut(flags.out, flags.format, doc, mirrorDir, sessionID)
  if (flags.format === "json") {
    // Stdout only: the envelope wraps the artifact doc, whose own
    // schema/generatedAt stay inside `data`. `--out` writes keep the bare
    // artifact (a persisted, separately schema-versioned file).
    emitJson("evidence", doc)
    return 0
  }
  process.stdout.write(`${render(doc)}\n`)
  return 0
}

runWithRuntimeGuard(
  "evidence",
  () => {
    try {
      return requestedFormat(process.argv.slice(2)) !== "markdown"
    } catch {
      return true
    }
  },
  () => main(process.argv.slice(2)),
).then((code) => process.exit(code ?? 0))
