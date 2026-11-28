/**
 * Painted-gate SNAPSHOT rule (pure, no React): the single place that decides which value a
 * gated shell render may see. Visible shells read the live store; hidden shells keep the last
 * visible snapshot, so a publish while hidden cannot re-render them. On reveal the live value
 * is returned by the SAME read, which is why the projection needs no deferred flush.
 */

/**
 * @param painted - whether this shell is on screen.
 * @param lastVisible - ref holding the last value read while painted.
 * @param read - live snapshot reader.
 * @returns the snapshot this shell must render.
 */
export function paintedSnapshot<T>(painted: boolean, lastVisible: { current: T | undefined }, read: () => T): T {
  const live = read()
  if (painted || lastVisible.current === undefined) lastVisible.current = live
  return lastVisible.current
}
