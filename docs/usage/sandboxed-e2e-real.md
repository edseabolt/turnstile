# Sandboxed e2e: the real tier

The live-model tier of the sandboxed e2e suite: endpoint setup, the
assertion contract per phase, version overrides, the `shapes=off` tag,
and the drift guard.

Parent: docs/usage/sandboxed-e2e.md · Children: none · Siblings: markers, install-opencode, install-opencode-clone, install-opencode-agents, install-opencode-skills, install-claude-code, cli, cli-reference, features, configuration, configuration-reference, waivers, approvals-escalation, worked-session, worked-session-continued, field-tested, differential-characterization, sandboxed-e2e

turnstile docs › usage › sandboxed-e2e-real

## Real tier

The real tier runs the identical scenarios with the stub server replaced by
the live oMLX backend: the CLIs point at `E2E_MODEL_ENDPOINT` (claude via
`ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN`, opencode via its provider
config in the scratch HOME). Locally, set the endpoint and, when the
deployment requires it, the key:

```sh
E2E_MODEL_ENDPOINT=http://localhost:8000 \
E2E_MODEL_API_KEY=... \
npm run test:e2e:real
```

Model names are defaults, not constants: `E2E_MODEL_NAME` (default
`GLM-5.3-Flash-oQ6-mtp`, claude's `ANTHROPIC_MODEL`),
`E2E_MODEL_SMALL_NAME` (default `Qwen3.8-Flash-Next-oQ4-mtp`, claude's
`ANTHROPIC_SMALL_FAST_MODEL`), and `E2E_OPENCODE_MODEL` (default
`oQ/GLM-5.3-Flash-oQ6-mtp`, opencode's model id within its `omlx`
provider). Without
`E2E_MODEL_ENDPOINT` the run reports `E2E: SKIPPED
reason=no-model-endpoint` and exits 0: the same path the release job takes
when the oMLX secret is absent.

The real tier asserts enforcement behavior
for whatever the live model does, never model content: the engaged/review
phases assert the verdict capture, and every dispatch phase asserts the
journal pairing invariants: each blocked executor dispatch is backed by a
`blocked`/`no-plan-verdict` row, and each allowed executor dispatch is
backed by a plan-approval row in the journal (so a gate regression that
allows everything fails the phase); a model that never dispatches leaves
the window empty. On the CC resume phase, dispatch rows that all block
despite an approved verdict fail the phase; zero dispatch rows (the model
implemented directly or did not dispatch) print a visible `warn:` line and
pass, since whether a live model dispatches is model behavior, not
enforcement. The stub tier asserts the resume dispatch strictly: its
scripted APPROVE must let the executor dispatch through. An APPROVE is not
guaranteed, and neither is a clean
dispatch: a live model that BLOCKs the toy demo plan, implements directly
instead of dispatching the executor, or re-records the plan during
implementation (legitimately staling the approval) all pass the suite,
because the machinery allowed nothing unapproved. Only the stub tier pins
APPROVE and the surfaced block text, because the stub scripts those
deterministically.

## Version overrides (local only)

The pinned versions in `scripts/e2e/container/versions.json` are defaults,
not constants. Any OpenCode and/or Claude Code version can be requested per
run; the container installs exactly the requested versions for that run:

```sh
# flags
npm run test:e2e:stub -- --claude-version <claude-version> --opencode-version <opencode-version>

# environment equivalents (a flag wins over its env var)
E2E_CLAUDE_VERSION=<claude-version> E2E_OPENCODE_VERSION=<opencode-version> npm run test:e2e:stub
```

The summary line always names the resolved version pair, so an override is
never silent. Overrides are a local-invocation feature: CI jobs (the
on-demand stub workflow and the release job) run pinned to
`versions.json` and accept no overrides.

### shapes=off

A version override that moves the Claude Code version off the pinned minor
line trades payload-shape fidelity for reproducibility. Such a run is
tagged `shapes=off` in the summary line:

```text
E2E: stub PASS scenarios=3 claude=<claude-version> opencode=<opencode-version> shapes=off
```

Under `shapes=off`, shape-specific assertions (the `permission_denials`
absence pin and exact JSON payload fields) are dropped; enforcement
assertions (block message, journal rows, verdict capture, replay) stay, since
they do not depend on payload shapes.

### Drift guard

Before any scenario runs, the runner reads the CLI versions installed inside
the image (one container exec) and fails the run when they do not match the
resolved pair:

```text
e2e: version drift in turnstile-e2e:claude-<claude-version>-opencode-<opencode-version>: claude installed <installed> != resolved <resolved>
```

This catches a stale cached image whose contents drifted from its tag.
Without an override, the same guard is the drift behavior: an installed CLI
off the pinned line fails the run.
