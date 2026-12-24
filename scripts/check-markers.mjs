// CI guard: the marker examples in docs/usage/markers.md, the templates
// in agents/*.md and src/policy/policy.ts, and the evidence emitter's MARKER_OK copy
// must be accepted by the parser regexes in src/markers/markers.ts. The Claude Code
// plugin manifest version must match the package version. Exits non-zero on drift.
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
// The marker regex literals live in src/markers/markers.ts (the marker boundary);
// opencode/turnstile.ts stays in the list defensively so an older single-file
// layout (regexes declared in the entry point) would still guard.
const ts = ["opencode/turnstile.ts", "src/markers/markers.ts"]
  .map((f) => readFileSync(join(root, f), "utf8"))
  .join("\n")
// The canonical marker-example card: the only doc surface whose fenced
// blocks carry concrete (non-<n>) marker examples.
const markersCard = readFileSync(join(root, "docs", "usage", "markers.md"), "utf8")
// The standalone evidence emitter carries its own copy of the canonical marker
// pair so it can degrade a journaled marker to null without importing TS
// source; guard that copy against the same concrete card examples below.
const evidence = readFileSync(join(root, "scripts", "evidence.mjs"), "utf8")

function extractRegex(name) {
  const m = ts.match(new RegExp(`const ${name} = /(.+)/([a-z]*)`))
  if (!m)
    throw new Error(`could not find ${name} in opencode/turnstile.ts or src/markers/markers.ts`)
  // strip the g flag: RegExp.test is stateful with /g (lastIndex advances)
  return new RegExp(m[1], m[2].replace(/g/g, ""))
}

const gateRe = extractRegex("GATE_RE")
const verdictRe = extractRegex("VERDICT_RE")
const questionRe = extractRegex("QUESTION_RE")

// MARKER_OK is declared across two lines (`const MARKER_OK =` then the literal),
// so the extraction tolerates the newline between the `=` and the `/`.
const markerOkMatch = evidence.match(/const MARKER_OK\s*=\s*\/(.+)\/([a-z]*)/)
if (!markerOkMatch) throw new Error("could not find MARKER_OK in scripts/evidence.mjs")
const markerOkRe = new RegExp(markerOkMatch[1], markerOkMatch[2].replace(/g/g, ""))

// Every fenced ```-block line that looks like a marker must match a regex.
// docs/usage/markers.md is the doc page readers copy marker examples from,
// so its concrete examples are guarded against the same drift.
const lines = [markersCard].flatMap((doc) =>
  [...doc.matchAll(/```[a-z]*\n([\s\S]*?)```/g)]
    .flatMap((m) => m[1].split("\n"))
    .filter((l) => /^(GATE|VERDICT|QUESTION): /.test(l.trim()) && !/[<>]/.test(l)),
)

if (lines.length === 0) {
  console.error("check-markers: no concrete marker examples found in docs/usage/markers.md")
  process.exit(1)
}

let failed = 0

// Broadening guard: the acceptance checks only prove the examples parse, so a
// loosened regex (an extra kind alternative, a \d+ widened to \w+) would still
// pass them all. Assert the extracted sources keep the canonical marker shape
// — anchor, literal token, two-way kind alternation, fixed numeric fields in
// order — by comparing the de-decorated core against the canonical core.
const LEADING_DECORATION = "^[`>#*\\s]*"
const CANONICAL_GATE_CORE = "GATE: (?:PASS|FAIL) tests=\\d+ passed=\\d+ failed=\\d+"
const CANONICAL_VERDICT_CORE = "VERDICT: (?:APPROVE|BLOCK) crit=\\d+ high=\\d+ med=\\d+ low=\\d+"
const CANONICAL_QUESTION_CORE = "QUESTION: .+"
// Flag set after extractRegex strips `g`: multiline is load-bearing (`^`
// must match each line), and any added flag (`i`, `s`, `u`, `y`, `d`) would
// silently broaden or change match semantics without touching the source.
const CANONICAL_FLAGS = "m"

// Strips the ^ anchor and the leading markdown decoration class, then renders
// the kind alternation group non-capturing so a cosmetic (PASS|FAIL) vs
// (?:PASS|FAIL) rewrite is not reported as drift.
function markerCore(source) {
  const core = source.startsWith(LEADING_DECORATION)
    ? source.slice(LEADING_DECORATION.length)
    : source
  return core.replace(/\(([A-Z]+(?:\|[A-Z]+)+)\)/g, "(?:$1)")
}

for (const [re, name, canonical] of [
  [gateRe, "GATE_RE", CANONICAL_GATE_CORE],
  [verdictRe, "VERDICT_RE", CANONICAL_VERDICT_CORE],
  [questionRe, "QUESTION_RE", CANONICAL_QUESTION_CORE],
]) {
  if (markerCore(re.source) !== canonical) {
    console.error(
      `check-markers: ${name} source drifted from the canonical marker shape: ${re.source}`,
    )
    failed++
  }
  if (re.flags !== CANONICAL_FLAGS) {
    console.error(
      `check-markers: ${name} flags drifted from the canonical marker shape: /${re.source}/${re.flags}`,
    )
    failed++
  }
}

