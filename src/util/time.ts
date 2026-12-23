/**
 * @fileoverview The shared ISO-8601 clock read: one `now()` for the journal,
 * ledger, and adapter write paths, so every stored timestamp carries the same
 * shape.
 */

/**
 * Returns the current time as an ISO-8601 timestamp.
 * @returns The current UTC timestamp, e.g. `2026-10-08T12:00:00.000Z`.
 */
export function now(): string {
  return new Date().toISOString()
}
