/**
 * @fileoverview Config tests: default parity, layered merge, per-key
 * validation, env precedence, and fail-open handling of malformed files.
 * This file redirects XDG_DATA_HOME and TURNSTILE_HOME *before* importing the
 * plugin so every resolved turnstile home stays inside a temp directory,
 * never the user's real home. The redirect happens before the import so
 * every home resolution in the process sees it, including under process
 * isolation where journal.ts may have been imported earlier.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { DEFAULT_TEST_FILE_PATTERNS } from "../../src/policy/overlap.ts"
import type { TurnstileConfig } from "../../src/util/types.ts"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

const xdgTmp = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-xdg-"))
process.env.XDG_DATA_HOME = xdgTmp
const homeTmp = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-home-"))
process.env.TURNSTILE_HOME = homeTmp

/** An absolute project-config path that never exists: injected into envs of
 *  tests that assert defaults or a digest, so a developer's local untracked
 *  .opencode/turnstile.json can never leak into the assertion (the absolute
 *  override is honored directly and its ENOENT is silent). */
const noProjectLayer = path.join(xdgTmp, "no-project-layer.json")

const {
  configDigest,
  defaultConfig,
  BARE_OUTPUT_UNSET,
  REVIEWER_SET_UNSET,
  effectiveReviewerSet,
  resolveReviewers,
  defaultConfigPath,
  ENV_KEYS,
  PROJECT_CONFIG_RELPATH,
  loadConfig,
  mergeConfig,
  validateResolved,
  formatConfigWarnings,
  DEFAULT_EVIDENCE_PATTERN,
  DEFAULT_COMMIT_FORMAT,
} = await import("../../src/config/config.ts")
const { homeLayerWarning } = await import("../../src/config/config-validate.ts")
const { GATE_RE, VERDICT_RE, CANONICAL_GATE_MARKER, CANONICAL_VERDICT_MARKER } =
  await import("../../src/markers/markers.ts")

/** A fresh temp directory usable as an isolated turnstile home. */
const tmpMetricsDir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-sink-"))

/** Verifies every default value matches the historical constants exactly. */
test("defaultConfig reproduces the historical constants", () => {
  const cfg = defaultConfig({ XDG_DATA_HOME: undefined })
  assert.equal(cfg.maxReviewerRounds, 2)
  assert.equal(cfg.maxPlannerRounds, 3)
  assert.equal(cfg.maxPlanReviewerRounds, 3)
  assert.equal(cfg.maxTestRunnerRounds, 4)
  assert.equal(cfg.maxTotalDispatches, 16)
  assert.equal(cfg.readWarn, 8)
  assert.equal(cfg.readBlock, 15)
  assert.equal(cfg.observeSessions, 0)
  assert.equal(cfg.maxSessions, 64)
  assert.equal(cfg.waiverMarker, "USER WAIVER:")
  assert.equal(cfg.approvalMarker, "PLAN APPROVED:")
  assert.equal(cfg.trace, true)
  assert.equal(cfg.replayTailLines, 2000)
  assert.equal(cfg.gateEvidence, "enforce")
  assert.equal(cfg.reviewEnsemble, "enforce")
  assert.equal(cfg.evidencePattern, DEFAULT_EVIDENCE_PATTERN)
  assert.equal(cfg.requireTestOverlap, false)
  assert.deepEqual(cfg.testOverlapExempt, [])
  assert.deepEqual(cfg.testOverlapTestFilePattern, DEFAULT_TEST_FILE_PATTERNS)
  assert.deepEqual(cfg.agents, {
    planner: "planner",
    reviewer: "reviewer",
    planReviewer: "plan-reviewer",
    executor: "executor",
    testRunner: "test-runner",
    debugger: "debugger",
    requirements: "requirements",
    bareOutput: [],
    reviewerSet: [],
  })
  assert.equal(cfg.agents.bareOutput, BARE_OUTPUT_UNSET)
  assert.equal(cfg.agents.reviewerSet, REVIEWER_SET_UNSET)
  assert.equal(cfg.agents.planner, "planner")
  assert.equal(cfg.maxRequirementsRounds, 2)
  assert.equal(cfg.requirementsPhase, false)
})

/** Covers the TURNSTILE_HOME → ~/.turnstile fallback for the default home:
 *  an absolute HOME is honored, so tests can inject the base. */
test("defaultConfig home falls back to ~/.turnstile without TURNSTILE_HOME", () => {
  const cfg = defaultConfig({ TURNSTILE_HOME: undefined, HOME: "/home/tester" })
  assert.equal(cfg.home, path.join("/home/tester", ".turnstile"))
})

/** An absolute TURNSTILE_HOME overrides the default home. */
test("defaultConfig honors an absolute TURNSTILE_HOME", () => {
  const cfg = defaultConfig({ TURNSTILE_HOME: "/data/turnstile-home" })
  assert.equal(cfg.home, "/data/turnstile-home")
})

/** Never-relative contract: a relative TURNSTILE_HOME falls back to the
 *  absolute default, so the resolved home is never relative. */
test("defaultConfig ignores a relative TURNSTILE_HOME value", () => {
  const cfg = defaultConfig({ TURNSTILE_HOME: "relative/home", HOME: "/home/tester" })
  assert.equal(cfg.home, path.join("/home/tester", ".turnstile"))
})

/** Drift guard: the gate marker config must be the canonical regex source. */
test("marker config defaults are the canonical regex sources (drift guard)", () => {
  const cfg = defaultConfig({})
  assert.equal(cfg.gateMarker, GATE_RE?.source ?? "")
})

/** Unknown keys and wrongly-typed values are dropped with one warning each. */
test("mergeConfig ignores unknown keys and invalid values with warnings", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, {
    nope: 1,
    maxReviewerRounds: 0,
    readWarn: "8",
    trace: "yes",
  })
  assert.equal(config.maxReviewerRounds, 2)
  assert.equal(config.readWarn, 8)
  assert.equal(config.trace, true)
  assert.equal(warnings.length, 4)
})

/** The loop-cap keys are finite-positive numeric keys like maxReviewerRounds:
 *  a 0 / non-number value is rejected with one warning each and keeps the
 *  default; a valid override round-trips. */
test("mergeConfig validates the loop-cap numeric keys", () => {
  const base = defaultConfig({})
  const bad = mergeConfig(base, {
    maxPlannerRounds: 0,
    maxPlanReviewerRounds: "x",
    maxTestRunnerRounds: -3,
    maxTotalDispatches: 0,
  })
  assert.equal(bad.config.maxPlannerRounds, 3)
  assert.equal(bad.config.maxPlanReviewerRounds, 3)
  assert.equal(bad.config.maxTestRunnerRounds, 4)
  assert.equal(bad.config.maxTotalDispatches, 16)
  assert.equal(bad.warnings.length, 4)
  const ok = mergeConfig(base, {
    maxPlannerRounds: 7,
    maxTestRunnerRounds: 9,
    maxTotalDispatches: 40,
  })
  assert.equal(ok.config.maxPlannerRounds, 7)
  assert.equal(ok.config.maxTestRunnerRounds, 9)
  assert.equal(ok.config.maxTotalDispatches, 40)
  assert.equal(ok.warnings.length, 0)
})

/** Boolean keys are terminal in scalar validation: a numeric value that
 *  would pass the positive-integer arm (1, 2) must be rejected with a
 *  keeping-default warning for every boolean key, never silently stored. */
test("mergeConfig rejects numeric values for boolean keys and keeps the default", () => {
  const base = defaultConfig({})
  const booleanKeys = [
    "trace",
    "continuationCarry",
    "allowSuspend",
    "intentNudge",
    "alwaysEnforce",
    "planImpactStrict",
    "planUserReview",
    "planReviewAsk",
  ] as const
  for (const key of booleanKeys) {
    for (const value of [1, 2]) {
      const { config, warnings } = mergeConfig(base, { [key]: value } as never)
      assert.equal(config[key], base[key])
      assert.deepEqual(warnings, [`config: invalid value for "${key}"; keeping default`])
    }
    const ok = mergeConfig(base, { [key]: true } as never)
    assert.equal(ok.config[key], true)
    assert.equal(ok.warnings.length, 0)
  }
})

/** The removed journal rotation cadence key is dropped with the
 *  replacement-guidance warning, and no field survives in the resolved
 *  config (the key is gone from the schema). */
test("mergeConfig rejects journalRotateEveryEntries with replacement guidance", () => {
  const base = defaultConfig({})
  for (const value of [0, -3, "x" as unknown, 256]) {
    const { config, warnings } = mergeConfig(base, { journalRotateEveryEntries: value } as never)
    assert.equal(
      (config as unknown as Record<string, unknown>).journalRotateEveryEntries,
      undefined,
    )
    assert.deepEqual(warnings, [
      'config: unknown key "journalRotateEveryEntries" removed: the journal is partitioned ' +
        "per family; configure retention with journal.retention.maxRows and " +
        "journal.retention.maxAgeDays",
    ])
  }
})

/** The removed per-session sink key is dropped with the file-sink guidance. */
test("mergeConfig rejects journalPerSession with replacement guidance", () => {
  const base = defaultConfig({})
  for (const value of [true, false, 1, "x" as unknown]) {
    const { config, warnings } = mergeConfig(base, { journalPerSession: value } as never)
    assert.deepEqual(warnings, [
      'config: unknown key "journalPerSession" removed: the file sinks are deleted; ' +
        "the journal is the one SQLite database per home",
    ])
    assert.equal((config as unknown as Record<string, unknown>).journalPerSession, undefined)
  }
})

/** The replay tail window runs the shared numeric scalar path: 0, a
 *  negative, a non-integer float, Infinity, and a non-number are each
 *  rejected with a keeping-default warning, and a valid positive integer
 *  override flips the digest. */
test("mergeConfig validates replayTailLines and the digest flips on override", () => {
  const base = defaultConfig({})
  for (const value of [0, -3, 1500.5, Infinity, "x" as unknown]) {
    const { config, warnings } = mergeConfig(base, { replayTailLines: value })
    assert.equal(config.replayTailLines, 2000)
    assert.deepEqual(warnings, ['config: invalid value for "replayTailLines"; keeping default'])
  }
  const ok = mergeConfig(base, { replayTailLines: 50 })
  assert.equal(ok.config.replayTailLines, 50)
  assert.equal(ok.warnings.length, 0)
  assert.notEqual(configDigest(base), configDigest(ok.config))
})

/** observeSessions runs the non-negative numeric scalar path: 0 (explicitly
 *  settable to end an observe period) and a positive integer merge, while a
 *  negative, a non-integer float, a string, and NaN are each rejected with a
 *  keeping-default warning that leaves the default in place. */
test("mergeConfig validates observeSessions as a non-negative integer", () => {
  const base = defaultConfig({})
  const zero = mergeConfig(base, { observeSessions: 0 })
  assert.equal(zero.config.observeSessions, 0)
  assert.deepEqual(zero.warnings, [])
  const ok = mergeConfig(base, { observeSessions: 2 })
  assert.equal(ok.config.observeSessions, 2)
  assert.equal(ok.warnings.length, 0)
  for (const value of [-1, 0.5, "x" as unknown, NaN]) {
    const { config, warnings } = mergeConfig(base, { observeSessions: value })
    assert.equal(config.observeSessions, 0)
    assert.deepEqual(warnings, ['config: invalid value for "observeSessions"; keeping default'])
  }
})

/** agentMarkerRetry runs the non-negative numeric scalar path: 0 (explicitly
 *  disabling the retry) and a positive integer merge, while a negative and a
 *  non-integer float are each rejected with a keeping-default warning. */
test("mergeConfig validates agentMarkerRetry as a non-negative integer", () => {
  const base = defaultConfig({})
  const zero = mergeConfig(base, { agentMarkerRetry: 0 })
  assert.equal(zero.config.agentMarkerRetry, 0)
  assert.deepEqual(zero.warnings, [])
  const ok = mergeConfig(base, { agentMarkerRetry: 2 })
  assert.equal(ok.config.agentMarkerRetry, 2)
  assert.equal(ok.warnings.length, 0)
  for (const value of [-1, 1.5, "x" as unknown, NaN]) {
    const { config, warnings } = mergeConfig(base, { agentMarkerRetry: value })
    assert.equal(config.agentMarkerRetry, 1)
    assert.deepEqual(warnings, ['config: invalid value for "agentMarkerRetry"; keeping default'])
  }
})

/** approvalMarker is a valid string key: a non-empty string merges, an
 *  invalid value is rejected with a warning (mirroring waiverMarker). */
test("mergeConfig validates approvalMarker like waiverMarker", () => {
  const base = defaultConfig({})
  const ok = mergeConfig(base, { approvalMarker: "HUMAN GO:" })
  assert.equal(ok.config.approvalMarker, "HUMAN GO:")
  assert.equal(ok.warnings.length, 0)
  const bad = mergeConfig(base, { approvalMarker: 42 as unknown })
  assert.equal(bad.config.approvalMarker, "PLAN APPROVED:")
  assert.ok(
    bad.warnings.some((w) => w === 'config: invalid value for "approvalMarker"; keeping default'),
  )
})

/** One-level-deep agents merge; bareOutput must be an array of strings. */
test("mergeConfig merges agents one level deep and validates bareOutput", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, {
    agents: { reviewer: "qc", bareOutput: ["qc"], bogus: "x" },
  } as any)
  assert.equal(config.agents.reviewer, "qc")
  assert.equal(config.agents.executor, "executor")
  assert.deepEqual(config.agents.bareOutput, ["qc"])
  assert.equal(warnings.length, 1)
  const bad = mergeConfig(base, { agents: { bareOutput: [1, 2] } })
  assert.equal(bad.config.agents.bareOutput, BARE_OUTPUT_UNSET)
})

/** The config file layer applies over defaults. */
test("loadConfig honors the config file layer", () => {
  const file = path.join(xdgTmp, "turnstile.json")
  fs.writeFileSync(file, JSON.stringify({ maxReviewerRounds: 5, agents: { reviewer: "qc" } }))
  const { config } = loadConfig({ [ENV_KEYS.config]: file })
  assert.equal(config.maxReviewerRounds, 5)
  assert.equal(config.agents.reviewer, "qc")
})

/** An unknown top-level key fails the load loudly, naming the key. */
test("loadConfig throws on unknown top-level key, naming it", () => {
  const file = path.join(xdgTmp, "unknown-top.json")
  fs.writeFileSync(file, JSON.stringify({ maxReviewerRound: 2 }))
  assert.throws(() => loadConfig({ [ENV_KEYS.config]: file }), /unknown key\(s\).*maxReviewerRound/)
})

/** An unknown key inside a sub-object also fails the load. */
test("loadConfig throws on unknown sub-object key", () => {
  const file = path.join(xdgTmp, "unknown-sub.json")
  fs.writeFileSync(file, JSON.stringify({ toolPolicy: { bogus: true } }))
  assert.throws(() => loadConfig({ [ENV_KEYS.config]: file }), /toolPolicy.*bogus/)
})

