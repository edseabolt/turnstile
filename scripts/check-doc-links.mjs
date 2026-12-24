// CI guard: every relative markdown link and #anchor in README.md,
// CONTRIBUTING.md, AGENTS.md, and docs/** must resolve against the repo tree
// and, for .md targets, against a real heading in the target file. External
// links (http/https/mailto) and absolute paths are out of scope. Two accepted
// scope exclusions: reference-style links (`[text]: url` definitions) are
// unchecked, and duplicate-heading `-N` anchor suffixes are not resolved (a
// link to the second of two same-named headings reports a false break). Exits
// 1 on the first broken link or anchor, printing file:line and the broken
// target.
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const TOP_LEVEL_DOCS = ["README.md", "CONTRIBUTING.md", "AGENTS.md"]
const DOCS_DIR = "docs"

// Links verified so far, for the OK summary line.
let checked = 0

/**
 * Lists the markdown files the checker validates: the three top-level docs
 * plus every .md file under docs/, in a stable sorted order.
 *
 * @returns {string[]} Absolute file paths to scan.
 */
function docFiles() {
  const top = TOP_LEVEL_DOCS.map((f) => join(root, f)).filter((f) => existsSync(f))
  return top.concat(walkMarkdown(join(root, DOCS_DIR)))
}

/**
 * Recursively lists the .md files under dir, sorted so the scan order (and
 * therefore the first reported finding) is deterministic.
 *
 * @param {string} dir Directory to walk.
 * @returns {string[]} Absolute .md file paths under dir.
 */
function walkMarkdown(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) return walkMarkdown(path)
      return entry.name.endsWith(".md") ? [path] : []
    })
    .sort()
}

/**
 * True for targets the checker resolves: relative paths (including bare
 * same-page anchors) and repo-relative files. Skips URL schemes
 * (http/https/mailto), site-absolute paths, and angle-wrapped autolinks.
 *
 * @param {string} target The raw link target inside parentheses.
 * @returns {boolean} Whether the target is in the checker's scope.
 */
function isCheckable(target) {
  return target.length > 0 && !/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith("/")
}

/**
 * Yields every inline link or image target outside fenced code blocks, with
 * its 1-based line number. Nested brackets in link text are not supported;
 * the docs use plain link text.
 *
 * @param {string} text The markdown source to scan.
 * @yields {{ line: number, target: string }} One entry per inline link.
 */
function* linksIn(text) {
  let fenced = false
  for (const [i, line] of text.split("\n").entries()) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    if (fenced) continue
    for (const m of line.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      yield { line: i + 1, target: m[1] }
    }
  }
}

/**
 * Yields the GitHub-style anchor slugs of every ATX heading outside fenced
 * code blocks; these are the anchors a #fragment link can legitimately hit.
 *
 * @param {string} text The markdown source to scan.
 * @yields {string} One slug per heading.
 */
function* headingSlugsIn(text) {
  let fenced = false
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    if (fenced) continue
    const m = /^#{1,6}\s+(.*)$/.exec(line)
    if (m) yield githubSlug(m[1])
  }
}

/**
 * Renders heading text the way GitHub renders its anchor id: lowercased,
 * punctuation stripped (word characters, spaces, hyphens, underscores kept),
 * and whitespace runs collapsed to single hyphens.
 *
 * @param {string} heading The heading text after the # marker.
 * @returns {string} The anchor slug GitHub would generate.
 */
function githubSlug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s+/g, "-")
}

/**
 * Splits a decoded target into its path part ("" for a same-page anchor) and
 * its #anchor fragment. Returns null when the target carries malformed
 * percent-encoding and cannot be decoded; the caller reports that as a
 * broken link instead of crashing.
 *
 * @param {string} target The raw link target inside parentheses.
 * @returns {[string, string] | null} The path part and the anchor fragment,
 *   or null on a decoding failure.
 */
function splitTarget(target) {
  let decoded
  try {
    decoded = decodeURIComponent(target)
  } catch {
    return null
  }
  const hash = decoded.indexOf("#")
  if (hash === -1) return [decoded, ""]
  return [decoded.slice(0, hash), decoded.slice(hash + 1)]
}

/**
 * Checks every inline link in one markdown file against the repo tree and
 * the target files' headings.
 *
 * @param {string} file Absolute path of the file to check.
 */
function checkFile(file) {
  const text = readFileSync(file, "utf8")
  const ownSlugs = new Set(headingSlugsIn(text))
  for (const { line, target } of linksIn(text)) {
    if (isCheckable(target)) checkLink(file, line, target, ownSlugs)
  }
}

/**
 * Resolves one link target and exits 1 when the target file or the anchor
 * heading is missing. Anchors in non-markdown targets (images, archives)
 * are not validated: there is no heading model for them.
 *
 * @param {string} file Absolute path of the file containing the link.
 * @param {number} line 1-based line number of the link.
 * @param {string} target The raw link target inside parentheses.
 * @param {Set<string>} ownSlugs Heading slugs of the containing file, for
 *   same-page anchors.
 */
function checkLink(file, line, target, ownSlugs) {
  const split = splitTarget(target)
  if (split === null) fail(file, line, target, "malformed percent-encoding")
  const [pathPart, anchor] = split
  const targetFile = pathPart === "" ? file : resolve(dirname(file), pathPart)
  if (!existsSync(targetFile)) fail(file, line, target, "target file not found")
  checked++
  if (anchor === "" || !targetFile.endsWith(".md")) return
  const slugs =
    targetFile === file ? ownSlugs : new Set(headingSlugsIn(readFileSync(targetFile, "utf8")))
  if (!slugs.has(githubSlug(anchor))) fail(file, line, target, "anchor not found in target")
}

/**
 * Prints the broken link with its file:line and exits 1: the checker stops
 * at the first finding so the fix lands before the next one is reported.
 *
 * @param {string} file Absolute path of the file containing the link.
 * @param {number} line 1-based line number of the link.
 * @param {string} target The raw link target inside parentheses.
 * @param {string} reason Why the target is broken.
 */
function fail(file, line, target, reason) {
  console.error(
    `check-doc-links: ${relative(root, file)}:${line}: broken link "${target}" (${reason})`,
  )
  process.exit(1)
}

// Entry point: scan every doc file, then report the OK summary.
const files = docFiles()
for (const file of files) checkFile(file)
console.log(`check-doc-links: OK (${files.length} files, ${checked} relative links verified)`)
