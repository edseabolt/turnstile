/**
 * @fileoverview The DB-backed plan store: the single source for plan text
 * and plan identity, replacing the plan-store row scan. Plans live as rows
 * in the `approvals` table (`plan` column, `scheme: "draft"` until a
 * plan-reviewer or human approval flips the row to `"spec"`, with a
 * `provenance` label recording who approved it); every read
 * surface (decomposition gate, plan echo, dispatch guards, CLI search)
 * resolves through this module, and no plan is ever pulled from a path.
 * Bound to the injected plan-store port like the other gate modules; every
 * read/write fails open (a database error journals and reads as absent).
 */
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"
import type { JournalStore, WriteTx } from "../journal/store.ts"
import type { ApprovalRow } from "../journal/store.ts"
import {
  MAX_REPLAY_NAME_LEN,
  projectScope,
  projectScopes,
  sanitizePlanKey,
  sanitizePlanName,
} from "../state/ledger.ts"
import { planSpecRegion } from "./plan-region.ts"
import { NO_DECOMPOSITION_RE } from "../markers/markers.ts"
/**
 * The port the plan store reads and writes through: the Journaler shape's
 * members it needs (structural, so the Claude Code adapter can bind one
 * from its narrower deps without a full Journaler).
 */
export interface PlansStorePort {
  /** The harness value the approval rows are keyed under. */
  harness: string
  /** The storage port (the approvals table reads and writes). */
  store: JournalStore
  /** The journal sink (the fail-open error rows). */
  journal(entry: Record<string, unknown>): void
}
/** The scheme tag of a recorded-but-unapproved plan row. */
export const DRAFT_SCHEME = "draft"
/**
 * The repo-local plans directory convention where the pipeline mirrors
 * recorded planner plans. A relative convention, not a config key: resolve
 * it against the project directory with {@link plansDirFor} (the process
 * working directory is not assumed to be the project root). The plan store
 * itself stays the single plan source, and no config surface carries this
 * path.
 */
export const PLANS_DIR = ".opencode/plans/"
/**
 * Resolves the repo-local plans directory against a project directory: the
 * single join point for the {@link PLANS_DIR} convention, so both hosts'
 * mirror writes land under the project regardless of the process cwd.
 * @param projectDir The current project directory.
 * @returns The plans directory path under that project.
 */
export function plansDirFor(projectDir: string): string {
  return path.join(projectDir, PLANS_DIR)
}
/**
 * What one plan-store scan establishes for both plan gates: the same shape
 * the plan-store scan used to build, now derived from the project's plan
 * rows. `key` is the path-free content signature (`name:sha256hex,…` over
 * the rows' spec regions, `"empty"` when there are none); `fileKeys` and
 * `wholeFileKeys` hash the row text's spec region and whole text, the same
 * key shapes the durable approval probe matches against.
 */
export interface PlansScan {
  /** Content signature of the project's plan rows (see above). */
  key: string
  /** Sorted plan names (empty when the project holds no plans). */
  names: string[]
  /**
   * First (sorted) plan carrying a `## Decomposition` block, or null.
   * Derived from `decomp` for the legacy no-ledger rule; superseded by
   * active-plan resolution when a plan is bound or named.
   */
  decompFile: string | null
  /** Every plan name whose text carries a `## Decomposition` block. */
  decomp: Set<string>
  /** Every plan name → sha256 hex of its spec region (the bound-staleness
   * key; `# Progress` content is excluded, see `src/plan-region.ts`). */
  fileKeys: Map<string, string>
  /** Every plan name → sha256 hex of its whole text (the legacy
   * pre-spec-region approval key). */
  wholeFileKeys: Map<string, string>
  /** Every plan name → its full text (the preview, scope, and echo
   * surfaces read from here; no file reads). */
  texts: Map<string, string>
  /** Prior plan name → current row name: the name history each row
   * carries (a same-content re-record under a new name renames its row,
   * and the row's prior names map here). A prior name that equals a
   * current row name is skipped (the current name wins). */
  aliases: Map<string, string>
  /** The newest row's `updatedAt` stamp (null when the project holds no
   * plan rows); the planner-plan presence gate compares it against the
   * planner dispatch time. */
  newestUpdatedAt: string | null
}
/**
 * The cross-host plan-gate invariant: the store holds plans when the
 * scan carries any text-bearing row. An empty plan store allows on both
 * hosts; any row present, whether a `## Decomposition` block, a
 * below-trigger plan carrying the canonical `No decomposition:` declaration,
 * or a marker-less row, makes the gate enforce approval, matching the
 * OpenCode plan-approval gate's pending set (`pendingPlans` over
 * `scan.names`).
 * @param scan The current plan-store scan.
 * @returns True when the store holds at least one plan row.
 */
export function planStoreHoldsPlans(scan: PlansScan): boolean {
  return scan.names.length > 0
}
/**
 * sha256 hex of a plan text's spec region: the per-plan content identity
 * that both the scan key and a bound approval's key are built from.
 * @param text The plan text.
 * @returns The hex digest.
 */
export function specKeyOf(text: string): string {
  return createHash("sha256")
    .update(planSpecRegion(Buffer.from(text, "utf8")))
    .digest("hex")
}
/**
 * sha256 hex of a plan text's whole body: the legacy pre-spec-region
 * approval key.
 * @param text The plan text.
 * @returns The hex digest.
 */
function wholeKeyOf(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex")
}
/**
 * Builds the scan record from one read of the project's plan rows: the
 * pieces derive from the same rows so the key and the per-name maps can
 * never disagree. Rows whose `plan` is null (pre-plan-store rows) carry no
 * text and are skipped: they still hold their approval state, but they are
 * not plan sources until re-recorded.
 * @param rows The project's approval rows (`updated_at` order).
 * @returns The scan record.
 */
