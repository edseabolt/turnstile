/**
 * @fileoverview Tests for the config store wiring (AC-10): the DB config
 * layer's resolution order in `loadConfig` (a populated table replaces the
 * user-file layer; project and env layers resolve above it), the stale-file
 * notice, the fail-open no-store and failed-read paths, and the `config`
 * CLI surfaces (`config set` upsert and schema rejection, `config show`
 * breakdown, in-process through `runConfigCli`).
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import { loadConfig, loadConfigLayers, ENV_KEYS } from "../../src/config/config.ts"
import { runConfigCli, type ConfigShowDoc } from "../../src/config/config-cli.ts"
import { createHooksCore } from "../../src/hooks/hooks-core.ts"
import {
  configStoreKeyError,
  openConfigStore,
  openRuntimeConfigStore,
  openWritableConfigStore,
  pruneStaleConfigRows,
  pruneStaleConfigRowsFailOpen,
  readUserConfigLayer,
  writeUserConfigRow,
  CONFIG_SCOPE,
} from "../../src/journal/config-store.ts"
import { closeDatabase } from "../../src/journal/db.ts"
import { homeLayerWarning } from "../../src/config/config-validate.ts"
import type { ConfigRow } from "../../src/journal/store.ts"
import type { ConfigStoreReader } from "../../src/journal/config-store.ts"
import { journalEntries } from "../support/helpers.ts"

/** A temp root for one test's home, config file, and project file. */
function makeRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "turnstile-cfgstore-"))
}

/**
 * Builds an isolated env: the home and config file pinned into the temp
 * root, the project layer pointed at an absent absolute path, and the
 * legacy default trees emptied, so only what a test writes is in scope.
 * @param root The temp root.
 * @returns The isolated env.
 */
function isolatedEnv(root: string): Record<string, string> {
  return {
    [ENV_KEYS.home]: path.join(root, "home"),
    [ENV_KEYS.config]: path.join(root, "user-config.json"),
    [ENV_KEYS.projectConfig]: path.join(root, "absent-project.json"),
    HOME: root,
    XDG_DATA_HOME: path.join(root, "xdg"),
  }
}

/**
 * Builds a fake config store over in-memory rows: `putConfigRow` appends, so
 * reads see the writes (an append-only stand-in for the upsert).
 * @param rows The rows `configRows` returns and `putConfigRow` appends to.
 * @returns The reader-writer stand-in.
 */
function fakeStore(rows: ConfigRow[]): ConfigStoreReader & {
  putConfigRow(row: ConfigRow): void
} {
  return {
    configRows: (scope: string) => (scope === CONFIG_SCOPE ? rows : []),
    putConfigRow: (row: ConfigRow) => {
      rows.push(row)
    },
  }
}

/**
 * Builds one config row as the migration or the CLI would store it.
 * @param key The row key.
 * @param value The JSON-serialized value.
 * @param layer The layer provenance.
 * @returns The row.
 */
function configRow(key: string, value: string, layer: string): ConfigRow {
  return { scope: CONFIG_SCOPE, key, value, layer, updatedAt: "2026-01-01T00:00:00.000Z" }
}

/** (1) A populated table replaces the user-file layer; the stale file is
 *  ignored with a notice. */
test("populated table replaces the user-file layer; stale file is ignored with a notice", () => {
  const root = makeRoot()
  const env = isolatedEnv(root)
  fs.writeFileSync(env[ENV_KEYS.config]!, JSON.stringify({ trace: false, sessionSummary: "loud" }))
  const store = fakeStore([configRow("trace", "true", "migrated")])
  const { config, warnings, breakdown } = loadConfigLayers(env, store)
  assert.equal(config.trace, true, "the db layer wins over the file layer")
  assert.equal(config.sessionSummary, "quiet", "the file layer is not read at all")
  assert.equal(breakdown.db.populated, true)
  assert.deepEqual(breakdown.db.keys, { trace: true })
  assert.match(
    warnings.join("\n"),
    /config file .* is stale and ignored: the config table holds the user config/,
  )
  assert.match(breakdown.staleFile ?? "", /is stale and ignored/)
  assert.equal(
    warnings.filter((w) => w.includes("is stale and ignored")).length,
    1,
    "the notice is pushed once",
  )
})

