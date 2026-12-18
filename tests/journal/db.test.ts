/**
 * @fileoverview Tests for the database open boundary in
 * `src/journal/db.ts`: fresh open applies the shared DDL and stamps the
 * schema version, a mismatched schema version is a hard stop with an
 * actionable error, a stamped file whose table shapes disagree with the
 * DDL is refused by the shape guard, the FTS triggers follow the capability
 * probe, and data survives a close and reopen.
 */

import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"

import { closeDatabase, openDatabase } from "../../src/journal/db.ts"
import { CORE_TABLE_COLUMNS, SCHEMA_VERSION } from "../../src/journal/schema.mjs"
import { UPGRADE_STEPS } from "../../src/journal/schema-upgrade.mjs"
import type { NewEntry } from "../../src/journal/store.ts"
/** The oldest stamped version an in-place upgrade can start from. */
const OLDEST_UPGRADEABLE = UPGRADE_STEPS[0]!.from

/** Creates an isolated temp directory for one test's database file. */
function scratch(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-db-test-"))
}

/**
 * Builds the shape-mismatch fixture: a database this build opened and
 * stamped, whose `evidence` table is then swapped for the pre-v4 shape
 * through a raw second connection. The stamp says this build's version;
 * the columns say an older DDL wrote the table.
 * @param file The database file path.
 */
function buildHybrid(file: string): void {
  closeDatabase(openDatabase(file))
  const raw = new DatabaseSync(file)
  try {
    raw.exec("DROP TABLE evidence")
    raw.exec(`CREATE TABLE evidence (harness TEXT NOT NULL, session_id TEXT NOT NULL,
      bundle_id TEXT NOT NULL, created_at TEXT NOT NULL, committed_at TEXT, pushed_at TEXT,
      doc TEXT NOT NULL, PRIMARY KEY (harness, session_id, bundle_id))`)
  } finally {
    raw.close()
  }
}

/** Asserts the thrown error is the shape guard's actionable refusal. */
function assertShapeRefusal(err: Error): boolean {
  assert.match(err.message, /stamp and the tables disagree/)
  assert.match(err.message, /recorded_at/)
  assert.match(err.message, /Move or delete the file/)
  return true
}

/** A minimal valid new-entry row for store-level writes. */
function entry(payload: string, prevHash = "", hash = "h"): NewEntry {
  return {
    harness: "opencode",
    family: "shared",
    ts: "2026-01-01T00:00:00.000Z",
    type: "setup",
    payload,
    prevHash,
    hash,
  }
}

