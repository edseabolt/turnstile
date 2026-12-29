/**
 * @fileoverview The project scope identity: the single source for the
 * canonicalized sha256 prefix every project-keyed surface (the durable
 * approval store, the plan store, the CLI plan search) scopes its rows
 * under. Plain JavaScript, not TypeScript, so both the plugin runtime
 * (which runs the real source through type stripping) and the plain-node
 * scripts import the same function: there is no scripts-side mirror to
 * keep in sync.
 */

import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"

/**
 * The project scope of a directory: a stable short hash of the resolved
 * project directory. A byte-identical plan approved in one project must not
 * exempt a same-named, same-content plan in another (the records live in
 * the shared journal database, outside any single checkout). The path is
 * canonicalized through symlinks (macOS /var → /private/var,
 * host-provided session dirs): the file-based plan scan resolved paths
 * implicitly, so the scope key must too, or the same project keys two
 * scopes. A path that does not exist on disk (a probe against an absent
 * dir) keeps the lexical resolve.
 * @param {string} projectDir The project directory to scope under.
 * @returns {string} The 16-hex-char scope token.
 */
export function projectScope(projectDir) {
  let dir = path.resolve(projectDir)
  try {
    dir = fs.realpathSync(dir)
  } catch {
    // keep the resolved path
  }
  return createHash("sha256").update(dir).digest("hex").slice(0, 16)
}

/**
 * The project scope as it was computed before the path canonicalized
 * through symlinks: the sha256 prefix of the lexical resolve alone. Rows
 * written before the canonicalization (sidecar-migrated approvals, rows a
 * pre-6 schema stamp holds) sit under this token; the approval read paths
 * probe it as a fallback so those records still bind.
 * @param {string} projectDir The project directory to scope under.
 * @returns {string} The 16-hex-char legacy scope token.
 */
export function legacyProjectScope(projectDir) {
  return createHash("sha256").update(path.resolve(projectDir)).digest("hex").slice(0, 16)
}

/**
 * The scope tokens a read over one project directory must cover: the
 * canonical token first, then the legacy token when the realpath differs
 * (deduped to the canonical token alone when it does not).
 * @param {string} projectDir The project directory to scope under.
 * @returns {string[]} The tokens, canonical first, no duplicates.
 */
export function projectScopes(projectDir) {
  const canonical = projectScope(projectDir)
  const legacy = legacyProjectScope(projectDir)
  return legacy === canonical ? [canonical] : [canonical, legacy]
}
