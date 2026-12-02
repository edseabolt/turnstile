#!/usr/bin/env node
// Read-only aggregate rollups over the turnstile JSONL journal.
//
// This is the `turnstile stats` surface: it folds the same journal stream as
// `status` (shared file plus every per-session sink family, ts-ordered,
// `replayTailLines` tail, cross-sink dedupe) into four rollups: the
// marker near-miss rate by UTC day, waiver frequency per gate and per
// worktree fingerprint, the blocked-reason breakdown, and token/cost per
// task. It never touches the host and writes nothing. It is deliberately a
// plain ESM script outside the 100% coverage gate (bin/ and scripts/ never
// are), and it is exercised by tests/cli/stats.test.ts via spawn rather
// than imported.
//
// The folds are shared with status.mjs via scripts/journal-read.mjs (DRY):
// this script only renders their outputs.
//
//   opencode-turnstile stats            Human-readable tables.
//   opencode-turnstile stats --json     Machine-readable JSON.
//   opencode-turnstile stats --help     This usage. Unknown flags exit 2.

import * as path from "node:path"
import { emitJson, emitJsonError, runWithRuntimeGuard } from "./envelope.mjs"
import {
  resolveConfig,
  readJournal,
  telemetryEntriesOf,
  countMarkerNearMisses,
  waiverBreakdown,
  countBlockedReasons,
  tokenRowsOf,
  agentBySessionOf,
  buildTokenUsage,
  fmtSession,
} from "./journal-read.mjs"

const USAGE = `Usage: opencode-turnstile stats [--json]

Aggregates rollups over the journal tail: near-miss rate by day, waiver
frequency per gate and per worktree, the gate-fail reason breakdown, and
token/cost per task. Read-only: nothing is written.

Options:
  --json            Print machine-readable JSON instead of the tables
  --help            Show this help`

/**
 * Counts the distinct UTC days with any journal activity in the walked
 * lines (the rate denominator): a row without a parseable `ts` contributes
 * no day.
 * @param {Record<string, unknown> | null[]} entries Parsed journal entries.
 * @returns {number} The distinct active-day count.
 */
function activeDaysOf(entries) {
  const days = new Set()
  for (const e of entries) {
    const ts = typeof e?.ts === "string" ? e.ts : ""
    const time = ts === "" ? NaN : Date.parse(ts)
    if (!Number.isFinite(time)) continue
    // UTC day bucket, the same convention countMarkerNearMisses uses, so the
    // rate's numerator and denominator share a day definition.
    days.add(new Date(time).toISOString().split("T")[0])
  }
  return days.size
}

/**
 * Renders the near-miss block: one line per UTC day with near misses, then
 * the rate line (total ÷ distinct active journal days). With zero active
 * days the rate line is omitted (a division by zero renders nothing).
 * @param {{ total: number, byDay: Record<string, number> }} nearMisses The
 *     near-miss fold (from countMarkerNearMisses).
 * @param {number} activeDays Distinct UTC days with any journal activity.
 * @returns {string[]} The rendered lines.
 */
function renderNearMissLines(nearMisses, activeDays) {
  const out = []
  for (const [day, count] of Object.entries(nearMisses.byDay)) {
    out.push(`near misses ${day}: ${count}`)
  }
  if (nearMisses.total === 0) out.push("near misses: 0")
  if (activeDays > 0) {
    out.push(
      `near-miss rate: ${(nearMisses.total / activeDays).toFixed(2)}/day over ${activeDays} active days`,
    )
  }
  return out
}

/**
 * Renders the waiver block: one per-gate line and one line per worktree
 * fingerprint (rows without a usable `fp` group under "(none)").
 * @param {{ byGate: { plan: number, reviewer: number }, byWorktree: Record<string, number>, total: number }} waivers
 *     The waiver fold (from waiverBreakdown).
 * @returns {string[]} The rendered lines.
 */
function renderWaiverLines(waivers) {
  const out = [`waivers by gate: plan=${waivers.byGate.plan}, reviewer=${waivers.byGate.reviewer}`]
  for (const [fp, count] of Object.entries(waivers.byWorktree)) {
    out.push(`waivers by worktree: ${fp}  ${count}`)
  }
  if (Object.keys(waivers.byWorktree).length === 0) out.push("waivers by worktree: none")
  return out
}