/** A config with only valid keys loads normally with no warnings. */
test("loadConfig succeeds on a clean config", () => {
  const file = path.join(xdgTmp, "clean.json")
  fs.writeFileSync(file, JSON.stringify({ readWarn: 10 }))
  const { config, warnings } = loadConfig({ [ENV_KEYS.config]: file })
  assert.equal(config.readWarn, 10)
  assert.deepEqual(warnings, [])
})

/** Legacy removed keys are migration notices: warned, never a load failure. */
test("legacy removed key is informational: no throw", () => {
  const file = path.join(xdgTmp, "legacy.json")
  fs.writeFileSync(file, JSON.stringify({ handsOnGate: true }))
  const { warnings } = loadConfig({ [ENV_KEYS.config]: file })
  assert.ok(warnings.some((w) => w.includes('"handsOnGate" removed')))
})

/** An invalid value for a known key stays a soft warning. */
test("invalid value for a known key still warns without throwing", () => {
  const file = path.join(xdgTmp, "invalid-value.json")
  fs.writeFileSync(file, JSON.stringify({ maxReviewerRounds: "two" }))
  const { warnings } = loadConfig({ [ENV_KEYS.config]: file })
  assert.ok(warnings.some((w) => w.includes("maxReviewerRounds")))
})

/** The project layer's unknown keys fail the load too. */
test("unknown key in the project layer fails the load", () => {
  const { root } = makeRepo({ project: { maxReviewerRound: 2 } })
  assert.throws(() => loadConfig({}, undefined, root), /maxReviewerRound/)
})

/** Precedence check: TURNSTILE_TRACE=0 beats trace:true from the file. */
test("env layer wins over the file layer", () => {
  const file = path.join(xdgTmp, "trace-on.json")
  fs.writeFileSync(file, JSON.stringify({ trace: true }))
  const { config } = loadConfig({ [ENV_KEYS.config]: file, [ENV_KEYS.trace]: "0" })
  assert.equal(config.trace, false)
})

/** Boolean env parsing accepts 0/1/false/true; anything else warns and keeps the default. */
test("TURNSTILE_TRACE accepts the 0/1/false/true matrix", () => {
  assert.equal(loadConfig({ [ENV_KEYS.trace]: "0" }).config.trace, false)
  assert.equal(loadConfig({ [ENV_KEYS.trace]: "false" }).config.trace, false)
  assert.equal(loadConfig({ [ENV_KEYS.trace]: "1" }).config.trace, true)
  assert.equal(loadConfig({ [ENV_KEYS.trace]: "true" }).config.trace, true)
  const invalid = loadConfig({ [ENV_KEYS.trace]: "sometimes" })
  assert.equal(invalid.config.trace, true)
  // The user config file this test loads may surface its own legacy-key
  // warnings; only the trace warning is pinned here.
  assert.ok(
    invalid.warnings.some(
      (w) =>
        w === "env TURNSTILE_TRACE=sometimes invalid (use 0/1/true/false); keeping current value",
    ),
  )
})

/** TURNSTILE_HOME redirects the home directory. */
test("TURNSTILE_HOME overrides the home", () => {
  const { config } = loadConfig({ [ENV_KEYS.home]: "/tmp/elsewhere" })
  assert.equal(config.home, "/tmp/elsewhere")
})

/** The deprecated TURNSTILE_METRICS_DIR alias resolves to the home only when
 *  TURNSTILE_HOME is unset, and warns. */
test("TURNSTILE_METRICS_DIR is a deprecated read-only alias for the home", () => {
  const { config, warnings } = loadConfig({ [ENV_KEYS.legacyMetricsDir]: "/tmp/legacy-home" })
  assert.equal(config.home, "/tmp/legacy-home")
  assert.ok(warnings.some((w) => w.includes("TURNSTILE_METRICS_DIR is deprecated")))
})

/** TURNSTILE_HOME wins over the deprecated alias: the alias is ignored. */
test("TURNSTILE_HOME wins over the deprecated TURNSTILE_METRICS_DIR alias", () => {
  const { config, warnings } = loadConfig({
    [ENV_KEYS.home]: "/tmp/home-wins",
    [ENV_KEYS.legacyMetricsDir]: "/tmp/legacy-loses",
  })
  assert.equal(config.home, "/tmp/home-wins")
  assert.ok(!warnings.some((w) => w.includes("deprecated")))
})

/** A relative deprecated-alias value is rejected with the same warning shape
 *  as the home key and the default home is kept. */
test("a relative TURNSTILE_METRICS_DIR alias value is rejected", () => {
  const { config, warnings } = loadConfig({ [ENV_KEYS.legacyMetricsDir]: "rel/home" })
  assert.ok(path.isAbsolute(config.home))
  assert.ok(
    warnings.some(
      (w) => w === `env ${ENV_KEYS.legacyMetricsDir}="rel/home" is relative; keeping current value`,
    ),
  )
})

/** Every Turnstile env variable name carries the TURNSTILE_ prefix. */
test("every ENV_KEYS value is TURNSTILE_-prefixed", () => {
  for (const [key, value] of Object.entries(ENV_KEYS)) {
    assert.ok(
      value.startsWith("TURNSTILE_"),
      `ENV_KEYS.${key} must be TURNSTILE_-prefixed, got ${value}`,
    )
  }
})

/** The removed metricsDir key is dropped with a warning naming its
 *  replacement, and the default home survives in the resolved config. */
test("mergeConfig rejects metricsDir with replacement guidance", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, { metricsDir: "/tmp/old-home" } as never)
  assert.deepEqual(warnings, ['config: unknown key "metricsDir" removed: set "home" instead'])
  assert.equal(config.home, base.home)
})

/** The removed per-file rotation keys are dropped with a warning naming the
 *  family-partitioning replacement and the retention keys. */
test("mergeConfig rejects the rotation keys with replacement guidance", () => {
  const base = defaultConfig({})
  for (const key of [
    "journalMaxBytes",
    "journalMaxGenerations",
    "journalArchiveGenerations",
    "journalRotateEveryEntries",
  ] as const) {
    const { config, warnings } = mergeConfig(base, { [key]: 99 } as never)
    assert.deepEqual(warnings, [
      `config: unknown key "${key}" removed: the journal is partitioned per family; ` +
        "configure retention with journal.retention.maxRows and journal.retention.maxAgeDays",
    ])
    assert.equal(config[key as keyof TurnstileConfig], undefined)
  }
})

/** The retention defaults are unbounded (0 for both bounds). */
test("defaultConfig journal retention defaults are unbounded", () => {
  const cfg = defaultConfig({})
  assert.deepEqual(cfg.journal, { retention: { maxRows: 0, maxAgeDays: 0 } })
})

/** A journal.retention patch merges one level deep and accepts 0 explicitly. */
test("mergeConfig merges journal.retention bounds", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, {
    journal: { retention: { maxRows: 1000, maxAgeDays: 0 } },
  })
  assert.deepEqual(warnings, [])
  assert.deepEqual(config.journal, { retention: { maxRows: 1000, maxAgeDays: 0 } })
})

/** Invalid retention bounds are rejected with a keeping-default warning and
 *  unknown sub-keys warn like the other sections. */
test("mergeConfig rejects invalid journal.retention values", () => {
  const base = defaultConfig({})
  const negative = mergeConfig(base, { journal: { retention: { maxRows: -1 } } })
  assert.deepEqual(negative.warnings, [
    "config: journal.retention.maxRows must be a non-negative integer (0 = unbounded); keeping default",
  ])
  assert.deepEqual(negative.config.journal, base.journal)
  const fractional = mergeConfig(base, { journal: { retention: { maxAgeDays: 1.5 } } })
  assert.deepEqual(fractional.warnings, [
    "config: journal.retention.maxAgeDays must be a non-negative integer (0 = unbounded); keeping default",
  ])
  const unknownKey = mergeConfig(base, { journal: { retention: { bogus: 1 } } })
  assert.deepEqual(unknownKey.warnings, ['config: unknown journal.retention key "bogus" ignored'])
  const unknownSection = mergeConfig(base, { journal: { bogus: 1 } })
  assert.deepEqual(unknownSection.warnings, ['config: unknown journal key "bogus" ignored'])
  const nonObject = mergeConfig(base, { journal: "nope" })
  assert.deepEqual(nonObject.warnings, ["config: journal must be an object; keeping defaults"])
  const nonObjectRetention = mergeConfig(base, { journal: { retention: "nope" } })
  assert.deepEqual(nonObjectRetention.warnings, [
    "config: journal.retention must be an object; keeping defaults",
  ])
  assert.deepEqual(nonObjectRetention.config.journal, base.journal)
})

/** Injected (setup-time) overrides take precedence over the env layer. */
test("injected overrides win over the env layer", () => {
  const { config } = loadConfig({ [ENV_KEYS.trace]: "0" }, { trace: true })
  assert.equal(config.trace, true)
})

/**
 * Builds a fake repository root: a tempdir with a `.git` directory, an
 * optional `.opencode/turnstile.json`, and an optional global config file.
 * @param opts Global patch, project patch, and whether to create `.git`.
 * @returns The repo root path and the global config file path.
 */
/** A user-config path that never exists: isolates the user file layer
 *  (silent ENOENT) for tests that assert an empty warning list. */
const noUserLayer = path.join(xdgTmp, "no-user-layer.json")

function makeRepo(opts: { global?: object; project?: object; git?: boolean }): {
  root: string
  globalFile: string
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-proj-"))
  if (opts.git !== false) fs.mkdirSync(path.join(root, ".git"))
  if (opts.project !== undefined) {
    fs.mkdirSync(path.join(root, ".opencode"))
    fs.writeFileSync(path.join(root, PROJECT_CONFIG_RELPATH), JSON.stringify(opts.project))
  }
  const globalFile = path.join(root, "global.json")
  if (opts.global !== undefined) fs.writeFileSync(globalFile, JSON.stringify(opts.global))
  return { root, globalFile }
}

/** The project layer applies over defaults when the file exists at the start dir. */
test("project layer is applied", () => {
  const { root } = makeRepo({ project: { readWarn: 10 } })
  const { config, warnings } = loadConfig({ [ENV_KEYS.config]: noUserLayer }, undefined, root)
  assert.equal(config.readWarn, 10)
  assert.deepEqual(warnings, [])
})

/** The walk-up finds the project file at the repo root from a subdirectory. */
test("project file is found from a subdirectory", () => {
  const { root } = makeRepo({ project: { readWarn: 10 } })
  const sub = path.join(root, "deep", "sub")
  fs.mkdirSync(sub, { recursive: true })
  const { config } = loadConfig({}, undefined, sub)
  assert.equal(config.readWarn, 10)
})

/** The walk-up stops at the repository root: a file above `.git` is not picked up. */
test("walk-up stops at the repository root", () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-outside-"))
  fs.mkdirSync(path.join(outside, ".opencode"))
  fs.writeFileSync(path.join(outside, PROJECT_CONFIG_RELPATH), JSON.stringify({ readWarn: 10 }))
  const repo = path.join(outside, "repo")
  fs.mkdirSync(repo)
  fs.mkdirSync(path.join(repo, ".git"))
  const { config } = loadConfig({}, undefined, path.join(repo, "sub"))
  assert.equal(config.readWarn, 8)
})

/** No project file (and no `.git` ancestor) resolves to defaults, silently. */
test("no project file resolves to defaults", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-noproj-"))
  const { config, warnings } = loadConfig({ [ENV_KEYS.config]: noUserLayer }, undefined, root)
  assert.equal(config.readWarn, 8)
  assert.deepEqual(warnings, [])
})

/** Without a `.git` ancestor, a config in an ancestor directory is NOT picked
 *  up: the starting directory is the only candidate. */
test("walk-up without a .git ancestor ignores ancestor configs", () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-nogit-"))
  fs.mkdirSync(path.join(outside, ".opencode"))
  fs.writeFileSync(path.join(outside, PROJECT_CONFIG_RELPATH), JSON.stringify({ readWarn: 10 }))
  const deep = path.join(outside, "a", "b")
  fs.mkdirSync(deep, { recursive: true })
  const { config, warnings } = loadConfig({ [ENV_KEYS.config]: noUserLayer }, undefined, deep)
  assert.equal(config.readWarn, 8)
  assert.deepEqual(warnings, [])
})

/** An absolute TURNSTILE_PROJECT_CONFIG names the project file directly. */
test("env override names the project file", () => {
  const { root } = makeRepo({ project: { readWarn: 10 } })
  const other = path.join(root, "other.json")
  fs.writeFileSync(other, JSON.stringify({ readWarn: 12 }))
  const { config } = loadConfig({ [ENV_KEYS.projectConfig]: other }, undefined, root)
  assert.equal(config.readWarn, 12)
})

/** An absolute TURNSTILE_PROJECT_CONFIG pointing at a missing file is silent. */
test("env override to a missing project file is silent", () => {
  const { root } = makeRepo({ project: { readWarn: 10 } })
  const missing = path.join(root, "missing.json")
  const { config, warnings } = loadConfig(
    { [ENV_KEYS.config]: noUserLayer, [ENV_KEYS.projectConfig]: missing },
    undefined,
    root,
  )
  assert.equal(config.readWarn, 8)
  assert.deepEqual(warnings, [])
})

/** A relative TURNSTILE_PROJECT_CONFIG warns, journals, and falls through to the walk-up. */
test("relative TURNSTILE_PROJECT_CONFIG is ignored with a warning", () => {
  const { root } = makeRepo({ project: { readWarn: 10 } })
  const { config, warnings } = loadConfig(
    { [ENV_KEYS.projectConfig]: "rel/turnstile.json" },
    undefined,
    root,
  )
  assert.equal(config.readWarn, 10)
  assert.ok(
    warnings.some(
      (w) =>
        w ===
        `project config file: env ${ENV_KEYS.projectConfig}="rel/turnstile.json" is empty or relative; ignored`,
    ),
  )
})

/** An empty TURNSTILE_PROJECT_CONFIG warns the same way and falls through to
 *  the walk-up resolution. */
test("empty TURNSTILE_PROJECT_CONFIG is ignored with a warning", () => {
  const { root } = makeRepo({ project: { readWarn: 10 } })
  const { config, warnings } = loadConfig({ [ENV_KEYS.projectConfig]: "" }, undefined, root)
  assert.equal(config.readWarn, 10)
  assert.ok(
    warnings.some(
      (w) =>
        w === `project config file: env ${ENV_KEYS.projectConfig}="" is empty or relative; ignored`,
    ),
  )
})

