/**
 * React binding for the page-level reading seats (`reading-seat.ts`).
 *
 * A section subscribes once and passes the source's readiness to memoized rows.
 * The row menu enables marking when its own source received the Host reading baseline.
 */
import { usePaintedExternalStore } from './sidebar-painted.ts'
import { readingReadyOf, subscribeReadingSeats } from './reading-seat.ts'

/**
 * Subscribe to one source's reading readiness.
 * @param sourceId - the section's aggregate source id.
 * @returns true only when that source's shell published a ready seat.
 */
export function useReadingReady(sourceId: string): boolean {
  return usePaintedExternalStore(subscribeReadingSeats, () => readingReadyOf(sourceId))
}
