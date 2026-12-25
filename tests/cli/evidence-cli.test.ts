/**
 * @fileoverview Tests for the `opencode-turnstile evidence` sharing surface
 * (scripts/evidence.mjs), driven by spawning the script the same way
 * bin/cli.mjs does. It covers:
 *
 *  - the whitelist projection (a task's evidence folded to derived counts,
 *    canonical marker lines, a one-way task handle, and two shas — with no
 *    session ID, prompt, dispatch description, or command text emitted);
 *  - task selection (`--task latest` last-line-wins over shape-checked lines;
 *    an explicit `--task <id>` hit and an unknown id);
 *  - the last-wins folds (a trailing GATE: FAIL keeps the gate red; an
 *    enforce-mode `verified:false` PASS reports red; a flag-mode one stays
 *    green; plan BLOCK/STALE; marker allowlist; exit-0 evidence counting;
 *    reviewer ensemble vs. the configured bar; dispatches excluding
 *    blocked:true; waivers surfaced);
 *  - the `--format markdown` sticky-comment body (green and red variants);
 *  - `--out` writing the JSON and sibling `.md` (and an unwritable path);
 *  - the database journal read (the per-session-tree window, the replay-tail
 *    bound on the selection scan, and malformed/hostile rows that are
 *    skipped or degraded);
 *  - the journal-head sha's stability;
 *  - the chained emit row (one `event:"emit"` row per artifact write, in the
 *    task's family, under the task rows' harness; a `--emit-if-stale` run
 *    whose badge reads fresh journals the same row without the write);
 *  - the evidence bundle row (one content-addressed row per artifact write,
 *    push-stamped, deduped by the primary key; stdout, `--validate`, and a
 *    degraded emit record none);
 *  - `--validate` accepting an emitted artifact (and a legacy `journal.files`
 *    list) and rejecting a smuggled forbidden key, an unknown top-level key,
 *    a non-canonical marker, a smuggled path-shaped value, a bad handle/sha,
 *    and a green mismatch;
 *  - unknown flags (exit 2), `--help` (exit 0), and router parity.
 *
 * Fixtures are seeded into the temp home's SQLite journal database through
 * the real journaler (tests/support/helpers.ts); the script is read-only
 * except for the emit row and the artifact and mirror writes.
 */

import * as crypto from "node:crypto"
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { closeDatabase, openDatabase } from "../../src/journal/db.ts"
import { deriveSessionKey } from "../../src/adapter/claude-code/identity.ts"
import { REPLAY_SESSION_RE } from "../../scripts/journal-fold.mjs"
import { canonicalJson, sha256Hex16 } from "../../src/journal/chain.ts"
import { evidenceStaleFor } from "../../src/hooks/evidence-freshness.ts"
import { newState } from "../../src/state/state.ts"
import { GATE_RE, VERDICT_RE } from "../../src/markers/markers.ts"
import {
  journalEntries,
  seedJournal,
  seedJournalHarness,
  seedRawPayloads,
  testJournaler,
} from "../support/helpers.ts"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const evidenceScript = join(repoRoot, "scripts", "evidence.mjs")

/** A journaled entry; fields are deliberately loose (typed `any`). */
type Entry = Record<string, any>

/**
 * Parses an evidence `--format json` stdout into its envelope `data` payload.
 * @param stdout The raw evidence stdout.
 * @returns The parsed evidence document.
 */
function parseEvidence(stdout: string): EvidenceDoc {
  return (JSON.parse(stdout) as { data: EvidenceDoc }).data
}

/** The `--format json` document shape the tests key off. */
interface EvidenceDoc {
  schema: string
  generatedAt: string
  noJournal: boolean
  noTask: boolean
  task: string | null
  green: boolean
  emittedAt: string
  plan: {
    verdict: string | null
    marker: string | null
    at: string
    source: string | null
    stale: boolean
  }
  tests: {
    result: string | null
    marker: string | null
    at: string
    verified: boolean | null
    mode: string | null
    exitZeroRuns: number
  }
  review: { approves: number; expected: number }
  waivers: number
  blocks: number
  dispatches: number
  nearMisses: number
  journal: { lines: number; head: string | null }
}

/** Creates a fresh temp metrics dir, returned so the test can remove it. */
function metricsDir(): string {
  return mkdtempSync(join(tmpdir(), "turnstile-evidence-test-"))
}

/**
 * Runs evidence.mjs against a temp metrics dir with a guaranteed-absent config
 * file, so a developer's real config (e.g. `maxReviewerRounds` or
 * `replayTailLines`) can never leak into an assertion on the reviewer bar or
 * the folded window.
 * @param dir The temp metrics directory.
 * @param args Arguments after the subcommand (e.g. `["--format", "json"]`).
 * @param opts Optional spawn overrides; `session` sets `OPENCODE_SESSION_ID`
 *     for the child (emitter-scoped `latest` resolution), `ccSession` sets
 *     `CLAUDE_CODE_SESSION_ID` (the Claude Code adapter's emitter identity),
 *     and `cwd` sets the child's working directory (the `--emit-if-stale` git
 *     walk runs there).
 * @returns The spawn result with stdout coerced to string.
 */
/**
 * Builds the env patch that removes the emitter identity variables: spread
 * it after `...process.env` to strip an inherited emitter id. Deletion, not
 * an empty value: the emitter resolution reads `CLAUDE_CODE_SESSION_ID` as a
 * fallback, so an empty `OPENCODE_SESSION_ID` no longer guarantees the
 * emitter-scoped path stays out of a spawn's `latest` selection.
 * @returns The patch object carrying only deleted keys.
 */
function withoutEmitterIds(): {
  OPENCODE_SESSION_ID: undefined
  CLAUDE_CODE_SESSION_ID: undefined
} {
  return { OPENCODE_SESSION_ID: undefined, CLAUDE_CODE_SESSION_ID: undefined }
}

/**
 * Runs evidence.mjs against a temp metrics dir with a guaranteed-absent config
 * file, so a developer's real config (e.g. `maxReviewerRounds` or
 * `replayTailLines`) can never leak into an assertion on the reviewer bar or
 * the folded window.
 * @param dir The temp metrics directory.
 * @param args Arguments after the subcommand (e.g. `["--format", "json"]`).
 * @param opts Optional spawn overrides; `session` sets `OPENCODE_SESSION_ID`
 *     for the child (emitter-scoped `latest` resolution), `ccSession` sets
 *     `CLAUDE_CODE_SESSION_ID` (the Claude Code adapter's emitter identity),
 *     and `cwd` sets the child's working directory (the `--emit-if-stale` git
 *     walk runs there).
 * @returns The spawn result with stdout coerced to string.
 */