/** (2) Project-layer file and env layers resolve above the DB layer. */
test("project-layer file and env layers resolve above the DB layer unchanged", () => {
  const root = makeRoot()
  const env = isolatedEnv(root)
  env[ENV_KEYS.projectConfig] = path.join(root, "project.json")
  fs.writeFileSync(env[ENV_KEYS.projectConfig]!, JSON.stringify({ observeSessions: 2 }))
  env[ENV_KEYS.trace] = "0"
  const store = fakeStore([
    configRow("observeSessions", "5", "db"),
    configRow("trace", "true", "db"),
  ])
  const { config, breakdown } = loadConfigLayers(env, store)
  assert.equal(config.observeSessions, 2, "the project layer beats the db layer")
  assert.equal(config.trace, false, "the env layer beats the db layer")
  assert.equal(breakdown.project.path, env[ENV_KEYS.projectConfig])
  assert.deepEqual(breakdown.project.keys, { observeSessions: 2 })
  assert.equal(breakdown.env[ENV_KEYS.trace], "0")
  // The stale-file notice resolves against the default config path when
  // TURNSTILE_CONFIG is unset (asserted only as a string-or-null: the
  // default path's existence is machine state).
  delete env[ENV_KEYS.config]
  const reread = loadConfigLayers(env, store)
  assert.equal(reread.breakdown.db.populated, true)
})

/** (2b) Non-object file and project patches flow through the pin guard and
 *  the breakdown as non-objects: defaults kept, warnings raised, empty
 *  breakdown keys. */
test("non-object file and project patches keep defaults with empty breakdown keys", () => {
  const root = makeRoot()
  const env = isolatedEnv(root)
  env[ENV_KEYS.projectConfig] = path.join(root, "project.json")
  // A null file patch and an array project patch.
  fs.writeFileSync(env[ENV_KEYS.config]!, "null")
  fs.writeFileSync(env[ENV_KEYS.projectConfig]!, "[1,2]")
  const { warnings, breakdown } = loadConfigLayers(env, null)
  assert.ok(warnings.some((w) => w.includes("expected an object")))
  assert.deepEqual(breakdown.project.keys, {})
  // A null project patch exercises the breakdown's null arm.
  fs.writeFileSync(env[ENV_KEYS.projectConfig]!, "null")
  const reread = loadConfigLayers(env, null)
  assert.deepEqual(reread.breakdown.project.keys, {})
})

/** (3a) No injected store resolves the DB layer empty; the file layer is
 *  read exactly as before the DB layer existed. */
test("no injected store resolves the DB layer empty, fail-open", () => {
  const root = makeRoot()
  const env = isolatedEnv(root)
  fs.writeFileSync(env[ENV_KEYS.config]!, JSON.stringify({ trace: false }))
  const { config, warnings, breakdown } = loadConfigLayers(env, null)
  assert.equal(config.trace, false, "the file layer applies when there is no store")
  assert.equal(breakdown.db.populated, false)
  assert.deepEqual(breakdown.db.keys, {})
  assert.equal(breakdown.staleFile, null)
  assert.equal(warnings.filter((w) => w.startsWith("config table")).length, 0)
})

/** (3b) A failed DB read resolves the DB layer empty and warns, and the load
 *  proceeds through the file layer (fail-open); a non-Error throw is
 *  stringified the same way, and an empty table reads as an unpopulated
 *  layer. The warning journals later, through the real journaler. */
