/** Sidebar collapse geometry and pointer-followed scrollbars: the wide-content
 *  settle timer, the frozen-width fade refs and the cached column-rect linger machine. */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

/** Wide-content unmount delay; matches the 150ms wide-content fade-out. */
const COLLAPSE_SETTLE_MS = 150

/**
 * Scrollbars stay drawn this long after the pointer leaves the column: hiding on
 * the leave event itself makes them blink out while the pointer only crosses the edge.
 */
const SCROLLBAR_LINGER_MS = 2000

export function useSidebarCollapse(collapsed: boolean, width: number, painted: boolean, drawer: boolean) {
  // Wide content stays mounted while the collapse settles (class-driven fade), then unmounts; it remounts right away on expand.
  const [settled, setSettled] = useState(collapsed)
  useEffect(() => {
    if (!collapsed) {
      setSettled(false)
      return
    }
    const timer = window.setTimeout(() => {
      setSettled(true)
    }, COLLAPSE_SETTLE_MS)
    return () => {
      window.clearTimeout(timer)
    }
  }, [collapsed])
  const wide = !collapsed || !settled

  // Freeze the content at its expanded width while it fades out (collapsed &&
  // wide): the sliding column then clips it instead of reflowing it; rail layout applies at settle.
  const lastWideWidth = useRef(width)
  if (!collapsed) lastWideWidth.current = width
  // Scrollbars in the column follow the pointer (.quietBars rebinds them away):
  // drawn while it is inside, and for SCROLLBAR_LINGER_MS after it leaves; a pointer returning within that window cancels the pending hide.
  const column = useRef<HTMLDivElement>(null)
  const [pointerInside, setPointerInside] = useState(false)
  const lingerTimer = useRef<number | undefined>(undefined)
  const armLinger = useCallback((): void => {
    if (lingerTimer.current !== undefined) return
    lingerTimer.current = window.setTimeout(() => {
      lingerTimer.current = undefined
      setPointerInside(false)
    }, SCROLLBAR_LINGER_MS)
  }, [])
  const cancelLinger = useCallback((): void => {
    window.clearTimeout(lingerTimer.current)
    lingerTimer.current = undefined
  }, [])
  useLayoutEffect(() => {
    const element = column.current
    if (!painted || element === null) return
    // Shared navigation lives in a separate React tree inside this DOM column.
    const enter = (): void => {
      cancelLinger()
      setPointerInside(true)
    }
    element.addEventListener('pointerenter', enter)
    element.addEventListener('pointerleave', armLinger)
    return () => {
      element.removeEventListener('pointerenter', enter)
      element.removeEventListener('pointerleave', armLinger)
      cancelLinger()
    }
  }, [painted, armLinger, cancelLinger])
  // Leaving is decided by the column's BOX, not DOM containment, and only while
  // the bars are drawn: ui-settings renders its full-viewport panel as a fixed
  // DESCENDANT of this column, so moving onto it fires no `pointerleave` here and
  // the bars would stay drawn over a column nobody points at; the element's own
  // leave stays the one signal geometry cannot give (a pointer leaving the window
  // emits no further moves). Docked geometry comes from size changes and the viewport.
  // A drawer translates without changing size, so its move path can still ask for a
  // frame-coalesced measurement during the reveal/close animation.
  useEffect(() => {
    if (!pointerInside) return
    // A source switch can hide the sidebar before pointerleave is dispatched.
    // Let the thumb settle without measuring the outgoing column on later moves.
    if (!painted) {
      armLinger()
      return cancelLinger
    }
    const element = column.current
    if (element === null) return
    let rect: DOMRectReadOnly | undefined
    let raf = 0
    const measure = (): void => {
      if (raf !== 0) cancelAnimationFrame(raf)
      raf = 0
      rect = element.getBoundingClientRect()
    }
    const scheduleMeasure = (): void => {
      if (raf === 0) raf = requestAnimationFrame(measure)
    }
    // The initial observer delivery follows layout of the revealed shell.
    // Reading here lets WebKit lay out the transcript in its rendering update.
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined
    resize?.observe(element)
    if (resize === undefined) scheduleMeasure()
    window.addEventListener('resize', scheduleMeasure)
    const onMove = (event: PointerEvent): void => {
      if (drawer || resize === undefined) scheduleMeasure()
      if (rect === undefined) return
      const inside =
        event.clientX >= rect.left &&
        event.clientX < rect.right &&
        event.clientY >= rect.top &&
        event.clientY < rect.bottom
      if (inside) cancelLinger()
      else armLinger()
    }
    document.addEventListener('pointermove', onMove)
    return () => {
      if (raf !== 0) cancelAnimationFrame(raf)
      resize?.disconnect()
      window.removeEventListener('resize', scheduleMeasure)
      document.removeEventListener('pointermove', onMove)
      cancelLinger()
    }
  }, [pointerInside, width, collapsed, painted, drawer, armLinger, cancelLinger])
  return { wide, column, lastWideWidth, pointerInside }
}
