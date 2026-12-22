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
//   opencode-turnstile retention  Apply the configured journal retention cuts (works with the plugin off)
//   opencode-turnstile follow     Follow the journal from a named cursor (works with the plugin off)
//   opencode-turnstile search     Free-text search over the journal entries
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
import { openScriptsDatabase, searchMode } from "../scripts/db.mjs"
import { resolveConfig } from "../scripts/journal-fold.mjs"
import { emitJson, emitJsonError } from "../scripts/envelope.mjs"
import { TRACE_DETAIL_BOUND } from "../src/journal/schema.mjs"
import { applyRetention, planRetention } from "../src/journal/retention.mjs"
import { follow } from "../src/journal/follow.mjs"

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
const plansSearchScript = join(repoRoot, "scripts/plans-search.mjs")
const plansPruneScript = join(repoRoot, "scripts/plans-prune-main.ts")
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
             session; --json prints machine-readable output)
  plans      Search the turnstile plan store (the journal database's approvals
             full-text index) and print one line per hit: name, harness,
             updated_at, snippet, or list unapproved draft rows
             (plans --drafts [--project <dir>]) (read-only;
             plans <query> [--project <dir>]; --json prints machine-readable
             output)
  plans-prune
             Select and delete plan-store rows whose text carries no
             \`## Decomposition\` marker (plus any --key-named rows), so
             pre-shape-admission garbage rows and the approvals bound to
             them stop presenting as plan history. A --key names a
             content hash, so it matches rows in every harness and
             project scope, and --apply deletes them all
             (plans-prune [--apply] [--project <dir>] [--key <key>]...;
             the default run is a dry-run listing; --apply deletes the
             selected rows in one write unit; --json prints
             machine-readable output)
  migrate    Convert the legacy file journals into the journal database
             (migrate [--dry-run] [--prune] [--home <dir>]; --dry-run lists
             what would convert and writes nothing; --prune deletes the
             converted sources after a clean verify, exit 4 on per-path
             errors; --home overrides the turnstile home, absolute paths
             only; refuses while a legacy session is live)
  config     Show or set the user-level config stored in the journal database
             (config show [--json] prints the resolved config with the layer
             breakdown; config set <key> <value> upserts a db-layer row)
  trace      Append one trace event row to the journal database's trace
             store, usable with the plugin off
             (trace --agent <agent> --event <event> --detail "<detail>"
              [--session <sessionID>])
  retention  Apply the configured journal retention cuts
             (journal.retention.maxRows / maxAgeDays, 0 = unbounded) per
             journal family; runs at every session end with the plugin on
             (retention [--dry-run] [--harness <h>] [--json]; --dry-run
              reports the per-family cut boundaries and carve-out clamps
              without deleting; --harness scopes the run to one harness,
              default every harness)
  follow     Print journal entries in append order from a named cursor's
             persisted resume point (at-least-once: the cursor persists
             after each delivered batch, so a crash redelivers it)
             (follow --cursor <name> [--harness <h>] [--once] [--json];
              --harness scopes the follow, default every harness; --once
              exits after the first delivered batch; --json requires
              --once and prints one JSON envelope)
  search     Free-text search over the journal entries (full-text index
             when the runtime offers it, sequential scan otherwise)
             (search <query> [--harness <h>] [--type <t>] [--since <ts>]
              [--until <ts>] [--json])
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
    // TypeScript entries (the spawn-TS engine shims) need the type-stripping
    // flag; plain-JS scripts spawn unchanged.
    const nodeArgs = script.endsWith(".ts")
      ? ["--experimental-strip-types", script, ...passthrough]
      : [script, ...passthrough]
    const child = spawn(process.execPath, nodeArgs, { stdio: "inherit" })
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
  const { db, exit } = openStoreOr("trace", false)
  if (db === null) return exit
  return appendTraceRow(db, row)
}

/** The retention usage line (the help text capitalizes it; parse errors don't). */
const RETENTION_USAGE_LINE = "opencode-turnstile retention [--dry-run] [--harness <h>] [--json]"

/** The follow usage line. */
const FOLLOW_USAGE_LINE =
  "opencode-turnstile follow --cursor <name> [--harness <h>] [--once] [--json]"

/** The search usage line. */
const SEARCH_USAGE_LINE =
  "opencode-turnstile search <query> [--harness <h>] [--type <t>] [--since <ts>] [--until <ts>] [--json]"

/** The rendered search-hit payload bound (one line per hit). */
const SEARCH_TEXT_BOUND = 160

/**
 * Parses one subcommand's flags: the value flags take the next argument,
 * the boolean flags set a key, `--help` sets `help`, and everything else
 * collects as positional arguments. Unknown flags throw with the offending
 * flag named.
 * @param {string[]} argv The arguments after the subcommand.
 * @param {Record<string, "value" | "bool">} spec The flag spec keyed by the
 *     flag name without the leading dashes.
 * @returns {{ help: boolean, positional: string[] } & Record<string, string | boolean | undefined>}
 *     The parsed flags (value flags default undefined, booleans false).
 * @throws {Error} On an unknown flag or a flag missing its value.
 */
function parseFlags(argv, spec) {
  const out = { help: false, positional: [] }
  for (const [name, kind] of Object.entries(spec)) out[name] = kind === "bool" ? false : undefined
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const name = a.startsWith("--") ? a.slice(2) : ""
    if (name === "help") {
      out.help = true
    } else if (spec[name] === "bool") {
      out[name] = true
    } else if (spec[name] === "value") {
      i++
      if (i >= argv.length) throw new Error(`${a} expects a value`)
      out[name] = argv[i]
    } else if (name !== "") {
      throw new Error(`unknown argument "${a}"`)
    } else {
      out.positional.push(a)
    }
  }
  return out
}

/**
 * Prints one subcommand's usage error the JSON-aware way: an error envelope
 * in JSON mode, the message plus usage line on stderr otherwise.
 * @param {string} command The subcommand name.
 * @param {boolean} json Whether the run requested JSON output.
 * @param {string} message The error message.
 * @param {string} usageLine The subcommand's usage line.
 * @returns {number} The usage exit code (2).
 */
function usageError(command, json, message, usageLine) {
  if (json) {
    emitJsonError(command, "usage", message)
  } else {
    console.error(`${command}: ${message}`)
    console.error(`usage: ${usageLine}`)
  }
  return 2
}

/**
 * Shapes one stored entry row into the retention report's family record.
 * @param {object} plan The retention cut plan (or applied outcome).
 * @returns {Record<string, unknown>} The report record.
 */
function cutRecord(plan) {
  return {
    harness: plan.harness,
    family: plan.family,
    rawBoundary: plan.rawBoundary,
    boundary: plan.boundary,
    clamp: plan.clampCursor,
    wouldDelete: plan.wouldDelete,
    deleted: plan.deleted,
    survivors: plan.survivors,
    closedEpoch: plan.closedEpoch,
  }
}

/**
 * Renders one family's cut record as a summary line. The dry-run count is
 * the plan's `wouldDelete` (a plan's `deleted` is 0 by construction); the
 * applied count is the actual `deleted`.
 * @param {object} plan The cut record (the {@link cutRecord} shape).
 * @param {boolean} dryRun Whether this is a dry run.
 * @returns {string} The line.
 */
function cutLine(plan, dryRun) {
  const count = dryRun ? plan.wouldDelete : plan.deleted
  const verb = dryRun ? "would delete" : "deleted"
  const clamp =
    plan.clamp === null || plan.clamp === undefined ? "no clamp" : `clamp at ${plan.clamp}`
  return (
    `  ${plan.harness}/${plan.family}: ${verb} ${count} of ` +
    `${count + plan.survivors} rows (boundary ${plan.boundary}, ${clamp})`
  )
}

/**
 * Computes or applies the retention cuts for the requested scope: one
 * harness with `--harness`, every known harness in the database otherwise.
 * The CLI cut passes no epoch closer: it binds no anchor sinks, and an
 * epoch closed on a path that cannot publish its ref would fold verify red
 * forever (the plugin's next anchor run closes and publishes it).
 * @param {object} store The storage port.
 * @param {{ maxRows: number, maxAgeDays: number }} bounds The bounds.
 * @param {boolean} dryRun Whether to plan without deleting.
 * @param {string | undefined} harnessScope The `--harness` value.
 * @param {string[]} known The deduplicated known harness list (computed
 *     once by the caller and shared with the scope validation).
 * @returns {Array<object>} The per-family cut plans (and outcomes).
 */
function runCuts(store, bounds, dryRun, harnessScope, known) {
  const harnesses = harnessScope !== undefined ? [harnessScope] : known
  return harnesses.flatMap((h) =>
    dryRun ? planRetention(store, h, bounds) : applyRetention(store, h, bounds),
  )
}

/**
 * Validates an explicit `--harness` scope against the database's known
 * harnesses: a destructive run scoped to a harness that owns no family is
 * rejected (exit 2) instead of planning zero cuts and exiting 0.
 * @param {string[]} known The deduplicated known harness list.
 * @param {string | undefined} harnessScope The `--harness` value.
 * @returns {string | null} The error message, or null when valid.
 */
function retentionHarnessError(known, harnessScope) {
  if (harnessScope === undefined) return null
  if (known.includes(harnessScope)) return null
  return `unknown harness "${harnessScope}" (known harnesses: ${known.join(", ") || "none"})`
}

/**
 * Reports a subcommand's runtime failure the JSON-aware way: an error
 * envelope in JSON mode, the `<command>: <message>` line on stderr
 * otherwise, and the CLI's exit-1 contract either way.
 * @param {string} command The subcommand name.
 * @param {boolean} json Whether the run requested JSON output.
 * @param {string} message The error message.
 * @returns {number} The exit code (1).
 */
function commandFailure(command, json, message) {
  if (json) {
    emitJsonError(command, "internal", message)
  } else {
    console.error(`${command}: ${message}`)
  }
  return 1
}

/**
 * Opens the journal database for an inline subcommand, reporting an open
 * failure the JSON-aware way (the shared `could not open` failure of the
 * trace/retention/follow/search runs).
 * @param {string} command The subcommand name.
 * @param {boolean} json Whether the run requested JSON output.
 * @returns {{ db: object | null, exit: number }} The opened database, or a
 *     null db with the failure exit code (1).
 */
function openStoreOr(command, json) {
  try {
    return { db: openScriptsDatabase(process.env), exit: 0 }
  } catch (e) {
    return {
      db: null,
      exit: commandFailure(
        command,
        json,
        `could not open the journal database: ${String(e?.message ?? e)}`,
      ),
    }
  }
}

/**
 * Runs the `retention` subcommand: applies the configured
 * `journal.retention` bounds per journal family (all harnesses by default,
 * one with `--harness`), inline like `trace` because it writes to the
 * database.
 * @param {string[]} argv Arguments after the `retention` subcommand.
 * @returns {Promise<number>} The exit code: 0 applied, 2 usage, 1 database
 *     failure.
 */
async function runRetention(argv) {
  const parsed = parseSubcommandFlags(
    argv,
    { "dry-run": "bool", harness: "value", json: "bool" },
    "retention",
    RETENTION_USAGE_LINE,
  )
  if (parsed.exit !== null) return parsed.exit
  const flags = parsed.flags
  const json = flags.json === true
  const { db, exit } = openStoreOr("retention", json)
  if (db === null) return exit
  try {
    return retentionCuts(db, flags, json)
  } catch (e) {
    return commandFailure("retention", json, String(e?.message ?? e))
  } finally {
    db.close()
  }
}

/**
 * Validates the retention scope, computes or applies the cuts, and emits
 * the report. The known-harness list is derived once and threaded to both
 * the scope validation and the unscoped cut run.
 * @param {object} db The opened journal database.
 * @param {Record<string, unknown>} flags The parsed retention flags.
 * @param {boolean} json Whether JSON output was requested.
 * @returns {number} The exit code: 0 applied, 2 usage.
 */
function retentionCuts(db, flags, json) {
  const known = [...new Set(db.store.listFamilies().map((f) => f.harness))]
  const harnessError = retentionHarnessError(known, flags.harness)
  if (harnessError !== null) {
    return usageError("retention", json, harnessError, RETENTION_USAGE_LINE)
  }
  const dryRun = flags["dry-run"] === true
  const bounds = resolveConfig(process.env, null).retention
  const cuts = runCuts(db.store, bounds, dryRun, flags.harness, known)
  emitRetentionReport(dryRun, bounds, cuts, json)
  return 0
}

/**
 * Emits the retention run's per-family report: the JSON envelope or the
 * human-readable summary.
 * @param {boolean} dryRun Whether this was a dry run.
 * @param {{ maxRows: number, maxAgeDays: number }} bounds The applied bounds.
 * @param {Array<object>} cuts The per-family cut plans (and outcomes).
 * @param {boolean} json Whether JSON output was requested.
 */
function emitRetentionReport(dryRun, bounds, cuts, json) {
  const families = cuts.map((plan) => cutRecord(plan))
  if (json) {
    emitJson("retention", { dryRun, bounds, families })
    return
  }
  const mode = dryRun ? "dry run" : "applied"
  const header =
    `retention ${mode}: maxRows=${bounds.maxRows} maxAgeDays=${bounds.maxAgeDays}, ` +
    `${families.length} family(ies)`
  const lines =
    families.length === 0
      ? [`retention: nothing to delete`]
      : families.map((p) => cutLine(p, dryRun))
  process.stdout.write(`${[header, ...lines].join("\n")}\n`)
}

/**
 * Parses one stored entry payload into an object, or null when it is not a
 * plain JSON object (a raw-database write is skipped rather than printed).
 * @param {string} payload The stored payload JSON.
 * @returns {Record<string, unknown> | null} The parsed entry, or null.
 */
function parseEntryPayload(payload) {
  try {
    const parsed = JSON.parse(payload)
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Parses one subcommand's flags and handles its `--help` line. A parse
 * error reports through the JSON mode the run requested: the flag is peeked
 * from the raw argv before parsing, so `follow --json --bogus` emits the
 * usage envelope instead of the text note.
 * @param {string[]} argv The arguments after the subcommand.
 * @param {Record<string, "value" | "bool">} spec The flag spec.
 * @param {string} command The subcommand name.
 * @param {string} usageLine The subcommand's usage line.
 * @returns {{ flags: Record<string, unknown> | null, exit: number | null }}
 *     The parsed flags, or the exit code for a parse error (2) or the help
 *     print (0).
 */
function parseSubcommandFlags(argv, spec, command, usageLine) {
  const json = argv.includes("--json")
  try {
    const flags = parseFlags(argv, spec)
    if (flags.help) {
      console.log(`Usage: ${usageLine}`)
      return { flags: null, exit: 0 }
    }
    return { flags, exit: null }
  } catch (e) {
    return { flags: null, exit: usageError(command, json, String(e?.message ?? e), usageLine) }
  }
}

/**
 * Validates the follow flags: the cursor name is required and `--json`
 * needs `--once` (the envelope contract is one document per run, so a
 * streaming run has none).
 * @param {Record<string, unknown>} flags The parsed follow flags.
 * @returns {string | null} The error message, or null when valid.
 */
function followArgsError(flags) {
  if (typeof flags.cursor !== "string" || flags.cursor === "") return "--cursor <name> is required"
  if (flags.json === true && flags.once !== true) return "--json requires --once"
  return null
}

/**
 * Emits the delivered follow batch: the `--json` envelope or one JSON line
 * per entry (the payload verbatim, the same shape the journal files held).
 * @param {{ cursor: string, harness: string | undefined, json: boolean }} flags
 *     The parsed follow flags.
 * @param {{ entries: Array<object>, nextCursor: string | null }} page The
 *     delivered batch.
 */
function emitFollowBatch(flags, page) {
  if (flags.json === true) {
    emitJson("follow", {
      name: flags.cursor,
      harness: flags.harness ?? "",
      cursor: page.nextCursor,
      entries: page.entries.map((row) => parseEntryPayload(row.payload)).filter((e) => e !== null),
    })
    return
  }
  for (const row of page.entries) process.stdout.write(`${row.payload}\n`)
}

/**
 * Runs the `follow` subcommand: prints journal entries in append order from
 * a named cursor's persisted resume point, one JSON line per entry (the
 * same shape the journal files held). Without `--once` the run streams,
 * polling until a new batch arrives, until the process is interrupted;
 * `--once` exits after the first delivered batch; `--json` (which requires
 * `--once`) prints one envelope for that batch. The loop pulls each
 * delivered batch's successor, so the resume point persists behind every
 * delivered batch (at-least-once).
 * @param {string[]} argv Arguments after the `follow` subcommand.
 * @returns {Promise<number>} The exit code: 0 delivered, 2 usage, 1
 *     database failure.
 */
async function runFollow(argv) {
  const parsed = parseSubcommandFlags(
    argv,
    { cursor: "value", harness: "value", once: "bool", json: "bool" },
    "follow",
    FOLLOW_USAGE_LINE,
  )
  if (parsed.exit !== null) return parsed.exit
  const flags = parsed.flags
  const json = flags.json === true
  const invalid = followArgsError(flags)
  if (invalid !== null) return usageError("follow", json, invalid, FOLLOW_USAGE_LINE)
  const { db, exit } = openStoreOr("follow", json)
  if (db === null) return exit
  try {
    return await streamFollowBatches(db, flags, json)
  } catch (e) {
    return commandFailure("follow", json, String(e?.message ?? e))
  } finally {
    db.close()
  }
}

/**
 * Streams the follow batches and emits each one. A `--once --json` run that
 * delivers no batch (an empty journal behind the cursor) still prints its
 * one envelope with empty `entries`: the JSON contract is exactly one
 * document per run. A non-JSON run prints nothing, as before.
 * @param {object} db The opened journal database.
 * @param {Record<string, unknown>} flags The parsed follow flags.
 * @param {boolean} json Whether JSON output was requested.
 * @returns {Promise<number>} The exit code (0).
 */
async function streamFollowBatches(db, flags, json) {
  let delivered = false
  for await (const page of follow(db.store, {
    name: flags.cursor,
    harness: flags.harness ?? "",
    once: flags.once === true,
  })) {
    delivered = true
    emitFollowBatch(flags, page)
  }
  if (json && !delivered) emitFollowBatch(flags, { entries: [], nextCursor: null })
  return 0
}

/**
 * Builds the search filter from the parsed flags (unset flags constrain
 * nothing).
 * @param {Record<string, unknown>} flags The parsed search flags.
 * @returns {Record<string, unknown>} The port entry filter.
 */
function searchFilter(flags) {
  return {
    ...(flags.harness !== undefined ? { harness: flags.harness } : {}),
    ...(flags.type !== undefined ? { type: flags.type } : {}),
    ...(flags.since !== undefined ? { since: flags.since } : {}),
    ...(flags.until !== undefined ? { until: flags.until } : {}),
  }
}

/**
 * Runs the `search` subcommand: free-text search over the journal entries
 * through the port's `searchText` (the full-text index when the runtime
 * offers it, the documented sequential scan otherwise), with the
 * harness/type/time filters and the JSON output.
 * @param {string[]} argv Arguments after the `search` subcommand.
 * @returns {Promise<number>} The exit code: 0 searched, 2 usage, 1 database
 *     failure.
 */
async function runSearch(argv) {
  const parsed = parseSubcommandFlags(
    argv,
    { harness: "value", type: "value", since: "value", until: "value", json: "bool" },
    "search",
    SEARCH_USAGE_LINE,
  )
  if (parsed.exit !== null) return parsed.exit
  const flags = parsed.flags
  const json = flags.json === true
  const query = flags.positional.join(" ").trim()
  if (query === "") return usageError("search", json, "a query is required", SEARCH_USAGE_LINE)
  const { db, exit } = openStoreOr("search", json)
  if (db === null) return exit
  try {
    emitSearchRows(db.store, query, db.store.searchText(query, searchFilter(flags)), json)
    return 0
  } catch (e) {
    return commandFailure("search", json, String(e?.message ?? e))
  } finally {
    db.close()
  }
}

/**
 * Emits the search hits: the JSON envelope or one line per hit.
 * @param {object} store The storage port (for the search-mode report).
 * @param {string} query The raw query.
 * @param {Array<object>} rows The matching rows.
 * @param {boolean} json Whether JSON output was requested.
 */
function emitSearchRows(store, query, rows, json) {
  if (json) {
    emitJson("search", {
      query,
      mode: searchMode(store),
      rows: rows.map((row) => ({
        harness: row.harness,
        family: row.family,
        seq: row.seq,
        ts: row.ts,
        type: row.type,
        sessionID: row.sessionID,
        payload: parseEntryPayload(row.payload),
      })),
    })
    return
  }
  for (const row of rows) {
    const payload =
      row.payload.length > SEARCH_TEXT_BOUND
        ? `${row.payload.slice(0, SEARCH_TEXT_BOUND)}…`
        : row.payload
    process.stdout.write(
      `[${row.harness}/${row.family}#${row.seq}] ${row.ts} ${row.type}: ${payload}\n`,
    )
  }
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

