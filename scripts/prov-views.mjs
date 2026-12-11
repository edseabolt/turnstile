#!/usr/bin/env node
// Read-only derived views over the decision-provenance ledger (`prov:*`
// journal rows).
//
// This is the `turnstile prov-views` surface: the "derivation is smart" half
// of "capture is dumb, derivation is smart". It classifies `prov:stated`
// prompts by origin (direct instruction, pipeline chatter, waiver-carried
// directive), computes the chatter noise rate, aggregates taste-drift
// signals (denied ask kinds, parent overrides of pipeline-child writes)
// across sessions and UTC days, and aggregates the gate/verdict credit rows
// per producing model. Purely read-time: journal rows are never
// rewritten, and no derived value feeds gates or capture. Like scripts/prov.mjs
// it is a plain ESM script outside the 100% coverage gate (bin/ and scripts/
// never are), exercised by tests/cli/prov-views.test.ts via spawn rather than
// imported.
//
// Source: the same journal read as `prov`, the journal database queried
// across every harness value; with an explicit sessionID the read selects
// that session's rows, without one the per-family replay tail is folded.
//
//   opencode-turnstile prov-views [sessionID] [--json] [--tail <n>]
//   opencode-turnstile prov-views --help   This usage. Unknown flags exit 2.

import { createHash } from "node:crypto"
import { loadConfigFile } from "./journal-read.mjs"
import { entriesFromRows, openScriptsDatabase, readTailEntries } from "./db.mjs"
import {
  clockOf,
  parseTailValue,
  provEntriesOf,
  requireSessionShape,
  resolveConfig,
} from "./journal-fold.mjs"
import { emitJson, emitJsonError, runWithRuntimeGuard } from "./envelope.mjs"

const USAGE = `Usage: opencode-turnstile prov-views [sessionID] [--json] [--tail <n>]

Prints derived views over the decision-provenance ledger: origin labels for
the stated prompts (instruction, pipeline chatter, waiver-carried), the
chatter noise rate, taste-drift aggregates over denials and overrides, and
the per-model producer aggregation over the gate/verdict credit rows
(rows without an observed model group under "(unknown)").
Read-time derivation only: journal rows are never rewritten, nothing is
written, and no derived value feeds gates or capture.

Options:
  --json      Print the views as one JSON document instead of the summary
  --tail <n>  Bound the row walk to the last <n> prov rows (default: the
              configured replayTailLines)
  --help      Show this help`

/**
 * Bounded length after trim for a stated text to qualify as chatter; a long
 * text containing an ack word is an instruction, not chatter.
 */
const CHATTER_MAX_LEN = 32

/**
 * Acknowledgement phrases treated as pipeline chatter (anchored, case-
 * insensitive, optional trailing punctuation/space run). Heuristic by
 * design: a mislabel only skews the noise-rate metric, never enforcement.
 */
const CHATTER_RE =
  /^(ok|okay|yes|yeah|no|continue|go|go ahead|proceed|thanks|thank you|done|ack|acknowledged|lgtm|ship it|looks good|sure|fine)[.!, ]*$/i

/**
 * Marker defaults; mirrors the runtime config defaults in src/config/config.ts
 * (scripts cannot import TS source). A config file's `waiverMarker` /
 * `approvalMarker` keys override these.
 */
const DEFAULT_WAIVER_MARKER = "USER WAIVER:"
const DEFAULT_APPROVAL_MARKER = "PLAN APPROVED:"

/** Display cap for the distinct overridden-path list in human output. */
const PATH_DISPLAY_CAP = 8

/** The bucket label for producer rows without an observed model. */
const UNKNOWN_MODEL = "(unknown)"

/**
 * Parses the prov-views arguments. Recognizes one optional positional
 * sessionID, --json, --tail <n>, and --help; anything else is unknown and
 * fails with exit code 2 (prov parity).
 * @param {string[]} argv Arguments after the `prov-views` subcommand.
 * @returns {{ sessionID: string, json: boolean, tail: number | null, help: boolean }}
 *     Parsed arguments; `tail` is null when the flag is absent.
 */
