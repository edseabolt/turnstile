/**
 * @fileoverview Tests for the search surface's degradation reporting: the
 * shared `searchMode` helper over the storage port's FTS capability, and the
 * `turnstile-status` report of the degraded search mode (the `search` key in
 * the `--json` document and the degraded line in the text output). The FTS
 * index and scan branches of `searchText` itself are covered by the storage
 * port suite (`tests/journal/db-store.test.ts`).
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { closeDatabase, openDatabase } from "../../src/journal/db.ts"
import { searchMode } from "../../scripts/db.mjs"
import type { JournalStore } from "../../src/journal/store.ts"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const statusScript = join(repoRoot, "scripts", "status.mjs")

/** Creates a fresh temp turnstile home. */
function tempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-search-test-"))
}

test("searchMode reports the full-text index when the capability probe passed", () => {
  const home = tempHome()
  try {
    const opened = openDatabase(join(home, "turnstile.db"))
    try {
      assert.equal(searchMode(opened.store), "full-text")
    } finally {
      closeDatabase(opened)
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("searchMode reports the sequential scan when the FTS probe failed", () => {
  const home = tempHome()
  try {
    const opened = openDatabase(join(home, "turnstile.db"), { ftsProbe: () => false })
    try {
      assert.equal(opened.store.capabilities.fullTextSearch, false)
      assert.equal(searchMode(opened.store), "sequential-scan")
    } finally {
      closeDatabase(opened)
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("searchMode treats a capability-less store as degraded", () => {
  const degraded = { capabilities: {} } as unknown as JournalStore
  assert.equal(searchMode(degraded), "sequential-scan")
})

test("status --json carries the search mode of the opened database", () => {
  const home = tempHome()
  try {
    const r = spawnSync(process.execPath, [statusScript, "--json"], {
      env: { ...process.env, TURNSTILE_HOME: home },
      encoding: "utf8",
    })
    assert.equal(r.status, 0, `stderr: ${r.stderr}`)
    const doc = JSON.parse(r.stdout) as { data: { search: string | null } }
    assert.equal(doc.data.search, "full-text")
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("status reports null search when no database was opened", () => {
  // A home whose database cannot be opened (a non-database file sits at the
  // path): the open fails, the tail degrades to empty, and the mode is null.
  const home = tempHome()
  try {
    fs.writeFileSync(join(home, "turnstile.db"), "not a database")
    const r = spawnSync(process.execPath, [statusScript, "--json"], {
      env: { ...process.env, TURNSTILE_HOME: home },
      encoding: "utf8",
    })
    assert.equal(r.status, 0)
    const doc = JSON.parse(r.stdout) as { data: { search: string | null } }
    assert.equal(doc.data.search, null)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