export function scanFromRows(rows: ApprovalRow[]): PlansScan {
  const withText = rows.filter((r) => r.plan !== null && sanitizePlanName(r.name) !== "")
  const names = withText.map((r) => r.name).sort()
  const decomp = new Set(withText.filter((r) => carriesDecomposition(r.plan!)).map((r) => r.name))
  const current = new Set(names)
  const aliases = new Map<string, string>()
  for (const r of withText) {
    for (const prior of r.names) {
      if (prior !== r.name && !current.has(prior)) aliases.set(prior, r.name)
    }
  }
  return {
    key:
      names.length === 0
        ? "empty"
        : withText
            .map((r) => `${r.name}:${specKeyOf(r.plan!)}`)
            .sort()
            .join(","),
    names,
    decomp,
    fileKeys: new Map(withText.map((r) => [r.name, specKeyOf(r.plan!)])),
    wholeFileKeys: new Map(withText.map((r) => [r.name, wholeKeyOf(r.plan!)])),
    texts: new Map(withText.map((r) => [r.name, r.plan!])),
    aliases,
    decompFile: names.find((n) => decomp.has(n)) ?? null,
    newestUpdatedAt: newestUpdatedAtOf(withText),
  }
}

/**
 * The newest `updatedAt` stamp across the scanned rows: ISO stamps compare
 * lexicographically (every row is stamped with `new Date().toISOString()`
 * on the same process clock), so a max pick is a max pick in time.
 * @param rows The scanned rows (text-bearing, valid names only).
 * @returns The newest stamp, or null when there are no rows.
 */
function newestUpdatedAtOf(rows: ApprovalRow[]): string | null {
  let newest: string | null = null
  for (const r of rows) {
    if (newest === null || r.updatedAt > newest) newest = r.updatedAt
  }
  return newest
}
/**
 * Overlays a plan-store scan with not-yet-recorded draft rows: the queued
 * drafts of a deferred ingestion (the write flushes after the caller's
 * transaction commits) join the scan so a same-cycle binding decision sees
 * them. Each draft (name normalized through the row-name rule) is added to
 * `texts`, `fileKeys`, `wholeFileKeys`, and `decomp` when its body carries
 * the `## Decomposition` marker; the merged `names` list is re-sorted (the
 * same order {@link scanFromRows} builds, so `decompFile` stays the first
 * sorted decomposed plan) and `key` and `decompFile` are recomputed from the
 * merged maps. `newestUpdatedAt` is deliberately left unchanged: the queued
 * row is not yet in the store, so freshness surfaces must not see it.
 * @param scan The scan built from the store's current rows.
 * @param drafts The queued drafts (name and body) to overlay.
 * @returns The overlaid scan, or `scan` unchanged when `drafts` is empty.
 */
export function scanWithDraftRows(
  scan: PlansScan,
  drafts: { name: string; body: string }[],
): PlansScan {
  if (drafts.length === 0) return scan
  const texts = new Map(scan.texts)
  const fileKeys = new Map(scan.fileKeys)
  const wholeFileKeys = new Map(scan.wholeFileKeys)
  const aliases = new Map(scan.aliases)
  const decomp = new Set(scan.decomp)
  for (const d of drafts) {
    // The queue only holds decided targets, whose names the decision rules
    // already normalized; a hostile name here would pollute the maps, so the
    // callers' decision contracts are the guard.
    const n = normalizePlanName(d.name)
    texts.set(n, d.body)
    fileKeys.set(n, specKeyOf(d.body))
    wholeFileKeys.set(n, wholeKeyOf(d.body))
    if (carriesDecomposition(d.body)) decomp.add(n)
  }
  const names = [...new Set([...scan.names, ...texts.keys()])].sort()
  return {
    key: [...fileKeys]
      .map(([n, k]) => `${n}:${k}`)
      .sort()
      .join(","),
    names,
    decomp,
    fileKeys,
    wholeFileKeys,
    texts,
    aliases,
    decompFile: names.find((n) => decomp.has(n)) ?? null,
    newestUpdatedAt: scan.newestUpdatedAt,
  }
}
/**
 * The mutable cache cell owned by one `createPlansScanCache` instance: the
 * last scan keyed by the project's row signature (names + `updated_at`
 * pairs), or null before the first scan. A hit returns the cached scan
 * without re-hashing any text; a miss rebuilds.
 */
interface PlansCacheCell {
  entry: { project: string; rowsSig: string; scan: PlansScan } | null
}
/**
 * The project's rows signature: names joined with their `updated_at`
 * stamps. Any insert, update, or delete changes it; a no-op rewrite of the
 * same row keeps it (and the cached scan stays valid, since the row content
 * is unchanged too).
 * @param rows The project's approval rows.
 * @returns The joined signature.
 */
function rowsSignature(rows: ApprovalRow[]): string {
  // Scheme + plan length ride beside the stamp as a cheap content
  // discriminator: two rows sharing an `updated_at` but differing in
  // approval state or text must not read as one signature.
  return rows.map((r) => `${r.key}:${r.updatedAt}:${r.scheme}:${r.plan?.length ?? -1}`).join(",")
}
/**
 * Creates the instance-local plan-store scan cache. A rows-signature hit
 * returns the cached scan and skips every hash; a miss re-reads the
 * project's rows and rebuilds. Any database error throws to the caller's
 * fail-open.
 * @param journaler The telemetry writer (its storage port reads the rows).
 * @returns `get(projectDir)` (the cached scan for the project's plan rows).
 */
export function createPlansScanCache(journaler: PlansStorePort): {
  get(projectDir: string): PlansScan
} {
  const cell: PlansCacheCell = { entry: null }
  return {
    get: (projectDir) => {
      const project = projectScope(projectDir)
      const rows = approvalRowsForProject(journaler, projectDir)
      const rowsSig = rowsSignature(rows)
      const cached = cell.entry
      if (cached !== null && cached.project === project && cached.rowsSig === rowsSig) {
        return cached.scan
      }
      const scan = scanFromRows(rows)
      cell.entry = { project, rowsSig, scan }
      return scan
    },
  }
}
/**
 * Journals the fail-open for an unreadable plan store so it stays
 * observable. Shared shape for every plan-gate consumer's catch arm.
 * @param journaler The telemetry writer.
 * @param e The caught error.
 */
