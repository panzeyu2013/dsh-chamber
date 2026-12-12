import { useCallback, useLayoutEffect, useRef } from 'react'

/** Watch only an entered element. Native leave can arrive without the
 * pointerout React uses to synthesize its leave. */
export function useNativeHoverLeave(onLeave: () => void) {
  const stopWatching = useRef<(() => void) | undefined>(undefined)
  const leave = useCallback((): void => {
    const stop = stopWatching.current
    if (stop === undefined) return
    stopWatching.current = undefined
    stop()
    onLeave()
  }, [onLeave])
  useLayoutEffect(() => leave, [leave])

  const watch = useCallback(
    (element: HTMLElement): void => {
      stopWatching.current?.()
      const view = element.ownerDocument.defaultView
      const pointerLeave = (event: PointerEvent): void => {
        if (event.pointerType !== 'touch') leave()
      }
      element.addEventListener('pointerleave', pointerLeave)
      view?.addEventListener('blur', leave)
      stopWatching.current = () => {
        element.removeEventListener('pointerleave', pointerLeave)
        view?.removeEventListener('blur', leave)
      }
    },
    [leave],
  )

  return { watch, leave }
}
