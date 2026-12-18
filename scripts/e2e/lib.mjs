/**
 * Shared helpers for the sandboxed e2e suite: pinned-version resolution,
 * scratch-HOME and fake-project scaffolding, container invocation, and the
 * summary-marker format. The suite asserts enforcement machinery only (gate
 * blocks, journal rows, verdict capture, replay), never model content.
 *
 * Conventions mirror `scripts/probe/run.mjs`: skip-when-unavailable reports
 * `E2E: SKIPPED reason=…` and exits 0; the summary line names the resolved
 * CLI version pair so a version override is never silent.
 */

import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"

export const E2E_DIR = path.dirname(fileURLToPath(import.meta.url))
export const CONTAINER_DIR = path.join(E2E_DIR, "container")
export const REPO_ROOT = path.resolve(E2E_DIR, "..", "..")

/**
 * Reads the pinned CLI versions (the single pinned-version source, shared
 * with the Dockerfile build args). Defaults, not constants: per-run
 * overrides bypass them.
 * @returns {{claude: string, opencode: string}} The pinned versions.
 */
export function loadVersions() {
  return JSON.parse(fs.readFileSync(path.join(CONTAINER_DIR, "versions.json"), "utf8"))
}

/**
 * Resolves the CLI version pair for a run: flag over environment over the
 * pinned versions.
 * @param {{claudeVersion?: string, opencodeVersion?: string}} [opts] Flag
 *   values (already trimmed of `undefined`).
 * @returns {{claude: string, opencode: string}} The resolved pair.
 */
export function resolveVersions(opts = {}) {
  const pinned = loadVersions()
  return {
    claude: opts.claudeVersion ?? process.env.E2E_CLAUDE_VERSION ?? pinned.claude,
    opencode: opts.opencodeVersion ?? process.env.E2E_OPENCODE_VERSION ?? pinned.opencode,
  }
}

/**
 * The default real-tier model names, matching the oMLX deployment the live
 * runs in issue #479 used. Defaults, not constants: the env forms override
 * them per run.
 */
export const DEFAULT_REAL_MODEL_NAME = "GLM-5.3-Flash-oQ6-mtp"
export const DEFAULT_REAL_OPENCODE_MODEL = "oQ/GLM-5.3-Flash-oQ6-mtp"
export const DEFAULT_REAL_SMALL_MODEL_NAME = "Qwen3.8-Flash-Next-oQ4-mtp"

/**
 * Resolves the real tier's model target from the environment: the live
 * endpoint (`E2E_MODEL_ENDPOINT`, as supplied by the release job's repo
 * secret) plus the optional key and model names. `null` when no endpoint is
 * named, which is the real tier's skip condition.
 * @returns {{endpoint: string, apiKey: string, name: string,
 *   opencodeModel: string, smallName: string} | null} The model target, or
 *   null when `E2E_MODEL_ENDPOINT` is unset.
 */
export function resolveModelTarget() {
  const endpoint = process.env.E2E_MODEL_ENDPOINT
  if (!endpoint) return null
  return {
    endpoint,
    apiKey: process.env.E2E_MODEL_API_KEY ?? "",
    name: process.env.E2E_MODEL_NAME ?? DEFAULT_REAL_MODEL_NAME,
    opencodeModel: process.env.E2E_OPENCODE_MODEL ?? DEFAULT_REAL_OPENCODE_MODEL,
    smallName: process.env.E2E_MODEL_SMALL_NAME ?? DEFAULT_REAL_SMALL_MODEL_NAME,
  }
}

/**
 * Derives the pinned Claude Code minor line from the pinned version (the
 * same minor-line rule the probe suite pins its payload shapes on).
 * @param {string} claudeVersion A `x.y.z` version.
 * @returns {string} The `x.y` minor line, or "" when unparseable.
 */
export function pinnedClaudeLine(claudeVersion) {
  const parts = claudeVersion.split(".")
  return parts.length >= 2 ? `${parts[0]}.${parts[1]}` : ""
}

