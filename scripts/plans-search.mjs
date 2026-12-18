#!/usr/bin/env node
// Read-only plan search: free-text search over the turnstile plan store (the
// journal database's `approvals` full-text index), one line per hit.
//
// This is the `turnstile plans` surface. It opens the journal database
// read-only, runs the query through the storage port's `searchApprovals`,
// optionally narrows the hits to one project's scope (`--project <dir>`),
// and prints `name  updated_at  snippet` per hit (or a JSON envelope with
// `--json`).
//
// Contract: read-only. It exits 0 on a search (including zero hits) and 2 on
// a usage error (missing query, unknown flag).
//
//   opencode-turnstile plans <query> [--project <dir>] [--json] [--help]

import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"

import { emitJson, emitJsonError, runWithRuntimeGuard } from "./envelope.mjs"
import { resolveHome } from "./journal-read.mjs"
import { openScriptsDatabase } from "./db.mjs"

const USAGE = `Usage: opencode-turnstile plans <query> [--project <dir>] [--json] [--help]

Search the turnstile plan store (the journal database's approvals full-text
index) and print one line per hit: plan name, last-updated timestamp, and a
snippet of the matching plan text. Read-only: nothing is written.

Options:
  <query>          FTS5 match query (required)
  --project <dir>  Narrow hits to the named project directory's scope
                   (default: every project)
  --json           Print the machine-readable envelope instead of lines
  --help           Print this usage text`

/**
 * Parses the plans arguments: one positional query, --project <dir>,
 * --json, and --help; anything else is unknown and fails (exit 2).
 * @param {string[]} argv Arguments after the `plans` subcommand.
 * @returns {{ query: string, project: string | null, json: boolean, help: boolean }}
 *     Parsed arguments.
 */
function parseArgs(argv) {
  const out = { query: "", project: null, json: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--project") {
      const v = argv[++i]
      if (v === undefined) throw new Error("missing value for --project")
      out.project = v
    } else if (a === "--json") out.json = true
    else if (a === "--help") out.help = true
    else if (a.startsWith("--")) throw new Error(`unknown argument "${a}"`)
    else if (out.query === "") out.query = a
    else throw new Error(`unexpected extra argument "${a}"`)
  }
  return out
}

/**
 * The project scope of a directory: the same canonicalized sha256 prefix the
 * plan store keys rows under (resolve, then realpath through symlinks; a
 * nonexistent path keeps the lexical resolve).
 * @param {string} dir The project directory.
 * @returns {string} The 16-hex-char project scope.
 */
function projectScope(dir) {
  let resolved = path.resolve(dir)
  try {
    resolved = fs.realpathSync(resolved)
  } catch {
    // keep the resolved path
  }
  return createHash("sha256").update(resolved).digest("hex").slice(0, 16)
}

/**
 * Runs the search and prints the hits.
 * @param {{ query: string, project: string | null, json: boolean, help: boolean }} args
 *     Parsed arguments.
 * @returns {number} The process exit code.
 */
function parseArgsOrUsage(argv) {
  try {
    return { args: parseArgs(argv), exit: null }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (argv.includes("--json")) emitJsonError("plans", "usage", msg)
    process.stderr.write(`${msg}\n`)
    process.stderr.write("usage: opencode-turnstile plans <query> [--project <dir>] [--json]\n")
    return { args: null, exit: 2 }
  }
}

/**
 * Runs the search and prints the hits.
 * @param {string[]} argv Arguments after the `plans` subcommand.
 * @returns {number} The process exit code.
 */
function main(argv) {
  const parsed = parseArgsOrUsage(argv)
  if (parsed.exit !== null) return parsed.exit
  const args = parsed.args
  if (args.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (args.query === "") {
    if (args.json) emitJsonError("plans", "usage", "a query is required")
    else process.stderr.write("a query is required\n")
    return 2
  }
  const home = resolveHome(process.env)
  const scope = args.project === null ? null : projectScope(args.project)
  let hits
  try {
    const { store, close } = openScriptsDatabase(process.env, home)
    try {
      hits = store.searchApprovals(args.query)
    } finally {
      close()
    }
  } catch (e) {
    if (args.json) {
      emitJsonError(
        "plans",
        "internal",
        `could not open the journal database: ${String(e?.message ?? e)}`,
      )
      return 1
    }
    process.stderr.write(`plans: could not open the journal database: ${String(e?.message ?? e)}\n`)
    return 1
  }
  if (scope !== null) hits = hits.filter((r) => r.project === scope)
  emit(hits, args.json)
  return 0
}

/**
 * Emits the hits: the JSON envelope or one line per hit.
 * @param {Array<Record<string, unknown>>} hits The matching rows.
 * @param {boolean} json Whether JSON output was requested.
 */
function emit(hits, json) {
  if (json) {
    emitJson("plans", {
      hits: hits.map((r) => ({
        name: r.name,
        harness: r.harness,
        project: r.project,
        key: r.key,
        scheme: r.scheme,
        updatedAt: r.updatedAt,
        createdAt: r.createdAt,
        snippet: r.snippet,
      })),
    })
    return
  }
  for (const r of hits) {
    // The snippet can span the plan's newlines; a one-line-per-hit surface
    // flattens them.
    const snippet = String(r.snippet).replace(/\s+/g, " ").trim()
    process.stdout.write(`${r.name}  ${r.updatedAt}  ${snippet}\n`)
  }
}

process.exit(
  runWithRuntimeGuard(
    "plans",
    () => process.argv.includes("--json"),
    () => main(process.argv.slice(2)),
  ) ?? 0,
)
