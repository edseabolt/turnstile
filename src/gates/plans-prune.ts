/**
 * The plan store's maintenance surface (`opencode-turnstile plans-prune`).
 * Pre-shape-admission garbage rows (dispatch boilerplate and prompts recorded
 * as unapproved draft plans) are selected by the same shape check the
 * admission paths enforce and deleted through the storage port. Approved rows
 * (every scheme the approval read-back honors: `spec` and the legacy untagged
 * shapes) and canonical no-decomposition plans are never auto-selected; an
 * explicit `--key` remains the deliberate escape hatch for any row. The
 * journal's `GATE`/`VERDICT` history is untouched.
 */

import * as fs from "node:fs"
import { join } from "node:path"

import { DRAFT_SCHEME, carriesPlanShape } from "./plans-store.ts"
import { projectScope } from "../state/ledger.ts"
import { thrownReason } from "../journal/migrate-prune.ts"
import type { ApprovalRow, JournalStore } from "../journal/store.ts"
import { DATABASE_FILE_NAME } from "../journal/journal.ts"
import { closeDatabase, openDatabase } from "../journal/db.ts"
import { resolveHome } from "../../scripts/journal-read.mjs"
import { emitJson, emitJsonError } from "../../scripts/envelope.mjs"

/** One approval row picked for deletion, with why it was picked. */
export interface PruneCandidate {
  /** The approval row as read from the store. */
  row: ApprovalRow
  /** `unshaped` when the row is an unapproved draft whose text carries no plan
   * shape (neither a Decomposition heading nor the canonical no-decomposition
   * declaration); `key` when only an explicit `--key` named it. */
  reason: "unshaped" | "key"
}

/** The outcome of one plans-prune run. */
export interface PlansPruneReport {
  /** Whether the selected rows were deleted (`--apply`) or only listed. */
  applied: boolean
  /** How many approval rows the selection scanned. */
  scanned: number
  /** How many rows were selected for deletion; a row already gone counts
   * (0 on a dry run). */
  deleted: number
  /** The rows picked for deletion, in scan order. */
  selected: PruneCandidate[]
}

/** The options for one plans-prune run over an open store. */
export interface PlansPruneOptions {
  /** Delete the selected rows when true; list them only when false. */
  apply: boolean
  /** Content keys named explicitly with `--key` (the escape hatch for rows
   * the marker criterion cannot judge). */
  keys: ReadonlySet<string>
  /** Project scope tokens to narrow the scan to; every scope when omitted
   * (a provided empty set selects nothing). */
  projects?: ReadonlySet<string>
}

const PLANS_PRUNE_USAGE =
  "usage: opencode-turnstile plans-prune [--apply] [--project <dir>] [--key <key>]... [--json] [--help]"

/**
 * Picks the rows to delete: an unapproved draft row (`scheme` `"draft"`) whose
 * text carries no plan shape (`carriesPlanShape`: neither a Decomposition
 * heading nor the canonical `No decomposition:` declaration) is selected as
 * `unshaped`; every other row (approved, legacy-untagged, or textless) or a
 * shaped row is selected as `key` only when `keys` names its content key. A
 * row matching both reports `unshaped`.
 * @param rows The approval rows to judge.
 * @param keys The explicitly named content keys.
 * @returns One candidate per selected row, in scan order.
 */
export function selectPruneCandidates(
  rows: readonly ApprovalRow[],
  keys: ReadonlySet<string>,
): PruneCandidate[] {
  const selected: PruneCandidate[] = []
  for (const row of rows) {
    if (row.plan !== null && row.scheme === DRAFT_SCHEME && !carriesPlanShape(row.plan))
      selected.push({ row, reason: "unshaped" })
    else if (keys.has(row.key)) selected.push({ row, reason: "key" })
  }
  return selected
}

/**
 * Deletes every selected row in one write unit (all-or-nothing: a failing
 * delete rolls the whole unit back). Deleting a row also deletes the durable
 * approvals bound to it (a `spec`-scheme row is the approval record); the
 * full-text index stays consistent through the table's delete trigger.
 * @param store The open storage port.
 * @param candidates The rows to delete.
 * @returns The number of rows deleted (0 when there is nothing to delete, so
 *     no write unit opens).
 */
export function prunePlanRows(store: JournalStore, candidates: readonly PruneCandidate[]): number {
  if (candidates.length === 0) return 0
  store.withImmediateWrite((tx) => {
    for (const candidate of candidates) {
      tx.deleteApproval(candidate.row.harness, candidate.row.project, candidate.row.key)
    }
  })
  return candidates.length
}

