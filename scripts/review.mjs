#!/usr/bin/env node
// Read-only per-task review bundle: the plan-delta evidence chain for one
// task, rendered as Markdown (or JSON with --json) from the journal database
// alone.
//
// This is the `turnstile review` surface. It reads the task's session tree
// from the journal database (the session's rows in every family and harness
// that holds them, plus the rows of the child sessions the tail's
// `child-edge` rows name), plus the bound plan's text from the turnstile
// plan store (the journal database's `approvals` rows for the cwd's project
// scope), and
// renders: the plan verdict history, the plan's `## Decomposition` items with
// their journal-derived evidence, the files touched grouped per item, the
// gate history (with waivers and refusal stamps), the reviewer verdicts
// (credited and uncredited), and the recovery/continuation rows.
//
// Contract: read-only. Unlike `evidence --out`, this surface writes nothing:
// no journal row, no artifact file. It exits 0 on a rendered bundle
// (including a degraded one) and 2 on a usage error (unknown flag, malformed
// or unknown explicit session ID).
//
//   opencode-turnstile review [<sessionID|latest>] [--json] [--tail <n>]
//                             [--help]

import * as fs from "node:fs"

import {
  dbPathFor,
  openScriptsDatabase,
  readSessionTreeEntries,
  readTailEntries,
  unopenableDatabaseMessage,
} from "./db.mjs"
import {
  clockOf,
  finalPlanApproval,
  MAX_REPLAY_MARKER_LEN,
  newestSessionIDOf,
  parseTailValue,
  REPLAY_SESSION_RE,
  requireSessionShape,
  resolveConfig,
} from "./journal-fold.mjs"
import { emitJson, emitJsonError, runWithRuntimeGuard } from "./envelope.mjs"
import { projectScope } from "../src/journal/project-scope.mjs"

const USAGE = `Usage: opencode-turnstile review [<sessionID|latest>] [--json] [--tail <n>]
                           [--help]

Render a per-task review bundle: the plan-delta evidence chain for one task
(plan verdicts, decomposition items with per-item evidence, files touched,
gate history, reviewer verdicts, recovery rows), read from the journal
database alone. Read-only: nothing is written, and the trace file is never
touched.

Options:
  <sessionID|latest>  Task to render (default: latest)
  --json              Print the machine-readable bundle instead of Markdown
  --tail <n>          Bound the shared-file side to the last <n> lines
                      (default: the configured replayTailLines)
  --help              Show this help`

const SCHEMA = "turnstile-review/v1"

/**
 * The path-like token shape, and the token normalizer: standalone copies of
 * the canonical constants in src/gates/plan-scope.ts (scripts cannot import
 * TS source). A word-ish token ending in a file extension of at least two
 * characters, so prose words and `e.g.` never match while `README.md` and
 * `src/gates.ts` do.
 */
const PATH_TOKEN_RE = /[\w.@/-]*\/?[\w@-]+\.[A-Za-z][\w]+/g

/**
 * Normalizes one extracted or journaled path: strips surrounding
 * backticks/quotes and a leading `./` (standalone copy of plan-scope.ts's
 * normalizePathToken).
 * @param {string} raw The raw path token.
 * @returns {string} The normalized path.
 */