function parseArgs(argv) {
  const out = { sessionID: "", json: false, tail: null, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--json") out.json = true
    else if (a === "--help") out.help = true
    else if (a === "--tail") out.tail = parseTailValue(argv[++i])
    else if (a.startsWith("--")) throw new Error(`unknown argument "${a}"`)
    else if (out.sessionID === "") out.sessionID = a
    else throw new Error(`unexpected extra argument "${a}"`)
  }
  return out
}

/**
 * Resolves the origin markers: the config file's `waiverMarker` /
 * `approvalMarker` values when set, the code defaults otherwise.
 * @param {NodeJS.ProcessEnv} env The process environment.
 * @returns {{ waiverMarker: string, approvalMarker: string }} The markers.
 */
function markersOf(env) {
  const config = loadConfigFile(env)
  const str = (v, fallback) => (typeof v === "string" && v ? v : fallback)
  return {
    waiverMarker: str(config?.waiverMarker, DEFAULT_WAIVER_MARKER),
    approvalMarker: str(config?.approvalMarker, DEFAULT_APPROVAL_MARKER),
  }
}

/**
 * Classifies one `prov:stated` row's origin. Waiver-carried wins (a waiver
 * or approval marker means the directive rode in on a waiver/approval
 * event), then the bounded chatter heuristic, then instruction.
 * @param {Record<string, unknown>} e The parsed stated row.
 * @param {{ waiverMarker: string, approvalMarker: string }} markers The origin markers.
 * @returns {"instruction" | "chatter" | "waiver-carried"} The origin label.
 */
function classifyOrigin(e, markers) {
  const text = typeof e.text === "string" ? e.text : ""
  if (text.includes(markers.waiverMarker) || text.includes(markers.approvalMarker)) {
    return "waiver-carried"
  }
  const trimmed = text.trim()
  if (trimmed.length <= CHATTER_MAX_LEN && CHATTER_RE.test(trimmed)) return "chatter"
  return "instruction"
}

/**
 * Computes the chatter noise rate over the origin counts: the fraction of
 * stated rows that are pure pipeline chatter (0 when nothing was stated).
 * @param {Record<string, number>} origins The origin counts.
 * @returns {{ stated: number, chatter: number, rate: number }} The metric.
 */
function noiseRate(origins) {
  const stated =
    (origins.instruction ?? 0) + (origins.chatter ?? 0) + (origins["waiver-carried"] ?? 0)
  const chatter = origins.chatter ?? 0
  return {
    stated,
    chatter,
    rate: stated === 0 ? 0 : Math.round((chatter / stated) * 10000) / 10000,
  }
}

/**
 * Buckets one entry's UTC day from its `ts` ("" when unparseable).
 * @param {Record<string, unknown>} e The parsed entry.
 * @returns {string} The YYYY-MM-DD day, or "".
 */
function dayOf(e) {
  const ts = typeof e.ts === "string" ? e.ts : ""
  return Number.isNaN(Date.parse(ts)) ? "" : new Date(ts).toISOString().slice(0, 10)
}

/**
 * Aggregates the taste-drift views over the walked prov entries: denials by
 * kind, overrides by tool/child/path, a per-day timeline, and a per-session
 * breakdown. Cross-session by construction.
 * @param {Record<string, unknown>[]} entries Parsed prov entries, oldest-first.
 * @returns {Record<string, unknown>} The drift document.
 */
function driftViews(entries) {
  const deniedKinds = {}
  const overrideTools = {}
  const children = new Set()
  const paths = new Set()
  const days = new Map()
  const bySession = {}
  for (const e of entries) {
    foldEntry(e, { deniedKinds, overrideTools, children, paths, days, bySession })
  }
  return {
    deniedKinds,
    overrideTools,
    children: [...children].sort(),
    paths: [...paths].sort(),
    timeline: [...days.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([day, c]) => ({ day, ...c })),
    bySession,
  }
}

