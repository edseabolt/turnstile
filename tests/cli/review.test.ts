/**
 * @fileoverview Tests for the `turnstile review` surface (scripts/review.mjs),
 * driven by spawning the script the same way bin/cli.mjs does. It covers:
 *
 *  - the full bundle: plan verdict history, decomposition items with their
 *    matched per-item evidence, files touched (matched and unmatched), gate
 *    history with marker lines and verified/mode/overlap evidence, credited
 *    and uncredited reviewer verdicts, and recovery rows, plus the no-write
 *    assertion (the journal bytes are unchanged after the run);
 *  - degraded renders: `latest` with no session rows, no journal anywhere
 *    (both exit 0 with explicit "none" lines), and an explicit unknown
 *    session ID (exit 2);
 *  - rotation and gzip archives: rows spread across `.jsonl`, `.jsonl.1`,
 *    and an `archive/` generation all appear in the bundle window;
 *  - the plan file absent: the honest unavailability line with the identity
 *    fields still rendered;
 *  - the CLI surface (--json, --tail valid/invalid, --help, unknown flag,
 *    malformed session ID, malformed journal lines skipped).
 *
 * All fixtures live in a temp dir under the OS temp dir, never the real
 * metrics directory, and the script is read-only.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { gzipSync } from "node:zlib"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const reviewScript = join(repoRoot, "scripts", "review.mjs")

/** A journaled entry; fields are deliberately loose (typed `any`). */
type Entry = Record<string, any>

/** Creates a fresh temp metrics dir, returned so the test can remove it. */
function metricsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "turnstile-review-test-"))
  mkdirSync(join(dir, "opencode"), { recursive: true })
  return dir
}

/**
 * Runs review.mjs against a temp metrics dir.
 * @param dir The temp metrics directory.
 * @param args Arguments after the subcommand (e.g. `["--json"]`).
 * @param cwd The working directory (for the default plans dir).
 * @returns The spawn result with stdout coerced to string.
 */
