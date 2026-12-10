/**
 * @fileoverview Config boundary: layered configuration for the plugin.
 * Precedence: code defaults ⊕ DB config table ⊕ JSON config file (skipped
 * while the table holds user rows; a stale file is noticed, never read) ⊕
 * project-local config file (`.opencode/turnstile.json`) ⊕ environment
 * variables ⊕ injected overrides (tests). `home` resolves from the defaults
 * and `TURNSTILE_HOME` only (the bootstrap-circularity pin); a `home` key in
 * the file or DB layer is a validation error, never honored. Config is read
 * once at setup; restart
 * sessions to apply. Unknown keys fail the load loudly (the error names
 * every offending key); other config errors (invalid values, unreadable
 * files) are journaled to the env-resolved metrics directory (the journaler
 * does not exist until config resolves) and returned as warnings, never
 * thrown — the fail-open contract applies to hooks, not to the unknown-key
 * check. Per-key merge arms live in `src/config/config-merge.ts`; scalar
 * validation and resolved-config invariants in `src/config/config-validate.ts`.
 */

import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import { appendLine } from "../journal/journal-fs.ts"
import { DATABASE_FILE_NAME, TURNSTILE_HOME_ENV, defaultTurnstileHome } from "../journal/journal.ts"
import {
  isRegularFile,
  readUserConfigLayer,
  type ConfigStoreReader,
} from "../journal/config-store.ts"
import { GATE_RE, VERDICT_RE, formatDiagnosticBlock } from "../markers/markers.ts"
import {
  defaultAgents,
  defaultGitGates,
  defaultSecrets,
  defaultToolPolicy,
  isUnknownKeyWarning,
  mergeConfigKey,
} from "./config-merge.ts"
import { BARE_OUTPUT_UNSET, homeLayerWarning, validateResolved } from "./config-validate.ts"
import { resolveReviewers } from "./reviewers.ts"
import { DEFAULT_EPOCH_ENTRIES, type TurnstileConfig } from "../util/types.ts"
import { DEFAULT_TEST_FILE_PATTERNS } from "../policy/overlap.ts"

/** Default config file location. */
export const CONFIG_PATH: string = path.join(os.homedir(), ".config", "opencode", "turnstile.json")

/** Project-local config file path, relative to a repository directory. */
export const PROJECT_CONFIG_RELPATH: string = path.join(".opencode", "turnstile.json")

/**
 * The OpenCode family root inside the turnstile home: the directory the
 * OpenCode journals, session sinks, archive, and trace live in (flat
 * inside). `config.home` is the parent home shared by both harnesses; this
 * one-line join is the single nesting rule for the OpenCode side.
 * @param config The resolved config whose `home` is the parent home.
 * @returns The absolute OpenCode family root.
 */
export function opencodeMetricsDir(config: TurnstileConfig): string {
  return path.join(config.home, "opencode")
}

/** Environment variable names honored by the env layer. */
export const ENV_KEYS = {
  trace: "TURNSTILE_TRACE",
  home: TURNSTILE_HOME_ENV,
  /** Deprecated read-only alias for `home`; honored only when
   *  `TURNSTILE_HOME` is unset and carries no file-layout semantics. */
  legacyMetricsDir: "TURNSTILE_METRICS_DIR",
  config: "TURNSTILE_CONFIG",
  projectConfig: "TURNSTILE_PROJECT_CONFIG",
  ccStopContinuationCap: "TURNSTILE_CC_STOP_CONTINUATION_CAP",
} as const

/**
 * Default case-insensitive evidence pattern: plausible test commands across
 * the common JS and non-JS toolchains, plus the full-CI-chain convention
 * (`npm run ci` and its colon legs, e.g. `ci:host` / `ci:installed`) for repos
 * whose tests run behind a combined CI script. Node CLI flags may interpolate
 * between `node` and `--test` (e.g. `node --experimental-strip-types --test`);
 * script-path arguments deliberately do not qualify (`node server.js --test`
 * is not evidence). Compiled with `"i"`; a host can override `evidencePattern`
 * for toolchains the default does not cover.
 */
export const DEFAULT_EVIDENCE_PATTERN =
  "\\b(npm\\s+(run\\s+)?test|npm\\s+run\\s+ci|pnpm\\s+test|yarn\\s+test|bun\\s+test|deno\\s+test|node\\s+(?:--[\\w=-]+\\s+)*--test|pytest|make\\s+test(\\s|$)|go\\s+test|cargo\\s+test)\\b"

export { DEFAULT_EPOCH_ENTRIES } from "../util/types.ts"

export { BARE_OUTPUT_UNSET } from "./config-validate.ts"
export {
  REVIEWER_SET_UNSET,
  effectiveReviewerSet,
  isReviewerAgent,
  resolveReviewers,
} from "./reviewers.ts"
export { CANONICAL_REVIEWER_AGENT, DEFAULT_COMMIT_FORMAT } from "./config-merge.ts"
export { validateResolved } from "./config-validate.ts"

/**
 * Builds the journal/trace defaults: the per-file rotation bounds and tail
 * window the journal machinery still consumes (the keys are not
 * user-configurable anymore; validation rejects them naming the
 * replacements), plus the trace switch.
 * @returns The journal-shaped default fields.
 */
function defaultJournalScalars(): Pick<
  TurnstileConfig,
  | "journalMaxBytes"
  | "journalMaxGenerations"
  | "journalArchiveGenerations"
  | "journalRotateEveryEntries"
  | "journalPerSession"
  | "replayTailLines"
  | "trace"
> {
  return {
    journalMaxBytes: 5 * 1024 * 1024,
    journalMaxGenerations: 5,
    // Archive-on-rotate is on by default at the same depth as the live
    // window: pruned generations are gzip-archived instead of destroyed;
    // 0 restores prune-only.
    journalArchiveGenerations: 5,
    journalRotateEveryEntries: 512,
    journalPerSession: true,
    replayTailLines: 2000,
    trace: true,
  }
}

