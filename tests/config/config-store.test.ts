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
import {
  configStoreKeyError,
  openConfigStore,
  openWritableConfigStore,
  readUserConfigLayer,
  writeUserConfigRow,
  CONFIG_SCOPE,
} from "../../src/journal/config-store.ts"
import { closeDatabase } from "../../src/journal/db.ts"
import { homeLayerWarning } from "../../src/config/config-validate.ts"
import type { ConfigRow } from "../../src/journal/store.ts"
import type { ConfigStoreReader } from "../../src/journal/config-store.ts"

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
  fs.writeFileSync(env[ENV_KEYS.config]!, JSON.stringify({ trace: false, plansDir: "from-file" }))
  const store = fakeStore([configRow("trace", "true", "migrated")])
  const { config, warnings, breakdown } = loadConfigLayers(env, store)
  assert.equal(config.trace, true, "the db layer wins over the file layer")
  assert.equal(config.plansDir, ".opencode/plans", "the file layer is not read at all")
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

/** (3b) A failed DB read resolves the DB layer empty, warns, and the load
 *  proceeds through the file layer (fail-open, journaled); a non-Error
 *  throw is stringified the same way, and an empty table reads as an
 *  unpopulated layer. */
test("a failed DB read resolves the DB layer empty and journals the failure", () => {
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
  // The failure is journaled to the pinned home's config-error sink.
  const journal = path.join(env[ENV_KEYS.home]!, "opencode", "turnstile.jsonl")
  const rows = fs
    .readFileSync(journal, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { type: string; error: string })
  assert.ok(rows.some((r) => r.type === "error" && r.error.includes("config table read failed")))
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
  assert.equal(runConfigCli(["set", "plansDir", "plain-string"], env), 0)
  // Unknown key: rejected against the schema (exit 2).
  assert.equal(runConfigCli(["set", "notAKey", "1"], env), 2)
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
