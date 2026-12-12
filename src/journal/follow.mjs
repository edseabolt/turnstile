/**
 * Journal follow: the durable tail consumer over the storage port. A named
 * cursor reads the journal's entries in append order across restarts: the
 * resume point is the port's opaque monotonic cursor token, persisted
 * through `saveFollowCursor` / `getFollowCursor` after each delivered batch
 * (at-least-once delivery: the persist lands after the batch is handed to
 * the consumer, so a crash before it redelivers that batch on the next
 * run). `harness: ""` follows every harness; a set harness filters the
 * batches to that harness's rows.
 *
 * Plain JS with JSDoc types (the `schema.mjs`/`db-store.mjs` pattern): the
 * inline CLI subcommand runs under plain node without type stripping, so
 * the shared follow loop cannot sit in a `.ts` module.
 */

/**
 * Waits for the next poll without pinning the host timer API.
 * @param {number} ms The wait in milliseconds.
 * @returns {Promise<void>} The resolved wait.
 */
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Reads the persisted resume point for one named cursor, or null when the
 * cursor has never been persisted.
 * @param {import("./store.ts").JournalStore} store The storage port.
 * @param {string} name The cursor name.
 * @param {string} harness The harness scope ('' for global follow).
 * @returns {string | null} The persisted cursor token, or null.
 */
function resumeCursor(store, name, harness) {
  const saved = store.getFollowCursor(name, harness)
  return saved === null ? null : saved.cursor
}

/**
 * The options for {@link follow}.
 * @typedef {object} FollowOptions
 * @property {string} name The cursor name (the persistence identity).
 * @property {string} [harness] The harness scope; '' (the default) follows
 *     every harness, a set harness filters to that harness's rows.
 * @property {number} [batchMs] The poll interval in milliseconds when no
 *     new entries are available (default 1000; a zero or negative value
 *     falls back to the default).
 * @property {boolean} [once] Deliver at most one batch and return.
 * @property {number} [batchSize] The maximum entries per batch (default
 *     200; the port caps the query, the loop pages through the rest).
 */

/**
 * Clamps the poll interval to a positive value: a zero or negative interval
 * (or a non-number) would busy-spin the empty-poll branch with `wait(0)`,
 * so it falls back to the default.
 * @param {number | undefined} batchMs The requested poll interval.
 * @returns {number} The positive poll interval (default 1000).
 */
function positiveBatchMs(batchMs) {
  return typeof batchMs === "number" && batchMs > 0 ? batchMs : 1000
}

/**
 * Follows the journal from the cursor's persisted resume point, yielding
 * one batch at a time and persisting the resume point when the consumer
 * pulls the batch after a delivered one (or when the `once` loop closes
 * normally). A consumer that abandons the generator mid-batch (breaking
 * out of the loop or `return()`-ing it) leaves the previous cursor
 * current, so the delivered batch redelivers on the next run
 * (at-least-once). The generator never returns on its own while entries
 * keep arriving; a consumer stops it with the `once` option.
 * @param {import("./store.ts").JournalStore} store The storage port.
 * @param {FollowOptions} options The follow options.
 * @returns {AsyncGenerator<import("./store.ts").CursorPage, void, void>}
 *     The delivered batches, oldest first.
 */
export async function* follow(store, options) {
  const name = options.name
  const harness = options.harness ?? ""
  const batchMs = positiveBatchMs(options.batchMs)
  const batchSize = options.batchSize ?? 200
  let cursor = resumeCursor(store, name, harness)
  for (;;) {
    const page = store.entriesAfterCursor(cursor, {
      ...(harness === "" ? {} : { harness }),
      limit: batchSize,
    })
    if (page.entries.length > 0) {
      // At-least-once: the resume point persists only after the batch was
      // delivered (the yield resumed), so a crash mid-batch redelivers it.
      yield page
      if (page.nextCursor !== null) {
        store.saveFollowCursor(name, harness, page.nextCursor, new Date().toISOString())
      }
      cursor = page.nextCursor
      if (options.once === true) return
    } else {
      if (options.once === true) return
      await wait(batchMs)
    }
  }
}
