/**
 * @fileoverview Tests for the `turnstile review` surface (scripts/review.mjs),
 * driven by spawning the script the same way bin/cli.mjs does. It covers:
 *
 *  - the full bundle: plan verdict history, decomposition items with their
 *    matched per-item evidence, files touched (matched and unmatched), gate
 *    history with marker lines and verified/mode/overlap evidence, credited
 *    and uncredited reviewer verdicts, and recovery rows, plus the no-write
 *    assertion (the journal's rows are unchanged after the run);
 *  - degraded renders: `latest` with no session rows, no journal anywhere
 *    (both exit 0 with explicit "none" lines), and an explicit unknown
 *    session ID (exit 2);
 *  - the render window: rows seeded out of ts order render ts-ordered,
 *    with the header's first-to-last row span;
 *  - the plan row absent: the honest unavailability line with the identity
 *    fields still rendered;
 *  - the CLI surface (--json, --tail valid/invalid, --help, unknown flag,
 *    malformed session ID, corrupt rows skipped).
 *
 * All fixtures live in a temp home under the OS temp dir, never the real
 * turnstile home, and the script is read-only.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"

import { canonicalJson, recordHash } from "../../src/journal/chain.ts"
import { closeDatabase, openDatabase } from "../../src/journal/db.ts"
import { mkdirSync as mkProject } from "node:fs"
import { seedDraftPlans, seedRawPayloads, SEED_TS, tmpDir } from "../support/helpers.ts"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const reviewScript = join(repoRoot, "scripts", "review.mjs")

/** A journaled entry; fields are deliberately loose (typed `any`). */
type Entry = Record<string, any>

/** The session-ID shape the journaler's family rule uses (the scripts'
 *  REPLAY_SESSION_RE; a shape-valid sessionID names the row's family). */
const SESSION_RE = /^[A-Za-z0-9._-]{1,64}$/

/**
 * Creates a fresh temp turnstile home, returned so the test can remove it.
 * @returns The temp home directory.
 */
function metricsDir(): string {
  return tmpDir("turnstile-review-test-")
}

/**
 * Runs review.mjs against a temp turnstile home.
 * @param dir The temp home directory.
 * @param args Arguments after the subcommand (e.g. `["--json"]`).
 * @param cwd The working directory (for the default plan store).
 * @returns The spawn result with stdout coerced to string.
 */
function runReview(dir: string, args: string[] = [], cwd?: string) {
  return spawnSync(process.execPath, [reviewScript, ...args], {
    env: {
      ...process.env,
      TURNSTILE_HOME: dir,
    },
    encoding: "utf8",
    cwd,
  })
}

/**
 * Normalizes the spawn exit code across Node builds.
 * @param res The spawnSync result.
 * @returns The numeric exit code, or -1 when the process did not exit cleanly.
 */
function code(res: { status: number | null; exitCode?: number | null }): number {
  return res.status ?? res.exitCode ?? -1
}

/**
 * Seeds journal rows into a temp home's journal database through the
 * storage port, one chained row per entry. Each entry keeps its own `ts`
 * (the fixture timestamps drive the ts-ordered render assertions), and the
 * family follows the journaler's rule: a shape-valid sessionID names the
 * family, everything else lands in `shared`.
 * @param home The turnstile home (the database is created inside it).
 * @param entries The entries to journal, in append order.
 */
function seedRows(home: string, entries: Entry[]): void {
  const opened = openDatabase(join(home, "turnstile.db"))
  try {
    opened.store.withImmediateWrite((tx) => {
      let prevHash = ""
      for (const e of entries) {
        const ts = typeof e.ts === "string" ? e.ts : SEED_TS
        const data = { ...e, ts }
        const hash = recordHash(prevHash, ts, data)
        const sessionID =
          typeof e.sessionID === "string" && SESSION_RE.test(e.sessionID) ? e.sessionID : null
        tx.insertEntry({
          harness: "opencode",
          family: sessionID ?? "shared",
          ts,
          type: typeof e.type === "string" ? e.type : "",
          sessionID,
          payload: canonicalJson(data),
          prevHash,
          hash,
        })
        prevHash = hash
      }
    })
  } finally {
    closeDatabase(opened)
  }
}

/**
 * Snapshots the home's journal rows (id and chain hash per row), so a test
 * can assert the review run wrote nothing.
 * @param home The turnstile home.
 * @returns The row list as one JSON string, id order.
 */
