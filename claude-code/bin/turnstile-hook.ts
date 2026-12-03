/**
 * @fileoverview Claude Code hook shim entry point: reads one hook payload
 * from stdin, enforces it, prints the verdict JSON, and exits. Thin by
 * design: all translation and enforcement logic lives in
 * `src/adapter/claude-code/`; this file adds only process IO, the shim
 * budget, the rotation-bounded inline telemetry sink, and the CLI guard that
 * keeps the module importable by tests.
 */

import { homedir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import type { Readable, Writable } from "node:stream"
import { ALLOW } from "../../src/adapter/core.ts"
import { appendCcTelemetryRow } from "../../src/adapter/claude-code/cc-journal.ts"
import type { CcSinkBounds } from "../../src/adapter/claude-code/cc-journal.ts"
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
 * Resolves the inline telemetry directory under the shared metrics home.
 * Telemetry rows append to one rotation-bounded file here; the per-`sessionKey`
 * state sinks live under the same metrics root's `sessions/` directory.
 * @returns The telemetry directory path.
 */
export function telemetryDir(): string {
  return join(homedir(), ".local", "share", "opencode", "metrics", "claude-code")
}

/**
 * Appends one telemetry row to the inline telemetry sink
 * (`<dir>/telemetry.jsonl`), rotation-bounded by the shared Claude Code sink
 * policy (5 MB, 5 generations, gzip archive parity). Fail-open by contract:
 * a telemetry write failure is swallowed so the host tool call is never
 * blocked by journaling.
 * @param row The telemetry row to append.
 * @param dir The telemetry directory to append under.
 * @param bounds The rotation bounds (defaults to the shared policy).
 */
export function appendTelemetryRow(
  row: ShimTelemetryRow,
  dir: string,
  bounds?: CcSinkBounds,
): void {
  appendCcTelemetryRow(dir, row, bounds)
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