test("a failed DB read resolves the DB layer empty and warns", () => {
  const root = makeRoot()
  const env = isolatedEnv(root)
  fs.writeFileSync(env[ENV_KEYS.config]!, JSON.stringify({ trace: false }))
  const store = fakeStore([])
  store.configRows = () => {
    throw new Error("db exploded")
  }
  const { config, warnings, breakdown } = loadConfigLayers(env, store)
  assert.equal(config.trace, false, "the file layer applies after the failed read")
  assert.equal(breakdown.db.populated, false)
  assert.deepEqual(
    warnings.filter((w) => w.startsWith("config table read failed")),
    ["config table read failed: db exploded; the DB config layer resolves empty"],
  )
  // A non-Error throw stringifies into the same warning shape.
  const stringStore = fakeStore([])
  stringStore.configRows = () => {
    throw "boom"
  }
  const stringRead = loadConfigLayers(env, stringStore)
  assert.ok(
    stringRead.warnings.some(
      (w) => w === "config table read failed: boom; the DB config layer resolves empty",
    ),
  )
  // A store whose read succeeds with zero rows: unpopulated layer, no
  // notice, no warning.
  const empty = loadConfigLayers(env, fakeStore([]))
  assert.equal(empty.breakdown.db.populated, false)
  assert.equal(empty.breakdown.staleFile, null)
  assert.equal(empty.config.trace, false, "the file layer applies on an empty table")
})

/** (3c) An unparseable row value is skipped with a warning; the row still
 *  counts (the table stays populated). */
test("an unparseable db row is skipped with a warning", () => {
  const root = makeRoot()
  const env = isolatedEnv(root)
  const store = fakeStore([configRow("broken", "{not json", "migrated")])
  const read = readUserConfigLayer(store)
  assert.deepEqual(read.patch, {})
  assert.equal(read.rowCount, 1)
  assert.deepEqual(read.warnings, ['config table row "broken" holds an unparseable value; ignored'])
  const { config } = loadConfig(env, undefined, process.cwd(), store)
  assert.equal(config.trace, true, "the default kept")
})

/** (4) `config set` upserts a db-layer row through the real store; an
 *  unknown key and the pinned home key are rejected. */
test("config set upserts a db-layer row; unknown key rejected against the schema", () => {
  const root = makeRoot()
  const env = isolatedEnv(root)
  fs.mkdirSync(env[ENV_KEYS.home]!, { recursive: true })
  assert.equal(runConfigCli(["set", "maxReviewerRounds", "3"], env), 0)
  assert.equal(runConfigCli(["set", "maxReviewerRounds", "1"], env), 0, "the upsert updates")
  const opened = openConfigStore(env[ENV_KEYS.home]!)
  assert.notEqual(opened, null)
  try {
    const rows = opened!.store.configRows(CONFIG_SCOPE)
    assert.deepEqual(
      rows.map((r) => [r.key, r.value, r.layer]),
      [["maxReviewerRounds", "1", "db"]],
      "one updated row stamped db",
    )
  } finally {
    closeDatabase(opened!)
  }
  // A parse failure stores the raw string as a JSON string scalar.
  assert.equal(runConfigCli(["set", "waiverMarker", "plain-string"], env), 0)
  // Unknown key: rejected against the schema (exit 2).
  assert.equal(runConfigCli(["set", "notAKey", "1"], env), 2)
  // The removed plansDir key: rejected like any unknown key (exit 2).
  assert.equal(runConfigCli(["set", "plansDir", ".opencode/plans"], env), 2)
  // The pinned home key: rejected with the pin's wording (exit 2).
  assert.equal(runConfigCli(["set", "home", "/tmp/elsewhere"], env), 2)
})

/** (5) `config show` renders the layer breakdown and the stale-file notice;
 *  `--json` prints the document the status surface embeds. */
