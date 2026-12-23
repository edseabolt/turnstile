/**
 * @fileoverview Claude Code hook shim entry point: reads one hook payload
 * from stdin, enforces it, prints the verdict JSON, and exits. Thin by
 * design: all translation and enforcement logic lives in
 * `src/adapter/claude-code/`; this file adds only process IO, the shim
 * budget, the startup guards and journaler wiring (the same two fail-closed
 * guards and the same one database the OpenCode plugin runs), and the CLI
 * guard that keeps the module importable by tests.
 */

import { realpathSync } from "node:fs"
import { pathToFileURL } from "node:url"
import type { Readable, Writable } from "node:stream"
import { ALLOW } from "../../src/adapter/core.ts"
import { BlockError } from "../../src/gates/gates.ts"
import { defaultConfig, loadConfig } from "../../src/config/config.ts"
import type { TurnstileConfig } from "../../src/util/types.ts"
import {
  openRuntimeConfigStore,
  pruneStaleConfigRowsFailOpen,
} from "../../src/journal/config-store.ts"
import type { OpenedDatabase } from "../../src/journal/db.ts"
import { createJournalerForConfig } from "../../src/journal/journal.ts"
import { runStartupGuards } from "../../src/journal/startup-guards.ts"
import { resolveAnchorSinks } from "../../src/journal/anchor.ts"
import { createApprovalStore } from "../../src/state/ledger.ts"
import { CC_HARNESS } from "../../src/adapter/claude-code/db-state.ts"
import { runHook, stageNamesOf } from "../../src/adapter/claude-code/shim.ts"
import type { ClaudeCodePayload, ShimDeps } from "../../src/adapter/claude-code/shim.ts"
import { finalAssistantMessage } from "../../src/adapter/claude-code/profile.ts"
import {
  readTranscript,
  runHookWithState,
  statTranscript,
  type EnforceDeps,
} from "../../src/adapter/claude-code/enforce.ts"
import type { GateVerdict } from "../../src/adapter/core.ts"

/**
 * The default shim budget in milliseconds: the wall-clock ceiling the shim
 * enforces on its own state cycle (the host enforces no timeout for
 * PreToolUse command hooks). The budget funds the journal database's
 * serialization wait; a cycle that gives up within it fails open with a
 * journaled `lock-overrun` telemetry row.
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
 * Fail-open: a load failure (an unknown config key among them) surfaces the
 * fallback on stderr once per process and falls back to the code defaults,
 * so a broken config never blocks a hook; the caller journals the error row
 * once the journaler exists. Non-fatal warnings (skipped keys, wrongly-typed
 * values, file problems) ride along for the caller to journal the same way.
 * The database config layer resolves here too: the same read-only
 * config-table store the OpenCode config build opens is handed to the
 * loader, so a key set through the config table applies on this host. An
 * open failure is non-fatal: the warning rides the returned warnings (the
 * caller journals it once the journaler exists) and the DB layer resolves
 * empty.
 * @returns The resolution: the config to enforce against, the load-error
 *     message (null when the layered load succeeded), and one warning string
 *     per skipped/invalid key or file problem (the store-open warning rides
 *     along even on a load failure).
 */
export function resolveCcConfigDetailed(): {
  config: TurnstileConfig
  loadError: string | null
  warnings: string[]
} {
  // The same read-only config-table store the OpenCode config build opens,
  // so db-set keys apply on this host too; closed once the load finishes.
  const { store, warning } = openRuntimeConfigStore(process.env)
  try {
    return loadCcConfigWithStore(store, warning)
  } finally {
    store?.close()
  }
}

/**
 * Loads the layered config through an opened config-table store: the store
 * (null when the home has no database) rides into the loader, so a key set
 * through the config table applies, and a load failure still falls back to
 * the code defaults with the store-open warning threaded through.
 * @param store The opened read-only store, or null when the home has none.
 * @param warning The store-open warning, when one fired.
 * @returns The resolution: the config to enforce against, the load-error
 *     message (null when the layered load succeeded), and the warnings.
 */
