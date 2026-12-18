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
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { closeDatabase, openDatabase } from "../../src/journal/db.ts"
import { CORE_TABLE_COLUMNS, SCHEMA_VERSION } from "../../src/journal/schema.mjs"
import { assertTableShapes } from "../../src/journal/shape-guard.mjs"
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
