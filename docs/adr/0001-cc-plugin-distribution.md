# ADR 0001: Claude Code plugin distribution via `--plugin-dir`

## Status

Accepted (2026-12). Decided before any Claude Code plugin artifact was
published.

## Context

The Claude Code adapter ships as a plugin directory (`claude-code/` with
`.claude-plugin/plugin.json`, `hooks/hooks.json`, and rendered `agents/`).
Claude Code can load such a directory two ways: a published marketplace
plugin, or a local directory via `--plugin-dir`.

## Decision

Distribute via `--plugin-dir` pointing at the repository's `claude-code/`
directory (or an installed copy of it). Do not publish a marketplace in v1.

## Rationale

The repository is zero-runtime-dependency and has no publish infrastructure.
A marketplace adds registry review, versioning, and a publishing surface
before the adapter has demonstrated the live-session acceptance criterion
from issue #173. A local plugin directory needs none of that and works from
a source checkout.

## Trigger for revisiting

Revisit when external users need to install without a repository checkout,
or when the D4 sandboxed e2e lands and a pinned-version distribution becomes
worth its publishing cost.
