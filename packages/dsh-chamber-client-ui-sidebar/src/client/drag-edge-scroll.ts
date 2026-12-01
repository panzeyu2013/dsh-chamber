/**
 * Drag-edge auto-scroll for the sidebar browsing list.
 *
 * The list is the only scroll container (`.chamberList`, marked with
 * `data-chamber-sidebar-scroll`). A drag started in the list can be held at its
 * top/bottom edge to scroll rows into view. WebKit/Firefox do not auto-scroll a
 * nested scroller during native drag, so this module ports the drag half of the
 * pinned upstream `scroll-handoff.ts` (48px band, 1px/ms, 600ms stale, 50ms
 * step) onto a document-level capture listener. Listening on the document and
 * resolving the list from the event target avoids a ref that would go stale if
 * `.chamberList` is unmounted while a drag is still active.
 *
 * When the pointer is over the list but not over a row/section (bottom padding,
 * empty gap), the handlers report an invalid target. The caller clears the four
 * drag `over` states and suppresses their commit: auto-scroll may move rows
 * under a later pointer position, so dropping on padding must cancel instead of
 * committing the last (stale) marker.
 */
import { useEffect } from 'react'

/** Distance from the visible top/bottom edge within which a drag scrolls. */
export const DRAG_EDGE_PX = 48
/** Scroll speed with the pointer on or past an edge. */
export const DRAG_MAX_SPEED_PX_PER_MS = 1
/** A drag that sends no `dragover` for this long has left without a dragend. */
export const DRAG_STALE_MS = 600
/** Longest frame delta; a delayed frame must not jump. */
export const DRAG_MAX_STEP_MS = 50

export interface DragEdgeBounds {
  readonly top: number
  readonly bottom: number
}

/**
 * Scroll velocity (px/ms) for a pointer at `y`; positive scrolls down.
 * The band is clamped to half the visible height so short lists still have a
 * center dead zone.
 */
export function dragEdgeVelocity(bounds: DragEdgeBounds, y: number): number {
  const height = bounds.bottom - bounds.top
  const band = Math.min(DRAG_EDGE_PX, height / 2)
  if (!Number.isFinite(y) || !(band > 0)) return 0
  const speed = (depth: number): number =>
    DRAG_MAX_SPEED_PX_PER_MS * Math.min(1, depth / band)
  if (y < bounds.top + band) return -speed(bounds.top + band - y)
  if (y > bounds.bottom - band) return speed(y - (bounds.bottom - band))
  return 0
}

/** Clamp one frame delta between rAF timestamps. */
export function clampDragFrameDelta(previous: number, now: number): number {
  if (!Number.isFinite(previous) || !Number.isFinite(now)) return 0
  return Math.min(Math.max(now - previous, 0), DRAG_MAX_STEP_MS)
}

const LIST_SELECTOR = '[data-chamber-sidebar-scroll]'
/** Session/workspace row or source-section boundary: the only valid drop areas for a
 *  list drag. Non-place rows (error/more/empty) must read as invalid so their release
 *  cancels instead of committing the last marker. */
const TARGET_SELECTOR = '[data-row-key^="workspace:"], [data-row-key^="session:"], [data-chamber-section]'

/**
 * Bind the document-level drag auto-scroll while a sidebar drag is active.
 * @param active - whether one of the four sidebar drags is in flight.
 * @param onInvalidTarget - called for padding/empty list targets; caller clears
 *   the four drag `over` states and suppresses commit.
 * @param onValidTarget - called for a row/section target; caller re-allows commit.
 */
export function useDragEdgeScroll(
  active: boolean,
  onInvalidTarget: () => void,
  onValidTarget: () => void,
): void {
  useEffect(() => {
    if (!active) return
    let list: HTMLElement | null = null
    let pointerY: number | null = null
    let lastDragOverAt = 0
    let lastFrameAt = 0
    let frame = 0

    const stop = (): void => {
      pointerY = null
      if (frame !== 0) cancelAnimationFrame(frame)
      frame = 0
    }

    const step = (now: number): void => {
      frame = 0
      const current = list
      if (pointerY === null || current === null || !current.isConnected
          || now - lastDragOverAt > DRAG_STALE_MS) {
        stop()
        return
      }
      const rect = current.getBoundingClientRect()
      const velocity = dragEdgeVelocity({ top: rect.top, bottom: rect.bottom }, pointerY)
      if (velocity === 0) return
      const before = current.scrollTop
      const delta = clampDragFrameDelta(lastFrameAt, now)
      lastFrameAt = now
      current.scrollTop = before + velocity * delta
      if (current.scrollTop === before) {
        // A first rAF timestamp can precede the dragover's performance.now() ⇒ delta 0;
        // keep the frame loop alive. A real boundary (delta > 0 but no movement) stops.
        if (delta === 0) frame = requestAnimationFrame(step)
        return
      }
      frame = requestAnimationFrame(step)
    }

    const onDragOver = (event: DragEvent): void => {
      const target = event.target instanceof Element ? event.target : null
      const next = target?.closest<HTMLElement>(LIST_SELECTOR) ?? null
      if (next === null) {
        stop()
        list = null
        return
      }
      if (target === null) {
        stop()
        list = null
        return
      }
      if (list !== null && list !== next) stop()
      list = next
      if (target.closest(TARGET_SELECTOR) === null) onInvalidTarget()
      else onValidTarget()
      if (next.scrollHeight <= next.clientHeight) {
        stop()
        return
      }
      const rect = next.getBoundingClientRect()
      pointerY = event.clientY
      lastDragOverAt = performance.now()
      if (frame !== 0) return
      if (dragEdgeVelocity({ top: rect.top, bottom: rect.bottom }, pointerY) === 0) return
      lastFrameAt = lastDragOverAt
      frame = requestAnimationFrame(step)
    }

    const onDragLeave = (event: DragEvent): void => {
      const current = list
      if (current === null) return
      const next = event.relatedTarget
      if (next instanceof Node && current.contains(next)) return
      stop()
      list = null
    }

    const onDrop = (event: DragEvent): void => {
      const target = event.target instanceof Element ? event.target : null
      const current = target?.closest<HTMLElement>(LIST_SELECTOR) ?? null
      if (current !== null && target !== null) {
        if (target.closest(TARGET_SELECTOR) === null) onInvalidTarget()
        else onValidTarget()
      }
      stop()
      list = null
    }

    const onDragEnd = (): void => {
      stop()
      list = null
    }

    document.addEventListener('dragover', onDragOver, true)
    document.addEventListener('dragleave', onDragLeave, true)
    document.addEventListener('drop', onDrop, true)
    document.addEventListener('dragend', onDragEnd, true)
    return () => {
      stop()
      list = null
      document.removeEventListener('dragover', onDragOver, true)
      document.removeEventListener('dragleave', onDragLeave, true)
      document.removeEventListener('drop', onDrop, true)
      document.removeEventListener('dragend', onDragEnd, true)
    }
  }, [active, onInvalidTarget, onValidTarget])
}