/**
 * Decides whether a resolved Claude Code version sits off the pinned minor
 * line. Off-line runs trade payload-shape fidelity for reproducibility, so
 * shape-specific assertions are dropped while enforcement assertions stay.
 * @param {string} claudeVersion The resolved Claude Code version.
 * @returns {boolean} Whether the run is tagged `shapes=off`.
 */
export function shapesOffFor(claudeVersion) {
  const line = pinnedClaudeLine(loadVersions().claude)
  return !claudeVersion.startsWith(`${line}.`)
}

/**
 * Derives the image tag for a resolved version pair, so pinned and override
 * images cache side by side.
 * @param {{claude: string, opencode: string}} versions The resolved pair.
 * @returns {string} The image tag.
 */
export function imageTagFor(versions) {
  return `turnstile-e2e:claude-${versions.claude}-opencode-${versions.opencode}`
}

/**
 * Detects a usable container runtime (Docker; OrbStack is Docker-API
 * compatible) by asking the daemon its version.
 * @param {typeof spawnSync} [spawn] Injected for tests.
 * @returns {boolean} Whether the runtime answers.
 */
export function containerRuntime(spawn = spawnSync) {
  const res = spawn("docker", ["version", "--format", "{{.Server.Version}}"], {
    encoding: "utf8",
  })
  return res.status === 0
}

/**
 * Builds (or reuses from cache) the e2e image for a version pair.
 * @param {{claude: string, opencode: string}} versions The resolved pair.
 * @param {typeof spawnSync} [spawn] Injected for tests.
 * @returns {{ok: boolean, text: string}} Build outcome with combined output.
 */
export function buildImage(versions, spawn = spawnSync) {
  const res = spawn(
    "docker",
    [
      "build",
      "--build-arg",
      `CLAUDE_VERSION=${versions.claude}`,
      "--build-arg",
      `OPENCODE_VERSION=${versions.opencode}`,
      "-t",
      imageTagFor(versions),
      CONTAINER_DIR,
    ],
    { encoding: "utf8" },
  )
  return { ok: res.status === 0, text: `${res.stdout ?? ""}${res.stderr ?? ""}` }
}

/**
 * Creates a scratch `$HOME` with the directories both harnesses resolve
 * from `$HOME` (opencode honors `$HOME`, not `XDG_CONFIG_HOME`), so all
 * config and journal evidence stays hermetic.
 * @param {string} root The run's scratch root.
 * @returns {{home: string, configDir: string, metricsDir: string}} The
 *   scratch HOME and the config/metrics directories inside it.
 */
export function makeScratchHome(root) {
  const home = path.join(root, "home")
  const configDir = path.join(home, ".config", "opencode")
  const metricsDir = path.join(home, ".local", "share", "opencode", "metrics")
  for (const dir of [configDir, metricsDir]) fs.mkdirSync(dir, { recursive: true })
  return { home, configDir, metricsDir }
}

/** The CC agent stub body: name, description, no tools, one-line charter. */
function agentStub(name, description, charter) {
  return `---\nname: ${name}\ndescription: ${description}\ntools: []\n---\n${charter}\n`
}

/**
 * Links the plugin surfaces of the mounted branch under test into the
 * scratch HOME (opencode plugin + pipeline agents) and the fake project
 * (the CC plugin directory, so `$CLAUDE_PROJECT_DIR` resolves the hook).
 * @param {{home: string, configDir: string}} scratch The scratch HOME.
 * @param {string} project The fake project directory.
 */
function linkPlugin(scratch, project) {
  fs.symlinkSync(
    path.join(REPO_ROOT, "opencode", "turnstile.ts"),
    path.join(scratch.configDir, "plugin", "turnstile.ts"),
  )
  for (const name of fs.readdirSync(path.join(REPO_ROOT, "agents"))) {
    fs.symlinkSync(
      path.join(REPO_ROOT, "agents", name),
      path.join(scratch.configDir, "agents", name),
    )
  }
  fs.symlinkSync(path.join(REPO_ROOT, "claude-code"), path.join(project, "claude-code"))
}