function loadCcConfigWithStore(
  store: OpenedDatabase | null,
  warning: string | undefined,
): { config: TurnstileConfig; loadError: string | null; warnings: string[] } {
  try {
    const { config, warnings } = loadConfig(
      process.env,
      undefined,
      process.env.CLAUDE_PROJECT_DIR ?? process.cwd(),
      store?.store ?? null,
    )
    return {
      config,
      warnings: warning === undefined ? warnings : [...warnings, warning],
      loadError: null,
    }
  } catch (e) {
    const message = String(e)
    surfaceConfigFallback(message)
    return {
      config: defaultConfig(process.env),
      loadError: message,
      warnings: warning === undefined ? [] : [warning],
    }
  }
}

/**
 * Resolves the layered config the CC adapter enforces against, dropping the
 * load-error detail (the caller that needs to journal it uses
 * {@link resolveCcConfigDetailed}).
 * @returns The resolved config, or the defaults.
 */
export function resolveCcConfig(): TurnstileConfig {
  return resolveCcConfigDetailed().config
}

/**
 * Builds the production deps: the startup guards run first (the same two
 * fail-closed guards the OpenCode plugin runs, sharing their bypass), then
 * the DB journaler over the resolved config, and the state-backed
 * enforcement seams resolve against its storage port, the project's plans
 * dir, the environment's cap and budget, and the layered config. A config
 * load failure journals its error row, and a successful load journals its
 * config warnings, through the journaler built on the resolved config's home
 * (the same once-at-construction pattern as buildCoreJournaler); the stale
 * config-row prune then runs under the same fail-open contract.
 * @returns The enforcement deps backed by the journal database.
 * @throws {Error} The deliberate startup-guard message when the home is
 *     unmigrated or the database cannot take writes.
 */
export function defaultDeps(): EnforceDeps {
  const env = process.env
  const projectDir = env.CLAUDE_PROJECT_DIR ?? process.cwd()
  const { config, loadError, warnings } = resolveCcConfigDetailed()
  const notice = runStartupGuards(config, env)
  // The epoch cadence is the config's `tamperEvidence.epochEntries`, the
  // same value the OpenCode side uses: both CC write paths close epochs
  // at that cadence and the shim binds the configured anchor sinks for
  // harness "claude-code" (see `bindCcAnchorSinks`): every closed ref
  // publishes, and each invocation drains pending refs before it exits.
  const journaler = createJournalerForConfig(config, env, "claude-code", {
    busyTimeoutMs: resolveShimBudgetMs(env),
  })
  if (loadError !== null) {
    journaler.journal({ type: "error", error: `claude-code config: ${loadError}` })
  }
  // The load's config warnings journal here, once the real journaler exists
  // (the database is the audit trail; the pre-journaler file sink is gone),
  // mirroring buildCoreJournaler's once-at-construction loop.
  for (const warning of warnings) {
    journaler.journal({ type: "error", error: warning })
  }
  if (notice !== null) journaler.journal({ type: "error", error: notice })
  // No session-end sequence exists on this host, so the stale config-row
  // prune rides deps construction: the first invocation after a stale row
  // appears journals that row's warning once (the load preceded the prune),
  // deletes the row, and later invocations read an empty prune set.
  pruneStaleConfigRowsFailOpen(journaler.store, (entry) => journaler.journal(entry))
  return {
    journalTelemetry: (row) => journaler.journal(row as unknown as Record<string, unknown>),
    store: journaler.store,
    projectDir,
    approvals: createApprovalStore({ journaler, approvedPlans: new Map() }),
    readFinalAssistantMessage: readFinalAssistant,
    transcriptStat: statTranscript,
    lockBudgetMs: resolveShimBudgetMs(env),
    config,
    stageNames: stageNamesOf(config),
    queueAnchorRefs: (refs) => journaler.queueAnchorRefs(refs),
    bindAnchorSinks: (sinks) => journaler.bindAnchorSinks(sinks),
    drainAnchors: () => journaler.drainAnchorsAsync((e) => journaler.journal(e)),
  }
}

/**
 * Resolves the configured anchor sinks for harness `claude-code` and binds
 * them on the deps' journaler fan-out, mirroring the OpenCode setup's
 * fail-open bind (a resolution problem journals and never blocks the hook).
 * No-op for plain deps (tests, contract probes) and for enforce deps
 * without a sink binder.
 * @param deps The deps whose config, store, and journaler seams are used.
 */
