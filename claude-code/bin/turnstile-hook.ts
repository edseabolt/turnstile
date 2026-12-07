/**
 * @fileoverview Claude Code hook shim entry point: reads one hook payload
 * from stdin, enforces it, prints the verdict JSON, and exits. Thin by
 * design: all translation and enforcement logic lives in
 * `src/adapter/claude-code/`; this file adds only process IO, the shim
 * budget, the rotation-bounded inline telemetry sink, and the CLI guard that
 * keeps the module importable by tests.
 */

import { join } from "node:path"
import { realpathSync } from "node:fs"
import { pathToFileURL } from "node:url"
import type { Readable, Writable } from "node:stream"
import { ALLOW } from "../../src/adapter/core.ts"
import { BlockError } from "../../src/gates/gates.ts"
import { defaultConfig, loadConfig } from "../../src/config/config.ts"
import type { TurnstileConfig } from "../../src/util/types.ts"
import {
  appendCcTelemetryRow,
  ccSessionSinkPath,
} from "../../src/adapter/claude-code/cc-journal.ts"
import type { CcSinkBounds } from "../../src/adapter/claude-code/cc-journal.ts"
import { runHook, stageNamesOf } from "../../src/adapter/claude-code/shim.ts"
import type { ClaudeCodePayload, ShimDeps } from "../../src/adapter/claude-code/shim.ts"
import {
  finalAssistantMessage,
  resolveStopContinuationCap,
} from "../../src/adapter/claude-code/profile.ts"
import {
  readTranscript,
  runHookWithState,
  statTranscript,
  type EnforceDeps,
} from "../../src/adapter/claude-code/enforce.ts"
import type { GateVerdict } from "../../src/adapter/core.ts"

/**
 * The default shim budget in milliseconds: the wall-clock ceiling the shim
 * enforces on its own lock acquisition (the host enforces no timeout for
 * PreToolUse command hooks). The budget bounds the lock boundary's retry
 * loop; an overrun fails open with a journaled `lock-overrun` telemetry row.
 */
export const SHIM_BUDGET_MS = 5000

/** The highest shim budget the env override may set, in milliseconds. */
export const SHIM_BUDGET_MAX_MS = 60000

/** The env var overriding `SHIM_BUDGET_MS` (decimal milliseconds). */
export const SHIM_BUDGET_ENV_VAR = "TURNSTILE_SHIM_BUDGET_MS"

/**
 * Resolves the shim budget from the environment: only plain decimal digits
 * (`/^\d+$/`) within `(0, SHIM_BUDGET_MAX_MS]` are accepted; an absent,
 * malformed, zero, or out-of-range value falls back to the default. The
 * strict shape rejects hex (`0x10`), exponent (`1e3`), and huge values the
 * loose `Number` parse would otherwise accept.
 * @param env The process environment (lenient at the wire).
 * @returns The budget in milliseconds.
 */
export function resolveShimBudgetMs(env: NodeJS.ProcessEnv): number {
  const raw = env[SHIM_BUDGET_ENV_VAR]
  if (raw === undefined || !/^\d+$/.test(raw)) return SHIM_BUDGET_MS
  const parsed = Number(raw)
  return parsed > 0 && parsed <= SHIM_BUDGET_MAX_MS ? parsed : SHIM_BUDGET_MS
}

/**
 * Decides whether this module is the process entry point (the CLI guard):
 * true only when the process was launched with this file as its main script,
 * so tests can import the module without triggering the CLI path. Both
 * sides are resolved to their real paths first, so an invocation through a
 * symlink (an installed plugin dir, a project-local link into the repo)
 * still matches the resolved module URL instead of silently skipping the
 * CLI body.
 * @param entryUrl The module's own `import.meta.url`.
 * @param argv1 The process entry script path, or `undefined` when absent.
 * @returns Whether the module is running as the CLI.
 */
export function isDirectInvocation(entryUrl: string, argv1: string | undefined): boolean {
  if (argv1 === undefined) return false
  try {
    return pathToFileURL(realpathSync(argv1)).href === entryUrl
  } catch {
    return pathToFileURL(argv1).href === entryUrl
  }
}

/**
 * Reads a full stream to end and decodes it as UTF-8.
 * @param input The stream to drain (stdin for the CLI).
 * @returns The decoded stream contents.
 */
export async function readStdin(input: Readable): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of input) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
  }
  return Buffer.concat(chunks).toString("utf8")
}

/**
 * Writes the verdict text to the output stream.
 * @param text The text to write (the verdict JSON).
 * @param output The stream to write to (stdout for the CLI).
 */
