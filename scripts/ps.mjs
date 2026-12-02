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

import {
  dedupeSinks,
  finalGateState,
  inFlightChildren,
  lastSharedSessionID,
  newestSinkSessionID,
  parentWaitState,
  parseLine,
  readFileGenerations,
  relativeAgeOf,
  REPLAY_SESSION_RE,
  requireSessionShape,
  resolveConfig,
  sessionSinkPaths,
  tsKey,
} from "./journal-read.mjs"
import * as path from "node:path"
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
 * newest-sink pick they do share lives in journal-read.mjs).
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
 * Resolves the session to render: an explicit positional wins (shape
 * validated); otherwise the newest per-session sink; otherwise the last
 * distinct sessionID in the shared journal's tail (the shared-file fallback
 * for `journalPerSession: false` legacy layouts, log parity); otherwise "".
 * @param {string} positional The positional sessionID argument ("" when absent).
 * @param {string} metricsDir The metrics directory.
 * @param {number} tailLines The tail bound for the shared-file fallback scan.
 * @returns {string} The session ID, or "" when nothing is recorded.
 */
function resolveSessionID(positional, metricsDir, tailLines) {
  if (positional !== "") return requireSessionShape(positional)
  const newest = newestSinkSessionID(sessionSinkPaths(metricsDir))
  if (newest !== "" && REPLAY_SESSION_RE.test(newest)) return newest
  return lastSharedSessionID(path.join(metricsDir, "turnstile.jsonl"), tailLines)
}

/**
 * Reads the session's journal entries: the per-session sink family plus the
 * shared file filtered to the requested session and its child-keyed rows
 * (child-edge rows carry the child session ID). Merged lines are ts-ordered
 * and the global tail is kept. Fail-open: unreadable files contribute
 * nothing.
 * @param {string} metricsDir The metrics directory.
 * @param {string} sessionID The requested parent session ID.
 * @param {number} tailLines The global tail bound in lines.
 * @returns {Record<string, unknown>[]} The tail-bounded entries, oldest-first.
 */
function readSessionEntries(metricsDir, sessionID, tailLines) {
  const sessionBlocks = readFileGenerations(
    path.join(metricsDir, "sessions", `${sessionID}.jsonl`),
    tailLines,
  )
  const sharedBlocks = readFileGenerations(path.join(metricsDir, "turnstile.jsonl"), tailLines)
  const children = new Set(
    sharedBlocks
      .flatMap((b) => b.lines)
      .map(parseLine)
      .filter((e) => e !== null && e.type === "child-edge" && e.parent === sessionID)
      .map((e) => e.sessionID)
      .filter((id) => typeof id === "string"),
  )
  const keep = new Set([sessionID, ...children])
  const sharedLines = sharedBlocks
    .flatMap((b) => b.lines)
    .filter((line) => {
      const e = parseLine(line)
      return e !== null && keep.has(e.sessionID)
    })
  const lines = dedupeSinks([...sessionBlocks.flatMap((b) => b.lines), ...sharedLines])
  lines.sort((a, b) => {
    const ka = tsKey(a)
    const kb = tsKey(b)
    return ka === kb ? 0 : ka < kb ? -1 : 1
  })
  return lines.slice(-tailLines).map(parseLine).filter(Boolean)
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
    const { metricsDir, tailLines } = resolveConfig(process.env, null)
    let sessionID
    try {
      sessionID = resolveSessionID(args.sessionID, metricsDir, tailLines)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (args.json) emitJsonError("ps", "usage", msg)
      process.stderr.write(`${msg}\n`)
      return 2
    }
    if (sessionID === "") {
      if (args.json) {
        emitJson("ps", { sessionID: "", children: [], waitingOn: null, gate: null })
      } else {
        process.stdout.write(`No turnstile journal yet at ${metricsDir} — nothing to report.\n`)
      }
      return 0
    }
    const entries = readSessionEntries(metricsDir, sessionID, tailLines)
    const children = inFlightChildren(entries, sessionID, Date.now())
    const waitingOn = parentWaitState(entries)
    const gate = finalGateState(entries)
    if (args.json) {
      emitJson("ps", { sessionID, children, waitingOn, gate })
    } else {
      process.stdout.write(`${renderPs(sessionID, children, waitingOn, gate)}\n`)
    }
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
