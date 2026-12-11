/**
 * @fileoverview Pins the scripts-side database open to the shared sources:
 * `scripts/db.mjs` (the plain-JS open bootstrap, the scripts-side twin of
 * `src/journal/db.ts`'s open) must apply the DDL from the shared
 * `src/journal/schema.mjs` (one source, no mirror, no sync test) and hand
 * out the same storage port (`src/journal/db-store.mjs`) the TS side uses,
 * so scripts and plugin share one query implementation. The home-resolution
 * chain the scripts share is pinned against `journal-read.mjs`'s
 * `resolveHome` (the canonical script-side copy the migration engine
 * imports) and the canonical TS defaults.
 */

import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { readFileSync } from "node:fs"
import * as fs from "node:fs"
import * as os from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, test } from "node:test"
import { defaultTurnstileHome as tsDefaultTurnstileHome } from "../../src/journal/journal.ts"
import {
  defaultMetricsDir as tsDefaultMetricsDir,
  legacyDefaultMetricsDir as tsLegacyDefaultMetricsDir,
} from "../../src/journal/journal.ts"
import { SCHEMA_VERSION } from "../../src/journal/schema.mjs"
import { DEFAULT_EPOCH_ENTRIES as tsDefaultEpochEntries } from "../../src/util/types.ts"

/** The script-side open surface (plain JS, imported dynamically). */
interface ScriptsDb {
  dbPathFor(env: Record<string, string | undefined>, home?: string): string
  openScriptsDatabase(
    env: Record<string, string | undefined>,
    home?: string,
  ): { dbPath: string; store: ScriptsStore; close(): void }
  appendChainedEntry(
    store: ScriptsStore,
    harness: string,
    family: string,
    entry: Record<string, unknown>,
    epochEntries?: number,
  ): { ts: string; seq: number } | null
}
/** The storage port shape the scripts-side open hands out. */
interface ScriptsStore {
  readEntries(filter?: unknown): unknown[]
}
const scriptsDbPath = new URL("../../scripts/db.mjs", import.meta.url).href
const scriptsDbModule: unknown = await import(scriptsDbPath)
const scriptsDb = scriptsDbModule as ScriptsDb

/** The script-side home/config resolvers (plain JS, imported dynamically). */
interface JournalRead {
  defaultMetricsDir(env: Record<string, string | undefined>): string
  isExplicitHome(env: Record<string, string | undefined>): boolean
}
const journalReadPath = new URL("../../scripts/journal-read.mjs", import.meta.url).href
const journalReadModule: unknown = await import(journalReadPath)
const journalRead = journalReadModule as JournalRead

/** The script-side shared folds (plain JS, imported dynamically). */
interface JournalFold {
  DEFAULT_EPOCH_ENTRIES: number
  resolveReplayTailLines(value: unknown): number
  resolveConfig(
    env: Record<string, string | undefined>,
    tailFlag: number | null,
  ): {
    home: string
    tailLines: number
    reviewerAgent: string
    epochEntries: number
  }
}
const journalFoldPath = new URL("../../scripts/journal-fold.mjs", import.meta.url).href
const journalFoldModule: unknown = await import(journalFoldPath)
const journalFold = journalFoldModule as JournalFold

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..")

/** The sandboxed environment the canonical value is computed against. */
const SANDBOX_ENV: Record<string, string | undefined> = {
  HOME: "/home/sandboxed",
  XDG_DATA_HOME: "/data/sandboxed",
}
/** A sandbox dir for the script-chain fixtures. */
const sandboxDir = fs.mkdtempSync(join(os.tmpdir(), "turnstile-script-chain-"))
/** A config path that never exists: isolates the script chain's file layer. */
const noUserConfig = join(sandboxDir, "no-user-layer.json")

/** Reads a script's source text. */
function readSource(name: string): string {
  return readFileSync(join(repoRoot, "scripts", name), "utf8")
}