/**
 * Builds the journal-retention defaults: both bounds unbounded (0) until the
 * retention step turns them into enforced cuts.
 * @returns The `journal` section defaults.
 */
function defaultJournal(): Pick<TurnstileConfig, "journal"> {
  return {
    journal: {
      retention: {
        maxRows: 0,
        maxAgeDays: 0,
      },
    },
  }
}

/**
 * Builds the dispatch-cap defaults.
 * @returns The loop-cap and session-cap default fields.
 */
function defaultLoopCaps(): Pick<
  TurnstileConfig,
  | "maxReviewerRounds"
  | "maxPlannerRounds"
  | "maxPlanReviewerRounds"
  | "maxTestRunnerRounds"
  | "maxRequirementsRounds"
  | "maxTotalDispatches"
  | "maxSessions"
  | "agentMarkerRetry"
  | "tokenBudgetMode"
  | "maxTokensPerTask"
  | "maxCostPerTaskUsd"
> {
  return {
    maxReviewerRounds: 2,
    // Per-leg loop caps: a healthy task is ≤1 planner + ≤3
    // plan-reviewer + N executor chunks + ≤4 test-runner + ≤2 reviewer; 16
    // total leaves chunk headroom while staying an order of magnitude below an
    // unbounded loop. Waived dispatches are exempt.
    maxPlannerRounds: 3,
    maxPlanReviewerRounds: 3,
    maxTestRunnerRounds: 4,
    maxRequirementsRounds: 2,
    maxTotalDispatches: 16,
    maxSessions: 64,
    // Compliance retry: a marker-less bare-output delivery is re-prompted
    // once before it counts a violation: agent-compliance failure, not
    // work-quality. 0 disables the retry (first bare delivery violates).
    agentMarkerRetry: 1,
    // Per-task token/cost budget: `advise` journals one advisory
    // `token-budget` row per exceeded cap kind per task and never blocks;
    // `enforce` blocks further dispatches; `off` disables. 0 caps (the
    // default for both) mean unlimited, so the default config is inert.
    // Requires `tokenUsage` ≠ "off": the budget consumes the same
    // accumulated turn data.
    tokenBudgetMode: "advise",
    maxTokensPerTask: 0,
    maxCostPerTaskUsd: 0,
  }
}

/**
 * Builds the read-budget and observe-period defaults.
 * @returns The read/observe default fields.
 */
function defaultReadScalars(): Pick<TurnstileConfig, "readWarn" | "readBlock" | "observeSessions"> {
  return {
    readWarn: 8,
    readBlock: 15,
    observeSessions: 0,
  }
}

/**
 * Builds the marker-literal and trace defaults.
 * @returns The waiver/approval/plans/trace default fields.
 */
function defaultMarkerScalars(): Pick<
  TurnstileConfig,
  | "waiverMarker"
  | "approvalMarker"
  | "plansDir"
  | "planReviewAcceptMarker"
  | "planReviewRejectMarker"
  | "trace"
> {
  return {
    waiverMarker: "USER WAIVER:",
    approvalMarker: "PLAN APPROVED:",
    plansDir: path.join(".opencode", "plans"),
    // User plan review (opt-in via planUserReview): the prompt literals that
    // accept or reject the written plan. Config-controlled like taskDoneMarker.
    planReviewAcceptMarker: "PLAN REVIEWED:",
    planReviewRejectMarker: "PLAN REJECTED:",
    trace: true,
  }
}

/**
 * Builds the session-summary, escalation-ladder, and suspend-marker mode
 * defaults.
 * @returns The mode-shaped default fields.
 */
/** The `defaultModeScalars` shape: mode-shaped default config fields. */
type DefaultModeScalars = Pick<
  TurnstileConfig,
  | "sessionSummary"
  | "tokenUsage"
  | "escalation"
  | "continuationCarry"
  | "suspendMarker"
  | "resumeMarker"
  | "taskDoneMarker"
  | "allowSuspend"
>

function defaultModeScalars(): DefaultModeScalars {
  return {
    // Session-end summary: "quiet" prints one recap line at session.idle for
    // sessions that did something (silent for zero-activity sessions); "on"
    // also prints an all-gates-green line for zero-activity sessions; "off"
    // restores pre-summary behavior exactly.
    sessionSummary: "quiet",
    // Token-usage journaling: "summary" journals one token-usage rollup row
    // per session at session.idle (in-memory accumulation, bounded journal
    // volume); "per-message" journals one row per completed assistant turn;
    // "off" disables the surface entirely.
    tokenUsage: "summary",
    // Escalation ladder: on a retried landing/hands-on attempt BOTH modes
    // arm the one-shot ask latch and raise the permission ask; the
    // block-throw is only the no-human fallback, so an auto-accepting host
    // can silently collapse the ask tier into an allow (one reason the
    // default is "block"). Release is also waiver/approval-marker or earned
    // reviewer verdict. The plan-gate escalation is the only mode-gated one.
    escalation: "block",
    // Continuation carry is on by default: a reviewer-approved landing prompt
    // re-arms earned credit when the worktree/branch is unchanged; set
    // `continuationCarry: false` to restore a clean cycle every prompt.
    continuationCarry: true,
    // Session-level gate suspend/resume: while suspended, decisions compute and
    // journal but never throw `BLOCKED`; the resume marker starts from fresh
    // state with no rehydrated credit. `allowSuspend: false` refuses both.
    suspendMarker: "TURNSTILE OFF:",
    resumeMarker: "TURNSTILE ON:",
    // Explicit task-retire marker: a user prompt carrying the literal journals
    // {type:"task-complete", plan} and stamps taskComplete, so the NEXT
    // admitted prompt starts a fresh task scope. Admission-only (child
    // results and dispatch prompts never retire a task).
    taskDoneMarker: "TASK DONE:",
    allowSuspend: true,
  }
}

