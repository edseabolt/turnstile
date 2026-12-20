/**
 * @fileoverview Tests for the `turnstile plans` surface
 * (scripts/plans-search.mjs), driven by spawning the script the same way
 * bin/cli.mjs does. It covers:
 *
 *  - a hit renders one `name  harness  updated_at  snippet` line, with the
 *    snippet's bracketed match highlight and the row's harness data key;
 *  - `--project <dir>` narrows the hits to that project's scope (the same
 *    realpath-canonicalized key the plan store seeds under) and drops the
 *    other projects' rows;
 *  - `--json` prints the machine-readable envelope with the row fields;
 *  - zero hits exits 0 with no output;
 *  - usage errors (missing query, unknown flag) exit 2, `--json` included;
 *  - `--help` prints the usage text and exits 0.
 *
 * All fixtures live in a temp home under the OS temp dir, never the repo.
 */

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { DatabaseSync } from "node:sqlite"

import { seedDraftPlans, tmpDir } from "../support/helpers.ts"
import { closeDatabase, openDatabase } from "../../src/journal/db.ts"
import { projectScope } from "../../src/journal/project-scope.mjs"
import { recordDraftPlan, type PlansStorePort } from "../../src/gates/plans-store.ts"

const reviewScript = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "..",
  "scripts",
  "plans-search.mjs",
)

/**
 * Spawns the plans script against a temp home.
 * @param dir The temp turnstile home.
 * @param args The arguments after the `plans` subcommand.
 * @param cwd The working directory (defaults to where the test runs).
 * @returns The spawn result with stdout coerced to string.
 */