describe("script default-turnstile-home copies", () => {
  test("the canonical default resolves to `<HOME>/.turnstile` (XDG ignored)", () => {
    assert.equal(tsDefaultTurnstileHome(SANDBOX_ENV), "/home/sandboxed/.turnstile")
  })

  test("the canonical default metrics home resolves to `<XDG base>/turnstile`", () => {
    assert.equal(tsDefaultMetricsDir(SANDBOX_ENV), "/data/sandboxed/turnstile")
  })

  test("the canonical legacy default resolves to `<XDG base>/opencode/metrics`", () => {
    assert.equal(tsLegacyDefaultMetricsDir(SANDBOX_ENV), "/data/sandboxed/opencode/metrics")
  })
  test("the canonical default ignores a relative HOME and falls back to the OS home", () => {
    const dir = tsDefaultTurnstileHome({ TURNSTILE_HOME: undefined, HOME: "relative/home" })
    assert.ok(dir.endsWith(".turnstile"))
  })
  test("the canonical legacy resolvers ignore a relative XDG base and fall back to HOME", () => {
    const env = { HOME: "/home/sandboxed", XDG_DATA_HOME: "relative/xdg" }
    assert.equal(tsLegacyDefaultMetricsDir(env), "/home/sandboxed/.local/share/opencode/metrics")
  })
  test("the canonical legacy resolvers fall back to the OS home without HOME", () => {
    const dir = tsLegacyDefaultMetricsDir({ XDG_DATA_HOME: undefined, HOME: "relative/home" })
    assert.ok(dir.endsWith("opencode/metrics"))
  })
  test("the script home chain prefers TURNSTILE_HOME over the deprecated alias", () => {
    const env = {
      TURNSTILE_CONFIG: noUserConfig,
      TURNSTILE_HOME: "/home/first",
      TURNSTILE_METRICS_DIR: "/home/second",
    }
    assert.equal(journalFold.resolveConfig(env, null).home, "/home/first")
  })
  test("the script home chain falls through to the deprecated alias", () => {
    const env = { TURNSTILE_CONFIG: noUserConfig, TURNSTILE_METRICS_DIR: "/home/legacy" }
    assert.equal(journalFold.resolveConfig(env, null).home, "/home/legacy")
  })
  test("the script home chain honors a config home key", () => {
    const cfg = join(sandboxDir, "home-key.json")
    fs.writeFileSync(cfg, JSON.stringify({ home: "/home/from-config" }))
    const env = { TURNSTILE_CONFIG: cfg }
    assert.equal(journalFold.resolveConfig(env, null).home, "/home/from-config")
  })
  test("the script home chain falls back to ~/.turnstile without XDG", () => {
    const env = {
      TURNSTILE_CONFIG: noUserConfig,
      HOME: "/home/sandboxed",
      XDG_DATA_HOME: undefined,
    }
    assert.equal(journalFold.resolveConfig(env, null).home, "/home/sandboxed/.turnstile")
  })
  test("journal-read's default-home copy resolves like the canonical source", () => {
    assert.equal(journalRead.defaultMetricsDir(SANDBOX_ENV), tsDefaultTurnstileHome(SANDBOX_ENV))
  })
  test("isExplicitHome treats TURNSTILE_HOME, the alias, and config home as explicit", () => {
    assert.ok(journalRead.isExplicitHome({ TURNSTILE_HOME: "/any" }))
    assert.ok(journalRead.isExplicitHome({ TURNSTILE_METRICS_DIR: "/any" }))
    const cfg = join(sandboxDir, "explicit-home.json")
    fs.writeFileSync(cfg, JSON.stringify({ home: "/any" }))
    assert.ok(journalRead.isExplicitHome({ TURNSTILE_CONFIG: cfg }))
    assert.ok(!journalRead.isExplicitHome({ TURNSTILE_CONFIG: noUserConfig }))
  })
})

