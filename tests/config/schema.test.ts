/**
 * @fileoverview Schema drift defenses: `schemas/turnstile.schema.json` is a
 * hand-written editor artifact outside the coverage gate, so these tests pin
 * it to the runtime source of truth — the draft URI, the exact key sets of
 * `defaultConfig()` (top-level, minus the editor-convention `$schema` key,
 * and nested), the per-key JSON types against
 * `typeof` the runtime defaults (recursively), the enum unions, and a
 * structural subset check that every example-config key has a schema property.
 * A future key-add is a one-line schema fix, surfaced by the failure message.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"

import { defaultConfig } from "../../src/config/config.ts"

/** One node of the schema's `properties` object. */
interface SchemaNode {
  type?: string
  enum?: string[]
  properties?: Record<string, SchemaNode>
  oneOf?: SchemaNode[]
}

const schema = JSON.parse(
  readFileSync(new URL("../../schemas/turnstile.schema.json", import.meta.url), "utf8"),
) as {
  $schema: string
  additionalProperties: boolean
  properties: Record<string, SchemaNode>
}

/** Maps a JSON Schema type to the `typeof` a runtime value of that shape has. */
function jsType(schemaType: string): string {
  if (schemaType === "integer") return "number"
  if (schemaType === "array") return "object"
  return schemaType
}

/** Recursively asserts every schema property has a same-typed runtime value,
 *  descending into nested objects (agents, toolPolicy, gitGates). */
function assertTypesMatch(name: string, props: Record<string, SchemaNode>, runtime: unknown): void {
  assert.ok(
    runtime !== null && typeof runtime === "object" && !Array.isArray(runtime),
    `${name} runtime default must be an object`,
  )
  const rec = runtime as Record<string, unknown>
  for (const [key, node] of Object.entries(props)) {
    if (key === "$schema") continue // editor convention, not a runtime key
    assert.ok(key in rec, `${name}.${key} exists at runtime`)
    // A oneOf node (e.g. tamperEvidence.anchor) has no top-level type: the
    // variant whose declared type matches the runtime value is asserted.
    const effective = node.oneOf
      ? (node.oneOf.find((v) => v.type !== undefined && jsType(v.type) === typeof rec[key]) ?? node)
      : node
    const effType = effective.type ?? ""
    assert.equal(
      jsType(effType),
      typeof rec[key],
      `${name}.${key}: schema type ${effType} matches runtime ${typeof rec[key]}`,
    )
    if (effective.properties) assertTypesMatch(`${name}.${key}`, effective.properties, rec[key])
  }
}

/** (8) The schema is draft 2020-12 and disables additionalProperties. */
test("schema is draft 2020-12 with additionalProperties disabled", () => {
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema")
  assert.equal(schema.additionalProperties, false)
})

/**
 * Keys `defaultConfig()` still carries for the file-backend machinery but
 * that are not user-configurable anymore: the schema and the shipped example
 * drop them, and the merge layer rejects user patches for all but
 * `journalPerSession` (still honored until the file sinks are deleted).
 */
const NON_USER_FACING_KEYS = [
  "journalPerSession",
  "journalMaxBytes",
  "journalMaxGenerations",
  "journalArchiveGenerations",
  "journalRotateEveryEntries",
]

/** (9) Top-level and nested property names are exactly the `defaultConfig()`
 *  key sets (sorted compare), minus the non-user-facing journal scalars. */
test("schema property names match the defaultConfig key sets exactly", () => {
  const cfg = defaultConfig({})
  const schemaKeys = Object.keys(schema.properties).filter((k) => k !== "$schema")
  const runtimeKeys = Object.keys(cfg).filter((k) => !NON_USER_FACING_KEYS.includes(k))
  assert.deepEqual(schemaKeys.sort(), runtimeKeys.sort(), "top-level key set")
  assert.deepEqual(
    Object.keys(schema.properties.agents!.properties!).sort(),
    Object.keys(cfg.agents).sort(),
    "agents key set",
  )
  assert.deepEqual(
    Object.keys(schema.properties.toolPolicy!.properties!).sort(),
    Object.keys(cfg.toolPolicy).sort(),
    "toolPolicy key set",
  )
  assert.deepEqual(
    Object.keys(schema.properties.gitGates!.properties!).sort(),
    Object.keys(cfg.gitGates).sort(),
    "gitGates key set",
  )
  assert.deepEqual(
    Object.keys(schema.properties.decisionLedger!.properties!).sort(),
    Object.keys(cfg.decisionLedger).sort(),
    "decisionLedger key set",
  )
  assert.deepEqual(
    Object.keys(schema.properties.loopGuard!.properties!).sort(),
    Object.keys(cfg.loopGuard).sort(),
    "loopGuard key set",
  )
  assert.deepEqual(
    Object.keys(schema.properties.secrets!.properties!).sort(),
    Object.keys(cfg.secrets).sort(),
    "secrets key set",
  )
})