/**
 * Runs one plans-prune selection (and deletion on `apply`) over an open
 * store: scan the approval rows, narrow to the requested project scopes,
 * pick the candidates, and delete them when applying.
 * @param store The open storage port.
 * @param options The apply flag, the named keys, and the optional project
 *     scopes.
 * @returns The run's report.
 */
export function pruneUnshapedPlans(
  store: JournalStore,
  options: PlansPruneOptions,
): PlansPruneReport {
  const rows = store.allApprovals()
  const scoped =
    options.projects !== undefined ? rows.filter((row) => options.projects!.has(row.project)) : rows
  const selected = selectPruneCandidates(scoped, options.keys)
  const deleted = options.apply ? prunePlanRows(store, selected) : 0
  return { applied: options.apply, scanned: scoped.length, deleted, selected }
}

/**
 * Renders the run's report as text: a scanned/selected header (with the
 * dry-run marker) and one line per selected row.
 * @param report The run's report.
 * @returns The multi-line report text (no trailing newline).
 */
export function formatPlansPruneReport(report: PlansPruneReport): string {
  const header =
    `plans-prune: ${report.scanned} rows scanned, ${report.selected.length} selected` +
    (report.applied ? "" : " (dry run; nothing deleted)")
  const lines = report.selected.map(({ row, reason }) => {
    const scheme = row.scheme ?? "-"
    const provenance = row.provenance ?? "-"
    return `${reason}  ${row.name}  ${row.harness}  ${row.project}  ${scheme}  ${provenance}  ${row.updatedAt}  key=${row.key}`
  })
  return [header, ...lines].join("\n")
}

/** The plans-prune CLI arguments. */
interface PlansPruneArgs {
  /** `--apply`: delete the selected rows. */
  apply: boolean
  /** `--project <dir>`: the project directory narrowing the scan. */
  project: string | null
  /** `--key <key>` values, repeatable. */
  keys: string[]
  /** `--json`: the machine-readable envelope. */
  json: boolean
  /** `--help`: the usage text. */
  help: boolean
}

/**
 * Reports a plans-prune usage error: the reason and the usage line on stderr
 * (the error envelope on stdout with `--json`).
 * @param reason What is wrong with the arguments.
 * @param json Whether JSON output was requested.
 * @returns The process exit code (2).
 */
function plansPruneUsageError(reason: string, json: boolean): number {
  if (json) emitJsonError("plans-prune", "usage", reason)
  else process.stderr.write(`plans-prune: ${reason}\n${PLANS_PRUNE_USAGE}\n`)
  return 2
}

/**
 * Parses the plans-prune arguments: `--apply`, `--project <dir>`,
 * `--key <key>` (repeatable), `--json`, and `--help`. Unknown or valueless
 * flags are usage errors.
 * @param argv The arguments after the `plans-prune` subcommand.
 * @returns The parsed arguments, or the usage exit code.
 */
function parsePlansPruneArgs(argv: readonly string[]): PlansPruneArgs | number {
  const args: PlansPruneArgs = { apply: false, project: null, keys: [], json: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--apply") args.apply = true
    else if (arg === "--json") args.json = true
    else if (arg === "--help") args.help = true
    else if (arg === "--project" || arg === "--key") {
      const value = argv[i + 1]
      if (value === undefined) return plansPruneUsageError(`missing value for ${arg}`, args.json)
      if (arg === "--project") args.project = value
      else args.keys.push(value)
      i += 1
    } else return plansPruneUsageError(`unknown argument "${arg}"`, args.json)
  }
  return args
}

/**
 * Reports a plans-prune failure: the message on stderr (the error envelope on
 * stdout with `--json`).
 * @param json Whether JSON output was requested.
 * @param e The caught error.
 * @returns The process exit code (1).
 */
function plansPruneFailure(json: boolean, e: unknown): number {
  const message = thrownReason(e)
  if (json) emitJsonError("plans-prune", "internal", message)
  else process.stderr.write(`plans-prune: ${message}\n`)
  return 1
}

/**
 * Emits the run's report: the JSON envelope or the text rendering.
 * @param report The run's report.
 * @param json Whether JSON output was requested.
 */
function emitPlansPruneReport(report: PlansPruneReport, json: boolean): void {
  if (json) {
    emitJson("plans-prune", {
      applied: report.applied,
      scanned: report.scanned,
      deleted: report.deleted,
      selected: report.selected.map(({ row, reason }) => ({
        reason,
        name: row.name,
        harness: row.harness,
        project: row.project,
        key: row.key,
        scheme: row.scheme,
        provenance: row.provenance,
        updatedAt: row.updatedAt,
      })),
    })
    return
  }
  process.stdout.write(`${formatPlansPruneReport(report)}\n`)
}