// The spawn-per-surface commands: surfaces over the journal database, each
// spawning its script with forwarded args. Most are read-only (no journal
// rows are written; the read-write open creates or repairs the database file
// on first use, and status --check-updates writes its 24h cache file);
// migrate, config, and plans-prune write through the storage port.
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
  // Read-only plan-store search surface (writes nothing).
  ["plans", plansSearchScript],
  // The plan-store maintenance surface: selects and deletes unshaped plan
  // rows (and --key-named rows) through the storage port (scripts/
  // plans-prune-main.ts, the spawn-TS shim to src/gates/plans-prune.ts).
  ["plans-prune", plansPruneScript],
  // The migration cutover surface: converts the legacy file journals into
  // the journal database through the storage port (scripts/migrate.mjs, the
  // thin bridge to the TS engine).
  ["migrate", migrateScript],
  // The config read/write surface over the journal database's config table
  // (scripts/config.mjs, the thin bridge to the TS engine).
  ["config", configScript],
])

// The inline commands: handled in this router (no spawn) because they write
// to the journal database through the storage port (the SPAWN_COMMANDS
// surfaces are read-only) or own their usage rejections and JSON envelopes.
// Each handler returns its exit code; the router exits with it.
const INLINE_COMMANDS = new Map([
  // The plugin-off trace append: one unchained trace_events row through the
  // shared storage port (the database opens read-write regardless of plugin
  // state); the write is one port call.
  ["trace", (argv) => process.exit(runTrace(argv))],
  // The retention maintenance step (a write, so not under the read-only
  // spawn map).
  ["retention", async (argv) => process.exit(await runRetention(argv))],
  // The durable tail consumer (persists the follow cursor: a write).
  ["follow", async (argv) => process.exit(await runFollow(argv))],
  // The free-text search surface (read-only, inline for the usage
  // rejections and the JSON envelope).
  ["search", async (argv) => process.exit(await runSearch(argv))],
])

/**
 * Installs the CLI's EPIPE guard on stdout: a closed downstream pipe
 * (`follow ... | head`) fails the next write asynchronously with an EPIPE
 * error event no try/catch around the emit can see, so the standard CLI
 * idiom applies: exit 0 quietly on EPIPE, re-throw anything else.
 * @returns {void}
 */
function installEpipeGuard() {
  process.stdout.on("error", (err) => {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === "EPIPE") process.exit(0)
    throw err
  })
}

async function main() {
  installEpipeGuard()
  const [command, ...passthrough] = process.argv.slice(2)

  const surface = SPAWN_COMMANDS.get(command)
  if (surface !== undefined) return spawnSurface(surface, passthrough)

  const inline = INLINE_COMMANDS.get(command)
  if (inline !== undefined) return inline(passthrough)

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
    default:
      console.log(USAGE)
      process.exit(2)
  }
}

await main().then((code) => process.exit(code ?? 0))
