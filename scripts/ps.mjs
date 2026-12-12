#!/usr/bin/env node
// Read-only live view of one session's in-flight pipeline children.
//
// This is the `turnstile ps` surface: it answers "where is the pipeline
// right now?" from the journal alone — which of planner/plan-reviewer/
// executor/test-runner/reviewer was dispatched, which round, how long ago,
// whether it is still running or done, and what the parent is waiting on.
// It never writes anything and never blocks. Like scripts/log.mjs it is a
// plain ESM script outside the 100% coverage gate (bin/ and scripts/ never
// are), exercised by tests/cli/ps.test.ts via spawn rather than imported.
//
// "In flight" is inferred from the journal tail: a child whose last dispatch
// has no later verdict row attributed to it is reported `running`; this can
// over-report on a crashed session, mitigated by the dispatch-age field.
//
//   opencode-turnstile ps [sessionID] [--json]
//   opencode-turnstile ps --help       This usage. Unknown flags exit 2.

import { dbPathFor, openScriptsDatabase, readSessionTreeEntries, readTailEntries } from "./db.mjs"
import {
  childIDsOf,
  finalGateState,
  inFlightChildren,
  newestSessionIDOf,
  parentWaitState,
  relativeAgeOf,
  requireSessionShape,
  resolveConfig,
} from "./journal-fold.mjs"
import { emitJson, emitJsonError, runWithRuntimeGuard } from "./envelope.mjs"

const USAGE = `Usage: opencode-turnstile ps [sessionID] [--json]

Prints the live pipeline view for one session: which pipeline children are
in flight (agent, round, dispatch age) and what the parent is waiting on.
Read-only: nothing is written. Without a sessionID, the most recent
per-session journal is used.

Options:
  --json      Print machine-readable JSON instead of the rendered view
  --help      Show this help`

/**
 * Parses the ps arguments. Recognizes one optional positional sessionID,
 * --json, and --help; anything else is unknown and fails with exit code 2
 * (log parity). Not folded into a shared arg parser with log.mjs: log's loop
 * is index-based for the value-taking `--tail <n>` flag while ps's is a flat
 * for-of, so a shared abstraction would contort one of the two surfaces (the
 * newest-sink pick they do share is journal-fold.mjs's `newestSessionIDOf`).
 * @param {string[]} argv Arguments after the `ps` subcommand.
 * @returns {{ sessionID: string, json: boolean, help: boolean }} Parsed args.
 */
function parsePsArgs(argv) {
  const out = { sessionID: "", json: false, help: false }
  for (const a of argv) {
    if (a === "--json") out.json = true
    else if (a === "--help") out.help = true
    else if (a.startsWith("--")) throw new Error(`unknown argument "${a}"`)
    else if (out.sessionID === "") out.sessionID = a
    else throw new Error(`unexpected extra argument "${a}"`)
  }
  return out
}

/**
 * Reads the session's journal entries from the tail read: the requested
 * session's rows plus its child-keyed rows (child-edge rows carry the child
 * session ID). The tail read is already ts-ordered; the filter keeps that
 * order and re-applies the global tail bound.
 * @param {Record<string, unknown>[]} tail The journal tail, oldest-first.
 * @param {string} sessionID The requested parent session ID.
 * @param {number} tailLines The global tail bound in rows.
 * @returns {Record<string, unknown>[]} The session's entries, oldest-first.
 */
function readSessionEntries(tail, sessionID, tailLines) {
  const keep = childIDsOf(tail, sessionID)
  keep.add(sessionID)
  return tail.filter((e) => keep.has(e.sessionID)).slice(-tailLines)
}

/**
 * Renders one in-flight child row: agent, round, state, and dispatch age.
 * @param {{ agent: string, round: number, ageSeconds: number, state: string }} c The child row.
 * @returns {string} The rendered line.
 */
function renderChild(c) {
  const agent = c.agent.padEnd(14)
  return `  ${agent} round ${c.round}  ${c.state.padEnd(8)}  ${relativeAgeOf(c.ageSeconds)}`
}

/**
 * Renders the human-readable ps view.
 * @param {string} sessionID The rendered session ID.
 * @param {{ agent: string, round: number, ageSeconds: number, state: string }[]} children The in-flight children.
 * @param {string} waitingOn The parent's wait state.
 * @param {"PASS" | "FAIL" | "none"} gate The final gate state.
 * @returns {string} The rendered text.
 */
function renderPs(sessionID, children, waitingOn, gate) {
  const out = [`pipeline ps ${sessionID}`]
  if (children.length === 0) out.push("  (no pipeline children dispatched)")
  for (const c of children) out.push(renderChild(c))
  out.push(`waiting on: ${waitingOn}`)
  out.push(`gate: ${gate === "none" ? "none yet" : `${gate} (last)`}`)
  return out.join("\n")
}

