/**
 * @fileoverview Maintenance-dispatch classification rules: the pure
 * predicates that decide whether a bookkeeping-only executor dispatch
 * (plan-progress upkeep, doc prose) rides the lighter maintenance path:
 * skipping the plan-approval and decomposition gates (no plan-reviewer
 * re-approval cycle), or is gated as ordinary implementation work.
 * Eligibility is structural, not trust-based: the prompt declares maintenance
 * scope for the active plan AND the working-tree diff touches only non-src
 * surfaces. No marker syntax is introduced; the declaration is the literal
 * word "maintenance" plus the active plan's file name. The orchestration
 * (git probe, marker-guard spawn, per-plan cap metering, journaling) lives in
 * `hooks-core.ts`.
 */

/** Cap on maintenance dispatches per active plan. */
export const MAINTENANCE_MAX_PER_PLAN = 4

/** Working-tree directories a maintenance dispatch may never touch. */
const MAINTENANCE_FORBIDDEN_DIRS = ["src/", "tests/", "bin/", "scripts/"]

/** Exact config/schema/example files a maintenance dispatch may never touch. */
const MAINTENANCE_FORBIDDEN_FILES = [
  "examples/turnstile.example.json",
  "schemas/turnstile.schema.json",
  "opencode.json",
]

/**
 * True when a repo file touched by a maintenance diff is one whose prose
 * examples are marker-validated by `scripts/check-markers.mjs`
 * (docs/usage/markers.md, agents/*.md). Such a file qualifies only when the
 * marker guard passes; a guarded `src/` file never reaches this check: it is
 * already disqualified by the forbidden-dir rule.
 * @param file The repo-relative path from the working-tree diff.
 * @returns True when the marker guard is required for eligibility.
 */
export function maintenanceMarkerSensitive(file: string): boolean {
  const p = file.replaceAll("\\", "/")
  return p === "docs/usage/markers.md" || p.startsWith("agents/")
}

/**
 * Declares whether a dispatch prompt is maintenance-scoped for a plan: the
 * prompt names the active plan file (its scope) and carries the literal word
 * "maintenance" (its declaration). Both parts are structural; a prompt that
 * names the plan without the declaration, or declares maintenance with no
 * plan in scope, is ordinary work (fail closed).
 * @param prompt The dispatch prompt text.
 * @param plan The session's bound active plan name ("" when none).
 * @param candidates The plan names the prompt mentions (`promptPlanNames`).
 * @returns True when the prompt declares maintenance for the plan.
 */
export function maintenanceDeclared(prompt: string, plan: string, candidates: string[]): boolean {
  return plan !== "" && candidates.includes(plan) && /\bmaintenance\b/i.test(prompt)
}

/**
 * Eligibility of one working-tree file for a maintenance dispatch. Allowed
 * surfaces: docs (`docs/*.md`), `CONTRIBUTING.md`, and `agents/*.md` prose;
 * README.md is not a maintenance surface (it no longer carries marker
 * examples). The marker-validated ones (docs/usage/markers.md, agents/*.md)
 * qualify only when the marker guard passes. Anything else (the
 * src/tests/bin/scripts trees, the exact config/schema/example files, or any
 * unrecognized path: disqualifies (fail closed). Plans live in the turnstile
 * database, not in the tree, so no plan surface exists here.
 * @param file The repo-relative path from the working-tree diff.
 * @param markerGuard True when `scripts/check-markers.mjs` passed.
 * @returns True when the file is an allowed maintenance surface.
 */
export function maintenanceFileEligible(file: string, markerGuard: boolean): boolean {
  const p = file.replaceAll("\\", "/")
  if (MAINTENANCE_FORBIDDEN_DIRS.some((d) => p.startsWith(d))) return false
  if (MAINTENANCE_FORBIDDEN_FILES.includes(p)) return false
  if (p === "CONTRIBUTING.md") return true
  if (p.startsWith("docs/")) {
    return p.endsWith(".md") && (!maintenanceMarkerSensitive(p) || markerGuard)
  }
  if (maintenanceMarkerSensitive(p)) return markerGuard
  return false
}

/**
 * Whole-diff eligibility for a maintenance dispatch: a null file list (git
 * unavailable or a failed probe) is ineligible; otherwise every touched file
 * must be an allowed surface.
 * @param files The repo-relative changed paths, or null on probe failure.
 * @param markerGuard True when `scripts/check-markers.mjs` passed.
 * @returns True when the whole diff is maintenance-eligible.
 */
export function maintenanceDiffEligible(files: string[] | null, markerGuard: boolean): boolean {
  return files !== null && files.every((f) => maintenanceFileEligible(f, markerGuard))
}
