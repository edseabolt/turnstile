# Sandboxed e2e suite

`npm run test:e2e:stub` and `npm run test:e2e:real` drive the turnstile
enforcement machinery end to end inside a container image with both harness
CLIs (`claude`, `opencode`) installed at pinned versions. The suite asserts
enforcement machinery only (gate blocks, journal rows, verdict capture,
replay), never model content.

## Tiers

| Tier | Model                         | When it runs                                                                                                                                                              |
| ---- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| stub | Scripted responses (hermetic) | On demand: the Actions tab, `gh workflow run e2e.yml`, or locally. Never part of the PR pipeline and not a required check.                                                |
| real | Live oMLX endpoint            | Release tags only (the `e2e-real` job in `release.yml`), with the endpoint and key from repo secrets. Also runnable locally against a reachable oMLX backend (see below). |

Both tiers run the same three scenarios in-container:

- `install`: clean clone of the mounted branch, `npm run init`,
  `npm run ci:installed`.
- `oc`: the OpenCode pipeline (mechanical block on a false approval claim,
  dormancy allow, verdict capture, replay), evidence read from the journal
  SQLite database in the scratch HOME (`~/.turnstile/turnstile.db`) plus the
  CLI output and exit codes.
- `cc`: the Claude Code adapter (block before approval, surfaced in the CLI
  result and pinned absent from `permission_denials`; plan-reviewer allowed
  while the gate is red; verdict captured to the journal; resumed replay),
  evidence read from the CLI JSON and the journal database.

## Running it

```sh
# stub tier, all scenarios (builds or reuses the pinned image)
npm run test:e2e:stub

# list the scenarios and the resolved version pair, spawn nothing
npm run test:e2e:stub -- --dry-run

# one scenario
npm run test:e2e:stub -- --scenario install

# real tier (needs a live model endpoint; see the skip contract below)
npm run test:e2e:real
```

Requires Docker (OrbStack works: it is Docker-API compatible).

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
reason=no-model-endpoint` and exits 0 — the same path the release job takes
when the oMLX secret is absent. The real tier asserts enforcement behavior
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

## Summary markers

The runner prints one summary line, mirroring the probe suite's contract:

```text
E2E: stub PASS scenarios=3 claude=2.1.334 opencode=2.4.4
E2E: stub FAIL scenarios=3 claude=2.1.334 opencode=2.4.4 failed=1
E2E: DRY-RUN tier=stub scenarios=3 claude=2.1.334 opencode=2.4.4
E2E: SKIPPED reason=no-container-runtime
E2E: SKIPPED reason=no-model-endpoint
```

A dry run never prints a PASS marker: it proves nothing ran, so it prints
the distinct `E2E: DRY-RUN` line instead, naming the runnable-scenario count
and the resolved version pair.

Exit 0 on pass or skip, 1 on fail, 2 on usage error. The skip contract
keeps hosts without the dependency green: no container runtime skips the
run, and the real tier without a model endpoint (`E2E_MODEL_ENDPOINT`)
skips the same way, which is also what the release job does when the oMLX
secret is absent.

## Version overrides (local only)

The pinned versions in `scripts/e2e/container/versions.json` are defaults,
not constants. Any OpenCode and/or Claude Code version can be requested per
run; the container installs exactly the requested versions for that run:

```sh
# flags
npm run test:e2e:stub -- --claude-version 2.2.0 --opencode-version 2.5.0

# environment equivalents (a flag wins over its env var)
E2E_CLAUDE_VERSION=2.2.0 E2E_OPENCODE_VERSION=2.5.0 npm run test:e2e:stub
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
E2E: stub PASS scenarios=3 claude=2.2.0 opencode=2.4.4 shapes=off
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
e2e: version drift in turnstile-e2e:claude-2.1.334-opencode-2.4.4: claude installed 2.0.77 != resolved 2.1.334
```

This catches a stale cached image whose contents drifted from its tag.
Without an override, the same guard is the drift behavior: an installed CLI
off the pinned line fails the run.
