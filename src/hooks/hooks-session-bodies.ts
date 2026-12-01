/**
 * @fileoverview Session-surface hook bodies: prompt admission (counted on
 * every fire as the dead-channel telemetry key, deduped across the hook +
 * inbox transport paths), the pipeline-agent decoding clamps shared by the
 * generate and context hooks, the primary-turn context body (one-per-boot
 * draft telemetry plus the policy-head/intent-nudge injection into the
 * draft's system array), and the compaction context (the preserve-verbatim
 * instruction plus the live gate snapshot). Extracted from
 * `src/hooks-session.ts`, whose factory wraps the generate, context, and
 * compaction bodies in fail-open try/catch (the prompt body relies on its
 * own inner guard). The bodies are fail-open: their inner
 * try/catch journal every failure, and the registration guard in
 * src/setup.ts catches registration errors.
 */

import { asSessionID } from "./delivery.ts"
import type { TurnstileContext } from "./hooks-core.ts"
import { formatGateSnapshot } from "../state/state.ts"
import { isReviewerAgent } from "../config/reviewers.ts"
import type { CompactionDraft, GenerateDraft, PromptHookProperties } from "../util/types.ts"

/**
 * Applies the pipeline-agent decoding clamps to a generation draft:
 * reviewer and plan-reviewer run at temperature 0 — forced even when the
 * host sent no options object at all, since an early return would otherwise
 * skip the clamp in exactly that case. Executor, test-runner, and debugger
 * clamp to ≤ 0.2 — the clamp also applies when the host sent no temperature,
 * since an unset temperature is whatever the host defaults to, which is
 * exactly what the ≤ 0.2 contract bounds. Shared by the generate and context
 * bodies: on v2.2.x hosts the primary turns ride `session.context`, so the
 * clamps must be registered on both hooks to cover every pipeline stage.
 * @param ctx The shared per-setup context (config, journaler).
 * @param draft The host draft (mutated in place).
 */
function applyClamps(ctx: TurnstileContext, draft: GenerateDraft): void {
  if (!draft) return
  const agent = typeof draft.agent === "string" ? draft.agent : ""
  if (isReviewerAgent(ctx.config.agents, agent) || agent === ctx.config.agents.planReviewer) {
    if (!draft.options) draft.options = {}
    draft.options.temperature = 0
  } else if (
    agent === ctx.config.agents.executor ||
    agent === ctx.config.agents.testRunner ||
    agent === ctx.config.agents.debugger
  ) {
    if (!draft.options) draft.options = {}
    const t = draft.options.temperature
    draft.options.temperature = typeof t === "number" ? Math.min(t, 0.2) : 0.2
  }
}

/**
 * Prompt-hook body: counts the fire (a zero count when the inbox stream
 * admits marks this surface as hook-less — the dead-channel telemetry
 * key) and admits the prompt once across both transport paths.
 * @param ctx The shared per-setup context.
 * @param properties The host prompt-hook payload.
 */
export function sessionPromptBody(ctx: TurnstileContext, properties: PromptHookProperties): void {
  // Count dispatches even when the session id is unusable; a zero
  // count when the inbox stream admits marks this surface as hook-less
  // (the dead-channel telemetry key).
  ctx.bumpPromptFires()
  const sessionID = properties?.sessionID
  if (typeof sessionID === "string") {
    // One prompt is admitted once across both transport paths, deduped
    // by the shared host message id ("" when the host sent none).
    ctx.admitPrompt(
      sessionID,
      properties,
      typeof properties.messageID === "string" ? properties.messageID : "",
    )
  }
}

/**
 * Generate-hook body: applies the decoding clamps (background
 * `Session.generate` calls — goal judge, warming) and journals the
 * one-per-boot draft telemetry. No policy or nudge text lands here:
 * background generations stay clean of governance prose.
 * @param ctx The shared per-setup context.
 * @param draft The host generate-hook draft (mutated in place).
 */
export function sessionGenerateBody(ctx: TurnstileContext, draft: GenerateDraft): void {
  applyClamps(ctx, draft)
  ctx.observeRequestDraft("generate", draft)
}

/**
 * Context-hook body: the primary-turn surface (pre-first-model-call).
 * Applies the decoding clamps (primary turns ride this hook, not
 * generate — registering both repairs the clamp gap), observes the draft
 * once per boot, then injects the policy head + pending nudge into the
 * draft's system array (pure read of ledger state; no enforcement change).
 * @param ctx The shared per-setup context.
 * @param draft The host context-hook draft (mutated in place).
 */
export function sessionContextBody(ctx: TurnstileContext, draft: GenerateDraft): void {
  applyClamps(ctx, draft)
  ctx.observeRequestDraft("context", draft)
  ctx.injectContextPolicy(draft)
}

/**
 * Compaction-hook body: appends the preserve-verbatim instruction, then
 * the concrete gate state from the live ledger alongside it. The bucket
 * is keyed off the parent (child compaction maps to its parent, matching
 * the read-counter keying rule); the lenient payload type means a host
 * that omits `sessionID` falls back to the most-recently-admitted parent,
 * and both paths that yield no bucket degrade to instruction-only
 * (fail-open, no mint, no journal spam). The snapshot is de-tokenized, so
 * it never re-parses.
 * @param ctx The shared per-setup context.
 * @param draft The host compaction-hook draft (mutated in place).
 */
export function sessionCompactionBody(ctx: TurnstileContext, draft: CompactionDraft): void {
  if (!Array.isArray(draft?.system)) return
  draft.system.push({
    type: "text",
    text: "Preserve verbatim: open findings, AC status table, last GATE/VERDICT markers, current worktree/branch paths.",
  })
  // Inject the concrete gate state from the live ledger alongside the
  // instruction: key off the parent bucket (child compaction maps to
  // its parent, matching the read-counter keying rule). The compaction
  // payload is typed leniently, so a host that omits `sessionID` falls
  // back to the most-recently-admitted parent; both paths that yield no
  // bucket degrade to instruction-only (fail-open, no mint, no journal
  // spam). The snapshot is de-tokenized, so it never re-parses.
  const id = asSessionID(draft.sessionID)
  const s = ctx.ledger.peek(ctx.ledger.parentOf(id) || ctx.ledger.lastParent())
  if (s) draft.system.push({ type: "text", text: formatGateSnapshot(s) })
}