export function writeStdout(text: string, output: Writable): void {
  output.write(text)
}

/**
 * The Claude Code family root inside the metrics home: the directory the
 * inline telemetry sink and the per-`sessionKey` state sinks live under.
 * `config.metricsDir` is the parent home shared by both harnesses; this
 * one-line join is the single nesting rule for the Claude Code side.
 * @param config The resolved config whose `metricsDir` is the home.
 * @returns The absolute Claude Code family root.
 */
export function ccMetricsRoot(config: TurnstileConfig): string {
  return join(config.metricsDir, "claude-code")
}

/**
 * Appends one telemetry row to the inline telemetry sink
 * (`<dir>/telemetry.jsonl`), rotation-bounded by the shared Claude Code sink
 * policy (5 MB, 5 generations, gzip archive parity). Fail-open by contract:
 * a telemetry write failure is swallowed so the host tool call is never
 * blocked by journaling. The row is the sink's `unknown` shape: the shim's
 * rows and the lock protocol's rows share one rotation-bounded file.
 * @param row The telemetry row to append.
 * @param dir The telemetry directory to append under.
 * @param bounds The rotation bounds (defaults to the shared policy).
 */
export function appendTelemetryRow(row: unknown, dir: string, bounds?: CcSinkBounds): void {
  appendCcTelemetryRow(dir, row, bounds)
}

/** Whether the config-failure warning has surfaced on stderr this process. */
let ccConfigWarningSurfaced = false

/**
 * Surfaces the config-failure fallback on stderr, once per process: the hook
 * keeps enforcing (fail-open), but a user whose config silently stopped
 * applying must see why. One line, naming the problem and the fallback.
 * @param message The load-failure message.
 */
function surfaceConfigFallback(message: string): void {
  if (ccConfigWarningSurfaced) return
  ccConfigWarningSurfaced = true
  process.stderr.write(
    `turnstile (claude-code): config load failed (${message}); ` +
      "the default configuration is in effect\n",
  )
}

/**
 * Resolves the layered config the CC adapter enforces against: the same
 * config file the OpenCode plugin reads (one config source of truth for both
 * hosts), found by walking up from the project directory the CC host names.
 * Fail-open: a load failure (an unknown config key among them) appends one
 * `error` telemetry row to the family root computed from the fallback
 * (default) config — the config does not exist yet, so the fallback's root
 * is the only landable sink — surfaces the fallback on stderr once per
 * process, and falls back to the code defaults, so a broken config never
 * blocks a hook.
 * @returns The resolved config, or the defaults.
 */
export function resolveCcConfig(): TurnstileConfig {
  try {
    return loadConfig(process.env, undefined, process.env.CLAUDE_PROJECT_DIR ?? process.cwd())
      .config
  } catch (e) {
    const message = String(e)
    const fallback = defaultConfig(process.env)
    try {
      appendTelemetryRow(
        { type: "error", error: `claude-code config: ${message}` },
        ccMetricsRoot(fallback),
      )
    } catch {
      // fail-open: a dead telemetry sink never breaks config resolution
    }
    surfaceConfigFallback(message)
    return fallback
  }
}

/**
 * Builds the production deps: telemetry rows append to the inline sink, and
 * the state-backed enforcement seams resolve against the same metrics root
 * (the per-session sink), the project's plans dir, the environment's
 * cap and budget, and the layered config. The config resolves first and the
 * family root derives from it, so an env or config `metricsDir` override
 * moves both the telemetry sink and the state sinks together.
 * @returns The enforcement deps backed by the filesystem.
 */
export function defaultDeps(): EnforceDeps {
  const config = resolveCcConfig()
  const dir = ccMetricsRoot(config)
  return {
    journalTelemetry: (row) => appendTelemetryRow(row, dir),
    sinkPath: (sessionKey) => ccSessionSinkPath(dir, sessionKey),
    plansDir: resolvePlansDir(),
    stopContinuationCap: resolveStopContinuationCap(process.env),
    readFinalAssistantMessage: readFinalAssistant,
    transcriptStat: statTranscript,
    lockBudgetMs: resolveShimBudgetMs(process.env),
    config,
    stageNames: stageNamesOf(config),
  }
}

/**
 * Resolves the plans directory the plan gate scans: `.opencode/plans` under
 * the project directory the CC host names (`CLAUDE_PROJECT_DIR`), falling
 * back to the process working directory when the host does not set it.
 * @returns The absolute plans directory.
 */