export async function bindCcAnchorSinks(deps: ShimDeps): Promise<void> {
  if (!isEnforceDeps(deps) || !deps.bindAnchorSinks) return
  try {
    const { sinks, warnings } = await resolveAnchorSinks(deps.config.tamperEvidence.anchor, {
      store: deps.store,
      harness: CC_HARNESS,
      projectDir: process.env.CLAUDE_PROJECT_DIR ?? process.cwd(),
    })
    for (const warning of warnings) {
      deps.journalTelemetry({ type: "error", error: warning })
    }
    deps.bindAnchorSinks(sinks)
  } catch (e) {
    deps.journalTelemetry({ type: "error", error: `anchor-sink: resolution failed: ${String(e)}` })
  }
}

/**
 * Drains the deps' pending anchor refs once, after the verdict output is
 * written: the awaited publish guarantees closed refs land before the
 * process exits. Fail-open: a rejecting drain journals one `anchor-drain:`
 * error row (mirroring the bind path) and is contained, the exit code
 * stands. No-op for plain deps and for enforce deps without a drain.
 * @param deps The deps whose drain runs.
 */
async function drainCcAnchors(deps: ShimDeps): Promise<void> {
  if (!isEnforceDeps(deps) || !deps.drainAnchors) return
  try {
    await deps.drainAnchors()
  } catch (e) {
    deps.journalTelemetry({ type: "error", error: `anchor-drain: ${String(e)}` })
  }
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
  return "store" in deps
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
 * Emits the block verdict a deliberate startup hard stop maps to: the
 * startup guards' and the database open's fail-closed messages name the fix,
 * and the CC block contract (exit 2, the blocking JSON on stdout, the
 * message on stderr) is the shim's way of refusing to start enforcement.
 * Exported for the CLI contract tests (both the Error and non-Error throw
 * shapes).
 * @param io The streams to write the refusal to.
 * @param e The thrown startup error.
 * @returns The exit code the caller should apply (2).
 */
export function startupBlockExit(io: { output: Writable; error?: Writable }, e: unknown): number {
  const message = e instanceof Error ? e.message : String(e)
  writeStdout(JSON.stringify({ decision: "block", reason: message }), io.output)
  writeStdout(`${message}\n`, io.error ?? process.stderr)
  return 2
}

/**
 * Writes the verdict to the CLI's streams per the CC contract and returns
 * the exit code the caller should apply. On a block: exit 2, the blocking
 * JSON on stdout shaped as `{"decision":"block","reason":<message>}` (the
 * fields CC reads), and the message on stderr (the channel CC surfaces for
 * exit 2). An allow carrying context prints the UserPromptSubmit injection
 * shape (`hookSpecificOutput.additionalContext`), the channel CC reads
 * model-facing context from. A context-less allow prints the plain verdict
 * JSON (CC ignores unrecognized JSON keys on this surface; nothing is
 * injected).
 * @param verdict The resolved verdict.
 * @param io The streams to write to.
 * @returns The exit code the caller should apply.
 */
function writeVerdict(verdict: GateVerdict, io: { output: Writable; error?: Writable }): number {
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
 * The live CLI body: reads stdin, resolves the verdict, and prints it. The
 * production deps are built lazily so a deliberate startup hard stop (the
 * migration guard, the writability probe, or an unusable database) maps to
 * the block verdict instead of an unhandled rejection. Before enforcement
 * the resolved deps bind the configured anchor sinks (fail-open); after the
 * verdict output is written the pending anchor refs drain once, so every
 * closed epoch publishes before the process exits.
 * @param io The streams to read and write (defaults to the process's).
 * @param deps The shim deps to enforce with (defaults to the journaler
 *     wiring).
 * @returns The exit code the caller should apply.
 */
export async function runCliLive(
  io: {
    input: Readable
    output: Writable
    error?: Writable
  } = { input: process.stdin, output: process.stdout, error: process.stderr },
  deps?: ShimDeps,
): Promise<number> {
  let resolved = deps
  if (resolved === undefined) {
    try {
      resolved = defaultDeps()
    } catch (e) {
      return startupBlockExit(io, e)
    }
  }
  await bindCcAnchorSinks(resolved)
  const raw = await readStdin(io.input)
  const verdict = await cliVerdict(raw, resolved)
  const exitCode = writeVerdict(verdict, io)
  await drainCcAnchors(resolved)
  return exitCode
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
