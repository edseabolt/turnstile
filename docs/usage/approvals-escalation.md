# Plan approvals and escalation

How you approve a plan from your own prompt, how the repeat-attempt
escalation ladders work, and when plan edits invalidate an approval.

Parent: docs/usage.md · Children: none · Siblings: markers, install-opencode, install-opencode-clone, install-opencode-agents, install-opencode-skills, install-claude-code, cli, cli-reference, features, configuration, configuration-reference, waivers, worked-session, worked-session-continued, field-tested, differential-characterization, sandboxed-e2e, sandboxed-e2e-real

turnstile docs › usage › approvals-escalation

### Prompt-channel approval

Put `PLAN APPROVED:` in your prompt to approve the plan the same way a
plan-reviewer `VERDICT: APPROVE` would; it records human provenance and
replays across restart like a reviewer verdict.

### Permission-prompt escalation

Repeat-attempt escalation of the landing and hands-on gates is controlled by
`escalation` (`"block"`, the default, or `"ask"`):

- **`block` (default): ask-first with block fallback.** The repeat attempt
  arms the same one-shot latch and forces the host permission ask exactly as
  under `"ask"`: reply `always` (released for the task), `once` (one
  dispatch/edit), or `reject` (gate stays red). The block-throw with the
  stop-and-report instruction is only the fallback for the no-human cases:
  when no one answers the ask, or when a re-arm inside the ask-latch TTL
  journals no second ask row and re-blocks instead, while the already-armed
  latch still forces the ask. (Same-tick dedupe collapses parallel tool
  batches that escalate together into one ask row.) Release also flows via
  a user-authored prompt marker (`USER WAIVER:` for hands-on / dispatch
  gates, `PLAN APPROVED:` for the plan gate) or an earned reviewer
  `VERDICT: APPROVE` (landing).
- **`ask`: interactive ladder.** Identical ask-first behavior: the repeat
  attempt arms a one-shot latch and forces the host permission ask with the
  same `always`/`once`/`reject` replies, with the same TTL dedupe and
  block fallback.

The plan-gate escalation (the first executor dispatch when no plan approval
holds) follows the `escalation` mode: under `"block"` (the default) the
dispatch blocks with the stop-and-report instruction and release flows via
`PLAN APPROVED:` or a waiver; under `"ask"` it surfaces the permission
prompt. It is not part of the landing/hands-on ladder.

> **Warning: auto-accept voids the human decision point.** If the host
> answers permission asks automatically (`session.permissions:
"autoaccept"` in `~/.config/opencode/cli.json`), the landing/hands-on
> ask latches (both `escalation` modes) and the ensemble's human release
> are all answered without you: the landing gate degrades to a two-push
> delay and, under `"ask"`, the plan gate degrades to a one-block
> delay. Turnstile
> assumes a human actually answers; this is one reason the default is
> `"block"`. `opencode-turnstile status` prints an
> advisory when it detects the setting.

### Parent hands-on edits

You normally never edit files from your own prompt; the pipeline does the
work. If the parent session (the one you type into) tries a `write` or
`edit` itself, the always-on hands-on gate steps in:

- The **first** parent edit of a task is refused with
  `BLOCKED by turnstile: parent-session write/edit requires the pipeline…`.
- The **repeat** attempt arms a one-shot ask latch and escalates to an
  interactive permission ask through OpenCode's permission surface in BOTH
  `escalation` modes (the block-throw is only the no-human fallback). Reply
  `always` to release the gate for the rest of the task, `once` to release
  exactly the one edit in flight, or `reject` to keep the gate red; the
  next attempt re-blocks (a within-window re-arm after a reject throws
  instead of re-asking). The gate also releases on a `USER WAIVER:`
  ([waivers](waivers.md))
  or a hands-on release carried from a prior session.
- A `USER WAIVER:` in your prompt whose scope covers the `executor` stage
  also releases the gate. Plan approval does **not**: approving the plan
  tells turnstile the executor may start, not that the parent may edit.
- A new user prompt resets the gate: the block count and any `always`
  release start over.

The gate covers the parent session and every non-pipeline subagent;
only the pipeline's own agents (executor and friends) are exempt, because
their writes are the pipeline's work.

If you genuinely want one-off hands-on fixes, reply `once` per edit, or
scope a `USER WAIVER: executor` for a task of small direct tweaks.

### Stale approvals

Plan edits invalidate approvals: a bound approval (recorded for a specific
plan file) is dropped only by that plan's own content change or removal
(`plan-edited` / `plan-missing`, journaled STALE); unbound approvals stamp a
path-free whole-directory signature, so any plan-file change drops them
loudly the same way (`signature-mismatch`). The unbound stamp is journaled
with the APPROVE entry, so a plan edited while the process was down
invalidates the restored approval on its first dispatch.

Waiver lifecycle and capture live in [waivers](waivers.md).