function entriesSnapshot(home: string): string {
  const db = new DatabaseSync(join(home, "turnstile.db"), { readOnly: true })
  try {
    return JSON.stringify(db.prepare("SELECT id, hash FROM entries ORDER BY id").all())
  } finally {
    db.close()
  }
}

/** The plan body the decomposition tests bind against. */
const PLAN_BODY =
  "# Objective\n\nDo the thing, touching src/a.ts along the way.\n\n" +
  "## Decomposition\n\n" +
  "- chunk-1: shared tree read in `scripts/journal-read.mjs` + `src/a.ts`\n" +
  "- chunk-2: new surface `src/b.ts`\n"

/**
 * Creates a temp project dir and records the plan row into the home's plan
 * store under that project's scope (the review surface reads the plan from
 * the journal database, keyed by the cwd's project scope).
 * @param home The temp turnstile home.
 * @param name The plan name.
 * @param body The plan body (defaults to the decomposition fixture).
 * @returns The project directory (pass as the review run's cwd).
 */
function seedPlan(home: string, name: string, body = PLAN_BODY): string {
  const project = tmpDir("turnstile-review-project-")
  mkProject(join(project, "docs"), { recursive: true })
  seedDraftPlans(home, project, { [name]: body })
  return project
}

/** A full-fixture journal: plan, gate, verdict, ensemble, tool writes,
 * plan-impact, and a continuation row, oldest-first. */
function fullFixture(): Entry[] {
  return [
    {
      ts: "2026-01-01T10:00:00Z",
      type: "plan",
      sessionID: "ses1",
      result: "APPROVE",
      plan: "feat.md",
      planKey: "k1",
      plansSig: "s1",
    },
    {
      ts: "2026-01-01T10:00:05Z",
      type: "gate",
      sessionID: "ses1",
      result: "FAIL",
      tests: 3,
      passed: 2,
      failed: 1,
      marker: "GATE: FAIL tests=3 passed=2 failed=1",
      verified: true,
    },
    {
      ts: "2026-01-01T10:00:10Z",
      type: "tool",
      sessionID: "ses1",
      tool: "edit",
      childWrite: true,
      path: "/repo/src/a.ts",
    },
    {
      ts: "2026-01-01T10:00:12Z",
      type: "tool",
      sessionID: "ses1",
      tool: "write",
      childWrite: true,
      path: "/repo/src/other.ts",
    },
    {
      ts: "2026-01-01T10:00:15Z",
      type: "plan-impact",
      sessionID: "ses1",
      tool: "edit",
      plan: "feat.md",
      impact: "advisory",
      path: "/repo/src/a.ts",
    },
    {
      ts: "2026-01-01T10:00:20Z",
      type: "gate",
      sessionID: "ses1",
      result: "PASS",
      tests: 3,
      passed: 3,
      failed: 0,
      marker: "GATE: PASS tests=3 passed=3 failed=0",
      verified: true,
      mode: "enforce",
      overlap: { executed: 3, matched: 2 },
    },
    {
      ts: "2026-01-01T10:00:25Z",
      type: "verdict",
      sessionID: "ses1",
      marker: "VERDICT: APPROVE crit=0 high=0 med=1 low=0",
      source: "task-result",
      agent: "reviewer",
    },
    {
      ts: "2026-01-01T10:00:30Z",
      type: "verdict",
      sessionID: "ses1",
      marker: "VERDICT: BLOCK gate-not-green",
      source: "child-text",
      agent: "plan-reviewer",
    },
    {
      ts: "2026-01-01T10:00:35Z",
      type: "ensemble",
      sessionID: "ses1",
      count: 2,
      refusedApprove: false,
    },
    {
      ts: "2026-01-01T10:00:40Z",
      type: "continuation",
      sessionID: "ses1",
      kind: "same-worktree",
      recovery: true,
    },
  ]
}

