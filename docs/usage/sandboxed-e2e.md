# Sandboxed e2e suite

`npm run test:e2e:stub` and `npm run test:e2e:real` drive the turnstile
enforcement machinery end to end inside a container image with both harness
CLIs (`claude`, `opencode`) installed at pinned versions. The suite asserts
enforcement machinery only (gate blocks, journal rows, verdict capture,
replay), never model content.

Parent: docs/usage.md · Children: sandboxed-e2e-real · Siblings: markers, install-opencode, install-opencode-clone, install-opencode-agents, install-opencode-skills, install-claude-code, cli, cli-reference, features, configuration, configuration-reference, waivers, approvals-escalation, worked-session, worked-session-continued, field-tested, differential-characterization

turnstile docs › usage › sandboxed-e2e

## Tiers

| Tier | Model                         | When it runs                                                                                                                                                                                               |
| ---- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| stub | Scripted responses (hermetic) | On demand: the Actions tab, `gh workflow run e2e.yml`, or locally. Never part of the PR pipeline and not a required check.                                                                                 |
| real | Live oMLX endpoint            | Release tags only (the `e2e-real` job in `release.yml`), with the endpoint and key from repo secrets. Also runnable locally against a reachable oMLX backend (see [the real tier](sandboxed-e2e-real.md)). |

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

## Summary markers

The runner prints one summary line, mirroring the probe suite's contract:

```text
E2E: stub PASS scenarios=3 claude=<claude-version> opencode=<opencode-version>
E2E: stub FAIL scenarios=3 claude=<claude-version> opencode=<opencode-version> failed=1
E2E: DRY-RUN tier=stub scenarios=3 claude=<claude-version> opencode=<opencode-version>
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

The real tier's endpoint setup, the assertion contract per phase, the
version overrides, the `shapes=off` tag, and the drift guard live in
[sandboxed-e2e-real](sandboxed-e2e-real.md).