/**
 * Folds one entry into the drift accumulators.
 * @param {Record<string, unknown>} e The parsed entry.
 * @param {{ deniedKinds: Record<string, number>, overrideTools: Record<string, number>, children: Set<string>, paths: Set<string>, days: Map<string, {denied: number, overrides: number}>, bySession: Record<string, {denied: number, overrides: number}> }} acc The accumulators.
 * @returns {void}
 */
function foldEntry(e, acc) {
  const sessionID = typeof e.sessionID === "string" ? e.sessionID : "?"
  const day = dayOf(e)
  const dayBucket = acc.days.get(day) ?? { denied: 0, overrides: 0 }
  const sesBucket = acc.bySession[sessionID] ?? { denied: 0, overrides: 0 }
  if (e.type === "prov:denied") {
    const kind = typeof e.kind === "string" ? e.kind : "unknown"
    acc.deniedKinds[kind] = (acc.deniedKinds[kind] ?? 0) + 1
    dayBucket.denied++
    sesBucket.denied++
  } else if (e.type === "prov:override") {
    const tool = typeof e.tool === "string" ? e.tool : "unknown"
    acc.overrideTools[tool] = (acc.overrideTools[tool] ?? 0) + 1
    if (typeof e.child === "string" && e.child) acc.children.add(e.child)
    if (typeof e.path === "string" && e.path) acc.paths.add(e.path)
    dayBucket.overrides++
    sesBucket.overrides++
  } else {
    return // neither a denial nor an override: no drift signal
  }
  acc.days.set(day, dayBucket)
  acc.bySession[sessionID] = sesBucket
}

/**
 * Labels one gate/verdict row's credit kind for the per-model aggregation.
 * @param {Record<string, unknown>} e The parsed row.
 * @returns {string} `gatePass`, `gateFail`, `verdictApprove`, or
 *     `verdictBlock`.
 */
function creditLabel(e) {
  if (e.type === "gate") return e.result === "FAIL" ? "gateFail" : "gatePass"
  const blocked = typeof e.marker === "string" && e.marker.includes("BLOCK")
  return blocked ? "verdictBlock" : "verdictApprove"
}

/**
 * Aggregates the admitted gate/verdict rows per producing model: rows
 * without an observed `model` group under `(unknown)`. Per model it reports
 * the row count by credit kind, the distinct execution hosts, and the
 * last-seen timestamp.
 * @param {Record<string, unknown>[]} entries Parsed ledger entries, oldest-first.
 * @returns {Record<string, unknown>} The per-model aggregation.
 */
function producerViews(entries) {
  const acc = new Map()
  for (const e of entries) {
    if (e.type !== "gate" && e.type !== "verdict") continue
    const model = typeof e.model === "string" && e.model ? e.model : UNKNOWN_MODEL
    const bucket = acc.get(model) ?? { rows: {}, hosts: new Set(), lastSeen: "" }
    const label = creditLabel(e)
    bucket.rows[label] = (bucket.rows[label] ?? 0) + 1
    if (typeof e.host === "string" && e.host) bucket.hosts.add(e.host)
    const ts = typeof e.ts === "string" ? e.ts : ""
    if (ts > bucket.lastSeen) bucket.lastSeen = ts
    acc.set(model, bucket)
  }
  return Object.fromEntries(
    [...acc.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([model, b]) => [
        model,
        { rows: b.rows, hosts: [...b.hosts].sort(), lastSeen: b.lastSeen },
      ]),
  )
}

/**
 * Renders the per-model producer line segment: one `model=…` group per
 * model with its credit counts, distinct-host count, and last-seen clock.
 * @param {Record<string, unknown>} producer The per-model aggregation.
 * @returns {string} The rendered segment ("none" when no rows carry credit).
 */
function producerText(producer) {
  const models = Object.entries(producer)
  if (models.length === 0) return "none"
  return models
    .map(([model, b]) => {
      const counts = Object.entries(b.rows)
        .map(([k, n]) => `${k}=${n}`)
        .join(" ")
      const last = typeof b.lastSeen === "string" && b.lastSeen ? clockOf(b.lastSeen) : "--:--:--"
      return `${model} [${counts || "none"} hosts=${b.hosts.length} last=${last}]`
    })
    .join(" | ")
}

