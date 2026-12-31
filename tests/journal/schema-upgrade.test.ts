/**
 * @fileoverview Tests for the ordered schema upgrade path
 * (`src/journal/schema-upgrade.mjs` wired through `src/journal/db.ts`): a
 * genuine v5 database upgrades in place to v6 (columns appended in DDL
 * order, `created_at` backfilled from `updated_at`, rows intact), the
 * upgraded database passes the shape guard, and the `approvals_fts` index
 * follows its source table through insert, update, and delete.
 */
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { spawnSync } from "node:child_process"
import { closeDatabase, openDatabase, upgradeSchema } from "../../src/journal/db.ts"
import { CORE_TABLE_COLUMNS, SCHEMA_VERSION } from "../../src/journal/schema.mjs"
import { assertTableShapes } from "../../src/journal/shape-guard.mjs"
import { SCOPE_REKEY_NOTICE_KEY, UPGRADE_STEPS } from "../../src/journal/schema-upgrade.mjs"
import {
  legacyProjectScope,
  projectScope,
  projectScopes,
} from "../../src/journal/project-scope.mjs"
import { projectScope as ledgerProjectScope } from "../../src/state/ledger.ts"

/** The repo-root status script path (spawned, never imported). */
const statusScript = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "scripts",
  "status.mjs",
)
/** Creates an isolated temp directory for one test's database file. */
function scratch(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-upgrade-test-"))
}
/**
 * Builds a genuine v5-shaped `approvals` table inside an otherwise
 * current database: opens with this build's DDL (so every other table
 * matches the shape guard), then swaps `approvals` for the v5 DDL (no
 * `created_at`, no `plan`) and stamps the version 5, with one populated
 * row.
 * @param file The database file path.
 * @returns The row's identity pieces (`project`, `key`) for later asserts.
 */
function makeV5Database(file: string): { project: string; key: string } {
  const opened = openDatabase(file)
  closeDatabase(opened)
  const db = new DatabaseSync(file)
  try {
    db.exec("DROP TABLE approvals")
    db.exec(`CREATE TABLE approvals (
        harness TEXT NOT NULL,
        project TEXT NOT NULL,
        key TEXT NOT NULL,
        name TEXT NOT NULL,
        scheme TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (harness, project, key)
      )`)
    db.exec("UPDATE meta SET value = '5' WHERE key = 'schema_version'")
    db.prepare(
      "INSERT INTO approvals (harness, project, key, name, scheme, updated_at)" +
        " VALUES ('opencode', ?, ?, 'plan.md', 'spec', '2026-01-01T00:00:00.000Z')",
    ).run("/proj", "key-a")
  } finally {
    db.close()
  }
  return { project: "/proj", key: "key-a" }
}
/**
 * Reads one table's column order through a raw connection.
 * @param file The database file path.
 * @param table The table name.
 * @returns The ordered column names.
 */
function columnOrder(file: string, table: string): string[] {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
      (c) => c.name,
    )
  } finally {
    db.close()
  }
}
/**
 * Builds a genuine v6-shaped `approvals` table (no `provenance`) inside an
 * otherwise current database and stamps the version 6, with one populated
 * row.
 * @param file The database file path.
 * @returns The row's identity pieces (`project`, `key`) for later asserts.
 */