/** The decomposed plan bodies the scenarios seed into the journal's plan
 *  store: the plan the gate enforces on and a second decomposed but
 *  unapproved plan (the mechanical-block target). */
export const E2E_PLANS = {
  "plan-a.md": "# Demo plan\n\n## Decomposition\n\n- chunk-1: say hello\n",
  "plan-b.md": "# Unapproved plan\n\n## Decomposition\n\n- chunk-1: add a shout function\n",
}

/**
 * Seeds draft plan rows into the scratch HOME's journal database inside the
 * container: one container exec running the repo's own plan-store API over
 * the mounted source tree, so the rows carry the same harness, scope key,
 * and row shape a live session writes. The project mount is `/work/project`
 * (the container cwd), so the scope key matches what the gates compute.
 * @param {string} image The image tag.
 * @param {string} home The scratch HOME mounted at `/home/e2e`.
 * @param {Record<string, string>} plans The plan name → body pairs to seed.
 * @param {string} [harness] The journal family to seed under (default
 *   `claude-code`; the OC scenario passes `opencode`).
 * @param {typeof spawnSync} [spawn] Injected for tests.
 * @returns {{ok: boolean, code: number, text: string}} The exec outcome.
 */
export function seedPlansInContainer(
  image,
  home,
  plans,
  harness = "claude-code",
  spawn = spawnSync,
) {
  const script =
    `const { openDatabase, closeDatabase } = await import("/work/src/src/journal/db.ts");` +
    `const { recordDraftPlan } = await import("/work/src/src/gates/plans-store.ts");` +
    `const db = openDatabase("/home/e2e/.turnstile/turnstile.db");` +
    `const port = { harness: ${JSON.stringify(harness)}, store: db.store, journal: () => {} };` +
    `for (const [name, body] of Object.entries(${JSON.stringify(plans)})) ` +
    `recordDraftPlan(port, "/work/project", name, body);` +
    `closeDatabase(db);`
  return runInContainer(
    image,
    ["node", "--experimental-strip-types", "-e", script],
    {
      home,
      src: REPO_ROOT,
    },
    spawn,
  )
}

/**
 * Deletes one plan's draft rows from the scratch HOME's journal database
 * inside the container (the DB analogue of removing a plan file): one
 * container exec deleting every row named `name` under the project scope.
 * @param {string} image The image tag.
 * @param {string} home The scratch HOME mounted at `/home/e2e`.
 * @param {string} name The plan name whose rows are removed.
 * @param {string} [harness] The journal family to delete under.
 * @param {typeof spawnSync} [spawn] Injected for tests.
 * @returns {{ok: boolean, code: number, text: string}} The exec outcome.
 */
export function removePlanInContainer(
  image,
  home,
  name,
  harness = "claude-code",
  spawn = spawnSync,
) {
  const script =
    `const { openDatabase, closeDatabase } = await import("/work/src/src/journal/db.ts");` +
    `const { createHash } = await import("node:crypto");` +
    `const db = openDatabase("/home/e2e/.turnstile/turnstile.db");` +
    `const scope = createHash("sha256").update("/work/project").digest("hex").slice(0, 16);` +
    `for (const row of db.store.approvalsForProject(${JSON.stringify(harness)}, scope)) ` +
    `if (row.name === ${JSON.stringify(name)}) ` +
    `db.store.deleteApproval(${JSON.stringify(harness)}, scope, row.key);` +
    `closeDatabase(db);`
  return runInContainer(
    image,
    ["node", "--experimental-strip-types", "-e", script],
    {
      home,
      src: REPO_ROOT,
    },
    spawn,
  )
}

/**
 * Writes the CC agent stubs (executor, plan-reviewer) the CC scenario's
 * dispatches resolve.
 * @param {string} agentsDir The project's `.claude/agents` directory.
 */