export function journalPlansUnreadable(journaler: PlansStorePort, e: unknown): void {
  journaler.journal({ type: "error", error: `plan store unreadable: ${e}` })
}
/**
 * Reads a project's approval rows across every scope token the project
 * directory covers: the canonical token first, then the legacy
 * pre-canonicalization token when it differs (see `projectScopes`). A legacy
 * token row is appended only when no canonical row carries the same content
 * key, so the canonical side wins a shared identity and a store stub that
 * ignores the token argument still dedupes. The binding reads route through
 * this helper so a sidecar-migrated or pre-upgrade row binds without a
 * re-approval; the text-bearing plan-source reads stay canonical-only
 * (legacy rows carry no text).
 * @param journaler The telemetry writer (its storage port reads the rows).
 * @param projectDir The current project directory (the scope key).
 * @returns The merged rows, canonical rows first, deduped by content key.
 */
export function approvalRowsForProject(
  journaler: PlansStorePort,
  projectDir: string,
): ApprovalRow[] {
  const rows = projectScopes(projectDir).flatMap((s) =>
    journaler.store.approvalsForProject(journaler.harness, s),
  )
  const seen = new Set<string>()
  return rows.filter((r) => (seen.has(r.key) ? false : (seen.add(r.key), true)))
}
/**
 * Whether a plan row written at or after the anchor holds one of the
 * prompt's plan-body content keys: the planner-plan presence gate's
 * attribution check. A freshness hit with no such row is another session's
 * plan, not the round's. ISO stamps compare lexicographically (the `>=`
 * boundary matches the presence gate's freshness read). No decomposed-row
 * filter is needed: `planBodyKeys` only digests marker-carrying bodies, so
 * a key match implies the row's text carries the plan shape. Pure read:
 * errors propagate to the caller's fail-open.
 * @param journaler The telemetry writer (its storage port reads the rows).
 * @param projectDir The current project directory (the scope key).
 * @param anchorISO The anchor stamp (the planner dispatch time, ISO).
 * @param bodyKeys The spec-region keys of the prompt's plan-shaped bodies
 *     (`planBodyKeys` output).
 * @returns True when a fresh row holds one of the keys.
 */
export function freshRowHoldsPromptPlan(
  journaler: PlansStorePort,
  projectDir: string,
  anchorISO: string,
  bodyKeys: string[],
): boolean {
  if (bodyKeys.length === 0) return false
  const keys = new Set(bodyKeys)
  return approvalRowsForProject(journaler, projectDir).some(
    (r) => r.updatedAt >= anchorISO && r.plan !== null && keys.has(specKeyOf(r.plan)),
  )
}

/**
 * Normalizes a plan row name to the form every binding and scan consumer
 * resolves: a valid name without the `.md` extension gains it, so a raw
 * mention (or an out-of-plugin writer) lands under the name the plan-store
 * scan and the approval binding match against. A name whose `.md` form
 * would overflow the length cap keeps its sanitized raw form instead of
 * being dropped. Invalid names stay "".
 * @param name The raw plan name.
 * @returns The normalized name, or "" when the name is invalid.
 */
function normalizePlanName(name: string): string {
  const n = sanitizePlanName(name)
  if (n === "" || n.endsWith(".md")) return n
  return sanitizePlanName(`${n}.md`) || n
}

/**
 * Records (or updates) one plan row as a draft: the plan text enters the
 * database under the text's spec-region content key with `scheme: "draft"`.
 * Recording a draft for a name replaces any other row carrying that name
 * (a re-recorded plan supersedes its earlier rows, the way replacing a
 * plan file superseded the old bytes). An identical re-record (same name,
 * same content key) keeps the existing row's scheme, so re-recording an
 * already-approved plan never invalidates its durable approval. A
 * re-record under a new name renames the same-content row in place and
 * records the old name in the row's `names` history (the current name
 * excluded), so bound-approval reconciliation can follow the rename. The
 * supersede path (delete the old rows, then upsert) runs inside one
 * `withImmediateWrite` unit, so a crash cannot leave the plan deleted
 * without its replacement. An identical re-record also carries the row's
 * `provenance` through (a re-record is not a new approval); a new draft
 * row records null (unapproved, no provenance). Fail-open: a database
 * error journals and reports false.
 * @param journaler The telemetry writer (its storage port writes the row).
 * @param projectDir The current project directory (the scope key).
 * @param name The plan name (path-free; a hostile name is dropped; a valid
 *     name without the `.md` extension is stored under its `.md` form).
 * @param text The plan text to store.
 * @returns True when the row landed.
 */
export function recordDraftPlan(
  journaler: PlansStorePort,
  projectDir: string,
  name: string,
  text: string,
): boolean {
  const n = normalizePlanName(name)
  if (n === "" || text === "") return false
  const key = sanitizePlanKey(specKeyOf(text))
  const project = projectScope(projectDir)
  try {
    const rows = approvalRowsForProject(journaler, projectDir)
    // An identical re-record (same content key) must not flip an approved
    // row back to draft: the durable approval keyed on that row's scheme
    // stays valid, so the row's scheme and creation time carry over. The
    // row is found by content key (the upsert's conflict target): a
    // re-record under a NEW name renames that row, and the old name joins
    // the row's `names` history so bound-approval reconciliation can
    // rebind; an unchanged-name re-record keeps the history as is.
    const same = rows.find((r) => r.key === key)
    const superseded = rows.filter((r) => r.name === n && r.key !== key)
    const names =
      same === undefined
        ? []
        : same.name === n
          ? same.names
          : [...new Set([...same.names, same.name])]
    journaler.store.withImmediateWrite((tx) => {
      writeReRecordedRow(journaler, tx, project, key, n, text, names, same, superseded)
    })
    return true
  } catch (e) {
    journalPlansUnreadable(journaler, e)
    return false
  }
}