function runPlans(dir: string, args: string[] = [], cwd?: string) {
  return spawnSync(process.execPath, [reviewScript, ...args], {
    env: { ...process.env, TURNSTILE_HOME: dir },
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

/** The plan body both fixture projects record. */
const BODY =
  "# Objective\n\nWire the decomposition gate through the plan store.\n\n" +
  "## Decomposition\n\n- chunk-1: the store read\n"

/**
 * Creates a temp project dir and records one plan into the home's plan store
 * under that project's scope.
 * @param home The temp turnstile home.
 * @param name The plan name.
 * @param body The plan body.
 * @returns The project directory.
 */
function seedProject(home: string, name: string, body = BODY): string {
  const project = tmpDir("turnstile-plans-project-")
  seedDraftPlans(home, project, { [name]: body })
  return project
}

/**
 * Records a plan into the home's plan store under an explicit harness data
 * key (the inline-seeding analogue of {@link seedDraftPlans}, which hardcodes
 * the OpenCode harness).
 * @param home The turnstile home directory holding the journal database.
 * @param projectDir The project directory the plan scope is keyed under.
 * @param harness The harness data key the row carries.
 * @param name The plan name.
 * @param body The plan body.
 */
function seedPlanForHarness(
  home: string,
  projectDir: string,
  harness: string,
  name: string,
  body: string,
): void {
  const realDir = fs.realpathSync(projectDir)
  const db = openDatabase(join(home, "turnstile.db"))
  const port: PlansStorePort = { harness, store: db.store, journal: () => {} }
  recordDraftPlan(port, realDir, name, body)
  closeDatabase(db)
}

test("a hit renders one name, harness, updated_at, snippet line", () => {
  const dir = tmpDir()
  try {
    const project = seedProject(dir, "feat.md")
    const r = runPlans(dir, ["decomposition"], project)
    assert.equal(code(r), 0)
    assert.match(r.stdout, /^feat\.md {2}opencode {2}\S+ {2}.*decomposition.*\n$/)
    assert.match(r.stdout, /\[decomposition\]/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a claude-code-keyed hit renders with its harness data key", () => {
  const dir = tmpDir()
  try {
    const project = tmpDir("turnstile-plans-project-")
    seedPlanForHarness(dir, project, "claude-code", "cc-plan.md", BODY)
    const r = runPlans(dir, ["decomposition"], project)
    assert.equal(code(r), 0)
    assert.match(r.stdout, /^cc-plan\.md {2}claude-code {2}\S+ {2}.*decomposition.*\n$/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--project narrows the hits to the named project's scope", () => {
  const dir = tmpDir()
  try {
    const mine = seedProject(dir, "mine.md")
    seedProject(dir, "theirs.md")
    const r = runPlans(dir, ["decomposition", "--project", mine], mine)
    assert.equal(code(r), 0)
    assert.match(r.stdout, /mine\.md/)
    assert.doesNotMatch(r.stdout, /theirs\.md/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--json prints the machine-readable envelope with the row fields", () => {
  const dir = tmpDir()
  try {
    const project = seedProject(dir, "feat.md")
    const r = runPlans(dir, ["decomposition", "--json"], project)
    assert.equal(code(r), 0)
    const doc = JSON.parse(r.stdout)
    assert.equal(doc.command, "plans")
    assert.equal(doc.data.hits.length, 1)
    const hit = doc.data.hits[0]
    assert.equal(hit.name, "feat.md")
    assert.equal(hit.harness, "opencode")
    assert.equal(typeof hit.updatedAt, "string")
    assert.match(hit.snippet, /decomposition/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("zero hits exits 0 with no output", () => {
  const dir = tmpDir()
  try {
    const project = seedProject(dir, "feat.md")
    const r = runPlans(dir, ["nonexistent-token"], project)
    assert.equal(code(r), 0)
    assert.equal(r.stdout, "")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a missing query exits 2 with the usage error", () => {
  const dir = tmpDir()
  try {
    const r = runPlans(dir, [])
    assert.equal(code(r), 2)
    assert.match(r.stderr, /a query is required/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an unknown flag exits 2, in text and JSON mode", () => {
  const dir = tmpDir()
  try {
    const bad = runPlans(dir, ["q", "--wat"])
    assert.equal(code(bad), 2)
    assert.match(bad.stderr, /unknown argument "--wat"/)
    const badJson = runPlans(dir, ["q", "--wat", "--json"])
    assert.equal(code(badJson), 2)
    const doc = JSON.parse(badJson.stdout)
    assert.equal(doc.error.code, "usage")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--help prints the usage text and exits 0", () => {
  const dir = tmpDir()
  try {
    const r = runPlans(dir, ["--help"])
    assert.equal(code(r), 0)
    assert.match(r.stdout, /Usage: opencode-turnstile plans/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an unopenable database exits 1 with the open failure", () => {
  const dir = tmpDir()
  try {
    // A foreign file at the database path: the open boundary refuses it.
    const dbPath = join(dir, "turnstile.db")
    new DatabaseSync(dbPath).exec("CREATE TABLE something_else (id INTEGER)")
    const r = runPlans(dir, ["decomposition"])
    assert.equal(code(r), 1)
    assert.match(r.stderr, /could not open the journal database/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * Flips one draft plan row to an approved spec row in the home's plan store,
 * so the drafts listing's scheme filter is exercisable against both shapes.
 * @param home The temp turnstile home.
 * @param projectDir The project directory the row is scoped under.
 * @param name The plan row name.
 */
function flipToSpec(home: string, projectDir: string, name: string): void {
  const realDir = fs.realpathSync(projectDir)
  const db = openDatabase(join(home, "turnstile.db"))
  const scope = projectScope(realDir)
  const row = db.store.approvalsForProject("opencode", scope).find((r) => r.name === name)
  if (row !== undefined) db.store.upsertApproval({ ...row, scheme: "spec" })
  closeDatabase(db)
}

test("--drafts lists only the draft rows, one line per row", () => {
  const dir = tmpDir()
  try {
    const project = tmpDir("turnstile-plans-project-")
    seedDraftPlans(dir, project, { "draft-plan.md": BODY, "spec-plan.md": BODY + "extra\n" })
    flipToSpec(dir, project, "spec-plan.md")
    const r = runPlans(dir, ["--drafts"], project)
    assert.equal(code(r), 0)
    assert.match(r.stdout, /^draft-plan\.md {2}opencode {2}\S+ {2}\S+ {2}\S+\n$/)
    assert.doesNotMatch(r.stdout, /spec-plan\.md/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--drafts --project narrows the listing to the named project's scope", () => {
  const dir = tmpDir()
  try {
    const mine = seedProject(dir, "mine.md")
    seedProject(dir, "theirs.md")
    const r = runPlans(dir, ["--drafts", "--project", mine], mine)
    assert.equal(code(r), 0)
    assert.match(r.stdout, /mine\.md/)
    assert.doesNotMatch(r.stdout, /theirs\.md/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--drafts --json prints the envelope with the draft row fields", () => {
  const dir = tmpDir()
  try {
    const project = seedProject(dir, "feat.md")
    const r = runPlans(dir, ["--drafts", "--json"], project)
    assert.equal(code(r), 0)
    const doc = JSON.parse(r.stdout)
    assert.equal(doc.command, "plans")
    assert.equal(doc.data.hits.length, 1)
    const hit = doc.data.hits[0]
    assert.equal(hit.name, "feat.md")
    assert.equal(hit.scheme, "draft")
    assert.equal(typeof hit.createdAt, "string")
    assert.equal(typeof hit.updatedAt, "string")
    assert.equal("snippet" in hit, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--drafts with zero draft rows exits 0 with no output", () => {
  const dir = tmpDir()
  try {
    const project = seedProject(dir, "feat.md")
    flipToSpec(dir, project, "feat.md")
    const r = runPlans(dir, ["--drafts"], project)
    assert.equal(code(r), 0)
    assert.equal(r.stdout, "")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a query together with --drafts exits 2 with the usage error", () => {
  const dir = tmpDir()
  try {
    const r = runPlans(dir, ["somequery", "--drafts"])
    assert.equal(code(r), 2)
    assert.match(r.stderr, /a query with --drafts is not supported/)
    const rJson = runPlans(dir, ["somequery", "--drafts", "--json"])
    assert.equal(code(rJson), 2)
    const doc = JSON.parse(rJson.stdout)
    assert.equal(doc.error.code, "usage")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