/**
 * Builds the enforcement-arming defaults.
 * @returns The enforcement-shaped default fields.
 */
/** The `defaultEnforcementScalars` shape: enforcement-arming default fields. */
type DefaultEnforcementScalars = Pick<
  TurnstileConfig,
  | "intentNudge"
  | "alwaysEnforce"
  | "planImpactStrict"
  | "planUserReview"
  | "requirementsPhase"
  | "requireTestOverlap"
>

function defaultEnforcementScalars(): DefaultEnforcementScalars {
  return {
    // Advisory intent nudge is on by default: an admitted prompt classified
    // as implementation intent with no plan approval journals `{type:"intent"}`
    // and prepends one advisory pipeline-entry nudge to the next tool
    // delivery. `intentNudge: false` disables detection entirely (no journal
    // row, no nudge).
    intentNudge: true,
    // Dormant-until-engaged: `true` restores the legacy always-armed
    // behavior (enforcement from the first prompt). The default `false`
    // arms enforcement when the user provides a plan (a `PLAN APPROVED:`
    // marker or a plan-file reference) or asks to run the planner/pipeline,
    // and sleeps again on task completion, `TURNSTILE OFF:`, or a prompt
    // with no continuation credit. The user-configured denylists
    // (`toolPolicy.bashDeny`/`pathDeny`) enforce regardless.
    alwaysEnforce: false,
    // Plan-impact advisory: parent edit/write/write-shaped bash calls that
    // overlap the bound active plan's scope are allowed with a journaled
    // plan-impact classification instead of the parent-hands-on block.
    // `planImpactStrict: true` restores blocking for structural overlap
    // (files or the ## Decomposition section named by the plan).
    planImpactStrict: false,
    // User plan review (opt-in): when true, the plan-reviewer dispatch is
    // blocked after a planner dispatch until the user's own prompt carries
    // the accept or reject literal. Default false: fully-automated flow.
    planUserReview: false,
    // Requirements phase (opt-in): when true, non-trivial tasks dispatch the
    // requirements subagent before the planner; the orchestrator relays the
    // spec's Open Questions to the user and passes the finalized spec verbatim
    // into the planner dispatch. Soft and ungated: the leg is loop-capped via
    // maxRequirementsRounds but emits no marker and no gate.
    requirementsPhase: false,
    // Test-overlap corroboration (opt-in): when true, a first-sight
    // GATE: PASS must show file overlap between the tests that ran and the
    // files the task touched. Default false: the evidence gate alone.
    requireTestOverlap: false,
  }
}

/**
 * Builds the marker regex-source and evidence-mode defaults.
 * @returns The marker-source default fields.
 */
function defaultMarkerSources(): Pick<
  TurnstileConfig,
  | "gateMarker"
  | "verdictMarker"
  | "gateEvidence"
  | "reviewEnsemble"
  | "reviewEnsembleDiversity"
  | "evidencePattern"
  | "testOverlapExempt"
  | "testOverlapTestFilePattern"
> {
  return {
    gateMarker: GATE_RE.source,
    verdictMarker: VERDICT_RE.source,
    gateEvidence: "enforce",
    reviewEnsemble: "enforce",
    reviewEnsembleDiversity: "off",
    evidencePattern: DEFAULT_EVIDENCE_PATTERN,
    // Test-overlap lists: the exemption globs default empty (the off switch)
    // and the test-file classification defaults to the cross-ecosystem
    // convention list (the single canonical source is src/overlap.ts).
    testOverlapExempt: [],
    testOverlapTestFilePattern: [...DEFAULT_TEST_FILE_PATTERNS],
  }
}

/**
 * Builds the executor-question defaults: no timeout (hold indefinitely), the
 * hold action, and the canonical cancel literal.
 * @returns The question-shaped default fields.
 */
function defaultQuestionScalars(): Pick<
  TurnstileConfig,
  "questionTimeoutMinutes" | "questionTimeoutAction" | "questionCancelMarker"
> {
  return {
    // 0 = no timeout: an open question holds the pipeline until the user
    // answers or cancels, however long that takes.
    questionTimeoutMinutes: 0,
    // Past an armed timeout, hold (keep blocking) is the conservative
    // default; `resume` lets the next dispatch proceed with a warning.
    questionTimeoutAction: "hold",
    questionCancelMarker: "QUESTION CANCELLED:",
  }
}

/**
 * Builds the decision-ledger defaults.
 * @returns The decision-ledger-shaped default fields.
 */
function defaultDecisionLedgerScalars(): Pick<TurnstileConfig, "decisionLedger"> {
  return {
    // Default on: the ledger is observe-only (no gate reads `prov:*` rows),
    // so capture costs journal volume only; `decisionLedger.enabled: false`
    // silences every `prov:*` write.
    decisionLedger: { enabled: true },
  }
}

/**
 * Builds the loop-guard defaults. Evidence strength rises from tool calls to
 * gate failures to review blocks, so the thresholds tighten in the same
 * order. tool: 8, an identical tool call is weak evidence per occurrence
 * (legitimate retries of a flaky command or a long-running check repeat 2-4
 * times, and a read-then-act cadence can legitimately revisit one file), so
 * suspension waits for clear repetition. test: 4, an identical gate-fail
 * cycle means the same fix attempt failed four times; the existing
 * maxTestRunnerRounds cap (4) bounds the leg, and this names the loop one
 * round earlier on the executor side. review: 2, a repeated identical BLOCK
 * marker set means the ensemble blocked the same findings twice; one full
 * uniform round is already strong evidence the findings were not addressed.
 * @returns The loop-guard-shaped default fields.
 */
function defaultLoopGuardScalars(): Pick<TurnstileConfig, "loopGuard"> {
  return {
    loopGuard: {
      enabled: true,
      tool: { threshold: 8 },
      test: { threshold: 4 },
      review: { threshold: 2 },
    },
  }
}