/**
 * Writes one re-recorded plan row inside the caller's immediate write unit:
 * deletes each superseded row under its own scope token (a legacy-scope row
 * cannot survive its replacement invisibly), deletes a `same` hit that sat
 * under the legacy token (a move, not a copy: no textless residue stays
 * behind for the canonical-only prune filter to miss), then upserts the
 * re-recorded row carrying the `same` hit's scheme, creation time, and
 * provenance.
 * @param journaler The telemetry writer (the harness value the rows key under).
 * @param tx The immediate write transaction.
 * @param project The canonical project scope token.
 * @param key The re-recorded text's content key.
 * @param name The normalized row name.
 * @param text The plan text to store.
 * @param names The row's prior-name history (the `same` hit's history plus
 *     its old name when the re-record renamed it; empty on a new row).
 * @param same The identical-content row being re-recorded, if any.
 * @param superseded The same-name rows under other content keys.
 */
function writeReRecordedRow(
  journaler: PlansStorePort,
  tx: WriteTx,
  project: string,
  key: string,
  name: string,
  text: string,
  names: string[],
  same: ApprovalRow | undefined,
  superseded: ApprovalRow[],
): void {
  for (const r of superseded) tx.deleteApproval(journaler.harness, r.project, r.key)
  if (same !== undefined && same.project !== project) {
    tx.deleteApproval(journaler.harness, same.project, same.key)
  }
  tx.upsertApproval({
    harness: journaler.harness,
    project,
    key,
    name,
    scheme: same?.scheme ?? DRAFT_SCHEME,
    updatedAt: new Date().toISOString(),
    createdAt: same?.createdAt ?? new Date().toISOString(),
    plan: text,
    provenance: same?.provenance ?? null,
    names,
  })
}
/**
 * Journals one mirror drop row (the shared `plan-mirror` prefix, one journal
 * search finds both hosts' mirror failures) and returns the failure report.
 * Never throws.
 * @param journaler The telemetry writer.
 * @param error The drop reason (the message after the shared prefix).
 * @returns The failure report.
 */
function mirrorDrop(journaler: PlansStorePort, error: string): { written: false; error: string } {
  journaler.journal({ type: "error", error: `plan-mirror: ${error}` })
  return { written: false, error }
}
/**
 * Mirrors one recorded plan row to the repo-local plans directory: writes
 * `<plansDir>/<name>.md` (creating the directory on first write) so a
 * recorded plan has a durable, human-readable artifact beside the store
 * row. The name is normalized through the row-name rule, so the file name
 * matches the row name exactly. Fail-open: a missing name, a missing
 * directory, or any filesystem error journals a `plan-mirror` drop row and
 * returns the outcome, never throws.
 * @param journaler The telemetry writer (the fail-open drop rows).
 * @param plansDir The plans directory to mirror into (see {@link PLANS_DIR}).
 * @param name The plan row name (path-free; normalized here).
 * @param body The plan text to write.
 * @returns Whether the file landed, with the drop reason on failure.
 */
export function mirrorPlanFile(
  journaler: PlansStorePort,
  plansDir: string,
  name: string,
  body: string,
): { written: true } | { written: false; error: string } {
  const n = normalizePlanName(name)
  if (n === "") return mirrorDrop(journaler, "no plan name")
  if (plansDir === "") return mirrorDrop(journaler, "no plans dir")
  try {
    fs.mkdirSync(plansDir, { recursive: true })
    // The normalized name already carries the `.md` extension (the row-name
    // rule); only the length-cap fallback form can lack it.
    const file = n.endsWith(".md") ? n : `${n}.md`
    fs.writeFileSync(path.join(plansDir, file), body)
    return { written: true }
  } catch (e) {
    return mirrorDrop(journaler, String(e))
  }
}
/**
 * The read-only ingestion decision for a user-provided plan at an
 * approval/binding site, split from {@link ingestMissingDraftPlan} so a
 * caller that cannot write in-unit (the Claude Code state cycle's write
 * unit) can still decide and queue the write for its post-commit flush.
 */
export type MissingDraftDecision =
  { status: "exists"; name: string } | { status: "record"; name: string; body: string }
/**
 * Decides whether a user-provided plan needs recording, without writing:
 * `exists` when the named plan already has a row (the caller leaves it
 * untouched), `record` with the ingestion body when the row is missing and
 * the text carries a plan shape ({@link ingestionBody}), null when the name
 * is invalid or the text has no plan-shaped body (an approval prompt is
 * never recorded as the plan's content). Pure with reads: no store write.
 * @param journaler The telemetry writer (its storage port reads the rows).
 * @param projectDir The current project directory (the scope key).
 * @param name The plan name the prompt names.
 * @param text The text the plan is carried in (the ingestion body).
 * @returns The decision.
 */
export function missingDraftTarget(
  journaler: PlansStorePort,
  projectDir: string,
  name: string,
  text: string,
): MissingDraftDecision | null {
  const n = normalizePlanName(name)
  if (n === "") return null
  if (planText(journaler, projectDir, n) !== null) return { status: "exists", name: n }
  const body = ingestionBody(text)
  return body === null ? null : { status: "record", name: n, body }
}

