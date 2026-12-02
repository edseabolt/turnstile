/**
 * @fileoverview Claude Code hook shim entry point: reads one hook payload
 * from stdin, enforces it, prints the verdict JSON, and exits. Thin by
 * design: all translation and enforcement logic lives in
 * `src/adapter/claude-code/`; this file adds only process IO, the shim
 * budget, the inline telemetry sink (the per-session journal lands in a
 * later chunk), and the CLI guard that keeps the module importable by tests.
 */

import { mkdirSync, appendFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import type { Readable, Writable } from "node:stream"
import { ALLOW } from "../../src/adapter/core.ts"
import { runHook } from "../../src/adapter/claude-code/shim.ts"
import type {
  ClaudeCodePayload,
  ShimDeps,
  ShimTelemetryRow,
} from "../../src/adapter/claude-code/shim.ts"
import type { GateVerdict } from "../../src/adapter/core.ts"

/**
 * The default shim budget in milliseconds: the wall-clock ceiling the shim
 * enforces on its own lock acquisition (the host enforces no timeout for
 * PreToolUse command hooks). The budget is consumed by the lock boundary
 * that lands in a later chunk; the resolution is wired now so the override
 * contract is fixed.
 */
export const SHIM_BUDGET_MS = 5000

/** The env var overriding `SHIM_BUDGET_MS` (integer milliseconds). */
export const SHIM_BUDGET_ENV_VAR = "TURNSTILE_SHIM_BUDGET_MS"

/**
 * Resolves the shim budget from the environment: an integer greater than
 * zero wins; an absent, malformed, or non-positive value falls back to the
 * default.
 * @param env The process environment (lenient at the wire).
 * @returns The budget in milliseconds.
 */
export function resolveShimBudgetMs(env: NodeJS.ProcessEnv): number {
  const raw = env[SHIM_BUDGET_ENV_VAR]
  if (raw === undefined) return SHIM_BUDGET_MS
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : SHIM_BUDGET_MS
}

/**
 * Decides whether this module is the process entry point (the CLI guard):
 * true only when the process was launched with this file as its main script,
 * so tests can import the module without triggering the CLI path.
 * @param entryUrl The module's own `import.meta.url`.
 * @param argv1 The process entry script path, or `undefined` when absent.
 * @returns Whether the module is running as the CLI.
 */
export function isDirectInvocation(entryUrl: string, argv1: string | undefined): boolean {
  return argv1 !== undefined && pathToFileURL(argv1).href === entryUrl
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
 * Resolves the inline telemetry directory under the shared metrics home. The
 * per-`sessionKey` sink files and rotation parity land in a later chunk;
 * until then telemetry rows append to one file here.
 * @returns The telemetry directory path.
 */
export function telemetryDir(): string {
  return join(homedir(), ".local", "share", "opencode", "metrics", "claude-code")
}

/**
 * Appends one telemetry row as a JSON line, creating the directory on first
 * use. Fail-open by contract: a telemetry write failure is swallowed so the
 * host tool call is never blocked by journaling.
 * @param row The telemetry row to append.
 * @param dir The telemetry directory to append under.
 */
export function appendTelemetryRow(row: ShimTelemetryRow, dir: string): void {
  try {
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, "telemetry.jsonl"), `${JSON.stringify(row)}\n`)
  } catch {
    // Telemetry loss never blocks the host tool call.
  }
}

/**
 * Builds the production deps: telemetry rows append to the inline sink.
 * @param dir The telemetry directory to append under.
 * @returns The shim deps backed by the filesystem.
 */
export function defaultDeps(dir: string): ShimDeps {
  return { journalTelemetry: (row: ShimTelemetryRow) => appendTelemetryRow(row, dir) }
}

/**
 * Enforces one raw stdin payload: parses the JSON (unparseable input allows,
 * fail-open) and routes it through the shim.
 * @param raw The raw stdin text.
 * @param deps The shim deps to enforce with.
 * @returns The enforcement verdict.
 */
export async function hookVerdict(raw: string, deps: ShimDeps): Promise<GateVerdict> {
  let payload: ClaudeCodePayload
  try {
    payload = JSON.parse(raw) as ClaudeCodePayload
  } catch {
    return ALLOW
  }
  return runHook(payload, deps)
}

/**
 * The live CLI body: reads stdin, enforces the payload with the production
 * deps, and prints the verdict JSON.
 */
export async function runCliLive(): Promise<void> {
  const raw = await readStdin(process.stdin)
  const verdict = await hookVerdict(raw, defaultDeps(telemetryDir()))
  writeStdout(JSON.stringify(verdict), process.stdout)
}

/**
 * Runs the CLI only when this module is the process entry point; importing
 * the module (as the tests do) is side-effect free.
 * @param argv1 The process entry script path, or `undefined` when absent.
 */
export async function main(argv1: string | undefined): Promise<void> {
  if (!isDirectInvocation(import.meta.url, argv1)) return
  await runCliLive()
}

await main(process.argv[1])