/**
 * Builds the tamper-evidence defaults. The chain is off by default so
 * existing journal consumers and exact-shape tests keep the unchained row
 * shape; `enabled: true` opts in.
 * @returns The tamper-evidence-shaped default fields.
 */
function defaultTamperEvidence(): Pick<TurnstileConfig, "tamperEvidence"> {
  return {
    tamperEvidence: {
      enabled: false,
      anchor: "session-state",
      // Matches journalRotateEveryEntries so epoch and rotation cadence
      // align by default without coupling the keys.
      epochEntries: DEFAULT_EPOCH_ENTRIES,
      verifyOnSessionEnd: false,
    },
  }
}

/**
 * Builds the code defaults for every config key.
 * @param env Environment consulted for `TURNSTILE_HOME` (the default home).
 * @returns The default TurnstileConfig matching the historical hardcoded
 *     constants; `agents.bareOutput` stores the unset sentinel, which
 *     `loadConfig`'s derivation step resolves to the derived agent list.
 */
export function defaultConfig(
  env: Record<string, string | undefined> = process.env,
): TurnstileConfig {
  return {
    home: defaultTurnstileHome(env),
    ...defaultJournalScalars(),
    ...defaultLoopCaps(),
    ...defaultReadScalars(),
    ...defaultMarkerScalars(),
    ...defaultModeScalars(),
    ...defaultEnforcementScalars(),
    ...defaultQuestionScalars(),
    ...defaultDecisionLedgerScalars(),
    ...defaultLoopGuardScalars(),
    ...defaultTamperEvidence(),
    ...defaultJournal(),
    agents: defaultAgents(),
    ...defaultMarkerSources(),
    toolPolicy: defaultToolPolicy(),
    gitGates: defaultGitGates(),
    secrets: defaultSecrets(),
  }
}

/**
 * Merges a patch into a base config with per-key validation. Unknown keys
 * and wrongly-typed values are skipped and reported as warnings; the
 * `agents` sub-object merges one level deep. Per-key arms live in
 * `src/config/config-merge.ts` (`mergeConfigKey`); this function owns the shallow
 * copy and the non-object patch guard.
 * @param base The config to merge into.
 * @param patch Candidate overrides (typically parsed JSON or injected opts).
 * @returns The merged config plus one warning string per skipped key.
 */
export function mergeConfig(
  base: TurnstileConfig,
  patch: unknown,
): { config: TurnstileConfig; warnings: string[] } {
  const warnings: string[] = []
  const config: TurnstileConfig = {
    ...base,
    agents: { ...base.agents },
    toolPolicy: { ...base.toolPolicy },
    gitGates: { ...base.gitGates },
    decisionLedger: { ...base.decisionLedger },
    loopGuard: {
      ...base.loopGuard,
      tool: { ...base.loopGuard.tool },
      test: { ...base.loopGuard.test },
      review: { ...base.loopGuard.review },
    },
    tamperEvidence: { ...base.tamperEvidence },
    journal: { ...base.journal, retention: { ...base.journal.retention } },
    secrets: { ...base.secrets },
  }
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
    if (patch !== undefined) {
      warnings.push(
        `config: expected an object, got ${Array.isArray(patch) ? "array" : typeof patch}`,
      )
    }
    return { config, warnings }
  }
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    mergeConfigKey(config, key, value, warnings)
  }
  return { config, warnings }
}

/**
 * Journals a config warning to the OpenCode family root inside the turnstile
 * home the resolved config carries when it is absolute, else to the
 * env-resolved home. Used only for problems detected before the real
 * journaler exists, so the sink follows the same directory the journaler
 * will use and tests injecting a temp `home` stay off the user journal. The
 * deprecated TURNSTILE_METRICS_DIR alias is honored only when absolute,
 * mirroring the default-home contract: a relative or empty value falls
 * through to the absolute default home.
 * @param error The warning/error text.
 * @param env Environment providing TURNSTILE_HOME, the deprecated
 *     TURNSTILE_METRICS_DIR alias, or XDG_DATA_HOME.
 * @param resolvedHome The resolved config's home, preferred when absolute
 *     (a relative value keeps the env/default fallback so a relative-home
 *     warning itself lands in the default home).
 */
export function journalConfigError(
  error: string,
  env: Record<string, string | undefined>,
  resolvedHome?: string,
): void {
  const abs = (v: string | undefined): string | undefined =>
    v !== undefined && path.isAbsolute(v) ? v : undefined
  const home =
    abs(resolvedHome) ??
    abs(env[ENV_KEYS.home]) ??
    abs(process.env[ENV_KEYS.home]) ??
    abs(env[ENV_KEYS.legacyMetricsDir]) ??
    abs(process.env[ENV_KEYS.legacyMetricsDir]) ??
    defaultTurnstileHome({ ...process.env, ...env })
  appendLine(
    // The OpenCode family root inside the home: the same one-line join
    // `opencodeMetricsDir` applies to a resolved config.
    path.join(home, "opencode", "turnstile.jsonl"),
    JSON.stringify({ ts: new Date().toISOString(), type: "error", error }),
  )
}

/**
 * Reads and parses the JSON config file, returning a patch object.
 * @param env Environment providing the config path override.
 * @returns The parsed patch (or undefined) plus any warning.
 */
function readFileLayer(env: Record<string, string | undefined>): {
  patch: unknown
  warnings: string[]
} {
  const configPath = env[ENV_KEYS.config] ?? CONFIG_PATH
  try {
    return { patch: JSON.parse(fs.readFileSync(configPath, "utf8")), warnings: [] }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === "ENOENT") return { patch: undefined, warnings: [] }
    const warning =
      code === "EISDIR"
        ? `config file ${configPath} is a directory; ignored`
        : `config file ${configPath} unreadable/malformed: ${e}`
    journalConfigError(warning, env)
    return { patch: undefined, warnings: [warning] }
  }
}