/**
 * Renders the blocked-reason block: one `reason count` line per reason,
 * or a `none` line when the journal holds no blocked rows.
 * @param {Array<[string, number]>} blockedReasons The sorted reason pairs
 *     (from countBlockedReasons).
 * @returns {string[]} The rendered lines.
 */
function renderBlockedLines(blockedReasons) {
  if (blockedReasons.length === 0) return ["blocked reasons: none"]
  return ["blocked reasons:", ...blockedReasons.map(([reason, count]) => `  ${reason}  ${count}`)]
}

/**
 * Renders the token block: one line per task root plus a total line, in the
 * same format as status's token rollup. Rendered only when the journal
 * holds token-usage rows.
 * @param {{ byParent: Record<string, Record<string, number>>, total: Record<string, number> } | null} tokenUsage
 *     The rollup block (from buildTokenUsage), or null without token rows.
 * @returns {string[]} The rendered lines.
 */
function renderTokenLines(tokenUsage) {
  if (tokenUsage === null) return []
  const fmt = (t) =>
    `in ${t.input} out ${t.output} reason ${t.reasoning} cacheR ${t.cacheRead} ` +
    `cacheW ${t.cacheWrite}  $${t.cost.toFixed(4)}`
  const out = []
  for (const [parent, t] of Object.entries(tokenUsage.byParent)) {
    out.push(`tokens: ${fmtSession(parent)}  ${fmt(t)}`)
  }
  out.push(`tokens: total  ${fmt(tokenUsage.total)}`)
  return out
}

/**
 * Parses the stats arguments. Recognizes --json and --help; anything else
 * is an unknown flag and fails with exit code 2.
 * @param {string[]} argv Arguments after the `stats` subcommand.
 * @returns {{ json: boolean, help: boolean }} Parsed flags.
 */
function parseArgs(argv) {
  const json = argv.includes("--json")
  const help = argv.includes("--help")
  for (const a of argv) {
    if (a === "--json" || a === "--help") continue
    throw new Error(`unknown argument "${a}"`)
  }
  return { json, help }
}

/**
 * Entry point. Parses args, resolves the journal, folds, and prints.
 * @param {string[]} argv Arguments after the `stats` subcommand.
 * @returns {Promise<number>} The process exit code.
 */
async function main(argv) {
  let flags
  try {
    flags = parseArgs(argv)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (argv.includes("--json")) emitJsonError("stats", "usage", msg)
    process.stderr.write(`${msg}\n`)
    process.stderr.write("usage: opencode-turnstile stats [--json]\n")
    return 2
  }
  if (flags.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }

  const { metricsDir, tailLines } = resolveConfig(process.env, null)
  const journalPath = path.join(metricsDir, "turnstile.jsonl")
  const { lines } = readJournal(journalPath, path.join(metricsDir, "sessions"), tailLines)
  const entries = telemetryEntriesOf(lines)

  const nearMisses = countMarkerNearMisses(entries)
  const waivers = waiverBreakdown(entries)
  const blockedReasons = countBlockedReasons(entries)
  const tokenRows = tokenRowsOf(lines)
  const tokenUsage =
    tokenRows.length > 0 ? buildTokenUsage(tokenRows, agentBySessionOf(lines)) : null

  if (flags.json) {
    emitJson("stats", {
      nearMisses,
      waiverBreakdown: waivers,
      blockedReasons: Object.fromEntries(blockedReasons),
      tokenUsage,
    })
    return 0
  }

  const out = [`turnstile stats — ${journalPath}`]
  out.push(...renderNearMissLines(nearMisses, activeDaysOf(entries)))
  out.push(...renderWaiverLines(waivers))
  out.push(...renderBlockedLines(blockedReasons))
  out.push(...renderTokenLines(tokenUsage))
  process.stdout.write(`${out.join("\n")}\n`)
  return 0
}

runWithRuntimeGuard(
  "stats",
  () => process.argv.includes("--json"),
  () => main(process.argv.slice(2)),
).then((code) => process.exit(code ?? 0))