/** The project layer overrides the global file layer for the same key. */
test("project layer overrides the global file layer", () => {
  const { root, globalFile } = makeRepo({ global: { readWarn: 9 }, project: { readWarn: 10 } })
  const { config, warnings } = loadConfig({ [ENV_KEYS.config]: globalFile }, undefined, root)
  assert.equal(config.readWarn, 10)
  assert.deepEqual(warnings, [])
})

/** The env layer overrides the project layer. */
test("env layer overrides the project layer", () => {
  const { root } = makeRepo({ project: { trace: true } })
  const { config } = loadConfig({ [ENV_KEYS.trace]: "0" }, undefined, root)
  assert.equal(config.trace, false)
})

/** Injected overrides override the project layer. */
test("injected overrides override the project layer", () => {
  const { root } = makeRepo({ project: { readWarn: 10 } })
  const { config } = loadConfig({}, { readWarn: 11 }, root)
  assert.equal(config.readWarn, 11)
})

/** A malformed project file warns once and defaults continue. */
test("malformed project file warns and is skipped", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-badproj-"))
  fs.mkdirSync(path.join(root, ".opencode"))
  fs.writeFileSync(path.join(root, PROJECT_CONFIG_RELPATH), "{not json")
  const { config, warnings } = loadConfig({}, undefined, root)
  assert.equal(config.readWarn, 8)
  const projectWarnings = warnings.filter((w) => w.startsWith("project config file"))
  assert.equal(projectWarnings.length, 1)
  assert.ok(projectWarnings[0]?.includes("unreadable/malformed"))
})

/** A project config path that is a directory warns with the EISDIR message. */
test("project config path that is a directory warns", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-dirproj-"))
  fs.mkdirSync(path.join(root, PROJECT_CONFIG_RELPATH), { recursive: true })
  const { config, warnings } = loadConfig({}, undefined, root)
  assert.equal(config.readWarn, 8)
  assert.equal(
    warnings.filter(
      (w) =>
        w ===
        `project config file ${path.join(root, PROJECT_CONFIG_RELPATH)} is a directory; ignored`,
    ).length,
    1,
  )
})

/** Fail-open contract: malformed JSON yields defaults and a warning, and the
 *  load writes no file (the warning journals later, through the journaler). */
test("malformed config file fails open: defaults + warning, no file", () => {
  const file = path.join(xdgTmp, "broken.json")
  fs.writeFileSync(file, "{not json")
  const { config, warnings } = loadConfig({ [ENV_KEYS.config]: file })
  assert.equal(config.maxReviewerRounds, 2)
  assert.equal(warnings.length, 1)
  assert.ok(warnings[0]?.includes("broken.json"))
  assert.equal(fs.existsSync(path.join(homeTmp, "opencode")), false)
})

/** Pin: a config warning creates no file under the turnstile home. The
 *  plugin's only writes land in the database, through the journaler; a
 *  warning-producing load leaves the home directory untouched. */
test("a config warning creates no file under the turnstile home", () => {
  const home = tmpMetricsDir()
  const file = path.join(xdgTmp, "pin-broken.json")
  fs.writeFileSync(file, "{not json")
  const { warnings } = loadConfig({ [ENV_KEYS.home]: home, [ENV_KEYS.config]: file })
  assert.ok(warnings.some((w) => w.includes("pin-broken.json")))
  assert.equal(fs.existsSync(path.join(home, "opencode")), false)
})

/** defaultConfigPath resolves the user config location from the
 *  environment: an absolute HOME wins, anything else falls back to the OS
 *  home, and the result is always under .config/opencode/turnstile.json. */
test("defaultConfigPath resolves the user config location from the environment", () => {
  assert.equal(
    defaultConfigPath({}),
    path.join(os.homedir(), ".config", "opencode", "turnstile.json"),
    "no HOME falls back to the OS home",
  )
  assert.equal(
    defaultConfigPath({ HOME: "/tmp/envhome" }),
    path.join("/tmp/envhome", ".config", "opencode", "turnstile.json"),
    "an absolute HOME wins",
  )
  assert.equal(
    defaultConfigPath({ HOME: "relative/home" }),
    path.join(os.homedir(), ".config", "opencode", "turnstile.json"),
    "a relative HOME falls back to the OS home",
  )
})

/** The digest is exactly 12 lowercase hex characters. */
test("configDigest returns 12 lowercase hex chars", () => {
  const digest = configDigest(defaultConfig({}))
  assert.match(digest, /^[0-9a-f]{12}$/)
})

/** An independently-built config with the same content digests identically. */
test("configDigest is deterministic across independently-built configs", () => {
  assert.equal(configDigest(defaultConfig({})), configDigest(defaultConfig({})))
})

/** Flipping one key changes the digest. */
test("configDigest flips when a key value changes", () => {
  const base = defaultConfig({})
  const flipped = { ...base, trace: !base.trace }
  assert.notEqual(configDigest(base), configDigest(flipped))
})

/** The continuation carry carries earned flags by default. */
test("defaultConfig sets continuationCarry to true", () => {
  assert.equal(defaultConfig({}).continuationCarry, true)
})

/** continuationCarry runs the shared boolean scalar path: a boolean merges,
 *  a non-boolean is rejected with one generic keeping-default warning. */
test("mergeConfig validates continuationCarry like trace", () => {
  const base = defaultConfig({})
  const ok = mergeConfig(base, { continuationCarry: true })
  assert.equal(ok.config.continuationCarry, true)
  assert.equal(ok.warnings.length, 0)
  const bad = mergeConfig(base, { continuationCarry: "yes" as unknown })
  assert.equal(bad.config.continuationCarry, true)
  assert.deepEqual(bad.warnings, ['config: invalid value for "continuationCarry"; keeping default'])
})

/** A boolean continuationCarry override flips the config digest. */
test("configDigest flips on a continuationCarry override", () => {
  const base = defaultConfig({})
  assert.notEqual(configDigest(base), configDigest({ ...base, continuationCarry: false }))
})

/** (f) readWarn >= readBlock clamps readWarn to readBlock-1 with exactly one warning. */
test("loadConfig clamps readWarn down to readBlock-1 with exactly one warning", () => {
  const file = path.join(xdgTmp, "warn-clamp.json")
  fs.writeFileSync(file, "{}")
  const { config, warnings } = loadConfig(
    { [ENV_KEYS.config]: file },
    { readWarn: 20, readBlock: 15 },
  )
  assert.equal(config.readWarn, 14)
  assert.equal(config.readBlock, 15)
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0], "config: readWarn (20) >= readBlock (15); clamping readWarn to 14")
})

/** (o)/(f) default config never clamps; the resolved default's bareOutput and
 *  digest stay byte-identical to the fully-derived default (the raw default
 *  carries the unset sentinel, so the resolved digest is tied to the derived
 *  list, not the raw default). */
test("loadConfig leaves the default bareOutput and digest unchanged", () => {
  const file = path.join(xdgTmp, "default-stable.json")
  fs.writeFileSync(file, "{}")
  const { config } = loadConfig({
    [ENV_KEYS.config]: file,
    [ENV_KEYS.projectConfig]: noProjectLayer,
  })
  assert.deepEqual(config.agents.bareOutput, ["test-runner", "reviewer", "plan-reviewer"])
  assert.deepEqual(config.agents.reviewerSet, ["reviewer", "reviewer2"])
  assert.equal(config.readWarn, 8)
  assert.equal(config.readBlock, 15)
  const raw = defaultConfig({})
  const fullyDerivedDefault = {
    ...raw,
    agents: {
      ...raw.agents,
      bareOutput: ["test-runner", "reviewer", "plan-reviewer"],
      reviewerSet: ["reviewer", "reviewer2"],
    },
  }
  assert.equal(configDigest(config), configDigest(fullyDerivedDefault))
})

/** (g) a home key in the file layer is dropped by the home pin (a relative
 *  value never reaches the scalar validation), default kept, warned. */
test("loadConfig rejects a relative home from the file layer", () => {
  const file = path.join(xdgTmp, "rel-file.json")
  fs.writeFileSync(file, JSON.stringify({ home: "./metrics" }))
  const { config, warnings } = loadConfig({ [ENV_KEYS.config]: file })
  assert.ok(path.isAbsolute(config.home))
  assert.ok(
    warnings.some((w) => w === homeLayerWarning("config file")),
    "the home pin warning fires",
  )
})

/** (g) an absolute home in the file layer is dropped too: the pin keeps the
 *  home resolvable from the defaults and TURNSTILE_HOME only. */
test("loadConfig never honors a home key from the file layer", () => {
  const file = path.join(xdgTmp, "abs-file-home.json")
  fs.writeFileSync(file, JSON.stringify({ home: "/tmp/file-layer-home" }))
  const env = { [ENV_KEYS.config]: file, [ENV_KEYS.home]: xdgTmp }
  const { config, warnings } = loadConfig(env)
  assert.equal(config.home, xdgTmp)
  assert.ok(warnings.some((w) => w === homeLayerWarning("config file")))
})

/** (g) a relative home from the env layer is rejected, default kept, warned.
 *  Runs in a temp cwd so any journal write stays out of the repo working tree. */
test("loadConfig rejects a relative home from the env layer", async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-rel-"))
  const prev = process.cwd()
  process.chdir(sandbox)
  try {
    const { config, warnings } = loadConfig({ [ENV_KEYS.home]: "rel/metrics" })
    assert.ok(path.isAbsolute(config.home))
    assert.ok(
      warnings.some(
        (w) => w === `env ${ENV_KEYS.home}="rel/metrics" is relative; keeping current value`,
      ),
    )
  } finally {
    process.chdir(prev)
  }
})

/** (g) an absolute home from the env layer passes with no relative warning. */
test("loadConfig accepts an absolute home from the env layer", () => {
  const abs = path.join(xdgTmp, "abs-metrics")
  const { config, warnings } = loadConfig({ [ENV_KEYS.home]: abs })
  assert.equal(config.home, abs)
  const rel = warnings.filter((w) => w.includes("home") && w.includes("relative"))
  assert.equal(rel.length, 0)
})

/** (o) renamed agents without an explicit bareOutput re-derive into bareOutput. */
test("loadConfig derives bareOutput from renamed agents when bareOutput is unset", () => {
  const file = path.join(xdgTmp, "rename.json")
  fs.writeFileSync(
    file,
    JSON.stringify({
      agents: { testRunner: "ci-bot", reviewer: "ci-rev", planReviewer: "ci-plan" },
    }),
  )
  const { config } = loadConfig({ [ENV_KEYS.config]: file })
  assert.deepEqual(config.agents.bareOutput, ["ci-bot", "ci-rev", "ci-plan"])
})

/** (o) derived bareOutput dedups identical agent names (plan-reviewer default kept). */
test("loadConfig dedups derived bareOutput", () => {
  const file = path.join(xdgTmp, "dedupe.json")
  fs.writeFileSync(file, JSON.stringify({ agents: { testRunner: "ci", reviewer: "ci" } }))
  const { config } = loadConfig({ [ENV_KEYS.config]: file })
  assert.deepEqual(config.agents.bareOutput, ["ci", "plan-reviewer"])
})

/** (o) an explicit non-default bareOutput list is kept verbatim, renames ignored. */
test("loadConfig keeps an explicit non-default bareOutput list verbatim", () => {
  const file = path.join(xdgTmp, "explicit.json")
  fs.writeFileSync(
    file,
    JSON.stringify({ agents: { testRunner: "ci-bot", bareOutput: ["ci-bot", "custom-agent"] } }),
  )
  const { config } = loadConfig({ [ENV_KEYS.config]: file })
  assert.deepEqual(config.agents.bareOutput, ["ci-bot", "custom-agent"])
})

/** (o) an explicit list byte-identical to the default literal is still
 *  explicit: it is kept verbatim, so the renamed test-runner is not derived
 *  into it. */
test("loadConfig keeps an explicit bareOutput verbatim even when it equals the default literal", () => {
  const file = path.join(xdgTmp, "default-list.json")
  fs.writeFileSync(
    file,
    JSON.stringify({
      agents: { testRunner: "ci-bot", bareOutput: ["test-runner", "reviewer", "plan-reviewer"] },
    }),
  )
  const { config } = loadConfig({ [ENV_KEYS.config]: file })
  assert.deepEqual(config.agents.bareOutput, ["test-runner", "reviewer", "plan-reviewer"])
})

/** (o) an explicit bareOutput that reorders the default-valued list is kept
 *  verbatim: derivation fires only for the unset default, so a renamed agent
 *  named in an explicit list never silently drops out. */
test("loadConfig keeps a reordered default-valued bareOutput verbatim", () => {
  const file = path.join(xdgTmp, "reordered.json")
  fs.writeFileSync(
    file,
    JSON.stringify({
      agents: { testRunner: "ci-bot", bareOutput: ["reviewer", "test-runner", "plan-reviewer"] },
    }),
  )
  const { config } = loadConfig({ [ENV_KEYS.config]: file })
  assert.deepEqual(config.agents.bareOutput, ["reviewer", "test-runner", "plan-reviewer"])
})

/** (o) a config copied from the shipped example (bareOutput: []) is read as
 *  unset: the loader re-derives the list from the agent names and surfaces one
 *  warning naming the key. */
test("loadConfig re-derives an explicit empty bareOutput (the shipped example's shape)", () => {
  const file = path.join(xdgTmp, "explicit-empty.json")
  fs.writeFileSync(file, JSON.stringify({ agents: { testRunner: "ci-bot", bareOutput: [] } }))
  const { config, warnings } = loadConfig({ [ENV_KEYS.config]: file })
  assert.deepEqual(config.agents.bareOutput, ["ci-bot", "reviewer", "plan-reviewer"])
  assert.equal(warnings.filter((w) => w.includes("bareOutput")).length, 1)
})

/** (o) an explicit empty bareOutput arriving via the injected override layer
 *  (the config a setup injects) is re-derived the same way. */
test("loadConfig re-derives an explicit empty bareOutput from the override layer", () => {
  const { config, warnings } = loadConfig(
    { [ENV_KEYS.home]: xdgTmp },
    { agents: { ...defaultConfig({}).agents, reviewer: "qc-reviewer", bareOutput: [] } },
  )
  assert.deepEqual(config.agents.bareOutput, ["test-runner", "qc-reviewer", "plan-reviewer"])
  assert.ok(
    warnings.some((w) => w.startsWith("config: agents.bareOutput is an explicit empty list")),
  )
})

/** (o) mergeConfig keeps its verbatim contract: an explicit empty list is
 *  stored as-is with no warning; only resolution re-derives it. */
test("mergeConfig stores an explicit empty bareOutput verbatim, deriving only at resolution", () => {
  const { config, warnings } = mergeConfig(defaultConfig({}), { agents: { bareOutput: [] } })
  assert.deepEqual(config.agents.bareOutput, [])
  assert.equal(warnings.length, 0)
})