/**
 * Walks up from `projectDir` to find the nearest `.opencode/turnstile.json`.
 * The directory containing `.git` is the last candidate, so a file above the
 * repository root is never picked up; without a `.git` ancestor only the
 * starting directory itself is a candidate (no unbounded home-dir pickup).
 * @param projectDir Directory to start the walk from (resolved first).
 * @returns The absolute path of the nearest project config file, or
 *     undefined when none is found.
 */
export function resolveProjectConfigPath(projectDir: string): string | undefined {
  const start = path.resolve(projectDir)
  const limit = findGitAncestor(start) ?? start
  let dir = start
  for (;;) {
    const candidate = path.join(dir, PROJECT_CONFIG_RELPATH)
    if (fs.existsSync(candidate)) return candidate
    if (dir === limit) return undefined
    dir = path.dirname(dir)
  }
}

/**
 * Finds the nearest ancestor directory (inclusive) containing `.git`.
 * @param dir Directory to start the search from.
 * @returns The repository root directory, or undefined when no ancestor
 *     (including `dir` itself) contains `.git`.
 */
function findGitAncestor(dir: string): string | undefined {
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/**
 * Resolves the project config path from `TURNSTILE_PROJECT_CONFIG`: an
 * absolute value names the file directly; any other defined value (empty or
 * relative) warns, journals, and falls through to the walk-up resolution.
 * @param env Environment providing TURNSTILE_PROJECT_CONFIG.
 * @param projectDir Directory the walk-up resolution starts from.
 * @returns The config file path (or undefined when only the walk-up ran and
 *     found nothing) plus one warning per ignored override.
 */
function resolveProjectConfigOverride(
  env: Record<string, string | undefined>,
  projectDir: string,
): { configPath: string | undefined; warnings: string[] } {
  const override = env[ENV_KEYS.projectConfig]
  if (override !== undefined && override.trim().length > 0 && path.isAbsolute(override)) {
    return { configPath: override, warnings: [] }
  }
  const warnings: string[] = []
  if (override !== undefined) {
    const warning = `project config file: env ${ENV_KEYS.projectConfig}="${override}" is empty or relative; ignored`
    journalConfigError(warning, env)
    warnings.push(warning)
  }
  return { configPath: resolveProjectConfigPath(projectDir), warnings }
}

/**
 * Reads and parses the project-local config file, returning a patch object.
 * `TURNSTILE_PROJECT_CONFIG` names the file directly (absolute paths only; a
 * relative or empty value warns and falls through to the walk-up path).
 * Read/parse errors mirror `readFileLayer`: ENOENT silent, EISDIR and other
 * errors warn and journal, never throw.
 * @param env Environment providing TURNSTILE_PROJECT_CONFIG.
 * @param projectDir Directory the walk-up resolution starts from.
 * @returns The parsed patch (or undefined), the file path when one was
 *     resolved, plus any warning.
 */
function readProjectLayer(
  env: Record<string, string | undefined>,
  projectDir: string,
): { patch: unknown; path: string | undefined; warnings: string[] } {
  const { configPath, warnings } = resolveProjectConfigOverride(env, projectDir)
  if (configPath === undefined) return { patch: undefined, path: undefined, warnings }
  try {
    return {
      patch: JSON.parse(fs.readFileSync(configPath, "utf8")),
      path: configPath,
      warnings,
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === "ENOENT") return { patch: undefined, path: configPath, warnings: [] }
    const warning =
      code === "EISDIR"
        ? `project config file ${configPath} is a directory; ignored`
        : `project config file ${configPath} unreadable/malformed: ${e}`
    journalConfigError(warning, env)
    return { patch: undefined, path: configPath, warnings: [warning] }
  }
}

/**
 * Applies one absolute-only home value from an env variable: an empty or
 * relative value warns and keeps the current home (the same warning shape
 * the metrics-dir handling used); an absolute value assigns it.
 * @param config The config to mutate.
 * @param envName The env variable name (for warning wording).
 * @param value The candidate home value.
 * @param warnings The warning list to append to.
 * @returns True when the value was absolute and assigned.
 */
function assignAbsoluteHome(
  config: TurnstileConfig,
  envName: string,
  value: string,
  warnings: string[],
): boolean {
  if (value.trim().length === 0) {
    warnings.push(`env ${envName} empty; keeping current value`)
    return false
  }
  if (!path.isAbsolute(value)) {
    warnings.push(`env ${envName}="${value}" is relative; keeping current value`)
    return false
  }
  config.home = value
  return true
}

/**
 * Resolves the home from the env layer: `TURNSTILE_HOME` wins; only when it
 * is unset, the deprecated `TURNSTILE_METRICS_DIR` alias is honored
 * read-only as a name-level alias resolving to the same home (no
 * file-layout semantics), with a deprecation warning on an applied value.
 * @param config The config to mutate.
 * @param env The environment to read.
 * @param warnings The warning list to append to.
 */
function applyHomeEnv(
  config: TurnstileConfig,
  env: Record<string, string | undefined>,
  warnings: string[],
): void {
  const home = env[ENV_KEYS.home]
  if (home !== undefined) {
    assignAbsoluteHome(config, ENV_KEYS.home, home, warnings)
    return
  }
  const legacy = env[ENV_KEYS.legacyMetricsDir]
  if (legacy === undefined) return
  if (assignAbsoluteHome(config, ENV_KEYS.legacyMetricsDir, legacy, warnings)) {
    warnings.push(
      `env ${ENV_KEYS.legacyMetricsDir} is deprecated; its value was applied as the home. Set ${ENV_KEYS.home} instead.`,
    )
  }
}

/**
 * Applies the env layer on top of a merged config.
 * @param config The config to mutate.
 * @param env The environment to read.
 * @returns One warning string per invalid env value.
 */
function applyEnvLayer(config: TurnstileConfig, env: Record<string, string | undefined>): string[] {
  const warnings: string[] = []
  const trace = env[ENV_KEYS.trace]
  if (trace !== undefined) {
    if (trace === "0" || trace === "false") config.trace = false
    else if (trace === "1" || trace === "true") config.trace = true
    else
      warnings.push(
        `env ${ENV_KEYS.trace}=${trace} invalid (use 0/1/true/false); keeping current value`,
      )
  }
  applyHomeEnv(config, env, warnings)
  return warnings
}

/**
 * Re-derives `bareOutput` from the configured agent names when the resolved
 * list is still the unset sentinel (i.e. nobody configured it), so a renamed
 * agent stays bare-output-qualified automatically. Derivation keys off the
 * configured/unset distinction by reference identity, not list equality, so
 * an explicit non-empty list (reordered or default-valued) is always kept
 * verbatim and no configured name ever vanishes. An explicit empty list is
 * treated as unset: it has no defensible meaning beyond denying every
 * child-session marker, and JSON cannot express the sentinel, so a config
 * copied from the shipped example must not silently disarm marker authority.
 * Mutates `agents.bareOutput`
 * in place (the sentinel array itself is replaced, never mutated).
 * @param agents The resolved agents block to update in place.
 */
function deriveBareOutput(agents: TurnstileConfig["agents"]): void {
  if (agents.bareOutput !== BARE_OUTPUT_UNSET && agents.bareOutput.length > 0) return
  const derived = [agents.testRunner, agents.reviewer, agents.planReviewer].filter(
    (name): name is string => typeof name === "string" && name.trim().length > 0,
  )
  agents.bareOutput = derived.filter((name, i) => derived.indexOf(name) === i)
}

/**
 * Fails the load loudly when any unknown key was merged from any layer.
 * Journaling happens before the throw so the JSONL audit trail carries
 * the refusal even when the host swallows the setup error.
 * @param warnings All warnings collected during the layered merge.
 * @throws When at least one unknown-key ("ignored") warning is present;
 *     the error names every offending key.
 */
function failOnUnknownKeys(warnings: string[]): void {
  const unknown = warnings.filter(isUnknownKeyWarning)
  if (unknown.length === 0) return
  throw new Error(
    `[turnstile] config load failed: unknown key(s) — ${unknown.join("; ")}; ` +
      `fix or remove them in the config file (valid keys: schemas/turnstile.schema.json)`,
  )
}

/** The DB config layer's read result inside the loader. */
interface DbLayerRead {
  /** The parsed row patch (home dropped per the pin), or undefined. */
  patch: Record<string, unknown> | undefined
  /** True when the table holds user rows: the file layer is replaced. */
  populated: boolean
  /** The stale-file notice, or null when there is nothing to notice. */
  staleFile: string | null
}

/**
 * The layer breakdown the read surfaces (`config show`, the `status --json`
 * `config` block) render alongside the resolved config: which keys each
 * layer contributed and where each layer was read from.
 */
export interface ConfigLayerBreakdown {
  /** The DB layer: the database file path, whether it held user rows, and
   *  the keys its rows contributed. */
  db: { path: string; populated: boolean; keys: Record<string, unknown> }
  /** The project layer: the file path (null when none was found) and the
   *  keys its patch contributed. */
  project: { path: string | null; keys: Record<string, unknown> }
  /** The honored turnstile env vars that are set in the environment. */
  env: Record<string, string>
  /** The stale-file notice, or null. */
  staleFile: string | null
}

/** The shared empty DB-layer read (no store injected, or a failed read). */
const EMPTY_DB_LAYER: DbLayerRead = { patch: undefined, populated: false, staleFile: null }

/**
 * Enforces the home-never-from-layers pin on one parsed layer patch: a
 * `home` key is removed and flagged as a validation error, never honored.
 * The patch is freshly parsed per load, so mutating it is safe.
 * @param patch The layer patch.
 * @param source The layer name for the warning ("config file" or "db").
 * @param warnings The warning list to append to.
 * @returns The patch with `home` dropped.
 */
function dropPinnedHome(patch: unknown, source: string, warnings: string[]): unknown {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return patch
  if (!("home" in patch)) return patch
  delete (patch as { home?: unknown }).home
  warnings.push(homeLayerWarning(source))
  return patch
}

/**
 * Builds the stale-file notice for a populated config table: the
 * pre-migration config file sits ignored beside it. The notice starts with
 * "config file" so the load's journaling tail skips it (it would otherwise
 * journal on every start until the file is deleted).
 * @param env Environment providing the config path override.
 * @returns The notice, or null when no config file exists.
 */
function staleFileNotice(env: Record<string, string | undefined>): string | null {
  const configPath = env[ENV_KEYS.config] ?? CONFIG_PATH
  // Regular-file semantics (shared with the config store's database probe):
  // a directory at the config path is the file layer's EISDIR case, not a
  // stale file, so it must not trip the notice.
  if (!isRegularFile(configPath)) return null
  return (
    `config file ${configPath} is stale and ignored: the config table holds the user ` +
    'config; delete the file or re-run "opencode-turnstile migrate"'
  )
}

/**
 * Reads the DB config layer through the injected store. No store, or a
 * store whose read throws, resolves the layer empty (fail-open); the
 * failure surfaces as a warning the load's journaling tail journals.
 * @param configStore The injected reader, when the caller has a store.
 * @param env Environment for the stale-file notice.
 * @param warnings The warning list to append to.
 * @returns The DB layer read.
 */
function readDbLayer(
  configStore: ConfigStoreReader | null | undefined,
  env: Record<string, string | undefined>,
  warnings: string[],
): DbLayerRead {
  if (configStore === undefined || configStore === null) return EMPTY_DB_LAYER
  try {
    const read = readUserConfigLayer(configStore)
    const patch = dropPinnedHome(read.patch, "db", warnings) as Record<string, unknown>
    // The stale-file notice is surfaced by the replaced file layer's
    // warning (the populated arm), not here, so it is never pushed twice.
    const staleFile = read.rowCount > 0 ? staleFileNotice(env) : null
    return { patch, populated: read.rowCount > 0, staleFile }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    warnings.push(`config table read failed: ${detail}; the DB config layer resolves empty`)
    return EMPTY_DB_LAYER
  }
}

/**
 * Journals the load's warnings to the config-error sink: every warning
 * except the file-layer ones (their wording already names the file, and
 * they would re-journal on every start otherwise). Used only for problems
 * detected before the real journaler exists; see `journalConfigError`.
 * @param warnings The collected load warnings.
 * @param env Environment providing the home fallbacks.
 * @param resolved The resolved config.
 * @param defaults The code defaults (the resolved-home forwarding guard).
 */
function journalLoadWarnings(
  warnings: string[],
  env: Record<string, string | undefined>,
  resolved: TurnstileConfig,
  defaults: TurnstileConfig,
): void {
  for (const warning of warnings) {
    if (!warning.startsWith("config file") && !warning.startsWith("project config file"))
      journalConfigError(
        warning,
        env,
        // Forward the resolved dir only when an explicit source (config
        // file, env layer, or injected override) set it: a caller passing a
        // partial env object (tests) resolves the bare default home here,
        // and forwarding it would bypass the merged-env fallback that keeps
        // those sinks in the caller's default home.
        resolved.home === defaults.home ? undefined : resolved.home,
      )
  }
}

/**
 * Finalizes a merged config: applies the injected overrides, runs the
 * resolved invariants, derives the bare-output and reviewer sentinels,
 * journals the warnings, and fails the load on unknown keys.
 * @param config The merged config before finalization.
 * @param env Environment for the journaling sink.
 * @param overrides Final-layer overrides (injected options; tests).
 * @param warnings The warning list to append to.
 * @param defaults The code defaults (the journaling sink guard).
 * @returns The finalized config.
 */
function finalizeConfig(
  config: TurnstileConfig,
  env: Record<string, string | undefined>,
  overrides: Partial<TurnstileConfig> | undefined,
  warnings: string[],
  defaults: TurnstileConfig,
): TurnstileConfig {
  let resolved = config
  if (overrides !== undefined) {
    const merged = mergeConfig(config, overrides)
    resolved = merged.config
    warnings.push(...merged.warnings)
  }
  warnings.push(...validateResolved(resolved))
  deriveBareOutput(resolved.agents)
  resolveReviewers(resolved.agents)
  journalLoadWarnings(warnings, env, resolved, defaults)
  failOnUnknownKeys(warnings)
  return resolved
}

/**
 * Collects the honored turnstile env vars that are set, for the layer
 * breakdown's env display.
 * @param env The environment to inspect.
 * @returns One entry per set honored var.
 */
function honoredEnvVars(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of Object.values(ENV_KEYS)) {
    const value = env[name]
    if (value !== undefined) out[name] = value
  }
  return out
}

