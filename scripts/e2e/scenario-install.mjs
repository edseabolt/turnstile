/**
 * Install-verification scenario: inside the container, `git clone` the
 * mounted branch under test to a clean directory, `npm ci`, `npm run init`,
 * then `npm run ci:installed` (the install-drift check). All steps run in
 * one container invocation because the install links targets into the
 * scratch `$HOME` relative to the clone, and container filesystems do not
 * persist across `docker run` invocations.
 *
 * Differential driver pattern: exports `scenario(ctx)` returning
 * `{ok, cells}` on success or `{ok:false, code, message}` on failure.
 */

import { REPO_ROOT, runInContainer } from "./lib.mjs"

const CLONE = "/tmp/clone"

/**
 * Builds the single in-container command: clone, install dependencies,
 * link the install, then run the install-drift check.
 * @returns {string} The `bash -c` script.
 */
function installScript() {
  return [
    "set -e",
    `git -c safe.directory=/work/src clone /work/src ${CLONE}`,
    `cd ${CLONE}`,
    "npm ci --no-audit --no-fund",
    "npm run init",
    "npm run ci:installed",
  ].join("\n")
}

/**
 * Decides whether the combined output carries the install-check evidence:
 * the resolved install mode line and at least one loadable-entry check.
 * @param {string} text The combined container output.
 * @returns {boolean} Whether both markers are present.
 */
function hasInstallCheckOutput(text) {
  return text.includes("install: mode=") && text.includes("check: loadable")
}

/**
 * Runs the install-verification scenario in the e2e image.
 * @param {{image: string}} ctx The run context (image tag from the runner).
 * @returns {Promise<{ok: boolean, cells?: object, code?: string, message?: string}>}
 *   The scenario outcome.
 */
export async function scenario(ctx) {
  const r = runInContainer(ctx.image, ["bash", "-c", installScript()], { src: REPO_ROOT })
  if (!r.ok) return { ok: false, code: "E_INSTALL_FAILED", message: `exit ${r.code}\n${r.text}` }
  if (!hasInstallCheckOutput(r.text))
    return {
      ok: false,
      code: "E_CHECK_OUTPUT_MISSING",
      message: `install-check markers absent\n${r.text}`,
    }
  return { ok: true, cells: { cloned: 1, installed: 1, checked: 1 } }
}