/** an invalid gateEvidence value keeps the default, names the key, and warns once. */
test("mergeConfig rejects an invalid gateEvidence and keeps the enforce default", () => {
  const base = defaultConfig({})
  assert.equal(base.gateEvidence, "enforce")
  const { config, warnings } = mergeConfig(base, { gateEvidence: "strict" })
  assert.equal(config.gateEvidence, "enforce")
  assert.deepEqual(warnings, [
    'config: gateEvidence must be "enforce", "flag", or "off"; keeping default',
  ])
})

/** every valid gateEvidence literal is accepted verbatim. */
test("mergeConfig accepts each valid gateEvidence literal", () => {
  for (const mode of ["enforce", "flag", "off"] as const) {
    const { config, warnings } = mergeConfig(defaultConfig({}), { gateEvidence: mode })
    assert.equal(config.gateEvidence, mode)
    assert.equal(warnings.length, 0)
  }
})

/** the reviewer-ensemble diversity default is off and each valid literal is
 *  accepted verbatim; an invalid value keeps the default and warns once. */
test("mergeConfig validates reviewEnsembleDiversity literals", () => {
  const base = defaultConfig({})
  assert.equal(base.reviewEnsembleDiversity, "off")
  for (const mode of ["off", "agent", "model"] as const) {
    const { config, warnings } = mergeConfig(base, { reviewEnsembleDiversity: mode })
    assert.equal(config.reviewEnsembleDiversity, mode)
    assert.equal(warnings.length, 0)
  }
  const { config, warnings } = mergeConfig(base, { reviewEnsembleDiversity: "both" })
  assert.equal(config.reviewEnsembleDiversity, "off")
  assert.deepEqual(warnings, [
    'config: reviewEnsembleDiversity must be "off", "agent", or "model"; keeping default',
  ])
})

/** a non-compiling evidencePattern keeps the default and warns naming the key. */
test("mergeConfig rejects a non-compiling evidencePattern and keeps the default", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, { evidencePattern: "(" })
  assert.equal(config.evidencePattern, base.evidencePattern)
  assert.ok(
    warnings.some((w) => w === 'config: invalid value for "evidencePattern"; keeping default'),
  )
})

/** a compiling evidencePattern is accepted, even one overriding the default toolchain. */
test("mergeConfig accepts a compiling custom evidencePattern", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, { evidencePattern: "\\brspec\\b" })
  assert.equal(config.evidencePattern, "\\brspec\\b")
  assert.equal(warnings.length, 0)
})

/** the digest flips when gateEvidence or evidencePattern override defaults. */
test("configDigest flips on evidence-key overrides", () => {
  const base = defaultConfig({})
  assert.notEqual(configDigest(base), configDigest({ ...base, gateEvidence: "flag" }))
  assert.notEqual(configDigest(base), configDigest({ ...base, evidencePattern: "\\brspec\\b" }))
})

/** The default `bashDeny` and `pathDeny` are both empty: the
 *  "unless the user explicitly asks" semantics for git/gh operations belongs
 *  to the host permission system, not a hardcoded denylist. */
test("defaultConfig ships an empty toolPolicy denylist (host permissions govern git/gh consent)", () => {
  const cfg = defaultConfig({})
  assert.deepEqual(cfg.toolPolicy.bashDeny, [])
  assert.deepEqual(cfg.toolPolicy.pathDeny, [])
  assert.equal(cfg.toolPolicy.observeSessionMove, true)
})

/** gitGates defaults: conventional-commit linting on, landing gate on. */
test("defaultConfig ships the gitGates defaults (lint and landing on)", () => {
  const cfg = defaultConfig({})
  assert.equal(cfg.gitGates.commitMessages, true)
  assert.equal(cfg.gitGates.commitFormat, DEFAULT_COMMIT_FORMAT)
  assert.equal(cfg.gitGates.landingGate, true)
  assert.equal(cfg.gitGates.emptyDiffExempt, true)
})

/** decisionLedger defaults: the observe-only decision ledger is on. */
test("defaultConfig ships decisionLedger enabled", () => {
  assert.deepEqual(defaultConfig({}).decisionLedger, { enabled: true })
})

/** A non-object decisionLedger keeps every default and warns once. */
test("mergeConfig rejects a non-object decisionLedger and keeps defaults", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, { decisionLedger: "nope" as unknown })
  assert.deepEqual(config.decisionLedger, base.decisionLedger)
  assert.deepEqual(warnings, ["config: decisionLedger must be an object; keeping defaults"])
})

/** A valid decisionLedger override is applied; an invalid sub-key type keeps the
 *  default with a journaled warning. */
test("mergeConfig applies a valid decisionLedger override and rejects a non-boolean enabled", () => {
  const off = mergeConfig(defaultConfig({}), { decisionLedger: { enabled: false } })
  assert.deepEqual(off.config.decisionLedger, { enabled: false })
  assert.deepEqual(off.warnings, [])
  const bad = mergeConfig(defaultConfig({}), { decisionLedger: { enabled: "yes" } })
  assert.deepEqual(bad.config.decisionLedger, { enabled: true })
  assert.deepEqual(bad.warnings, [
    "config: decisionLedger.enabled must be a boolean; keeping default",
  ])
})

/** The pre-rename `provenance` key is a hard break: it routes through the
 *  generic unknown-key arm, warns, and the flag is dropped. */
test("mergeConfig drops the legacy provenance key with the generic unknown-key warning", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, { provenance: { enabled: false } })
  assert.deepEqual(config.decisionLedger, { enabled: true })
  assert.deepEqual(warnings, ['config: unknown key "provenance" ignored'])
})

/** Unknown decisionLedger sub-keys are ignored with a warning. */
test("mergeConfig ignores unknown decisionLedger sub-keys", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, { decisionLedger: { bogus: 1 } })
  assert.deepEqual(config.decisionLedger, base.decisionLedger)
  assert.deepEqual(warnings, ['config: unknown decisionLedger key "bogus" ignored'])
})

/** loopGuard defaults: enabled with per-kind thresholds tightening by
 *  evidence strength (tool 8, test 4, review 2). */
test("defaultConfig ships loopGuard enabled with per-kind thresholds", () => {
  assert.deepEqual(defaultConfig({}).loopGuard, {
    enabled: true,
    tool: { threshold: 8 },
    test: { threshold: 4 },
    review: { threshold: 2 },
  })
})

/** A non-object loopGuard keeps every default and warns once. */
test("mergeConfig rejects a non-object loopGuard and keeps defaults", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, { loopGuard: "nope" as unknown })
  assert.deepEqual(config.loopGuard, base.loopGuard)
  assert.deepEqual(warnings, ["config: loopGuard must be an object; keeping defaults"])
})

/** A valid per-kind patch merges two levels deep; other kinds keep defaults. */
test("mergeConfig applies a valid loopGuard per-kind patch two levels deep", () => {
  const { config, warnings } = mergeConfig(defaultConfig({}), {
    loopGuard: { tool: { threshold: 12 } },
  })
  assert.equal(config.loopGuard.tool.threshold, 12)
  assert.equal(config.loopGuard.test.threshold, 4)
  assert.equal(config.loopGuard.review.threshold, 2)
  assert.equal(config.loopGuard.enabled, true)
  assert.deepEqual(warnings, [])
})

/** A boolean `enabled` patch applies (both true and false). */
test("mergeConfig applies a boolean loopGuard.enabled patch", () => {
  const off = mergeConfig(defaultConfig({}), { loopGuard: { enabled: false } })
  assert.equal(off.config.loopGuard.enabled, false)
  assert.deepEqual(off.warnings, [])
  const on = mergeConfig(defaultConfig({}), {
    loopGuard: { enabled: false },
  })
  const back = mergeConfig(on.config, { loopGuard: { enabled: true } })
  assert.equal(back.config.loopGuard.enabled, true)
  assert.deepEqual(back.warnings, [])
})

/** A non-boolean `enabled` keeps the default with a warning. */
test("mergeConfig rejects a non-boolean loopGuard.enabled", () => {
  const { config, warnings } = mergeConfig(defaultConfig({}), {
    loopGuard: { enabled: "yes" },
  })
  assert.equal(config.loopGuard.enabled, true)
  assert.deepEqual(warnings, ["config: loopGuard.enabled must be a boolean; keeping default"])
})

/** A non-object kind keeps that kind's default with a warning. */
test("mergeConfig rejects a non-object loopGuard kind", () => {
  const { config, warnings } = mergeConfig(defaultConfig({}), {
    loopGuard: { tool: 8 },
  })
  assert.equal(config.loopGuard.tool.threshold, 8)
  assert.deepEqual(warnings, ["config: loopGuard.tool must be an object; keeping default"])
})

/** A sub-1 or non-number threshold keeps the kind's default with a warning
 *  (a 0 threshold would suspend on the first occurrence). */
test("mergeConfig rejects a loopGuard threshold below 1 or non-numeric", () => {
  const zero = mergeConfig(defaultConfig({}), { loopGuard: { tool: { threshold: 0 } } })
  assert.equal(zero.config.loopGuard.tool.threshold, 8)
  assert.ok(
    zero.warnings.includes(
      "config: loopGuard.tool.threshold must be a number >= 1; keeping default",
    ),
  )
  const neg = mergeConfig(defaultConfig({}), { loopGuard: { test: { threshold: -1 } } })
  assert.equal(neg.config.loopGuard.test.threshold, 4)
  assert.ok(
    neg.warnings.includes(
      "config: loopGuard.test.threshold must be a number >= 1; keeping default",
    ),
  )
  const str = mergeConfig(defaultConfig({}), { loopGuard: { review: { threshold: "2" } } })
  assert.equal(str.config.loopGuard.review.threshold, 2)
  assert.ok(
    str.warnings.includes(
      "config: loopGuard.review.threshold must be a number >= 1; keeping default",
    ),
  )
})

/** Unknown keys at both levels are ignored with a warning each. */
test("mergeConfig ignores unknown loopGuard keys at both levels", () => {
  const top = mergeConfig(defaultConfig({}), { loopGuard: { bogus: 1 } })
  assert.deepEqual(top.config.loopGuard, defaultConfig({}).loopGuard)
  assert.deepEqual(top.warnings, ['config: unknown loopGuard key "bogus" ignored'])
  const nested = mergeConfig(defaultConfig({}), { loopGuard: { tool: { bogus: 1 } } })
  assert.deepEqual(nested.config.loopGuard, defaultConfig({}).loopGuard)
  assert.deepEqual(nested.warnings, ['config: unknown loopGuard.tool key "bogus" ignored'])
})

/** The default commitFormat compiles as a `^…$` + `"s"` pattern. */
test("defaultConfig commitFormat compiles as a conventional-commit regex", () => {
  const re = new RegExp(`^${DEFAULT_COMMIT_FORMAT}$`, "s")
  assert.equal(re.test("feat: fix the bug"), true)
  assert.equal(re.test("feat(api)!: big change"), true)
  assert.equal(re.test("feat no separator"), false)
})

/** A non-object gitGates keeps every default and warns once. */
test("mergeConfig rejects a non-object gitGates and keeps defaults", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, { gitGates: "nope" as unknown })
  assert.deepEqual(config.gitGates, base.gitGates)
  assert.deepEqual(warnings, ["config: gitGates must be an object; keeping defaults"])
})

/** Valid gitGates overrides are applied one level deep. */
test("mergeConfig applies valid gitGates overrides", () => {
  const base = defaultConfig({})
  const { config } = mergeConfig(base, {
    gitGates: { commitMessages: false, landingGate: false },
  })
  assert.equal(config.gitGates.commitMessages, false)
  assert.equal(config.gitGates.landingGate, false)
  // Untouched sub-keys keep their defaults.
  assert.equal(config.gitGates.commitFormat, DEFAULT_COMMIT_FORMAT)
})

/** A non-boolean commitMessages/landingGate keeps the default and warns. */
test("mergeConfig rejects non-boolean gitGates sub-keys", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, {
    gitGates: { commitMessages: "yes", landingGate: 1 },
  })
  assert.equal(config.gitGates.commitMessages, true)
  assert.equal(config.gitGates.landingGate, true)
  assert.deepEqual(warnings, [
    "config: gitGates.commitMessages must be a boolean; keeping default",
    "config: gitGates.landingGate must be a boolean; keeping default",
  ])
})

/** gitGates.emptyDiffExempt defaults true (the frictionless posture: the
 *  probe releases only pushes git proves land nothing) and keeps the default
 *  on a non-boolean. */
test("gitGates.emptyDiffExempt defaults true and keeps the default on a non-boolean", () => {
  assert.equal(defaultConfig({}).gitGates.emptyDiffExempt, true)
  const { config, warnings } = mergeConfig(defaultConfig({}), {
    gitGates: { emptyDiffExempt: "yes" },
  })
  assert.equal(config.gitGates.emptyDiffExempt, true)
  assert.ok(
    warnings.some(
      (w) => w === "config: gitGates.emptyDiffExempt must be a boolean; keeping default",
    ),
  )
})

/** gitGates.evidenceFreshGate defaults true (an approved push demands a
 *  fresh evidence bundle), accepts a boolean override, and keeps the default
 *  with a warning on a non-boolean. */
test("gitGates.evidenceFreshGate defaults true, merges booleans, warns otherwise", () => {
  assert.equal(defaultConfig({}).gitGates.evidenceFreshGate, true)
  const on = mergeConfig(defaultConfig({}), { gitGates: { evidenceFreshGate: false } })
  assert.equal(on.config.gitGates.evidenceFreshGate, false, "a boolean override is kept")
  assert.deepEqual(on.warnings, [], "a boolean override warns nothing")
  const { config, warnings } = mergeConfig(defaultConfig({}), {
    gitGates: { evidenceFreshGate: "no" },
  })
  assert.equal(config.gitGates.evidenceFreshGate, true)
  assert.ok(
    warnings.some(
      (w) => w === "config: gitGates.evidenceFreshGate must be a boolean; keeping default",
    ),
  )
})

/** A non-compiling commitFormat is dropped with a warning; the default survives. */
test("mergeConfig rejects a non-compiling gitGates.commitFormat", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, { gitGates: { commitFormat: "(" } })
  assert.equal(config.gitGates.commitFormat, DEFAULT_COMMIT_FORMAT)
  assert.deepEqual(warnings, [
    "config: gitGates.commitFormat is not a valid regex; keeping default",
  ])
})

/** A well-shaped commitFormat override is kept. */
test("mergeConfig keeps a valid gitGates.commitFormat override", () => {
  const base = defaultConfig({})
  const { config } = mergeConfig(base, { gitGates: { commitFormat: "\\bcowsay\\b" } })
  assert.equal(config.gitGates.commitFormat, "\\bcowsay\\b")
})