/**
 * Builds the layer breakdown for the read surfaces from the loader's
 * intermediate results.
 * @param defaults The code defaults (their home names the database path).
 * @param dbLayer The DB layer read.
 * @param projectLayer The project layer read (its patch and file path).
 * @param env The environment (the env display).
 * @returns The breakdown.
 */
function layerBreakdown(
  defaults: TurnstileConfig,
  dbLayer: DbLayerRead,
  projectLayer: { patch: unknown; path: string | undefined },
  env: Record<string, string | undefined>,
): ConfigLayerBreakdown {
  return {
    db: {
      path: path.join(defaults.home, DATABASE_FILE_NAME),
      populated: dbLayer.populated,
      keys: dbLayer.patch ?? {},
    },
    project: {
      path: projectLayer.path ?? null,
      keys:
        projectLayer.patch !== null &&
        typeof projectLayer.patch === "object" &&
        !Array.isArray(projectLayer.patch)
          ? (projectLayer.patch as Record<string, unknown>)
          : {},
    },
    env: honoredEnvVars(env),
    staleFile: dbLayer.staleFile,
  }
}

/**
 * Resolves the full layered configuration: defaults ⊕ DB config table ⊕
 * config file (skipped while the table holds user rows) ⊕ project file ⊕
 * env ⊕ injected overrides. The project file is `.opencode/turnstile.json`,
 * found by walking up from `projectDir` to the repository root. The DB
 * layer comes through the injected reader; no store, or a failed DB read,
 * resolves it empty (fail-open) and the load proceeds exactly as without
 * one. Config-file and validation problems are journaled to the resolved
 * config's metrics directory when absolute, else the env-resolved default,
 * and returned as warnings, never thrown — except unknown keys, which fail
 * the load with an error naming every offending key.
 * @param env Environment providing XDG_DATA_HOME, TURNSTILE_* variables.
 * @param overrides Final-layer overrides (injected options; tests).
 * @param projectDir Directory the project-layer walk-up starts from
 *     (default `process.cwd()`; injected by tests).
 * @param configStore The injected config-table reader, when the caller has
 *     a store (see `openConfigStore` in `src/journal/config-store.ts`).
 * @returns The resolved config, the warnings, and the layer breakdown.
 */