export function resolvePlansDir(): string {
  return join(process.env.CLAUDE_PROJECT_DIR ?? process.cwd(), ".opencode", "plans")
}

/**
 * Reads a transcript file and extracts its final assistant message's text:
 * the file read and the parser are separate fail-open steps (an unreadable
 * file yields null before the parser runs).
 * @param transcriptPath The transcript file path.
 * @returns The final assistant message text, or null.
 */
function readFinalAssistant(transcriptPath: string): string | null {
  const contents = readTranscript(transcriptPath)
  return contents === null ? null : finalAssistantMessage(contents)
}

/**
 * Decides whether deps carry the state-backed enforcement seams: the
 * production deps do; the plain shim deps (tests, contract probes) do not.
 * @param deps The deps to inspect.
 * @returns Whether the deps are enforcement deps.
 */
function isEnforceDeps(deps: ShimDeps): deps is ShimDeps & EnforceDeps {
  return "sinkPath" in deps
}

/**
 * Enforces one raw stdin payload: parses the JSON (unparseable input allows,
 * fail-open) and routes it through the shim — the state-backed two-gate path
 * when the deps carry the enforcement seams, the translation-only path
 * otherwise.
 * @param raw The raw stdin text.
 * @param deps The deps to enforce with.
 * @returns The enforcement verdict.
 */
export async function hookVerdict(raw: string, deps: ShimDeps): Promise<GateVerdict> {
  let payload: ClaudeCodePayload
  try {
    payload = JSON.parse(raw) as ClaudeCodePayload
  } catch {
    return ALLOW
  }
  return isEnforceDeps(deps) ? runHookWithState(payload, deps) : runHook(payload, deps)
}

/**
 * Resolves the CLI verdict for one raw stdin payload: parses and enforces
 * it, mapping a deliberate `BlockError` to the deny verdict JSON (the CC
 * exit-2 convention) instead of letting it escape as an unhandled
 * rejection, which would exit 1 with a stack trace and no verdict JSON;
 * CC treats exit 1 as a non-blocking error, silently degrading the block
 * to an allow. Any other error fails open (allow):
 * enforcement internals never block at the CLI boundary.
 * @param raw The raw stdin text.
 * @param deps The shim deps to enforce with.
 * @returns The verdict to print.
 */
export async function cliVerdict(raw: string, deps: ShimDeps): Promise<GateVerdict> {
  try {
    return await hookVerdict(raw, deps)
  } catch (e) {
    if (e instanceof BlockError) return { action: "block", message: e.message, gate: e.cause }
    return ALLOW
  }
}

/**
 * The live CLI body: reads stdin, resolves the verdict, and prints it. On a
 * block the CC contract applies: exit 2, the blocking JSON on stdout shaped
 * as `{"decision":"block","reason":<message>}` (the fields CC reads), and
 * the message on stderr (the channel CC surfaces for exit 2). An allow
 * carrying context prints the UserPromptSubmit injection shape
 * (`hookSpecificOutput.additionalContext`), the channel CC reads model-facing
 * context from. A context-less allow prints the plain verdict JSON (CC
 * ignores unrecognized JSON keys on this surface; nothing is injected).
 * @param io The streams to read and write (defaults to the process's).
 * @param deps The shim deps to enforce with (defaults to the inline sink).
 * @returns The exit code the caller should apply.
 */
export async function runCliLive(
  io: {
    input: Readable
    output: Writable
    error?: Writable
  } = { input: process.stdin, output: process.stdout, error: process.stderr },
  deps: ShimDeps = defaultDeps(),
): Promise<number> {
  const raw = await readStdin(io.input)
  const verdict = await cliVerdict(raw, deps)
  if (verdict.action === "block") {
    writeStdout(JSON.stringify({ decision: "block", reason: verdict.message }), io.output)
    writeStdout(`${verdict.message}\n`, io.error ?? process.stderr)
    return 2
  }
  if (verdict.action === "allow" && typeof verdict.context === "string") {
    writeStdout(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext: verdict.context,
        },
      }),
      io.output,
    )
    return 0
  }
  writeStdout(JSON.stringify(verdict), io.output)
  return 0
}

/**
 * Runs the CLI only when this module is the process entry point; importing
 * the module (as the tests do) is side-effect free. The exit code from the
 * CLI body becomes the process exit code.
 * @param argv1 The process entry script path, or `undefined` when absent.
 */
export async function main(argv1: string | undefined): Promise<void> {
  if (!isDirectInvocation(import.meta.url, argv1)) return
  process.exitCode = await runCliLive()
}

await main(process.argv[1])