/**
 * Ingests a user-provided plan at an approval/binding site: when the named
 * plan has no row yet, its text (the prompt or dispatch text that carries
 * it) is recorded as a draft, so a plan supplied outside the planner is in
 * the database by the time the gate binds it. A plan that already has a row
 * is left untouched. The ingestion body is the strongest plan shape in the
 * text ({@link ingestionBody}); a text with no plan-shaped body ingests
 * nothing, so an approval prompt is never recorded as the plan's content.
 * The decision is exported as {@link missingDraftTarget} for callers that
 * must queue the write outside their own transaction; the write here never
 * runs inside a caller's immediate transaction. Fail-open (see
 * {@link recordDraftPlan}).
 * @param journaler The telemetry writer.
 * @param projectDir The current project directory (the scope key).
 * @param name The plan name the prompt names.
 * @param text The text the plan is carried in (the ingestion body).
 * @returns True when a row exists for the name after the call.
 */
export function ingestMissingDraftPlan(
  journaler: PlansStorePort,
  projectDir: string,
  name: string,
  text: string,
): boolean {
  const decision = missingDraftTarget(journaler, projectDir, name, text)
  if (decision === null) return false
  if (decision.status === "exists") return true
  return recordDraftPlan(journaler, projectDir, decision.name, decision.body)
}

/**
 * Every fenced code block in a text whose body carries the plan-structure
 * marker, in text order (the same scan {@link echoBody} runs, so an early
 * snippet fence can never shadow a real plan later in the same text). The
 * one fence-scan rule: the echo and the content-key extraction both read it,
 * so the two can never disagree about what counts as a plan-shaped fence.
 * @param text The text to scan.
 * @returns The marker-carrying fence bodies, text order.
 */
function decompositionFences(text: string): string[] {
  const bodies: string[] = []
  for (const fence of text.matchAll(FENCED_BLOCK_RE)) {
    if (carriesDecomposition(fence[1]!)) bodies.push(fence[1]!)
  }
  return bodies
}
/**
 * Extracts the plan body a dispatch prompt echoes: the first fenced code
 * block carrying the literal `## Decomposition` marker (scanning every
 * fence, so an early snippet fence can never shadow a real plan later in
 * the same text). This is the only shape the echo accepts: the looser
 * whole-text and fence-free arms of {@link ingestionBody} stay with
 * {@link ingestMissingDraftPlan}, so a planless prompt (prose with a
 * heading, a bare marker mention, or a `*.md` reference) records nothing.
 * @param text The dispatch prompt text.
 * @returns The fenced plan body, or null when no fence carries the marker.
 */
function echoBody(text: string): string | null {
  return decompositionFences(text)[0] ?? null
}
/**
 * sha256 hex keys of every plan-shaped body a text carries: each fenced
 * code block carrying the `## Decomposition` marker, plus the whole text
 * when it carries the marker and no fence does. Deduped, capped at five
 * (the promptPlanNames cap). Pure text: no fs, no store reads. The binding
 * matcher digests a dispatch prompt with this and compares against the plan
 * store's per-row spec-region keys ({@link specKeyOf}), so an exact content
 * identity between an embedded plan body and a stored row is detectable
 * without a second key scheme.
 * @param text The text whose plan-shaped bodies are digested.
 * @returns The deduped spec-region keys, at most five.
 */
export function planBodyKeys(text: string): string[] {
  const fences = decompositionFences(text)
  const sources = fences.length > 0 ? fences : carriesDecomposition(text) ? [text] : []
  return [...new Set(sources.map(specKeyOf))].slice(0, 5)
}

/**
 * sha256 hex keys of the plan bodies a text genuinely embeds: the fenced
 * code blocks carrying the `## Decomposition` marker only, deduped, capped
 * at five (the promptPlanNames cap). This is the attribution check's key
 * source, not {@link planBodyKeys}: planBodyKeys' whole-text arm digests a
 * prompt that merely mentions the marker in prose (a sentence citation
 * carries the substring), and that prose digest matches no stored row, so
 * using it here would block a legitimate dispatch whose planner row is
 * recorded. Fence-only matches the echo's own shape ({@link echoBody}):
 * the only plan a dispatch prompt can contribute is the plan it embeds in
 * a fence. Pure text: no fs, no store reads.
 * @param text The text whose embedded plan bodies are digested.
 * @returns The deduped spec-region keys of the marker-carrying fences, at
 *     most five.
 */
export function planEchoKeys(text: string): string[] {
  return [...new Set(decompositionFences(text).map(specKeyOf))].slice(0, 5)
}

/**
 * Decides the plan echo a dispatch prompt carries, without writing: the
 * fenced `## Decomposition` block ({@link echoBody}) resolved to its row
 * name under the shared rule ({@link resolvePlanRowName}), or null when the
 * prompt carries no fenced plan block or no row name resolves. Split from
 * {@link ingestPlanEcho} so a caller that cannot write in-unit (the Claude
 * Code state cycle's write unit) can queue the write for its post-commit
 * flush. There is NO candidate-row-existence short-circuit here: the
 * freshness-miss caller re-records, so the decided target always writes and
 * an identical re-record of a stale same-named row refreshes its
 * `updatedAt`.
 * @param journaler The telemetry writer (its storage port reads the rows).
 * @param projectDir The current project directory (the scope key).
 * @param candidates The plan names the dispatch prompt names (may be empty).
 * @param text The dispatch prompt text the plan is carried in.
 * @returns The decided row name and body, or null when nothing echoes.
 */
export function planEchoTarget(
  journaler: PlansStorePort,
  projectDir: string,
  candidates: string[],
  text: string,
): { name: string; body: string } | null {
  const body = echoBody(text)
  if (body === null) return null
  const name = resolvePlanRowName(journaler, projectDir, candidates, body)
  if (name === "") return null
  return { name, body }
}

