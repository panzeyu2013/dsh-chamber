/** Bound refreshes when a cached summary outlives its host record. */
export const PURGED_REFRESH_MAX_ATTEMPTS = 3
/** Spacing between convergence attempts (ms). */
export const PURGED_REFRESH_RETRY_MS = 1500

/**
 * Reconcile the tombstone set against the CURRENT raw projection: an id stays
 * tombstoned only while it is still listed AND still absent from the archive set.
 * A row the official refresh dropped needs no suppression, and a re-archived id
 * must never be hidden by a stale tombstone. Self-terminating.
 * @returns the next tombstone list (order preserved).
 */
export function reconcilePurgedRows(
  purged: readonly string[],
  listedIds: ReadonlySet<string>,
  archivedIds: ReadonlySet<string>,
): string[] {
  return purged.filter(id => listedIds.has(id) && !archivedIds.has(id))
}

/**
 * Filter tombstoned ids out of a projection's session rows. Returns the SAME array
 * reference when nothing is filtered, so the producer's content-signature dedupe
 * and the App's identity-preserving commits keep working.
 * @returns the filtered rows (same reference when nothing matched).
 */
export function filterPurgedRows<T extends { sessionId: string }>(
  rows: readonly T[],
  purged: ReadonlySet<string>,
): readonly T[] {
  if (purged.size === 0) return rows
  const next = rows.filter(row => !purged.has(row.sessionId))
  return next.length === rows.length ? rows : next
}

/**
 * Which tombstoned ids are STILL listed in the live official summaries — the
 * convergence check after one `ctx.sessions.refresh()`. Empty means the official
 * client is clean (or the ids are no longer rendered rows).
 * @returns the ids that must trigger another bounded retry.
 */
export function lingeringPurgedIds(purged: readonly string[], listedIds: ReadonlySet<string>): string[] {
  return purged.filter(id => listedIds.has(id))
}