for (const line of lines) {
  const isQuestion = line.startsWith("QUESTION")
  const ok = isQuestion ? questionRe.test(line) : gateRe.test(line) || verdictRe.test(line)
  if (!ok) {
    console.error(`check-markers: doc marker not accepted by parser: ${line}`)
    failed++
  }
  // The evidence emitter's MARKER_OK copy must accept the same concrete
  // examples the parser does, so a drift in that second copy fails the guard.
  // It is a GATE/VERDICT check: question lines are skipped (no counted
  // fields, so MARKER_OK does not speak for them).
  if (!isQuestion && !markerOkRe.test(line)) {
    console.error(`check-markers: doc marker not accepted by evidence MARKER_OK: ${line}`)
    failed++
  }
}

// Agent templates: the backticked GATE:/VERDICT:/QUESTION: examples in
// agents/*.md are the prompt-side half of the marker contract.
// Templates spell the numeric fields <n>; they must parse once the
// placeholder stands in for digits. QUESTION templates carry free text and
// are validated against questionRe only. The Claude Code plugin consumes the
// same physical files through the claude-code/agents → ../agents symlink, so
// validating agents/ covers both harnesses.
const agentTemplateDirs = [[join(root, "agents"), "agents"]]
let agentTemplates = 0
for (const [dir] of agentTemplateDirs) {
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".md"))) {
    const text = readFileSync(join(dir, f), "utf8")
    for (const m of text.matchAll(/`((?:GATE|VERDICT|QUESTION): [^\n`]*)`/g)) {
      const line = m[1].replaceAll("<n>", "1")
      const re = line.startsWith("GATE")
        ? gateRe
        : line.startsWith("VERDICT")
          ? verdictRe
          : questionRe
      agentTemplates++
      if (!re.test(line)) {
        console.error(`check-markers: agent marker template not accepted by parser: ${f}: ${line}`)
        failed++
      }
    }
  }
}
if (agentTemplates === 0) {
  console.error("check-markers: no marker templates found in agents/")
  failed++
}

// Plugin policy: the backticked GATE:/VERDICT: examples in src/policy/policy.ts are
// the orchestrator-side half of the marker contract — the runtime policy
// injected into the parent session. Same extraction rule as the agent
// templates: they spell <n> and must parse once the placeholder stands in
// for digits. (The template source that once lived here for this contract is
// gone; src/policy/policy.ts is its successor, so its examples are validated too.)
const policyFile = join(root, "src", "policy", "policy.ts")
let policyTemplates = 0
for (const m of readFileSync(policyFile, "utf8").matchAll(
  /`((?:GATE|VERDICT|QUESTION): [^\n`]*)`/g,
)) {
  const line = m[1].replaceAll("<n>", "1")
  const re = line.startsWith("GATE") ? gateRe : line.startsWith("VERDICT") ? verdictRe : questionRe
  policyTemplates++
  if (!re.test(line)) {
    console.error(`check-markers: policy marker template not accepted by parser: ${line}`)
    failed++
  }
}
if (policyTemplates === 0) {
  console.error("check-markers: no marker templates found in src/policy/policy.ts")
  failed++
}

// Inverse check: the regexes must also reject malformed markers.
for (const [re, bad] of [
  [gateRe, "GATE: PASS tests=12"],
  [gateRe, "GATE: OK tests=1 passed=1 failed=0"],
  [verdictRe, "VERDICT: APPROVE crit=1"],
  [verdictRe, "VERDICT: MAYBE crit=0 high=0 med=0 low=0"],
  [questionRe, "QUESTION:"],
  [questionRe, "QUESTION: "],
]) {
  if (re.test(bad)) {
    console.error(`check-markers: parser accepted malformed marker: ${bad}`)
    failed++
  }
}

// Trailing-junk probes: the canonical core must not extend past its last
// numeric field. The sources carry no end anchor (the parser extracts the
// matched span, so trailing prose is harmless), so the probe end-anchors the
// same source: a regex that swallows appended fields fails here.
for (const [re, bad] of [
  [gateRe, "GATE: PASS tests=1 passed=1 failed=0 extra=1"],
  [verdictRe, "VERDICT: APPROVE crit=0 high=0 med=0 low=0 extra=9"],
]) {
  if (new RegExp(re.source + "$").test(bad)) {
    console.error(`check-markers: parser accepted trailing junk in marker: ${bad}`)
    failed++
  }
}

// The Claude Code plugin manifest carries a literal version (Claude Code reads
// it statically, so it cannot be derived at load time); guard it against the
// package version so a release bump cannot leave the plugin display stale.
const pkgVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version
const pluginVersion = JSON.parse(
  readFileSync(join(root, "claude-code", ".claude-plugin", "plugin.json"), "utf8"),
).version
if (pluginVersion !== pkgVersion) {
  console.error(
    `check-markers: plugin manifest version ${pluginVersion} != package version ${pkgVersion} (claude-code/.claude-plugin/plugin.json)`,
  )
  failed++
}

if (failed) {
  console.error(`check-markers: ${failed} drift finding(s)`)
  process.exit(1)
}
console.log(
  `check-markers: OK (${lines.length} markers-card examples verified against parser + evidence MARKER_OK, ${agentTemplates} agent + ${policyTemplates} policy templates verified against parser; parser regex sources match canonical shape; plugin manifest version ${pluginVersion} matches package)`,
)