function makeV6Database(file: string): { project: string; key: string } {
  const opened = openDatabase(file)
  closeDatabase(opened)
  const db = new DatabaseSync(file)
  try {
    db.exec("DROP TABLE approvals")
    db.exec(`CREATE TABLE approvals (
        harness TEXT NOT NULL,
        project TEXT NOT NULL,
        key TEXT NOT NULL,
        name TEXT NOT NULL,
        scheme TEXT,
        updated_at TEXT NOT NULL,
        created_at TEXT,
        plan TEXT,
        PRIMARY KEY (harness, project, key)
      )`)
    db.exec("UPDATE meta SET value = '6' WHERE key = 'schema_version'")
    db.prepare(
      "INSERT INTO approvals (harness, project, key, name, scheme, updated_at, created_at, plan)" +
        " VALUES ('opencode', ?, ?, 'plan.md', 'spec', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '# plan')",
    ).run("/proj", "key-a")
  } finally {
    db.close()
  }
  return { project: "/proj", key: "key-a" }
}
test("a v5 database upgrades in place to v6", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  const row = makeV5Database(file)
  const opened = openDatabase(file)
  try {
    assert.equal(opened.store.getMeta("schema_version"), String(SCHEMA_VERSION))
    assert.deepEqual(columnOrder(file, "approvals"), CORE_TABLE_COLUMNS.approvals)
    const stored = opened.store.getApproval("opencode", row.project, row.key)
    assert.equal(stored?.name, "plan.md")
    assert.equal(stored?.scheme, "spec")
    assert.equal(stored?.createdAt, "2026-01-01T00:00:00.000Z")
    assert.equal(stored?.plan, null)
    assertTableShapes(new DatabaseSync(file, { readOnly: true }), file)
  } finally {
    closeDatabase(opened)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
test("an approval upsert keeps created_at fixed and overwrites plan", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  const opened = openDatabase(file)
  try {
    opened.store.upsertApproval({
      harness: "opencode",
      project: "/p",
      key: "k",
      name: "plan.md",
      scheme: "draft",
      updatedAt: "t1",
      createdAt: "t1",
      plan: "v1",
      provenance: null,
      names: [],
    })
    assert.equal(opened.store.getApproval("opencode", "/p", "k")?.createdAt, "t1")
    opened.store.upsertApproval({
      harness: "opencode",
      project: "/p",
      key: "k",
      name: "plan.md",
      scheme: "spec",
      updatedAt: "t2",
      createdAt: "t2",
      plan: "v2",
      provenance: null,
      names: [],
    })
    const row = opened.store.getApproval("opencode", "/p", "k")
    assert.equal(row?.createdAt, "t1", "created_at survives the upsert")
    assert.equal(row?.plan, "v2")
    assert.equal(row?.scheme, "spec")
  } finally {
    closeDatabase(opened)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
test("approvals_fts follows insert, update, and delete", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  const opened = openDatabase(file)
  try {
    opened.store.upsertApproval({
      harness: "opencode",
      project: "/p",
      key: "k1",
      name: "a.md",
      scheme: "draft",
      updatedAt: "t1",
      createdAt: "t1",
      plan: "the decomposition gate blocks dispatches",
      provenance: null,
      names: [],
    })
    assert.equal(opened.store.searchApprovals("decomposition").length, 1)
    // Update in place: the old text disappears, the new text is searchable.
    opened.store.upsertApproval({
      harness: "opencode",
      project: "/p",
      key: "k1",
      name: "a.md",
      scheme: "spec",
      updatedAt: "t2",
      createdAt: "t1",
      plan: "the waiver covers the plan gate",
      provenance: null,
      names: [],
    })
    assert.equal(opened.store.searchApprovals("decomposition").length, 0)
    assert.equal(opened.store.searchApprovals("waiver").length, 1)
    // A null plan never enters the index.
    opened.store.upsertApproval({
      harness: "opencode",
      project: "/p",
      key: "k2",
      name: "b.md",
      scheme: "spec",
      updatedAt: "t3",
      createdAt: "t3",
      plan: null,
      provenance: null,
      names: [],
    })
    assert.equal(opened.store.searchApprovals("waiver").length, 1)
    opened.store.deleteApproval("opencode", "/p", "k1")
    assert.equal(opened.store.searchApprovals("waiver").length, 0)
  } finally {
    closeDatabase(opened)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
test("searchApprovals ranks matches with snippets and no match is empty", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  const opened = openDatabase(file)
  try {
    opened.store.upsertApproval({
      harness: "opencode",
      project: "/p",
      key: "k1",
      name: "a.md",
      scheme: "draft",
      updatedAt: "t1",
      createdAt: "t1",
      plan: "chunk one covers the decomposition gate",
      provenance: null,
      names: [],
    })
    const hits = opened.store.searchApprovals("decomposition")
    assert.equal(hits.length, 1)
    assert.equal(hits[0]!.name, "a.md")
    assert.match(hits[0]!.snippet, /\[decomposition\]/)
    assert.equal(opened.store.searchApprovals("unrelated-zebra").length, 0)
  } finally {
    closeDatabase(opened)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
test("approvalsForProject lists one project's rows in updated_at order", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  const opened = openDatabase(file)
  try {
    for (const [key, at] of [
      ["k1", "t2"],
      ["k2", "t1"],
    ] as const) {
      opened.store.upsertApproval({
        harness: "opencode",
        project: "/p",
        key,
        name: `${key}.md`,
        scheme: "draft",
        updatedAt: at,
        createdAt: at,
        plan: `plan ${key}`,
        provenance: null,
        names: [],
      })
    }
    opened.store.upsertApproval({
      harness: "opencode",
      project: "/other",
      key: "k3",
      name: "c.md",
      scheme: "draft",
      updatedAt: "t3",
      createdAt: "t3",
      plan: "elsewhere",
      provenance: null,
      names: [],
    })
    const rows = opened.store.approvalsForProject("opencode", "/p")
    assert.deepEqual(
      rows.map((r) => r.key),
      ["k2", "k1"],
    )
    assert.equal(rows[1]!.plan, "plan k1")
  } finally {
    closeDatabase(opened)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a torn pre-stamp state (column added, stamp still 5) recovers on the next open", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  const row = makeV5Database(file)
  // Simulate a process death mid-5→6: created_at already appended, the stamp
  // still on 5. The idempotent step must not fail the ALTER a second time.
  const db = new DatabaseSync(file)
  try {
    db.exec("ALTER TABLE approvals ADD COLUMN created_at TEXT")
  } finally {
    db.close()
  }
  const opened = openDatabase(file)
  try {
    assert.equal(opened.store.getMeta("schema_version"), String(SCHEMA_VERSION))
    assert.deepEqual(columnOrder(file, "approvals"), CORE_TABLE_COLUMNS.approvals)
    const stored = opened.store.getApproval("opencode", row.project, row.key)
    assert.equal(stored?.name, "plan.md")
  } finally {
    closeDatabase(opened)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("the 5→6 step sets the one-time scope-rekey notice, and status surfaces it", async () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  makeV5Database(file)
  const opened = openDatabase(file)
  try {
    assert.equal(opened.store.getMeta(SCOPE_REKEY_NOTICE_KEY), "1")
  } finally {
    closeDatabase(opened)
  }
  // A fresh database never ran the step: no notice.
  const fresh = path.join(dir, "fresh.db")
  const freshOpened = openDatabase(fresh)
  try {
    assert.equal(freshOpened.store.getMeta(SCOPE_REKEY_NOTICE_KEY), null)
  } finally {
    closeDatabase(freshOpened)
  }
  // status (spawned, its own process) prints the notice as an advisory line
  // while the flag is set.
  const res = spawnSync(process.execPath, [statusScript], {
    env: {
      ...process.env,
      TURNSTILE_HOME: dir,
      TURNSTILE_CLI_CONFIG: path.join(dir, "absent-cli.json"),
    },
    encoding: "utf8",
  })
  assert.equal(res.status, 0)
  assert.match(String(res.stdout), /upgraded from schema 5/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test("the 5→6 step skips the scope-rekey notice on an empty v5 database", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  makeV5Database(file)
  // Remove the populated row: an upgrade with nothing to orphan must not
  // set the notice.
  const raw = new DatabaseSync(file)
  try {
    raw.prepare("DELETE FROM approvals").run()
  } finally {
    raw.close()
  }
  const opened = openDatabase(file)
  try {
    assert.equal(opened.store.getMeta(SCOPE_REKEY_NOTICE_KEY), null)
  } finally {
    closeDatabase(opened)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("an intermediate stamp skips already-applied steps (a v6 database never re-runs 5→6)", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  openDatabase(file).close()
  const ran: string[] = []
  const steps = [
    { from: 5, run: (): void => void ran.push("step5") },
    { from: 6, run: (): void => void ran.push("step6") },
  ]
  upgradeSchema(new DatabaseSync(file), 6, steps)
  assert.deepEqual(ran, ["step6"])
  fs.rmSync(dir, { recursive: true, force: true })
})

test("a step whose mid-transaction write fails rolls back and rethrows", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  makeV5Database(file)
  // Drop the table the step alters: the first ALTER throws mid-transaction.
  const db = new DatabaseSync(file)
  try {
    db.exec("DROP TABLE approvals")
  } finally {
    db.close()
  }
  const raw = new DatabaseSync(file)
  try {
    assert.throws(() => UPGRADE_STEPS[0]!.run(raw), /no such table/)
    // The rolled-back transaction left no meta notice behind.
    const meta = raw.prepare("SELECT value FROM meta WHERE key = ?").get(SCOPE_REKEY_NOTICE_KEY)
    assert.equal(meta, undefined)
  } finally {
    raw.close()
  }
  fs.rmSync(dir, { recursive: true, force: true })
})

test("a step whose rollback itself fails still rethrows the original error", () => {
  // A hostile handle: the ALTER throws mid-transaction and the ROLLBACK
  // throws too (e.g. the connection died). The inner guard must swallow
  // only the rollback failure and rethrow the original error.
  const fake = {
    exec: (sql: string) => {
      if (sql.startsWith("ALTER")) throw new Error("alter boom")
      if (sql === "ROLLBACK") throw new Error("rollback boom")
    },
    prepare: () => ({ all: () => [], get: () => ({ n: 0 }), run: () => {} }),
  }
  assert.throws(() => UPGRADE_STEPS[0]!.run(fake as never), /alter boom/)
})

test("the shared project scope matches the ledger's derivation, including symlinked paths", () => {
  // The ledger re-exports the shared module; asserted on sample paths
  // including the macOS /var → /private/var alias: a symlinked project
  // directory and its realpath must key one scope, not two.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-scope-test-"))
  try {
    const link = path.join(dir, "link")
    fs.symlinkSync(dir, link)
    for (const p of [dir, link, path.join(dir, "absent-sub")]) {
      assert.equal(projectScope(p), ledgerProjectScope(p))
    }
    // The macOS temp prefix appears as /var/folders/... and resolves to
    // /private/var/folders/...: both forms must key the same scope.
    const varForm = dir.replace("/private/var/", "/var/")
    if (varForm !== dir) {
      assert.equal(projectScope(varForm), projectScope(dir))
      assert.equal(ledgerProjectScope(varForm), ledgerProjectScope(dir))
    }
    // A symlinked alias and its target key one scope (the realpath fold).
    assert.equal(projectScope(link), projectScope(dir))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("projectScopes covers the legacy token only when the realpath differs", () => {
  // The read paths probe the legacy (pre-canonicalization) token as a
  // fallback: the pair collapses to the canonical token alone when the
  // directory's realpath already equals its lexical resolve, and carries
  // both tokens when a symlink separates them (macOS /var → /private/var
  // and symlinked project dirs).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-scope-test-"))
  try {
    const real = fs.realpathSync(dir)
    assert.deepEqual(projectScopes(real), [projectScope(real)])
    const link = path.join(dir, "link")
    fs.symlinkSync(dir, link)
    assert.deepEqual(projectScopes(link), [projectScope(link), legacyProjectScope(link)])
    assert.notEqual(projectScope(link), legacyProjectScope(link))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a v6 database upgrades in place to v7 with provenance null on old rows", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  const row = makeV6Database(file)
  const opened = openDatabase(file)
  try {
    assert.equal(opened.store.getMeta("schema_version"), String(SCHEMA_VERSION))
    assert.deepEqual(columnOrder(file, "approvals"), CORE_TABLE_COLUMNS.approvals)
    const stored = opened.store.getApproval("opencode", row.project, row.key)
    assert.equal(stored?.name, "plan.md")
    assert.equal(stored?.scheme, "spec")
    assert.equal(stored?.plan, "# plan")
    assert.equal(stored?.provenance, null, "a pre-provenance row reads null")
    assertTableShapes(new DatabaseSync(file, { readOnly: true }), file)
    // A post-upgrade write round-trips the column.
    opened.store.upsertApproval({
      harness: "opencode",
      project: row.project,
      key: "key-b",
      name: "b.md",
      scheme: "spec",
      updatedAt: "t2",
      createdAt: "t2",
      plan: null,
      provenance: "human",
      names: [],
    })
    assert.equal(opened.store.getApproval("opencode", row.project, "key-b")?.provenance, "human")
  } finally {
    closeDatabase(opened)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * Builds a v7 database (pre-`names`: the provenance column exists, the
 * names column does not) holding one approval row.
 * @param file The database file path.
 * @returns The row's identity pieces (`project`, `key`) for later asserts.
 */
function makeV7Database(file: string): { project: string; key: string } {
  const opened = openDatabase(file)
  closeDatabase(opened)
  const db = new DatabaseSync(file)
  try {
    db.exec("DROP TABLE approvals")
    db.exec(`CREATE TABLE approvals (
        harness TEXT NOT NULL,
        project TEXT NOT NULL,
        key TEXT NOT NULL,
        name TEXT NOT NULL,
        scheme TEXT,
        updated_at TEXT NOT NULL,
        created_at TEXT,
        plan TEXT,
        provenance TEXT,
        PRIMARY KEY (harness, project, key)
      )`)
    db.exec("UPDATE meta SET value = '7' WHERE key = 'schema_version'")
    db.prepare(
      "INSERT INTO approvals (harness, project, key, name, scheme, updated_at, created_at, plan, provenance)" +
        " VALUES ('opencode', ?, ?, 'plan.md', 'spec', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '# plan', 'reviewer')",
    ).run("/proj", "key-a")
  } finally {
    db.close()
  }
  return { project: "/proj", key: "key-a" }
}

test("a v7 database upgrades in place to v8 with an empty names history on old rows", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  const row = makeV7Database(file)
  const opened = openDatabase(file)
  try {
    assert.equal(opened.store.getMeta("schema_version"), String(SCHEMA_VERSION))
    assert.deepEqual(columnOrder(file, "approvals"), CORE_TABLE_COLUMNS.approvals)
    const stored = opened.store.getApproval("opencode", row.project, row.key)
    assert.equal(stored?.name, "plan.md")
    assert.equal(stored?.provenance, "reviewer")
    assert.deepEqual(stored?.names, [], "a pre-names row reads an empty history")
    assertTableShapes(new DatabaseSync(file, { readOnly: true }), file)
    // A post-upgrade write round-trips the column.
    opened.store.upsertApproval({
      harness: "opencode",
      project: row.project,
      key: "key-b",
      name: "b.md",
      scheme: "spec",
      updatedAt: "t2",
      createdAt: "t2",
      plan: null,
      provenance: null,
      names: ["a.md"],
    })
    assert.deepEqual(opened.store.getApproval("opencode", row.project, "key-b")?.names, ["a.md"])
  } finally {
    closeDatabase(opened)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("the 6-to-7 step rolls back and rethrows on a mid-transaction failure", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  makeV6Database(file)
  // Drop the table the step alters: the ALTER throws mid-transaction.
  const db = new DatabaseSync(file)
  try {
    db.exec("DROP TABLE approvals")
  } finally {
    db.close()
  }
  const raw = new DatabaseSync(file)
  try {
    assert.throws(() => UPGRADE_STEPS[1]!.run(raw), /no such table/)
  } finally {
    raw.close()
  }
  fs.rmSync(dir, { recursive: true, force: true })
})

test("the 6-to-7 step whose rollback itself fails still rethrows the original error", () => {
  const fake = {
    exec: (sql: string) => {
      if (sql.startsWith("ALTER")) throw new Error("alter boom")
      if (sql === "ROLLBACK") throw new Error("rollback boom")
    },
    prepare: () => ({ all: () => [], get: () => ({ n: 0 }), run: () => {} }),
  }
  assert.throws(() => UPGRADE_STEPS[1]!.run(fake as never), /alter boom/)
})

test("the 7-to-8 step rolls back and rethrows on a mid-transaction failure", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  makeV7Database(file)
  // Drop the table the step alters: the ALTER throws mid-transaction.
  const db = new DatabaseSync(file)
  try {
    db.exec("DROP TABLE approvals")
  } finally {
    db.close()
  }
  const raw = new DatabaseSync(file)
  try {
    assert.throws(() => UPGRADE_STEPS[2]!.run(raw), /no such table/)
  } finally {
    raw.close()
  }
  fs.rmSync(dir, { recursive: true, force: true })
})

test("the 7-to-8 step whose rollback itself fails still rethrows the original error", () => {
  const fake = {
    exec: (sql: string) => {
      if (sql.startsWith("ALTER")) throw new Error("alter boom")
      if (sql === "ROLLBACK") throw new Error("rollback boom")
    },
    prepare: () => ({ all: () => [], get: () => ({ n: 0 }), run: () => {} }),
  }
  assert.throws(() => UPGRADE_STEPS[2]!.run(fake as never), /alter boom/)
})
