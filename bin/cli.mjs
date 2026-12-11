#!/usr/bin/env node
// Thin argv router for the opencode-turnstile package. Maps the subcommands
// onto the installer scripts (spawned, not imported, so each keeps its own
// process.exit and stdio), runs the inline `version` and `trace` cases, or
// prints the package usage. Paths are resolved against this file, not cwd,
// so `npx opencode-turnstile` works from any directory.
//
//   opencode-turnstile init       Install/sync artifacts into ~/.config/opencode
//   opencode-turnstile check      Verify artifacts against the manifest
//   opencode-turnstile uninstall  Remove installed artifacts (manifest artifacts)
//   opencode-turnstile status     Report gate/plan state from the journal database
//   opencode-turnstile stats      Aggregate journal rollups (near-miss rate, waivers, block reasons, token/cost)
//   opencode-turnstile log        Render a session's turnstile timeline from the journal database
//   opencode-turnstile ps         Show the live pipeline view (in-flight children, wait state)
//   opencode-turnstile prov       Render the decision-provenance ledger (prov:* rows) from the journal database
//   opencode-turnstile prov-views Derive views over the decision ledger (origin labels, noise rate, taste-drift)
//   opencode-turnstile review     Render a per-task review bundle (plan-delta evidence chain)
//   opencode-turnstile trace      Append one trace_events row (works with the plugin off)
//   opencode-turnstile migrate    Convert the legacy file journals into the journal database
//   opencode-turnstile config     Show or set the user-level config in the journal database
//   opencode-turnstile evidence   Emit a shareable evidence summary for one task
//   opencode-turnstile version    Print the installed package version
//
// `init -- --print-model-config` writes nothing: the router runs install.mjs,
// which prints the snippet and short-circuits before any install work, so the
// router returns install.mjs's exit code verbatim.
//
// Unknown subcommand or no args prints usage and exits 2.

import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { openScriptsDatabase } from "../scripts/db.mjs"
import { TRACE_DETAIL_BOUND } from "../src/journal/schema.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, "..")
const installScript = join(repoRoot, "scripts/install.mjs")
const statusScript = join(repoRoot, "scripts/status.mjs")
const statsScript = join(repoRoot, "scripts/stats.mjs")
const evidenceScript = join(repoRoot, "scripts/evidence.mjs")
const logScript = join(repoRoot, "scripts/log.mjs")
const psScript = join(repoRoot, "scripts/ps.mjs")
const provScript = join(repoRoot, "scripts/prov.mjs")
const provViewsScript = join(repoRoot, "scripts/prov-views.mjs")
const reviewScript = join(repoRoot, "scripts/review.mjs")
const migrateScript = join(repoRoot, "scripts/migrate.mjs")
const configScript = join(repoRoot, "scripts/config.mjs")

const USAGE = `Usage: opencode-turnstile <command>

Commands:
  init      Install or sync artifacts into ~/.config/opencode
            (with --print-model-config, prints a {"agents": {...}} snippet and writes nothing)
  check     Verify installed artifacts against the manifest
            (check --repair prints which targets would be auto-repaired,
             writing nothing — a dry run of the --repair apply mode)
  uninstall Remove installed artifacts (manifest artifacts)
  status    Report per-session gate/plan state from the journal
            (status --json prints machine-readable JSON; read-only; --check-updates
             writes a 24h cache file)
            (status --check-updates checks npm for a newer turnstile; network, cached)
  stats     Aggregate journal rollups: near-miss rate over time, waiver
            frequency (per gate, per worktree), gate-fail reason breakdown,
            and token/cost per task (read-only; --json prints
            machine-readable output)
  evidence  Emit a shareable evidence summary for one task (read-only; writes
             nothing to the journal — --out writes the artifact files)
             (evidence --task <session|latest> --format json|markdown [--out <path>]
              evidence --validate <path>   re-check a committed artifact, write nothing)
  log       Print a chronological timeline of one session's journaled events
            (read-only; log [sessionID] defaults to the most recent session;
             --json prints machine-readable output)
  ps        Show the live pipeline view: which pipeline children are in
             flight (agent, round, dispatch age) and what the parent is
             waiting on (read-only; ps [sessionID] defaults to the most
             recent session; --json prints machine-readable output)
  prov      Print the decision-provenance ledger: journaled human decision
            events (prov:* rows) for one session, or every session
            (read-only; prov [sessionID]; --json prints the raw rows;
            prov --verify checks the journal hash chain and anchors;
            --verify --session <id> scopes it to one session with per-row
            inclusion proofs)
  prov-views
            Derive views over the decision ledger: origin labels for stated
            prompts, the chatter noise rate, and taste-drift aggregates over
            denials and overrides (read-only; prov-views [sessionID];
            --json prints machine-readable output)
  review     Render a per-task review bundle: the plan-delta evidence chain
             (plan verdicts, decomposition items with per-item evidence,
             files touched, gate history, reviewer verdicts, recovery rows)
             (read-only; review [sessionID|latest] defaults to the most recent
             session; --json prints machine-readable output; --plans-dir
             overrides the plan-file directory, default .opencode/plans)
  migrate    Convert the legacy file journals into the journal database
             (migrate [--dry-run] [--home <dir>]; --dry-run lists what would
             convert and writes nothing; --home overrides the turnstile home,
             absolute paths only; refuses while a legacy session is live)
  config     Show or set the user-level config stored in the journal database
             (config show [--json] prints the resolved config with the layer
             breakdown; config set <key> <value> upserts a db-layer row)
  trace      Append one trace event row to the journal database's trace
             store, usable with the plugin off
             (trace --agent <agent> --event <event> --detail "<detail>"
              [--session <sessionID>])
  version   Print the installed package version

init also accepts convenience flags (passthrough to scripts/install.mjs), with or without a leading "--" separator:
  init -- --print-model-config [--model [name=]provider/model[#variant]] [--validate]

  --print-model-config  Print a {"agents": {...}} model snippet, write nothing
  --model               Seed an agent (repeatable); ids may be multi-segment, e.g. oMLX/oQ/GLM-5.3-Flash-oQ4-mtp
  --validate            Check concrete specs against "opencode models"
                        (--model/--validate require --print-model-config, else exit 2)

A git checkout installs by linking (live edits); a package install copies.`

