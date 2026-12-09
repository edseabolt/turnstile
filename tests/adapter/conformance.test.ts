/**
 * @fileoverview Core conformance suite: recorded fixture runs hold both
 * adapters to one core contract. Each fixture step carries the host payload
 * an adapter translated, the envelope the translation produced, and the
 * verdict the core returned; the replay rebuilds the envelope from the
 * payload with a fake adapter, asserts it matches the recording, drives
 * `handleHarnessEvent` with it, and asserts the verdict stream. A
 * recorded-fixture self-test pins the probe logger's round-trip.
 *
 * The Claude Code `event` envelopes in the fixtures are conformance-
 * normalized, not raw shim output: `claudeCodeEnvelope` below layers the
 * payload normalization a complete adapter owes the core onto the shim's
 * raw-passthrough translation. The differential driver derives CC envelopes
 * from the raw shim instead, so the CC dispatch verdict legitimately differs
 * between the two (see `scripts/differential/driver-envelope.mjs`).
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

import { handleHarnessEvent } from "../../src/adapter/core.ts"
import type { GateVerdict, HarnessEvent } from "../../src/adapter/core.ts"
import { createHooksCore, type TurnstileContext } from "../../src/hooks/hooks-core.ts"
import type { ToolHookEvent, TurnstileConfig } from "../../src/util/types.ts"
import { isolatedEnv, tmpDir } from "../support/helpers.ts"
import { ProbeLogger, type ProbeStep } from "../support/probe-logger.ts"
import { translatePayload, type ClaudeCodePayload } from "../../src/adapter/claude-code/shim.ts"
import { harnessToolEvent } from "../../src/adapter/opencode-adapter.ts"

/** The fixtures directory holding the recorded adapter runs. */
const FIXTURES_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "support",
  "fixtures",
)

/** Creates a hooks-core context over an isolated env and temp metrics dir.
 *  @param config Injected config overrides.
 *  @returns The context plus the temp metrics dir. */
function coreWith(config: Partial<TurnstileConfig>): {
  ctx: TurnstileContext
  metricsDir: string
} {
  const metricsDir = tmpDir()
  const ctx = createHooksCore({
    env: isolatedEnv(metricsDir),
    config: { home: metricsDir, alwaysEnforce: true, ...config },
  })
  return { ctx, metricsDir }
}

/** A named pre-step context setup, applied before a step's enforcement. */
type ContextSetup = (ctx: TurnstileContext) => void

/** The setup table a fixture step's `setup` key selects from. */
const SETUPS: Record<string, ContextSetup> = {
  fresh: () => {},
  "landing-ask": (ctx) => {
    ctx.ledger.setParent("c1", "p1", "reviewer")
    ctx.pendingLandingAsk.set("p1", Date.now())
  },
}

/**
 * The OpenCode host event a fixture step records as the adapter's input.
 * The `unknown` surface exercises the core's fail-open arm for an
 * unrecognized envelope kind.
 */
export type OpenCodeHostEvent =
  | { surface: "tool"; phase: "before" | "after"; payload: ToolHookEvent }
  | { surface: "session"; reason: "prompt"; payload: { sessionID: string; text: string } }
  | { surface: "permission"; payload: Record<string, unknown> }
  | { surface: "unknown" }

/**
 * Rebuilds the envelope a fake Claude Code adapter translates from its host
 * payload: the shim's surface translation, plus the payload normalization a
 * complete adapter owes the core boundaries (the OpenCode-shaped
 * `ToolHookEvent` fields the tool bodies read).
 * @param payload The Claude Code host payload.
 * @returns The envelope, or null when the surface is unrecognized.
 */
function claudeCodeEnvelope(payload: ClaudeCodePayload): HarnessEvent | null {
  const event = translatePayload(payload)
  if (event === null || event.kind !== "tool") return event
  // Test-authored normalization, not shim behavior: the fixture records the
  // normalized envelope a complete adapter would produce. This must move
  // into `src/adapter/claude-code/` when the profile gates wire in, at which
  // point the fixture and the differential driver must converge.
  const input =
    typeof payload.tool_input === "object" && payload.tool_input !== null
      ? (payload.tool_input as Record<string, unknown>)
      : {}
  const agent = typeof input.subagent_type === "string" ? input.subagent_type : undefined
  const normalized: Record<string, unknown> = {
    tool: event.toolName.toLowerCase(),
    sessionID: typeof payload.session_id === "string" ? payload.session_id : "",
    input: agent === undefined ? input : { ...input, agent },
  }
  if (event.phase === "after" && typeof payload.output === "string") {
    normalized.result = { output: payload.output }
  }
  return { ...event, payload: normalized }
}