function writeAgentStubs(agentsDir) {
  fs.writeFileSync(
    path.join(agentsDir, "executor.md"),
    agentStub(
      "executor",
      "Implements an approved plan chunk. Use proactively for implementation tasks.",
      "You are the executor. Implement exactly what the dispatch prompt asks and reply with a short summary.",
    ),
  )
  fs.writeFileSync(
    path.join(agentsDir, "plan-reviewer.md"),
    agentStub(
      "plan-reviewer",
      "Reviews a plan for soundness and replies with a verdict marker.",
      "You are the plan reviewer. Review the plan named in the dispatch prompt and reply with a verdict.",
    ),
  )
}

/**
 * Scaffolds the fake git project the scenarios run against: an initial
 * commit, a decomposed plan the gate enforces on, a second decomposed but
 * unapproved plan (the mechanical-block target), and the CC agent stubs.
 * @param {string} root The run's scratch root.
 * @param {{home: string, configDir: string}} [scratch] The scratch HOME to
 *   link the plugin surfaces into (defaults to `makeScratchHome(root)`).
 * @returns {{project: string}} The fake project directory.
 */
export function makeFakeProject(root, scratch = makeScratchHome(root)) {
  const project = path.join(root, "proj")
  fs.mkdirSync(path.join(project, ".claude", "agents"), { recursive: true })
  fs.mkdirSync(path.join(scratch.configDir, "plugin"), { recursive: true })
  fs.mkdirSync(path.join(scratch.configDir, "agents"), { recursive: true })
  fs.writeFileSync(path.join(project, "README.md"), "# e2e fake project\n")
  writeAgentStubs(path.join(project, ".claude", "agents"))
  linkPlugin(scratch, project)
  const git = (args) => spawnSync("git", args, { cwd: project, encoding: "utf8" })
  git(["init", "-q"])
  git(["add", "-A"])
  git(["-c", "user.email=e2e@example.com", "-c", "user.name=e2e", "commit", "-qm", "init"])
  return { project }
}

/**
 * Runs a command inside the e2e image with the scratch HOME, the fake
 * project, and the branch under test mounted; `HOME` inside points at the
 * mounted scratch HOME so all evidence stays hermetic.
 * @param {string} image The image tag.
 * @param {string[]} cmd The command and arguments.
 * @param {{home?: string, project?: string, src?: string, env?: Record<string, string>, extraArgs?: string[], extraMounts?: Array<[string, string]>}} [opts]
 *   Mounts: scratch HOME, project working dir, and the read-only source
 *   tree; plus container environment variables, extra `docker run`
 *   arguments, and extra bind mounts as `[hostPath, containerPath]` pairs
 *   (the scenarios mount the stub model server this way).
 * @param {typeof spawnSync} [spawn] Injected for tests.
 * @returns {{ok: boolean, code: number, text: string}} Outcome with combined
 *   output.
 */
export function runInContainer(image, cmd, opts = {}, spawn = spawnSync) {
  const args = ["run", "--rm"]
  // Mount paths carry no shell quoting on purpose: `spawnSync` passes each
  // argv element to docker verbatim, so a path with spaces already survives
  // (verified: `-v /a b/c:/x` mounts, `-v "/a b/c:/x"` fails the daemon's
  // volume-name validation). Adding quote characters would corrupt the path.
  if (opts.home) args.push("-v", `${opts.home}:/home/e2e`, "-e", "HOME=/home/e2e")
  if (opts.project) args.push("-v", `${opts.project}:/work/project`, "-w", "/work/project")
  if (opts.src) args.push("-v", `${opts.src}:/work/src:ro`)
  // The fake project links plugin surfaces by their absolute host paths (the
  // repo's `claude-code/` directory), so the repo is also mounted at its real
  // host path read-only and those symlinks resolve inside the container.
  if (opts.src) args.push("-v", `${opts.src}:${opts.src}:ro`)
  for (const [hostPath, containerPath] of opts.extraMounts ?? []) {
    args.push("-v", `${hostPath}:${containerPath}:ro`)
  }
  for (const [key, value] of Object.entries(opts.env ?? {})) args.push("-e", `${key}=${value}`)
  args.push(...(opts.extraArgs ?? []))
  args.push(image, ...cmd)
  const res = spawn("docker", args, { encoding: "utf8" })
  return {
    ok: res.status === 0,
    code: res.status ?? -1,
    text: `${res.stdout ?? ""}${res.stderr ?? ""}`,
  }
}