/** (10) Each property's declared JSON type matches `typeof` the runtime
 *  default (recursively for the nested objects), and the enum lists match the
 *  literal unions. */
test("schema property types and enums match the runtime defaults recursively", () => {
  const cfg = defaultConfig({})
  assertTypesMatch("$", schema.properties, cfg)
  assert.deepEqual(
    schema.properties.gateEvidence!.enum,
    ["enforce", "flag", "off"],
    "gateEvidence enum",
  )
  assert.deepEqual(
    schema.properties.reviewEnsemble!.enum,
    ["enforce", "advise"],
    "reviewEnsemble enum",
  )
})

/** (11) Every key in the example config (top-level and nested) has a matching
 *  schema property — a structural subset check. */
test("every key in the example config exists in the schema properties", () => {
  const example = JSON.parse(
    readFileSync(new URL("../../examples/turnstile.example.json", import.meta.url), "utf8"),
  ) as Record<string, unknown>
  for (const [key, value] of Object.entries(example)) {
    assert.ok(key in schema.properties, `example key ${key} has a schema property`)
    // Descend into the three nested objects (agents, toolPolicy, gitGates).
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const nestedSchema = schema.properties[key]?.properties
      assert.ok(nestedSchema, `nested example key ${key} has schema sub-properties`)
      for (const nestedKey of Object.keys(value as Record<string, unknown>)) {
        assert.ok(
          nestedKey in nestedSchema,
          `example key ${key}.${nestedKey} has a schema property`,
        )
      }
    }
  }
})

/**
 * A fake config store over one DB-layer row: the minimal reader shape
 * `loadConfig`'s DB layer consumes.
 * @param rows The rows to serve.
 * @returns The reader.
 */
function fakeReader(rows: Array<{ key: string; value: string }>): {
  configRows(
    scope: string,
  ): Array<{ scope: string; key: string; value: string; layer: string; updatedAt: string }>
} {
  return {
    configRows: (scope) =>
      scope === "user"
        ? rows.map((r) => ({
            scope: "user",
            key: r.key,
            value: r.value,
            layer: "db",
            updatedAt: "2026-01-01T00:00:00.000Z",
          }))
        : [],
  }
}

/** (12) A `home` row in the DB config layer is a validation error, never
 *  honored: the bootstrap-circularity pin keeps the home resolvable from the
 *  defaults and `TURNSTILE_HOME` only. */
test("a home row in the DB config layer is a validation error, never honored", async () => {
  const { homeLayerWarning } = await import("../../src/config/config-validate.ts")
  const { loadConfig } = await import("../../src/config/config.ts")
  const root = mkdtempSync(path.join(tmpdir(), "turnstile-homepin-"))
  const env = {
    TURNSTILE_HOME: path.join(root, "home"),
    TURNSTILE_CONFIG: path.join(root, "absent.json"),
    TURNSTILE_PROJECT_CONFIG: path.join(root, "absent-project.json"),
  }
  // The validator's wording is the single source of the pin's message.
  assert.match(homeLayerWarning("db"), /validation error/)
  assert.match(homeLayerWarning("db"), /never honored/)
  const { config, warnings } = loadConfig(
    env,
    undefined,
    process.cwd(),
    fakeReader([
      { key: "home", value: JSON.stringify("/tmp/pinned-by-db") },
      { key: "trace", value: "false" },
    ]),
  )
  assert.equal(config.home, env.TURNSTILE_HOME, "the db home row is not honored")
  assert.equal(config.trace, false, "the other db rows still apply")
  assert.ok(
    warnings.includes(homeLayerWarning("db")),
    "the home row is flagged as a validation error",
  )
})