test("config show renders the layer breakdown and the stale-file notice", () => {
  const root = makeRoot()
  const env = isolatedEnv(root)
  fs.mkdirSync(env[ENV_KEYS.home]!, { recursive: true })
  fs.writeFileSync(env[ENV_KEYS.config]!, JSON.stringify({ trace: false }))
  assert.equal(runConfigCli(["set", "maxReviewerRounds", "3"], env), 0)
  const json = JSON.parse(
    captureShowOutput(() => assert.equal(runConfigCli(["show", "--json"], env), 0)),
  ) as {
    db: { path: string; populated: boolean; keys: Record<string, unknown> }
    project: { path: string | null }
    env: Record<string, string>
    staleFile: string | null
    warnings: string[]
    resolved: { maxReviewerRounds: number; trace: boolean }
  }
  assert.equal(json.db.populated, true)
  assert.deepEqual(json.db.keys, { maxReviewerRounds: 3 })
  assert.equal(json.resolved.maxReviewerRounds, 3)
  assert.equal(json.resolved.trace, true, "the populated table replaces the file layer")
  assert.match(json.staleFile ?? "", /is stale and ignored/)
  assert.equal(json.project.path, env[ENV_KEYS.projectConfig])
  assert.equal(json.env[ENV_KEYS.home], env[ENV_KEYS.home])
  const text = captureShowOutput(() => assert.equal(runConfigCli(["show"], env), 0))
  assert.match(text, /turnstile config \(defaults \+ db \+ file \+ project \+ env\)/)
  assert.match(text, /db layer \(populated\)/)
  assert.match(text, /maxReviewerRounds: 3/)
  assert.match(text, /is stale and ignored/)
  assert.match(text, /resolved config:/)
  // A fresh home (no database) and no project file render the empty arms:
  // the db layer is "empty", the project layer "(none)". Runs from a cwd
  // whose walk-up finds no project config.
  const sandbox = path.join(root, "sandbox")
  fs.mkdirSync(sandbox, { recursive: true })
  const prevCwd = process.cwd()
  process.chdir(sandbox)
  try {
    // A home without a database: the db layer is empty, the stale notice
    // null (the config file exists but the table never populated).
    const freshEnv: Record<string, string | undefined> = {
      ...env,
      [ENV_KEYS.home]: path.join(root, "fresh-home"),
    }
    delete freshEnv[ENV_KEYS.projectConfig]
    const freshJson = JSON.parse(
      captureShowOutput(() => assert.equal(runConfigCli(["show", "--json"], freshEnv), 0)),
    ) as ConfigShowDoc
    assert.equal(freshJson.db.populated, false)
    assert.deepEqual(freshJson.db.keys, {})
    assert.equal(freshJson.project.path, null)
    assert.equal(freshJson.staleFile, null)
    const freshText = captureShowOutput(() => assert.equal(runConfigCli(["show"], freshEnv), 0))
    assert.match(freshText, /db layer \(empty\)/)
    assert.match(freshText, /project layer: \(none\)/)
  } finally {
    process.chdir(prevCwd)
  }
  // The default env parameter resolves process.env (a usage error never
  // consults it, so the real environment stays untouched).
  assert.equal(runConfigCli(["bogus"]), 2)
})

/**
 * Runs `fn` capturing stdout (the config CLI writes its report there).
 * @param fn The body to run.
 * @returns The captured stdout.
 */
function captureShowOutput(fn: () => void): string {
  const chunks: string[] = []
  const original = process.stdout.write.bind(process.stdout)
  const swapped = process.stdout as unknown as { write: (c: string) => boolean }
  swapped.write = (c: string) => {
    chunks.push(c)
    return true
  }
  try {
    fn()
  } finally {
    swapped.write = original as unknown as (c: string) => boolean
  }
  return chunks.join("")
}

/** (6) The store's write path validates the key: the pin and the no-secret
 *  invariant (schema keys only) both throw; a known key upserts. */
test("writeUserConfigRow validates the write key and upserts a db row", () => {
  const store = fakeStore([])
  assert.equal(configStoreKeyError("home"), homeLayerWarning("db"))
  assert.match(configStoreKeyError("notAKey") ?? "", /not a config schema key/)
  assert.equal(configStoreKeyError("trace"), null)
  assert.throws(
    () => writeUserConfigRow(store, "home", "/x"),
    /validation error; it is never honored/,
  )
  assert.throws(() => writeUserConfigRow(store, "notAKey", 1), /not a config schema key/)
  writeUserConfigRow(store, "trace", false)
  assert.deepEqual(
    store.configRows(CONFIG_SCOPE).map((r) => [r.scope, r.key, r.value, r.layer]),
    [[CONFIG_SCOPE, "trace", "false", "db"]],
  )
})

