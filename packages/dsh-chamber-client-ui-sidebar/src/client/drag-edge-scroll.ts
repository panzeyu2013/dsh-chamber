/**
 * Drag-edge auto-scroll for the sidebar browsing list.
 *
 * The list is the only scroll container (`.chamberList`, marked with
 * `data-chamber-sidebar-scroll`). A drag started in the list can be held at its
 * top/bottom edge to scroll rows into view. WebKit/Firefox do not auto-scroll a
 * nested scroller during native drag, so this module ports the drag half of the
 * pinned upstream `scroll-handoff.ts` (48px band, 1px/ms, 600ms stale, 50ms
 * step) onto a document-level capture listener owned by the active drag.
 */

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

/** Scroll only the connected list that began the drag. */
export function installDragEdgeScroll(list: HTMLElement, owns: (transfer: DataTransfer | null) => boolean): () => void {
  const document = list.ownerDocument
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
    if (pointerY === null || !list.isConnected
        || now - lastDragOverAt > DRAG_STALE_MS) {
      stop()
      return
    }
    const rect = list.getBoundingClientRect()
    const velocity = dragEdgeVelocity({ top: rect.top, bottom: rect.bottom }, pointerY)
    if (velocity === 0) return
    const before = list.scrollTop
    const delta = clampDragFrameDelta(lastFrameAt, now)
    lastFrameAt = now
    list.scrollTop = before + velocity * delta
    if (list.scrollTop === before) {
      // A first rAF timestamp can precede the dragover's performance.now() ⇒ delta 0;
      // keep the frame loop alive. A real boundary (delta > 0 but no movement) stops.
      if (delta === 0) frame = requestAnimationFrame(step)
      return
    }
    frame = requestAnimationFrame(step)
  }

  const onDragOver = (event: DragEvent): void => {
    if (!owns(event.dataTransfer)) return
    if (!(event.target instanceof Node) || !list.contains(event.target) || list.scrollHeight <= list.clientHeight) {
      stop()
      return
    }
    const rect = list.getBoundingClientRect()
    pointerY = event.clientY
    lastDragOverAt = performance.now()
    if (frame !== 0) return
    if (dragEdgeVelocity({ top: rect.top, bottom: rect.bottom }, pointerY) === 0) return
    lastFrameAt = lastDragOverAt
    frame = requestAnimationFrame(step)
  }

  const onDragLeave = (event: DragEvent): void => {
    if (!owns(event.dataTransfer)) return
    if (event.relatedTarget instanceof Node && list.contains(event.relatedTarget)) return
    stop()
  }

  document.addEventListener('dragover', onDragOver, true)
  document.addEventListener('dragleave', onDragLeave, true)
  return () => {
    stop()
    document.removeEventListener('dragover', onDragOver, true)
    document.removeEventListener('dragleave', onDragLeave, true)
  }
}