/**
 * Builds the origin-labelled rows for `--json`: stated rows gain `origin`
 * and a read-time sha256 `hash` of their text; other rows pass through
 * verbatim plus their ts. Rows are never rewritten in place — each output
 * row is a new object.
 * @param {Record<string, unknown>[]} entries Parsed prov entries, oldest-first.
 * @param {{ waiverMarker: string, approvalMarker: string }} markers The origin markers.
 * @returns {Record<string, unknown>[]} The view rows.
 */
function viewRows(entries, markers) {
  return entries.map((e) => {
    if (e.type !== "prov:stated") return { ...e }
    const text = typeof e.text === "string" ? e.text : ""
    return {
      ...e,
      origin: classifyOrigin(e, markers),
      hash: createHash("sha256").update(text).digest("hex"),
    }
  })
}

/**
 * Renders the human-readable summary.
 * @param {Record<string, unknown>[]} entries Parsed ledger entries, oldest-first.
 * @param {Record<string, unknown>[]} rows The origin-labelled view rows.
 * @param {Record<string, unknown>} drift The drift document.
 * @param {Record<string, unknown>} producer The per-model aggregation.
 * @param {Set<string>} sessions The distinct session IDs seen.
 * @returns {string} The summary text.
 */
function renderHuman(entries, rows, drift, producer, sessions) {
  const origins = countOrigins(rows)
  const rate = noiseRate(origins)
  const lines = [
    `prov-views — ${entries.length} ledger rows (${sessions.size} sessions)`,
    `origins: ${originText(origins)} (noise rate ${(rate.rate * 100).toFixed(1)}%)`,
    `drift: ${driftText(drift)}`,
    `by-model: ${producerText(producer)}`,
  ]
  for (const d of drift.timeline) {
    lines.push(`per-day: ${d.day} denied=${d.denied} overrides=${d.overrides}`)
  }
  return lines.join("\n")
}

/**
 * Counts the origins over the view rows.
 * @param {Record<string, unknown>[]} rows The view rows.
 * @returns {Record<string, number>} The origin counts.
 */
function countOrigins(rows) {
  const origins = {}
  for (const r of rows) {
    if (typeof r.origin !== "string") continue
    origins[r.origin] = (origins[r.origin] ?? 0) + 1
  }
  return origins
}

/**
 * Renders the origins line segment.
 * @param {Record<string, number>} origins The origin counts.
 * @returns {string} e.g. `instruction=2 chatter=1 waiver-carried=0`.
 */
function originText(origins) {
  return ["instruction", "chatter", "waiver-carried"]
    .map((k) => `${k}=${origins[k] ?? 0}`)
    .join(" ")
}

/**
 * Renders the drift line segment: denied kinds, override tools, distinct
 * children, and the (capped) distinct path count.
 * @param {Record<string, unknown>} drift The drift document.
 * @returns {string} The drift text.
 */
function driftText(drift) {
  const kinds = Object.entries(drift.deniedKinds)
    .map(([k, n]) => `${k}=${n}`)
    .join(" ")
  const tools = Object.entries(drift.overrideTools)
    .map(([k, n]) => `${k}=${n}`)
    .join(" ")
  const shown = drift.paths.slice(0, PATH_DISPLAY_CAP).length
  return (
    `denied ${kinds || "none"}` +
    ` | overrides ${tools || "none"}` +
    ` (${drift.children.length} children, ${shown} paths)`
  )
}

/**
 * Builds the `--json` document.
 * @param {Record<string, unknown>[]} rows The origin-labelled view rows.
 * @param {Record<string, unknown>} drift The drift document.
 * @param {Record<string, unknown>} producer The per-model aggregation.
 * @returns {Record<string, unknown>} The JSON document.
 */
function jsonDocument(rows, drift, producer) {
  const origins = countOrigins(rows)
  return { rows, origins, noiseRate: noiseRate(origins), drift, producer }
}