/** (7) `openConfigStore` returns null on a home without a database and a
 *  read-only store when it exists; the writable open creates one. */
test("openConfigStore resolves null on a fresh home; the writable open creates", () => {
  const root = makeRoot()
  const home = path.join(root, "home")
  fs.mkdirSync(home, { recursive: true })
  assert.equal(openConfigStore(home), null)
  const opened = openWritableConfigStore(home)
  try {
    assert.equal(fs.existsSync(path.join(home, "turnstile.db")), true)
    assert.equal(opened.store.configRows(CONFIG_SCOPE).length, 0)
  } finally {
    opened.close()
  }
  const readonly = openConfigStore(home)
  assert.notEqual(readonly, null)
  closeDatabase(readonly!)
})

/** (8) CLI usage errors exit 2: a missing subcommand, an unknown subcommand,
 *  an unknown `show` flag, and malformed `set` argument lists. */
test("config CLI usage errors exit 2", () => {
  const root = makeRoot()
  const env = isolatedEnv(root)
  assert.equal(runConfigCli([], env), 2, "a subcommand is required")
  assert.equal(runConfigCli(["--help"], env), 2)
  assert.equal(runConfigCli(["bogus"], env), 2)
  assert.equal(runConfigCli(["show", "--bogus"], env), 2)
  assert.equal(runConfigCli(["set"], env), 2)
  assert.equal(runConfigCli(["set", "trace"], env), 2)
  assert.equal(runConfigCli(["set", "trace", "true", "extra"], env), 2)
})

/**
 * Runs `fn` capturing stderr (the config CLI writes its failure reason
 * there).
 * @param fn The body to run.
 * @returns The captured stderr.
 */
function captureStderr(fn: () => void): string {
  const chunks: string[] = []
  const original = process.stderr.write.bind(process.stderr)
  const swapped = process.stderr as unknown as { write: (c: string) => boolean }
  swapped.write = (c: string) => {
    chunks.push(c)
    return true
  }
  try {
    fn()
  } finally {
    swapped.write = original as unknown as (c: string) => boolean
  }
  return chunks.join("")
}
/** (2b) `config set` validates the parsed value against the loader's per-key
 *  rules: a wrong-typed value is rejected at write time (exit 2), never
 *  stored to be silently ignored on every later load. */
test("config set rejects a wrong-typed value against the loader's validators", () => {
  const root = makeRoot()
  const env = isolatedEnv(root)
  fs.mkdirSync(env[ENV_KEYS.home]!, { recursive: true })
  // A boolean key rejects a string; a non-negative-integer key rejects a
  // negative value; a section key rejects a scalar; a string-list key
  // rejects a non-list and accepts a list of strings.
  assert.equal(runConfigCli(["set", "trace", '"notabool"'], env), 2)
  assert.equal(runConfigCli(["set", "observeSessions", "-5"], env), 2)
  assert.equal(runConfigCli(["set", "agents", "3"], env), 2)
  assert.equal(runConfigCli(["set", "testOverlapExempt", '"notalist"'], env), 2)
  // The correctly-typed values the rejections mirror are accepted.
  assert.equal(runConfigCli(["set", "trace", "false"], env), 0)
  assert.equal(runConfigCli(["set", "observeSessions", "5"], env), 0)
  assert.equal(runConfigCli(["set", "testOverlapExempt", '["a.ts"]'], env), 0)
  assert.equal(runConfigCli(["set", "agents", '{"bareOutput":["executor"]}'], env), 0)
  const opened = openConfigStore(env[ENV_KEYS.home]!)
  assert.notEqual(opened, null)
  try {
    assert.deepEqual(
      opened!.store
        .configRows(CONFIG_SCOPE)
        .map((r) => [r.key, r.value])
        .sort(),
      [
        ["agents", '{"bareOutput":["executor"]}'],
        ["observeSessions", "5"],
        ["testOverlapExempt", '["a.ts"]'],
        ["trace", "false"],
      ],
      "only the valid values landed",
    )
  } finally {
    closeDatabase(opened!)
  }
})
/** (3) The CLI's open/read/write failures map to `config: <reason>` on
 *  stderr plus exit 1 (the runMigrateCli precedent), never an uncaught
 *  error with a stack trace. */