function runEvidence(
  dir: string,
  args: string[] = [],
  opts: { session?: string; ccSession?: string; cwd?: string } = {},
) {
  // Strip any inherited emitter id so existing latest-selection tests always
  // exercise the global scan, never this suite's own session.
  const env: NodeJS.ProcessEnv = { ...process.env, ...withoutEmitterIds() }
  if (opts.session !== undefined) env.OPENCODE_SESSION_ID = opts.session
  if (opts.ccSession !== undefined) env.CLAUDE_CODE_SESSION_ID = opts.ccSession
  return spawnSync(process.execPath, [evidenceScript, ...args], {
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    env: {
      ...env,
      TURNSTILE_HOME: dir,
      TURNSTILE_CONFIG: join(dir, "absent-config.json"),
    },
    encoding: "utf8",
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

/** Builds a journal entry with a monotonic ISO timestamp. */
function line(ts: number, entry: Entry): Entry {
  return { ts: new Date(ts).toISOString(), ...entry }
}

/**
 * Seeds rows with their explicit timestamps preserved: the journaler stamps
 * the wall-clock time on journaled rows, so fixtures that must control the
 * journaled `ts` (an ordering or staleness comparison) go in as raw payloads.
 * @param dir The temp metrics directory.
 * @param rows The rows of one session, in append order (each carries its own
 *     `ts`; the first row's `sessionID` names the family).
 */
function seedDatedRows(dir: string, rows: Entry[]): void {
  const sid = rows.find((r) => typeof r.sessionID === "string")?.sessionID
  seedRawPayloads(
    dir,
    typeof sid === "string" ? sid : "shared",
    rows.map((r) => JSON.stringify(r)),
  )
}

/** The sensitive key names that must never appear in a published artifact. */
const FORBIDDEN = ["sessionID", "raw", "command", "description", "waiver", "error"]

/** Collects every forbidden key path at any depth (including array elements). */
function collectForbiddenKeys(node: unknown, found: string[] = []): string[] {
  if (Array.isArray(node)) {
    node.forEach((el) => collectForbiddenKeys(el, found))
    return found
  }
  if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (FORBIDDEN.includes(k)) found.push(k)
      collectForbiddenKeys(v, found)
    }
  }
  return found
}

/**
 * A completed, green task: plan approved, two reviewer votes, a verified gate
 * PASS. Entries are monotonic from `base` (epoch ms), so tests that need the
 * task to postdate a commit pass a recent base (only honored by
 * {@link seedDatedRows}; the journaler stamps wall-clock times on journaled
 * rows).
 */
function greenTask(sid: string, base = 1): Entry[] {
  return [
    line(base, { type: "plan", sessionID: sid, result: "APPROVE", source: "session-prompt" }),
    line(base + 1, {
      type: "verdict",
      sessionID: sid,
      marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
      source: "task-result",
    }),
    line(base + 2, { type: "ensemble", sessionID: sid, agent: "reviewer", count: 1 }),
    line(base + 3, { type: "ensemble", sessionID: sid, agent: "reviewer", count: 2 }),
    line(base + 4, {
      type: "gate",
      sessionID: sid,
      result: "PASS",
      verified: true,
      mode: "enforce",
      marker: "GATE: PASS tests=904 passed=904 failed=0",
    }),
    line(base + 5, { type: "dispatch", sessionID: sid, agent: "executor" }),
  ]
}

test("evidence: an absent journal emits a noJournal document and exits 0", () => {
  // docstring: with nothing recorded there is no task to summarize, so the
  // honest noJournal flag is emitted and the run still succeeds.
  const dir = metricsDir()
  try {
    const res = runEvidence(dir, ["--format", "json"])
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.noJournal, true)
    assert.equal(obj.task, null)
    assert.equal(obj.schema, "turnstile-evidence/v1")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: --task <id> folds only that session's entries", () => {
  // docstring: an explicit task id selects exactly that session; another
  // session's dispatches do not leak into the fold.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "dispatch", sessionID: "sp-a", agent: "executor" }),
      line(2, { type: "dispatch", sessionID: "sp-b", agent: "executor" }),
      line(3, { type: "dispatch", sessionID: "sp-b", agent: "executor" }),
      line(4, { type: "dispatch", sessionID: "sp-b", agent: "executor" }),
      line(5, { type: "dispatch", sessionID: "sp-b", agent: "executor" }),
      line(6, { type: "dispatch", sessionID: "sp-b", agent: "executor" }),
    ])
    const res = runEvidence(dir, ["--task", "sp-a", "--format", "json"])
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.dispatches, 1, "only sp-a's single dispatch counts")
    assert.match(obj.task ?? "", /^t-[0-9a-f]{8}$/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: an unknown --task id exits 2 with an unknown-task message", () => {
  // docstring: a task id that names no session is an input error, not an
  // empty result, so it fails loudly with exit 2.
  const dir = metricsDir()
  try {
    seedJournal(dir, [line(1, { type: "dispatch", sessionID: "sp-a", agent: "x" })])
    const res = runEvidence(dir, ["--task", "sp-missing", "--format", "json"])
    assert.equal(code(res), 2)
    assert.match(res.stderr, /unknown task/i)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: --task latest picks the session owning the greatest-ts line, not the append-last line", () => {
  // docstring: "most recent" is one rule — the greatest-`ts` journaled line's
  // owner (the replay-parity order) — so a line appended last with an older
  // ts still loses to the greatest-ts owner.
  const dir = metricsDir()
  try {
    seedDatedRows(dir, [
      line(100, {
        type: "gate",
        sessionID: "sp-latest",
        result: "PASS",
        marker: "GATE: PASS tests=2 passed=2 failed=0",
      }),
    ])
    seedDatedRows(dir, [
      line(1, {
        type: "gate",
        sessionID: "sp-early",
        result: "PASS",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
    ])
    seedDatedRows(dir, [
      line(2, { type: "dispatch", sessionID: "sp-appendedlast", agent: "executor" }),
    ])
    const res = runEvidence(dir, ["--format", "json"])
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.task, taskHandle("sp-latest"), "the greatest-ts line's session wins")
    assert.match(obj.task ?? "", /^t-[0-9a-f]{8}$/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: latest is scoped to the emitting session's own task", () => {
  // docstring: with the host-provided OPENCODE_SESSION_ID, `latest` resolves
  // within the emitter's own tree, so a concurrent session's later journal
  // row can never be emitted as this session's evidence.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      ...greenTask("sp-a"),
      line(99, {
        type: "gate",
        sessionID: "sp-b",
        result: "PASS",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
    ])
    const res = runEvidence(dir, ["--format", "json"], { session: "sp-a" })
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.task, taskHandle("sp-a"), "the emitter's own task wins, not sp-b's")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: an emitter with no journaled rows emits noTask", () => {
  // docstring: a session with no journaled task emits the degraded noTask
  // document (exit 0) rather than picking up another session's rows.
  const dir = metricsDir()
  try {
    seedJournal(dir, [...greenTask("sp-b")])
    const res = runEvidence(dir, ["--format", "json"], { session: "sp-a" })
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.noTask, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a scoped-latest emit with --out writes the emitter's task artifact", () => {
  // docstring: with the emitter's tree holding rows, `--out` writes the
  // artifact (task = the emitter's handle) and journals the emit row into the
  // task's own family, so the folded window stays scoped.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-out"))
    const out = join(dir, "evidence.json")
    const res = runEvidence(dir, ["--task", "latest", "--out", out], { session: "sp-out" })
    assert.equal(code(res), 0, `stderr: ${res.stderr}`)
    const written = JSON.parse(readFileSync(out, "utf8")) as EvidenceDoc
    assert.equal(written.task, taskHandle("sp-out"), "the emitter's own task is written")
    assert.equal(written.noTask, false)
    // The emit row landed in the task's own family.
    const emitRow = emitRows(familyRows(dir, "sp-out"))[0]
    assert.ok(emitRow, "the emit row is journaled")
    assert.equal(emitRow.sessionID, "sp-out", "the emit row routes to the task's family")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a noTask emit with --out leaves an existing artifact byte-unchanged", () => {
  // docstring: a scoped-latest emit whose emitter tree is empty prints the
  // noTask document to stdout (exit 0) and never overwrites the artifact at
  // --out, so a previously good committed pair survives a continuation
  // session's refresh attempt.
  const dir = metricsDir()
  try {
    seedJournal(dir, [...greenTask("sp-b")])
    const out = join(dir, "evidence.json")
    const before = '{"schema":"previously committed"}\n'
    writeFileSync(out, before)
    const res = runEvidence(dir, ["--task", "latest", "--out", out], { session: "sp-quiet" })
    assert.equal(code(res), 0, `stderr: ${res.stderr}`)
    assert.equal(readFileSync(out, "utf8"), before, "the artifact file is byte-unchanged")
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.noTask, true, "stdout still carries the noTask signal")
    assert.equal(obj.task, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a global-tail noTask emit with --out leaves an existing artifact byte-unchanged", () => {
  // docstring: without an emitter id, a journal whose lines carry no valid
  // session id degrades to noTask; with --out the degraded document prints to
  // stdout (exit 0) and the artifact at --out is never overwritten.
  const dir = metricsDir()
  try {
    seedJournal(dir, [line(1, { type: "gate", sessionID: "not a session id", result: "PASS" })])
    const out = join(dir, "evidence.json")
    const before = '{"schema":"previously committed"}\n'
    writeFileSync(out, before)
    const res = runEvidence(dir, ["--task", "latest", "--out", out])
    assert.equal(code(res), 0, `stderr: ${res.stderr}`)
    assert.equal(readFileSync(out, "utf8"), before, "the artifact file is byte-unchanged")
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.noTask, true, "stdout still carries the noTask signal")
    assert.equal(obj.task, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a noJournal emit with --out leaves an existing artifact byte-unchanged", () => {
  // docstring: an absent journal degrades to noJournal; with --out the
  // degraded document prints to stdout (exit 0) and neither the artifact nor
  // a sibling mirror is written.
  const dir = metricsDir()
  try {
    const out = join(dir, "evidence.json")
    const before = '{"schema":"previously committed"}\n'
    writeFileSync(out, before)
    const res = runEvidence(dir, ["--task", "latest", "--out", out])
    assert.equal(code(res), 0, `stderr: ${res.stderr}`)
    assert.equal(readFileSync(out, "utf8"), before, "the artifact file is byte-unchanged")
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.noJournal, true, "stdout still carries the noJournal signal")
    assert.equal(obj.task, null)
    assert.equal(existsSync(join(dir, "evidence.md")), false, "no sibling mirror is written")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a child-keyed emitter resolves to its parent", () => {
  // docstring: parity with the global path — a child-edge row naming the
  // emitter as child resolves the task to the parent whose tree carries the
  // parent-keyed fold rows.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      ...greenTask("sp-parent"),
      line(7, { type: "child-edge", sessionID: "sp-child", parent: "sp-parent" }),
    ])
    const res = runEvidence(dir, ["--format", "json"], { session: "sp-child" })
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.task, taskHandle("sp-parent"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: an ill-shaped session id falls back to the global scan", () => {
  // docstring: a value that fails the session-id shape check is treated as
  // absent (fail-open), so `latest` scans the global tail as before.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      ...greenTask("sp-a"),
      line(99, {
        type: "gate",
        sessionID: "sp-b",
        result: "PASS",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
    ])
    const res = runEvidence(dir, ["--format", "json"], { session: "bad\nsession" })
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.task, taskHandle("sp-b"), "the global greatest-ts owner wins")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: an explicit --task wins over the emitter scope", () => {
  // docstring: naming a task deliberately is untouched by the emitter scope —
  // the explicit id's tree is read even when OPENCODE_SESSION_ID is set.
  const dir = metricsDir()
  try {
    seedJournal(dir, [...greenTask("sp-a"), ...greenTask("sp-b")])
    const res = runEvidence(dir, ["--task", "sp-b", "--format", "json"], { session: "sp-a" })
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.task, taskHandle("sp-b"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a shape-invalid last line is skipped so the next valid owner wins", () => {
  // docstring: a hostile trailing line with an ill-shaped sessionID mints no
  // task key, so selection falls through to the last well-formed owner.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "dispatch", sessionID: "sp-valid", agent: "executor" }),
      line(2, { type: "gate", sessionID: "bad\nsession", result: "PASS" }),
    ])
    const res = runEvidence(dir, ["--format", "json"])
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.task, taskHandle("sp-valid"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a hook-fired emit with no session id skips and journals the skip row", () => {
  // docstring: a git-hook emit must never project the global tail's task
  // (#605): with no well-shaped emitter id it writes no artifact, exits 0,
  // and journals one `event:"skip"` row naming the hook and the reason.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-tail"))
    const out = join(dir, "e.json")
    const res = runEvidence(dir, ["--hook", "post-commit", "--out", out])
    assert.equal(code(res), 0)
    assert.equal(existsSync(out), false, "no artifact is written")
    assert.match(res.stderr, /skipped: no emitting session id/)
    const rows = journalEntries(dir)
    const skips = rows.filter((r) => r.type === "evidence" && r.event === "skip")
    assert.equal(skips.length, 1)
    assert.equal(skips[0]!.reason, "no-emitter-session")
    assert.equal(skips[0]!.hook, "post-commit")
    assert.equal(skips[0]!.sessionID, undefined, "the skip row carries no session id")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a hook-fired emit with an ill-shaped session id skips the same way", () => {
  // docstring: an ill-shaped value in either identity variable is treated as
  // absent, so the hook emit takes the skip path, never the global scan.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-tail"))
    const out = join(dir, "e.json")
    const oc = runEvidence(dir, ["--hook", "post-merge", "--out", out], {
      session: "bad session id",
    })
    assert.equal(code(oc), 0)
    assert.equal(existsSync(out), false)
    assert.match(oc.stderr, /skipped: no emitting session id/)
    const cc = runEvidence(dir, ["--hook", "post-commit", "--out", out], {
      ccSession: "bad/session:id",
    })
    assert.equal(code(cc), 0)
    assert.equal(existsSync(out), false)
    assert.match(cc.stderr, /skipped: no emitting session id/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a hook-fired emit with a well-shaped session id emits only that task", () => {
  // docstring: with a well-shaped OPENCODE_SESSION_ID the hook emit binds to
  // that session's own task, even when the global tail's newest row belongs
  // to a different session.
  const dir = metricsDir()
  try {
    seedDatedRows(dir, greenTask("sp-hook", 1))
    seedDatedRows(dir, greenTask("sp-noise", 10_000))
    const res = runEvidence(dir, ["--hook", "post-commit", "--format", "json"], {
      session: "sp-hook",
    })
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.task, taskHandle("sp-hook"), "the emitter's own task wins")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a hook-fired emit falls back to CLAUDE_CODE_SESSION_ID for identity", () => {
  // docstring: when the OpenCode variable is absent, a well-shaped Claude
  // Code session id names the emitter, so a CC hook emit binds to the CC
  // session's own task.
  const dir = metricsDir()
  try {
    seedDatedRows(dir, greenTask("cc-task-01", 1))
    seedDatedRows(dir, greenTask("sp-noise", 10_000))
    const res = runEvidence(dir, ["--hook", "post-commit", "--format", "json"], {
      ccSession: "cc-task-01",
    })
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.task, taskHandle("cc-task-01"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: the CC adapter's session key matches the raw CLAUDE_CODE_SESSION_ID for UUID ids", () => {
  // docstring: a UUID session_id sanitizes to itself, so the emitter's raw
  // CLAUDE_CODE_SESSION_ID resolves to the same family the adapter's rows
  // live in; a raw id outside the shared shape is rejected by the shape rule
  // (the safe path), never bound as-is.
  const uuid = "3f2b9c1a-7d4e-4f60-9a81-2c5b0e8d7f31"
  assert.equal(deriveSessionKey({ session_id: uuid }), uuid)
  assert.match(uuid, REPLAY_SESSION_RE)
  const hostile = "bad session id"
  assert.equal(deriveSessionKey({ session_id: hostile }), "bad_session_id")
  assert.equal(REPLAY_SESSION_RE.test(hostile), false)
})

test("evidence: without --hook the global-tail fallback is preserved", () => {
  // docstring: the interactive CLI keeps its behavior: no --hook and no
  // session id means `latest` scans the global tail as before.
  const dir = metricsDir()
  try {
    seedDatedRows(dir, greenTask("sp-old", 1))
    seedDatedRows(dir, greenTask("sp-new", 10_000))
    const res = runEvidence(dir, ["--format", "json"])
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.task, taskHandle("sp-new"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a hook skip whose journal append fails still exits 0", () => {
  // docstring: the skip path is fail-open: an unopenable database turns the
  // append into a one-line stderr note, the skip message still prints, and
  // the git operation is never blocked.
  const dir = metricsDir()
  try {
    mkdirSync(join(dir, "turnstile.db"))
    const out = join(dir, "e.json")
    const res = runEvidence(dir, ["--hook", "post-commit", "--out", out])
    assert.equal(code(res), 0)
    assert.equal(existsSync(out), false)
    assert.match(res.stderr, /could not journal the hook skip event/)
    assert.match(res.stderr, /skipped: no emitting session id/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a canonical marker is emitted verbatim; free text is dropped to null", () => {
  // docstring: only the canonical GATE:/VERDICT: pair is emitted; an
  // oversized or free-text journaled marker becomes null so counts, canonical
  // lines, and shas are the only marker-shaped payload.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "plan", sessionID: "sp-m", result: "APPROVE", source: "session-prompt" }),
      line(2, {
        type: "gate",
        sessionID: "sp-m",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "GATE: PASS tests=904 passed=904 failed=0",
      }),
    ])
    const good = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(good.tests.marker, "GATE: PASS tests=904 passed=904 failed=0")

    seedJournal(dir, [
      line(1, { type: "plan", sessionID: "sp-m", result: "APPROVE", source: "session-prompt" }),
      line(2, {
        type: "gate",
        sessionID: "sp-m",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "GATE: PASS everything, trust me",
      }),
    ])
    const bad = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(bad.tests.marker, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: an unverified enforce-mode PASS reports red", () => {
  // docstring: a GATE: PASS with no correlated exit-0 run is a claim, not
  // green — the same rule the status surface applies.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "plan", sessionID: "sp-u", result: "APPROVE", source: "session-prompt" }),
      line(2, { type: "ensemble", sessionID: "sp-u", agent: "reviewer", count: 1 }),
      line(3, { type: "ensemble", sessionID: "sp-u", agent: "reviewer", count: 2 }),
      line(4, {
        type: "gate",
        sessionID: "sp-u",
        result: "PASS",
        verified: false,
        mode: "enforce",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
    ])
    const obj = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(obj.tests.verified, false)
    assert.equal(obj.tests.result, "PASS")
    assert.equal(obj.green, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: an unverified flag-mode PASS reports green", () => {
  // docstring: in flag mode the gate flips on the marker alone, so an
  // unverified PASS is not the same red claim enforce mode reports.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "plan", sessionID: "sp-f", result: "APPROVE", source: "session-prompt" }),
      line(2, { type: "ensemble", sessionID: "sp-f", agent: "reviewer", count: 1 }),
      line(3, { type: "ensemble", sessionID: "sp-f", agent: "reviewer", count: 2 }),
      line(4, {
        type: "gate",
        sessionID: "sp-f",
        result: "PASS",
        verified: false,
        mode: "flag",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
    ])
    const obj = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(obj.tests.verified, false)
    assert.equal(obj.green, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a trailing GATE: FAIL keeps the gate red (last-wins)", () => {
  // docstring: replay is last-wins, so a trailing FAIL overrides an earlier
  // PASS and the task reports red.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "plan", sessionID: "sp-tf", result: "APPROVE", source: "session-prompt" }),
      line(2, { type: "ensemble", sessionID: "sp-tf", agent: "reviewer", count: 1 }),
      line(3, { type: "ensemble", sessionID: "sp-tf", agent: "reviewer", count: 2 }),
      line(4, {
        type: "gate",
        sessionID: "sp-tf",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
      line(5, {
        type: "gate",
        sessionID: "sp-tf",
        result: "FAIL",
        marker: "GATE: FAIL tests=1 passed=0 failed=1",
      }),
    ])
    const obj = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(obj.tests.result, "FAIL")
    assert.equal(obj.green, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a plan BLOCK reports red; a STALE plan sets the stale flag", () => {
  // docstring: the plan gate is red unless approved, and a stale plan carries
  // its own flag so a lapsed approval is surfaced, not silently green.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "plan", sessionID: "sp-block", result: "BLOCK", source: "task-result" }),
      line(2, {
        type: "verdict",
        sessionID: "sp-block",
        marker: "VERDICT: BLOCK crit=1 high=0 med=0 low=0",
        source: "task-result",
      }),
    ])
    const block = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(block.plan.verdict, "BLOCK")
    assert.equal(block.green, false)

    seedJournal(dir, [
      line(1, {
        type: "plan",
        sessionID: "sp-stale",
        result: "STALE",
        reason: "signature-mismatch",
      }),
    ])
    const stale = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(stale.plan.stale, true)
    assert.equal(stale.green, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: exit-0 evidence entries count into exitZeroRuns", () => {
  // docstring: the correlation stamp is only as real as the exit-0 runs
  // behind it, so they are counted from the journaled evidence entries.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "evidence", sessionID: "sp-e", event: "observed", exit: 0 }),
      line(2, { type: "evidence", sessionID: "sp-e", event: "observed", exit: 0 }),
      line(3, { type: "evidence", sessionID: "sp-e", event: "observed", exit: 0 }),
    ])
    const obj = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(obj.tests.exitZeroRuns, 3)

    seedJournal(dir, [
      line(1, { type: "evidence", sessionID: "sp-e2", event: "observed", exit: 1 }),
    ])
    const none = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(none.tests.exitZeroRuns, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: the reviewer bar is the ensemble size, not the dispatch cap", () => {
  // docstring: the ensemble decides when the review requirement is satisfied —
  // two unwaived dispatches under the default enforce mode — while
  // `maxReviewerRounds` only bounds how many dispatches may happen. A raised
  // cap must not turn a fully-credited ensemble red, and the fold must read
  // the running counts last-wins (not sum them), so two dispatches report 2,
  // never 3.
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    const cfgPath = join(cfgDir, "turnstile.json")
    writeFileSync(cfgPath, JSON.stringify({ maxReviewerRounds: 3 }))
    seedJournal(dir, [
      line(1, { type: "plan", sessionID: "sp-r", result: "APPROVE", source: "session-prompt" }),
      line(2, { type: "ensemble", sessionID: "sp-r", agent: "reviewer", count: 1 }),
      line(3, { type: "ensemble", sessionID: "sp-r", agent: "reviewer", count: 2 }),
      line(4, {
        type: "gate",
        sessionID: "sp-r",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
    ])
    const res = spawnSync(process.execPath, [evidenceScript, "--format", "json"], {
      env: {
        ...process.env,
        ...withoutEmitterIds(),
        TURNSTILE_HOME: dir,
        TURNSTILE_CONFIG: cfgPath,
      },
      encoding: "utf8",
    })
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.review.expected, 2, "the bar is the ensemble size under enforce")
    assert.equal(obj.review.approves, 2, "running counts fold last-wins, never summed")
    assert.equal(obj.green, true, "a fully-credited ensemble is green despite the raised cap")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

test("evidence: advise mode sets the bar at one reviewer APPROVE", () => {
  // docstring: under `reviewEnsemble: "advise"` the runtime credits a single
  // reviewer APPROVE, so the artifact's bar is one and a lone dispatch is green.
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    const cfgPath = join(cfgDir, "turnstile.json")
    writeFileSync(cfgPath, JSON.stringify({ reviewEnsemble: "advise" }))
    seedJournal(dir, [
      line(1, { type: "plan", sessionID: "sp-adv", result: "APPROVE", source: "session-prompt" }),
      line(2, { type: "ensemble", sessionID: "sp-adv", agent: "reviewer", count: 1 }),
      line(3, {
        type: "gate",
        sessionID: "sp-adv",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
    ])
    const res = spawnSync(process.execPath, [evidenceScript, "--format", "json"], {
      env: {
        ...process.env,
        ...withoutEmitterIds(),
        TURNSTILE_HOME: dir,
        TURNSTILE_CONFIG: cfgPath,
      },
      encoding: "utf8",
    })
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.review.expected, 1)
    assert.equal(obj.review.approves, 1)
    assert.equal(obj.green, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

test("evidence: a configured reviewEnsembleSize of 1 sets the bar at one", () => {
  // docstring: the ensemble size is configurable; with `reviewEnsembleSize: 1`
  // the enforce-mode bar is one, so a single unwaived dispatch is green.
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    const cfgPath = join(cfgDir, "turnstile.json")
    writeFileSync(cfgPath, JSON.stringify({ reviewEnsembleSize: 1 }))
    seedJournal(dir, [
      line(1, { type: "plan", sessionID: "sp-s1", result: "APPROVE", source: "session-prompt" }),
      line(2, { type: "ensemble", sessionID: "sp-s1", agent: "reviewer", count: 1 }),
      line(3, {
        type: "gate",
        sessionID: "sp-s1",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
    ])
    const res = spawnSync(process.execPath, [evidenceScript, "--format", "json"], {
      env: {
        ...process.env,
        ...withoutEmitterIds(),
        TURNSTILE_HOME: dir,
        TURNSTILE_CONFIG: cfgPath,
      },
      encoding: "utf8",
    })
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.review.expected, 1, "the bar follows the configured size")
    assert.equal(obj.green, true, "one dispatch satisfies a size-1 ensemble")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

test("evidence: a configured reviewEnsembleSize of 3 sets the bar at three", () => {
  // docstring: with `reviewEnsembleSize: 3` the enforce-mode bar is three, so
  // two credited dispatches stay red until the third lands.
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    const cfgPath = join(cfgDir, "turnstile.json")
    writeFileSync(cfgPath, JSON.stringify({ reviewEnsembleSize: 3 }))
    seedJournal(dir, [
      line(1, { type: "plan", sessionID: "sp-s3", result: "APPROVE", source: "session-prompt" }),
      line(2, { type: "ensemble", sessionID: "sp-s3", agent: "reviewer", count: 2 }),
      line(3, {
        type: "gate",
        sessionID: "sp-s3",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
    ])
    const res = spawnSync(process.execPath, [evidenceScript, "--format", "json"], {
      env: {
        ...process.env,
        ...withoutEmitterIds(),
        TURNSTILE_HOME: dir,
        TURNSTILE_CONFIG: cfgPath,
      },
      encoding: "utf8",
    })
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.review.expected, 3, "the bar follows the configured size")
    assert.equal(obj.review.approves, 2, "the count clamps to the configured bar")
    assert.equal(obj.green, false, "two dispatches fall short of a size-3 ensemble")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

test("evidence: a refusal stamp keeps the ensemble red; a human release clears it", () => {
  // docstring: an APPROVE credited at an incomplete count is stamped refused
  // and the landing gate never credits on it, so the artifact stays red even
  // though a dispatch happened; the human always-grant writes the clearing
  // stamp and outranks the mechanical ensemble, so the released task reads
  // green with the bar satisfied.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "plan", sessionID: "sp-ref", result: "APPROVE", source: "session-prompt" }),
      line(2, {
        type: "ensemble",
        sessionID: "sp-ref",
        agent: "reviewer",
        count: 1,
        refusedApprove: true,
      }),
      line(3, {
        type: "gate",
        sessionID: "sp-ref",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
    ])
    const refused = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(refused.review.approves, 1)
    assert.equal(refused.green, false, "a refused credit is not a satisfied ensemble")
    seedJournal(dir, [
      line(1, { type: "plan", sessionID: "sp-hum", result: "APPROVE", source: "session-prompt" }),
      line(2, {
        type: "ensemble",
        sessionID: "sp-hum",
        agent: "reviewer",
        count: 1,
        refusedApprove: true,
      }),
      line(3, {
        type: "ensemble",
        sessionID: "sp-hum",
        agent: "reviewer",
        count: 1,
        refusedApprove: false,
      }),
      line(4, {
        type: "gate",
        sessionID: "sp-hum",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
    ])
    const released = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(released.review.approves, 2, "the human release satisfies the bar")
    assert.equal(released.green, true, "a human release outranks the mechanical ensemble")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a later plain entry un-stamps a refusal at the full count", () => {
  // docstring: the runtime's canonical recovery is the second reviewer
  // dispatch writing a plain (stamp-less) count-2 entry after an earlier
  // refusal — the absent field un-stamps the refusal, so the recovered
  // ensemble reads green with the bar met.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "plan", sessionID: "sp-rec", result: "APPROVE", source: "session-prompt" }),
      line(2, {
        type: "ensemble",
        sessionID: "sp-rec",
        agent: "reviewer",
        count: 1,
        refusedApprove: true,
      }),
      line(3, { type: "ensemble", sessionID: "sp-rec", agent: "reviewer", count: 2 }),
      line(4, {
        type: "gate",
        sessionID: "sp-rec",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
    ])
    const obj = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(obj.review.approves, 2)
    assert.equal(obj.review.expected, 2)
    assert.equal(obj.green, true, "the un-stamped full count credits the ensemble")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: the dispatch counter excludes blocked attempts", () => {
  // docstring: a rejected dispatch was never executed, so it is a block, not
  // a dispatch — counting both would double count the guard's own entry.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "dispatch", sessionID: "sp-d", agent: "executor" }),
      line(2, { type: "dispatch", sessionID: "sp-d", agent: "executor", blocked: true }),
      line(3, { type: "dispatch", sessionID: "sp-d", agent: "test-runner" }),
      line(4, { type: "blocked", sessionID: "sp-d", agent: "executor", reason: "round-limit" }),
    ])
    const obj = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(obj.dispatches, 2)
    assert.equal(obj.blocks, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a waived gate surfaces in the count and the markdown", () => {
  // docstring: a waived pass is surfaced, never hidden — the count and the
  // comment body both carry it.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "plan", sessionID: "sp-w", result: "APPROVE", source: "session-prompt" }),
      line(2, { type: "ensemble", sessionID: "sp-w", agent: "reviewer", count: 1 }),
      line(3, { type: "ensemble", sessionID: "sp-w", agent: "reviewer", count: 2 }),
      line(4, {
        type: "gate",
        sessionID: "sp-w",
        result: "WAIVED",
        channel: "prompt",
        waiver: "<present>",
      }),
    ])
    const doc = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(doc.waivers, 1)
    const md = runEvidence(dir, ["--format", "markdown"]).stdout
    assert.match(md, /· waivers 1/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: near-miss detection rows count once; surfaced rows do not double-count", () => {
  // docstring: the fold counts journaled marker/near-miss detection rows, and
  // the later surfaced row reporting the same near-miss adds nothing, so the
  // count reflects detections rather than detections plus their surfacing.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      ...greenTask("sp-nm"),
      line(6, { type: "marker", sessionID: "sp-nm", event: "near-miss", found: true }),
      line(7, {
        type: "marker",
        sessionID: "sp-nm",
        event: "surfaced",
        surfaced: true,
        count: 1,
      }),
    ])
    const doc = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(doc.nearMisses, 1)
    const md = runEvidence(dir, ["--format", "markdown"]).stdout
    assert.match(md, /· near-misses 1/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: zero near-misses renders no extra and a degraded doc carries 0", () => {
  // docstring: the near-misses extra appears only when the count is non-zero,
  // and a noTask degraded document carries the zero form.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-nm0"))
    const doc = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(doc.nearMisses, 0)
    const md = runEvidence(dir, ["--format", "markdown"]).stdout
    assert.doesNotMatch(md, /near-misses/)
    // A degraded document: rows exist but none carries a valid session ID,
    // so the latest selector degrades to noTask.
    const degraded = metricsDir()
    try {
      seedRawPayloads(degraded, "shared", [
        JSON.stringify({ ts: new Date(1).toISOString(), type: "gate", result: "PASS" }),
      ])
      const empty = parseEvidence(runEvidence(degraded, ["--format", "json"]).stdout)
      assert.equal(empty.noTask, true)
      assert.equal(empty.nearMisses, 0)
    } finally {
      rmSync(degraded, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a legacy artifact without nearMisses validates; a malformed one does not", () => {
  // docstring: the nearMisses rule is conditional on the key's presence, so a
  // pre-change artifact stays valid, while a present-but-invalid value is
  // named by the validator.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-nm-legacy"))
    const p = join(dir, "e.json")
    runEvidence(dir, ["--task", "sp-nm-legacy", "--out", p])
    const legacy: Record<string, unknown> = JSON.parse(readFileSync(p, "utf8"))
    delete legacy.nearMisses
    writeFileSync(p, JSON.stringify(legacy))
    assert.equal(code(runEvidence(dir, ["--validate", p])), 0, "absent nearMisses is valid")
    for (const bad of [-1, 1.5, "x"]) {
      const doc = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>
      doc.nearMisses = bad
      writeFileSync(p, JSON.stringify(doc))
      const res = runEvidence(dir, ["--validate", p])
      assert.equal(code(res), 1)
      assert.match(res.stderr, /nearMisses: must be a non-negative integer/)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a task window without a gate marker emits a document --validate accepts", () => {
  // docstring: a plan-reviewer BLOCK with no test gate reached still folds to
  // validator-clean shapes (result null, at ""), so the emitter's own
  // --validate accepts the document it just wrote; a hand-edited non-empty
  // non-timestamp tests.at is still rejected.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "plan", sessionID: "sp-ng", result: "BLOCK", source: "task-result" }),
      line(2, {
        type: "verdict",
        sessionID: "sp-ng",
        marker: "VERDICT: BLOCK crit=1 high=0 med=0 low=0",
        source: "task-result",
      }),
    ])
    const obj = parseEvidence(runEvidence(dir, ["--task", "sp-ng", "--format", "json"]).stdout)
    assert.equal(obj.tests.result, null, "no gate folds to the null result")
    assert.equal(obj.tests.at, "", "no gate folds to the empty ts")
    const out = join(dir, "e.json")
    assert.equal(code(runEvidence(dir, ["--task", "sp-ng", "--out", out])), 0)
    assert.equal(
      code(runEvidence(dir, ["--validate", out])),
      0,
      "the emitted doc passes its own --validate",
    )
    const bad = JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>
    ;(bad.tests as Record<string, unknown>).at = "not-a-timestamp"
    writeFileSync(out, JSON.stringify(bad))
    const res = runEvidence(dir, ["--validate", out])
    assert.equal(code(res), 1)
    assert.match(res.stderr, /tests\.at: bad timestamp/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: the markdown body carries the badge, markers, task, and head", () => {
  // docstring: the sticky-comment body starts on the marker comment, carries
  // the green badge, the two inline-backticked canonical markers, the one-way
  // task handle, and the journal head sha.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-md"))
    const md = runEvidence(dir, ["--format", "markdown"]).stdout
    const lines = md.split("\n")
    assert.equal(lines[0], "<!-- turnstile:evidence -->")
    assert.match(md, /\*\*turnstile ✓\*\*/)
    assert.match(md, /`VERDICT: APPROVE crit=0 high=0 med=0 low=0`/)
    assert.match(md, /`GATE: PASS tests=904 passed=904 failed=0`/)
    assert.match(md, /task `t-/)
    assert.match(md, /journal head `sha256:/)
    assert.match(md, /_Not proof:/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: the red markdown variant names the failing dimension", () => {
  // docstring: a red badge states which dimension failed rather than hiding
  // it, so a reviewer sees the reason in the comment itself.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "plan", sessionID: "sp-red", result: "APPROVE", source: "session-prompt" }),
      line(2, {
        type: "verdict",
        sessionID: "sp-red",
        marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
        source: "task-result",
      }),
      line(3, { type: "ensemble", sessionID: "sp-red", agent: "reviewer", count: 1 }),
      line(4, { type: "ensemble", sessionID: "sp-red", agent: "reviewer", count: 2 }),
      line(5, { type: "plan", sessionID: "sp-red", result: "BLOCK", source: "task-result" }),
      line(6, {
        type: "verdict",
        sessionID: "sp-red",
        marker: "VERDICT: BLOCK crit=1 high=0 med=0 low=0",
        source: "task-result",
      }),
      line(7, {
        type: "gate",
        sessionID: "sp-red",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
    ])
    const md = runEvidence(dir, ["--format", "markdown"]).stdout
    assert.match(md, /\*\*turnstile ✗\*\*/)
    assert.match(md, /plan blocked/)
    assert.match(md, /_Not proof:/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: --out writes the JSON and sibling .md and creates the dir", () => {
  // docstring: a .json out path writes both the artifact and the sibling
  // markdown the Action posts, creating the destination, and stdout stays
  // empty so the bytes land only in the files.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-out"))
    const out = join(dir, "nested", "evidence.json")
    const res = runEvidence(dir, ["--task", "sp-out", "--out", out])
    assert.equal(code(res), 0)
    assert.equal(res.stdout, "")
    assert.ok(existsSync(out), "json artifact written")
    assert.ok(existsSync(join(dir, "nested", "evidence.md")), "sibling markdown written")
    const md = readFileSync(join(dir, "nested", "evidence.md"), "utf8")
    assert.match(md, /<!-- turnstile:evidence -->/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: an unwritable --out path exits 1 naming the path", () => {
  // docstring: a write failure is reported as an error that names the path,
  // not a silent success.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-uw"))
    // A path whose parent is an existing file is unwritable: the recursive
    // mkdir cannot carve a directory through it.
    const block = join(dir, "block")
    writeFileSync(block, "x")
    const out = join(block, "evidence.json")
    const res = runEvidence(dir, ["--task", "sp-uw", "--out", out])
    assert.equal(code(res), 1)
    assert.match(res.stderr, /evidence\.json/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: no session identifier or journaled free text is emitted", () => {
  // docstring: the artifact is publishable, so the sensitive set is absent by
  // construction — assert it rather than assume the whitelist.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, {
        type: "plan",
        sessionID: "ses_SUPERSECRET123",
        result: "APPROVE",
        source: "session-prompt",
      }),
      line(2, {
        type: "gate",
        sessionID: "ses_SUPERSECRET123",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
        raw: "ses_CHILDSECRET",
        command: "echo topsecret",
        description: "dispatch desc secret",
        error: "boom",
      }),
      line(3, {
        type: "dispatch",
        sessionID: "ses_SUPERSECRET123",
        agent: "executor",
        description: "do the thing",
      }),
    ])
    const out = runEvidence(dir, ["--task", "ses_SUPERSECRET123", "--format", "json"]).stdout
    assert.ok(!out.includes("ses_SUPERSECRET123"), "parent session id absent")
    assert.ok(!out.includes("ses_CHILDSECRET"), "raw child id absent")
    assert.ok(!out.includes("topsecret"), "command text absent")
    assert.ok(!out.includes("do the thing"), "dispatch description absent")
    const doc = parseEvidence(out)
    assert.deepEqual(collectForbiddenKeys(doc), [], "no forbidden key at any depth")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: the journal head sha is stable and changes with the journal", () => {
  // docstring: the head sha is the audit handle — the same journal tail yields
  // the same sha, and a new row changes it, in the pinned 12-hex form.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-head"))
    const a = parseEvidence(runEvidence(dir, ["--task", "sp-head", "--format", "json"]).stdout)
    assert.match(a.journal.head ?? "", /^sha256:[0-9a-f]{12}$/)
    const b = parseEvidence(runEvidence(dir, ["--task", "sp-head", "--format", "json"]).stdout)
    assert.equal(b.journal.head, a.journal.head, "same tail, same head")
    seedJournal(dir, [line(9, { type: "dispatch", sessionID: "sp-head", agent: "executor" })])
    const c = parseEvidence(runEvidence(dir, ["--task", "sp-head", "--format", "json"]).stdout)
    assert.notEqual(c.journal.head, a.journal.head, "a new row changes the head")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: --validate accepts a legacy journal.files list and rejects a bad basename", () => {
  // docstring: the emitter no longer writes journal.files (the database
  // journal has no files to name), but committed artifacts that predate the
  // database carry the key, so the validator still shape-checks it when
  // present: a well-formed sink basename validates, and a name outside the
  // basename alphabet is rejected.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("ses_abc123"))
    const p = join(dir, "evidence.json")
    runEvidence(dir, ["--task", "ses_abc123", "--out", p])
    const emitted = JSON.parse(readFileSync(p, "utf8")) as EvidenceDoc
    assert.equal("files" in emitted.journal, false, "fresh emissions carry no files key")
    const legacy = JSON.parse(readFileSync(p, "utf8")) as EvidenceDoc & {
      journal: { files?: string[] }
    }
    legacy.journal.files = ["ses_abc123.jsonl"]
    writeFileSync(p, JSON.stringify(legacy))
    const res = runEvidence(dir, ["--validate", p])
    assert.equal(code(res), 0, `legacy basenames validate: ${res.stderr}`)
    const tampered = JSON.parse(readFileSync(p, "utf8")) as EvidenceDoc & {
      journal: { files?: string[] }
    }
    tampered.journal.files = ["bad name!.jsonl"]
    writeFileSync(p, JSON.stringify(tampered))
    const bad = runEvidence(dir, ["--validate", p])
    assert.equal(code(bad), 1)
    assert.match(bad.stderr, /bad basename/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a configured replay tail bounds the selection scan, not the task window", () => {
  // docstring: the replay tail bounds the global latest-selection scan; the
  // fold itself reads the task's whole session tree, so a small configured
  // tail neither clips the window nor changes the last-wins verdict.
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    const cfgPath = join(cfgDir, "turnstile.json")
    writeFileSync(cfgPath, JSON.stringify({ replayTailLines: 2 }))
    seedJournal(dir, [
      line(1, {
        type: "gate",
        sessionID: "sp-tail",
        result: "FAIL",
        marker: "GATE: FAIL tests=1 passed=0 failed=1",
      }),
      line(2, { type: "plan", sessionID: "sp-tail", result: "APPROVE", source: "session-prompt" }),
      line(3, {
        type: "gate",
        sessionID: "sp-tail",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
    ])
    const res = spawnSync(process.execPath, [evidenceScript, "--format", "json"], {
      env: {
        ...process.env,
        ...withoutEmitterIds(),
        TURNSTILE_HOME: dir,
        TURNSTILE_CONFIG: cfgPath,
      },
      encoding: "utf8",
    })
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.task, taskHandle("sp-tail"))
    assert.equal(obj.journal.lines, 3, "the task window is the session tree, not the tail")
    assert.equal(obj.tests.result, "PASS", "the fold is last-wins over the whole tree")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

test("evidence: malformed and hostile rows are skipped or degraded", () => {
  // docstring: hostile rows mint no task key and oversized markers degrade
  // to null, so a tampered journal cannot forge a summary; raw non-JSON
  // payloads are skipped fail-open.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, {
        type: "gate",
        sessionID: "sp-h",
        result: "PASS",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
      // A valid object with no sessionID is skipped before any fold.
      { ts: new Date(2).toISOString(), type: "gate", result: "PASS" },
      // An oversized marker degrades to null.
      line(3, {
        type: "gate",
        sessionID: "sp-h",
        result: "PASS",
        marker: "GATE: PASS " + "x".repeat(400),
      }),
    ])
    // Raw payloads that are not even JSON parse as nothing.
    seedRawPayloads(dir, "shared", ["{not json", "42"])
    const res = runEvidence(dir, ["--task", "sp-h", "--format", "json"])
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.task, taskHandle("sp-h"), "no phantom task minted")
    assert.equal(obj.tests.marker, null, "oversized marker degrades to null")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: --validate accepts an emitted artifact without changing it", () => {
  // docstring: a freshly emitted artifact passes the CI re-check and the
  // validate path writes nothing.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-v"))
    const p = join(dir, "evidence.json")
    assert.equal(code(runEvidence(dir, ["--task", "sp-v", "--out", p])), 0)
    const before = readFileSync(p, "utf8")
    const res = runEvidence(dir, ["--validate", p])
    assert.equal(code(res), 0)
    assert.equal(readFileSync(p, "utf8"), before, "validate writes nothing")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: --validate rejects a smuggled forbidden key at any depth", () => {
  // docstring: the sensitive set is rejected wherever it hides — top-level or
  // nested inside an array element — so a re-keyed leak still fails.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-fk"))
    const p = join(dir, "evidence.json")
    runEvidence(dir, ["--task", "sp-fk", "--out", p])
    for (const key of FORBIDDEN) {
      const tampered = { ...JSON.parse(readFileSync(p, "utf8")), [key]: "leak" }
      writeFileSync(p, JSON.stringify(tampered))
      const res = runEvidence(dir, ["--validate", p])
      assert.equal(code(res), 1, `${key} rejected`)
      assert.match(res.stderr, new RegExp(key), `${key} named`)
    }
    // One nested inside an array element (the legacy journal.files list).
    const nested = JSON.parse(readFileSync(p, "utf8")) as EvidenceDoc & {
      journal: { files?: unknown[] }
    }
    nested.journal.files = ["turnstile.jsonl", { error: "nested" }]
    writeFileSync(p, JSON.stringify(nested))
    const res = runEvidence(dir, ["--validate", p])
    assert.equal(code(res), 1)
    assert.match(res.stderr, /error/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: --validate distinguishes an unknown key from the marker rule", () => {
  // docstring: an unexplained top-level key is an unknown key, while a
  // non-canonical plan marker is the marker rule — the two must not be
  // conflated, since a marker under plan/tests is legitimate payload.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-uk"))
    const p = join(dir, "evidence.json")
    runEvidence(dir, ["--task", "sp-uk", "--out", p])
    const withUnknown = { ...JSON.parse(readFileSync(p, "utf8")), bogus: 1 }
    writeFileSync(p, JSON.stringify(withUnknown))
    const u = runEvidence(dir, ["--validate", p])
    assert.equal(code(u), 1)
    assert.match(u.stderr, /unknown key bogus/)

    const withMarker = JSON.parse(readFileSync(p, "utf8"))
    withMarker.bogus = undefined
    withMarker.plan.marker = "VERDICT: APPROVE crit=0 (hand-edited)"
    writeFileSync(p, JSON.stringify(withMarker))
    const m = runEvidence(dir, ["--validate", p])
    assert.equal(code(m), 1)
    assert.match(m.stderr, /plan\.marker/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: --validate rejects a path-shaped value in a permitted key", () => {
  // docstring: a sensitive value smuggled into a permitted key (such as
  // plan.source) fails that key's pattern, not a blanket rule.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-src"))
    const p = join(dir, "evidence.json")
    runEvidence(dir, ["--task", "sp-src", "--out", p])
    const tampered = JSON.parse(readFileSync(p, "utf8"))
    tampered.plan.source = "/Users/ed/repo"
    writeFileSync(p, JSON.stringify(tampered))
    const res = runEvidence(dir, ["--validate", p])
    assert.equal(code(res), 1)
    assert.match(res.stderr, /plan\.source/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: --validate accepts the subagent-synthetic plan provenance", () => {
  // docstring: the runtime journals `subagent-synthetic` as the plan source
  // when a plan verdict is captured from a subagent task result (src/ledger.ts),
  // so the emitter's provenance whitelist must accept it or every artifact
  // from a subagent-driven task fails --validate (emitter/validator drift).
  const dir = metricsDir()
  try {
    const entries = greenTask("sp-sub").map((e) =>
      e.type === "verdict" ? { ...e, source: "subagent-synthetic" } : e,
    )
    seedJournal(dir, entries)
    const p = join(dir, "evidence.json")
    runEvidence(dir, ["--task", "sp-sub", "--out", p])
    const res = runEvidence(dir, ["--validate", p])
    assert.equal(code(res), 0, `subagent-synthetic validates: ${res.stderr}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: --validate rejects a bad task handle, head sha, and green mismatch", () => {
  // docstring: each of the pinned invariants has its own rule, so a bad
  // handle, a bad head sha, and a green that contradicts its fields each
  // fail under their own name.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-rj"))
    const p = join(dir, "evidence.json")
    runEvidence(dir, ["--task", "sp-rj", "--out", p])

    const badTask = JSON.parse(readFileSync(p, "utf8"))
    badTask.task = "t-zzzznot-hex"
    writeFileSync(p, JSON.stringify(badTask))
    const t = runEvidence(dir, ["--validate", p])
    assert.equal(code(t), 1)
    assert.match(t.stderr, /task/)

    const badHead = JSON.parse(readFileSync(p, "utf8"))
    badHead.journal.head = "sha256:xyz"
    writeFileSync(p, JSON.stringify(badHead))
    const h = runEvidence(dir, ["--validate", p])
    assert.equal(code(h), 1)
    assert.match(h.stderr, /journal\.head/)

    const badGreen = JSON.parse(readFileSync(p, "utf8"))
    badGreen.plan.verdict = "BLOCK" // green=true no longer matches the rule
    writeFileSync(p, JSON.stringify(badGreen))
    const g = runEvidence(dir, ["--validate", p])
    assert.equal(code(g), 1)
    assert.match(g.stderr, /green/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: an unknown flag exits 2 and --help exits 0 with usage", () => {
  // docstring: input errors exit 2 with the usage text; help is a clean exit.
  const dir = metricsDir()
  try {
    const bad = runEvidence(dir, ["--bogus"])
    assert.equal(code(bad), 2)
    assert.match(bad.stderr, /unknown argument/i)
    const help = runEvidence(dir, ["--help"])
    assert.equal(code(help), 0)
    assert.match(help.stdout, /Usage: opencode-turnstile evidence/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: the evidence subcommand is routed from the CLI router", () => {
  // docstring: bin/cli.mjs routes `evidence` onto scripts/evidence.mjs, so a
  // router spawn against an empty temp dir behaves like the script directly.
  const dir = metricsDir()
  try {
    const cli = spawnSync(
      process.execPath,
      [join(repoRoot, "bin", "cli.mjs"), "evidence", "--format", "json"],
      {
        env: {
          // Both emitter variables are deleted, not emptied: the emitter
          // resolution reads `CLAUDE_CODE_SESSION_ID` too, so an
          // empty `OPENCODE_SESSION_ID` leaves a well-shaped inherited CC
          // id in place and the emitter-scoped path shadows the empty-dir
          // noJournal behavior this router test asserts on.
          ...process.env,
          ...withoutEmitterIds(),
          TURNSTILE_HOME: dir,
        },
        encoding: "utf8",
      },
    )
    assert.equal(code(cli), 0)
    const obj = parseEvidence(cli.stdout)
    assert.equal(obj.noJournal, true)
    assert.equal(obj.schema, "turnstile-evidence/v1")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a hostile journaled mode/verified degrades to null, not leaked", () => {
  // docstring: a journaled `verified`/`mode` survives only in its whitelisted
  // shape (a boolean / a gate-evidence mode); a path-shaped mode and a string
  // verified degrade to null just as a free-text marker does, so a hostile
  // journal value cannot leak into the artifact.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "plan", sessionID: "sp-leak", result: "APPROVE", source: "session-prompt" }),
      line(2, {
        type: "gate",
        sessionID: "sp-leak",
        result: "PASS",
        verified: "yes",
        mode: "/Users/ed/secret-repo",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
    ])
    const out = runEvidence(dir, ["--task", "sp-leak", "--format", "json"]).stdout
    const obj = parseEvidence(out)
    assert.equal(obj.tests.verified, null, "string verified degrades to null")
    assert.equal(obj.tests.mode, null, "path-shaped mode degrades to null")
    assert.equal(obj.tests.result, "PASS", "the gate result is preserved")
    assert.ok(!out.includes("secret-repo"), "the hostile mode value is not leaked")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: the emitted hostile-field document passes its own --validate", () => {
  // docstring: once the fold degrades the hostile mode/verified to null, the
  // emitted document is self-consistent — it passes the same --validate gate a
  // CI job runs on a committed artifact.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "plan", sessionID: "sp-rt", result: "APPROVE", source: "session-prompt" }),
      line(2, {
        type: "gate",
        sessionID: "sp-rt",
        result: "PASS",
        verified: "yes",
        mode: "/Users/ed/secret-repo",
        marker: "GATE: PASS tests=1 passed=1 failed=0",
      }),
    ])
    const p = join(dir, "evidence.json")
    assert.equal(code(runEvidence(dir, ["--task", "sp-rt", "--out", p])), 0)
    const res = runEvidence(dir, ["--validate", p])
    assert.equal(code(res), 0, "the self-consistent hostile-field doc validates")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a null plan/tests/review reports a named rule and does not crash", () => {
  // docstring: a task document whose section is null is rejected with a named
  // shape rule, not an uncaught TypeError from the green rule or the sibling
  // render — the recompute and re-render both decline a non-object section.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-null"))
    const p = join(dir, "evidence.json")
    runEvidence(dir, ["--task", "sp-null", "--out", p])
    const original = readFileSync(p, "utf8")
    for (const section of ["plan", "tests", "review"]) {
      const tampered = JSON.parse(original)
      tampered[section] = null
      writeFileSync(p, JSON.stringify(tampered))
      const res = runEvidence(dir, ["--validate", p])
      assert.equal(code(res), 1, `${section}: null → invalid`)
      assert.match(
        res.stderr,
        new RegExp(`${section}: must be a plain object`),
        `${section}: named`,
      )
      assert.ok(!res.stderr.includes("TypeError"), `${section}: no uncaught TypeError`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a forged green with null sections is rejected", () => {
  // docstring: green:true while every section is null cannot pass the
  // validator — the null sections are each named by the shape rule, so a
  // forged badge fails the re-check rather than the green rule crashing.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-forged"))
    const p = join(dir, "evidence.json")
    runEvidence(dir, ["--task", "sp-forged", "--out", p])
    const forged = JSON.parse(readFileSync(p, "utf8"))
    forged.green = true
    forged.plan = null
    forged.tests = null
    forged.review = null
    writeFileSync(p, JSON.stringify(forged))
    const res = runEvidence(dir, ["--validate", p])
    assert.equal(code(res), 1, "a forged green with null sections is rejected")
    assert.match(res.stderr, /plan: must be a plain object/)
    assert.ok(!res.stderr.includes("TypeError"), "no uncaught TypeError")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: an array-typed plan section is a named violation, not accepted", () => {
  // docstring: an array where a plain-object section belongs is not a section;
  // the validator names it instead of reading it, so a re-typed section cannot
  // be smuggled past the green rule.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-arr"))
    const p = join(dir, "evidence.json")
    runEvidence(dir, ["--task", "sp-arr", "--out", p])
    const tampered = JSON.parse(readFileSync(p, "utf8"))
    tampered.plan = [{ note: "x" }, "y"]
    writeFileSync(p, JSON.stringify(tampered))
    const res = runEvidence(dir, ["--validate", p])
    assert.equal(code(res), 1, "an array-typed plan is rejected")
    assert.match(res.stderr, /plan: must be a plain object/)
    assert.ok(!res.stderr.includes("TypeError"), "no uncaught TypeError")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** The one-way task handle for a session ID (the pinned t-<8 hex> form). */
function taskHandle(sessionID: string): string {
  // Reimplemented here so the test does not import the script; the handle is
  // sha256(sessionID) truncated to 8 hex chars, prefixed "t-".
  return "t-" + crypto.createHash("sha256").update(sessionID).digest("hex").slice(0, 8)
}

/**
 * Reads one task family's rows back from the journal database, oldest-first.
 * The emit row and the task's rows share the family key (the session ID), so
 * a `sessions/<sid>.jsonl` selection (the pre-database read shape) maps to
 * that family.
 * @param dir The metrics directory.
 * @param sid The task's parent session ID (the family key).
 * @returns The parsed rows, append order.
 */
function familyRows(dir: string, sid: string): Entry[] {
  return journalEntries(dir, `sessions/${sid}.jsonl`)
}

/** Counts the `event:"emit"` rows in a parsed journal read. */
function emitRows(rows: Entry[]): Entry[] {
  return rows.filter((r) => r.type === "evidence" && r.event === "emit")
}

test('evidence: an --out emit journals one event:"emit" row for the task', () => {
  // docstring: an artifact write is the durable emit, so exactly one emit row
  // naming the task's session is appended to the task's family.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-emit"))
    runEvidence(dir, ["--task", "sp-emit", "--out", join(dir, "e.json")])
    const emit = emitRows(familyRows(dir, "sp-emit"))
    assert.equal(emit.length, 1)
    assert.equal(emit[0]!.sessionID, "sp-emit")
    assert.match(emit[0]!.ts, /^\d{4}-\d{2}-\d{2}T/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a stdout emit and a --validate journal nothing", () => {
  // docstring: stdout output is a read and --validate writes nothing, so
  // neither may append an emit row — only the artifact write journals.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-ro"))
    runEvidence(dir, ["--task", "sp-ro", "--format", "json"])
    const p = join(dir, "e.json")
    runEvidence(dir, ["--task", "sp-ro", "--out", p])
    const before = journalEntries(dir).length
    runEvidence(dir, ["--validate", p])
    const rows = journalEntries(dir)
    assert.equal(emitRows(rows).length, 1, "only the --out emit row exists")
    assert.equal(rows.length, before, "--validate appended nothing")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: each task's emit row lands in that task's own family", () => {
  // docstring: the emit row routes to the session-keyed family the task's
  // rows live in, so two tasks' emits never share a family.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-shared"))
    seedJournal(dir, greenTask("sp-sink"))
    runEvidence(dir, ["--task", "sp-sink", "--out", join(dir, "a.json")])
    runEvidence(dir, ["--task", "sp-shared", "--out", join(dir, "b.json")])
    assert.equal(emitRows(familyRows(dir, "sp-sink")).length, 1)
    assert.equal(emitRows(familyRows(dir, "sp-shared")).length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: an --out emit records one content-addressed evidence bundle row", () => {
  // docstring: the artifact write is the record: the emitted document lands
  // in the evidence table under the task rows' harness, addressed by the
  // truncated sha256 of the canonical document (the migration's convention,
  // recomputed here through src/journal/chain.ts), with the write time
  // stamped and no git lifecycle recorded.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-bundle"))
    const out = join(dir, "e.json")
    runEvidence(dir, ["--task", "sp-bundle", "--out", out])
    const doc = JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>
    const opened = openDatabase(join(dir, "turnstile.db"))
    try {
      const bundles = opened.store.evidenceBundles({ sessionID: "sp-bundle" })
      assert.equal(bundles.length, 1)
      assert.equal(bundles[0]!.harness, "opencode")
      assert.equal(bundles[0]!.bundleID, sha256Hex16(canonicalJson(doc)))
      assert.equal(bundles[0]!.doc, canonicalJson(doc))
      assert.match(bundles[0]!.recordedAt ?? "", /^\d{4}-\d{2}-\d{2}T/)
      assert.equal(bundles[0]!.createdAt, doc.generatedAt)
    } finally {
      closeDatabase(opened)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a stdout emit, a --validate, and a degraded emit record no bundle rows", () => {
  // docstring: the bundle row records a published artifact, so only the
  // --out write records one: stdout output, a re-check, and a degraded
  // document (which prints instead of overwriting) all leave the table
  // untouched.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-nobundle"))
    runEvidence(dir, ["--task", "sp-nobundle", "--format", "json"])
    const opened = openDatabase(join(dir, "turnstile.db"))
    try {
      assert.equal(opened.store.evidenceBundles().length, 0, "stdout records nothing")
    } finally {
      closeDatabase(opened)
    }
    const out = join(dir, "e.json")
    runEvidence(dir, ["--task", "sp-nobundle", "--out", out])
    runEvidence(dir, ["--validate", out])
    const after = openDatabase(join(dir, "turnstile.db"))
    try {
      assert.equal(after.store.evidenceBundles().length, 1, "only the --out emit records")
    } finally {
      closeDatabase(after)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  // A degraded emit with --out (no valid session id in the tail) prints the
  // noTask document instead of writing the artifact: no bundle row either.
  const degraded = metricsDir()
  try {
    seedJournal(degraded, [
      line(1, { type: "gate", sessionID: "not a session id", result: "PASS" }),
    ])
    runEvidence(degraded, ["--out", join(degraded, "e.json")])
    assert.ok(!existsSync(join(degraded, "e.json")), "a degraded emit writes no artifact")
    const opened = openDatabase(join(degraded, "turnstile.db"))
    try {
      assert.equal(opened.store.evidenceBundles().length, 0)
    } finally {
      closeDatabase(opened)
    }
  } finally {
    rmSync(degraded, { recursive: true, force: true })
  }
})

test("evidence: task documents carry emittedAt; degraded docs carry an empty one", () => {
  // docstring: the emitted artifact's emittedAt equals the emit row's ts, and
  // a noTask degraded document carries the empty-string form.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-at"))
    const p = join(dir, "e.json")
    runEvidence(dir, ["--task", "sp-at", "--out", p])
    const doc = JSON.parse(readFileSync(p, "utf8")) as EvidenceDoc
    assert.match(doc.emittedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/)
    const row = emitRows(familyRows(dir, "sp-at"))[0]!
    assert.equal(doc.emittedAt, row.ts, "emittedAt equals the emit row's ts")
    // A noTask document: journal rows exist but none carries a valid session
    // ID, so the latest selector degrades to noTask (an explicit unknown id
    // would be an input error, exit 2).
    const degraded = metricsDir()
    try {
      seedRawPayloads(degraded, "shared", [
        JSON.stringify({ ts: new Date(1).toISOString(), type: "gate", result: "PASS" }),
      ])
      const empty = parseEvidence(runEvidence(degraded, ["--format", "json"]).stdout)
      assert.equal(empty.noTask, true)
      assert.equal(empty.emittedAt, "")
    } finally {
      rmSync(degraded, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a legacy artifact without emittedAt validates; a malformed one does not", () => {
  // docstring: the emittedAt rule is conditional on the key's presence, so a
  // pre-change artifact stays valid, while a present-but-malformed value is
  // named by the validator.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-legacy"))
    const p = join(dir, "e.json")
    runEvidence(dir, ["--task", "sp-legacy", "--out", p])
    const legacy: Record<string, unknown> = JSON.parse(readFileSync(p, "utf8"))
    delete legacy.emittedAt
    writeFileSync(p, JSON.stringify(legacy))
    assert.equal(code(runEvidence(dir, ["--validate", p])), 0, "absent emittedAt is valid")
    const bad = JSON.parse(readFileSync(p, "utf8")) as EvidenceDoc
    bad.emittedAt = "not-a-ts"
    writeFileSync(p, JSON.stringify(bad))
    const res = runEvidence(dir, ["--validate", p])
    assert.equal(code(res), 1)
    assert.match(res.stderr, /emittedAt: bad timestamp/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: emit rows never count into exitZeroRuns", () => {
  // docstring: an emit row carries no exit field, so the exit-0 run count
  // reflects only real exit-0 evidence rows, never artifact writes.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      ...greenTask("sp-ez"),
      line(7, { type: "evidence", sessionID: "sp-ez", exit: 0 }),
    ])
    const p = join(dir, "e.json")
    runEvidence(dir, ["--task", "sp-ez", "--out", p])
    const doc = JSON.parse(readFileSync(p, "utf8")) as EvidenceDoc
    assert.equal(doc.tests.exitZeroRuns, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: repeated emits are last-wins and advance the journal head", () => {
  // docstring: two artifact writes append two emit rows; the second (newer)
  // row's ts wins the fold and the reported head is the post-append tail.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-2x"))
    const p = join(dir, "e.json")
    runEvidence(dir, ["--task", "sp-2x", "--out", p])
    const first = JSON.parse(readFileSync(p, "utf8")) as EvidenceDoc
    runEvidence(dir, ["--task", "sp-2x", "--out", p])
    const second = JSON.parse(readFileSync(p, "utf8")) as EvidenceDoc
    const rows = emitRows(familyRows(dir, "sp-2x"))
    assert.equal(rows.length, 2)
    assert.equal(second.emittedAt, rows[1]!.ts, "the newer emit row wins")
    assert.notEqual(second.emittedAt, first.emittedAt)
    assert.notEqual(second.journal.head, first.journal.head, "the head advanced")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: the chained emit row leaves the journal verifiable", () => {
  // docstring: the emit row is appended through the same chain writer as the
  // task's rows, so the hash chain fold still reports ok over the seeded rows
  // plus the emit row, and the row is visible in the audit trail.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("ses1"))
    const p = join(dir, "e.json")
    const res = runEvidence(dir, ["--task", "ses1", "--out", p])
    assert.equal(code(res), 0, `stderr: ${res.stderr}`)
    const rows = familyRows(dir, "ses1")
    assert.equal(rows.length, greenTask("ses1").length + 1, "the emit row was appended")
    // The chain-verify spawn path (prov --verify, the pattern from
    // tests/prov-verify-cli.test.ts): the chain folds ok over the seeded
    // rows plus the chained emit row: the emit row did not fork the chain.
    const v = spawnSync(process.execPath, [join(repoRoot, "scripts", "prov.mjs"), "--verify"], {
      env: {
        ...process.env,
        ...withoutEmitterIds(),
        TURNSTILE_HOME: dir,
      },
      encoding: "utf8",
    })
    assert.equal(code(v), 0, v.stdout)
    assert.match(
      v.stdout,
      new RegExp(`chain ok \\(${rows.length} rows, 0 epochs\\)`),
      "the chain still verifies",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: an explicit task scopes the window to its session tree", () => {
  // docstring: the task window reads only the task's session tree, so another
  // session's rows (even newer ones dominating the global tail) neither enter
  // the fold nor the reported window.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-a"))
    seedJournal(dir, [
      ...greenTask("sp-b"),
      line(100, { type: "dispatch", sessionID: "sp-b", agent: "executor" }),
    ])
    const obj = parseEvidence(runEvidence(dir, ["--task", "sp-a", "--format", "json"]).stdout)
    assert.equal(obj.green, true, "the fold is sp-a's green task")
    assert.equal(obj.dispatches, 1)
    assert.equal("files" in obj.journal, false, "no file list is reported")
    assert.equal(obj.journal.lines, greenTask("sp-a").length, "the scoped count, not the global")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a quiet session's rows are not evicted by a hot shared tail", () => {
  // docstring: the task window reads the session's whole tree, so a session
  // whose rows would sit outside a small configured tail still emits a full
  // task.
  const dir = metricsDir()
  const cfgDir = metricsDir()
  try {
    const cfgPath = join(cfgDir, "turnstile.json")
    writeFileSync(cfgPath, JSON.stringify({ replayTailLines: 2 }))
    seedJournal(dir, greenTask("sp-quiet"))
    seedJournal(dir, [
      line(10, { type: "dispatch", sessionID: "sp-hot", agent: "x" }),
      line(11, { type: "dispatch", sessionID: "sp-hot", agent: "x" }),
      line(12, { type: "dispatch", sessionID: "sp-hot", agent: "x" }),
    ])
    const res = spawnSync(
      process.execPath,
      [evidenceScript, "--task", "sp-quiet", "--format", "json"],
      {
        env: {
          ...process.env,
          ...withoutEmitterIds(),
          TURNSTILE_HOME: dir,
          TURNSTILE_CONFIG: cfgPath,
        },
        encoding: "utf8",
      },
    )
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.green, true, "the quiet session's full task is folded")
    assert.equal(obj.journal.lines, greenTask("sp-quiet").length, "the scoped window")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cfgDir, { recursive: true, force: true })
  }
})

test("evidence: child-edge rows pull child sessions into the session tree", () => {
  // docstring: a child session named by a `child-edge` row is read with the
  // parent's rows, so its rows count into the reported journal window, while
  // the fold itself stays parent-keyed.
  const dir = metricsDir()
  try {
    const parentRows = greenTask("sp-parent")
    const childRows = [
      line(7, { type: "marker-retry", sessionID: "sp-child", agent: "executor" }),
      line(8, { type: "marker-retry", sessionID: "sp-child", agent: "executor" }),
    ]
    seedJournal(dir, parentRows)
    seedJournal(dir, childRows)
    seedJournal(dir, [line(9, { type: "child-edge", sessionID: "sp-child", parent: "sp-parent" })])
    const obj = parseEvidence(runEvidence(dir, ["--task", "sp-parent", "--format", "json"]).stdout)
    assert.equal("files" in obj.journal, false, "no file list is reported")
    assert.equal(obj.journal.lines, parentRows.length + childRows.length + 1)
    assert.equal(obj.dispatches, 1, "the fold counts only parent-keyed rows")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: --task latest resolves a child-keyed last line to the parent session", () => {
  // docstring: the newest global line can be child-keyed (a `child-edge`
  // row), but the fold rows (gate/verdict/plan) are parent-keyed — so the
  // latest selection resolves the child to its parent and the window reads
  // the parent's tree. Without the resolution the artifact is hollow: a task
  // handle for the child with `plan.at: ""` and no tests result, which fails
  // `--validate` (the issue-368 CI regression).
  const dir = metricsDir()
  try {
    const rows = greenTask("sp-par")
    seedJournal(dir, [
      ...rows,
      line(10, { type: "child-edge", sessionID: "sp-chi", parent: "sp-par" }),
    ])
    const res = runEvidence(dir, ["--format", "json"])
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.task, taskHandle("sp-par"), "the parent session is the task")
    assert.match(obj.plan.at, /^\d{4}-\d{2}-\d{2}T/, "plan.at carries the parent's verdict ts")
    assert.equal(obj.tests.result, "PASS", "the parent's gate row is folded")
    assert.equal(obj.green, true, "the artifact is not hollow")
    // The emitted artifact must pass --validate (the committed-artifact CI step).
    const out = join(dir, "evidence.json")
    const wres = runEvidence(dir, ["--task", "latest", "--out", out])
    assert.equal(code(wres), 0, `stderr: ${wres.stderr}`)
    const vres = runEvidence(dir, ["--validate", out])
    assert.equal(code(vres), 0, `validate stderr: ${vres.stderr}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('evidence: a task with no plan approval emits plan.at "" and still validates', () => {
  // docstring: a task that never recorded a plan verdict or a reviewer
  // verdict folds to `plan.at: ""` (nothing to timestamp). The validator
  // must accept the empty value the same way it accepts an empty
  // `tests.at`: absent evidence degrades the document, it does not
  // invalidate what the emitter just wrote (the committed-artifact CI step
  // runs --validate).
  const dir = metricsDir()
  try {
    const rows = greenTask("np-par").filter((e) => e.type !== "plan" && e.type !== "verdict")
    seedJournal(dir, rows)
    const out = join(dir, "evidence.json")
    const wres = runEvidence(dir, ["--task", "latest", "--out", out])
    assert.equal(code(wres), 0, `stderr: ${wres.stderr}`)
    const obj = JSON.parse(readFileSync(out, "utf8")) as EvidenceDoc
    assert.equal(obj.plan.at, "", "no plan approval means no plan timestamp")
    assert.equal(obj.plan.verdict, null, "no plan approval means no verdict")
    const vres = runEvidence(dir, ["--validate", out])
    assert.equal(code(vres), 0, `validate stderr: ${vres.stderr}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: an explicit task with rows only in another session exits 2", () => {
  // docstring: an explicit id whose session tree holds no rows anywhere is an
  // input error, so it exits 2 loudly.
  const dir = metricsDir()
  try {
    seedJournal(dir, [line(1, { type: "dispatch", sessionID: "sp-b", agent: "x" })])
    const res = runEvidence(dir, ["--task", "sp-missing", "--format", "json"])
    assert.equal(code(res), 2)
    assert.match(res.stderr, /unknown task/i)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: --out mirrors the artifact beside the session sink", () => {
  // docstring: a task artifact written with --out is mirrored to
  // sessions/<sid>/evidence.json with the same bytes; a degraded document
  // mirrors nothing.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-mir"))
    const p = join(dir, "e.json")
    const res = runEvidence(dir, ["--task", "sp-mir", "--out", p])
    assert.equal(code(res), 0, `stderr: ${res.stderr}`)
    const mirror = join(dir, "opencode", "sessions", "sp-mir", "evidence.json")
    assert.equal(readFileSync(mirror, "utf8"), readFileSync(p, "utf8"), "same bytes")
    // A degraded (noTask) document mirrors nothing.
    const p2 = join(dir, "e2.json")
    runEvidence(dir, ["--task", "latest", "--out", p2])
    assert.equal(code(res), 0)
    assert.equal(
      existsSync(join(dir, "opencode", "sessions", "latest")),
      false,
      "no mirror for noTask",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a failed mirror write degrades to a stderr note with exit 0", () => {
  // docstring: the mirror is best-effort — an unwritable sessions path writes
  // one stderr note and the artifact is still emitted successfully.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-mir2"))
    // A file where the mirror directory must be created blocks mkdir.
    mkdirSync(join(dir, "opencode", "sessions"), { recursive: true })
    writeFileSync(join(dir, "opencode", "sessions", "sp-mir2"), "not a dir")
    const p = join(dir, "e.json")
    const res = runEvidence(dir, ["--task", "sp-mir2", "--out", p])
    assert.equal(code(res), 0, "the exit code is unaffected")
    assert.match(res.stderr, /could not mirror the artifact/)
    assert.ok(existsSync(p), "the artifact itself was still written")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: generatedAt is the emit wall-clock, not the epoch", () => {
  // docstring: the task document's generatedAt records when the artifact was
  // emitted, so it parses as ISO-8601 and sits within a minute of the run.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("sp-gen"))
    const doc = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    const at = Date.parse(doc.generatedAt)
    assert.ok(!Number.isNaN(at), "generatedAt parses as ISO-8601")
    assert.ok(Math.abs(Date.now() - at) < 60_000, "within a minute of the run")
    assert.notEqual(doc.generatedAt, "1970-01-01T00:00:00.000Z")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: the noJournal document also carries a real generatedAt", () => {
  // docstring: even the degraded noJournal document stamps the wall-clock
  // emit time, so the same parse and recency guarantees hold without a task.
  const dir = metricsDir()
  try {
    const res = runEvidence(dir, ["--format", "json"])
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.noJournal, true)
    const at = Date.parse(obj.generatedAt)
    assert.ok(!Number.isNaN(at), "generatedAt parses as ISO-8601")
    assert.ok(Math.abs(Date.now() - at) < 60_000, "within a minute of the run")
    assert.notEqual(obj.generatedAt, "1970-01-01T00:00:00.000Z")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** Builds a stamped Claude Code row (the adapter's state cycle stamps these). */
function ccRow(ts: number, entry: Entry): Entry {
  return { ts: new Date(ts).toISOString(), sessionID: "cc-1", ...entry }
}

/** Builds a green two-gate Claude Code task's rows (plan + credit + ensemble). */
function ccGreenTask(sid: string): Entry[] {
  return [
    ccRow(1, { type: "plan", sessionID: sid, result: "APPROVE", source: "session-prompt" }),
    ccRow(2, {
      type: "verdict",
      sessionID: sid,
      marker: "VERDICT: APPROVE crit=0 high=0 med=0 low=0",
      source: "task-result",
    }),
    ccRow(3, { type: "ensemble", sessionID: sid, agent: "reviewer", count: 1 }),
    ccRow(4, { type: "ensemble", sessionID: sid, agent: "reviewer", count: 2 }),
    ccRow(5, {
      type: "gate-credit",
      sessionID: sid,
      marker: "GATE: PASS tests=0 passed=0 failed=0",
    }),
  ]
}

test("evidence: a Claude Code task folds green from its family under the CC harness", () => {
  // docstring: the CC adapter's rows are journaled under the claude-code
  // harness key; the fold reads the two-gate profile (plan approval + gate
  // credit + ensemble) and reports green with no test verification claimed.
  const dir = metricsDir()
  try {
    seedJournalHarness(dir, ccGreenTask("cc-1"), "claude-code")
    const doc = parseEvidence(runEvidence(dir, ["--task", "cc-1", "--format", "json"]).stdout)
    assert.equal(doc.green, true)
    assert.equal(doc.tests.exitZeroRuns, 0)
    assert.equal(doc.tests.verified, null)
    assert.equal("files" in doc.journal, false, "no file list is reported")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a claude-code-harness evidence row counts into exitZeroRuns", () => {
  // docstring: the CC adapter's Bash-run arm journals the OpenCode-shaped
  // evidence row under the claude-code harness, so the global-tail fold
  // counts a CC exit-0 run exactly like an OpenCode one.
  const dir = metricsDir()
  try {
    seedJournalHarness(
      dir,
      [ccRow(1, { type: "evidence", sessionID: "cc-e", event: "observed", exit: 0 })],
      "claude-code",
    )
    const obj = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(obj.tests.exitZeroRuns, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a gate-credit row with a hostile marker folds PASS with no marker", () => {
  // docstring: the credit row is only recorded with the canonical marker, so
  // a non-matching marker still sets the PASS but degrades the marker to null
  // (the published artifact never carries free text).
  const dir = metricsDir()
  try {
    seedJournalHarness(
      dir,
      [
        ccRow(1, { type: "plan", sessionID: "cc-h", result: "APPROVE", source: "session-prompt" }),
        ccRow(2, { type: "ensemble", sessionID: "cc-h", agent: "reviewer", count: 1 }),
        ccRow(3, { type: "gate-credit", sessionID: "cc-h", marker: "GATE: PASS free text" }),
      ],
      "claude-code",
    )
    const doc = parseEvidence(runEvidence(dir, ["--task", "cc-h", "--format", "json"]).stdout)
    assert.equal(doc.tests.result, "PASS")
    assert.equal(doc.tests.marker, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a decorated gate-credit marker folds to the canonical line", () => {
  // docstring: legacy rows journal the raw GATE_RE match, decoration
  // included, while current rows journal the canonical line already; the
  // credit fold canonicalizes either way, so a backtick-decorated GATE: PASS
  // folds with its canonical marker and a timestamp instead of degrading
  // to null.
  const dir = metricsDir()
  try {
    seedJournalHarness(
      dir,
      [
        ccRow(1, { type: "plan", sessionID: "cc-d", result: "APPROVE", source: "session-prompt" }),
        ccRow(2, {
          type: "gate-credit",
          sessionID: "cc-d",
          marker: "`GATE: PASS tests=4 passed=4 failed=0",
        }),
      ],
      "claude-code",
    )
    const doc = parseEvidence(runEvidence(dir, ["--task", "cc-d", "--format", "json"]).stdout)
    assert.equal(doc.tests.marker, "GATE: PASS tests=4 passed=4 failed=0")
    assert.notEqual(doc.tests.at, "")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a decorated gate marker folds to the canonical line", () => {
  // docstring: the OpenCode gate arm journals the raw marker match too, so
  // the gate fold canonicalizes it as well; a heading-decorated GATE: PASS
  // folds with its canonical marker and timestamp.
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "plan", sessionID: "sp-d", result: "APPROVE", source: "session-prompt" }),
      line(2, {
        type: "gate",
        sessionID: "sp-d",
        result: "PASS",
        verified: true,
        mode: "enforce",
        marker: "# GATE: PASS tests=1 passed=1 failed=0",
      }),
    ])
    const doc = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(doc.tests.marker, "GATE: PASS tests=1 passed=1 failed=0")
    assert.notEqual(doc.tests.at, "")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a decorated verdict marker folds to the canonical plan marker", () => {
  // docstring: the verdict and plan arms canonicalize the journaled marker
  // the same way, so a decorated VERDICT: APPROVE match feeds plan.marker as
  // its canonical line.
  const dir = metricsDir()
  try {
    seedJournalHarness(
      dir,
      [
        ccRow(1, { type: "plan", sessionID: "cc-v", result: "APPROVE", source: "session-prompt" }),
        ccRow(2, {
          type: "verdict",
          sessionID: "cc-v",
          marker: "* VERDICT: APPROVE crit=0 high=0 med=0 low=0",
          source: "task-result",
        }),
      ],
      "claude-code",
    )
    const doc = parseEvidence(runEvidence(dir, ["--task", "cc-v", "--format", "json"]).stdout)
    assert.equal(doc.plan.marker, "VERDICT: APPROVE crit=0 high=0 med=0 low=0")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a decorated plan marker folds to the canonical plan marker", () => {
  // docstring: with no verdict row the fold falls back to the plan row's own
  // marker, so a decorated VERDICT: APPROVE on the plan row feeds plan.marker
  // as its canonical line through that fallback.
  const dir = metricsDir()
  try {
    seedJournalHarness(
      dir,
      [
        ccRow(1, {
          type: "plan",
          sessionID: "cc-p",
          result: "APPROVE",
          source: "session-prompt",
          marker: "> VERDICT: APPROVE crit=0 high=0 med=0 low=0",
        }),
      ],
      "claude-code",
    )
    const doc = parseEvidence(runEvidence(dir, ["--task", "cc-p", "--format", "json"]).stdout)
    assert.equal(doc.plan.verdict, "APPROVE")
    assert.equal(doc.plan.marker, "VERDICT: APPROVE crit=0 high=0 med=0 low=0")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a canonical gate-credit row wins over an earlier decorated one", () => {
  // docstring: the fold is last-wins, so a canonical credit row following a
  // decorated one replaces the earlier row's marker and timestamp with its
  // own canonical line.
  const dir = metricsDir()
  try {
    seedJournalHarness(
      dir,
      [
        ccRow(1, { type: "plan", sessionID: "cc-l", result: "APPROVE", source: "session-prompt" }),
        ccRow(2, {
          type: "gate-credit",
          sessionID: "cc-l",
          marker: "`GATE: PASS tests=1 passed=1 failed=0",
        }),
        ccRow(3, {
          type: "gate-credit",
          sessionID: "cc-l",
          marker: "GATE: PASS tests=4 passed=4 failed=0",
        }),
      ],
      "claude-code",
    )
    const doc = parseEvidence(runEvidence(dir, ["--task", "cc-l", "--format", "json"]).stdout)
    assert.equal(doc.tests.marker, "GATE: PASS tests=4 passed=4 failed=0")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a decoration-only hostile marker leaves the marker and timestamp unset", () => {
  // docstring: a marker that is nothing but decoration canonicalizes to the
  // empty string, so neither the marker nor its timestamp is stamped (the
  // artifact carries no trace of the hostile row).
  const dir = metricsDir()
  try {
    seedJournal(dir, [
      line(1, { type: "plan", sessionID: "sp-b", result: "APPROVE", source: "session-prompt" }),
      line(2, { type: "gate", sessionID: "sp-b", result: "PASS", marker: "`" }),
    ])
    const doc = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(doc.tests.marker, null)
    assert.equal(doc.tests.at, "")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: the decoration strip cannot rescue free text", () => {
  // docstring: canonicalization strips only the tolerated decoration prefix,
  // so a free-text marker wearing a decoration still degrades to null (the
  // artifact's canonical-only contract is unchanged).
  const dir = metricsDir()
  try {
    seedJournalHarness(
      dir,
      [
        ccRow(1, { type: "plan", sessionID: "cc-f", result: "APPROVE", source: "session-prompt" }),
        ccRow(2, { type: "gate-credit", sessionID: "cc-f", marker: "` GATE: PASS trust me" }),
      ],
      "claude-code",
    )
    const doc = parseEvidence(runEvidence(dir, ["--task", "cc-f", "--format", "json"]).stdout)
    assert.equal(doc.tests.result, "PASS")
    assert.equal(doc.tests.marker, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: the decoration strip matches the marker regexes' prefix class", () => {
  // docstring: scripts/evidence.mjs writes its decoration class literally (it
  // cannot import the markers boundary without running its CLI main), so the
  // parity pin extracts the strip literal from the source the way
  // scripts/check-markers.mjs extracts the marker regexes and asserts it
  // strips exactly what GATE_RE and VERDICT_RE tolerate.
  const src = readFileSync(evidenceScript, "utf8")
  const m = src.match(/const DECORATION_PREFIX_RE = \/(.+?)\/([a-z]*)/)
  const body = m?.[1]
  const flags = m?.[2]
  assert.ok(
    body !== undefined && flags !== undefined,
    "DECORATION_PREFIX_RE found in scripts/evidence.mjs",
  )
  const strip = new RegExp(body, flags)
  // The marker regexes carry the g flag, and RegExp.test is stateful with
  // /g, so the pin tests against g-free copies (the same strip
  // check-markers.mjs applies).
  const gateRe = new RegExp(GATE_RE.source, GATE_RE.flags.replace(/g/g, ""))
  const verdictRe = new RegExp(VERDICT_RE.source, VERDICT_RE.flags.replace(/g/g, ""))
  for (const deco of ["`", "# ", "**", "  ", "> "]) {
    const gateLine = `${deco}GATE: PASS tests=1 passed=1 failed=0`
    assert.match(gateLine, gateRe)
    assert.match(gateLine.replace(strip, ""), /^GATE: PASS tests=\d+ passed=\d+ failed=\d+$/)
    const verdictLine = `${deco}VERDICT: APPROVE crit=0 high=0 med=0 low=0`
    assert.match(verdictLine, verdictRe)
    assert.match(
      verdictLine.replace(strip, ""),
      /^VERDICT: APPROVE crit=\d+ high=\d+ med=\d+ low=\d+$/,
    )
  }
  assert.doesNotMatch("GATE: PASS tests=1 passed=1 failed=0", strip)
  assert.doesNotMatch("VERDICT: APPROVE crit=0 high=0 med=0 low=0", strip)
})

test("evidence: a Claude Code waiver row counts into the waiver total", () => {
  // docstring: the CC adapter's waiver row (a bare `{type:"waiver"}` shape)
  // folds into the same cumulative waiver counter the OpenCode rows use.
  const dir = metricsDir()
  try {
    seedJournalHarness(
      dir,
      [
        ...ccGreenTask("cc-w").map((r) => ({ ...r, sessionID: "cc-w" })),
        ccRow(6, { type: "waiver", sessionID: "cc-w", stages: ["plan"] }),
      ],
      "claude-code",
    )
    const doc = parseEvidence(runEvidence(dir, ["--task", "cc-w", "--format", "json"]).stdout)
    assert.equal(doc.waivers, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: an emit for a CC task lands in the task's family under the CC harness", () => {
  // docstring: a CC task's emit row is appended to the task's own family,
  // stamped with the task rows' harness (claude-code), and the artifact
  // mirrors under the OpenCode sessions dir (the one mirror location).
  const dir = metricsDir()
  try {
    seedJournalHarness(dir, ccGreenTask("cc-1"), "claude-code")
    const out = join(dir, "e.json")
    const res = runEvidence(dir, ["--task", "cc-1", "--out", out])
    assert.equal(code(res), 0)
    const emit = emitRows(familyRows(dir, "cc-1"))
    assert.equal(emit.length, 1, "exactly one emit row in the task's family")
    // The emit row carries the task rows' harness data key.
    const opened = openDatabase(join(dir, "turnstile.db"))
    try {
      const rows = opened.store.readEntries({ family: "cc-1" })
      const emitRow = rows.find((r) => {
        const payload = JSON.parse(r.payload) as Entry
        return payload.type === "evidence" && payload.event === "emit"
      })
      assert.ok(emitRow, "the emit row exists in the database")
      assert.equal(emitRow.harness, "claude-code", "the emit row carries the CC harness")
    } finally {
      closeDatabase(opened)
    }
    assert.equal(
      existsSync(join(dir, "opencode", "sessions", "cc-1", "evidence.json")),
      true,
      "the mirror lands in the OpenCode sessions dir",
    )
    assert.equal(
      code(runEvidence(dir, ["--validate", out])),
      0,
      "the emitted CC artifact passes --validate",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: latest resolves a CC session from the merged global tail", () => {
  // docstring: with no emitter id, the global tail scan covers every harness
  // value, so a CC-only journal still resolves the task.
  const dir = metricsDir()
  try {
    seedJournalHarness(dir, ccGreenTask("cc-1"), "claude-code")
    const doc = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(doc.noTask, false)
    assert.equal(doc.green, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: an id with rows under both harnesses folds both families' rows", () => {
  // docstring: reads span every harness value, so a session whose rows were
  // journaled under both the OpenCode and the Claude Code keys is read
  // completely, once per journaled row.
  const dir = metricsDir()
  try {
    seedJournal(dir, greenTask("dup"))
    seedJournalHarness(
      dir,
      ccGreenTask("dup").map((r) => ({ ...r, sessionID: "dup" })),
      "claude-code",
    )
    const doc = parseEvidence(runEvidence(dir, ["--task", "dup", "--format", "json"]).stdout)
    assert.equal(doc.green, true)
    assert.equal("files" in doc.journal, false, "no file list is reported")
    // Both families' rows are in the window: the line count is the sum of
    // the two tasks' rows.
    assert.equal(doc.journal.lines, greenTask("dup").length + ccGreenTask("dup").length)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: latest picks the newest-stamped CC task deterministically", () => {
  // docstring: with two CC families in the global tail, latest resolves to
  // the session owning the newest journaled row, so the later-stamped task
  // wins, and the artifact names the same task an explicit selection names.
  const dir = metricsDir()
  try {
    seedJournalHarness(
      dir,
      ccGreenTask("cc-a").map((r) => ({ ...r, sessionID: "cc-a" })),
      "claude-code",
    )
    seedJournalHarness(
      dir,
      ccGreenTask("cc-z").map((r) => ({ ...r, sessionID: "cc-z" })),
      "claude-code",
    )
    const doc = parseEvidence(runEvidence(dir, ["--format", "json"]).stdout)
    assert.equal(doc.noTask, false)
    assert.equal(doc.green, true)
    const explicit = parseEvidence(runEvidence(dir, ["--task", "cc-z", "--format", "json"]).stdout)
    assert.equal(doc.task, explicit.task, "latest names the same task as an explicit selection")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: a CC emitter id scopes latest to its own CC tree", () => {
  // docstring: a well-shaped OPENCODE_SESSION_ID naming a CC session (with no
  // OpenCode session anywhere) resolves that CC task through the same scoped
  // tree read instead of degrading to noTask or a foreign task.
  const dir = metricsDir()
  try {
    seedJournalHarness(dir, ccGreenTask("cc-1"), "claude-code")
    const doc = parseEvidence(runEvidence(dir, ["--format", "json"], { session: "cc-1" }).stdout)
    assert.equal(doc.green, true)
    const explicit = parseEvidence(runEvidence(dir, ["--task", "cc-1", "--format", "json"]).stdout)
    assert.equal(doc.task, explicit.task, "the scoped run names the CC session's own task")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** Creates a temp git repo with one non-evidence commit; returns its path. */
function gitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "turnstile-evidence-git-"))
  const run = (args: string) => {
    const r = spawnSync("git", args.split(" "), { cwd: dir, encoding: "utf8" })
    assert.equal(r.status, 0, `git ${args} failed: ${r.stderr}`)
  }
  run("init")
  run("config user.name test")
  run("config user.email test@example.com")
  writeFileSync(join(dir, "code.txt"), "hello\n")
  run("add code.txt")
  run("commit -m initial")
  return dir
}

/** Runs a git command in dir, asserting success. */
function git(dir: string, args: string): void {
  const r = spawnSync("git", args.split(" "), { cwd: dir, encoding: "utf8" })
  assert.equal(r.status, 0, `git ${args} failed: ${r.stderr}`)
}

test("evidence: --emit-if-stale without --out is a usage error (exit 2)", () => {
  // docstring: the staleness gate only makes sense for an artifact write, so
  // the flag alone is rejected the same way as a conflicting flag pair.
  const dir = metricsDir()
  try {
    const res = runEvidence(dir, ["--emit-if-stale"])
    assert.equal(code(res), 2)
    assert.match(res.stderr, /--emit-if-stale requires --out/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: --emit-if-stale with --validate is a usage error (exit 2)", () => {
  // docstring: --validate writes nothing by design, so combining it with the
  // staleness-gated write is a conflict, not a silent no-op (the existing
  // --out/--validate exclusion rejects it, since the flag requires --out).
  const dir = metricsDir()
  try {
    const res = runEvidence(dir, ["--emit-if-stale", "--out", "x.json", "--validate", "x.json"])
    assert.equal(code(res), 2)
    assert.match(res.stderr, /mutually exclusive/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("evidence: --emit-if-stale outside a git repo conservatively emits", () => {
  // docstring: when git state cannot be determined (no repo here), skipping
  // is never safe, so the emit proceeds: both files written, exit 0.
  const dir = metricsDir()
  const cwd = mkdtempSync(join(tmpdir(), "turnstile-evidence-nogit-"))
  try {
    seedJournal(dir, greenTask("sp-stale"))
    const out = join(cwd, ".turnstile", "evidence.json")
    const res = runEvidence(dir, ["--task", "sp-stale", "--out", out, "--emit-if-stale"], { cwd })
    assert.equal(code(res), 0)
    assert.equal(existsSync(out), true, "the artifact was written")
    assert.equal(existsSync(join(cwd, ".turnstile", "evidence.md")), true, "the .md was written")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  }
})

test("evidence: --emit-if-stale emits when a non-evidence commit postdates the badge", () => {
  // docstring: the doc's newest journaled timestamp predates the latest
  // non-evidence commit, so the badge is stale: both files are written and
  // one emit row lands in the journal.
  const dir = metricsDir()
  const cwd = gitRepo()
  try {
    // Dated rows: the journaler stamps wall-clock times on journaled rows,
    // so the stale badge needs raw payloads carrying old timestamps.
    seedDatedRows(dir, greenTask("sp-stale"))
    const out = join(cwd, ".turnstile", "evidence.json")
    const res = runEvidence(dir, ["--task", "sp-stale", "--out", out, "--emit-if-stale"], { cwd })
    assert.equal(code(res), 0)
    assert.equal(existsSync(out), true, "the stale badge was re-emitted")
    assert.equal(emitRows(journalEntries(dir)).length, 1, "exactly one emit row was journaled")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  }
})

test("evidence: --emit-if-stale is a byte-preserving no-op after the evidence commit", () => {
  // docstring: after emitting and committing the evidence pair, the
  // evidence-only commit is skipped by the walk-back, so the badge reads
  // fresh: the artifact is not rewritten (loop guard) but the skip still
  // journals one emit row, the re-affirmation signal the landing gate's
  // freshness arm reads.
  const dir = metricsDir()
  const cwd = gitRepo()
  try {
    seedDatedRows(dir, greenTask("sp-fresh"))
    const out = join(cwd, ".turnstile", "evidence.json")
    const first = runEvidence(dir, ["--task", "sp-fresh", "--out", out, "--emit-if-stale"], { cwd })
    assert.equal(code(first), 0)
    git(cwd, "add .turnstile/evidence.json .turnstile/evidence.md")
    git(cwd, "commit -m evidence")
    const before = readFileSync(out, "utf8")
    const beforeMd = readFileSync(join(cwd, ".turnstile", "evidence.md"), "utf8")
    const second = runEvidence(dir, ["--task", "sp-fresh", "--out", out, "--emit-if-stale"], {
      cwd,
    })
    assert.equal(code(second), 0)
    assert.match(second.stdout, /not re-emitting/)
    assert.equal(readFileSync(out, "utf8"), before, "the artifact is byte-unchanged")
    assert.equal(
      readFileSync(join(cwd, ".turnstile", "evidence.md"), "utf8"),
      beforeMd,
      "the .md is byte-unchanged",
    )
    assert.equal(
      emitRows(journalEntries(dir)).length,
      2,
      "the skip journaled one re-affirmation emit row",
    )
    const bundles = openDatabase(join(dir, "turnstile.db"))
    try {
      assert.equal(
        bundles.store.evidenceBundles().length,
        1,
        "the skip records no bundle row (only the first emit's)",
      )
    } finally {
      closeDatabase(bundles)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  }
})

/**
 * Backdates the newest `event:"emit"` row's timestamp by `deltaMs` (a negative
 * delta moves it into the past), writing both the payload JSON and the `ts`
 * column: the fold reads the entry from the stored payload, so a column-only
 * update would leave the document's `emittedAt` at the original wall-clock
 * stamp.
 * @param dir The temp metrics directory (the journal database lives at
 *     `<dir>/turnstile.db`).
 * @param deltaMs Milliseconds to subtract from the row's timestamp.
 */
function backdateLastEmitRow(dir: string, deltaMs: number): void {
  const db = new DatabaseSync(join(dir, "turnstile.db"))
  try {
    const row = db
      .prepare(
        "SELECT id, payload FROM entries WHERE type = 'evidence' " + "ORDER BY id DESC LIMIT 1",
      )
      .get() as { id: number; payload: string }
    assert.ok(row, "an emit row exists to backdate")
    const entry = JSON.parse(row.payload) as { ts: string }
    const backdated = new Date(Date.parse(entry.ts) + deltaMs).toISOString()
    entry.ts = backdated
    db.prepare("UPDATE entries SET payload = ?, ts = ? WHERE id = ?").run(
      JSON.stringify(entry),
      backdated,
      row.id,
    )
  } finally {
    db.close()
  }
}

test("evidence: a volatile-only --emit-if-stale re-emit exits 3 and the next run skips", () => {
  // docstring: when the on-disk artifact already carries the fresh document's
  // substantive projection but the newest journaled timestamp predates the
  // latest non-evidence commit, the git-date arm forces a rewrite that moves
  // only the volatile fields (generatedAt, emittedAt, the journal fields).
  // That rewrite exits 3 (the volatile-only signal the post-merge hook acts
  // on) after journaling its emit row, and because that row postdates the
  // code commit, the next run takes the normal fresh-skip path: the signal
  // cannot loop.
  const dir = metricsDir()
  const cwd = gitRepo()
  try {
    seedDatedRows(dir, greenTask("sp-volatile"))
    const out = join(cwd, ".turnstile", "evidence.json")
    const first = runEvidence(dir, ["--task", "sp-volatile", "--out", out, "--emit-if-stale"], {
      cwd,
    })
    assert.equal(code(first), 0)
    git(cwd, "add .turnstile/evidence.json .turnstile/evidence.md")
    git(cwd, "commit -m evidence")
    backdateLastEmitRow(dir, -3_600_000) // first emit row one hour old
    writeFileSync(join(cwd, "code.txt"), "code\n")
    git(cwd, "add code.txt")
    git(cwd, "commit -m code") // committer date now postdates every journal ts
    const second = runEvidence(dir, ["--task", "sp-volatile", "--out", out, "--emit-if-stale"], {
      cwd,
    })
    assert.equal(code(second), 3, "the git-date arm forced a volatile-only rewrite")
    assert.match(second.stdout, /volatile-only refresh/)
    assert.equal(emitRows(journalEntries(dir)).length, 2, "the rewrite journaled its emit row")
    const third = runEvidence(dir, ["--task", "sp-volatile", "--out", out, "--emit-if-stale"], {
      cwd,
    })
    assert.equal(code(third), 0, "the volatile row postdates the code commit: normal skip")
    assert.match(third.stdout, /not re-emitting/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  }
})

test("evidence: a fresh badge with a drifted artifact takes the full re-emit, not the skip", () => {
  // docstring: the re-affirmation row asserts the on-disk bundle reflects
  // current journal state, so a journal state change after the last emit (a
  // post-emit gate FAIL row, the exact case a green badge cannot see through
  // its git comparison) must fall through to the full re-emit even though
  // the badge reads fresh. The artifact on disk is rewritten red and the
  // re-emit journals its own emit row and bundle row.
  const dir = metricsDir()
  const cwd = gitRepo()
  try {
    seedDatedRows(dir, greenTask("sp-drift"))
    const out = join(cwd, ".turnstile", "evidence.json")
    const first = runEvidence(dir, ["--task", "sp-drift", "--out", out, "--emit-if-stale"], { cwd })
    assert.equal(code(first), 0)
    git(cwd, "add .turnstile/evidence.json .turnstile/evidence.md")
    git(cwd, "commit -m evidence")
    // A state change after the emit: the journaler stamps the wall-clock
    // time, so the row's ts postdates the evidence commit and the badge (the
    // max of emittedAt, plan.at, tests.at) still reads fresh.
    seedJournal(dir, [
      {
        type: "gate",
        sessionID: "sp-drift",
        result: "FAIL",
        marker: "GATE: FAIL tests=1 passed=0 failed=1",
      },
    ])
    const second = runEvidence(dir, ["--task", "sp-drift", "--out", out, "--emit-if-stale"], {
      cwd,
    })
    assert.equal(code(second), 0)
    assert.doesNotMatch(second.stdout, /not re-emitting/, "the drifted artifact forbids the skip")
    const redoc = JSON.parse(readFileSync(out, "utf8")) as {
      green: boolean
      tests: { result: string | null }
    }
    assert.equal(redoc.green, false, "the artifact was rewritten red")
    assert.equal(redoc.tests.result, "FAIL", "the artifact carries the post-emit gate row")
    assert.equal(emitRows(journalEntries(dir)).length, 2, "the re-emit journaled its own emit row")
    const bundles = openDatabase(join(dir, "turnstile.db"))
    try {
      assert.equal(bundles.store.evidenceBundles().length, 2, "the re-emit records a bundle row")
    } finally {
      closeDatabase(bundles)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  }
})

test("evidence: a fresh-skip whose re-affirmation row cannot journal exits 1", () => {
  // docstring: the re-affirmation row is the skip path's entire effect, so a
  // degraded database window that drops it must be checkable from the
  // command's outcome, not just one stderr line: the run exits 1 (the
  // success path exits 0), the artifact stays byte-unchanged, and no
  // re-affirmation row lands.
  const dir = metricsDir()
  const cwd = gitRepo()
  try {
    seedDatedRows(dir, greenTask("sp-degraded"))
    const out = join(cwd, ".turnstile", "evidence.json")
    const first = runEvidence(dir, ["--task", "sp-degraded", "--out", out, "--emit-if-stale"], {
      cwd,
    })
    assert.equal(code(first), 0)
    git(cwd, "add .turnstile/evidence.json .turnstile/evidence.md")
    git(cwd, "commit -m evidence")
    // Cripple writes only: a BEFORE INSERT trigger aborts every append while
    // reads still work, so the badge reads fresh, the projection matches,
    // and the skip path runs into the dropped write.
    const cripple = new DatabaseSync(join(dir, "turnstile.db"))
    try {
      cripple.exec(
        "CREATE TRIGGER block_entry_inserts BEFORE INSERT ON entries " +
          "BEGIN SELECT RAISE(ABORT, 'writes disabled'); END",
      )
    } finally {
      cripple.close()
    }
    const before = readFileSync(out, "utf8")
    const second = runEvidence(dir, ["--task", "sp-degraded", "--out", out, "--emit-if-stale"], {
      cwd,
    })
    assert.equal(code(second), 1, "the degraded re-affirmation exits 1")
    assert.match(second.stderr, /could not journal the emit event/)
    assert.equal(readFileSync(out, "utf8"), before, "the artifact is byte-unchanged")
    assert.equal(emitRows(journalEntries(dir)).length, 1, "no re-affirmation row landed")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  }
})

test("evidence: the fresh-skip re-affirmation clears a stamped evidence-dirty bucket", () => {
  // docstring: the recovery scenario the landing gate's block text prescribes,
  // end to end: a state change journaled after the last emit stamps the
  // bucket dirty and withholds an approved push; the recovery command
  // (`--emit-if-stale` on a git-fresh badge) skips the artifact write but
  // journals the emit row, so the freshness check finds a row at or after
  // the stamp and clears the flag. Without the skip-path row the command
  // would exit 0 with nothing journaled and the push would stay blocked.
  const dir = metricsDir()
  const cwd = gitRepo()
  try {
    seedDatedRows(dir, greenTask("sp-dirty"))
    const out = join(cwd, ".turnstile", "evidence.json")
    // First emit plus the evidence-only commit: the badge on disk is
    // current, so the next prescribed run takes the fresh-skip path.
    const first = runEvidence(dir, ["--task", "sp-dirty", "--out", out, "--emit-if-stale"], { cwd })
    assert.equal(code(first), 0)
    git(cwd, "add .turnstile/evidence.json .turnstile/evidence.md")
    git(cwd, "commit -m evidence")
    // A state change after the emit stamps the bucket dirty (the journaler
    // listener does this in production; the test stamps the value directly).
    const firstEmit = emitRows(journalEntries(dir))[0]
    assert.ok(firstEmit, "the first emit journaled its emit row")
    const j = testJournaler(dir)
    const s = newState()
    s.evidenceDirtyAt = Date.parse(String(firstEmit.ts)) + 5
    assert.equal(
      evidenceStaleFor({ journaler: j }, s, "sp-dirty"),
      true,
      "pre: the bucket is stale with no emit at or after the stamp",
    )
    const second = runEvidence(dir, ["--task", "sp-dirty", "--out", out, "--emit-if-stale"], {
      cwd,
    })
    assert.equal(code(second), 0)
    assert.match(
      second.stdout,
      /not re-emitting/,
      "the badge read fresh, so the artifact write was skipped",
    )
    assert.equal(
      emitRows(journalEntries(dir)).length,
      2,
      "the skip journaled the re-affirmation emit row",
    )
    assert.equal(evidenceStaleFor({ journaler: j }, s, "sp-dirty"), false, "the check clears")
    assert.equal(s.evidenceDirtyAt, 0, "the flag self-cleared on the found emit")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  }
})

test("evidence: --emit-if-stale conservatively emits when the whole history is evidence-only", () => {
  // docstring: a repo whose every commit touches only .turnstile/ exhausts
  // the walk-back with no non-evidence commit anywhere. The journal carries
  // recent timestamps written after the evidence commit, so the comparison
  // is decidable only when the walk result is used: the head-date fallback
  // (the CI posting job's behavior) would read the badge fresh against the
  // head evidence commit and skip the emit, while the conservative null
  // return emits. The test therefore fails under the fallback and passes
  // only with the null return.
  const dir = metricsDir()
  const cwd = mkdtempSync(join(tmpdir(), "turnstile-evidence-evonly-"))
  try {
    git(cwd, "init")
    git(cwd, "config user.name test")
    git(cwd, "config user.email test@example.com")
    mkdirSync(join(cwd, ".turnstile"), { recursive: true })
    writeFileSync(join(cwd, ".turnstile", "evidence.json"), "{}\n")
    git(cwd, "add .turnstile/evidence.json")
    git(cwd, "commit -m evidenceOnly")
    // Journal timestamps strictly after the commit: under the head-date
    // fallback the badge would compare fresh and the emit would be skipped.
    seedJournal(dir, greenTask("sp-evonly", Date.now()))
    const out = join(cwd, ".turnstile", "evidence.json")
    const res = runEvidence(dir, ["--task", "sp-evonly", "--out", out, "--emit-if-stale"], { cwd })
    assert.equal(code(res), 0)
    assert.match(
      readFileSync(out, "utf8"),
      /turnstile-evidence\/v1/,
      "the badge was conservatively re-emitted",
    )
    assert.equal(existsSync(join(cwd, ".turnstile", "evidence.md")), true, "the .md was written")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  }
})

test("evidence: --emit-if-stale keeps the degraded noTask behavior", () => {
  // docstring: a degraded emit never overwrites a good committed artifact,
  // flag or not: the noTask document prints to stdout and the out path is
  // left untouched.
  const dir = metricsDir()
  const cwd = gitRepo()
  try {
    // A journal whose only row carries an ill-shaped session id: the global
    // tail scan finds no valid session, so the emit degrades to noTask.
    seedJournal(dir, [line(1, { type: "dispatch", sessionID: "bad id" })])
    const out = join(cwd, ".turnstile", "evidence.json")
    mkdirSync(join(cwd, ".turnstile"), { recursive: true })
    writeFileSync(out, '{"keep":true}\n')
    const res = runEvidence(dir, ["--out", out, "--emit-if-stale"], { cwd })
    assert.equal(code(res), 0)
    const obj = parseEvidence(res.stdout)
    assert.equal(obj.noTask, true)
    assert.equal(readFileSync(out, "utf8"), '{"keep":true}\n', "the artifact is untouched")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  }
})