/** commitRetryThreshold defaults 3; a non-positive or non-number keeps the default and warns. */
test("mergeConfig validates gitGates.commitRetryThreshold", () => {
  assert.equal(defaultConfig({}).gitGates.commitRetryThreshold, 3)
  const bad = mergeConfig(defaultConfig({}), { gitGates: { commitRetryThreshold: 0 } })
  assert.equal(bad.config.gitGates.commitRetryThreshold, 3)
  const nonNumber = mergeConfig(defaultConfig({}), { gitGates: { commitRetryThreshold: "3" } })
  assert.equal(nonNumber.config.gitGates.commitRetryThreshold, 3)
  assert.ok(
    bad.warnings.includes(
      "config: gitGates.commitRetryThreshold must be a positive number; keeping default",
    ),
  )
  assert.ok(
    nonNumber.warnings.includes(
      "config: gitGates.commitRetryThreshold must be a positive number; keeping default",
    ),
  )
  const good = mergeConfig(defaultConfig({}), { gitGates: { commitRetryThreshold: 5 } })
  assert.equal(good.config.gitGates.commitRetryThreshold, 5)
  assert.deepEqual(good.warnings, [])
})

/** commitRetryWindowMs defaults 60000; a negative or non-number keeps the default and warns. */
test("mergeConfig validates gitGates.commitRetryWindowMs", () => {
  assert.equal(defaultConfig({}).gitGates.commitRetryWindowMs, 60_000)
  const negative = mergeConfig(defaultConfig({}), { gitGates: { commitRetryWindowMs: -1 } })
  assert.equal(negative.config.gitGates.commitRetryWindowMs, 60_000)
  const nonNumber = mergeConfig(defaultConfig({}), { gitGates: { commitRetryWindowMs: null } })
  assert.equal(nonNumber.config.gitGates.commitRetryWindowMs, 60_000)
  assert.ok(
    negative.warnings.includes(
      "config: gitGates.commitRetryWindowMs must be a non-negative number; keeping default",
    ),
  )
  assert.ok(
    nonNumber.warnings.includes(
      "config: gitGates.commitRetryWindowMs must be a non-negative number; keeping default",
    ),
  )
  const good = mergeConfig(defaultConfig({}), { gitGates: { commitRetryWindowMs: 1000 } })
  assert.equal(good.config.gitGates.commitRetryWindowMs, 1000)
  assert.deepEqual(good.warnings, [])
})

/** Unknown gitGates sub-keys are ignored with a warning. */
test("mergeConfig ignores unknown gitGates sub-keys", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, { gitGates: { bogus: 1 } })
  assert.deepEqual(config.gitGates, base.gitGates)
  assert.deepEqual(warnings, ['config: unknown gitGates key "bogus" ignored'])
})

/** flipping a gitGates value flips the config digest. */
test("configDigest flips when a gitGates value changes", () => {
  const base = defaultConfig({})
  const before = configDigest(base)
  const after = configDigest({ ...base, gitGates: { ...base.gitGates, landingGate: false } })
  assert.notEqual(before, after)
})

/** A non-object toolPolicy keeps every default and warns once. */
test("mergeConfig rejects a non-object toolPolicy and keeps defaults", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, { toolPolicy: "nope" as unknown })
  assert.deepEqual(config.toolPolicy, base.toolPolicy)
  assert.deepEqual(warnings, ["config: toolPolicy must be an object; keeping defaults"])
})

/** observeSessionMove must be a boolean; a non-boolean keeps the default. */
test("mergeConfig rejects a non-boolean toolPolicy.observeSessionMove", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, {
    toolPolicy: { observeSessionMove: "yes" },
  })
  assert.equal(config.toolPolicy.observeSessionMove, true)
  assert.deepEqual(warnings, [
    "config: toolPolicy.observeSessionMove must be a boolean; keeping default",
  ])
})

/** journalGuard must be a boolean; a non-boolean keeps the default true. */
test("mergeConfig rejects a non-boolean toolPolicy.journalGuard", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, {
    toolPolicy: { journalGuard: "yes" },
  })
  assert.equal(config.toolPolicy.journalGuard, true)
  assert.deepEqual(warnings, ["config: toolPolicy.journalGuard must be a boolean; keeping default"])
  const off = mergeConfig(defaultConfig({}), { toolPolicy: { journalGuard: false } })
  assert.equal(off.config.toolPolicy.journalGuard, false)
  assert.deepEqual(off.warnings, [])
})

/** bashWriteGate must be a boolean; a non-boolean keeps the default true. */
test("mergeConfig rejects a non-boolean toolPolicy.bashWriteGate", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, {
    toolPolicy: { bashWriteGate: "yes" },
  })
  assert.equal(config.toolPolicy.bashWriteGate, true)
  assert.deepEqual(warnings, [
    "config: toolPolicy.bashWriteGate must be a boolean; keeping default",
  ])
  const on = mergeConfig(defaultConfig({}), { toolPolicy: { bashWriteGate: false } })
  assert.equal(on.config.toolPolicy.bashWriteGate, false)
  assert.deepEqual(on.warnings, [])
})

/** A well-shaped list drops only the non-compiling element, keeps the rest. */
test("mergeConfig drops one non-compiling toolPolicy.bashDeny element, keeps the rest", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, {
    toolPolicy: { bashDeny: ["\\bnpm\\s+test\\b", "("] },
  })
  assert.deepEqual(config.toolPolicy.bashDeny, ["\\bnpm\\s+test\\b"])
  assert.deepEqual(warnings, [
    "config: toolPolicy.bashDeny[1] is not a valid regex; dropping element",
  ])
})

/**
 * Bad elements are dropped element-wise — a non-string, an empty string, and a
 * blank string are each discarded while the compilable strings survive
 * instead of the whole array being rejected. Each drop is named by index;
 * the surviving list is just the filtered sources.
 */
test("mergeConfig drops non-string and empty bashDeny elements, keeps the rest", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, {
    toolPolicy: {
      bashDeny: ["\\bnpm\\s+test\\b", 123, "", "   ", "\\bgit\\s+status\\b"],
    },
  })
  assert.deepEqual(config.toolPolicy.bashDeny, ["\\bnpm\\s+test\\b", "\\bgit\\s+status\\b"])
  assert.deepEqual(warnings, [
    "config: toolPolicy.bashDeny[1] is not a non-empty string; dropping element",
    "config: toolPolicy.bashDeny[2] is not a non-empty string; dropping element",
    "config: toolPolicy.bashDeny[3] is not a non-empty string; dropping element",
  ])
})

/**
 * A dropped element is warned by loadConfig: the bad element never reaches
 * the resolved config, and each drop is named in the returned warnings, so a
 * config typo weakens the denylist visibly rather than silently. Non-array
 * values fall back to the default.
 */
test("loadConfig warns for each dropped bashDeny element", () => {
  const file = path.join(xdgTmp, "tp-bad-elements.json")
  fs.writeFileSync(
    file,
    JSON.stringify({
      toolPolicy: { bashDeny: ["\\bnpm\\s+test\\b", 42, ""], pathDeny: ["valid-regex"] },
    }),
  )
  const { config, warnings } = loadConfig({ [ENV_KEYS.config]: file })
  assert.deepEqual(config.toolPolicy.bashDeny, ["\\bnpm\\s+test\\b"])
  assert.deepEqual(config.toolPolicy.pathDeny, ["valid-regex"])
  const drops = warnings.filter(
    (w) =>
      w.includes("bashDeny[1] is not a non-empty string") ||
      w.includes("bashDeny[2] is not a non-empty string"),
  )
  assert.equal(drops.length, 2)
})

/** A non-array toolPolicy.bashDeny keeps the default and warns once. */
test("mergeConfig rejects a non-array toolPolicy.pathDeny and keeps defaults", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, {
    toolPolicy: { pathDeny: "not-an-array" },
  })
  assert.deepEqual(config.toolPolicy.pathDeny, [])
  assert.deepEqual(warnings, [
    "config: toolPolicy.pathDeny must be an array of non-empty strings; keeping default",
  ])
})

/** Unknown toolPolicy sub-keys are ignored with one warning. */
test("mergeConfig ignores unknown toolPolicy sub-keys", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, {
    toolPolicy: { bogus: true },
  })
  assert.deepEqual(config.toolPolicy, base.toolPolicy)
  assert.deepEqual(warnings, ['config: unknown toolPolicy key "bogus" ignored'])
})

/** Overrides merge one level deep: a supplied key keeps unmentioned defaults. */
test("loadConfig merges toolPolicy one level deep", () => {
  const file = path.join(xdgTmp, "tp-deep.json")
  fs.writeFileSync(file, JSON.stringify({ toolPolicy: { observeSessionMove: false } }))
  const { config } = loadConfig({ [ENV_KEYS.config]: file })
  assert.equal(config.toolPolicy.observeSessionMove, false)
  assert.deepEqual(config.toolPolicy.bashDeny, defaultConfig({}).toolPolicy.bashDeny)
})

/** The config digest flips when toolPolicy.bashDeny changes from the default. */
test("configDigest flips when a toolPolicy value changes", () => {
  const base = defaultConfig({})
  assert.notEqual(
    configDigest(base),
    configDigest({ ...base, toolPolicy: { ...base.toolPolicy, bashDeny: ["\\bnpm\\b"] } }),
  )
})

/** Each legacy meta-mode key is dropped with a surfaced warning and never
 *  honored: toolPolicy.mode, gitGates.mode, and handsOnGate load clean
 *  without them and the enforcement stays on. */
test("legacy meta-mode keys are dropped with a warning and never honored", () => {
  const base = defaultConfig({})
  const tp = mergeConfig(base, { toolPolicy: { mode: "shadow" } as unknown })
  assert.deepEqual(tp.config.toolPolicy, base.toolPolicy)
  assert.deepEqual(tp.warnings, [
    'config: unknown key "toolPolicy.mode" removed: the bash/path denylist is now always enforced; use TURNSTILE OFF: to suspend',
  ])
  const gg = mergeConfig(base, { gitGates: { mode: "enforce" } as unknown })
  assert.deepEqual(gg.config.gitGates, base.gitGates)
  assert.deepEqual(gg.warnings, [
    'config: unknown key "gitGates.mode" removed: commit lint and the landing gate are always enforced when their boolean keys are true; use TURNSTILE OFF: to suspend',
  ])
  const ho = mergeConfig(base, { handsOnGate: "enforce" } as never)
  assert.equal("handsOnGate" in ho.config, false)
  assert.deepEqual(ho.warnings, [
    'config: unknown key "handsOnGate" removed: the parent hands-on gate is now always enforced; use TURNSTILE OFF: to suspend',
  ])
})

/** An invalid reviewEnsemble value keeps the enforce default, names the key,
 *  and warns once (mirrors the gateEvidence rejection). */
test("mergeConfig rejects an invalid reviewEnsemble and keeps the enforce default", () => {
  const base = defaultConfig({})
  assert.equal(base.reviewEnsemble, "enforce")
  const { config, warnings } = mergeConfig(base, { reviewEnsemble: "strict" })
  assert.equal(config.reviewEnsemble, "enforce")
  assert.deepEqual(warnings, [
    'config: reviewEnsemble must be "enforce" or "advise"; keeping default',
  ])
})

/** Each valid reviewEnsemble literal merges verbatim with no warning. */
test("mergeConfig accepts each valid reviewEnsemble literal", () => {
  for (const mode of ["enforce", "advise"] as const) {
    const { config, warnings } = mergeConfig(defaultConfig({}), { reviewEnsemble: mode })
    assert.equal(config.reviewEnsemble, mode)
    assert.equal(warnings.length, 0)
  }
})

/** The digest flips when reviewEnsemble overrides the enforce default. */
test("configDigest flips on reviewEnsemble overrides", () => {
  const base = defaultConfig({})
  assert.notEqual(configDigest(base), configDigest({ ...base, reviewEnsemble: "advise" }))
})

/** sessionSummary defaults to quiet and validates its three literals. */
test("sessionSummary defaults to quiet and accepts on/quiet/off", () => {
  assert.equal(defaultConfig({}).sessionSummary, "quiet")
  for (const mode of ["on", "quiet", "off"] as const) {
    const { config, warnings } = mergeConfig(defaultConfig({}), { sessionSummary: mode })
    assert.equal(config.sessionSummary, mode)
    assert.equal(warnings.length, 0)
  }
})

/** An invalid sessionSummary value keeps the quiet default and names the
 *  three accepted literals; a non-string rejects the same way. */
test("mergeConfig rejects an invalid sessionSummary and keeps the quiet default", () => {
  const base = defaultConfig({})
  for (const bad of ["loud", 42, true]) {
    const { config, warnings } = mergeConfig(base, { sessionSummary: bad })
    assert.equal(config.sessionSummary, "quiet")
    assert.deepEqual(warnings, [
      'config: sessionSummary must be "on", "quiet", or "off"; keeping default',
    ])
  }
})

/** The digest flips when sessionSummary overrides the quiet default. */
test("configDigest flips on sessionSummary overrides", () => {
  const base = defaultConfig({})
  assert.notEqual(configDigest(base), configDigest({ ...base, sessionSummary: "on" }))
})

/** tokenUsage defaults to summary and validates its three literals. */
test("tokenUsage defaults to summary and accepts off/summary/per-message", () => {
  assert.equal(defaultConfig({}).tokenUsage, "summary")
  for (const mode of ["off", "summary", "per-message"] as const) {
    const { config, warnings } = mergeConfig(defaultConfig({}), { tokenUsage: mode })
    assert.equal(config.tokenUsage, mode)
    assert.equal(warnings.length, 0)
  }
})

/** An invalid tokenUsage value keeps the summary default and names the
 *  three accepted literals; a non-string rejects the same way. */
test("mergeConfig rejects an invalid tokenUsage and keeps the summary default", () => {
  const base = defaultConfig({})
  for (const bad of ["loud", 42, true]) {
    const { config, warnings } = mergeConfig(base, { tokenUsage: bad })
    assert.equal(config.tokenUsage, "summary")
    assert.deepEqual(warnings, [
      'config: tokenUsage must be "off", "summary", or "per-message"; keeping default',
    ])
  }
})

/** The digest flips when tokenUsage overrides the summary default. */
test("configDigest flips on tokenUsage overrides", () => {
  const base = defaultConfig({})
  assert.notEqual(configDigest(base), configDigest({ ...base, tokenUsage: "off" }))
})

/** The token-budget keys default inert: advise mode with both caps at 0
 *  (unlimited), and the mode validates its three literals. */
test("tokenBudgetMode defaults to advise and accepts off/advise/enforce", () => {
  const cfg = defaultConfig({})
  assert.equal(cfg.tokenBudgetMode, "advise")
  assert.equal(cfg.maxTokensPerTask, 0)
  assert.equal(cfg.maxCostPerTaskUsd, 0)
  for (const mode of ["off", "advise", "enforce"] as const) {
    const { config, warnings } = mergeConfig(defaultConfig({}), { tokenBudgetMode: mode })
    assert.equal(config.tokenBudgetMode, mode)
    assert.equal(warnings.length, 0)
  }
})