test("config CLI open failures print config: <reason> and exit 1", () => {
  const root = makeRoot()
  const env = isolatedEnv(root)
  fs.mkdirSync(env[ENV_KEYS.home]!, { recursive: true })
  // A corrupt database file: every store open over the home throws.
  fs.writeFileSync(path.join(env[ENV_KEYS.home]!, "turnstile.db"), "not a database")
  const shown = captureStderr(() => assert.equal(runConfigCli(["show"], env), 1))
  assert.match(shown, /^config: .+/)
  const set = captureStderr(() => assert.equal(runConfigCli(["set", "trace", "false"], env), 1))
  assert.match(set, /^config: .+/)
})
/** (1) The runtime-shaped call (the store for the resolved home injected
 *  into the loader, as `buildCoreConfig` does) resolves a DB row over the
 *  file layer: the DB layer is enforcement, not a CLI-only read surface. */
test("the runtime config build resolves a DB row over the file layer", () => {
  const root = makeRoot()
  const env = isolatedEnv(root)
  fs.mkdirSync(env[ENV_KEYS.home]!, { recursive: true })
  // The file layer says trace stays on; the table (what the runtime now
  // reads) turns it off.
  fs.writeFileSync(env[ENV_KEYS.config]!, JSON.stringify({ trace: true }))
  const opened = openWritableConfigStore(env[ENV_KEYS.home]!)
  try {
    writeUserConfigRow(opened.store, "trace", false)
    // Stamp the migration meta row the guard checks: a migrated config-only
    // install (rows in the table, zero entries) starts clean.
    opened.store.setMeta(`migration:${env[ENV_KEYS.config]}`, "1")
  } finally {
    opened.close()
  }
  const ctx = createHooksCore({ env })
  assert.equal(ctx.config.trace, false, "the runtime resolves the DB row over the file layer")
})
/** (1) The runtime store open fails open: a corrupt database file at the
 *  env-resolved home surfaces the `config table open failed` warning, the
 *  load proceeds with the empty DB layer, and the warning journals once
 *  through the real journaler (the injected override points the resolved
 *  home, and so the journaler, at a clean directory). */
test("a runtime config-table open failure warns and journals through the clean home", () => {
  const root = makeRoot()
  const env: Record<string, string> = {
    ...isolatedEnv(root),
    TURNSTILE_SKIP_STARTUP_GUARDS: "1",
  }
  fs.mkdirSync(env[ENV_KEYS.home]!, { recursive: true })
  // A corrupt database at the env-resolved home: the runtime store open throws.
  fs.writeFileSync(path.join(env[ENV_KEYS.home]!, "turnstile.db"), "not a database")
  const cleanHome = path.join(root, "clean-home")
  fs.mkdirSync(cleanHome, { recursive: true })
  const ctx = createHooksCore({ env, config: { home: cleanHome } })
  assert.equal(ctx.config.trace, true, "the load proceeded with the empty DB layer")
  const errors = journalEntries(cleanHome).filter((r) => r.type === "error")
  assert.equal(
    errors.filter((r) => String(r.error).includes("config table open failed")).length,
    1,
    "the open-failure warning journals exactly once through the journaler",
  )
  // The corrupt home gains no file-level sink: the plugin never recreates
  // the OpenCode family root there.
  assert.equal(fs.existsSync(path.join(env[ENV_KEYS.home]!, "opencode")), false)
})