test("renders the full bundle with per-item evidence and writes nothing", () => {
  const dir = metricsDir()
  try {
    const project = seedPlan(dir, "feat.md")
    seedRows(dir, fullFixture())
    const before = entriesSnapshot(dir)
    const r = runReview(dir, ["ses1"], project)
    assert.equal(code(r), 0)
    assert.match(r.stdout, /# turnstile review: ses1/)
    assert.match(r.stdout, /## Plan/)
    assert.match(r.stdout, /plan APPROVE · plan feat\.md · key k1 · stamp known/)
    assert.match(r.stdout, /## Decomposition \(from feat\.md\)/)
    assert.match(r.stdout, /### chunk-1: shared tree read/)
    assert.match(r.stdout, /paths named: scripts\/journal-read\.mjs, src\/a\.ts/)
    assert.match(r.stdout, /write \/repo\/src\/a\.ts/)
    assert.match(r.stdout, /plan-impact advisory/)
    assert.match(r.stdout, /## Files touched/)
    assert.match(r.stdout, /\/repo\/src\/other\.ts: write 10:00:12 · not matched to a plan item/)
    assert.match(r.stdout, /GATE: FAIL tests=3 passed=2 failed=1/)
    assert.match(
      r.stdout,
      /GATE: PASS tests=3 passed=3 failed=0 \(verified, mode enforce, overlap executed=3 matched=2\)/,
    )
    assert.match(
      r.stdout,
      /VERDICT: APPROVE crit=0 high=0 med=1 low=0 \(source task-result, agent reviewer, credited\)/,
    )
    assert.match(
      r.stdout,
      /VERDICT: BLOCK gate-not-green \(source child-text, agent plan-reviewer, uncredited\)/,
    )
    assert.match(r.stdout, /final credit: yes/)
    assert.match(r.stdout, /continuation recovery=true/)
    // No-write assertion: the journal's rows are identical after the run.
    const after = entriesSnapshot(dir)
    assert.equal(after, before)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("degraded latest with no session rows renders none lines and exits 0", () => {
  const dir = metricsDir()
  try {
    seedRows(dir, [{ ts: "2026-01-01T10:00:00Z", type: "intent", sessionID: "ghost", kind: "x" }])
    const r = runReview(dir, [])
    assert.equal(code(r), 0)
    assert.match(r.stdout, /# turnstile review: ghost/)
    assert.match(r.stdout, /## Plan\n- none/)
    assert.match(r.stdout, /## Gate history\n- none/)
    assert.match(r.stdout, /## Reviewer verdicts\n- none/)
    assert.match(r.stdout, /no continuation, plan-review, denial, or escalation rows/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("no journal anywhere renders a degraded bundle and exits 0", () => {
  const dir = metricsDir()
  try {
    const r = runReview(dir, [])
    assert.equal(code(r), 0)
    assert.match(r.stdout, /# turnstile review: /)
    assert.match(r.stdout, /## Plan\n- none/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an explicit unknown session ID exits 2", () => {
  const dir = metricsDir()
  try {
    const r = runReview(dir, ["nosuch"])
    assert.equal(code(r), 2)
    assert.match(r.stderr, /unknown task "nosuch"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("rows seeded out of ts order render ts-ordered with the window span", () => {
  const dir = metricsDir()
  try {
    seedRows(dir, [
      {
        ts: "2026-01-01T10:00:20Z",
        type: "gate",
        sessionID: "ses1",
        result: "PASS",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
        verified: true,
      },
      {
        ts: "2026-01-01T10:00:10Z",
        type: "gate",
        sessionID: "ses1",
        result: "FAIL",
        marker: "GATE: FAIL tests=1 passed=0 failed=1",
        verified: true,
      },
      {
        ts: "2026-01-01T10:00:00Z",
        type: "plan",
        sessionID: "ses1",
        result: "APPROVE",
        plan: "feat.md",
      },
    ])
    const r = runReview(dir, ["ses1"])
    assert.equal(code(r), 0)
    const plan = r.stdout.indexOf("plan APPROVE")
    const fail = r.stdout.indexOf("GATE: FAIL")
    const pass = r.stdout.indexOf("GATE: PASS")
    assert.ok(plan !== -1 && fail !== -1 && pass !== -1, "all three rows render")
    assert.ok(plan < fail && fail < pass, "rows render ts-ordered across the window")
    assert.match(r.stdout, /_2026-01-01T10:00:00Z → 2026-01-01T10:00:20Z · 3 journal rows_/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an absent plan row renders the honest unavailability line with identity fields", () => {
  const dir = metricsDir()
  try {
    const project = tmpDir("turnstile-review-project-")
    mkProject(join(project, "docs"), { recursive: true })
    seedRows(dir, [
      {
        ts: "2026-01-01T10:00:00Z",
        type: "plan",
        sessionID: "ses1",
        result: "APPROVE",
        plan: "gone.md",
        planKey: "k9",
      },
    ])
    const r = runReview(dir, ["ses1"], project)
    assert.equal(code(r), 0)
    assert.match(r.stdout, /plan APPROVE · plan gone\.md · key k9/)
    assert.match(
      r.stdout,
      /plan not found in the turnstile plan store; decomposition items unavailable/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an unbound plan row renders the same unavailability line", () => {
  const dir = metricsDir()
  try {
    seedRows(dir, [
      { ts: "2026-01-01T10:00:00Z", type: "plan", sessionID: "ses1", result: "STALE" },
    ])
    const project = tmpDir("turnstile-review-project-")
    mkProject(join(project, "docs"), { recursive: true })
    const r = runReview(dir, ["ses1"], project)
    assert.equal(code(r), 0)
    assert.match(
      r.stdout,
      /plan not found in the turnstile plan store; decomposition items unavailable/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--json emits the machine-readable bundle with all sections", () => {
  const dir = metricsDir()
  try {
    const project = seedPlan(dir, "feat.md")
    seedRows(dir, fullFixture())
    const r = runReview(dir, ["ses1", "--json"], project)
    assert.equal(code(r), 0)
    const doc = JSON.parse(r.stdout).data
    assert.equal(doc.schema, "turnstile-review/v1")
    assert.equal(doc.task, "ses1")
    assert.equal(doc.plan.verdict, "APPROVE")
    assert.equal(doc.decomposition.file, "feat.md")
    assert.equal(doc.decomposition.items.length, 2)
    assert.equal(doc.files.length, 2)
    assert.equal(doc.gates.rows.length, 2)
    assert.equal(doc.verdicts.rows.length, 2)
    assert.equal(doc.verdicts.finalCredit, "yes")
    assert.equal(doc.recovery.length, 1)
    assert.equal(doc.window.rows, 10)
    // The window carries the row span only: no file list (the journal is
    // one database, so there are no per-file generations to name).
    assert.deepEqual(Object.keys(doc.window).sort(), ["first", "last", "rows"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--tail bounds the shared-file side and rejects invalid values", () => {
  const dir = metricsDir()
  try {
    seedRows(dir, [
      {
        ts: "2026-01-01T10:00:00Z",
        type: "plan",
        sessionID: "ses1",
        result: "APPROVE",
        plan: "a.md",
      },
      {
        ts: "2026-01-01T10:00:05Z",
        type: "plan",
        sessionID: "ses1",
        result: "STALE",
        plan: "a.md",
      },
    ])
    const r = runReview(dir, ["ses1", "--tail", "1"])
    assert.equal(code(r), 0)
    assert.doesNotMatch(r.stdout, /plan APPROVE/)
    assert.match(r.stdout, /plan STALE/)
    for (const bad of ["0", "abc"]) {
      const bad2 = runReview(dir, ["ses1", "--tail", bad])
      assert.equal(code(bad2), 2, `--tail ${bad} must exit 2`)
      assert.match(bad2.stderr, /--tail expects a positive integer/)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("CLI surface: --help, unknown flag, malformed session ID, corrupt rows", () => {
  const dir = metricsDir()
  try {
    const help = runReview(dir, ["--help"])
    assert.equal(code(help), 0)
    assert.match(help.stdout, /Usage: opencode-turnstile review/)

    const unknown = runReview(dir, ["--wat"])
    assert.equal(code(unknown), 2)
    assert.match(unknown.stderr, /unknown argument "--wat"/)

    const malformed = runReview(dir, ["bad id!"])
    assert.equal(code(malformed), 2)
    assert.match(malformed.stderr, /unknown or malformed session id "bad id!"/)

    // A corrupt payload row (a raw-database write) is skipped fail-open
    // while the rest of the session's rows still render.
    seedRawPayloads(dir, "ses1", ["{not json"])
    seedRows(dir, [
      {
        ts: "2026-01-01T10:00:00Z",
        type: "gate",
        sessionID: "ses1",
        result: "PASS",
        verified: true,
      },
    ])
    const skipped = runReview(dir, ["ses1"])
    assert.equal(code(skipped), 0)
    assert.match(skipped.stdout, /PASS \(verified\)/)
    assert.equal(skipped.stderr, "")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("latest resolves through child-edge rows to the parent session", () => {
  const dir = metricsDir()
  try {
    seedRows(dir, [
      {
        ts: "2026-01-01T10:00:00Z",
        type: "child-edge",
        sessionID: "child9",
        parent: "ses1",
        agent: "executor",
      },
      {
        ts: "2026-01-01T10:00:05Z",
        type: "gate",
        sessionID: "ses1",
        result: "PASS",
        verified: true,
      },
    ])
    const r = runReview(dir, [])
    assert.equal(code(r), 0)
    assert.match(r.stdout, /# turnstile review: ses1/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