function normalizePathToken(raw) {
  return raw
    .replace(/^[`'"]+/, "")
    .replace(/[`'"]+$/, "")
    .replace(/^\.\//, "")
}

/**
 * Extracts the normalized path-like tokens from one text block (standalone
 * copy of plan-scope.ts's extractPaths).
 * @param {string} text The plan prose to scan.
 * @returns {string[]} The normalized paths found (deduped).
 */
function extractPaths(text) {
  return [...new Set([...text.matchAll(PATH_TOKEN_RE)].map((m) => normalizePathToken(m[0])))]
}

/**
 * Parses the review arguments. Recognizes one optional positional
 * sessionID, --json, --tail <n>, and --help; anything else is
 * unknown and fails (exit 2).
 * @param {string[]} argv Arguments after the `review` subcommand.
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
 * Resolves a candidate session ID through `child-edge` rows to its parent:
 * the fold rows are parent-keyed, so the tree read must cover the parent when
 * the newest row is child-keyed.
 * @param {Record<string, unknown>[]} tail The journal tail, oldest-first.
 * @param {string} sid The candidate session ID.
 * @returns {string} The parent session ID, or the candidate when it has none.
 */
function parentOfChildEdge(tail, sid) {
  const parentOf = new Map()
  for (const e of tail) {
    if (
      e.type === "child-edge" &&
      typeof e.sessionID === "string" &&
      typeof e.parent === "string" &&
      REPLAY_SESSION_RE.test(e.parent)
    ) {
      parentOf.set(e.sessionID, e.parent)
    }
  }
  return parentOf.get(sid) ?? sid
}

/**
 * Resolves the `latest` task: the session of the most recently journaled
 * row, then through `child-edge` rows to the parent.
 * @param {Record<string, unknown>[]} tail The journal tail, oldest-first.
 * @returns {string} The session ID, or "" when nothing is recorded.
 */
function resolveLatest(tail) {
  const sid = newestSessionIDOf(tail)
  if (sid === "") return ""
  return parentOfChildEdge(tail, sid)
}

/**
 * Folds the `plan` rows: every row in order (result, ts, plan name, planKey,
 * plansSig presence, provenance source), the last-wins verdict, and the
 * WAIVED count.
 * @param {Record<string, unknown>[]} entries Parsed journal entries, oldest-first.
 * @returns {{ rows: Record<string, unknown>[], verdict: string | null, waivers: number }}
 *     The plan history.
 */
function foldPlanHistory(entries) {
  const rows = []
  let verdict = null
  let waivers = 0
  for (const e of entries) {
    if (e.type !== "plan") continue
    rows.push({
      ts: typeof e.ts === "string" ? e.ts : "",
      result: typeof e.result === "string" ? e.result : "?",
      plan: typeof e.plan === "string" ? e.plan : null,
      planKey: typeof e.planKey === "string" ? e.planKey : null,
      hasPlansSig: e.plansSig !== undefined,
      source: typeof e.source === "string" ? e.source : null,
    })
    if (e.result === "APPROVE" || e.result === "BLOCK" || e.result === "STALE") verdict = e.result
    if (e.result === "WAIVED") waivers++
  }
  return { rows, verdict, waivers }
}

/**
 * Renders one `gate` row: the canonical marker when present, else the
 * result; plus the verified/mode and overlap evidence when journaled.
 * @param {Record<string, unknown>} e The parsed `gate` row.
 * @returns {string} The rendered gate line (without the ts prefix).
 */
function renderGateRow(e) {
  const result = typeof e.result === "string" ? e.result : "?"
  const marker = typeof e.marker === "string" && e.marker ? e.marker.replace(/^\s+/, "") : result
  const parts = []
  if (e.verified !== undefined) parts.push(e.verified ? "verified" : "unverified")
  if (typeof e.mode === "string" && e.mode) parts.push(`mode ${e.mode}`)
  if (e.overlap && typeof e.overlap === "object") {
    const o = e.overlap
    parts.push(`overlap executed=${o.executed ?? "?"} matched=${o.matched ?? "?"}`)
  }
  return parts.length > 0 ? `${marker} (${parts.join(", ")})` : marker
}

/**
 * Reads one `ensemble` row's last-wins refusal stamp: an explicit
 * `refusedApprove:true` stamps a refusal, an explicit `false` is a
 * human-grant clear, and an absent field un-stamps (null).
 * @param {Record<string, unknown>} e The parsed `ensemble` row.
 * @returns {boolean | null} The refusal stamp.
 */
function refusalStampOf(e) {
  return e.refusedApprove === true ? true : e.refusedApprove === false ? false : null
}

/**
 * Folds the gate history: every `gate` row in order, the `prov:waiver` rows
 * with their stages, and the last-wins ensemble refusal stamp (an explicit
 * `refusedApprove:false` is a human-grant clear; an absent field un-stamps).
 * @param {Record<string, unknown>[]} entries Parsed journal entries, oldest-first.
 * @returns {{ rows: { ts: string, text: string }[], waivers: Record<string, unknown>[], refusal: boolean | null }}
 *     The gate history.
 */
function foldGateHistory(entries) {
  const rows = []
  const waivers = []
  let refusal = null
  for (const e of entries) {
    if (e.type === "gate") {
      rows.push({ ts: typeof e.ts === "string" ? e.ts : "", text: renderGateRow(e) })
    } else if (e.type === "prov:waiver") {
      waivers.push(e)
    } else if (e.type === "ensemble") {
      refusal = refusalStampOf(e)
    }
  }
  return { rows, waivers, refusal }
}

/**
 * Labels one `verdict` row credited or uncredited by the replay-style rules:
 * a task-result APPROVE attributed to the configured reviewer agent (or
 * unattributed) with no standing refusal stamp credits; everything else is
 * shown uncredited.
 * @param {Record<string, unknown>} e The parsed `verdict` row.
 * @param {string} reviewerAgent The configured reviewer agent name.
 * @param {boolean | null} refusal The running refusal stamp.
 * @returns {boolean} Whether the row credits.
 */
function verdictCredited(e, reviewerAgent, refusal) {
  if (e.source !== "task-result") return false
  if (typeof e.marker !== "string" || e.marker.length > MAX_REPLAY_MARKER_LEN) return false
  if (!e.marker.includes("APPROVE")) return false
  if (refusal === true) return false
  return typeof e.agent !== "string" || e.agent === reviewerAgent
}

/**
 * Folds the reviewer verdicts: every `verdict` row with its marker, agent,
 * source, and credited label, plus the final credit state (the same fold the
 * replay applies).
 * @param {Record<string, unknown>[]} entries Parsed journal entries, oldest-first.
 * @param {string} reviewerAgent The configured reviewer agent name.
 * @returns {{ rows: Record<string, unknown>[], finalCredit: "yes" | "no" }}
 *     The verdict history.
 */
function foldVerdicts(entries, reviewerAgent) {
  const rows = []
  let refusal = null
  for (const e of entries) {
    if (e.type === "ensemble") {
      refusal = refusalStampOf(e)
    } else if (e.type === "verdict") {
      rows.push({
        ts: typeof e.ts === "string" ? e.ts : "",
        marker: typeof e.marker === "string" ? e.marker.replace(/^\s+/, "") : "?",
        agent: typeof e.agent === "string" ? e.agent : null,
        source: typeof e.source === "string" ? e.source : null,
        credited: verdictCredited(e, reviewerAgent, refusal),
      })
    }
  }
  return { rows, finalCredit: finalPlanApproval(entries, reviewerAgent) }
}

/**
 * Folds one `tool` row with `childWrite:true` into the file map: the latest
 * write per path wins, keeping any plan-impact classification already folded.
 * @param {Record<string, unknown>} e The parsed journal entry.
 * @param {Map<string, { path: string, ts: string, tool: string | null, impact: string | null }>} byPath
 *     The folded files by normalized path (mutated).
 * @param {string[]} order First-write path order (mutated).
 */
function foldToolWriteRow(e, byPath, order) {
  if (!(e.type === "tool" && e.childWrite === true && typeof e.path === "string" && e.path)) return
  const p = normalizePathToken(e.path)
  if (!byPath.has(p)) order.push(p)
  byPath.set(p, {
    path: p,
    ts: typeof e.ts === "string" ? e.ts : "",
    tool: typeof e.tool === "string" ? e.tool : null,
    impact: byPath.get(p)?.impact ?? null,
  })
}

/**
 * Folds one `plan-impact` row into the file map: the latest classification
 * per path wins, keeping the write's ts and tool when already folded.
 * @param {Record<string, unknown>} e The parsed journal entry.
 * @param {Map<string, { path: string, ts: string, tool: string | null, impact: string | null }>} byPath
 *     The folded files by normalized path (mutated).
 * @param {string[]} order First-write path order (mutated).
 */
function foldPlanImpactRow(e, byPath, order) {
  if (!(
    e.type === "plan-impact" &&
    typeof e.path === "string" &&
    e.path &&
    typeof e.impact === "string"
  ))
    return
  const p = normalizePathToken(e.path)
  if (!byPath.has(p)) order.push(p)
  const prev = byPath.get(p)
  byPath.set(p, {
    path: p,
    ts: prev?.ts ?? (typeof e.ts === "string" ? e.ts : ""),
    tool: prev?.tool ?? (typeof e.tool === "string" ? e.tool : null),
    impact: e.impact,
  })
}

/**
 * Folds the file writes: `tool` rows with `childWrite:true` (path, ts) and
 * `plan-impact` rows (tool, impact, path), deduped by path keeping the
 * latest write and the latest classification.
 * @param {Record<string, unknown>[]} entries Parsed journal entries, oldest-first.
 * @returns {{ path: string, ts: string, tool: string | null, impact: string | null }[]}
 *     The touched files, first-write order.
 */
function foldFiles(entries) {
  const byPath = new Map()
  const order = []
  for (const e of entries) {
    foldToolWriteRow(e, byPath, order)
    foldPlanImpactRow(e, byPath, order)
  }
  return order.map((p) => byPath.get(p))
}

/**
 * Folds the recovery surfaces: `continuation` rows (flagging the
 * `recovery:true` flavor), `plan-review` lifecycle rows, `prov:denied` rows,
 * and `escalation` rows.
 * @param {Record<string, unknown>[]} entries Parsed journal entries, oldest-first.
 * @returns {{ ts: string, text: string }[]} The rendered recovery rows.
 */
function foldRecovery(entries) {
  const rows = []
  for (const e of entries) {
    const ts = typeof e.ts === "string" ? e.ts : ""
    if (e.type === "continuation") {
      rows.push({ ts, text: `continuation${e.recovery === true ? " recovery=true" : ""}` })
    } else if (e.type === "plan-review") {
      rows.push({ ts, text: `plan-review ${typeof e.action === "string" ? e.action : "?"}` })
    } else if (e.type === "prov:denied") {
      rows.push({ ts, text: `denied ${typeof e.kind === "string" ? e.kind : "?"}` })
    } else if (e.type === "escalation") {
      rows.push({ ts, text: `escalation ${typeof e.reason === "string" ? e.reason : "?"}` })
    }
  }
  return rows
}

/**
 * Whether a journaled path matches one decomposition item's path tokens:
 * containment either way, so an absolute journaled path matches the plan's
 * repo-relative token and vice versa.
 * @param {string} p The normalized journaled path.
 * @param {string[]} tokens The item's normalized path tokens.
 * @returns {boolean} Whether the path matches any token.
 */
function pathMatches(p, tokens) {
  return tokens.some((t) => p.includes(t) || t.includes(p))
}

/**
 * Splits the plan's Decomposition region into per-item blocks: each top-level
 * list item (`- ` line) starts a block that runs until the next list item or
 * heading.
 * @param {string} decomp The text after the `## Decomposition` heading.
 * @returns {string[]} The item blocks (heading line included).
 */
function decompositionItems(decomp) {
  const items = []
  let current = null
  for (const line of decomp.split("\n").slice(1)) {
    if (/^#{1,6}\s/.test(line)) break
    if (/^\s*[-*]\s+/.test(line)) {
      if (current !== null) items.push(current)
      current = line
    } else if (current !== null) {
      current += `\n${line}`
    }
  }
  if (current !== null) items.push(current)
  return items
}

/**
 * Builds one decomposition item's record: its heading text, chunk label,
 * path tokens, and the journal evidence matching those paths (matched
 * writes, plan-impact classifications, dispatch count).
 * @param {string} block The item's text block.
 * @param {{ path: string, ts: string, impact: string | null }[]} files The folded file writes.
 * @param {Record<string, unknown>[]} entries Parsed journal entries, oldest-first.
 * @returns {Record<string, unknown>} The item record.
 */
function decompositionItemOf(block, files, entries) {
  const heading = block
    .split("\n")[0]
    .replace(/^\s*[-*]\s+/, "")
    .trim()
  const label = /^((?:chunk|step)[-\s]?\d+)/i.exec(heading)?.[1] ?? heading
  const tokens = extractPaths(block)
  const matched = files.filter((f) => pathMatches(f.path, tokens))
  const dispatches = entries.filter(
    (e) =>
      e.type === "dispatch" && typeof e.description === "string" && e.description.includes(label),
  ).length
  return { heading, label, paths: tokens, writes: matched, dispatches }
}

/**
 * The project scope of the current working directory: the same canonicalized
 * sha256 prefix the plan store keys rows under (the shared
 * `projectScope` source; resolve, then realpath through symlinks).
 * @returns {string} The 16-hex-char project scope.
 */
function cwdProjectScope() {
  return projectScope(process.cwd())
}

/**
 * Reads the named plan's text from the turnstile plan store (read-only):
 * the newest text-bearing row under the cwd's project scope, across both
 * harness families. Null when the database holds no such row.
 * @param {object} store The storage port of an open journal database.
 * @param {string} planName The bound plan name.
 * @returns {string | null} The plan text, or null.
 */
function planTextFromStore(store, planName) {
  const project = cwdProjectScope()
  let best = null
  for (const harness of ["opencode", "claude-code"]) {
    let rows
    try {
      rows = store.approvalsForProject(harness, project)
    } catch {
      return null
    }
    for (const r of rows) {
      if (r.name === planName && typeof r.plan === "string") {
        if (best === null || r.updatedAt > best.updatedAt) best = r
      }
    }
  }
  return best?.plan ?? null
}

/**
 * Reads the bound plan's text from the plan store and extracts its
 * Decomposition items. When no row carries the plan, or the plan row is
 * unbound, the bundle degrades to the identity fields plus one honest
 * unavailability line.
 * @param {object | null} store The open journal database's storage port
 *     (null when the database is absent or unopenable).
 * @param {string | null} planName The bound plan name, or null.
 * @param {{ path: string, ts: string, impact: string | null }[]} files The folded file writes.
 * @param {Record<string, unknown>[]} entries Parsed journal entries, oldest-first.
 * @returns {{ found: boolean, file: string | null, items: Record<string, unknown>[] }}
 *     The decomposition section.
 */
function loadPlanRow(store, planName, files, entries) {
  if (planName === null || store === null) {
    return { found: false, file: planName === null ? null : planName, items: [] }
  }
  const text = planTextFromStore(store, planName)
  if (text === null) return { found: false, file: planName, items: [] }
  const idx = text.indexOf("## Decomposition")
  const decomp = idx === -1 ? "" : text.slice(idx)
  return {
    found: true,
    file: planName,
    items: decompositionItems(decomp).map((b) => decompositionItemOf(b, files, entries)),
  }
}

/**
 * Reads the bound plan's newest plan-store row (read-only): the approval
 * state and provenance the Plan section renders. Null when the database is
 * absent, the plan is unbound, or no row carries the name.
 * @param {object | null} store The open journal database's storage port.
 * @param {string | null} planName The bound plan name, or null.
 * @returns {Record<string, unknown> | null} The row summary
 *     (`name`, `scheme`, `provenance`, `updatedAt`), or null.
 */
function planStoreRow(store, planName) {
  if (planName === null || store === null) return null
  const project = cwdProjectScope()
  let best = null
  for (const harness of ["opencode", "claude-code"]) {
    let rows
    try {
      rows = store.approvalsForProject(harness, project)
    } catch {
      return null
    }
    for (const r of rows) {
      if (r.name === planName && (best === null || r.updatedAt > best.updatedAt)) best = r
    }
  }
  return best === null
    ? null
    : {
        name: best.name,
        scheme: best.scheme ?? "-",
        provenance: best.provenance ?? "-",
        updatedAt: best.updatedAt,
      }
}

/**
 * Assembles the bundle object (also the `--json` payload).
 * @param {string} sessionID The task's session ID.
 * @param {{ rows: number, entries: Record<string, unknown>[] }} scoped The
 *     session-tree read.
 * @param {Record<string, unknown>[]} entries Parsed journal entries, oldest-first.
 * @param {string} reviewerAgent The configured reviewer agent name.
 * @param {object | null} store The open journal database's storage port.
 * @returns {Record<string, unknown>} The bundle.
 */
function buildBundle(sessionID, scoped, entries, reviewerAgent, store) {
  const plan = foldPlanHistory(entries)
  const files = foldFiles(entries)
  const boundPlan = plan.rows.find((r) => typeof r.plan === "string")?.plan ?? null
  return {
    schema: SCHEMA,
    task: sessionID,
    window: {
      rows: scoped.rows,
      first: entries[0]?.ts ?? null,
      last: entries[entries.length - 1]?.ts ?? null,
    },
    plan,
    planStore: planStoreRow(store, boundPlan),
    decomposition: loadPlanRow(store, boundPlan, files, entries),
    files,
    gates: foldGateHistory(entries),
    verdicts: foldVerdicts(entries, reviewerAgent),
    recovery: foldRecovery(entries),
  }
}

/** Renders the bundle header: the task and the window. */
function renderHeader(b) {
  return [
    `# turnstile review: ${b.task}`,
    `_${b.window.first ?? "no rows"} → ${b.window.last ?? "no rows"} · ` +
      `${b.window.rows} journal rows_`,
  ]
}

/** Renders the Plan section (verdict history and waiver count). */
function renderPlanSection(b) {
  const lines = ["## Plan"]
  if (b.plan.rows.length === 0) {
    lines.push("- none")
    return lines
  }
  for (const r of b.plan.rows) {
    const key = r.planKey ? ` · key ${r.planKey}` : ""
    const sig = r.hasPlansSig ? " · stamp known" : ""
    const name = r.plan ? ` · plan ${r.plan}` : ""
    const source = r.source ? ` · source ${r.source}` : ""
    lines.push(`- ${clockOf(r.ts)} plan ${r.result}${name}${key}${sig}${source}`)
  }
  lines.push(`- waivers: ${b.plan.waivers}`)
  if (b.planStore) {
    lines.push(
      `- plan store: ${b.planStore.name} · scheme ${b.planStore.scheme} · ` +
        `provenance ${b.planStore.provenance} · updated ${b.planStore.updatedAt}`,
    )
  }
  return lines
}

/** Renders the Decomposition section (per-item evidence, or the honest
 * unavailability line when the plan store has no row for the plan). */
function renderDecomposition(b) {
  const d = b.decomposition
  if (!d.found) {
    return [
      "## Decomposition",
      `- plan not found in the turnstile plan store; decomposition items unavailable`,
    ]
  }
  const lines = [`## Decomposition (from ${d.file})`]
  if (d.items.length === 0) lines.push("- no items")
  for (const item of d.items) {
    lines.push(`### ${item.heading}`)
    lines.push(`- paths named: ${item.paths.length > 0 ? item.paths.join(", ") : "none"}`)
    const ev = [` ${item.dispatches} dispatches`]
    for (const w of item.writes) {
      ev.push(`write ${w.path} (${clockOf(w.ts)})`)
      if (w.impact) ev.push(`plan-impact ${w.impact}`)
    }
    lines.push(`- evidence:${ev.join(" · ")}`)
  }
  return lines
}

/** Renders the Files-touched section, grouping unmatched writes explicitly. */
function renderFiles(b) {
  const lines = ["## Files touched"]
  if (b.files.length === 0) return [...lines, "- none"]
  const allTokens = b.decomposition.items.flatMap((i) => i.paths)
  for (const f of b.files) {
    const impact = f.impact ? ` · plan-impact ${f.impact}` : ""
    const matched = pathMatches(f.path, allTokens)
    lines.push(
      `- ${f.path}: write ${clockOf(f.ts)}${impact}${matched ? "" : " · not matched to a plan item"}`,
    )
  }
  return lines
}

/** Renders the Gate-history section (rows, waivers, refusal stamp). */
function renderGates(b) {
  const lines = ["## Gate history"]
  if (b.gates.rows.length === 0) lines.push("- none")
  for (const r of b.gates.rows) lines.push(`- ${clockOf(r.ts)} ${r.text}`)
  for (const w of b.gates.waivers) {
    const stages = Array.isArray(w.stages) ? w.stages.join(",") : ""
    lines.push(`- ${clockOf(w.ts)} waiver${stages ? ` stages=${stages}` : ""}`)
  }
  const stamp =
    b.gates.refusal === true
      ? "refusal stamped"
      : b.gates.refusal === false
        ? "human-grant clear"
        : "none"
  lines.push(`- refusals: ${stamp}`)
  return lines
}

/** Renders the Reviewer-verdicts section with the final credit state. */
function renderVerdicts(b) {
  const lines = ["## Reviewer verdicts"]
  if (b.verdicts.rows.length === 0) lines.push("- none")
  for (const r of b.verdicts.rows) {
    const agent = r.agent ? `, agent ${r.agent}` : ""
    lines.push(
      `- ${clockOf(r.ts)} ${r.marker} (source ${r.source ?? "?"}${agent}, ${r.credited ? "credited" : "uncredited"})`,
    )
  }
  lines.push(`- final credit: ${b.verdicts.finalCredit}`)
  return lines
}

/** Renders the Open-questions-and-recovery section. */
function renderRecovery(b) {
  const lines = ["## Open questions & recovery"]
  if (b.recovery.length === 0) {
    lines.push("- no continuation, plan-review, denial, or escalation rows")
    return lines
  }
  for (const r of b.recovery) lines.push(`- ${clockOf(r.ts)} ${r.text}`)
  return lines
}

/**
 * Renders the bundle as deterministic Markdown. Empty sections render an
 * explicit "none" line rather than disappearing.
 * @param {Record<string, unknown>} bundle The bundle to render.
 * @returns {string} The Markdown text.
 */
function renderMarkdown(bundle) {
  return [
    ...renderHeader(bundle),
    ...renderPlanSection(bundle),
    ...renderDecomposition(bundle),
    ...renderFiles(bundle),
    ...renderGates(bundle),
    ...renderVerdicts(bundle),
    ...renderRecovery(bundle),
  ].join("\n")
}

/**
 * Emits the bundle: the machine-readable `--json` payload or the Markdown.
 * @param {Record<string, unknown>} bundle The bundle.
 * @param {boolean} json Whether `--json` was requested.
 */
function emit(bundle, json) {
  if (json) {
    emitJson("review", bundle)
  } else {
    process.stdout.write(`${renderMarkdown(bundle)}\n`)
  }
}

/**
 * Parses the arguments, printing the usage line on a parse error.
 * @param {string[]} argv Arguments after the `review` subcommand.
 * @returns {{ args: ReturnType<typeof parseArgs> | null, exit: number | null }}
 *     The parsed args, or the exit code when parsing failed.
 */
function parseArgsOrUsage(argv) {
  try {
    return { args: parseArgs(argv), exit: null }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (argv.includes("--json")) emitJsonError("review", "usage", msg)
    process.stderr.write(`${msg}\n`)
    process.stderr.write(
      "usage: opencode-turnstile review [<sessionID|latest>] [--json] [--tail <n>]\n",
    )
    return { args: null, exit: 2 }
  }
}

/**
 * Resolves the task's session ID: `latest` (or the default) through the
 * journal sinks, an explicit ID through the session-shape check.
 * @param {ReturnType<typeof parseArgs>} args The parsed arguments.
 * @param {Record<string, unknown>[]} tail The journal tail, oldest-first.
 * @returns {{ sessionID: string | null, exit: number | null }}
 *     The session ID, or the exit code when the ID is malformed.
 */
function resolveSessionID(args, tail) {
  try {
    const sessionID =
      args.sessionID === "" || args.sessionID === "latest"
        ? resolveLatest(tail)
        : requireSessionShape(args.sessionID)
    return { sessionID, exit: null }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    process.stderr.write(`${msg}\n`)
    return { sessionID: null, exit: 2 }
  }
}

/**
 * Reads the session tree and builds the bundle. An explicit session ID that
 * names no rows is an input error (reported on stderr).
 * @param {ReturnType<typeof parseArgs>} args The parsed arguments.
 * @param {string} sessionID The resolved task session ID.
 * @param {string} home The turnstile home (the database's parent).
 * @param {number} tailLines The tail bound for the tree read.
 * @param {string} reviewerAgent The configured reviewer agent name.
 * @returns {Record<string, unknown> | null} The bundle, or null for an
 *     unknown explicit task.
 */
function readAndBuild(args, sessionID, home, tailLines, reviewerAgent) {
  const scoped =
    sessionID === ""
      ? { rows: 0, entries: [], openError: false }
      : readSessionTree(home, sessionID, tailLines)
  if (
    sessionID !== "" &&
    args.sessionID !== "" &&
    args.sessionID !== "latest" &&
    scoped.entries.length === 0
  ) {
    // An unopenable database already printed its guidance from main's tail
    // read; the bare unknown-task note would mislead, so it prints only when
    // the database was read and the session is genuinely absent.
    if (!scoped.openError) process.stderr.write(`unknown task "${sessionID}"\n`)
    return null
  }
  let handle
  try {
    handle = openScriptsDatabase(process.env, home)
  } catch {
    // Fail-open: the decomposition section degrades to its unavailability
    // line; the tree read above already reported an unopenable database.
    return buildBundle(sessionID, scoped, scoped.entries, reviewerAgent, null)
  }
  try {
    return buildBundle(sessionID, scoped, scoped.entries, reviewerAgent, handle.store)
  } finally {
    handle.close()
  }
}

/**
 * Reads one session's tree from the database through the shared tree read
 * (scripts/db.mjs's `readSessionTreeEntries`, the same read the evidence
 * surface scopes through): the session's rows in every family and harness
 * that holds them, plus the rows of the child sessions the `child-edge` rows
 * name, discovered from every child-edge row (not just the tail's), with the
 * tail bound applied to the tree's own merged rows.
 * @param {string} home The turnstile home.
 * @param {string} sessionID The requested parent session ID.
 * @param {number} tailLines The tail bound applied to the tree's rows.
 * @returns {{ rows: number, entries: Record<string, unknown>[], openError: boolean }}
 *     The tree's row count, its entries oldest-first, and whether the database
 *     is present but could not be opened (the caller's cue to suppress the
 *     misleading unknown-task note; the open guidance is already on stderr).
 */
function readSessionTree(home, sessionID, tailLines) {
  let db
  try {
    db = openScriptsDatabase(process.env, home)
  } catch {
    // Fail-open: an empty tree. openError marks the present-but-unopenable
    // case so the caller suppresses the misleading unknown-task note (the
    // open guidance is already on stderr from main's tail read).
    return { rows: 0, entries: [], openError: isUnopenable(home) }
  }
  try {
    const entries = readSessionTreeEntries(db.store, sessionID, tailLines).entries
    return { rows: entries.length, entries, openError: false }
  } finally {
    db.close()
  }
}

/**
 * Reports whether the home's journal database file exists. An open failure
 * over a present file is the unopenable case; over an absent file the empty
 * tree is the honest result and the unknown-task note still applies.
 * @param {string} home The turnstile home.
 * @returns {boolean} Whether the database file exists.
 */
function isUnopenable(home) {
  return fs.existsSync(dbPathFor(process.env, home))
}

/**
 * Entry point. Parses args, resolves the task, reads the session tree, folds
 * the sections, and prints the bundle. A degraded `latest` (no rows) exits 0;
 * an explicit unknown ID is an input error and exits 2.
 * @param {string[]} argv Arguments after the `review` subcommand.
 * @returns {number} The process exit code.
 */
function main(argv) {
  const parsed = parseArgsOrUsage(argv)
  if (parsed.exit !== null) return parsed.exit
  if (parsed.args.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const { home, tailLines, reviewerAgent } = resolveConfig(process.env, parsed.args.tail)
  let tail = []
  try {
    const db = openScriptsDatabase(process.env, home)
    try {
      tail = readTailEntries(db.store, tailLines).entries
    } finally {
      db.close()
    }
  } catch (e) {
    // Fail-open either way (an empty tail degrades to the no-rows bundle),
    // but a database file that exists and cannot be opened must surface the
    // open error's guidance instead of degrading silently. This is the one
    // print point: the explicit-task tree read below reuses it via the
    // openError flag instead of printing again.
    const msg = unopenableDatabaseMessage(process.env, home, e)
    if (msg !== null) process.stderr.write(`${msg}\n`)
  }
  const resolved = resolveSessionID(parsed.args, tail)
  if (resolved.exit !== null) return resolved.exit
  const bundle = readAndBuild(parsed.args, resolved.sessionID, home, tailLines, reviewerAgent)
  if (bundle === null) return 2
  emit(bundle, parsed.args.json)
  return 0
}

process.exit(
  runWithRuntimeGuard(
    "review",
    () => process.argv.includes("--json"),
    () => main(process.argv.slice(2)),
  ) ?? 0,
)