/** The load's config warnings journal through the real journaler once it
 *  exists: each warning lands as one `type:"error"` row in the resolved
 *  home's database, and no file-level sink is recreated under the home. */
test("config warnings journal through the real journaler once it exists", () => {
  const root = makeRoot()
  const env: Record<string, string> = {
    ...isolatedEnv(root),
    TURNSTILE_SKIP_STARTUP_GUARDS: "1",
  }
  fs.writeFileSync(env[ENV_KEYS.config]!, "{not json")
  const ctx = createHooksCore({ env })
  assert.equal(ctx.config.trace, true, "the load proceeded past the malformed file")
  const errors = journalEntries(env[ENV_KEYS.home]!).filter((r) => r.type === "error")
  const warningRows = errors.filter((r) => String(r.error).includes("unreadable/malformed"))
  assert.equal(warningRows.length, 1, "the warning journals exactly once")
  assert.equal(fs.existsSync(path.join(env[ENV_KEYS.home]!, "opencode")), false)
})
/** (2) A wrong-typed DB row value surfaces the loader's invalid-value
 *  warning (the dbMerge warnings are no longer dropped), and the default
 *  stays. */
test("a wrong-typed db row value surfaces the invalid-value warning", () => {
  const root = makeRoot()
  const env = isolatedEnv(root)
  const store = fakeStore([
    configRow("trace", '"notabool"', "migrated"),
    configRow("observeSessions", "-5", "migrated"),
  ])
  const { config, warnings } = loadConfig(env, undefined, process.cwd(), store)
  assert.equal(config.trace, true, "the default kept")
  assert.equal(config.observeSessions, 0, "the observe default kept")
  assert.ok(
    warnings.some((w) => w.includes('invalid value for "trace"')),
    `trace warning surfaced: ${warnings.join(" | ")}`,
  )
  assert.ok(
    warnings.some((w) => w.includes('invalid value for "observeSessions"')),
    `observeSessions warning surfaced: ${warnings.join(" | ")}`,
  )
})
/** (5) A directory at the config path is the file layer's EISDIR case, not
 *  a stale file: the populated table's stale-file notice stays null. */
test("a directory at the config path does not trip the stale-file notice", () => {
  const root = makeRoot()
  const env = isolatedEnv(root)
  fs.mkdirSync(env[ENV_KEYS.config]!, { recursive: true })
  fs.mkdirSync(env[ENV_KEYS.home]!, { recursive: true })
  const opened = openWritableConfigStore(env[ENV_KEYS.home]!)
  try {
    writeUserConfigRow(opened.store, "trace", false)
  } finally {
    opened.close()
  }
  const reader = openConfigStore(env[ENV_KEYS.home]!)
  assert.notEqual(reader, null)
  try {
    const { breakdown } = loadConfigLayers(env, reader?.store ?? null)
    assert.equal(breakdown.staleFile, null, "a directory is not a stale file")
  } finally {
    closeDatabase(reader!)
  }
})
/** The runtime store-open helper resolves the env home's store directly: a
 *  fresh home (no database) opens null without a warning, a home with a
 *  database opens a live store, and a corrupt database file fails open with
 *  the `config table open failed` warning. */
test("openRuntimeConfigStore resolves the env home; a corrupt file warns", () => {
  const root = makeRoot()
  const env = isolatedEnv(root)
  const fresh = openRuntimeConfigStore(env)
  assert.equal(fresh.store, null, "a fresh home has no store")
  assert.equal(fresh.warning, undefined, "a fresh home opens without a warning")
  fs.mkdirSync(env[ENV_KEYS.home]!, { recursive: true })
  const opened = openWritableConfigStore(env[ENV_KEYS.home]!)
  opened.close()
  const live = openRuntimeConfigStore(env)
  try {
    assert.notEqual(live.store, null, "a home with a database opens a store")
    assert.equal(live.warning, undefined, "a healthy open carries no warning")
  } finally {
    live.store?.close()
  }
  fs.writeFileSync(path.join(env[ENV_KEYS.home]!, "turnstile.db"), "not a database")
  const corrupt = openRuntimeConfigStore(env)
  assert.equal(corrupt.store, null, "a corrupt file opens no store")
  assert.match(corrupt.warning ?? "", /config table open failed/)
})