/**
 * Ingests a plan echoed in a dispatch prompt at dispatch time: the
 * planner-plan presence gate's side-effect write, run unconditionally at
 * every plan-reviewer dispatch (before the freshness read), so a plan
 * deliberately pasted into the dispatch prompt is this round's plan. There
 * is NO candidate-row-existence short-circuit: the write always runs, an
 * identical re-record of a stale same-named row refreshes its `updatedAt`,
 * and a prompt naming an existing row with divergent content supersedes
 * that row in place (delete + rewrite under the row's stored spelling).
 * The
 * body is the fenced `## Decomposition` block the prompt carries
 * ({@link echoBody}); it is recorded as a draft under the shared row-name
 * rule ({@link resolvePlanRowName}). A prompt with no fenced plan block
 * ingests nothing and reports
 * false, so a planless dispatch prompt can never pollute the store through
 * this path. The decision is exported as {@link planEchoTarget} for callers
 * that must queue the write outside their own transaction; the write here
 * never runs inside a caller's immediate transaction. Fail-open (see
 * {@link recordDraftPlan}).
 * @param journaler The telemetry writer.
 * @param projectDir The current project directory (the scope key).
 * @param candidates The plan names the dispatch prompt names (may be empty).
 * @param text The dispatch prompt text the plan is carried in.
 * @returns True when the echo write landed a row.
 */
export function ingestPlanEcho(
  journaler: PlansStorePort,
  projectDir: string,
  candidates: string[],
  text: string,
): boolean {
  const target = planEchoTarget(journaler, projectDir, candidates, text)
  if (target === null) return false
  return recordDraftPlan(journaler, projectDir, target.name, target.body)
}

/**
 * The plan rows already recorded for the project, keyed by lowercase name.
 * The row-name resolver's existing-row probe: the key is the lowercase
 * name so a candidate can match a stored row regardless of case, and the
 * value is the stored row's own name so a case-variant re-plan supersedes
 * the row under its recorded spelling. Fail-open: a database error
 * journals (see {@link journalPlansUnreadable}) and reads as no rows, so a
 * hostile store can never block a recording.
 * @param journaler The telemetry writer (its storage port reads the rows).
 * @param projectDir The current project directory (the scope key).
 * @returns The lowercase-name map of existing rows, empty when the store is
 *     unreadable.
 */
function existingPlanRowsByName(
  journaler: PlansStorePort,
  projectDir: string,
): Map<string, string> {
  try {
    return new Map(
      journaler.store
        .approvalsForProject(journaler.harness, projectScope(projectDir))
        .filter((r) => r.plan !== null)
        .map((r) => [r.name.toLowerCase(), r.name]),
    )
  } catch (e) {
    journalPlansUnreadable(journaler, e)
    return new Map()
  }
}

/**
 * Resolves the row name a delivered plan records under: the plan's own
 * heading-derived name ({@link planNameFromHeading}: the shallowest
 * heading level that yields a valid name) owns the row. A dispatch
 * prompt's `*.md` candidate is trusted only when its {@link normalizePlanName}
 * form equals that heading name (case-insensitive) or already names an
 * existing row for the project, matched case-insensitively against the
 * stored names (a re-plan supersedes in place under the stored row's own
 * spelling, so the re-record replaces the old row instead of forking a
 * second one); otherwise
 * the heading name stands and a prose doc citation ("follow AGENTS.md")
 * never names a plan row. When the body derives no heading and exactly one
 * valid candidate exists, that candidate names the row (drop avoidance: a
 * heading-less plan with a single target should not be discarded). No
 * heading and zero or multiple valid candidates resolve to `""` (the caller
 * drops the delivery). Fail-open: the existing-row read journals and reads
 * as no rows on a database error.
 * @param journaler The telemetry writer (its storage port reads the rows).
 * @param projectDir The current project directory (the scope key).
 * @param candidates The plan names the dispatch prompt names (may be empty).
 * @param body The plan-shaped body the name is derived from.
 * @returns The resolved row name, or "" when none resolves.
 */
export function resolvePlanRowName(
  journaler: PlansStorePort,
  projectDir: string,
  candidates: string[],
  body: string,
): string {
  const heading = planNameFromHeading(body)
  if (heading !== "") {
    const existing = existingPlanRowsByName(journaler, projectDir)
    for (const c of candidates) {
      const n = normalizePlanName(c)
      if (n === "") continue
      if (n.toLowerCase() === heading.toLowerCase()) return heading
      const stored = existing.get(n.toLowerCase())
      if (stored !== undefined) return stored
    }
    return heading
  }
  const valid = [...new Set(candidates)].filter((c) => normalizePlanName(c) !== "")
  return valid.length === 1 ? normalizePlanName(valid[0]!) : ""
}

/**
 * The plan body the strict verdict-path ingestion accepts: a fenced code
 * block carrying `## Decomposition` ({@link echoBody}), else the whole text
 * when it carries the marker. The fence-free heading arm of
 * {@link ingestionBody} is deliberately unreachable here: a plan-reviewer
 * dispatch prompt that merely carries an ATX heading is prose, not a plan,
 * and must never be recorded as the plan's content.
 * @param text The verdict-path ingestion text.
 * @returns The body to record, or null when nothing is plan-shaped.
 */
function strictIngestionBody(text: string): string | null {
  const fenced = echoBody(text)
  if (fenced !== null) return fenced
  return carriesPlanShape(text) ? text : null
}

/**
 * Ingests a plan at the plan-reviewer verdict path under the strict plan
 * shape: when the resolved row name has no row yet, the plan-shaped body
 * ({@link strictIngestionBody}) is recorded as a draft, so a plan supplied
 * only in the reviewer's dispatch prompt is in the store by the time the
 * approval binds. A row that already exists for the resolved name is left
 * untouched (and reports true). A text with no plan-shaped body ingests
 * nothing, so a dispatch prompt is never recorded as the plan's content.
 * Fail-open (see {@link recordDraftPlan} and {@link planText}).
 * @param journaler The telemetry writer.
 * @param projectDir The current project directory (the scope key).
 * @param candidates The plan names the dispatch prompt names (may be empty).
 * @param text The dispatch prompt text the plan is carried in.
 * @returns True when a row exists for the resolved name after the call.
 */
