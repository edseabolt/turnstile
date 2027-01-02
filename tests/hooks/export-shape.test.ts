/**
 * @fileoverview Export-shape tests: the module shape the OpenCode host
 * loads, the factory alias, and journal rotation mechanics.
 */

import { test } from "node:test"
import assert from "node:assert/strict"

import turnstileModule, { turnstile } from "../../opencode/turnstile.ts"

/** The default export must have exactly the keys id, server, setup, with id "turnstile". */
test("default export has the frozen plugin shape", () => {
  assert.deepEqual(Object.keys(turnstileModule).sort(), ["id", "server", "setup"])
  assert.equal(turnstileModule.id, "turnstile")
  assert.equal(typeof turnstileModule.setup, "function")
})

/** The legacy v1 server shim must resolve to an empty object. */
test("server is a legacy shim returning an empty object", async () => {
  assert.deepEqual(await turnstileModule.server(), {})
})

/** The named factory export `turnstile` must remain a function. */
test("the named factory export is a function", () => {
  assert.equal(typeof turnstile, "function")
})

/** The gates composition module must expose exactly BlockError and createGates at runtime. */
test("gates.ts exposes only BlockError and createGates at runtime", async () => {
  const mod = await import("../../src/gates/gates.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["BlockError", "createGates"])
})

/**
 * The shared gates leaf must expose the block error, the two waiver-semantics
 * helpers both gate families import, and the pure journal-entry composers
 * (the gate composers plus the observe-mode admission-stamp, suppressed-block
 * audit, and summary marker builders).
 */
/**
 * The ledger-registry module must expose exactly the LRU primitives and the
 * registry/credit-trace factories at runtime (the deps/types are erased).
 */
test("ledger-registry.ts exposes the LRU primitives and factories", async () => {
  const mod = await import("../../src/state/ledger-registry.ts")
  assert.deepEqual(Object.keys(mod).sort(), [
    "cap",
    "createCreditTrace",
    "createLedgerRegistry",
    "promote",
  ])
})

test("gates-common.ts exposes the block error, waiver helpers, and composers", async () => {
  const mod = await import("../../src/gates/gates-common.ts")
  assert.deepEqual(Object.keys(mod).sort(), [
    "BlockError",
    "decisionEntry",
    "ensembleIdentityEntry",
    "journalProvWaiver",
    "observeEntry",
    "observeSummaryEntry",
    "reviewerEnsembleEntry",
    "reviewerWaiverCovers",
    "waiverCovers",
    "waiverStateNote",
    "wouldBlockEntry",
  ])
})

/**
 * The gate-messages module must expose exactly the shared gate-message
 * builders at runtime (the EvidenceSearch type is erased).
 */
test("gate-messages.ts exposes the shared gate-message builders", async () => {
  const mod = await import("../../src/gates/gate-messages.ts")
  assert.deepEqual(Object.keys(mod).sort(), [
    "capBlockMessage",
    "loopSuspendedBlockMessage",
    "searchSummary",
    "searchedSessionIds",
    "toolLoopSuspendedMessage",
    "unverifiedBlockMessage",
  ])
})

/**
 * The dispatch-review-gate module must expose exactly the review-gate
 * factory and the shared cap-exhaustion exit at runtime (the
 * DispatchGateState type is erased).
 */
test("dispatch-review-gate.ts exposes the review gate factory", async () => {
  const mod = await import("../../src/dispatch/dispatch-review-gate.ts")
  assert.deepEqual(Object.keys(mod).sort(), [
    "blockWithEscalation",
    "countReviewerEnsemble",
    "createReviewGate",
  ])
})

/**
 * The dispatch-budget module must expose exactly the budget factory and the
 * searched-ID helper at runtime.
 */
test("dispatch-budget.ts exposes the budget factory and search helper", async () => {
  const mod = await import("../../src/dispatch/dispatch-budget.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["createDispatchBudget"])
})

/** The dispatch gates module must expose exactly createDispatchGates at runtime. */
test("gates-dispatch.ts exposes only createDispatchGates at runtime", async () => {
  const mod = await import("../../src/gates/gates-dispatch.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["createDispatchGates"])
})

/**
 * The plans-store module must expose exactly the draft scheme constant, the
 * store helpers, and the scan-cache factory at runtime (the PlansStorePort
 * and PlansScan types are erased).
 */
test("plans-store.ts exposes the store helpers and scan-cache factory", async () => {
  const mod = await import("../../src/gates/plans-store.ts")
  assert.deepEqual(Object.keys(mod).sort(), [
    "DRAFT_SCHEME",
    "PLANNER_DELIVERY_DROPPED",
    "PLANS_DIR",
    "activePlan",
    "approvalRowsForProject",
    "carriesDecomposition",
    "carriesPlanShape",
    "createPlansScanCache",
    "decompositionHeadingIndex",
    "freshRowHoldsPromptPlan",
    "ingestMissingDraftPlan",
    "ingestPlanEcho",
    "ingestStrictDraftPlan",
    "journalPlansUnreadable",
    "mirrorPlanFile",
    "missingDraftTarget",
    "planBodyKeys",
    "planEchoKeys",
    "planEchoTarget",
    "planNameFromHeading",
    "planStoreHoldsPlans",
    "planText",
    "plansDirFor",
    "plansSignature",
    "recordDraftPlan",
    "resolvePlanRowName",
    "scanFromRows",
    "scanWithDraftRows",
    "specKeyOf",
  ])
})

/**
 * The plan-gate-status module must expose exactly the status factory and the
 * shared helpers at runtime (the PlanGateRed type is erased).
 */
test("plan-gate-status.ts exposes the status factory and helpers", async () => {
  const mod = await import("../../src/gates/plan-gate-status.ts")
  assert.deepEqual(Object.keys(mod).sort(), [
    "bindingForScan",
    "contentKeyPlanMatches",
    "createPlanGateStatus",
    "decompFallback",
    "issueNumberPlanMatches",
    "issuePlanMatches",
    "planEchoTextForScan",
    "planGateStages",
    "promptIssueNumbers",
    "promptPlanNames",
    "referencedPlans",
  ])
})

/**
 * The plan-gate-enforce module must expose exactly the enforcement factory
 * and the shared block-message builder at runtime.
 */
test("plan-gate-enforce.ts exposes the enforcement factory and message builder", async () => {
  const mod = await import("../../src/gates/plan-gate-enforce.ts")
  assert.deepEqual(Object.keys(mod).sort(), [
    "createPlanGateEnforce",
    "plannerPlanUnrecordedMessage",
  ])
})

/** The plan gates module must expose exactly createPlanGates at runtime. */
test("gates-plan.ts exposes only createPlanGates at runtime", async () => {
  const mod = await import("../../src/gates/gates-plan.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["createPlanGates"])
})

/**
 * The host-payload delivery module must expose exactly the coercion and
 * classification helpers, the candidate-key tables, and the two ask-message
 * prefixes at runtime.
 */
test("delivery.ts exposes only the delivery helpers and key tables at runtime", async () => {
  const mod = await import("../../src/hooks/delivery.ts")
  assert.deepEqual(Object.keys(mod).sort(), [
    "AGENT_KEYS",
    "DIRECTORY_KEYS",
    "HANDSON_ASK_MESSAGE_PREFIX",
    "LANDING_ASK_MESSAGE_PREFIX",
    "PARENT_KEYS",
    "PLAN_ASK_MESSAGE_PREFIX",
    "asSessionID",
    "classifyDelivery",
    "describeResultShape",
    "isPlainRecord",
    "metadataChildOf",
    "mutateDeliveryText",
    "prependDeliveryText",
    "promptTextOf",
    "readRecordString",
    "shapeOf",
    "stripSyntheticEnvelope",
    "structuredPartsOf",
    "syntheticCompletionOf",
  ])
})

/**
 * The shared hook-state module must expose exactly createHooksCore at
 * runtime (the TurnstileContext interface is type-only and erased).
 */
test("hooks-core.ts exposes only createHooksCore at runtime", async () => {
  const mod = await import("../../src/hooks/hooks-core.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["createHooksCore"])
})

/** The session-surface module must expose exactly its hook factory at runtime. */
test("hooks-session.ts exposes only createSessionHooks at runtime", async () => {
  const mod = await import("../../src/hooks/hooks-session.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["createSessionHooks"])
})

/** The permission-surface module must expose exactly its hook factory at runtime. */
test("hooks-permission.ts exposes only createPermissionHooks at runtime", async () => {
  const mod = await import("../../src/hooks/hooks-permission.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["createPermissionHooks"])
})

/** The tool-surface module must expose exactly its hook factory at runtime. */
test("hooks-tool.ts exposes only createToolHooks at runtime", async () => {
  const mod = await import("../../src/hooks/hooks-tool.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["createToolHooks"])
})

/** The event-surface module must expose exactly its stream starter at runtime. */
test("hooks-events.ts exposes only startEventStream at runtime", async () => {
  const mod = await import("../../src/hooks/hooks-events.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["startEventStream"])
})

/** The config-merge module must expose exactly the default sub-object builders and the merge dispatcher. */
test("config-merge.ts exposes the default sub-object builders and merge dispatcher", async () => {
  const mod = await import("../../src/config/config-merge.ts")
  assert.deepEqual(Object.keys(mod).sort(), [
    "CANONICAL_REVIEWER_AGENT",
    "DEFAULT_CICD_PATH_SOURCES",
    "DEFAULT_COMMIT_FORMAT",
    "defaultAgents",
    "defaultGitGates",
    "defaultSecrets",
    "defaultToolPolicy",
    "isUnknownKeyWarning",
    "mergeAgentsPatch",
    "mergeConfigKey",
    "mergeDecisionLedgerPatch",
    "mergeGitGatesPatch",
    "mergeLoopGuardPatch",
    "mergeScalarKey",
    "mergeSecretsPatch",
    "mergeTamperEvidencePatch",
    "mergeToolPolicyPatch",
  ])
})

/** The config-validate module must expose exactly the scalar validator, the
 *  resolved-config invariants, and the home-pin warning. */
test("config-validate.ts exposes the scalar validator and validateResolved", async () => {
  const mod = await import("../../src/config/config-validate.ts")
  assert.deepEqual(Object.keys(mod).sort(), [
    "BARE_OUTPUT_UNSET",
    "homeLayerWarning",
    "isValidScalar",
    "validateResolved",
  ])
})

/** The gate-marker parsing module must expose exactly the marker parser. */
test("gate-markers-parse.ts exposes only the marker parsers at runtime", async () => {
  const mod = await import("../../src/markers/gate-markers-parse.ts")
  assert.deepEqual(Object.keys(mod).sort(), [
    "parseGateMarkers",
    "parseQuestionMarker",
    "stripEchoedMarkerLines",
  ])
})

/** The state-carry module must expose exactly the fresh-bucket factory and the replay carry merge. */
test("state-carry.ts exposes only newState and mergeAfterReplay at runtime", async () => {
  const mod = await import("../../src/state/state-carry.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["mergeAfterReplay", "newState"])
})

/**
 * The evidence-hits module must expose exactly the hits-operations factory,
 * the per-session ring cap, and the shared evidence journaling gate (the
 * predicate both producers apply) at runtime.
 */
test("evidence-hits.ts exposes the hits factory, the bucket path cap, and the shared gate", async () => {
  const mod = await import("../../src/policy/evidence-hits.ts")
  assert.deepEqual(Object.keys(mod).sort(), [
    "MAX_PATHS_PER_BUCKET",
    "createEvidenceHits",
    "isEvidenceObservation",
  ])
})

/**
 * The tool-hooks-before module must expose exactly the extracted
 * execute.before body at runtime.
 */
test("tool-hooks-before.ts exposes the before hook body", async () => {
  const mod = await import("../../src/hooks/tool-hooks-before.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["toolHooksBefore"])
})

/**
 * The tool-hooks-after module must expose exactly the extracted
 * execute.after body at runtime.
 */
test("tool-hooks-after.ts exposes the after hook body", async () => {
  const mod = await import("../../src/hooks/tool-hooks-after.ts")
  assert.deepEqual(Object.keys(mod).sort(), [
    "PLANNER_DROP_EMPTY",
    "PLANNER_DROP_PLANLESS",
    "recordPlannerPlanDelivery",
    "toolHooksAfter",
  ])
})

/**
 * The permission-evaluate module must expose exactly the extracted evaluate
 * body at runtime.
 */
test("permission-evaluate.ts exposes the permission evaluate body", async () => {
  const mod = await import("../../src/hooks/permission-evaluate.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["permissionEvaluate"])
})

/**
 * The tool-policy-guards module must expose exactly the guards, telemetry,
 * compilers, pure helpers, and gate texts at runtime (interfaces are erased).
 */
test("tool-policy-guards.ts exposes the guard creators and helpers", async () => {
  const mod = await import("../../src/tool-policy/tool-policy-guards.ts")
  assert.deepEqual(Object.keys(mod).sort(), [
    "EVIDENCE_REQUIREMENT",
    "HANDSON_REQUIREMENT",
    "LANDING_REQUIREMENT",
    "compileCommitFormat",
    "compileDenylist",
    "createBashWriteGuards",
    "createCommitGuard",
    "createDenylistGuards",
    "createHandsOnGuard",
    "createLandingGuard",
    "createSecretWriteGuard",
    "createTelemetry",
    "describeCommitMismatch",
    "gitInvocation",
    "guardFailOpen",
    "isPushLanding",
  ])
})

/**
 * The event-stream-handlers module must expose exactly the handler-table
 * factory and the session-end verify sink composition (the EventHandler and
 * AnchorSink types are erased).
 */
test("event-stream-handlers.ts exposes the handler-table factory", async () => {
  const mod = await import("../../src/hooks/event-stream-handlers.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["createEventHandlers", "sessionEndVerifySinks"])
})

/**
 * The session-hook-bodies module must expose exactly the four extracted hook
 * bodies at runtime.
 */
test("hooks-session-bodies.ts exposes the four session hook bodies", async () => {
  const mod = await import("../../src/hooks/hooks-session-bodies.ts")
  assert.deepEqual(Object.keys(mod).sort(), [
    "sessionCompactionBody",
    "sessionContextBody",
    "sessionGenerateBody",
    "sessionPromptBody",
  ])
})

/**
 * The commit-args module must expose exactly the commit argument scanner at
 * runtime (the cluster reader is module-private).
 */
test("commit-args.ts exposes only parseCommitArgs at runtime", async () => {
  const mod = await import("../../src/tool-policy/commit-args.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["parseCommitArgs"])
})

/**
 * The shell-parse module must expose exactly the shared tokenizer pair, the
 * redirect scanner, and the device/fd-target predicate at runtime.
 */
test("shell-parse.ts exposes the tokenizer pair, redirect scanner, and target predicate", async () => {
  const mod = await import("../../src/tool-policy/shell-parse.ts")
  assert.deepEqual(Object.keys(mod).sort(), [
    "isDevOrFdTarget",
    "scanRedirects",
    "splitCommands",
    "tokenizeWords",
  ])
})

/**
 * The context-surface module must expose exactly the concern factory at
 * runtime (the flags/state interfaces are erased).
 */
test("context-surface.ts exposes only createContextSurface at runtime", async () => {
  const mod = await import("../../src/hooks/context-surface.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["createContextSurface"])
})

/**
 * The posture module must expose exactly the transition-type set, the state
 * factory, and the journaler wrap at runtime (the state interface is erased).
 */
test("posture.ts exposes the transition set, state factory, and journaler wrap", async () => {
  const mod = await import("../../src/hooks/posture.ts")
  assert.deepEqual(Object.keys(mod).sort(), [
    "TRANSITION_ENTRY_TYPES",
    "createPostureState",
    "wrapJournalerForPosture",
  ])
})

/**
 * The parent-resolution module must expose exactly the concern factory at
 * runtime (the state interface is erased).
 */
test("parent-resolution.ts exposes only createParentResolution at runtime", async () => {
  const mod = await import("../../src/hooks/parent-resolution.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["createParentResolution"])
})

/**
 * The verdict-capture module must expose exactly the concern factory at
 * runtime (the state interface is erased).
 */
test("verdict-capture.ts exposes only createVerdictCapture at runtime", async () => {
  const mod = await import("../../src/dispatch/verdict-capture.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["createVerdictCapture"])
})

/**
 * The plan-verdict module must expose exactly the concern factory at runtime
 * (the state interface is erased).
 */
test("plan-verdict.ts exposes only createPlanVerdict at runtime", async () => {
  const mod = await import("../../src/dispatch/plan-verdict.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["createPlanVerdict"])
})

/**
 * The dispatch-guard module must expose exactly the concern factory at
 * runtime (the state interface is erased).
 */
test("dispatch-guard.ts exposes only createDispatchGuard at runtime", async () => {
  const mod = await import("../../src/dispatch/dispatch-guard.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["createDispatchGuard", "dispatchStampKey"])
})

/**
 * The bash-write-guard module must expose exactly the concern factory at
 * runtime (the state interface is erased).
 */
test("bash-write-guard.ts exposes only createBashWriteGuard at runtime", async () => {
  const mod = await import("../../src/hooks/bash-write-guard.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["createBashWriteGuard"])
})

/**
 * The evidence-freshness module must expose exactly the stale-evidence
 * check at runtime (the gate-state and journaler types are erased).
 */
test("evidence-freshness.ts exposes only evidenceStaleFor at runtime", async () => {
  const mod = await import("../../src/hooks/evidence-freshness.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["evidenceStaleFor"])
})

/**
 * The prompt-admission module must expose exactly the concern factory at
 * runtime (the state/flags interfaces are erased).
 */
test("prompt-admission.ts exposes only createPromptAdmission at runtime", async () => {
  const mod = await import("../../src/dispatch/prompt-admission.ts")
  assert.deepEqual(Object.keys(mod).sort(), ["createPromptAdmission"])
})
