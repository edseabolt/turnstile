#!/usr/bin/env node
// Read-only plan search: free-text search over the turnstile plan store (the
// journal database's `approvals` full-text index), one line per hit, or the
// draft reconciliation listing (`--drafts`).
//
// This is the `turnstile plans` surface. It opens the journal database
// read-only, runs the query through the storage port's `searchApprovals`
// (or lists the draft rows through `draftApprovals`), optionally narrows the
// hits to one project's scope (`--project <dir>`), and prints one line per
// row (or a JSON envelope with `--json`).
//
// Contract: read-only. It exits 0 on a search or listing (including zero
// rows) and 2 on a usage error (missing query without --drafts, a query
// together with --drafts, unknown flag).
//
//   opencode-turnstile plans [query] [--drafts] [--project <dir>] [--json] [--help]

import { emitJson, emitJsonError, runWithRuntimeGuard } from "./envelope.mjs"
import { resolveHome } from "./journal-read.mjs"
import { openScriptsDatabase } from "./db.mjs"
import { projectScope } from "../src/journal/project-scope.mjs"

const USAGE = `Usage: opencode-turnstile plans [query] [--drafts] [--project <dir>] [--json] [--help]

Search the turnstile plan store (the journal database's approvals full-text
index) and print one line per hit: plan name, harness data key, last-updated
timestamp, and a snippet of the matching plan text. With --drafts, skip the
search and list every draft (recorded-but-unapproved) plan row instead, one
line per row: name, harness, project, created_at, updated_at — the
reconciliation view for drafts that never flipped to spec. Read-only:
nothing is written.

Options:
  [query]          FTS5 match query (required without --drafts)
  --drafts         List draft plan rows instead of searching
  --project <dir>  Narrow hits to the named project directory's scope
                   (default: every project)
  --json           Print the machine-readable envelope instead of lines
  --help           Print this usage text`

/**
 * Parses the plans arguments: one positional query, --drafts, --project
 * <dir>, --json, and --help; anything else is unknown and fails (exit 2).
 * @param {string[]} argv Arguments after the `plans` subcommand.
 * @returns {{ query: string, drafts: boolean, project: string | null, json: boolean, help: boolean }}
 *     Parsed arguments.
 */
function parseArgs(argv) {
  const out = { query: "", drafts: false, project: null, json: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--project") {
      const v = argv[++i]
      if (v === undefined) throw new Error("missing value for --project")
      out.project = v
    } else if (a === "--drafts") out.drafts = true
    else if (a === "--json") out.json = true
    else if (a === "--help") out.help = true
    else if (a.startsWith("--")) throw new Error(`unknown argument "${a}"`)
    else if (out.query === "") out.query = a
    else throw new Error(`unexpected extra argument "${a}"`)
  }
  return out
}

/**
 * Parses the arguments or reports the usage error.
 * @param {string[]} argv Arguments after the `plans` subcommand.
 * @returns {{ args: ReturnType<typeof parseArgs> | null, exit: number | null }}
 *     The parsed arguments, or the usage exit code.
 */
function parseArgsOrUsage(argv) {
  try {
    return { args: parseArgs(argv), exit: null }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (argv.includes("--json")) emitJsonError("plans", "usage", msg)
    process.stderr.write(`${msg}\n`)
    process.stderr.write(
      "usage: opencode-turnstile plans [query] [--drafts] [--project <dir>] [--json]\n",
    )
    return { args: null, exit: 2 }
  }
}

/**
 * Opens the journal database read-only and runs one read through it.
 * @param {{ env: NodeJS.ProcessEnv, home: string, read: (store: Record<string, (...args: unknown[]) => unknown>) => Array<Record<string, unknown>> }}
 *     The home, the process env, and the read to run.
 * @returns {Array<Record<string, unknown>>} The read's rows.
 */
function readStore({ env, home, read }) {
  const { store, close } = openScriptsDatabase(env, home)
  try {
    return read(store)
  } finally {
    close()
  }
}

/**
 * Reports a database-open failure: the JSON envelope or the stderr line.
 * @param {boolean} json Whether JSON output was requested.
 * @param {unknown} e The caught error.
 * @returns {number} The process exit code (1).
 */
function openFailure(json, e) {
  const detail = `could not open the journal database: ${String(e?.message ?? e)}`
  if (json) {
    emitJsonError("plans", "internal", detail)
    return 1
  }
  process.stderr.write(`plans: ${detail}\n`)
  return 1
}

/**
 * Runs the search or the draft listing and prints the rows.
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
  if (!args.drafts && args.query === "") {
    if (args.json) emitJsonError("plans", "usage", "a query is required")
    else process.stderr.write("a query is required\n")
    return 2
  }
  if (args.drafts && args.query !== "") {
    if (args.json)
      emitJsonError(
        "plans",
        "usage",
        "a query with --drafts is not supported (the draft listing takes no query)",
      )
    else
      process.stderr.write(
        "a query with --drafts is not supported (the draft listing takes no query)\n",
      )
    return 2
  }
  const home = resolveHome(process.env)
  const scope = args.project === null ? null : projectScope(args.project)
  let rows
  try {
    rows = readStore({
      env: process.env,
      home,
      read: (store) => (args.drafts ? store.draftApprovals() : store.searchApprovals(args.query)),
    })
  } catch (e) {
    return openFailure(args.json, e)
  }
  if (scope !== null) rows = rows.filter((r) => r.project === scope)
  emit(rows, args.json, args.drafts)
  return 0
}

/**
 * Emits the rows: the JSON envelope or one line per row.
 * @param {Array<Record<string, unknown>>} rows The matching rows (search
 *     hits or draft rows).
 * @param {boolean} json Whether JSON output was requested.
 * @param {boolean} drafts Whether the rows are the draft listing.
 */
function emit(rows, json, drafts) {
  if (json) {
    emitJson("plans", {
      hits: rows.map((r) => ({
        name: r.name,
        harness: r.harness,
        project: r.project,
        key: r.key,
        scheme: r.scheme,
        updatedAt: r.updatedAt,
        createdAt: r.createdAt,
        ...(drafts ? {} : { snippet: r.snippet }),
      })),
    })
    return
  }
  if (drafts) {
    for (const r of rows) {
      process.stdout.write(
        `${r.name}  ${r.harness}  ${r.project}  ${r.createdAt}  ${r.updatedAt}\n`,
      )
    }
    return
  }
  for (const r of rows) {
    // The snippet can span the plan's newlines; a one-line-per-hit surface
    // flattens them.
    const snippet = String(r.snippet).replace(/\s+/g, " ").trim()
    process.stdout.write(`${r.name}  ${r.harness}  ${r.updatedAt}  ${snippet}\n`)
  }
}

process.exit(
  runWithRuntimeGuard(
    "plans",
    () => process.argv.includes("--json"),
    () => main(process.argv.slice(2)),
  ) ?? 0,
)