/** An invalid tokenBudgetMode keeps the advise default and names the three
 *  accepted literals; a non-string rejects the same way. */
test("mergeConfig rejects an invalid tokenBudgetMode and keeps the advise default", () => {
  const base = defaultConfig({})
  for (const bad of ["block", 42, true]) {
    const { config, warnings } = mergeConfig(base, { tokenBudgetMode: bad })
    assert.equal(config.tokenBudgetMode, "advise")
    assert.deepEqual(warnings, [
      'config: tokenBudgetMode must be "off", "advise", or "enforce"; keeping default',
    ])
  }
})

/** The digest flips when a token-budget key overrides its default. */
test("configDigest flips on token-budget overrides", () => {
  const base = defaultConfig({})
  assert.notEqual(configDigest(base), configDigest({ ...base, tokenBudgetMode: "enforce" }))
  assert.notEqual(configDigest(base), configDigest({ ...base, maxTokensPerTask: 1000 }))
  assert.notEqual(configDigest(base), configDigest({ ...base, maxCostPerTaskUsd: 0.5 }))
})

/** escalation defaults to block and validates its two literals. */
test("escalation defaults to block and accepts block/ask", () => {
  assert.equal(defaultConfig({}).escalation, "block")
  for (const mode of ["block", "ask"] as const) {
    const { config, warnings } = mergeConfig(defaultConfig({}), { escalation: mode })
    assert.equal(config.escalation, mode)
    assert.equal(warnings.length, 0)
  }
})

/** An invalid escalation value keeps the block default and names the two
 *  accepted literals; a non-string rejects the same way. */
test("mergeConfig rejects an invalid escalation and keeps the block default", () => {
  const base = defaultConfig({})
  for (const bad of ["bogus", 42, true]) {
    const { config, warnings } = mergeConfig(base, { escalation: bad })
    assert.equal(config.escalation, "block")
    assert.deepEqual(warnings, ['config: escalation must be "block" or "ask"; keeping default'])
  }
})

/** The digest flips when escalation overrides the block default. */
test("configDigest flips on escalation overrides", () => {
  const base = defaultConfig({})
  assert.notEqual(configDigest(base), configDigest({ ...base, escalation: "ask" }))
})

/** Enforce mode plus maxReviewerRounds: 1 is clamped to 2 with a warning
 *  naming the original value: below 2 the second required reviewer dispatch
 *  is capped away, the ensemble never completes, and the landing gate stays
 *  red no matter what the reviewers say. */
test("loadConfig clamps maxReviewerRounds to 2 under enforce and warns", () => {
  const file = path.join(xdgTmp, "rev-ensemble.json")
  fs.writeFileSync(file, "{}")
  const { config, warnings } = loadConfig(
    { [ENV_KEYS.config]: file },
    { reviewEnsemble: "enforce", maxReviewerRounds: 1 },
  )
  assert.equal(config.reviewEnsemble, "enforce")
  assert.equal(config.maxReviewerRounds, 2)
  assert.equal(
    warnings.some(
      (w) =>
        w ===
        "config: reviewEnsemble enforce needs maxReviewerRounds >= 2 (got 1); clamping maxReviewerRounds to 2",
    ),
    true,
  )
})

/** Enforce mode plus maxReviewerRounds: 2 is satisfiable and stays silent on
 *  the ensemble invariant. */
test("loadConfig stays silent on the ensemble invariant at maxReviewerRounds 2", () => {
  const file = path.join(xdgTmp, "rev-ensemble-ok.json")
  fs.writeFileSync(file, "{}")
  const { warnings } = loadConfig(
    { [ENV_KEYS.config]: file },
    { reviewEnsemble: "enforce", maxReviewerRounds: 2 },
  )
  assert.ok(!warnings.some((w) => w.includes("reviewEnsemble enforce needs")))
})

/** Advise mode never trips the maxReviewerRounds invariant, even below 2,
 *  since advise does not gate on the count. */
test("loadConfig never warns the ensemble invariant in advise mode", () => {
  const file = path.join(xdgTmp, "rev-ensemble-advise.json")
  fs.writeFileSync(file, "{}")
  const { warnings } = loadConfig(
    { [ENV_KEYS.config]: file },
    { reviewEnsemble: "advise", maxReviewerRounds: 1 },
  )
  assert.ok(!warnings.some((w) => w.includes("reviewEnsemble enforce needs")))
})

/** The exact agent-diversity warning text, byte-stable for assertions: a
 *  one-entry effective reviewer set under enforce cannot satisfy the
 *  two-distinct-dispatch clause. */
const DIVERSITY_WARNING =
  'config: reviewEnsembleDiversity "agent" needs at least 2 distinct ' +
  "agents.reviewerSet entries (got 1); add a second reviewer agent to " +
  'agents.reviewerSet or set reviewEnsembleDiversity "off"'

/** Enforce mode plus agent diversity over an explicitly single-member
 *  reviewer set is unsatisfiable at delivery: the load keeps both values and
 *  warns with the exact fix-naming text. */
test("loadConfig warns when agent diversity has a one-entry reviewer set", () => {
  const file = path.join(xdgTmp, "diversity-unsat.json")
  fs.writeFileSync(file, JSON.stringify({ agents: { reviewerSet: ["reviewer"] } }))
  const { config, warnings } = loadConfig(
    { [ENV_KEYS.config]: file },
    { reviewEnsemble: "enforce", reviewEnsembleDiversity: "agent" },
  )
  assert.equal(config.reviewEnsembleDiversity, "agent")
  assert.equal(config.reviewEnsemble, "enforce")
  assert.ok(warnings.includes(DIVERSITY_WARNING))
})

/** Advise mode skips the diversity clause at runtime, so the same one-entry
 *  set stays silent at load. */
test("loadConfig stays silent for agent diversity under advise", () => {
  const file = path.join(xdgTmp, "diversity-advise.json")
  fs.writeFileSync(file, "{}")
  const { warnings } = loadConfig(
    { [ENV_KEYS.config]: file },
    { reviewEnsemble: "advise", reviewEnsembleDiversity: "agent" },
  )
  assert.ok(!warnings.some((w) => w.includes("reviewEnsembleDiversity")))
})

/** Model diversity is observed at delivery, not at config time, so the load
 *  stays silent even with a one-entry reviewer set under enforce. */
test("loadConfig stays silent for model diversity with a one-entry set", () => {
  const file = path.join(xdgTmp, "diversity-model.json")
  fs.writeFileSync(file, "{}")
  const { warnings } = loadConfig({ [ENV_KEYS.config]: file }, { reviewEnsembleDiversity: "model" })
  assert.ok(!warnings.some((w) => w.includes("reviewEnsembleDiversity")))
})

/** A two-entry reviewer set satisfies the structural precondition: the two
 *  counted dispatches can carry distinct agent identities, so no warning. */
test("loadConfig stays silent when the reviewer set has two distinct entries", () => {
  const file = path.join(xdgTmp, "diversity-two.json")
  fs.writeFileSync(file, "{}")
  const { config, warnings } = loadConfig(
    { [ENV_KEYS.config]: file },
    {
      reviewEnsemble: "enforce",
      reviewEnsembleDiversity: "agent",
      agents: { ...defaultConfig({}).agents, reviewerSet: ["reviewer", "reviewer2"] },
    },
  )
  assert.deepEqual(config.agents.reviewerSet, ["reviewer", "reviewer2"])
  assert.ok(!warnings.some((w) => w.includes("reviewEnsembleDiversity")))
})

/** A configured set that excludes the scalar primary holds one entry before
 *  derivation and two after: the diversity check reads the derived set (the
 *  load derives reviewers before validating), so the combination stays
 *  silent. */
test("loadConfig validates agent diversity against the derived reviewer set", () => {
  const file = path.join(xdgTmp, "diversity-derived.json")
  fs.writeFileSync(file, "{}")
  const { config, warnings } = loadConfig(
    { [ENV_KEYS.config]: file },
    {
      reviewEnsemble: "enforce",
      reviewEnsembleDiversity: "agent",
      agents: { ...defaultConfig({}).agents, reviewerSet: ["reviewer2"] },
    },
  )
  assert.deepEqual(config.agents.reviewerSet, ["reviewer", "reviewer2"])
  assert.ok(!warnings.some((w) => w.includes("reviewEnsembleDiversity")))
})

/** The distinct count trims entries before counting: the host resolves
 *  reviewer names trimmed, so a whitespace-padded duplicate is one identity,
 *  not two. */
test("loadConfig counts a whitespace-padded reviewerSet entry as a duplicate", () => {
  const file = path.join(xdgTmp, "diversity-padded.json")
  fs.writeFileSync(file, "{}")
  const { warnings } = loadConfig(
    { [ENV_KEYS.config]: file },
    {
      reviewEnsemble: "enforce",
      reviewEnsembleDiversity: "agent",
      agents: { ...defaultConfig({}).agents, reviewerSet: ["reviewer", " reviewer "] },
    },
  )
  assert.ok(warnings.includes(DIVERSITY_WARNING))
})

/** A direct validateResolved call on a config whose scalar primary is the
 *  shipped second reviewer (the unset reviewer-set sentinel still in place)
 *  derives the one-entry set and warns: the default pair collapses when the
 *  primary already is the second reviewer. */
test("validateResolved warns for agent diversity on the unset-sentinel reviewer set", () => {
  const cfg = defaultConfig({})
  cfg.agents.reviewer = "reviewer2"
  cfg.reviewEnsembleDiversity = "agent"
  const warnings = validateResolved(cfg).filter((w) => w.includes("reviewEnsembleDiversity"))
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0], DIVERSITY_WARNING)
})

/**
 * A loadConfig call injecting a temp metricsDir as the home override returns
 * its warnings untouched: the warning list is the load's only output channel
 * (the runtime journals the warnings once the journaler exists).
 */
test("loadConfig returns the reviewEnsemble warnings under an injected home override", () => {
  const metricsDir = tmpMetricsDir()
  const file = path.join(xdgTmp, "rev-ensemble-sink.json")
  fs.writeFileSync(file, "{}")
  const { warnings } = loadConfig(
    { [ENV_KEYS.config]: file },
    { home: metricsDir, reviewEnsemble: "enforce", maxReviewerRounds: 1 },
  )
  assert.ok(warnings.length > 0)
  assert.ok(warnings.some((w) => w.includes("reviewEnsemble enforce needs")))
  assert.equal(fs.existsSync(path.join(metricsDir, "opencode")), false)
})

/** mergeConfig skips any non-object patch (array, string, number, null) with
 *  exactly one "expected an object" warning and leaves the base untouched. */
test("mergeConfig warns when the patch is not an object", () => {
  const base = defaultConfig({})
  for (const patch of [[1, 2], "str", 42, null]) {
    const { config, warnings } = mergeConfig(base, patch)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? "", /expected an object, got /)
    assert.deepEqual(config.agents, base.agents)
  }
})

/** A non-object agents value is rejected with one warning and every agent
 *  keeps its default. */
test("mergeConfig keeps defaults when agents is not an object", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, { agents: "nope" })
  assert.ok(warnings.some((w) => w.includes("agents must be an object")))
  assert.deepEqual(config.agents, base.agents)
})

/** A non-string agent name is rejected with a warning and that agent keeps
 *  its default. */
test("mergeConfig drops non-string agent names with a warning", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, { agents: { planner: 42 } })
  assert.ok(warnings.some((w) => w.includes("agents.planner must be a non-empty string")))
  assert.equal(config.agents.planner, base.agents.planner)
})

/** A non-string gitGates.commitFormat is rejected with one warning and the
 *  default format is kept. */
test("mergeConfig warns on non-string gitGates.commitFormat", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, { gitGates: { commitFormat: 42 } })
  assert.ok(warnings.some((w) => w.includes("commitFormat must be a string")))
  assert.equal(config.gitGates.commitFormat, base.gitGates.commitFormat)
})

/** A config path that does not exist (ENOENT) adds no warning and the
 *  defaults are kept intact. */
test("loadConfig ignores an absent config file silently", () => {
  const missing = path.join(xdgTmp, "absent.json")
  const { config, warnings } = loadConfig({
    [ENV_KEYS.config]: missing,
    [ENV_KEYS.projectConfig]: noProjectLayer,
  })
  assert.equal(warnings.length, 0)
  assert.equal(config.maxReviewerRounds, 2)
})

/** A config path that is a directory (EISDIR) is reported and ignored: the
 *  warning names the path and the defaults are kept. */
test("loadConfig warns a directory config path is ignored", () => {
  const { config, warnings } = loadConfig({
    [ENV_KEYS.config]: xdgTmp,
    [ENV_KEYS.projectConfig]: noProjectLayer,
  })
  assert.ok(warnings.some((w) => w.includes("is a directory; ignored")))
  assert.equal(config.maxReviewerRounds, 2)
})

/**
 * Runs `fn` with `HOME` pointed at a fresh sandbox and the file-level
 * `TURNSTILE_HOME` redirect removed, so the homedir-based default home
 * (`~/.turnstile`) resolves inside the sandbox instead of the real user
 * home. Restores both afterwards. (The load itself writes no file anywhere;
 * the sandbox only keeps the resolved default home out of the real one.)
 * @param fn The body to run under the sandboxed home.
 */
async function withSandboxedHome(fn: () => Promise<void> | void): Promise<void> {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-defhome-"))
  const prevHome = process.env.HOME
  const prevTurnstileHome = process.env.TURNSTILE_HOME
  process.env.HOME = sandbox
  delete process.env.TURNSTILE_HOME
  try {
    await fn()
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevTurnstileHome === undefined) delete process.env.TURNSTILE_HOME
    else process.env.TURNSTILE_HOME = prevTurnstileHome
  }
}

/** An empty TURNSTILE_HOME warns and keeps the current home (an empty value
 *  is not a usable path), and the load writes no file anywhere. */
test("loadConfig warns and keeps the value when the home env is empty", async () => {
  await withSandboxedHome(() => {
    const env = {
      [ENV_KEYS.home]: "",
      [ENV_KEYS.config]: path.join(xdgTmp, "no-user-layer.json"),
    }
    const { config, warnings } = loadConfig(env)
    assert.ok(warnings.some((w) => w.includes("TURNSTILE_HOME empty")))
    const expected = defaultConfig(env).home
    assert.equal(config.home, expected)
    assert.equal(fs.existsSync(path.join(expected, "opencode")), false)
  })
})

/** A relative TURNSTILE_HOME is not an absolute path the config can honor:
 *  the load warns and resolves the absolute default home, and no file lands
 *  cwd-relative or under the default home (the plugin writes only the
 *  database, through the journaler). */
