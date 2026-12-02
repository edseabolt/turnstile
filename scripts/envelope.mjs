// Shared JSON output contract for the read-only CLI subcommands.
//
// Every subcommand that supports `--json` prints exactly one JSON document
// on stdout with this shape:
//
//   { "schema": 1, "generatedAt": "<ISO-8601>", "command": "<name>", "data": { ... } }
//
// Contract rules (enforced here and documented in README.md):
//   - `schema` is the contract version. Keys are added only; a rename or
//     removal is a breaking change and bumps `schema`.
//   - Timestamps are ISO-8601 strings; epoch-ms is never emitted.
//   - Collection-valued keys are always present: empty is `[]` (arrays) or
//     `{}` (maps), never `null` and never omitted. Optional single objects
//     (for example `tokenUsage`) emit as `null` when absent so the key set
//     stays stable.
//   - Keys are camelCase.
//   - With `--json`, stdout carries exactly one JSON document; human-facing
//     notices go to stderr. Errors print an error envelope
//     (`{ schema, generatedAt, command, error: { code, message } }`) on
//     stdout with a nonzero exit (1 runtime, 2 usage).
//
// This module is the single source of that shape (DRY): subcommand scripts
// import these helpers instead of building envelopes by hand. It sits in
// scripts/ outside the 100% coverage gate; tests/cli/json-envelope.test.ts
// is the verification vehicle.

/**
 * The envelope contract version. Bump on any breaking key change.
 * @type {number}
 */
export const JSON_SCHEMA_VERSION = 1

/**
 * Builds a success envelope for one command's payload.
 * @param {string} command The subcommand name (for example "stats").
 * @param {unknown} data The command-specific payload.
 * @returns {{ schema: number, generatedAt: string, command: string, data: unknown }}
 *     The envelope document.
 */
export function jsonEnvelope(command, data) {
  return {
    schema: JSON_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    command,
    data,
  }
}

/**
 * Builds an error envelope for one command. The caller exits nonzero
 * (1 for runtime errors, 2 for usage errors).
 * @param {string} command The subcommand name.
 * @param {string} code A stable machine-readable error code ("usage",
 *     "journal-read", "internal").
 * @param {string} message The human-readable error message.
 * @returns {{ schema: number, generatedAt: string, command: string,
 *     error: { code: string, message: string } }} The error envelope.
 */
export function jsonErrorEnvelope(command, code, message) {
  return { ...jsonEnvelope(command, null), error: { code, message } }
}

/**
 * Writes a success envelope for one command's payload to stdout.
 * @param {string} command The subcommand name.
 * @param {unknown} data The command-specific payload.
 * @returns {void}
 */
export function emitJson(command, data) {
  process.stdout.write(`${JSON.stringify(jsonEnvelope(command, data), null, 2)}\n`)
}

/**
 * Writes an error envelope to stdout. The caller exits nonzero afterwards.
 * @param {string} command The subcommand name.
 * @param {string} code A stable machine-readable error code.
 * @param {string} message The human-readable error message.
 * @returns {void}
 */
export function emitJsonError(command, code, message) {
  process.stdout.write(`${JSON.stringify(jsonErrorEnvelope(command, code, message), null, 2)}\n`)
}