export function ingestStrictDraftPlan(
  journaler: PlansStorePort,
  projectDir: string,
  candidates: string[],
  text: string,
): boolean {
  const body = strictIngestionBody(text)
  if (body === null) return false
  const name = resolvePlanRowName(journaler, projectDir, candidates, body)
  if (name === "") return false
  if (planText(journaler, projectDir, name) !== null) return true
  return recordDraftPlan(journaler, projectDir, name, body)
}
/** A fenced code block: an info string line, then the body captured whole. */
const FENCED_BLOCK_RE = /```[^\n]*\n([\s\S]*?)```/g
/** The extension every derived plan row name carries. */
const PLAN_NAME_EXTENSION = ".md"
/** The deepest ATX heading level the row-name derivation scans. */
const MAX_NAME_HEADING_LEVEL = 6
/** Line-start H1 form of the plan-structure heading. */
const H1_DECOMPOSITION_RE = /^# Decomposition(?:\s|$)/m
/**
 * The journal prefix every dropped planner delivery carries, on both hosts:
 * one constant so a single journal search finds OpenCode's and Claude
 * Code's drops (the reason text follows the colon).
 */
export const PLANNER_DELIVERY_DROPPED = "planner plan delivery dropped:"
/**
 * Returns the earliest position of the plan-structure heading (the literal
 * `## Decomposition`, or a line-start `# Decomposition`), or -1 when neither
 * is present. The one locator for the admission check and the spec-region
 * split, so both read the same heading.
 * @param text The text to search.
 * @returns The heading's index, or -1.
 */
export function decompositionHeadingIndex(text: string): number {
  const h2 = text.indexOf("## Decomposition")
  const h1 = H1_DECOMPOSITION_RE.exec(text)?.index ?? -1
  if (h1 === -1) return h2
  if (h2 === -1) return h1
  return Math.min(h1, h2)
}
/**
 * Whether a body carries the plan-structure marker. Admits either heading
 * level: the literal `## Decomposition` anywhere in the text (the historical
 * substring rule, including inside a fence or a sentence), or a line-start
 * `# Decomposition` heading (the level a planner delivery may use). A
 * deeper heading (H3+) admits only when the H2 literal occurs inside it,
 * as the substring rule already admits. The recordable-plan admission
 * resolves through {@link carriesPlanShape}, which adds the canonical
 * no-decomposition declaration arm; this predicate remains the row scan's
 * (`scanFromRows`) chunk-marker rule, the row-name rule
 * ({@link resolvePlanRowName}), and the sole-row approval fallback
 * (`solePlanRowFallback` in `src/dispatch/plan-verdict.ts`).
 * @param body The candidate plan text.
 * @returns True when the body carries the marker.
 */
export function carriesDecomposition(body: string): boolean {
  return decompositionHeadingIndex(body) !== -1
}
/**
 * Whether a body carries a recordable plan shape: the Decomposition heading
 * ({@link carriesDecomposition}) or the canonical line-start
 * `No decomposition: N files, M independently testable outcomes` declaration
 * (`NO_DECOMPOSITION_RE`) a below-trigger plan carries instead of chunks.
 * The one admission predicate for both hosts' planner recorders and the
 * verdict-path ingestion (`strictIngestionBody`); the human-path whole-text
 * admission is its line-start counterpart (`carriesPlanShapeHeadingLine`),
 * and both are deliberately not the row scan's `decomp` rule
 * ({@link scanFromRows}), so a
 * declaration-only plan never enters the chunk-citation gate.
 * @param body The candidate plan text.
 * @returns True when the body is plan-shaped.
 */
export function carriesPlanShape(body: string): boolean {
  return carriesDecomposition(body) || NO_DECOMPOSITION_RE.test(body)
}
/** Line-start H2 form of the plan-structure heading. */
const H2_DECOMPOSITION_RE = /^## Decomposition(?:\s|$)/m
/**
 * Whether a body carries the plan-structure marker as a line-start ATX
 * heading (H1 or H2), not a mid-line mention: the heading arm of the
 * whole-text ingestion admission. The substring predicate
 * ({@link carriesDecomposition}) stays the fence-scan and row-scan rule;
 * only the whole-text arm of {@link ingestionBody} demands the heading
 * line, so a sentence citing the marker can never carry the whole prompt
 * in as a plan.
 * @param body The candidate plan text.
 * @returns True when the body carries the marker as a heading line.
 */
function carriesDecompositionHeadingLine(body: string): boolean {
  return H2_DECOMPOSITION_RE.test(body) || H1_DECOMPOSITION_RE.test(body)
}
/**
 * The whole-text ingestion admission: the Decomposition heading as a
 * line-start ATX heading ({@link carriesDecompositionHeadingLine}), or the
 * canonical no-decomposition declaration (`NO_DECOMPOSITION_RE`) a
 * below-trigger plan carries. The line-start counterpart of
 * {@link carriesPlanShape}: the same two arms, but the heading must be a
 * heading line, so a prose mention of the marker never admits the whole
 * text. Deliberately not the row scan's `decomp` rule
 * ({@link scanFromRows}), so a declaration-only plan never enters the
 * chunk-citation gate.
 * @param body The candidate plan text.
 * @returns True when the body is plan-shaped.
 */
function carriesPlanShapeHeadingLine(body: string): boolean {
  return carriesDecompositionHeadingLine(body) || NO_DECOMPOSITION_RE.test(body)
}
/**
 * Picks the strongest plan shape in a text: a fenced block carrying
 * `## Decomposition` wins (the same scan {@link echoBody} runs, so an early
 * fence carrying only a bare heading or a snippet comment can never shadow a
 * real plan later in the same text); otherwise the whole text when it
 * carries the plan shape as heading lines ({@link carriesPlanShapeHeadingLine}:
 * a line-start `## Decomposition` or `# Decomposition` heading, or the
 * canonical no-decomposition declaration a below-trigger plan carries; a
 * mid-line mention of the marker in prose never admits the whole text, so
 * an approval prompt that merely cites the section ingests nothing);
 * otherwise a fence-free text with an ATX heading (a planner-style bare
 * plan prompt). A fenced text with no marker anywhere yields null: its
 * fences are snippets, not plans.
 * @param text The ingestion text.
 * @returns The body to record, or null when nothing is plan-shaped.
 */
