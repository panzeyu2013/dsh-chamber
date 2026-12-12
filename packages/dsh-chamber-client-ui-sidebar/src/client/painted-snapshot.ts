/**
 * Painted-gate SNAPSHOT rule (pure, no React): the single place that decides which value a
 * gated shell render may see. Visible shells read the live store; hidden shells keep the last
 * visible snapshot, so a publish while hidden cannot re-render them. On reveal the live value
 * is returned by the SAME read, which is why the projection needs no deferred flush.
 */

/** Boxed frozen value: `undefined` is a VALID snapshot (an unpublished panel axis, an
 *  empty reading seat), so absence of the box — not an undefined value — means "never seen". */
export interface PaintedSnapshotBox<T> {
  readonly value: T
}

/**
 * @param painted - whether this shell is on screen.
 * @param lastVisible - ref holding the last value read while painted.
 * @param read - live snapshot reader (must return a STABLE identity while the store is
 *   unchanged, i.e. the usual useSyncExternalStore snapshot contract).
 * @returns the snapshot this shell must render.
 */
export function paintedSnapshot<T>(
  painted: boolean,
  lastVisible: { current: PaintedSnapshotBox<T> | undefined },
  read: () => T,
): T {
  const previous = lastVisible.current
  if (!painted && previous !== undefined) return previous.value
  const value = read()
  // Render-phase ref write, intentional: it is idempotent (same value for the same live read) and
  // only ever moves the frozen value closer to the truth (a concurrent interrupted render merely
  // leaves a fresher "last visible" value), so it cannot corrupt the gate.
  if (previous === undefined || !Object.is(previous.value, value)) lastVisible.current = { value }
  return value
}