function runReview(dir: string, args: string[] = [], cwd?: string) {
  return spawnSync(process.execPath, [reviewScript, ...args], {
    env: {
      ...process.env,
      TURNSTILE_METRICS_DIR: dir,
      XDG_DATA_HOME: join(dir, "xdg"),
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
 * Writes a per-session journal file (current or a rotated generation).
 * @param dir The temp metrics directory.
 * @param sessionID The parent session ID.
 * @param lines The journal entries, oldest-first.
 * @param generation Omit for the current file; a number writes `.jsonl.<n>`.
 */
function writeSessionJournal(dir: string, sessionID: string, lines: Entry[], generation?: number) {
  mkdirSync(join(dir, "opencode", "sessions"), { recursive: true })
  const name = generation === undefined ? `${sessionID}.jsonl` : `${sessionID}.jsonl.${generation}`
  writeFileSync(
    join(dir, "opencode", "sessions", name),
    lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
  )
}

/**
 * Writes the shared journal file.
 * @param dir The temp metrics directory.
 * @param lines The journal entries, oldest-first.
 */
function writeSharedJournal(dir: string, lines: Entry[]) {
  writeFileSync(
    join(dir, "opencode", "turnstile.jsonl"),
    lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
  )
}

/**
 * Writes a gzip-archived generation for a journal family.
 * @param dir The temp metrics directory.
 * @param family The family root path (e.g. `<dir>/sessions/ses1.jsonl`).
 * @param name The archive file name (e.g. `ses1.jsonl.3.gz`).
 * @param lines The journal entries to compress.
 */
function writeArchive(dir: string, family: string, name: string, lines: Entry[]) {
  mkdirSync(join(family, "..", "archive"), { recursive: true })
  writeFileSync(
    join(family, "..", "archive", name),
    gzipSync(lines.map((l) => JSON.stringify(l)).join("\n") + "\n"),
  )
}

/**
 * Writes a plan file with a Decomposition block into a temp plans dir.
 * @param plansDir The plans directory to create and populate.
 * @param name The plan file name.
 * @returns The plans directory.
 */
function writePlan(plansDir: string, name: string): string {
  mkdirSync(plansDir, { recursive: true })
  writeFileSync(
    join(plansDir, name),
    "# Objective\n\nDo the thing, touching src/a.ts along the way.\n\n" +
      "## Decomposition\n\n" +
      "- chunk-1: shared tree read in `scripts/journal-read.mjs` + `src/a.ts`\n" +
      "- chunk-2: new surface `src/b.ts`\n",
  )
  return plansDir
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
  const plansDir = join(dir, "plans")
  try {
    writePlan(plansDir, "feat.md")
    writeSessionJournal(dir, "ses1", fullFixture())
    const before = readFileSync(join(dir, "opencode", "sessions", "ses1.jsonl"), "utf8")
    const r = runReview(dir, ["ses1", "--plans-dir", plansDir])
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
    // No-write assertion: the journal bytes are byte-identical after the run.
    const after = readFileSync(join(dir, "opencode", "sessions", "ses1.jsonl"), "utf8")
    assert.equal(after, before)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("degraded latest with no session rows renders none lines and exits 0", () => {
  const dir = metricsDir()
  try {
    writeSharedJournal(dir, [
      { ts: "2026-01-01T10:00:00Z", type: "intent", sessionID: "ghost", kind: "x" },
    ])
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

test("rows from rotated generations and gzip archives appear in the window", () => {
  const dir = metricsDir()
  try {
    writeSessionJournal(dir, "ses1", [
      {
        ts: "2026-01-01T10:00:20Z",
        type: "gate",
        sessionID: "ses1",
        result: "PASS",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
        verified: true,
      },
    ])
    writeSessionJournal(
      dir,
      "ses1",
      [
        {
          ts: "2026-01-01T10:00:10Z",
          type: "gate",
          sessionID: "ses1",
          result: "FAIL",
          marker: "GATE: FAIL tests=1 passed=0 failed=1",
          verified: true,
        },
      ],
      1,
    )
    writeArchive(dir, join(dir, "opencode", "sessions", "ses1.jsonl"), "ses1.jsonl.3.gz", [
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
    assert.ok(plan < fail && fail < pass, "rows render ts-ordered across generations")
    assert.match(r.stdout, /files: ses1\.jsonl\.3\.gz.*ses1\.jsonl\.1, ses1\.jsonl/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an absent plan file renders the honest unavailability line with identity fields", () => {
  const dir = metricsDir()
  const plansDir = join(dir, "plans")
  try {
    writeSessionJournal(dir, "ses1", [
      {
        ts: "2026-01-01T10:00:00Z",
        type: "plan",
        sessionID: "ses1",
        result: "APPROVE",
        plan: "gone.md",
        planKey: "k9",
      },
    ])
    const r = runReview(dir, ["ses1", "--plans-dir", plansDir])
    assert.equal(code(r), 0)
    assert.match(r.stdout, /plan APPROVE · plan gone\.md · key k9/)
    assert.match(r.stdout, /plan file not found under .*plans; decomposition items unavailable/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an unbound plan row renders the same unavailability line", () => {
  const dir = metricsDir()
  try {
    writeSessionJournal(dir, "ses1", [
      { ts: "2026-01-01T10:00:00Z", type: "plan", sessionID: "ses1", result: "STALE" },
    ])
    const r = runReview(dir, ["ses1"])
    assert.equal(code(r), 0)
    assert.match(r.stdout, /plan file not found under .*; decomposition items unavailable/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--json emits the machine-readable bundle with all sections", () => {
  const dir = metricsDir()
  const plansDir = join(dir, "plans")
  try {
    writePlan(plansDir, "feat.md")
    writeSessionJournal(dir, "ses1", fullFixture())
    const r = runReview(dir, ["ses1", "--plans-dir", plansDir, "--json"])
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
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--tail bounds the shared-file side and rejects invalid values", () => {
  const dir = metricsDir()
  try {
    writeSharedJournal(dir, [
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

test("CLI surface: --help, unknown flag, malformed session ID, malformed lines", () => {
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

    mkdirSync(join(dir, "opencode", "sessions"), { recursive: true })
    writeFileSync(
      join(dir, "opencode", "sessions", "ses1.jsonl"),
      "{not json\n" +
        JSON.stringify({
          ts: "2026-01-01T10:00:00Z",
          type: "gate",
          sessionID: "ses1",
          result: "PASS",
          verified: true,
        }) +
        "\n",
    )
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
    writeSharedJournal(dir, [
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