test("fresh open applies the DDL and stamps the schema version", () => {
  const dir = scratch()
  const opened = openDatabase(path.join(dir, "turnstile.db"))
  try {
    assert.equal(opened.store.getMeta("schema_version"), String(SCHEMA_VERSION))
    // The core tables answer queries, and the probed FTS capability is on.
    assert.deepEqual(opened.store.readEntries(), [])
    assert.equal(opened.store.capabilities.fullTextSearch, true)
    assert.deepEqual(opened.store.listFamilies(), [])
  } finally {
    closeDatabase(opened)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a fresh database's evidence table records the emit, not a git lifecycle", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  closeDatabase(openDatabase(file))
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const cols = db.prepare("PRAGMA table_info(evidence)").all() as { name: string }[]
    assert.deepEqual(cols.map((c) => c.name).sort(), [
      "bundle_id",
      "created_at",
      "doc",
      "harness",
      "recorded_at",
      "session_id",
    ])
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("open creates the database file's parent directory", () => {
  const dir = scratch()
  const nested = path.join(dir, "a", "b", "turnstile.db")
  const opened = openDatabase(nested)
  try {
    assert.equal(opened.path, nested)
    assert.ok(fs.existsSync(nested))
  } finally {
    closeDatabase(opened)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a newer schema version is a hard stop with an actionable error", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  const opened = openDatabase(file)
  opened.store.setMeta("schema_version", String(SCHEMA_VERSION + 1))
  closeDatabase(opened)
  assert.throws(
    () => openDatabase(file),
    (err: Error) => {
      assert.match(err.message, /newer than this build/)
      assert.match(err.message, /Upgrade the opencode-turnstile package/)
      assert.match(err.message, new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
      return true
    },
  )
  fs.rmSync(dir, { recursive: true, force: true })
})

test("a version below the oldest upgrade step is a hard stop naming the migrate command", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  const opened = openDatabase(file)
  opened.store.setMeta("schema_version", String(OLDEST_UPGRADEABLE - 1))
  closeDatabase(opened)
  assert.throws(
    () => openDatabase(file),
    (err: Error) => {
      assert.match(err.message, /cannot read/)
      assert.match(err.message, /opencode-turnstile migrate/)
      return true
    },
  )
  fs.rmSync(dir, { recursive: true, force: true })
})

test("an unparseable schema version is a hard stop", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  const opened = openDatabase(file)
  opened.store.setMeta("schema_version", "not-a-version")
  closeDatabase(opened)
  assert.throws(() => openDatabase(file), /cannot read/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test("a read-only open serves reads without writing and refuses a versionless file", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  // A read-only open of an existing database answers reads through the port.
  const opened = openDatabase(file)
  opened.store.setMeta("marker", "kept")
  closeDatabase(opened)
  const peek = openDatabase(file, { readOnly: true })
  try {
    assert.equal(peek.store.getMeta("marker"), "kept")
    assert.deepEqual(peek.store.readEntries(), [])
    assert.equal(peek.store.capabilities.fullTextSearch, false)
  } finally {
    closeDatabase(peek)
  }
  // A versionless file (a foreign or interrupted init) is refused: the
  // read-only open cannot initialize it, and the handle is closed on the
  // failure path.
  const raw = new DatabaseSync(path.join(dir, "bare.db"))
  raw.exec("CREATE TABLE other (x TEXT)")
  raw.close()
  assert.throws(
    () => openDatabase(path.join(dir, "bare.db"), { readOnly: true }),
    /no schema version/,
  )
  // A missing file is never created by a read-only open.
  assert.throws(
    () => openDatabase(path.join(dir, "absent.db"), { readOnly: true }),
    () => !fs.existsSync(path.join(dir, "absent.db")),
  )
  fs.rmSync(dir, { recursive: true, force: true })
})

test("a read-only open of an upgradeable older version names the one-time upgrade, not move-or-delete", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  // A healthy database stamped with the oldest upgradeable version is
  // refused by a read-only open (it cannot run the upgrade writes), but the
  // message names the one-time upgrade action instead of move-or-delete:
  // any read-write turnstile open upgrades the file in place.
  const opened = openDatabase(file)
  opened.store.setMeta("schema_version", String(OLDEST_UPGRADEABLE))
  closeDatabase(opened)
  assert.throws(
    () => openDatabase(file, { readOnly: true }),
    (err: Error) => {
      assert.match(err.message, /read-only/)
      assert.match(err.message, /Run any turnstile session or command once/)
      assert.doesNotMatch(err.message, /Move or delete the file/)
      return true
    },
  )
  // The refused open left the file untouched: a read-write open upgrades it.
  const upgraded = openDatabase(file)
  try {
    assert.equal(upgraded.store.getMeta("schema_version"), String(SCHEMA_VERSION))
  } finally {
    closeDatabase(upgraded)
  }
  fs.rmSync(dir, { recursive: true, force: true })
})
test("a meta table without a version row recovers as a fresh init", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  // Simulate an init interrupted after the meta table was created but
  // before the version was stamped: a raw handle builds the fixture.
  const raw = new DatabaseSync(file)
  raw.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
  raw.close()
  const opened = openDatabase(file)
  try {
    assert.equal(opened.store.getMeta("schema_version"), String(SCHEMA_VERSION))
    assert.deepEqual(opened.store.readEntries(), [])
  } finally {
    closeDatabase(opened)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("close and reopen keeps data and does not re-init", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  const first = openDatabase(file)
  first.store.withImmediateWrite((tx) => {
    tx.insertEntry(entry(JSON.stringify({ n: 1 })))
  })
  closeDatabase(first)
  const second = openDatabase(file)
  try {
    const rows = second.store.readEntries()
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.seq, 1)
    assert.equal(second.store.getMeta("schema_version"), String(SCHEMA_VERSION))
  } finally {
    closeDatabase(second)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a passing FTS probe creates the index triggers: inserts are searchable", () => {
  const dir = scratch()
  const opened = openDatabase(path.join(dir, "turnstile.db"))
  try {
    opened.store.withImmediateWrite((tx) => {
      tx.insertEntry(entry(JSON.stringify({ body: "xylophone rehearsal note" })))
    })
    const hits = opened.store.searchText("xylophone")
    assert.equal(hits.length, 1)
    assert.equal(JSON.parse(hits[0]?.payload ?? "{}").body, "xylophone rehearsal note")
  } finally {
    closeDatabase(opened)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a failing FTS probe skips the triggers and degrades search to a scan", () => {
  const dir = scratch()
  const opened = openDatabase(path.join(dir, "turnstile.db"), { ftsProbe: () => false })
  try {
    assert.equal(opened.store.capabilities.fullTextSearch, false)
    // Inserts succeed: no trigger can reference a missing FTS table.
    opened.store.withImmediateWrite((tx) => {
      tx.insertEntry(entry(JSON.stringify({ body: "xylophone rehearsal note" })))
    })
    const hits = opened.store.searchText("rehearsal")
    assert.equal(hits.length, 1)
  } finally {
    closeDatabase(opened)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a non-positive busyTimeoutMs is rejected before the file is opened", () => {
  const dir = scratch()
  assert.throws(
    () => openDatabase(path.join(dir, "t.db"), { busyTimeoutMs: 0 }),
    /positive integer/,
  )
  assert.throws(
    () => openDatabase(path.join(dir, "t.db"), { busyTimeoutMs: 1.5 }),
    /positive integer/,
  )
  fs.rmSync(dir, { recursive: true, force: true })
})

test("reopening a no-FTS database under an FTS runtime repairs the index and backfills", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  const degraded = openDatabase(file, { ftsProbe: () => false })
  degraded.store.withImmediateWrite((tx) => {
    tx.insertEntry(entry(JSON.stringify({ body: "xylophone rehearsal note" })))
  })
  closeDatabase(degraded)
  const repaired = openDatabase(file)
  try {
    assert.equal(repaired.store.capabilities.fullTextSearch, true)
    // The backfill indexed the row written before the repair.
    const hits = repaired.store.searchText("xylophone")
    assert.equal(hits.length, 1)
    // The triggers now exist: new inserts are indexed too.
    repaired.store.withImmediateWrite((tx) => {
      tx.insertEntry(entry(JSON.stringify({ body: "second glockenspiel note" })))
    })
    assert.equal(repaired.store.searchText("glockenspiel").length, 1)
  } finally {
    closeDatabase(repaired)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("reopening an FTS database under a no-FTS runtime degrades without error", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  const indexed = openDatabase(file)
  indexed.store.withImmediateWrite((tx) => {
    tx.insertEntry(entry(JSON.stringify({ body: "xylophone rehearsal note" })))
  })
  closeDatabase(indexed)
  const degraded = openDatabase(file, { ftsProbe: () => false })
  try {
    assert.equal(degraded.store.capabilities.fullTextSearch, false)
    assert.equal(degraded.store.searchText("rehearsal").length, 1)
  } finally {
    closeDatabase(degraded)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a foreign SQLite file with its own tables is refused, not adopted", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  const raw = new DatabaseSync(file)
  raw.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)")
  raw.close()
  assert.throws(
    () => openDatabase(file),
    (err: Error) => {
      assert.match(err.message, /not a turnstile database/)
      assert.match(err.message, /notes/)
      return true
    },
  )
  fs.rmSync(dir, { recursive: true, force: true })
})

test("a corrupted version stamp that prefix-parses is a hard stop", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  const opened = openDatabase(file)
  opened.store.setMeta("schema_version", `${SCHEMA_VERSION}abc`)
  closeDatabase(opened)
  assert.throws(() => openDatabase(file), /cannot read/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test("deleting a source row removes it from the search index", () => {
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  const opened = openDatabase(file)
  try {
    opened.store.withImmediateWrite((tx) => {
      tx.insertEntry(entry(JSON.stringify({ body: "ephemeral xylophone note" })))
      tx.insertEntry(entry(JSON.stringify({ body: "durable glockenspiel note" }), "h", "h2"))
    })
    assert.equal(opened.store.searchText("xylophone").length, 1)
    // Delete one source row through a raw second connection: the delete
    // trigger must remove it from the FTS index.
    const raw = new DatabaseSync(file)
    try {
      raw.prepare("DELETE FROM entries WHERE hash = ?").run("h")
    } finally {
      raw.close()
    }
    assert.equal(opened.store.searchText("xylophone").length, 0)
    assert.equal(opened.store.searchText("glockenspiel").length, 1)
  } finally {
    closeDatabase(opened)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a stamped database with old evidence columns is refused with the shape message", () => {
  // The hybrid fixture: the version stamp says this build, the evidence
  // table says the pre-v4 DDL. The open must hard-stop instead of failing
  // later with a silent "no column named" write error.
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  try {
    buildHybrid(file)
    assert.throws(() => openDatabase(file), assertShapeRefusal)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a stamped database missing a core table is refused", () => {
  // A dropped table reads as an empty column list, which also mismatches
  // the derived map: the guard names the missing table.
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  try {
    closeDatabase(openDatabase(file))
    const raw = new DatabaseSync(file)
    try {
      raw.exec("DROP TABLE anchors")
    } finally {
      raw.close()
    }
    assert.throws(
      () => openDatabase(file),
      (err: Error) => {
        assert.match(err.message, /stamp and the tables disagree/)
        assert.match(err.message, /anchors/)
        return true
      },
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("a read-only open refuses a shape mismatch", () => {
  // The read-only peek runs the same guard: a migration dry run must not
  // serve reads from a file whose stamp and tables disagree.
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  try {
    buildHybrid(file)
    assert.throws(() => openDatabase(file, { readOnly: true }), assertShapeRefusal)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("the derived column map matches every fresh table's actual columns", () => {
  // Pins the CORE_TABLE_COLUMNS parser against the real DDL: a fresh init's
  // PRAGMA table_info must name exactly the derived columns, in order, for
  // every core table.
  const dir = scratch()
  const file = path.join(dir, "turnstile.db")
  try {
    closeDatabase(openDatabase(file))
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      for (const [table, expected] of Object.entries(CORE_TABLE_COLUMNS)) {
        const actual = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
          (c) => c.name,
        )
        assert.deepEqual(actual, expected, `table ${table}`)
      }
    } finally {
      db.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
