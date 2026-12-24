# Turnstile: Documentation map

The map for turnstile's documentation: the three section hubs, the pointers
beyond them, and the navigation contract every card under `docs/` follows.

Parent: none (this file is the root) · Children: architecture, usage, journal · Siblings: none

turnstile docs › index

## Section hubs

| Hub                                       | What it covers                                                                                                                                                                                   |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`docs/architecture.md`](architecture.md) | How turnstile works inside: gates, hooks, persistence, policy injection, the Claude Code adapter.                                                                                                |
| [`docs/usage.md`](usage.md)               | Day-to-day use: installing, configuration, opt-in features, waivers, the CLI.                                                                                                                    |
| [`docs/journal.md`](journal.md)           | The journal: entry types, replay, retention, tamper evidence, evidence badges.                                                                                                                   |
| Pointers beyond the hubs                  | [`docs/modules.md`](modules.md) is the authoritative module map (every file under `src/` with its responsibility); [SECURITY.md](../SECURITY.md) covers journal sensitivity and the trust model. |

## Navigation contract

Every card under `docs/` carries a `Parent` / `Children` / `Siblings` nav
line and a breadcrumb line, so a reader or an agent can walk the tree from
any card without a search index. Children lists a card's direct children; a
hub's Children lists the section's descendants; Siblings lists the card's
section peers. Start here, or search `docs/` for the
topic; each hub lists its section files in its Contents table, and each
section file links back to its hub.