function resolveConfigLayers(
  env: Record<string, string | undefined>,
  overrides: Partial<TurnstileConfig> | undefined,
  projectDir: string,
  configStore: ConfigStoreReader | null | undefined,
): { config: TurnstileConfig; warnings: string[]; breakdown: ConfigLayerBreakdown } {
  const warnings: string[] = []
  const defaults = defaultConfig(env)
  const dbLayer = readDbLayer(configStore, env, warnings)
  const dbMerge = mergeConfig(defaults, dbLayer.patch)
  // The DB layer's merge warnings surface like the file layer's: a
  // wrong-typed row value is journaled (and an unknown key fails the load,
  // matching the file-layer contract), never silently ignored.
  warnings.push(...dbMerge.warnings)
  const fileLayer = dbLayer.populated
    ? { patch: undefined, warnings: dbLayer.staleFile === null ? [] : [dbLayer.staleFile] }
    : readFileLayer(env)
  const filePatch = dropPinnedHome(fileLayer.patch, "config file", warnings)
  const fileMerge = mergeConfig(dbMerge.config, filePatch)
  const projectLayer = readProjectLayer(env, projectDir)
  const projectMerge = mergeConfig(fileMerge.config, projectLayer.patch)
  warnings.push(...fileLayer.warnings, ...fileMerge.warnings)
  warnings.push(...projectLayer.warnings, ...projectMerge.warnings)
  warnings.push(...applyEnvLayer(projectMerge.config, env))
  const config = finalizeConfig(projectMerge.config, env, overrides, warnings, defaults)
  return { config, warnings, breakdown: layerBreakdown(defaults, dbLayer, projectLayer, env) }
}