test("loadConfig creates no file for a relative home env", async () => {
  const file = path.join(xdgTmp, "rel-home-broken.json")
  fs.writeFileSync(file, "{not json")
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-rel-home-"))
  const prev = process.cwd()
  process.chdir(sandbox)
  try {
    await withSandboxedHome(() => {
      const { warnings } = loadConfig({ [ENV_KEYS.home]: "rel/metrics", [ENV_KEYS.config]: file })
      assert.ok(warnings.some((w) => w.includes("rel-home-broken.json")))
      assert.ok(
        !fs.existsSync(path.join(os.homedir(), ".turnstile", "opencode")),
        "no write under the default home",
      )
    })
    assert.ok(!fs.existsSync(path.join(sandbox, "rel")), "no cwd-relative write")
  } finally {
    process.chdir(prev)
  }
})

/** An absolute TURNSTILE_HOME is honored as the resolved home, and the load
 *  still writes no file: the plugin's only writes land in the database,
 *  through the journaler. */
test("loadConfig creates no file at an absolute home env", () => {
  const dir = path.join(xdgTmp, "abs-error-journal")
  const file = path.join(xdgTmp, "abs-home-broken.json")
  fs.writeFileSync(file, "{not json")
  const { warnings } = loadConfig({ [ENV_KEYS.home]: dir, [ENV_KEYS.config]: file })
  assert.ok(warnings.some((w) => w.includes("abs-home-broken.json")))
  assert.equal(fs.existsSync(path.join(dir, "opencode")), false)
})

/** planImpactStrict runs the shared boolean scalar path: a boolean merges,
 *  a non-boolean is rejected with one generic keeping-default warning. */
test("mergeConfig validates planImpactStrict like trace", () => {
  const base = defaultConfig({})
  assert.equal(base.planImpactStrict, false)
  const ok = mergeConfig(base, { planImpactStrict: true })
  assert.equal(ok.config.planImpactStrict, true)
  assert.equal(ok.warnings.length, 0)
  const bad = mergeConfig(base, { planImpactStrict: "yes" as unknown })
  assert.equal(bad.config.planImpactStrict, false)
  assert.deepEqual(bad.warnings, ['config: invalid value for "planImpactStrict"; keeping default'])
})

/** A boolean planImpactStrict override flips the config digest. */
test("configDigest flips on a planImpactStrict override", () => {
  const base = defaultConfig({})
  assert.notEqual(configDigest(base), configDigest({ ...base, planImpactStrict: true }))
})

/** (1) A string $schema is accepted silently and never lands in the resolved
 *  config; a non-string $schema warns once naming the key. */
test("mergeConfig accepts a string $schema silently and warns on a non-string one", () => {
  const base = defaultConfig({})
  const ok = mergeConfig(base, { $schema: "/abs/path/schemas/turnstile.schema.json" })
  assert.equal(ok.warnings.length, 0, "a string $schema adds no warning")
  assert.ok(!("$schema" in ok.config), "$schema is not a TurnstileConfig key")
  const bad = mergeConfig(base, { $schema: 42 as unknown })
  assert.equal(bad.warnings.length, 1)
  assert.equal(bad.warnings[0], 'config: "$schema" must be a string URI or path; ignored')
})

/** (2) The breadth oracle is silent for the default markers and for a
 *  source that matches no more than the default (a narrower PASS-only gate
 *  regex): no marker warning either way. */
test("validateResolved stays silent for the default and narrower marker sources", () => {
  const defaults = validateResolved(defaultConfig({}))
  assert.ok(
    !defaults.some((w) => w.includes("gateMarker") || w.includes("verdictMarker")),
    "the default markers produce no breadth warning",
  )
  const narrower = defaultConfig({})
  narrower.gateMarker = "^\\s*[`>#*\\s]*GATE: PASS tests=\\d+ passed=\\d+ failed=\\d+"
  const narrowerWarnings = validateResolved(narrower)
  assert.ok(
    !narrowerWarnings.some((w) => w.includes("gateMarker") || w.includes("verdictMarker")),
    "a source that matches no more than the default stays silent",
  )
})

/** An explicit non-empty bareOutput list is left alone by validateResolved: no
 *  empty-list warning is emitted for it. */
test("validateResolved stays silent for an explicit non-empty bareOutput", () => {
  const cfg = defaultConfig({})
  cfg.agents.bareOutput = ["reviewer"]
  assert.equal(validateResolved(cfg).filter((w) => w.includes("bareOutput")).length, 0)
})

/** (3) A gateMarker source without the ^ start anchor is broader: it matches a
 *  probe the default rejects, so exactly one gateMarker warning is emitted. */
test("validateResolved warns once for a broader (un-anchored) gateMarker", () => {
  const config = defaultConfig({})
  config.gateMarker = "GATE: (PASS|FAIL) tests=\\d+ passed=\\d+ failed=\\d+"
  const warnings = validateResolved(config)
  const gate = warnings.filter((w) => w.includes("gateMarker"))
  assert.equal(gate.length, 1, "exactly one gateMarker breadth warning")
  assert.ok(gate[0]!.includes("gateMarker"))
  assert.ok(gate[0]!.includes(CANONICAL_GATE_MARKER), "the warning names the offending probe")
})

/** (4) A verdictMarker source with a .* end broadening is broader: it matches
 *  a probe the default rejects, so exactly one verdictMarker warning is
 *  emitted. */
test("validateResolved warns once for a broader (.*-suffixed) verdictMarker", () => {
  const config = defaultConfig({})
  config.verdictMarker =
    "^\\s*[`>#*\\s]*VERDICT: (APPROVE|BLOCK) crit=\\d+ high=\\d+ med=\\d+ low=\\d+.*"
  const warnings = validateResolved(config)
  const verdict = warnings.filter((w) => w.includes("verdictMarker"))
  assert.equal(verdict.length, 1, "exactly one verdictMarker breadth warning")
  assert.ok(verdict[0]!.includes(CANONICAL_VERDICT_MARKER), "the warning names the offending probe")
})

/** (5) A marker source that cannot compile is skipped (its silent fallback is
 *  already journaled at setup), so no breadth warning is produced. */
test("validateResolved skips the breadth check for a non-compiling marker source", () => {
  const config = defaultConfig({})
  config.gateMarker = "GATE: (unclosed"
  config.verdictMarker = "VERDICT: [unclosed"
  const warnings = validateResolved(config)
  assert.ok(
    !warnings.some((w) => w.includes("gateMarker") || w.includes("verdictMarker")),
    "a non-compiling source produces no breadth warning",
  )
})

/** (6) Each canonical example literal still parses under its default regex. */
test("the canonical marker literals each match their default regex", () => {
  assert.ok(
    CANONICAL_GATE_MARKER.match(GATE_RE) !== null,
    "CANONICAL_GATE_MARKER parses under GATE_RE",
  )
  assert.ok(
    CANONICAL_VERDICT_MARKER.match(VERDICT_RE) !== null,
    "CANONICAL_VERDICT_MARKER parses under VERDICT_RE",
  )
})

/** (7) formatConfigWarnings renders the header (count + journal path), one
 *  line per warning up to maxLines, and a truncation tail naming the hidden
 *  remainder past maxLines. */
test("formatConfigWarnings renders the header, lines, and a truncation tail", () => {
  const few = formatConfigWarnings(["alpha", "beta"], "/journal/turnstile.jsonl")
  assert.ok(
    few.startsWith(
      "[turnstile] config: 2 validation warning(s) (journal: /journal/turnstile.jsonl):",
    ),
  )
  assert.ok(few.includes("- alpha"))
  assert.ok(few.includes("- beta"))
  assert.ok(!few.includes("more; see the journal"), "no tail at or under maxLines")
  const many = formatConfigWarnings(["a", "b", "c", "d", "e", "f", "g"], "/journal/turnstile.jsonl")
  assert.ok(many.startsWith("[turnstile] config: 7 validation warning(s)"))
  assert.ok(many.includes("- a"))
  assert.ok(!many.includes("- f"), "warnings past maxLines are not rendered")
  assert.ok(many.includes("(2 more; see the journal)"), "the tail counts the hidden warnings")
})

/** (8) The match-oracle signal is probe-divergence, not a subsumption proof:
 *  a narrower un-anchored PASS-only gateMarker still matches the leading-noise
 *  probe the anchored default rejects, so it warns once, naming both the label
 *  and the probe, in the "differs" wording. */
test("validateResolved flags a narrower un-anchored gateMarker that matches a probe", () => {
  const config = defaultConfig({})
  config.gateMarker = "GATE: PASS tests=\\d+ passed=\\d+ failed=\\d+"
  const warnings = validateResolved(config)
  const gate = warnings.filter((w) => w.includes("gateMarker"))
  assert.equal(gate.length, 1, "exactly one gateMarker divergence warning")
  assert.ok(gate[0]!.includes("differs from the default marker regex"))
  assert.ok(gate[0]!.includes(CANONICAL_GATE_MARKER), "the warning names the leading-noise probe")
  assert.ok(!gate[0]!.includes("broader"), "the wording no longer claims breadth")
})

/** (9) A capture-less gateMarker whose match would classify via the substring
 *  fallback warns once, naming the key and the probe. */
test("validateResolved warns for a capture-less gateMarker that misclassifies via the substring fallback", () => {
  const config = defaultConfig({})
  config.gateMarker = "GATE: [A-Z]+ tests=\\d+ passed=\\d+ failed=\\d+ --[\\s\\S]*"
  const warnings = validateResolved(config)
  const gate = warnings.filter((w) => w.includes("gateMarker"))
  assert.equal(gate.length, 1)
  assert.ok(gate[0]!.includes("has no capture group"))
  assert.ok(gate[0]!.includes("GATE: FAIL tests=3 passed=3 failed=0 -- see PASS criteria"))
})

/** (10) A capture-less but exactly-default-shaped source (non-capturing group)
 *  never matches the primary in prose, so it stays silent. */
test("validateResolved stays silent for a capture-less source that cannot misclassify", () => {
  const config = defaultConfig({})
  config.gateMarker = "^\\s*[`>#*\\s]*GATE: (?:PASS|FAIL) tests=\\d+ passed=\\d+ failed=\\d+"
  const warnings = validateResolved(config)
  assert.ok(!warnings.some((w) => w.includes("gateMarker")))
})

/** (11) A capture-ful custom source that diverges only in breadth produces the
 *  breadth wording, never the capture-less wording. (This source hits the
 *  breadth probe first — the helper is never reached; it pins the wording
 *  split, not the helper's group-defined branch.) */
test("validateResolved keeps the wording separate for capture-ful sources", () => {
  const config = defaultConfig({})
  config.gateMarker = "GATE: (FAIL|PASS) tests=\\d+ passed=\\d+ failed=\\d+"
  const warnings = validateResolved(config)
  const gate = warnings.filter((w) => w.includes("gateMarker"))
  assert.equal(gate.length, 1)
  assert.ok(gate[0]!.includes("differs from the default marker regex"))
  assert.ok(!gate[0]!.includes("has no capture group"))
})

/** (12) A capture-ful, breadth-silent source that still differs from the
 *  default reaches the capture-less probe and matches it with group 1 defined
 *  ("FAIL"), so it stays silent via the group-defined branch. The mandatory
 *  " --" separator keeps both breadth probes (and the default-shaped
 *  canonical, whose probe swaps in "FAIL" only at the keyword position)
 *  unmatched-or-default-matched. */
test("validateResolved stays silent for a capture-ful breadth-silent source on the capture-less probe", () => {
  const config = defaultConfig({})
  config.gateMarker = "GATE: (PASS|FAIL) tests=\\d+ passed=\\d+ failed=\\d+ --"
  const warnings = validateResolved(config)
  assert.ok(!warnings.some((w) => w.includes("gateMarker")))
})

/** (13) The verdict call site threads APPROVE/BLOCK: a capture-less verdict
 *  source warns naming APPROVE and the verdict probe. */
test("validateResolved warns for a capture-less verdictMarker", () => {
  const config = defaultConfig({})
  config.verdictMarker = "VERDICT: [A-Z]+ crit=\\d+ high=\\d+ med=\\d+ low=\\d+ --[\\s\\S]*"
  const warnings = validateResolved(config)
  const verdict = warnings.filter((w) => w.includes("verdictMarker"))
  assert.equal(verdict.length, 1)
  assert.ok(verdict[0]!.includes("has no capture group"))
  assert.ok(verdict[0]!.includes("APPROVE"))
})

/** tamperEvidence defaults: the chain is off (legacy row shape), the anchor
 *  is the builtin session-state sink, and epochs close every 512 rows. */
test("defaultConfig ships tamperEvidence disabled with the session-state anchor", () => {
  assert.deepEqual(defaultConfig({}).tamperEvidence, {
    enabled: false,
    anchor: "session-state",
    epochEntries: 512,
    verifyOnSessionEnd: false,
  })
})

/** A non-object tamperEvidence keeps every default and warns once. */
test("mergeConfig rejects a non-object tamperEvidence and keeps defaults", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, { tamperEvidence: "nope" as unknown })
  assert.deepEqual(config.tamperEvidence, base.tamperEvidence)
  assert.deepEqual(warnings, ["config: tamperEvidence must be an object; keeping defaults"])
})

/** A valid tamperEvidence override is applied one level deep; untouched
 *  sub-keys keep their defaults. */
test("mergeConfig applies a valid tamperEvidence override one level deep", () => {
  const { config, warnings } = mergeConfig(defaultConfig({}), {
    tamperEvidence: { enabled: true, epochEntries: 64 },
  })
  assert.deepEqual(config.tamperEvidence, {
    enabled: true,
    anchor: "session-state",
    epochEntries: 64,
    verifyOnSessionEnd: false,
  })
  assert.deepEqual(warnings, [])
})

/** Non-boolean enabled/verifyOnSessionEnd and non-integer epochEntries keep
 *  their defaults with one warning each. */
test("mergeConfig rejects wrongly-typed tamperEvidence sub-keys", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, {
    tamperEvidence: { enabled: "yes", verifyOnSessionEnd: 1, epochEntries: 0 },
  })
  assert.deepEqual(config.tamperEvidence, base.tamperEvidence)
  assert.deepEqual(warnings, [
    "config: tamperEvidence.enabled must be a boolean; keeping default",
    "config: tamperEvidence.verifyOnSessionEnd must be a boolean; keeping default",
    "config: tamperEvidence.epochEntries must be a positive integer; keeping default",
  ])
})

/** Unknown tamperEvidence sub-keys are ignored with a warning. */
test("mergeConfig ignores unknown tamperEvidence sub-keys", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, { tamperEvidence: { bogus: 1 } })
  assert.deepEqual(config.tamperEvidence, base.tamperEvidence)
  assert.deepEqual(warnings, ['config: unknown tamperEvidence key "bogus" ignored'])
})

/** The anchor selection accepts builtin names, {plugin} objects, and arrays
 *  of those; anything else keeps the default with a warning. */