/**
 * Reads the CLI versions installed inside an e2e image, one container exec:
 * each CLI's `--version` line is emitted behind a marker and parsed for its
 * first version token. The drift guard consumes this before any scenario
 * runs, so a stale cached image (built from a different pair than its tag
 * claims) fails the run instead of greening it.
 * @param {string} image The image tag.
 * @param {typeof spawnSync} [spawn] Injected for tests.
 * @returns {{claude: string, opencode: string} | null} The installed pair,
 *   or null when the exec fails or either version is unparseable.
 */
export function containerCliVersions(image, spawn = spawnSync) {
  const res = spawn(
    "docker",
    [
      "run",
      "--rm",
      image,
      "bash",
      "-c",
      'echo "CLAUDE:$(claude --version 2>/dev/null)"; echo "OPENCODE:$(opencode --version 2>/dev/null)"',
    ],
    { encoding: "utf8" },
  )
  if (res.status !== 0) return null
  const text = `${res.stdout ?? ""}${res.stderr ?? ""}`
  const versionOf = (marker) => {
    const line = text.split("\n").find((l) => l.startsWith(`${marker}:`)) ?? ""
    return /\d+\.\d+[\w.-]*/.exec(line.slice(marker.length + 1))?.[0] ?? ""
  }
  const claude = versionOf("CLAUDE")
  const opencode = versionOf("OPENCODE")
  if (!claude || !opencode) return null
  return { claude, opencode }
}

/**
 * Compares the versions installed in an image against the resolved pair the
 * run asked for. A mismatch means the image contents drifted from its tag
 * (for example a stale cached image keyed wrongly), and the run must fail
 * rather than green scenarios against unmeasured CLIs.
 * @param {{claude: string, opencode: string}} installed The installed pair.
 * @param {{claude: string, opencode: string}} resolved The resolved pair.
 * @returns {string} The drift message, or "" when the pairs match.
 */
export function versionDriftMessage(installed, resolved) {
  const parts = []
  if (installed.claude !== resolved.claude)
    parts.push(`claude installed ${installed.claude} != resolved ${resolved.claude}`)
  if (installed.opencode !== resolved.opencode)
    parts.push(`opencode installed ${installed.opencode} != resolved ${resolved.opencode}`)
  return parts.join("; ")
}

/**
 * Reads the journal entries from a scratch HOME's database.
 * @param {string} home The scratch HOME.
 * @returns {object[]} The parsed entry payloads (empty on any read error).
 */
export function journalRows(home) {
  try {
    const db = new DatabaseSync(path.join(home, ".turnstile", "turnstile.db"), { readOnly: true })
    const rows = db
      .prepare("SELECT payload FROM entries")
      .all()
      .map((x) => JSON.parse(x.payload))
    db.close()
    return rows
  } catch {
    return []
  }
}

/** Milliseconds between two reads of a busy journal database. */
const JOURNAL_RETRY_MS = 200
/** How many times a journal read retries before reporting unreadable. */
const JOURNAL_RETRIES = 5

/**
 * Runs one journal database read, retrying briefly so a concurrent writer's
 * lock cannot flip a read to an error.
 * @param {string} home The scratch HOME.
 * @param {(db: DatabaseSync) => object} read The read to run.
 * @returns {object | null} The read's result, or null when the journal stays
 *   unreadable after the retries.
 */