/**
 * Spawns an installer script with inherited stdio and resolves with its exit
 * code so this router returns the child's status verbatim.
 * @param {string} script Absolute path to the script to run.
 * @param {string[]} passthrough Arguments forwarded to the installer.
 * @returns {Promise<number>} The child's exit code.
 */
function spawnInstaller(script, passthrough) {
  return new Promise((resolveChild) => {
    const child = spawn(process.execPath, [script, ...passthrough], { stdio: "inherit" })
    child.on("error", () => resolveChild(1))
    child.on("exit", (code, signal) => {
      if (signal) process.kill(process.pid, signal)
      resolveChild(code ?? 0)
    })
  })
}

/** The trace usage line (the help text capitalizes it; parse errors don't). */
const TRACE_USAGE_LINE =
  "opencode-turnstile trace --agent <agent> --event <event> " +
  '--detail "<detail>" [--session <sessionID>]'

/**
 * Parses the `trace` arguments: `--agent`, `--event`, `--detail`, the
 * optional `--session`, and `--help`. Unknown or valueless flags throw with
 * the offending flag named.
 * @param {string[]} argv Arguments after the `trace` subcommand.
 * @returns {{ agent: string, event: string, detail: string, sessionID: string | undefined, help: boolean }}
 *     The parsed row fields (`sessionID` undefined when the flag is absent).
 * @throws {Error} On an unknown flag or a flag missing its value.
 */
function parseTraceArgs(argv) {
  const row = { agent: "", event: "", detail: "", sessionID: undefined, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const value = () => {
      i++
      if (i >= argv.length) throw new Error(`--${a.slice(2)} expects a value`)
      return argv[i]
    }
    if (a === "--agent") row.agent = value()
    else if (a === "--event") row.event = value()
    else if (a === "--detail") row.detail = value()
    else if (a === "--session") row.sessionID = value()
    else if (a === "--help") row.help = true
    else throw new Error(`unknown argument "${a}"`)
  }
  return row
}

/**
 * Appends one trace row through the opened database's trace store: the
 * detail truncates to the shared TRACE_DETAIL_BOUND (the same bound the
 * plugin's trace writes apply). The harness key is the OpenCode CLI's own.
 * @param {object} db The opened journal database.
 * @param {{ agent: string, event: string, detail: string, sessionID: string | undefined }} row
 *     The parsed row fields.
 * @returns {number} The exit code: 0 appended, 1 append failure.
 */
function appendTraceRow(db, row) {
  try {
    db.store.appendTrace({
      harness: "opencode",
      ts: new Date().toISOString(),
      agent: row.agent,
      event: row.event,
      detail: row.detail.slice(0, TRACE_DETAIL_BOUND),
      sessionID: row.sessionID,
    })
    return 0
  } catch (e) {
    console.error(`trace: append failed: ${e?.message ?? e}`)
    return 1
  } finally {
    db.close()
  }
}

/**
 * Runs the `trace` subcommand: parses `--agent`, `--event`, `--detail`, and
 * the optional `--session`, opens the turnstile database read-write, and
 * appends one unchained `trace_events` row (the same store the plugin's
 * trace writes land in).
 * @param {string[]} argv Arguments after the `trace` subcommand.
 * @returns {number} The exit code: 0 appended, 2 usage, 1 database failure.
 */
