/**
 * @fileoverview Host-free gate core: the harness-neutral envelope between a
 * vendor adapter and the enforcement boundaries. A vendor adapter translates
 * its host's hook payloads into a `HarnessEvent` and receives a `GateVerdict`
 * back; the core routes each event kind to the same hook bodies the OpenCode
 * wiring has always called (src/hooks/), so no decision logic lives here and
 * behavior is preserved by construction. The core never talks to a host API:
 * the fail-open try/catch tail and the verdict-to-host-outcome mapping belong
 * to the vendor adapter (see src/adapter/opencode-adapter.ts).
 */

import { BlockError } from "../gates/gates.ts"
import { createPermissionHooks } from "../hooks/hooks-permission.ts"
import { createSessionHooks } from "../hooks/hooks-session.ts"
import { createToolHooks } from "../hooks/hooks-tool.ts"
import type { TurnstileContext } from "../hooks/hooks-core.ts"
import type {
  CompactionDraft,
  GenerateDraft,
  PermissionEvaluateEvent,
  PromptHookProperties,
  ToolHookEvent,
} from "../util/types.ts"

/** Why the host fired a session-surface hook. */
export type SessionReason = "prompt" | "generate" | "context" | "compaction"

/**
 * How much of a tool's output the harness delivered: `full` (the complete
 * result reached the transcript), `truncated` (the host clipped it), or
 * `absent` (a before-phase event, no output yet).
 */
export type ToolOutputFidelity = "full" | "truncated" | "absent"

/** The enforcement outcome for one harness event. */
export type GateVerdict =
  | {
      action: "allow"
      /**
       * Model-facing context to inject (the Claude Code UserPromptSubmit
       * policy head); absent on every other allow.
       */
      context?: string
    }
  | { action: "block"; message: string; gate?: string }
  | { action: "ask"; message: string }

/** The verdict returned when nothing blocked: a shared frozen constant. */
export const ALLOW: GateVerdict = Object.freeze({ action: "allow" })

/**
 * The harness-neutral event envelope. `payload` stays vendor-shaped: the
 * core routes it to the boundary bodies unchanged, so payload coercion
 * remains each boundary's own fail-open concern.
 */
export type HarnessEvent =
  | { kind: "session"; sessionReason: SessionReason; payload: unknown }
  | {
      kind: "tool"
      phase: "before" | "after"
      toolName: string
      toolOutputFidelity: ToolOutputFidelity
      payload: unknown
    }
  | { kind: "permission"; payload: unknown }

/**
 * Routes one session-surface event to its hook body (the factory wraps each
 * body in the fail-open guard with the canonical journal labels).
 * @param ctx The shared per-setup context.
 * @param event The session event (reason + vendor payload).
 * @returns The allow verdict (session surfaces never gate).
 */
function handleSessionEvent(
  ctx: TurnstileContext,
  event: Extract<HarnessEvent, { kind: "session" }>,
): GateVerdict {
  const hooks = createSessionHooks(ctx)
  const reason = event.sessionReason
  if (reason === "prompt") hooks.prompt(event.payload as PromptHookProperties)
  else if (reason === "generate") hooks.generate(event.payload as GenerateDraft)
  else if (reason === "context") hooks.context(event.payload as GenerateDraft)
  else hooks.compaction(event.payload as CompactionDraft)
  return ALLOW
}

/**
 * Routes one tool-surface event. A before-phase block (the boundary's
 * deliberate `BlockError`) becomes a block verdict carrying the message and
 * the blocking gate's audit name; any other before-phase error propagates to
 * the adapter's fail-open tail. After-phase events never gate.
 * @param ctx The shared per-setup context.
 * @param event The tool event (phase + vendor payload).
 * @returns The verdict: allow, or block with the gate message.
 */
async function handleToolEvent(
  ctx: TurnstileContext,
  event: Extract<HarnessEvent, { kind: "tool" }>,
): Promise<GateVerdict> {
  const hooks = createToolHooks(ctx)
  if (event.phase !== "before") {
    await hooks.after(event.payload as ToolHookEvent)
    return ALLOW
  }
  try {
    await hooks.before(event.payload as ToolHookEvent)
  } catch (e) {
    if (e instanceof BlockError) return { action: "block", message: e.message, gate: e.cause }
    throw e
  }
  return ALLOW
}

/**
 * Routes one permission-evaluate event. The evaluate arms express an ask by
 * mutating the payload's `effect` in place (the host reads it directly), so
 * the verdict mirrors that mutation for adapters that need it.
 * @param ctx The shared per-setup context.
 * @param event The permission event (vendor payload).
 * @returns An ask verdict when the arm forced one, allow otherwise.
 */
function handlePermissionEvent(
  ctx: TurnstileContext,
  event: Extract<HarnessEvent, { kind: "permission" }>,
): GateVerdict {
  const pe = (event.payload ?? {}) as PermissionEvaluateEvent
  createPermissionHooks(ctx).evaluate(pe)
  if (pe.effect === "ask")
    return { action: "ask", message: typeof pe.message === "string" ? pe.message : "" }
  return ALLOW
}

/**
 * The core dispatcher: routes one harness event to its boundary body and
 * returns the verdict. An unrecognized kind journals and allows (fail-open):
 * a vendor adapter mapping a new host surface must never take the session
 * down.
 * @param ctx The shared per-setup context (config, journaler, ledger, gates).
 * @param event The harness event to enforce.
 * @returns The enforcement verdict.
 */
export async function handleHarnessEvent(
  ctx: TurnstileContext,
  event: HarnessEvent,
): Promise<GateVerdict> {
  if (event.kind === "session") return handleSessionEvent(ctx, event)
  if (event.kind === "tool") return handleToolEvent(ctx, event)
  if (event.kind === "permission") return handlePermissionEvent(ctx, event)
  ctx.journaler.journal({
    type: "error",
    error: `harness event: unknown kind ${String((event as { kind?: unknown }).kind)}`,
  })
  return ALLOW
}
