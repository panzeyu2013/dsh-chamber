import { useEffect, useRef, useState } from 'react'

/** Wide-content unmount delay; matches the 150ms wide-content fade-out. */
const COLLAPSE_SETTLE_MS = 150

export function useSidebarCollapse(collapsed: boolean, width: number, windowsTitlebar: boolean) {
  // Wide content stays mounted while the collapse settles (class-driven fade), then unmounts; it remounts right away on expand.
  const [settled, setSettled] = useState(collapsed)
  useEffect(() => {
    // The Windows caption takes both controls immediately. There is no rail to fade into.
    if (windowsTitlebar) return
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
  }, [collapsed, windowsTitlebar])
  const wide = !collapsed || (!windowsTitlebar && !settled)

  // Freeze the content at its expanded width while it fades out (collapsed &&
  // wide): the sliding column then clips it instead of reflowing it; rail layout applies at settle.
  const lastWideWidth = useRef(width)
  if (!collapsed) lastWideWidth.current = width
  return { wide, lastWideWidth }
}