/**
 * Opens the journal database, runs one plans-prune pass, and emits the
 * report. The database opens read-only for a dry run and read-write for
 * `--apply`; a missing database exits 0 with a note and any open or write
 * failure exits 1. The existence check and the open are not atomic: a
 * database removed in between is recreated empty by the read-write
 * `--apply` open, and the run then reports zero rows.
 * @param args The parsed CLI arguments.
 * @returns The process exit code.
 */
function runPlansPrunePass(args: PlansPruneArgs): number {
  const dbPath = join(resolveHome(process.env), DATABASE_FILE_NAME)
  if (!fs.existsSync(dbPath)) {
    const note = `no journal database at ${dbPath}; nothing to prune`
    if (args.json) {
      process.stderr.write(`plans-prune: ${note}\n`)
      emitJson("plans-prune", { applied: false, scanned: 0, deleted: 0, selected: [] })
    } else process.stdout.write(`plans-prune: ${note}\n`)
    return 0
  }
  try {
    return runPlansPruneOver(dbPath, args)
  } catch (e) {
    return plansPruneFailure(args.json, e)
  }
}

/**
 * Warns when one delete-capable selection reaches more than one
 * `(harness, project)` scope: keys are content hashes, so a `--key` pick
 * matches rows in every scope and `--apply` deletes them all.
 * @param selected The rows picked for deletion.
 */
function warnWhenSelectionSpansScopes(selected: readonly PruneCandidate[]): void {
  const scopes = new Set(selected.map((c) => `${c.row.harness}/${c.row.project}`))
  if (scopes.size > 1)
    process.stderr.write(
      `plans-prune: warning: the selection spans ${scopes.size} harness/project scopes;` +
        ` --apply deletes in every one of them\n`,
    )
}

/**
 * Opens the database and runs one pass over it, closing the database when
 * the pass ends either way. The open's read-only flag follows `--apply`.
 * The selection runs first so a cross-scope warning precedes the delete;
 * with `--project`, a scan that matched no rows prints a hint (a possible
 * path typo).
 * @param dbPath The journal database path.
 * @param args The parsed CLI arguments.
 * @returns The process exit code (0).
 */
function runPlansPruneOver(dbPath: string, args: PlansPruneArgs): number {
  const opened = openDatabase(dbPath, { readOnly: !args.apply })
  try {
    const selection = pruneUnshapedPlans(opened.store, {
      apply: false,
      keys: new Set(args.keys),
      projects: args.project === null ? undefined : new Set([projectScope(args.project)]),
    })
    if (args.apply) warnWhenSelectionSpansScopes(selection.selected)
    const report: PlansPruneReport = args.apply
      ? { ...selection, applied: true, deleted: prunePlanRows(opened.store, selection.selected) }
      : selection
    if (args.project !== null && report.scanned === 0)
      process.stderr.write(
        "plans-prune: the --project scope matched no rows; check the path for a typo\n",
      )
    emitPlansPruneReport(report, args.json)
    return 0
  } finally {
    closeDatabase(opened)
  }
}

/**
 * The plans-prune CLI body: parse the arguments, print the usage on
 * `--help`, otherwise run one pass over the resolved home's journal database.
 * Usage errors exit 2, database failures exit 1, a missing database exits 0
 * with a note.
 * @param argv The arguments after the `plans-prune` subcommand.
 * @returns The process exit code.
 */
export function runPlansPruneCli(argv: readonly string[]): number {
  const parsed = parsePlansPruneArgs(argv)
  if (typeof parsed === "number") return parsed
  if (parsed.help) {
    process.stdout.write(
      `Usage: opencode-turnstile plans-prune [--apply] [--project <dir>] [--key <key>]... [--json] [--help]\n\n` +
        `Select and delete unapproved draft plan-store rows whose text carries\n` +
        `no plan shape: neither a Decomposition heading (either level) nor the\n` +
        `canonical No decomposition: declaration. Approved rows (spec scheme and\n` +
        `legacy untagged) and declared no-decomposition plans are never picked\n` +
        `automatically; the default run is a dry-run listing and --apply deletes\n` +
        `the selected rows in one write unit. --json prints the machine-readable\n` +
        `report. A --key names a content hash, so it matches and deletes any row\n` +
        `it names in every harness and project scope, approved rows included (a\n` +
        `multi-scope selection warns).\n`,
    )
    return 0
  }
  return runPlansPrunePass(parsed)
}