test("mergeConfig validates the tamperEvidence.anchor selection shapes", () => {
  const base = defaultConfig({})
  const okString = mergeConfig(base, { tamperEvidence: { anchor: "git-note" } })
  assert.equal(okString.config.tamperEvidence.anchor, "git-note")
  assert.deepEqual(okString.warnings, [])
  const okPlugin = mergeConfig(base, {
    tamperEvidence: { anchor: { plugin: "./sink.mjs", options: { a: 1 } } },
  })
  assert.deepEqual(okPlugin.config.tamperEvidence.anchor, {
    plugin: "./sink.mjs",
    options: { a: 1 },
  })
  const okArray = mergeConfig(base, {
    tamperEvidence: { anchor: ["git-note", { plugin: "./sink.mjs" }] },
  })
  assert.deepEqual(okArray.config.tamperEvidence.anchor, ["git-note", { plugin: "./sink.mjs" }])
  const bad = mergeConfig(base, { tamperEvidence: { anchor: 42 } })
  assert.equal(bad.config.tamperEvidence.anchor, "session-state")
  assert.deepEqual(bad.warnings, [
    "config: tamperEvidence.anchor must be a builtin name, a {plugin} object, or an array of those; keeping default",
  ])
})

/** Malformed anchor array members (empty string, missing/empty plugin,
 *  non-object options) reject the whole selection with one warning. */
test("mergeConfig rejects malformed anchor array members", () => {
  const base = defaultConfig({})
  for (const anchor of [
    [""],
    [{ plugin: "" }],
    [{ options: {} }],
    [{ plugin: "x.mjs", options: "nope" }],
  ]) {
    const { config, warnings } = mergeConfig(base, { tamperEvidence: { anchor } })
    assert.equal(config.tamperEvidence.anchor, "session-state")
    assert.deepEqual(warnings, [
      "config: tamperEvidence.anchor must be a builtin name, a {plugin} object, or an array of those; keeping default",
    ])
  }
})

/** validateResolved warns when epochEntries is out of bounds and resets it
 *  to the default, so the warning's "keeping default" is truthful. */
test("validateResolved bounds tamperEvidence.epochEntries", () => {
  assert.equal(
    validateResolved(defaultConfig({})).filter((w) => w.includes("epochEntries")).length,
    0,
  )
  for (const epochEntries of [0, -1, 1.5, 100_001]) {
    const cfg = defaultConfig({})
    cfg.tamperEvidence.epochEntries = epochEntries
    const warnings = validateResolved(cfg)
    assert.equal(warnings.length, 1)
    assert.ok(warnings[0]!.includes("tamperEvidence.epochEntries"))
    assert.ok(warnings[0]!.includes(String(epochEntries)))
    assert.equal(cfg.tamperEvidence.epochEntries, 512)
  }
})

/** The mergeConfig shallow-copy arm: a patch that skips tamperEvidence still
 *  yields a fresh sub-object, so mutating the merged config never retro-
 *  mutates the base. */
test("mergeConfig copies the tamperEvidence sub-object", () => {
  const base = defaultConfig({})
  const { config } = mergeConfig(base, {})
  assert.notEqual(config.tamperEvidence, base.tamperEvidence)
  config.tamperEvidence.enabled = true
  assert.equal(base.tamperEvidence.enabled, false)
})

/** the test-overlap boolean merges like the other boolean keys. */
test("mergeConfig accepts requireTestOverlap true and rejects non-booleans", () => {
  const base = defaultConfig({})
  const { config, warnings } = mergeConfig(base, { requireTestOverlap: true })
  assert.deepEqual(warnings, [])
  assert.equal(config.requireTestOverlap, true)
  const bad = mergeConfig(base, { requireTestOverlap: "yes" })
  assert.equal(bad.config.requireTestOverlap, false)
  assert.deepEqual(bad.warnings, [
    'config: invalid value for "requireTestOverlap"; keeping default',
  ])
})

/** the test-overlap list keys keep their string elements and warn on a
 *  non-array or non-string elements. */
test("mergeConfig merges the test-overlap string lists with per-element filtering", () => {
  const base = defaultConfig({})
  const ok = mergeConfig(base, {
    testOverlapExempt: ["docs/**", "**/*.generated.ts"],
    testOverlapTestFilePattern: ["_test\\.exs$"],
  })
  assert.deepEqual(ok.warnings, [])
  assert.deepEqual(ok.config.testOverlapExempt, ["docs/**", "**/*.generated.ts"])
  assert.deepEqual(ok.config.testOverlapTestFilePattern, ["_test\\.exs$"])
  const nonArray = mergeConfig(base, { testOverlapExempt: "docs/**" })
  assert.deepEqual(nonArray.config.testOverlapExempt, [])
  assert.deepEqual(nonArray.warnings, [
    "config: testOverlapExempt must be an array of strings; keeping default",
  ])
  const mixed = mergeConfig(base, { testOverlapExempt: ["docs/**", 7, null] })
  assert.deepEqual(mixed.config.testOverlapExempt, ["docs/**"])
  assert.deepEqual(mixed.warnings, [
    "config: testOverlapExempt[1] is not a string; dropping element",
    "config: testOverlapExempt[2] is not a string; dropping element",
  ])
})

/** the digest flips when a test-overlap key overrides its default. */
test("configDigest flips on test-overlap overrides", () => {
  const base = defaultConfig({})
  assert.notEqual(configDigest(base), configDigest({ ...base, requireTestOverlap: true }))
  assert.notEqual(configDigest(base), configDigest({ ...base, testOverlapExempt: ["docs/**"] }))
})

/** the default reviewerSet derives to the scalar reviewer name plus the
 *  shipped second reviewer. */
test("loadConfig derives the default reviewerSet from the scalar reviewer", () => {
  const file = path.join(xdgTmp, "reviewer-set-default.json")
  fs.writeFileSync(file, "{}")
  const { config, warnings } = loadConfig({
    [ENV_KEYS.config]: file,
    [ENV_KEYS.projectConfig]: noProjectLayer,
  })
  assert.deepEqual(config.agents.reviewerSet, ["reviewer", "reviewer2"])
  assert.equal(warnings.filter((w) => w.includes("reviewerSet")).length, 0)
})

/** a renamed scalar reviewer derives a two-element set from the new name
 *  plus the shipped second reviewer. */
test("loadConfig derives the reviewerSet from a renamed scalar reviewer", () => {
  const file = path.join(xdgTmp, "reviewer-set-renamed.json")
  fs.writeFileSync(file, JSON.stringify({ agents: { reviewer: "qc-rev" } }))
  const { config } = loadConfig({ [ENV_KEYS.config]: file })
  assert.deepEqual(config.agents.reviewerSet, ["qc-rev", "reviewer2"])
})

/** a scalar primary that already is the shipped second reviewer derives
 *  the one-element set (the pair would duplicate it). */
test("loadConfig derives a one-element reviewerSet when the primary is the second reviewer", () => {
  const file = path.join(xdgTmp, "reviewer-set-second-primary.json")
  fs.writeFileSync(file, JSON.stringify({ agents: { reviewer: "reviewer2" } }))
  const { config } = loadConfig({ [ENV_KEYS.config]: file })
  assert.deepEqual(config.agents.reviewerSet, ["reviewer2"])
})

/** (o) an explicit reviewerSet is kept verbatim (deduplicated), with the
 *  scalar primary prepended when absent. */
test("loadConfig keeps an explicit reviewerSet verbatim and prepends the primary", () => {
  const file = path.join(xdgTmp, "reviewer-set-explicit.json")
  fs.writeFileSync(
    file,
    JSON.stringify({ agents: { reviewerSet: ["reviewer2", "reviewer", "reviewer2"] } }),
  )
  const { config } = loadConfig({ [ENV_KEYS.config]: file })
  assert.deepEqual(config.agents.reviewerSet, ["reviewer2", "reviewer"])
  const file2 = path.join(xdgTmp, "reviewer-set-explicit2.json")
  fs.writeFileSync(file2, JSON.stringify({ agents: { reviewerSet: ["reviewer2"] } }))
  const { config: config2 } = loadConfig({ [ENV_KEYS.config]: file2 })
  assert.deepEqual(config2.agents.reviewerSet, ["reviewer", "reviewer2"])
})

/** (o) invalid reviewerSet elements are dropped individually with one warning
 *  each; the valid remainder and the scalar primary survive. */
test("loadConfig drops invalid reviewerSet elements with warnings", () => {
  const file = path.join(xdgTmp, "reviewer-set-invalid.json")
  fs.writeFileSync(file, JSON.stringify({ agents: { reviewerSet: ["reviewer2", "", 7, "  "] } }))
  const { config, warnings } = loadConfig({ [ENV_KEYS.config]: file })
  assert.deepEqual(config.agents.reviewerSet, ["reviewer", "reviewer2"])
  const dropped = warnings.filter((w) => w.includes("reviewerSet["))
  assert.equal(dropped.length, 3, "one warning per dropped element")
})

/** (g) a non-array reviewerSet warns and keeps the derived default. */
test("loadConfig rejects a non-array reviewerSet with a warning", () => {
  const file = path.join(xdgTmp, "reviewer-set-nonarray.json")
  fs.writeFileSync(file, JSON.stringify({ agents: { reviewerSet: "reviewer2" } }))
  const { config, warnings } = loadConfig({
    [ENV_KEYS.config]: file,
    [ENV_KEYS.projectConfig]: noProjectLayer,
  })
  assert.deepEqual(config.agents.reviewerSet, ["reviewer", "reviewer2"])
  assert.ok(
    warnings.some((w) => w.includes("agents.reviewerSet must be an array")),
    "the non-array value warns",
  )
})

/** an explicit empty reviewerSet (the shipped example's shape) re-derives
 *  the default pair from the scalar primary. */
test("loadConfig re-derives an explicit empty reviewerSet", () => {
  const file = path.join(xdgTmp, "reviewer-set-empty.json")
  fs.writeFileSync(file, JSON.stringify({ agents: { reviewer: "qc-rev", reviewerSet: [] } }))
  const { config } = loadConfig({ [ENV_KEYS.config]: file })
  assert.deepEqual(config.agents.reviewerSet, ["qc-rev", "reviewer2"])
})

/** (o) a whitespace-only scalar reviewer with an unset set derives the empty
 *  set (the set can carry no name the config does not define). */
test("effectiveReviewerSet derives empty when the scalar primary is blank", () => {
  const agents = {
    ...defaultConfig({}).agents,
    reviewer: "   ",
    reviewerSet: REVIEWER_SET_UNSET,
  }
  assert.deepEqual(effectiveReviewerSet(agents), [])
  resolveReviewers(agents)
  assert.deepEqual(agents.reviewerSet, [])
})

/** The configured ensemble size defaults to 2 and merges as a positive
 *  integer: the merge rejects 0 and a fraction with the key-naming warning
 *  and keeps the default. */
test("loadConfig merges reviewEnsembleSize and rejects non-positive or fractional values", () => {
  const file = path.join(xdgTmp, "ensemble-size.json")
  fs.writeFileSync(file, "{}")
  const ok = loadConfig(
    { [ENV_KEYS.config]: file },
    { reviewEnsembleSize: 3, maxReviewerRounds: 3 },
  )
  assert.equal(ok.config.reviewEnsembleSize, 3)
  assert.deepEqual(ok.warnings, [])
  for (const bad of [0, 1.5, -2]) {
    const { config, warnings } = loadConfig(
      { [ENV_KEYS.config]: file },
      { reviewEnsembleSize: bad },
    )
    assert.equal(config.reviewEnsembleSize, 2, `default kept for ${String(bad)}`)
    assert.ok(
      warnings.includes(
        "config: reviewEnsembleSize must be a positive integer (minimum 1); keeping default",
      ),
      `warning names the key for ${String(bad)}`,
    )
  }
})

/** The resolved-config invariant resets a hand-built out-of-range ensemble
 *  size to the default (the merge-time numeric check cannot see a config
 *  object built in code). */
test("validateResolved resets an out-of-range reviewEnsembleSize to the default", () => {
  const cfg = defaultConfig({})
  cfg.reviewEnsembleSize = 0
  const warnings = validateResolved(cfg)
  assert.equal(cfg.reviewEnsembleSize, 2)
  assert.ok(
    warnings.includes(
      "config: reviewEnsembleSize must be a positive integer (minimum 1); keeping default",
    ),
  )
})

/** The maxReviewerRounds clamp floors at the configured ensemble size, not
 *  the constant 2: size 3 clamps a cap of 2 up to 3; size 1 leaves a cap of
 *  1 alone (a one-dispatch ensemble is satisfiable). */
test("loadConfig clamps maxReviewerRounds to reviewEnsembleSize", () => {
  const file = path.join(xdgTmp, "ensemble-clamp.json")
  fs.writeFileSync(file, "{}")
  const clamped = loadConfig(
    { [ENV_KEYS.config]: file },
    { reviewEnsemble: "enforce", reviewEnsembleSize: 3, maxReviewerRounds: 2 },
  )
  assert.equal(clamped.config.maxReviewerRounds, 3)
  assert.ok(
    clamped.warnings.includes(
      "config: reviewEnsemble enforce needs maxReviewerRounds >= 3 (got 2); clamping maxReviewerRounds to 3",
    ),
  )
  const sizeOne = loadConfig(
    { [ENV_KEYS.config]: file },
    { reviewEnsemble: "enforce", reviewEnsembleSize: 1, maxReviewerRounds: 1 },
  )
  assert.equal(sizeOne.config.maxReviewerRounds, 1)
  assert.ok(!sizeOne.warnings.some((w) => w.includes("reviewEnsemble enforce needs")))
})

/** The agent-diversity warning scales with the configured size: a
 *  two-entry reviewer set satisfies size 2 silently but warns at size 3
 *  with size-neutral fix phrasing. */
test("loadConfig scales the agent-diversity warning with reviewEnsembleSize", () => {
  const file = path.join(xdgTmp, "ensemble-diversity.json")
  fs.writeFileSync(file, JSON.stringify({ agents: { reviewerSet: ["reviewer", "reviewer2"] } }))
  const atTwo = loadConfig(
    { [ENV_KEYS.config]: file },
    { reviewEnsemble: "enforce", reviewEnsembleDiversity: "agent", reviewEnsembleSize: 2 },
  )
  assert.ok(!atTwo.warnings.some((w) => w.includes("reviewEnsembleDiversity")))
  const atThree = loadConfig(
    { [ENV_KEYS.config]: file },
    { reviewEnsemble: "enforce", reviewEnsembleDiversity: "agent", reviewEnsembleSize: 3 },
  )
  assert.ok(
    atThree.warnings.includes(
      'config: reviewEnsembleDiversity "agent" needs at least 3 distinct ' +
        "agents.reviewerSet entries (got 2); add 1 more distinct reviewer agent " +
        'to agents.reviewerSet or set reviewEnsembleDiversity "off"',
    ),
  )
})