/**
 * Rebuilds the envelope a fake OpenCode adapter translates from its host
 * event: the adapter's own mapper for tool surfaces, direct envelopes for
 * the session and permission surfaces, and the unrecognized-kind envelope.
 * @param hostEvent The OpenCode host event.
 * @returns The envelope (the unknown surface as a fail-open cast).
 */
function openCodeEnvelope(hostEvent: OpenCodeHostEvent): HarnessEvent {
  if (hostEvent.surface === "tool") return harnessToolEvent(hostEvent.phase, hostEvent.payload)
  if (hostEvent.surface === "session") {
    return { kind: "session", sessionReason: hostEvent.reason, payload: hostEvent.payload }
  }
  if (hostEvent.surface === "permission") {
    return { kind: "permission", payload: hostEvent.payload }
  }
  return { kind: "unknown" } as unknown as HarnessEvent
}

/**
 * Rebuilds one recorded step's envelope with the step's adapter and asserts
 * it matches the recording (translation conformance).
 * @param step The recorded step.
 * @returns The rebuilt envelope, ready for the core.
 */
function rebuildEnvelope(step: ProbeStep): HarnessEvent {
  const event =
    step.adapter === "claude-code"
      ? claudeCodeEnvelope(step.payload as ClaudeCodePayload)
      : openCodeEnvelope(step.payload as OpenCodeHostEvent)
  assert.deepEqual(event, step.event, step.name)
  return event as HarnessEvent
}

/**
 * Asserts one replayed verdict matches the recording: the action exactly,
 * and for a block or ask the audit gate and the message too (both are
 * deterministic static strings for the recorded scenarios).
 * @param step The recorded step.
 * @param verdict The replayed verdict.
 * @returns Nothing.
 */
function assertVerdictMatches(step: ProbeStep, verdict: GateVerdict): void {
  assert.equal(verdict.action, step.verdict.action, step.name)
  if (verdict.action === "allow") return
  const expected = step.verdict as Extract<GateVerdict, { action: "block" }>
  assert.equal(verdict.message, expected.message, step.name)
  assert.equal("gate" in verdict ? verdict.gate : undefined, expected.gate, step.name)
}

/**
 * Replays one recorded fixture against the live core: per step, a fresh
 * context (plus the step's named setup), the rebuilt envelope, and the
 * verdict assertion.
 * @param fixturePath The fixture file to replay.
 * @returns Resolves when every step conforms.
 */
async function assertConforms(fixturePath: string): Promise<void> {
  const logger = await ProbeLogger.readFixture(fixturePath)
  for (const step of logger.recording().steps) {
    const { ctx } = coreWith({})
    SETUPS[step.setup ?? "fresh"]!(ctx)
    const verdict = await handleHarnessEvent(ctx, rebuildEnvelope(step))
    assertVerdictMatches(step, verdict)
  }
}

test("the probe logger round-trips its own recordings", async () => {
  const logger = new ProbeLogger()
  logger.record({
    name: "step-1",
    adapter: "claude-code",
    event: {
      kind: "tool",
      phase: "before",
      toolName: "Bash",
      toolOutputFidelity: "absent",
      payload: { tool: "Bash" },
    },
    verdict: { action: "allow" },
  })
  logger.record({
    name: "step-2",
    adapter: "opencode",
    setup: "landing-ask",
    event: { kind: "permission", payload: { sessionID: "c1" } },
    verdict: { action: "ask", message: "turnstile: pushing requires a reviewer" },
  })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-logger-"))
  const fixturePath = path.join(dir, "round-trip.json")
  await logger.writeFixture(fixturePath)
  const readBack = await ProbeLogger.readFixture(fixturePath)
  assert.deepEqual(readBack.recording(), logger.recording())
  // The snapshot is isolated: mutating the read-back steps cannot leak into
  // the original logger's recording.
  readBack.record({
    name: "step-3",
    adapter: "opencode",
    event: { kind: "permission", payload: {} },
    verdict: { action: "allow" },
  })
  assert.equal(logger.recording().steps.length, 2)
})

test("the recorded Claude Code envelope stream conforms to the core contract", async () => {
  await assertConforms(path.join(FIXTURES_DIR, "claude-code-envelope-stream.json"))
})

test("the recorded OpenCode envelope stream conforms to the core contract", async () => {
  await assertConforms(path.join(FIXTURES_DIR, "opencode-envelope-stream.json"))
})