/**
 * Resolves the layered configuration (see {@link resolveConfigLayers} for
 * the layer order and the failure contract). The existing call sites and
 * tests stay on the no-store path unchanged: without an injected
 * `configStore` the DB layer resolves empty and the resolution is the
 * historical defaults ⊕ file ⊕ env chain.
 * @param env Environment providing XDG_DATA_HOME, TURNSTILE_* variables.
 * @param overrides Final-layer overrides (injected options; tests).
 * @param projectDir Directory the project-layer walk-up starts from
 *     (default `process.cwd()`; injected by tests).
 * @param configStore The injected config-table reader, when the caller has
 *     a store.
 * @returns The resolved config plus one warning string per skipped/invalid
 *     key or file problem.
 */
export function loadConfig(
  env: Record<string, string | undefined> = process.env,
  overrides?: Partial<TurnstileConfig>,
  projectDir: string = process.cwd(),
  configStore?: ConfigStoreReader | null,
): { config: TurnstileConfig; warnings: string[] } {
  const { config, warnings } = resolveConfigLayers(env, overrides, projectDir, configStore)
  return { config, warnings }
}

/**
 * Resolves the layered configuration and returns the layer breakdown the
 * read surfaces render (`config show`, the `status --json` `config` block):
 * the same load {@link loadConfig} performs, plus which keys each layer
 * contributed and the stale-file notice.
 * @param env Environment providing XDG_DATA_HOME, TURNSTILE_* variables.
 * @param configStore The injected config-table reader, when the caller has
 *     a store.
 * @returns The resolved config, the warnings, and the layer breakdown.
 */
export function loadConfigLayers(
  env: Record<string, string | undefined> = process.env,
  configStore?: ConfigStoreReader | null,
): { config: TurnstileConfig; warnings: string[]; breakdown: ConfigLayerBreakdown } {
  return resolveConfigLayers(env, undefined, process.cwd(), configStore)
}

/**
 * Renders a resolved list of config-validation warnings as a compact,
 * model-facing block for the once-per-load surfacing in `src/hooks/setup.ts`. Pure
 * and side-effect free (throws nothing): a fixed header carries the count and
 * the journal path, one `- ` line per warning up to `maxLines`, and a tail
 * naming the hidden remainder past `maxLines` (the journal holds the full
 * list); the header, line format, and block rendering are shared with
 * `formatNearMissDiagnostics` through `formatDiagnosticBlock`; only the
 * header wording, line prefix, and surfacing budget are warning-specific.
 * An empty list renders a zero-count header with no lines; callers gate on a
 * non-empty list so the block is never injected for a clean config.
 * @param warnings The resolved warning strings to render.
 * @param journalPath Absolute path of the JSONL journal (named in the header).
 * @param maxLines Maximum warning lines before the truncation tail (default 5).
 * @returns The formatted `[turnstile] config:` block.
 */
export function formatConfigWarnings(
  warnings: string[],
  journalPath: string,
  maxLines: number = 5,
): string {
  const header = `[turnstile] config: ${warnings.length} validation warning(s) (journal: ${journalPath}):`
  return formatDiagnosticBlock(
    header,
    warnings.map((w) => `- ${w}`),
    maxLines,
  )
}

/**
 * Renders the end-of-period observe-mode summary as a compact, model-facing
 * block for the once-per-load surfacing in `src/hooks/hooks-core.ts`. Pure and
 * side-effect free (throws nothing): a fixed first line reports the period
 * totals (how many deliberate blocks were suppressed and how many sessions
 * were observed) and names that enforcement is now on, followed by a single
 * journal-path line pointing at the JSONL journal that holds the full audit.
 * The shape (fixed header, one journal line) mirrors `formatConfigWarnings`;
 * both render through the shared `formatDiagnosticBlock` and diverge only in
 * wording.
 * @param counts The running observe-period totals at the moment of surfacing.
 * @param journalPath Absolute path of the JSONL journal (named in the block).
 * @returns The formatted `[turnstile] observe:` block.
 */
export function formatObserveSummary(
  counts: { observed: number; wouldBlocks: number },
  journalPath: string,
): string {
  const header = `[turnstile] observe: Observe period complete: ${counts.wouldBlocks} premature dispatch attempts would have been blocked, ${counts.observed} sessions observed. Enforcing from now on.`
  return formatDiagnosticBlock(header, [`[journal: ${journalPath}]`], 1)
}

/**
 * Computes a short, stable digest of a resolved config.
 *
 * The digest is the first 12 hex characters of the SHA-256 of the config's
 * JSON serialization: two setups with the same config produce the same
 * digest, and any config change flips it, so the digest ties a session's
 * journal entries to the exact config that drove them (and is reproducible
 * offline). `JSON.stringify` serializes a plain object's keys in insertion
 * order, and every config is built by the same literal + spread paths
 * (`defaultConfig`, `mergeConfig`), so the serialization is stable *today*.
 * A future refactor that conditionally inserts keys would change the
 * serialization and invalidate historical digests: by design, a changed
 * config should no longer match an old one.
 * @param config The resolved config to digest.
 * @returns 12 lowercase hex characters.
 */
export function configDigest(config: TurnstileConfig): string {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex").slice(0, 12)
}