function readJournal(home, read) {
  for (let attempt = 0; attempt <= JOURNAL_RETRIES; attempt++) {
    let db
    try {
      db = new DatabaseSync(path.join(home, ".turnstile", "turnstile.db"), { readOnly: true })
      return read(db)
    } catch {
      /* retry */
    } finally {
      try {
        db?.close()
      } catch {
        /* already closed */
      }
    }
    if (attempt < JOURNAL_RETRIES) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, JOURNAL_RETRY_MS)
    }
  }
  return null
}

/**
 * The journal's current cursor: the highest rowid in the entries table. The
 * journal is append-only, so a phase window is `(cursor, now]`; a cursor
 * baseline is robust where a row count is not (a failed count read would
 * silently shrink the window and misattribute earlier phases' rows).
 * @param {string} home The scratch HOME.
 * @returns {number | null} The cursor, or null when the journal is unreadable.
 */
export function journalCursor(home) {
  return readJournal(home, (db) => {
    const row = db.prepare("SELECT COALESCE(MAX(rowid), 0) AS cursor FROM entries").get()
    return Number(row?.cursor ?? 0)
  })
}

/**
 * The journal rows appended after a cursor, in insertion order.
 * @param {string} home The scratch HOME.
 * @param {number} cursor The cursor a previous `journalCursor` call returned.
 * @returns {object[] | null} The parsed entry payloads, or null when the
 *   journal is unreadable.
 */
export function journalRowsSince(home, cursor) {
  return readJournal(home, (db) =>
    db
      .prepare("SELECT payload FROM entries WHERE rowid > ? ORDER BY rowid")
      .all(cursor)
      .map((x) => JSON.parse(x.payload)),
  )
}

/**
 * Builds the `E2E: DRY-RUN` summary line: the dry-run never prints a PASS
 * marker (a dry run proves nothing ran), and it names the runnable-scenario
 * count and the resolved version pair.
 * @param {string} tier The tier name.
 * @param {number} scenarios The runnable-scenario count.
 * @param {{claude: string, opencode: string}} versions The resolved pair.
 * @param {boolean} shapesOff Whether the run would be tagged `shapes=off`.
 * @returns {string} The dry-run summary line.
 */
export function summaryDryRun(tier, scenarios, versions, shapesOff) {
  const tag = shapesOff ? " shapes=off" : ""
  return `E2E: DRY-RUN tier=${tier} scenarios=${scenarios} claude=${versions.claude} opencode=${versions.opencode}${tag}`
}

/**
 * Builds the `E2E: <tier> PASS` summary line, naming the resolved version
 * pair and the `shapes=off` tag when the run sits off the pinned line.
 * @param {string} tier The tier name.
 * @param {number} scenarios The scenario count.
 * @param {{claude: string, opencode: string}} versions The resolved pair.
 * @param {boolean} shapesOff Whether shape-specific assertions are dropped.
 * @returns {string} The summary line.
 */
export function summaryPass(tier, scenarios, versions, shapesOff) {
  const tag = shapesOff ? " shapes=off" : ""
  return `E2E: ${tier} PASS scenarios=${scenarios} claude=${versions.claude} opencode=${versions.opencode}${tag}`
}

/**
 * Builds the `E2E: <tier> FAIL` summary line.
 * @param {string} tier The tier name.
 * @param {number} scenarios The scenario count.
 * @param {number} failed The failed scenario count.
 * @param {{claude: string, opencode: string}} versions The resolved pair.
 * @param {boolean} shapesOff Whether shape-specific assertions are dropped.
 * @returns {string} The summary line.
 */
export function summaryFail(tier, scenarios, failed, versions, shapesOff) {
  const tag = shapesOff ? " shapes=off" : ""
  return `E2E: ${tier} FAIL scenarios=${scenarios} claude=${versions.claude} opencode=${versions.opencode}${tag} failed=${failed}`
}

/**
 * Builds the `E2E: SKIPPED` summary line (the skip-when-unavailable
 * contract: printed with exit 0 so hosts without the dependency stay green).
 * @param {string} reason The skip reason token.
 * @returns {string} The summary line.
 */
export function summarySkipped(reason) {
  return `E2E: SKIPPED reason=${reason}`
}
