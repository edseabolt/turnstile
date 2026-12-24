# The `{plugin}` anchor sink contract

How to point `tamperEvidence.anchor` at an external anchor store: a module
whose default export is a factory returning a publish/verify sink.

Parent: docs/journal/anchors.md · Children: none · Siblings: file-layout, entry-types, rotation, retention, replay, evidence, evidence-badge, chain, chain-verification, anchors, migration

turnstile docs › journal › anchors-plugin-sink

The external sink form is selected alone or mixed with builtins. `options`
is passed through to the plugin factory verbatim.

```jsonc
{
  "tamperEvidence": {
    "enabled": true,
    "anchor": [
      "session-state",
      { "plugin": "./my-anchor-sink.mjs", "options": { "bucket": "turnstile-anchors" } },
    ],
  },
}
```

A plugin sink is a module (resolved by lazy `import()`, so relative paths
resolve against the config file) whose **default export is a factory**:

```js
// my-anchor-sink.mjs, a minimal example: a second host-domain store.
import * as fs from "node:fs"

export default function factory({ config }) {
  // config is the `options` object verbatim: { bucket: "…" } above.
  const file = `${config.bucket}.anchors.jsonl`
  return {
    id: "my-anchor", // string, appears in verdicts
    trustDomain: "external", // "host" | "repo" | "external"
    publish(ref) {
      fs.appendFileSync(file, JSON.stringify(ref) + "\n")
    },
    verify(ref) {
      // Return { status: "ok", anchoredAt } when this store vouches for
      // the ref, { status: "missing", detail } when it holds nothing for
      // it, or { status: "mismatch", detail } when it holds a differing
      // root/head for the same source#epoch.
    },
  }
}
```

The factory is called once at setup with `{ config: <the configured
`options` object> }`. Its returned sink is shape-checked: a string `id`, a
`trustDomain` in the union, and callable `publish`/`verify`. Both may be
async: `publish(ref)` receives the anchor ref `{sink, source, epoch,
root, head, ts}`; `verify(ref)` returns an `AnchorVerdict`. Every
failure path degrades fail-open: a failed import, a non-function default
export, a factory throw, or a malformed sink each become a journaled
`anchor-sink:` warning and the entry is skipped, never a boot failure.

A plugin specifier is code the host executes, so only point `plugin:` at
modules you trust as much as turnstile itself (the same caveat the sink
selection carries).