/**
 * Builds a mutable prune-target store over in-memory rows: `configRows`
 * serves the live list and `deleteConfigRow` removes from it, so the prune's
 * deletes are observable.
 * @param rows The rows the store holds (mutated by deletes).
 * @returns The port slice `pruneStaleConfigRows` consumes.
 */
function pruneStore(rows: ConfigRow[]): {
  configRows(scope: string): ConfigRow[]
  deleteConfigRow(scope: string, key: string): void
} {
  return {
    configRows: (scope: string) => rows.filter((r) => r.scope === scope),
    deleteConfigRow: (scope: string, key: string) => {
      const i = rows.findIndex((r) => r.scope === scope && r.key === key)
      if (i >= 0) rows.splice(i, 1)
    },
  }
}

/** The session-end stale-row prune deletes every retired file-journal key's
 *  user-scope row and leaves rows with live keys (including replacement-key
 *  rows like `metricsDir`) untouched. */
test("pruneStaleConfigRows deletes the retired journal keys and keeps the rest", () => {
  const rows = [
    configRow("journalPerSession", "false", "migrated"),
    configRow("journalMaxBytes", "5242880", "migrated"),
    configRow("journalMaxGenerations", "5", "migrated"),
    configRow("journalArchiveGenerations", "5", "migrated"),
    configRow("journalRotateEveryEntries", "512", "migrated"),
    configRow("metricsDir", '"/tmp/old-home"', "migrated"),
    configRow("maxReviewerRounds", "2", "db"),
  ]
  const store = pruneStore(rows)
  const pruned = pruneStaleConfigRows(store)
  assert.deepEqual(pruned.sort(), [
    "journalArchiveGenerations",
    "journalMaxBytes",
    "journalMaxGenerations",
    "journalPerSession",
    "journalRotateEveryEntries",
  ])
  assert.deepEqual(
    rows.map((r) => r.key).sort(),
    ["maxReviewerRounds", "metricsDir"],
    "rows with a replacement or a live key survive",
  )
})

/** An empty config table is a no-op: the prune returns without deletes. */
test("pruneStaleConfigRows on an empty table returns [] and deletes nothing", () => {
  const rows: ConfigRow[] = []
  const store = pruneStore(rows)
  assert.deepEqual(pruneStaleConfigRows(store), [])
  assert.deepEqual(rows, [])
})

/** The fail-open wrapper journals exactly one `config-prune:` error row when
 *  the store fails and never throws, so the caller's maintenance path
 *  completes. */
test("pruneStaleConfigRowsFailOpen journals one config-prune row on store failure", () => {
  const store = pruneStore([])
  store.configRows = () => {
    throw new Error("prune boom")
  }
  const journaled: Record<string, unknown>[] = []
  assert.doesNotThrow(() =>
    pruneStaleConfigRowsFailOpen(store, { journal: (entry) => journaled.push(entry) }),
  )
  assert.equal(journaled.length, 1, "exactly one error row")
  assert.match(String(journaled[0]!.error), /^config-prune: .*prune boom/)
})

/** The fail-open wrapper deletes the stale row on success and journals
 *  nothing. */
test("pruneStaleConfigRowsFailOpen deletes the stale row and journals nothing on success", () => {
  const rows = [
    configRow("journalPerSession", "false", "migrated"),
    configRow("maxReviewerRounds", "2", "db"),
  ]
  const store = pruneStore(rows)
  const journaled: Record<string, unknown>[] = []
  pruneStaleConfigRowsFailOpen(store, { journal: (entry) => journaled.push(entry) })
  assert.deepEqual(
    rows.map((r) => r.key),
    ["maxReviewerRounds"],
    "only the stale row is gone",
  )
  assert.deepEqual(journaled, [], "a successful prune journals nothing")
})