describe("the script config chain resolves the layered keys", () => {
  /** A sandbox home whose database the tests seed directly. */
  function dbHome(): string {
    return fs.mkdtempSync(join(os.tmpdir(), "turnstile-script-cfg-"))
  }

  /**
   * Seeds one user-scope config row into the home's journal database (raw
   * SQL: the read port exposes configRows only, and the test writes the
   * layer the `config set` surface would).
   * @param home The turnstile home with an initialized database.
   * @param key The config key.
   * @param value The JSON-serialized value.
   */
  function seedConfigRow(home: string, key: string, value: string): void {
    const db = new DatabaseSync(join(home, "turnstile.db"))
    try {
      db.prepare(
        "INSERT INTO config (scope, key, value, layer, updated_at) VALUES ('user', ?, ?, 'db', ?)",
      ).run(key, value, new Date().toISOString())
    } finally {
      db.close()
    }
  }

  test("the scripts' epoch-cadence default mirrors the canonical config default", () => {
    assert.equal(journalFold.DEFAULT_EPOCH_ENTRIES, tsDefaultEpochEntries)
  })

  test("a populated config table replaces the user config file", () => {
    const home = dbHome()
    try {
      scriptsDb.openScriptsDatabase({ TURNSTILE_HOME: home }).close()
      seedConfigRow(home, "replayTailLines", "50")
      const cfg = join(sandboxDir, "file-layer.json")
      fs.writeFileSync(cfg, JSON.stringify({ replayTailLines: 90 }))
      const resolved = journalFold.resolveConfig(
        { TURNSTILE_HOME: home, TURNSTILE_CONFIG: cfg },
        null,
      )
      assert.equal(resolved.tailLines, 50, "the DB layer wins over the user file")
      assert.equal(resolved.epochEntries, tsDefaultEpochEntries)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  test("an empty config table falls back to the file layer", () => {
    const home = dbHome()
    try {
      scriptsDb.openScriptsDatabase({ TURNSTILE_HOME: home }).close()
      const cfg = join(sandboxDir, "file-layer-fallback.json")
      fs.writeFileSync(
        cfg,
        JSON.stringify({ replayTailLines: 90, agents: { reviewer: "auditor" } }),
      )
      const resolved = journalFold.resolveConfig(
        { TURNSTILE_HOME: home, TURNSTILE_CONFIG: cfg },
        null,
      )
      assert.equal(resolved.tailLines, 90)
      assert.equal(resolved.reviewerAgent, "auditor")
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  test("an unopenable database fails open to the file layer", () => {
    const home = dbHome()
    try {
      scriptsDb.openScriptsDatabase({ TURNSTILE_HOME: home }).close()
      seedConfigRow(home, "replayTailLines", "50")
      const dbPath = join(home, "turnstile.db")
      fs.chmodSync(dbPath, 0o000)
      const cfg = join(sandboxDir, "file-layer-unopenable.json")
      fs.writeFileSync(cfg, JSON.stringify({ replayTailLines: 90 }))
      try {
        const resolved = journalFold.resolveConfig(
          { TURNSTILE_HOME: home, TURNSTILE_CONFIG: cfg },
          null,
        )
        assert.equal(resolved.tailLines, 90, "the unreadable DB layer fails open to the file")
      } finally {
        fs.chmodSync(dbPath, 0o644)
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  test("the epoch cadence resolves from the same layered config", () => {
    const home = dbHome()
    try {
      scriptsDb.openScriptsDatabase({ TURNSTILE_HOME: home }).close()
      seedConfigRow(home, "tamperEvidence", JSON.stringify({ epochEntries: 64 }))
      const resolved = journalFold.resolveConfig({ TURNSTILE_HOME: home }, null)
      assert.equal(resolved.epochEntries, 64)
      // Junk falls back to the canonical default, same as the tail bound.
      const junk = journalFold.resolveConfig({ TURNSTILE_CONFIG: noUserConfig }, null)
      assert.equal(junk.epochEntries, tsDefaultEpochEntries)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  test("junk epochEntries values resolve the canonical default", () => {
    // docstring: the cadence validator accepts only a positive integer, so 0
    // (which would close every epoch), a negative number, and a non-numeric
    // string seeded into the DB config layer each resolve the 512 default
    // instead of disabling or corrupting the epoch close.
    for (const junk of [0, -4, "many"]) {
      const home = dbHome()
      try {
        scriptsDb.openScriptsDatabase({ TURNSTILE_HOME: home }).close()
        seedConfigRow(home, "tamperEvidence", JSON.stringify({ epochEntries: junk }))
        const resolved = journalFold.resolveConfig({ TURNSTILE_HOME: home }, null)
        assert.equal(resolved.epochEntries, 512, `junk value ${JSON.stringify(junk)}`)
      } finally {
        fs.rmSync(home, { recursive: true, force: true })
      }
    }
  })

  test("junk replayTailLines values resolve the default tail bound", () => {
    // docstring: the tail validator has the same positive-integer-only
    // branch as the cadence: junk seeded into the DB config layer resolves
    // the 2000 default, and the direct resolver rejects the same junk.
    for (const junk of [0, -10, "recent"]) {
      const home = dbHome()
      try {
        scriptsDb.openScriptsDatabase({ TURNSTILE_HOME: home }).close()
        seedConfigRow(home, "replayTailLines", JSON.stringify(junk))
        const resolved = journalFold.resolveConfig({ TURNSTILE_HOME: home }, null)
        assert.equal(resolved.tailLines, 2000, `junk value ${JSON.stringify(junk)}`)
      } finally {
        fs.rmSync(home, { recursive: true, force: true })
      }
    }
    for (const junk of [0, -1, "x", 1.5, null]) {
      assert.equal(journalFold.resolveReplayTailLines(junk), 2000, `direct ${JSON.stringify(junk)}`)
    }
  })
})

describe("the scripts-side database open uses the shared sources", () => {
  test("scripts/db.mjs imports the shared DDL and the shared storage port", () => {
    const source = readSource("db.mjs")
    assert.match(
      source,
      /from "\.\.\/src\/journal\/schema\.mjs"/,
      "the DDL comes from the shared schema module (one source, no mirror)",
    )
    assert.match(
      source,
      /createDbStore.*from "\.\.\/src\/journal\/db-store\.mjs"/s,
      "the port adapter is the same one the TS side uses",
    )
    assert.doesNotMatch(
      source,
      /CREATE TABLE/,
      "no local DDL copy: the statements live in schema.mjs only",
    )
  })

  test("openScriptsDatabase creates a database stamped with the shared schema version", () => {
    const home = fs.mkdtempSync(join(os.tmpdir(), "turnstile-scripts-db-"))
    const opened = scriptsDb.openScriptsDatabase({ TURNSTILE_HOME: home })
    try {
      assert.equal(opened.dbPath, join(home, "turnstile.db"))
      assert.ok(fs.existsSync(opened.dbPath), "the open creates the database file")
      // The store is the shared port: entries read back through it.
      assert.deepEqual(opened.store.readEntries({}), [])
      // The schema version stamp is the shared module's value.
      const db = new DatabaseSync(opened.dbPath, { readOnly: true })
      try {
        const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
          value: string
        }
        assert.equal(row.value, String(SCHEMA_VERSION))
      } finally {
        db.close()
      }
    } finally {
      opened.close()
    }
  })

  test("dbPathFor joins the shared database file name under the resolved home", () => {
    assert.equal(scriptsDb.dbPathFor({ TURNSTILE_HOME: "/home/first" }), "/home/first/turnstile.db")
    assert.equal(scriptsDb.dbPathFor({}, "/home/explicit"), "/home/explicit/turnstile.db")
  })

  test("the chained-append default cadence comes from the shared constant", () => {
    // The plugin's journaler closes epochs at the configured
    // `tamperEvidence.epochEntries`; the script-side twin's default must be
    // the shared config resolver's constant, not a local copy.
    const source = readSource("db.mjs")
    assert.match(
      source,
      /DEFAULT_EPOCH_ENTRIES.*from "\.\/journal-fold\.mjs"/s,
      "the cadence default comes from the shared config resolver's constant",
    )
  })

  test("appendChainedEntry closes an epoch at the configured cadence", () => {
    // docstring: the epoch close is behavioral, not just a source shape:
    // with a cadence of 4, five appended data rows produce exactly one
    // chained `chain-epoch` row (the fourth append closes the epoch, the
    // fifth opens the next one).
    const home = fs.mkdtempSync(join(os.tmpdir(), "turnstile-epoch-close-"))
    try {
      const opened = scriptsDb.openScriptsDatabase({ TURNSTILE_HOME: home })
      for (let i = 0; i < 5; i++) {
        const appended = scriptsDb.appendChainedEntry(
          opened.store,
          "test-harness",
          "shared",
          { type: "dispatch", sessionID: "s1", n: i },
          4,
        )
        assert.ok(appended, `append ${i} succeeded`)
      }
      opened.close()
      const db = new DatabaseSync(join(home, "turnstile.db"), { readOnly: true })
      try {
        const row = db
          .prepare("SELECT COUNT(*) AS n FROM entries WHERE type = 'chain-epoch'")
          .get() as { n: number }
        assert.equal(row.n, 1, "exactly one epoch closed at cadence 4 over five rows")
      } finally {
        db.close()
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})

describe("badge staleness rule mirrors", () => {
  // The CI posting job and the local `--emit-if-stale` rule must agree on
  // the walk-back parameters: the same commit bound and the same
  // evidence-only prefix. A divergence costs at worst a spurious emit or a
  // spurious CI notice, never a false "fresh", but the parameters are pinned
  // here so the two copies cannot drift silently.
  const workflow = readFileSync(
    join(repoRoot, ".github", "workflows", "turnstile-evidence.yml"),
    "utf8",
  )
  const emitter = readSource("evidence.mjs")

  test("both copies bound the walk-back at 100 commits", () => {
    assert.match(workflow, /MAX_WALK = 100/, "the workflow walk bound")
    assert.match(emitter, /const MAX_WALK = 100/, "the emitter walk bound")
  })

  test("both copies use the .turnstile/ evidence-only prefix", () => {
    assert.match(workflow, /startsWith\("\.turnstile\/"\)/, "the workflow evidence prefix")
    assert.match(emitter, /EVIDENCE_PREFIX = "\.turnstile\/"/, "the emitter evidence prefix")
  })

  test("the CI evidence-only predicate keeps the < 300 file-count cap", () => {
    // GitHub caps a commit's file list at 300 entries; a full list cannot
    // prove a commit is evidence-only, so the predicate must keep rejecting
    // it (conservative: the badge reads stale rather than wrongly fresh).
    assert.match(workflow, /files\.length < 300/, "the GitHub files-list cap guard")
  })
})