/**
 * Emits the output: the JSON document or the human summary. An empty ledger
 * prints nothing in the human path (exit 0, prov parity); under `--json` it
 * emits an envelope with zero-value data so stdout stays one JSON document.
 * @param {Record<string, unknown>[]} entries Parsed ledger entries, oldest-first.
 * @param {Record<string, unknown>[]} rows The origin-labelled view rows.
 * @param {Record<string, unknown>} drift The drift document.
 * @param {Record<string, unknown>} producer The per-model aggregation.
 * @param {Set<string>} sessions The distinct session IDs seen.
 * @param {boolean} json Whether `--json` was requested.
 * @returns {void}
 */
function emit(entries, rows, drift, producer, sessions, json) {
  if (entries.length === 0 && !json) return
  if (json) {
    emitJson("prov-views", jsonDocument(rows, drift, producer))
  } else {
    process.stdout.write(`${renderHuman(entries, rows, drift, producer, sessions)}\n`)
  }
}

/**
 * Resolves the config, walks the sinks, and filters to the prov rows (the
 * resolve-and-read step of `main`). A malformed explicit session ID writes
 * the error to stderr.
 * @param {{ sessionID: string, tail: number | null }} args The parsed args.
 * @returns {{ entries: Record<string, unknown>[] } | number} The prov
 *     entries, or the exit code when the session ID is malformed (2).
 */
function resolveAndRead(args, json) {
  const { home, tailLines } = resolveConfig(process.env, args.tail)
  if (args.sessionID !== "") {
    let sessionID
    try {
      sessionID = requireSessionShape(args.sessionID)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (json) emitJsonError("prov-views", "usage", msg)
      process.stderr.write(`${msg}\n`)
      return 2
    }
    return { entries: provEntriesOf(sessionEntries(home, sessionID), tailLines) }
  }
  const db = openScriptsDatabase(process.env, home)
  try {
    const tail = readTailEntries(db.store, tailLines).entries
    return { entries: provEntriesOf(tail, tailLines) }
  } finally {
    db.close()
  }
}

/**
 * Reads one session's entries across every harness value (the session filter
 * selects the rows whichever family or harness they live in). Fail-open: an
 * unreadable database contributes nothing.
 * @param {string} home The turnstile home.
 * @param {string} sessionID The requested session ID.
 * @returns {Record<string, unknown>[]} The session's entries, row order.
 */
function sessionEntries(home, sessionID) {
  try {
    const db = openScriptsDatabase(process.env, home)
    try {
      return entriesFromRows(db.store.readEntries({ sessionID }))
    } finally {
      db.close()
    }
  } catch {
    return [] // unreadable database: an empty ledger renders (fail-open)
  }
}

/**
 * Entry point. Parses args, walks the journal sinks, derives the views, and
 * prints. An empty ledger exits 0 with no output; usage errors exit 2.
 * @param {string[]} argv Arguments after the `prov-views` subcommand.
 * @returns {number} The process exit code.
 */
function main(argv) {
  let args
  try {
    args = parseArgs(argv)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (argv.includes("--json")) emitJsonError("prov-views", "usage", msg)
    process.stderr.write(`${msg}\n`)
    process.stderr.write("usage: opencode-turnstile prov-views [sessionID] [--json] [--tail <n>]\n")
    return 2
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const read = resolveAndRead(args, args.json)
  if (typeof read === "number") return read
  const markers = markersOf(process.env)
  const rows = viewRows(read.entries, markers)
  const drift = driftViews(read.entries)
  const producer = producerViews(read.entries)
  const sessions = new Set(
    read.entries.map((e) => e.sessionID).filter((s) => typeof s === "string"),
  )
  emit(read.entries, rows, drift, producer, sessions, args.json)
  return 0
}

process.exit(
  runWithRuntimeGuard(
    "prov-views",
    () => process.argv.includes("--json"),
    () => main(process.argv.slice(2)),
  ) ?? 0,
)
