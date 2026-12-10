/**
 * @fileoverview The `opencode-turnstile config` subcommand engine: `config
 * show` renders the resolved config through the shared loader with the
 * layer breakdown (defaults ⊕ db ⊕ file ⊕ project ⊕ env) and the
 * stale-file notice; `config set` upserts a `'db'`-layer row through the
 * config store (an ordinary DB transaction, no lock file). The plain-JS
 * bridge (`scripts/config.mjs`) spawns this module via
 * `node --experimental-strip-types`, so the CLI never opens `node:sqlite`
 * itself.
 */

import { defaultConfig, loadConfigLayers, type ConfigLayerBreakdown } from "./config.ts"
import {
  configStoreKeyError,
  openConfigStore,
  openWritableConfigStore,
  writeUserConfigRow,
} from "../journal/config-store.ts"
import type { TurnstileConfig } from "../util/types.ts"

/** The JSON document `config show --json` prints (and the `status --json`
 * `config` block embeds): the layer breakdown plus the loader's warnings and
 * the fully resolved config. */
export interface ConfigShowDoc extends ConfigLayerBreakdown {
  /** The load's warnings (validation, stale file, DB read failures). */
  warnings: string[]
  /** The fully resolved config. */
  resolved: TurnstileConfig
}

const USAGE = `Usage: opencode-turnstile config <subcommand>

Subcommands:
  show [--json]        Print the resolved config with the layer breakdown
                       (defaults + db + file + project + env) and the
                       stale-file notice; --json prints machine-readable JSON
  set <key> <value>    Upsert a db-layer config row; <value> parses as JSON
                       (a parse failure stores the raw string); an unknown
                       key is rejected against the config schema
  --help               Show this help. Unknown input exits 2.`

/**
 * Parses one raw CLI value as JSON; a parse failure stores the raw string as
 * a JSON string scalar.
 * @param raw The raw argv value.
 * @returns The parsed value, or the raw string.
 */
function parseConfigValue(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return raw
  }
}

/**
 * Renders one layer's keys as indented `key: value` lines.
 * @param keys The layer's contributed keys.
 * @returns One line per key, or a single "none" line.
 */
function renderKeys(keys: Record<string, unknown>): string[] {
  const entries = Object.entries(keys)
  if (entries.length === 0) return ["  (none)"]
  return entries.map(([key, value]) => `  ${key}: ${JSON.stringify(value)}`)
}

/**
 * Renders the human-readable `config show` output: the layer breakdown, the
 * stale-file notice, the load warnings, and the resolved config as JSON.
 * @param doc The show document.
 * @returns The report text (no trailing newline).
 */
function renderShowText(doc: ConfigShowDoc): string {
  const lines: string[] = ["turnstile config (defaults + db + file + project + env)"]
  lines.push(`db layer (${doc.db.populated ? "populated" : "empty"}): ${doc.db.path}`)
  lines.push(...renderKeys(doc.db.keys))
  lines.push(`project layer: ${doc.project.path ?? "(none)"}`)
  lines.push(...renderKeys(doc.project.keys))
  lines.push("env layer (honored vars that are set):")
  lines.push(...renderKeys(doc.env))
  if (doc.staleFile !== null) lines.push(doc.staleFile)
  if (doc.warnings.length > 0) {
    lines.push(`warnings (${doc.warnings.length}; the journal holds the full text):`)
    lines.push(...doc.warnings.map((w) => `  - ${w}`))
  }
  lines.push("resolved config:")
  lines.push(JSON.stringify(doc.resolved, null, 2))
  return lines.join("\n")
}

/**
 * Prints the config subcommand's usage error (exit 2).
 * @param reason The problem with the arguments.
 * @returns The exit code.
 */
function configUsageError(reason: string): number {
  process.stderr.write(`config: ${reason}\n${USAGE}\n`)
  return 2
}

/**
 * Runs `config show`: loads the resolved config through the shared loader
 * with the store for the resolved home, and prints the breakdown.
 * @param args The arguments after `show`.
 * @param env The environment to consult.
 * @returns The process exit code.
 */
function runConfigShow(args: readonly string[], env: Record<string, string | undefined>): number {
  for (const arg of args) {
    if (arg !== "--json") return configUsageError(`unknown argument "${arg}"`)
  }
  const opened = openConfigStore(defaultConfig(env).home)
  try {
    const { config, warnings, breakdown } = loadConfigLayers(env, opened?.store ?? null)
    const doc: ConfigShowDoc = { ...breakdown, warnings, resolved: config }
    if (args.includes("--json")) process.stdout.write(`${JSON.stringify(doc)}\n`)
    else process.stdout.write(`${renderShowText(doc)}\n`)
    return 0
  } finally {
    opened?.close()
  }
}

/**
 * Runs `config set <key> <value>`: validates the key against the config
 * schema, parses the value as JSON (a parse failure stores the raw string),
 * and upserts a `'db'`-layer row through a writable store for the resolved
 * home.
 * @param args The arguments after `set`.
 * @param env The environment to consult.
 * @returns The process exit code.
 */
function runConfigSet(args: readonly string[], env: Record<string, string | undefined>): number {
  const [key, rawValue] = args
  if (key === undefined || rawValue === undefined || args.length > 2) {
    return configUsageError("config set expects exactly <key> <value>")
  }
  const keyError = configStoreKeyError(key)
  if (keyError !== null) {
    process.stderr.write(`config set: ${keyError}\n`)
    return 2
  }
  const value = parseConfigValue(rawValue)
  const opened = openWritableConfigStore(defaultConfig(env).home)
  try {
    writeUserConfigRow(opened.store, key, value)
  } finally {
    opened.close()
  }
  process.stdout.write(`config set: ${key} = ${JSON.stringify(value)} (db layer)\n`)
  return 0
}

/**
 * The config subcommand's CLI entry: dispatches `show` and `set`.
 * @param argv The arguments after the `config` subcommand.
 * @param env The environment to consult (defaults to `process.env`).
 * @returns The process exit code.
 */
export function runConfigCli(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): number {
  const [sub, ...rest] = argv
  if (sub === "show") return runConfigShow(rest, env)
  if (sub === "set") return runConfigSet(rest, env)
  const reason =
    sub === undefined || sub === "--help"
      ? "a subcommand is required"
      : `unknown subcommand "${sub}"`
  return configUsageError(reason)
}