function runTrace(argv) {
  let row
  try {
    row = parseTraceArgs(argv)
  } catch (e) {
    console.error(`trace: ${e?.message ?? e}`)
    console.error(`usage: ${TRACE_USAGE_LINE}`)
    return 2
  }
  if (row.help) {
    console.log(`Usage: ${TRACE_USAGE_LINE}`)
    return 0
  }
  if (row.agent === "" || row.event === "" || row.detail === "") {
    console.error("trace: --agent, --event, and --detail are required")
    return 2
  }
  let db
  try {
    db = openScriptsDatabase(process.env)
  } catch (e) {
    console.error(`trace: could not open the journal database: ${e?.message ?? e}`)
    return 1
  }
  return appendTraceRow(db, row)
}

/**
 * Strips a leading "--" separator from the args forwarded to a spawned
 * subcommand (`init -- --print-model-config`); install.mjs rejects a literal
 * "--" as an unknown argument, so it is dropped before forwarding.
 * @param {string[]} passthrough The args after the subcommand.
 * @returns {string[]} The forwarded args.
 */
function forwardArgs(passthrough) {
  return passthrough[0] === "--" ? passthrough.slice(1) : passthrough
}

/**
 * Spawns one script surface with the forwarded args and exits with its exit
 * code (inherited stdio surfaces the child's report verbatim).
 * @param {string} script The script path to spawn.
 * @param {string[]} passthrough The args after the subcommand.
 * @returns {Promise<number>} The child's exit code (after process.exit).
 */
async function spawnSurface(script, passthrough) {
  return process.exit(await spawnInstaller(script, forwardArgs(passthrough)))
}

/**
 * Full install: manifest artifacts (plugin + agents) via a single install.mjs
 * spawn. This installer never writes to AGENTS.md: the legacy contract-block
 * installer was deleted; any pre-existing block is removed by hand by the
 * user, not by npm/init.
 *
 * Printer-mode short-circuit: --print-model-config makes init write
 * completely free. install.mjs prints the snippet and short-circuits before
 * any manifest work, so the router returns install.mjs's exit code verbatim.
 * This is what makes "print mode writes nothing" literally true.
 * @param {string[]} passthrough The args after the `init` subcommand.
 * @returns {Promise<number>} The child's exit code (after process.exit).
 */
async function runInit(passthrough) {
  return process.exit(await spawnInstaller(installScript, forwardArgs(passthrough)))
}

/**
 * Reverse the copy/symlink install via a single install.mjs spawn. Inherited
 * stdio surfaces the report verbatim; exit non-zero only if it failed. No
 * restart note is printed here; the child prints its own, gated on whether
 * it changed anything.
 * @returns {Promise<number>} The exit code (after process.exit).
 */
async function runUninstall() {
  const byInstall = await spawnInstaller(installScript, ["--uninstall"])
  return process.exit(byInstall ? 1 : 0)
}

// The spawn-per-surface commands: read-only surfaces over the journal
// database (no journal rows are written; the read-write open creates or
// repairs the database file on first use, and status --check-updates writes
// its 24h cache file), each spawning its script with forwarded args.
const SPAWN_COMMANDS = new Map([
  ["status", statusScript],
  ["stats", statsScript],
  // Evidence surface: a shareable summary of one task's journaled evidence.
  // Stdout output writes nothing; an artifact write (--out) journals one
  // emit event.
  ["evidence", evidenceScript],
  ["log", logScript],
  ["ps", psScript],
  ["prov", provScript],
  // Read-only derived views over the provenance ledger (writes nothing).
  ["prov-views", provViewsScript],
  // Read-only review-bundle surface over the journal database (writes
  // nothing).
  ["review", reviewScript],
  // The migration cutover surface: converts the legacy file journals into
  // the journal database through the storage port (scripts/migrate.mjs, the
  // thin bridge to the TS engine).
  ["migrate", migrateScript],
  // The config read/write surface over the journal database's config table
  // (scripts/config.mjs, the thin bridge to the TS engine).
  ["config", configScript],
])

async function main() {
  const [command, ...passthrough] = process.argv.slice(2)

  const surface = SPAWN_COMMANDS.get(command)
  if (surface !== undefined) return spawnSurface(surface, passthrough)

  switch (command) {
    case "init":
      return runInit(passthrough)
    case "check":
      return spawnInstaller(installScript, ["--check", ...passthrough])
    case "uninstall":
      return runUninstall()
    case "version":
      console.log(JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version)
      return
    case "trace":
      // The plugin-off trace append: one unchained trace_events row through
      // the shared storage port (the database opens read-write regardless of
      // plugin state). Inline (no spawn): the write is one port call, and the
      // router owns the exit codes (0 appended, 2 usage, 1 database failure).
      return process.exit(runTrace(passthrough))
    default:
      console.log(USAGE)
      process.exit(2)
  }
}

await main().then((code) => process.exit(code ?? 0))
