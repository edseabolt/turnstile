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
import { execFileSync } from "node:child_process"
import { DatabaseSync } from "node:sqlite"
import { readFileSync } from "node:fs"
import * as fs from "node:fs"
import * as os from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, test } from "node:test"
import {
  defaultTurnstileHome as tsDefaultTurnstileHome,
  resolveDbHome,
} from "../../src/journal/journal.ts"
import { loadConfig } from "../../src/config/config.ts"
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
  setMeta(key: string, value: string): void
}
const scriptsDbPath = new URL("../../scripts/db.mjs", import.meta.url).href
const scriptsDbModule: unknown = await import(scriptsDbPath)
const scriptsDb = scriptsDbModule as ScriptsDb

/** The script-side home/config resolvers (plain JS, imported dynamically). */
interface JournalRead {
  configFileHome(env: Record<string, string | undefined>): string | null
  defaultMetricsDir(env: Record<string, string | undefined>): string
  isExplicitHome(env: Record<string, string | undefined>): boolean
  resolveHome(env: Record<string, string | undefined>): string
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
  test("the script home chain ignores a config home key", () => {
    const cfg = join(sandboxDir, "home-key.json")
    fs.writeFileSync(cfg, JSON.stringify({ home: "/home/from-config" }))
    const env = { TURNSTILE_CONFIG: cfg, HOME: "/home/sandboxed" }
    assert.equal(journalFold.resolveConfig(env, null).home, "/home/sandboxed/.turnstile")
  })
  test("the script home chain falls back to ~/.turnstile without XDG", () => {
    const env = {
      TURNSTILE_CONFIG: noUserConfig,
      HOME: "/home/sandboxed",
      XDG_DATA_HOME: undefined,
    }
    assert.equal(journalFold.resolveConfig(env, null).home, "/home/sandboxed/.turnstile")
  })
  test("resolveHome matches the loaded runtime resolution for every env shape", () => {
    const sandbox = fs.mkdtempSync(join(os.tmpdir(), "turnstile-pair-"))
    const shapes: Array<Record<string, string | undefined>> = [
      { TURNSTILE_CONFIG: noUserConfig, HOME: sandbox },
      { TURNSTILE_CONFIG: noUserConfig, HOME: sandbox, TURNSTILE_HOME: join(sandbox, "pinned") },
      {
        TURNSTILE_CONFIG: noUserConfig,
        HOME: sandbox,
        TURNSTILE_METRICS_DIR: join(sandbox, "alias"),
      },
      {
        TURNSTILE_CONFIG: noUserConfig,
        HOME: sandbox,
        TURNSTILE_HOME: join(sandbox, "pinned-both"),
        TURNSTILE_METRICS_DIR: join(sandbox, "alias-both"),
      },
    ]
    for (const env of shapes) {
      assert.equal(journalRead.resolveHome(env), resolveDbHome(loadConfig(env).config, env))
    }
  })
  test("configFileHome reads the file home the runtime refuses to honor", () => {
    const withHome = join(sandboxDir, "cfg-file-home.json")
    fs.writeFileSync(withHome, JSON.stringify({ home: "/home/from-config" }))
    assert.equal(journalRead.configFileHome({ TURNSTILE_CONFIG: withHome }), "/home/from-config")
    const withMetrics = join(sandboxDir, "cfg-file-metrics.json")
    fs.writeFileSync(withMetrics, JSON.stringify({ metricsDir: "/home/legacy-metrics" }))
    assert.equal(
      journalRead.configFileHome({ TURNSTILE_CONFIG: withMetrics }),
      "/home/legacy-metrics",
    )
    const relative = join(sandboxDir, "cfg-relative-home.json")
    fs.writeFileSync(relative, JSON.stringify({ home: "relative/home" }))
    assert.equal(journalRead.configFileHome({ TURNSTILE_CONFIG: relative }), null)
    assert.equal(journalRead.configFileHome({ TURNSTILE_CONFIG: noUserConfig }), null)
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

  test("openScriptsDatabase upgrades a database stamped with an older upgradeable version", () => {
    // docstring: the scripts-side open runs the shared version gate and the
    // in-place upgrade before the shape guard, the same admission the
    // plugin-side open takes: a database stamped with an upgradeable older
    // version is upgraded and re-stamped on open, never refused with
    // move-or-delete guidance.
    const home = fs.mkdtempSync(join(os.tmpdir(), "turnstile-scripts-db-upgrade-"))
    try {
      const opened = scriptsDb.openScriptsDatabase({ TURNSTILE_HOME: home })
      opened.store.setMeta("schema_version", String(SCHEMA_VERSION - 1))
      opened.close()
      const reopened = scriptsDb.openScriptsDatabase({ TURNSTILE_HOME: home })
      try {
        // The stamp is read through a raw connection: the scripts store
        // type exposes setMeta only (the CLI surfaces never read meta).
        const raw = new DatabaseSync(opened.dbPath, { readOnly: true })
        try {
          const row = raw.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
            value: string
          }
          assert.equal(row.value, String(SCHEMA_VERSION), "the open upgrades the stamp")
        } finally {
          raw.close()
        }
      } finally {
        reopened.close()
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  test("openScriptsDatabase refuses a stamped database with mismatched table shapes", () => {
    // docstring: the scripts-side open runs the shared shape guard: a
    // database whose stamp says this build but whose evidence table carries
    // the pre-v4 columns is a hard stop naming both column lists and the
    // move-or-delete fix, so the emitter fails loudly instead of dropping
    // bundle rows with a silent "no column named" error.
    const home = fs.mkdtempSync(join(os.tmpdir(), "turnstile-scripts-db-shape-"))
    const file = join(home, "turnstile.db")
    try {
      scriptsDb.openScriptsDatabase({ TURNSTILE_HOME: home }).close()
      const raw = new DatabaseSync(file)
      try {
        raw.exec("DROP TABLE evidence")
        raw.exec(`CREATE TABLE evidence (harness TEXT NOT NULL, session_id TEXT NOT NULL,
          bundle_id TEXT NOT NULL, created_at TEXT NOT NULL, committed_at TEXT, pushed_at TEXT,
          doc TEXT NOT NULL, PRIMARY KEY (harness, session_id, bundle_id))`)
      } finally {
        raw.close()
      }
      assert.throws(
        () => scriptsDb.openScriptsDatabase({ TURNSTILE_HOME: home }),
        (err: Error) => {
          assert.match(err.message, /stamp and the tables disagree/)
          assert.match(err.message, /recorded_at/)
          assert.match(err.message, /Move or delete the file/)
          return true
        },
      )
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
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

describe("evidence git-hook family", () => {
  // The head-moving hooks must stay thin delegates: the refresh logic lives
  // once in refresh-evidence.sh, so a fix there reaches commit, merge, and
  // rewrite without per-hook copies that can drift.
  const hook = (name: string) => readFileSync(join(repoRoot, "scripts", "git-hooks", name), "utf8")

  test("each head-moving hook delegates to the shared body", () => {
    for (const name of ["post-commit", "post-merge", "post-rewrite"]) {
      const shim = hook(name)
      assert.match(shim, /refresh-evidence\.sh/, `${name} delegates`)
      assert.match(
        shim,
        /\[ -x "\$root\/scripts\/git-hooks\/refresh-evidence\.sh" \] \|\| exit 0/,
        `${name} fails open when the shared body is missing or non-executable`,
      )
    }
  })

  test("the shared body's emitter invocation uses only flags evidence.mjs parses", () => {
    // The hook silences the emitter's output, so a flag typo would fail
    // silently on every commit. The pin parses evidence.mjs's own CLI
    // grammar and holds the hook's argument list against it.
    const body = hook("refresh-evidence.sh")
    const emitter = readSource("evidence.mjs")
    const invocation = body.match(/emit="(node scripts\/evidence\.mjs .+)"/)?.[1]
    assert.ok(invocation, "the hook single-sources the emitter command in a variable")
    const tokens = invocation.replace("node scripts/evidence.mjs", "").trim().split(/\s+/)
    const valueFlags = [...emitter.matchAll(/a === "(--[\w-]+)"\) flags\.\w+ = val\(\)/g)].map(
      (m) => m[1],
    )
    const recognized = [...emitter.matchAll(/a === "(--[\w-]+)"/g)].map((m) => m[1])
    assert.ok(recognized.length > 0, "evidence.mjs's flag grammar was extracted")
    // A value token follows a value flag; the hook passes its own name as a
    // shell-variable expansion (`"$1"`), so a value token may be a quoted
    // shell variable, not only a literal.
    let expectValue = false
    for (const token of tokens) {
      if (expectValue) {
        assert.ok(!token.startsWith("--"), `the value token "${token}" is a value, not a flag`)
        expectValue = false
        continue
      }
      assert.match(token, /^--/, `every hook argument is a flag; got "${token}"`)
      assert.ok(recognized.includes(token), `${token} is a flag evidence.mjs parses`)
      if (valueFlags.includes(token)) expectValue = true
    }
    assert.ok(tokens.includes("--emit-if-stale"), "the emit is staleness-gated")
    assert.ok(tokens.includes("--out"), "the emit names an output path")
    assert.match(body, /--hook \\"\$1\\"/, "the hook names itself to the emitter")
  })

  test("the shared body gates on staleness and guards every in-progress state", () => {
    const body = hook("refresh-evidence.sh")
    assert.match(body, /--emit-if-stale/, "the staleness-gated emit")
    for (const state of ["rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "MERGE_HEAD"])
      assert.match(body, new RegExp(state), `the ${state} guard`)
    assert.match(
      body,
      /"\$1" = "post-merge" \] && \[ "\$state" = "MERGE_HEAD" \] && continue/,
      "MERGE_HEAD is exempted on post-merge only",
    )
    assert.match(
      body,
      /"\$1" = "post-merge" \] && \[ -e "\$gitdir\/MERGE_HEAD" \]; then/,
      "the commit path is skipped on post-merge while MERGE_HEAD exists",
    )
  })

  test("the shared body skips the re-emit while the schema sources are dirty", () => {
    // The dirty-schema skip keeps a mid-implementation change set from
    // firing a hook open whose stamp and DDL disagree; the pin holds the
    // pathspec (schema.mjs and db.mjs only, not the whole tree) and the
    // fail-open exit-with-note shape.
    const body = hook("refresh-evidence.sh")
    assert.match(body, /git status --porcelain -- src\/journal\/schema\.mjs scripts\/db\.mjs/)
    assert.match(body, /skipping the evidence auto-refresh/)
  })

  test("each head-moving hook passes its name to the shared body", () => {
    for (const [name, arg] of [
      ["post-commit", "post-commit"],
      ["post-merge", "post-merge"],
      ["post-rewrite", "post-rewrite"],
    ] as const)
      assert.match(hook(name), new RegExp(`refresh-evidence\\.sh" ${arg}`))
  })

  test("the shared body suppresses a volatile-only refresh on post-merge only", () => {
    const body = hook("refresh-evidence.sh")
    assert.match(body, /-eq 3/, "the volatile-only exit code is handled")
    assert.match(body, /"\$1" = "post-merge"/, "suppression is scoped to post-merge")
    assert.match(
      body,
      /git checkout -- \.turnstile\/evidence\.json \.turnstile\/evidence\.md/,
      "the restore",
    )
    assert.match(body, /pre=\$\(git status --porcelain/, "the pre-emit snapshot guards the restore")
  })

  test("the emitter documents the volatile-only exit", () => {
    const emitter = readSource("evidence.mjs")
    assert.match(emitter, /volatile-only/, "the signal is named")
    assert.match(emitter, /exit 3|return 3/, "the exit code is documented")
  })
})

describe("evidence hook family in a temp repo", () => {
  // The stub emitter stands in for the journal-backed one, which cannot
  // produce a badge in a repo with no turnstile home. What the test proves
  // is the hook contract: fire on commit, stack only on change, terminate
  // on the evidence-only commit. The emitter's own staleness decision stays
  // covered by the evidence-cli suite.
  const STUB_EMITTER = [
    `import { existsSync, mkdirSync, writeFileSync } from "node:fs"`,
    `mkdirSync(".turnstile", { recursive: true })`,
    `if (existsSync(".turnstile/evidence.json")) process.exit(0)`,
    `writeFileSync(".turnstile/evidence.json", '{"stub":true}')`,
    `writeFileSync(".turnstile/evidence.md", "# evidence")`,
    "",
  ].join("\n")

  // A second stub for the suppression scenarios: it writes the badge pair on
  // the first run (exit 0, so the initial badge commit still stacks). When a
  // `.turnstile/volatile` trigger file exists it rewrites only the volatile
  // `generatedAt` field, deletes the trigger, and exits 3, the emitter's
  // volatile-only signal. The trigger keeps the stub's exit-3 arm
  // single-shot: the badge commit the re-stamp stacks fires post-commit
  // again, and without the trigger that nested run exits 0 without
  // modifying anything, so the hook family terminates (the real emitter's
  // loop guard is its journal timestamps, which a stub has none of).
  const VOLATILE_STUB_EMITTER = [
    `import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"`,
    `mkdirSync(".turnstile", { recursive: true })`,
    `if (!existsSync(".turnstile/evidence.json")) {`,
    `  writeFileSync(".turnstile/evidence.json", '{"stub":true}')`,
    `  writeFileSync(".turnstile/evidence.md", "# evidence")`,
    `  process.exit(0)`,
    `}`,
    `if (!existsSync(".turnstile/volatile")) process.exit(0)`,
    `rmSync(".turnstile/volatile")`,
    `const doc = JSON.parse(readFileSync(".turnstile/evidence.json", "utf8"))`,
    `doc.generatedAt = new Date().toISOString()`,
    `writeFileSync(".turnstile/evidence.json", JSON.stringify(doc))`,
    `process.exit(3)`,
    "",
  ].join("\n")

  /** Arms the volatile stub's single exit-3 shot for the next emit run. */
  function armVolatile(repo: string): void {
    fs.writeFileSync(join(repo, ".turnstile", "volatile"), "arm\n")
  }

  /** Creates a temp git repo with the shipped hook family active. */
  function initHookRepo(): string {
    const repo = fs.mkdtempSync(join(os.tmpdir(), "turnstile-hooks-"))
    const run = (args: string[]) => execFileSync("git", args, { cwd: repo })
    run(["init", "-q"])
    run(["config", "user.name", "turnstile test"])
    run(["config", "user.email", "test@turnstile.invalid"])
    run(["config", "core.hooksPath", "scripts/git-hooks"])
    fs.mkdirSync(join(repo, "scripts", "git-hooks"), { recursive: true })
    for (const name of ["post-commit", "post-merge", "post-rewrite", "refresh-evidence.sh"]) {
      const target = join(repo, "scripts", "git-hooks", name)
      fs.copyFileSync(join(repoRoot, "scripts", "git-hooks", name), target)
      fs.chmodSync(target, 0o755)
    }
    return repo
  }

  /** Commits one file, letting the active hooks run. */
  function commitFile(repo: string, name: string): void {
    fs.writeFileSync(join(repo, name), `${name}\n`)
    execFileSync("git", ["add", name], { cwd: repo })
    execFileSync("git", ["commit", "-q", "-m", `add ${name}`], { cwd: repo })
  }

  /** Reads the repo's commit subjects, newest first. */
  function logSubjects(repo: string): string[] {
    const out = execFileSync("git", ["log", "--format=%s"], { cwd: repo, encoding: "utf8" })
    return out.split("\n").filter((line) => line.length > 0)
  }

  /** Counts the badge commits the hook family has stacked so far. */
  function badgeCount(repo: string): number {
    return logSubjects(repo).filter((s) => s === "chore: refresh evidence badge").length
  }

  /**
   * Asserts the badge count is unchanged and HEAD is not a badge commit.
   * @param repo The hook repo.
   * @param before The badge count captured before the operation.
   * @param label A human-readable label for the assertion messages.
   */
  function assertStillQuiet(repo: string, before: number, label: string): void {
    assert.equal(badgeCount(repo), before, `${label} stacks nothing on the fresh path`)
    assert.notEqual(
      logSubjects(repo)[0],
      "chore: refresh evidence badge",
      `${label} leaves HEAD alone`,
    )
  }

  test("the hook family stacks a badge commit when stale and none when fresh", () => {
    const repo = initHookRepo()
    // The second clone for the post-merge step lives in its own temp dir so
    // concurrent runs cannot collide on a fixed sibling path.
    const fork = fs.mkdtempSync(join(os.tmpdir(), "turnstile-hooks-fork-"))
    try {
      fs.writeFileSync(join(repo, "scripts", "evidence.mjs"), STUB_EMITTER)
      commitFile(repo, "a.txt")
      assert.ok(
        logSubjects(repo).includes("chore: refresh evidence badge"),
        "the stale path stacks the evidence-only commit",
      )
      commitFile(repo, "b.txt")
      const subjects = logSubjects(repo)
      assert.equal(
        subjects.filter((subject) => subject === "chore: refresh evidence badge").length,
        1,
        "the fresh path stacks nothing",
      )
      assert.equal(subjects[0], "add b.txt", "the badge commit's own hook run terminates the loop")
      // The remaining head-moving hooks must behave the same: fire, see the
      // fresh badge, stack nothing.
      execFileSync("git", ["commit", "--amend", "--no-edit", "-q"], { cwd: repo })
      assertStillQuiet(repo, 1, "a commit --amend (post-rewrite)")
      execFileSync("git", ["clone", "-q", repo, fork], { cwd: repo })
      execFileSync("git", ["config", "user.name", "turnstile test"], { cwd: fork })
      execFileSync("git", ["config", "user.email", "test@turnstile.invalid"], { cwd: fork })
      fs.writeFileSync(join(fork, "c.txt"), "c.txt\n")
      execFileSync("git", ["add", "c.txt"], { cwd: fork })
      execFileSync("git", ["commit", "-q", "-m", "add c.txt"], { cwd: fork })
      execFileSync("git", ["fetch", "-q", fork], { cwd: repo })
      execFileSync("git", ["merge", "-q", "--ff-only", "FETCH_HEAD"], { cwd: repo })
      assertStillQuiet(repo, 1, "a fast-forward merge (post-merge)")
    } finally {
      fs.rmSync(repo, { recursive: true, force: true })
      fs.rmSync(fork, { recursive: true, force: true })
    }
  })

  test("a dirty schema source prevents the badge commit", () => {
    // The stub emitter must exist for this test to mean anything: the hook
    // body exits before anything else when scripts/evidence.mjs is absent,
    // so without the stub the run would never reach the dirty-schema check
    // and the assertion would pass vacuously. The schema source is committed
    // first and then modified, so the hook sees a tracked modification (` M`)
    // rather than an untracked file: that is the state the production skip
    // guards, and it also keeps the fixture independent of the
    // status.showUntrackedFiles setting.
    const repo = initHookRepo()
    try {
      fs.writeFileSync(join(repo, "scripts", "evidence.mjs"), STUB_EMITTER)
      fs.mkdirSync(join(repo, "src", "journal"), { recursive: true })
      fs.writeFileSync(join(repo, "src", "journal", "schema.mjs"), "export const version = 1\n")
      execFileSync("git", ["add", "src/journal/schema.mjs"], { cwd: repo })
      execFileSync("git", ["commit", "-q", "-m", "add schema"], { cwd: repo })
      const before = badgeCount(repo)
      fs.writeFileSync(join(repo, "src", "journal", "schema.mjs"), "export const dirty = 1\n")
      commitFile(repo, "README.md")
      assertStillQuiet(repo, before, "dirty schema sources skip the refresh")
    } finally {
      fs.rmSync(repo, { recursive: true, force: true })
    }
  })

  test("post-merge restores a volatile-only refresh; post-commit still re-stamps", () => {
    // The stub is committed first, so its own first-write run stacks the
    // initial badge commit (the exit-0 arm). Arming the trigger and
    // committing b.txt fires post-commit with rc 3, which must still
    // re-stamp (that re-stamp keeps multi-commit pull requests non-amber in
    // CI). A fetched commit merged with --ff-only then fires post-merge with
    // rc 3, which must restore instead: no content-free badge commit, no
    // tracked modification, HEAD left at the fetched commit. (A --no-ff
    // merge is covered by the exemption test below: the shared body
    // exempts MERGE_HEAD on post-merge, so the emit runs on that path and
    // the volatile restore applies; a substantive refresh defers because
    // the commit path is skipped while MERGE_HEAD exists.)
    const repo = initHookRepo()
    const fork = fs.mkdtempSync(join(os.tmpdir(), "turnstile-hooks-volatile-"))
    try {
      fs.writeFileSync(join(repo, "scripts", "evidence.mjs"), VOLATILE_STUB_EMITTER)
      execFileSync("git", ["add", "scripts"], { cwd: repo })
      execFileSync("git", ["commit", "-q", "-m", "add stub emitter"], { cwd: repo })
      assert.equal(badgeCount(repo), 1, "the first badge commit stacks (exit-0 arm)")
      commitFile(repo, "a.txt")
      assert.equal(badgeCount(repo), 1, "the fresh path stacks nothing")
      armVolatile(repo)
      commitFile(repo, "b.txt")
      assert.equal(badgeCount(repo), 2, "post-commit keeps the volatile re-stamp")
      execFileSync("git", ["clone", "-q", repo, fork], { cwd: repo })
      execFileSync("git", ["config", "user.name", "turnstile test"], { cwd: fork })
      execFileSync("git", ["config", "user.email", "test@turnstile.invalid"], { cwd: fork })
      fs.writeFileSync(join(fork, "c.txt"), "c.txt\n")
      execFileSync("git", ["add", "c.txt"], { cwd: fork })
      execFileSync("git", ["commit", "-q", "-m", "add c.txt"], { cwd: fork })
      execFileSync("git", ["fetch", "-q", fork], { cwd: repo })
      armVolatile(repo)
      execFileSync("git", ["merge", "-q", "--ff-only", "FETCH_HEAD"], { cwd: repo })
      assert.equal(badgeCount(repo), 2, "post-merge suppresses the volatile refresh")
      assert.equal(logSubjects(repo)[0], "add c.txt", "HEAD is the fetched commit")
      const status = execFileSync("git", ["status", "--porcelain"], {
        cwd: repo,
        encoding: "utf8",
      })
      assert.equal(status, "", "the restore leaves the tree clean")
      // The rewrite path shares the re-stamp: an amend fires post-commit and
      // post-rewrite, and the first hook to run with the armed trigger
      // re-stamps and consumes it, so this leg proves the re-stamp survives
      // the rewrite path (the $1 scoping pin proves the routing).
      armVolatile(repo)
      execFileSync("git", ["commit", "--amend", "--no-edit", "-q"], { cwd: repo })
      assert.equal(badgeCount(repo), 3, "the rewrite path keeps the volatile re-stamp")
      const statusAfterRewrite = execFileSync("git", ["status", "--porcelain"], {
        cwd: repo,
        encoding: "utf8",
      })
      assert.equal(statusAfterRewrite, "", "the rewrite re-stamp leaves the tree clean")
    } finally {
      fs.rmSync(repo, { recursive: true, force: true })
      fs.rmSync(fork, { recursive: true, force: true })
    }
  })

  test("post-merge commits when the badge pair was dirty before the merge", () => {
    // The suppression may only undo the emit's own write, never a
    // pre-existing dirty state: a hand edit to the badge pair before the
    // merge makes the pre-emit snapshot non-empty, so the rc-3 arm refuses
    // suppression and the commit path runs, stacking a badge commit that
    // preserves the hand edit.
    const repo = initHookRepo()
    const fork = fs.mkdtempSync(join(os.tmpdir(), "turnstile-hooks-dirty-"))
    try {
      fs.writeFileSync(join(repo, "scripts", "evidence.mjs"), VOLATILE_STUB_EMITTER)
      execFileSync("git", ["add", "scripts"], { cwd: repo })
      execFileSync("git", ["commit", "-q", "-m", "add stub emitter"], { cwd: repo })
      assert.equal(badgeCount(repo), 1, "the first badge commit stacks (exit-0 arm)")
      execFileSync("git", ["clone", "-q", repo, fork], { cwd: repo })
      execFileSync("git", ["config", "user.name", "turnstile test"], { cwd: fork })
      execFileSync("git", ["config", "user.email", "test@turnstile.invalid"], { cwd: fork })
      fs.writeFileSync(join(fork, "c.txt"), "c.txt\n")
      execFileSync("git", ["add", "c.txt"], { cwd: fork })
      execFileSync("git", ["commit", "-q", "-m", "add c.txt"], { cwd: fork })
      execFileSync("git", ["fetch", "-q", fork], { cwd: repo })
      armVolatile(repo)
      const handEdit = "# evidence\nhand edit\n"
      fs.writeFileSync(join(repo, ".turnstile", "evidence.md"), handEdit)
      execFileSync("git", ["merge", "-q", "--ff-only", "FETCH_HEAD"], { cwd: repo })
      assert.equal(badgeCount(repo), 2, "the pre-dirty pair takes the commit path")
      const committed = execFileSync("git", ["show", "HEAD:.turnstile/evidence.md"], {
        cwd: repo,
        encoding: "utf8",
      })
      assert.equal(committed, handEdit, "the hand edit is preserved in the badge commit")
    } finally {
      fs.rmSync(repo, { recursive: true, force: true })
      fs.rmSync(fork, { recursive: true, force: true })
    }
  })

  test("a --no-ff merge refreshes the badge (MERGE_HEAD is stale on post-merge)", () => {
    // git removes MERGE_HEAD only after the post-merge hook returns, so the
    // in-progress guard would skip the emit on every divergent merge. The
    // exemption lets the emit run: with the volatile stub armed, the rc-3
    // suppression restores the pair (badge count unchanged, tree clean),
    // which proves the emit executed past the guard instead of exiting.
    const repo = initHookRepo()
    const fork = fs.mkdtempSync(join(os.tmpdir(), "turnstile-hooks-noff-"))
    try {
      fs.writeFileSync(join(repo, "scripts", "evidence.mjs"), VOLATILE_STUB_EMITTER)
      execFileSync("git", ["add", "scripts"], { cwd: repo })
      execFileSync("git", ["commit", "-q", "-m", "add stub emitter"], { cwd: repo })
      assert.equal(badgeCount(repo), 1, "the first badge commit stacks (exit-0 arm)")
      armVolatile(repo)
      commitFile(repo, "a.txt")
      assert.equal(badgeCount(repo), 2, "post-commit keeps the volatile re-stamp")
      execFileSync("git", ["clone", "-q", repo, fork], { cwd: repo })
      execFileSync("git", ["config", "user.name", "turnstile test"], { cwd: fork })
      execFileSync("git", ["config", "user.email", "test@turnstile.invalid"], { cwd: fork })
      fs.writeFileSync(join(fork, "c.txt"), "c.txt\n")
      execFileSync("git", ["add", "c.txt"], { cwd: fork })
      execFileSync("git", ["commit", "-q", "-m", "add c.txt"], { cwd: fork })
      execFileSync("git", ["fetch", "-q", fork], { cwd: repo })
      commitFile(repo, "local.txt")
      armVolatile(repo)
      execFileSync("git", ["merge", "-q", "--no-ff", "FETCH_HEAD"], { cwd: repo })
      assert.equal(badgeCount(repo), 2, "the volatile refresh is suppressed, not skipped")
      const head = logSubjects(repo)[0]
      assert.ok(head !== undefined, "the merge produced at least one commit")
      assert.match(head, /^Merge/, "HEAD is the merge commit")
      const status = execFileSync("git", ["status", "--porcelain"], {
        cwd: repo,
        encoding: "utf8",
      })
      assert.equal(status, "", "the emit ran past the guard and the restore left the tree clean")
    } finally {
      fs.rmSync(repo, { recursive: true, force: true })
      fs.rmSync(fork, { recursive: true, force: true })
    }
  })

  test("a --no-ff merge with a substantive refresh defers cleanly (no partial commit during a merge)", () => {
    // The exemption lets the emit run on a divergent merge, but the commit
    // path is a pathspec commit, which git refuses while MERGE_HEAD exists
    // ("fatal: cannot do a partial commit during a merge."). A substantively
    // stale badge (the rc-0 emitter paired with a modified badge pair) must
    // therefore defer: the hook exits 0, no badge commit stacks during the
    // merge, and the modified pair is left unstaged for the next commit's
    // post-commit re-stamp.
    const repo = initHookRepo()
    const fork = fs.mkdtempSync(join(os.tmpdir(), "turnstile-hooks-noff-substantive-"))
    try {
      fs.writeFileSync(join(repo, "scripts", "evidence.mjs"), STUB_EMITTER)
      execFileSync("git", ["add", "scripts"], { cwd: repo })
      execFileSync("git", ["commit", "-q", "-m", "add stub emitter"], { cwd: repo })
      assert.equal(badgeCount(repo), 1, "the first badge commit stacks (exit-0 arm)")
      execFileSync("git", ["clone", "-q", repo, fork], { cwd: repo })
      execFileSync("git", ["config", "user.name", "turnstile test"], { cwd: fork })
      execFileSync("git", ["config", "user.email", "test@turnstile.invalid"], { cwd: fork })
      fs.writeFileSync(join(fork, "c.txt"), "c.txt\n")
      execFileSync("git", ["add", "c.txt"], { cwd: fork })
      execFileSync("git", ["commit", "-q", "-m", "add c.txt"], { cwd: fork })
      execFileSync("git", ["fetch", "-q", fork], { cwd: repo })
      commitFile(repo, "local.txt")
      const handJson = '{"stub":true,"stale":"substantive"}\n'
      const handMd = "# evidence\nstale substantive edit\n"
      fs.writeFileSync(join(repo, ".turnstile", "evidence.json"), handJson)
      fs.writeFileSync(join(repo, ".turnstile", "evidence.md"), handMd)
      // Throws on non-zero, so a clean return asserts the hook exited 0
      // instead of dying on the refused partial commit.
      execFileSync("git", ["merge", "-q", "--no-ff", "FETCH_HEAD"], { cwd: repo })
      assert.equal(badgeCount(repo), 1, "no badge commit stacked during the merge")
      const head = logSubjects(repo)[0]
      assert.ok(head !== undefined, "the merge produced at least one commit")
      assert.match(head, /^Merge/, "HEAD is the merge commit")
      const status = execFileSync("git", ["status", "--porcelain", "--", ".turnstile"], {
        cwd: repo,
        encoding: "utf8",
      })
      const lines = status.split("\n").filter((line) => line.length > 0)
      assert.ok(lines.length > 0, "the substantive refresh is deferred, not committed")
      for (const line of lines)
        assert.match(
          line,
          /^ M /,
          "the deferred pair is unstaged, with no hook-added index entries",
        )
      const committedJson = execFileSync("git", ["show", "HEAD:.turnstile/evidence.json"], {
        cwd: repo,
        encoding: "utf8",
      })
      assert.notEqual(committedJson, handJson, "the stale edit did not land in the merge commit")
    } finally {
      fs.rmSync(repo, { recursive: true, force: true })
      fs.rmSync(fork, { recursive: true, force: true })
    }
  })

  test("a --no-ff merge with a pre-dirty pair and a volatile refresh defers cleanly (rc-3 fall-through)", () => {
    // The rc-3 suppression may only undo the emit's own write: a hand edit
    // before the merge makes the pre-emit snapshot non-empty, so the
    // suppression is refused and the run falls through to the MERGE_HEAD
    // guard, which exits 0 and leaves the hand edit unstaged.
    const repo = initHookRepo()
    const fork = fs.mkdtempSync(join(os.tmpdir(), "turnstile-hooks-noff-predirty-"))
    try {
      fs.writeFileSync(join(repo, "scripts", "evidence.mjs"), VOLATILE_STUB_EMITTER)
      execFileSync("git", ["add", "scripts"], { cwd: repo })
      execFileSync("git", ["commit", "-q", "-m", "add stub emitter"], { cwd: repo })
      assert.equal(badgeCount(repo), 1, "the first badge commit stacks (exit-0 arm)")
      execFileSync("git", ["clone", "-q", repo, fork], { cwd: repo })
      execFileSync("git", ["config", "user.name", "turnstile test"], { cwd: fork })
      execFileSync("git", ["config", "user.email", "test@turnstile.invalid"], { cwd: fork })
      fs.writeFileSync(join(fork, "c.txt"), "c.txt\n")
      execFileSync("git", ["add", "c.txt"], { cwd: fork })
      execFileSync("git", ["commit", "-q", "-m", "add c.txt"], { cwd: fork })
      execFileSync("git", ["fetch", "-q", fork], { cwd: repo })
      commitFile(repo, "local.txt")
      armVolatile(repo)
      const handEdit = "# evidence\nhand edit\n"
      fs.writeFileSync(join(repo, ".turnstile", "evidence.md"), handEdit)
      execFileSync("git", ["merge", "-q", "--no-ff", "FETCH_HEAD"], { cwd: repo })
      assert.equal(badgeCount(repo), 1, "no badge commit stacked during the merge")
      const status = execFileSync("git", ["status", "--porcelain", "--", ".turnstile"], {
        cwd: repo,
        encoding: "utf8",
      })
      assert.match(status, /^ M /, "the hand edit is left unstaged")
      const working = execFileSync("git", ["show", ":.turnstile/evidence.md"], {
        cwd: repo,
        encoding: "utf8",
      })
      assert.notEqual(working, handEdit, "the hand edit never reached the index")
    } finally {
      fs.rmSync(repo, { recursive: true, force: true })
      fs.rmSync(fork, { recursive: true, force: true })
    }
  })
})