function ingestionBody(text: string): string | null {
  const fenced = echoBody(text)
  if (fenced !== null) return fenced
  if (carriesPlanShapeHeadingLine(text)) return text
  if (!text.includes("```") && looksLikePlanBody(text)) return text
  return null
}
/**
 * Whether a body reads as a plan rather than a bare marker line: it carries
 * an ATX `#` heading. Used for the fence-free ingestion path, so a prose
 * approval prompt that merely names a plan is never mistaken for the plan.
 * @param body The candidate plan text.
 * @returns True when the body is plausibly a plan.
 */
function looksLikePlanBody(body: string): boolean {
  return /(?:^|\n)#{1,6} \S/.test(body)
}
/**
 * Slugs one heading line's text into a validated plan row name: the text
 * after the heading prefix lowercases, non-name characters collapse to `-`,
 * the ends trim, and the slug truncates to the row-name length cap
 * (`MAX_REPLAY_NAME_LEN`, minus the extension), re-trimming the trailing
 * separators the truncation can expose. The result carries the `.md`
 * extension and passes through the same name alphabet every row name
 * validates against.
 * @param line The heading line.
 * @param textStart The index where the heading's text starts (past the
 *     `#`-run and the space).
 * @returns The validated row name, or `""` when the text slugs to nothing.
 */
function headingSlug(line: string, textStart: number): string {
  const slug = line
    .slice(textStart)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, MAX_REPLAY_NAME_LEN - PLAN_NAME_EXTENSION.length)
    .replace(/[-.]+$/g, "")
  return slug === "" ? "" : sanitizePlanName(`${slug}${PLAN_NAME_EXTENSION}`)
}
/**
 * Derives a plan row name from a delivered plan's own heading: the ATX
 * heading levels are scanned shallowest-first, and the first line at the
 * shallowest level whose heading slugs to a valid name wins (`# Plan: fix
 * login` and `## Plan: fix login` both derive `plan-fix-login.md`). The
 * heading text slugs (lowercased, non-name characters collapsed to `-`,
 * trimmed) with the `.md` extension, then validated through the same name
 * alphabet every row name passes. The slug is truncated to fit the row-name
 * length cap (`MAX_REPLAY_NAME_LEN`, minus the extension) so a long heading
 * still derives a valid name instead of dropping; the truncation re-trims
 * the slug's trailing separator characters, keeping the result
 * deterministic and inside the name alphabet. A degenerate slug at a
 * shallower level (a heading of only non-name characters) falls through to
 * the deeper levels. Fenced code blocks are skipped, so a fenced snippet's
 * `# ` comment line is never taken for the plan's title. Used when a
 * planner delivery names no plan file: the plan still needs a stable row
 * identity.
 * @param text The delivered plan text.
 * @returns The derived name, or `""` when no heading yields a valid name.
 */
export function planNameFromHeading(text: string): string {
  const lines = text.replace(FENCED_BLOCK_RE, "").split("\n")
  for (let level = 1; level <= MAX_NAME_HEADING_LEVEL; level++) {
    const line = lines.find((l) => l.startsWith(`${"#".repeat(level)} `))
    if (line === undefined) continue
    const name = headingSlug(line, level + 1)
    if (name !== "") return name
  }
  return ""
}
/**
 * Resolves the plan a task is working against: the most recently updated
 * plan row for the project (draft or approved), replacing the plans-scan's
 * "newest .md" heuristic. Fail-open: a database error journals and reads as
 * absent.
 * @param journaler The telemetry writer.
 * @param projectDir The current project directory (the scope key).
 * @returns The active plan's name, or undefined when the project has none.
 */
export function activePlan(journaler: PlansStorePort, projectDir: string): string | undefined {
  try {
    const rows = journaler.store
      .approvalsForProject(journaler.harness, projectScope(projectDir))
      .filter((r) => r.plan !== null)
    return rows.at(-1)?.name
  } catch (e) {
    journalPlansUnreadable(journaler, e)
    return undefined
  }
}
/**
 * Returns one plan's text from the database; null when the name has no row
 * (or its row predates the plan store and carries no text). No file
 * fallback: with the draft-time write there is no legacy file-only state.
 * Fail-open: a database error journals and reads as absent.
 * @param journaler The telemetry writer.
 * @param projectDir The current project directory (the scope key).
 * @param name The plan name.
 * @returns The plan text, or null when absent.
 */
export function planText(
  journaler: PlansStorePort,
  projectDir: string,
  name: string,
): string | null {
  const n = sanitizePlanName(name)
  if (n === "") return null
  try {
    const rows = journaler.store
      .approvalsForProject(journaler.harness, projectScope(projectDir))
      .filter((r) => r.name === n && r.plan !== null)
    return rows.at(-1)?.plan ?? null
  } catch (e) {
    journalPlansUnreadable(journaler, e)
    return null
  }
}
/**
 * Returns the project's plan-store signature for approval-time stamping:
 * the path-free content signature of the project's plan rows (identical
 * iff the rows' names and texts are identical), or null when the store is
 * unreadable (fail-open: an unstampable approval behaves as unknown and is
 * validated on the next enforcing dispatch).
 * @param journaler The telemetry writer.
 * @param projectDir The current project directory (the scope key).
 * @returns The content signature, or null when unreadable.
 */
export function plansSignature(journaler: PlansStorePort, projectDir: string): string | null {
  try {
    return scanFromRows(
      journaler.store.approvalsForProject(journaler.harness, projectScope(projectDir)),
    ).key
  } catch (e) {
    journalPlansUnreadable(journaler, e)
    return null
  }
}