/**
 * Resolves the session and reads its entries. A validated explicit session
 * ID reads its own session tree through the store (the session's rows plus
 * its child-keyed rows, wherever they live), with the tail bound applied to
 * the session's own rows, so a quiet session's rows render even when a hot
 * newer session fills the global tail. Without one, the global tail is read
 * only to pick the newest session, and its entries are filtered from that
 * tail (log parity: the newest-row pick is the database counterpart of the
 * file readers' newest-sink and shared-tail fallbacks).
 * @param {string | null} explicit The validated explicit session ID, or null
 *     when absent.
 * @param {object} db The opened journal database.
 * @param {number} tailLines The tail bound in rows.
 * @returns {{ sessionID: string, entries: Record<string, unknown>[] }} The
 *     resolved session and its entries (empty when nothing is recorded).
 */
function resolveAndRead(explicit, db, tailLines) {
  if (explicit !== null) {
    return {
      sessionID: explicit,
      entries: readSessionTreeEntries(db.store, explicit, tailLines).entries,
    }
  }
  const tail = readTailEntries(db.store, tailLines).entries
  const sessionID = newestSessionIDOf(tail)
  return { sessionID, entries: readSessionEntries(tail, sessionID, tailLines) }
}

/**
 * Resolves the requested session and reads its entries from the database:
 * a validated explicit session ID reads its own session tree, and an absent
 * one falls back to the newest session in the global tail (see
 * {@link resolveAndRead}). A malformed explicit ID is a usage error.
 * @param {{ sessionID: string, json: boolean }} args The parsed args.
 * @param {string} home The turnstile home.
 * @param {number} tailLines The tail bound in rows.
 * @returns {{ sessionID: string, entries: Record<string, unknown>[] } | number}
 *     The resolved session with its entries, or the exit code for a malformed
 *     explicit session ID (2).
 */
function resolveSessionAndRead(args, home, tailLines) {
  let explicit = null
  if (args.sessionID !== "") {
    try {
      explicit = requireSessionShape(args.sessionID)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (args.json) emitJsonError("ps", "usage", msg)
      process.stderr.write(`${msg}\n`)
      return 2
    }
  }
  const db = openScriptsDatabase(process.env, home)
  try {
    return resolveAndRead(explicit, db, tailLines)
  } finally {
    db.close()
  }
}

/**
 * Prints the ps result: the no-journal note (or its JSON shape) for an empty
 * resolution, else the rendered view (or its JSON shape).
 * @param {{ json: boolean }} args The parsed args.
 * @param {string} home The turnstile home.
 * @param {{ sessionID: string, entries: Record<string, unknown>[] }} resolved
 *     The resolved session and its entries.
 */
function emitPs(args, home, resolved) {
  const { sessionID, entries } = resolved
  if (sessionID === "") {
    if (args.json) {
      emitJson("ps", { sessionID: "", children: [], waitingOn: null, gate: null })
    } else {
      process.stdout.write(
        `No turnstile journal yet at ${dbPathFor(process.env, home)} — nothing to report.\n`,
      )
    }
    return
  }
  const children = inFlightChildren(entries, sessionID, Date.now())
  const waitingOn = parentWaitState(entries)
  const gate = finalGateState(entries)
  if (args.json) {
    emitJson("ps", { sessionID, children, waitingOn, gate })
  } else {
    process.stdout.write(`${renderPs(sessionID, children, waitingOn, gate)}\n`)
  }
}

/**
 * Entry point. Parses args, resolves the session, reads the journal, and
 * prints. Missing or unreadable journals exit 0 with a note (fail-open);
 * usage errors exit 2.
 * @param {string[]} argv Arguments after the `ps` subcommand.
 * @returns {number} The process exit code.
 */
function main(argv) {
  let args
  try {
    args = parsePsArgs(argv)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (argv.includes("--json")) emitJsonError("ps", "usage", msg)
    process.stderr.write(`${msg}\n`)
    process.stderr.write("usage: opencode-turnstile ps [sessionID] [--json]\n")
    return 2
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  try {
    const { home, tailLines } = resolveConfig(process.env, null)
    const resolved = resolveSessionAndRead(args, home, tailLines)
    if (typeof resolved === "number") return resolved
    emitPs(args, home, resolved)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    process.stderr.write(`ps: journal unavailable (${msg})\n`)
    if (argv.includes("--json")) {
      emitJsonError("ps", "journal-read", msg)
      return 1
    }
  }
  return 0
}

process.exit(
  runWithRuntimeGuard(
    "ps",
    () => process.argv.includes("--json"),
    () => main(process.argv.slice(2)),
  ) ?? 0,
)
