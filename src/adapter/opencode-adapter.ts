/**
 * @fileoverview OpenCode vendor adapter: maps the OpenCode v2 hook payloads
 * (execute.before/after, session prompt/generate/context/compaction,
 * permission.evaluate) onto the host-free `HarnessEvent` envelope and maps
 * `GateVerdict`s back to host outcomes (the sanctioned `BLOCKED by turnstile:`
 * throw, forced asks, mutated drafts). The fail-open try/catch tail for the
 * tool before-phase lives here per the hook contract: internal errors are
 * journaled and the tool proceeds; only a deliberate block verdict throws.
 */

import { BlockError } from "../gates/gates.ts"
import { handleHarnessEvent } from "./core.ts"
import type { GateVerdict, HarnessEvent, SessionReason, ToolOutputFidelity } from "./core.ts"
import type { TurnstileContext } from "../hooks/hooks-core.ts"
import type { ToolHookEvent, ToolResult } from "../util/types.ts"

/**
 * Classifies the output fidelity of an after-phase tool result: a result
 * carrying model-visible text (the v1 `output` string or the structured
 * `content` blocks) is `full`; anything else (a missing or hostile result
 * shape) is `truncated`. Defensive by design: a hostile result whose getters
 * throw classifies as `truncated` instead of throwing out of the adapter.
 * @param result The host tool result (lenient at the wire).
 * @returns The fidelity classification.
 */
function outputFidelity(result: ToolResult | undefined): ToolOutputFidelity {
  try {
    return result && (result.output !== undefined || result.content !== undefined)
      ? "full"
      : "truncated"
  } catch {
    return "truncated"
  }
}

/**
 * Builds the harness tool event for one OpenCode tool-hook payload. The
 * after-phase fidelity is a lazy getter: the boundary bodies classify the
 * result themselves and pin the exact number of payload reads (a hostile
 * getter changes what it returns between reads), so the adapter must not
 * touch the result during dispatch; the classification runs only if a
 * consumer reads the envelope field. Exported for envelope-mapping tests.
 * @param phase The hook phase.
 * @param event The host payload (lenient at the wire).
 * @returns The harness envelope.
 */
export function harnessToolEvent(phase: "before" | "after", event: ToolHookEvent): HarnessEvent {
  const envelope: HarnessEvent = {
    kind: "tool",
    phase,
    toolName: typeof event?.tool === "string" ? event.tool : "",
    toolOutputFidelity: "absent",
    payload: event,
  }
  if (phase === "after") {
    Object.defineProperty(envelope, "toolOutputFidelity", {
      enumerable: true,
      get: () => outputFidelity(event?.result),
    })
  }
  return envelope
}

/**
 * Builds the harness session event for one OpenCode session-hook payload.
 * @param sessionReason The session hook that fired.
 * @param payload The host payload (lenient at the wire).
 * @returns The harness envelope.
 */
function harnessSessionEvent(sessionReason: SessionReason, payload: unknown): HarnessEvent {
  return { kind: "session", sessionReason, payload }
}

/**
 * execute.before body: routes the payload through the core and applies the
 * verdict. A block verdict throws the deliberate `BlockError` (unless a
 * user-typed gate suspension suppresses it: journaled, tool proceeds); any
 * core error journals and the tool proceeds (fail-open).
 * @param ctx The shared per-setup context (journaler, ledger).
 * @param event The host execute.before payload.
 * @throws The deliberate gate block error when the verdict blocks and no
 *     suspension suppresses it.
 */
export async function openCodeToolBefore(
  ctx: TurnstileContext,
  event: ToolHookEvent,
): Promise<void> {
  let verdict: GateVerdict
  try {
    verdict = await handleHarnessEvent(ctx, harnessToolEvent("before", event))
  } catch (e) {
    ctx.journaler.journal({ type: "error", error: `tool.execute.before: ${e}` })
    return
  }
  if (verdict.action !== "block") return
  const block = new BlockError(verdict.message, verdict.gate)
  // Gate suspension: a user-typed `TURNSTILE OFF:` suppresses every
  // deliberate block (journaled, tool proceeds); otherwise rethrow.
  if (ctx.suspendBlock(event, block)) return
  throw block
}

/**
 * execute.after body: routes the payload through the core. The after phase
 * never gates; the boundary bodies journal their own failures (fail-open).
 * @param ctx The shared per-setup context.
 * @param event The host execute.after payload.
 */
export async function openCodeToolAfter(
  ctx: TurnstileContext,
  event: ToolHookEvent,
): Promise<void> {
  await handleHarnessEvent(ctx, harnessToolEvent("after", event))
}

/**
 * Builds the OpenCode session-surface hook bodies, each delegating through
 * the core (the boundary factory inside wraps every body in the fail-open
 * guard with the canonical journal labels).
 * @param ctx The shared per-setup context.
 * @returns The prompt, generate, context, and compaction hook bodies.
 */
export function openCodeSessionHooks(ctx: TurnstileContext): {
  prompt(properties: unknown): Promise<void>
  generate(draft: unknown): Promise<void>
  context(draft: unknown): Promise<void>
  compaction(draft: unknown): Promise<void>
} {
  const body =
    (sessionReason: SessionReason) =>
    async (payload: unknown): Promise<void> => {
      await handleHarnessEvent(ctx, harnessSessionEvent(sessionReason, payload))
    }
  return {
    prompt: body("prompt"),
    generate: body("generate"),
    context: body("context"),
    compaction: body("compaction"),
  }
}

/**
 * permission.evaluate body: routes the payload through the core. The
 * evaluate arms express an ask by mutating the payload in place (the host
 * reads `effect` directly) and never throw (fail-open inside the boundary).
 * @param ctx The shared per-setup context.
 * @param event The host permission evaluate payload (untyped at the wire).
 */
export async function openCodePermissionEvaluate(
  ctx: TurnstileContext,
  event: unknown,
): Promise<void> {
  await handleHarnessEvent(ctx, { kind: "permission", payload: event })
}
