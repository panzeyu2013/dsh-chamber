/**
 * Foreground work requires a visible document and an unobscured window.
 * WKWebView can report a visible document in another Space. With no shell
 * events (browser or the first frame), the document remains authoritative.
 */
import { isShellVisible, subscribeShellVisibility } from './shell-visibility.ts'

export function shouldRunBackgroundPhase(visibilityState: DocumentVisibilityState): boolean {
  return visibilityState === 'visible' && isShellVisible()
}

interface PhaseDocument {
  readonly visibilityState: DocumentVisibilityState
  addEventListener(type: 'visibilitychange', listener: () => void): void
  removeEventListener(type: 'visibilitychange', listener: () => void): void
}

/** Observe changes to the combined phase from either visibility owner. */
export function subscribeBackgroundPhase(page: PhaseDocument, listener: (runnable: boolean) => void): () => void {
  let runnable = shouldRunBackgroundPhase(page.visibilityState)
  let stopped = false
  const onVisibility = (): void => {
    const next = shouldRunBackgroundPhase(page.visibilityState)
    if (stopped || runnable === next) return
    runnable = next
    listener(next)
  }
  const unsubscribe = subscribeShellVisibility(onVisibility)
  page.addEventListener('visibilitychange', onVisibility)
  return () => {
    stopped = true
    unsubscribe()
    page.removeEventListener('visibilitychange', onVisibility)
  }
}

/** Subscribe the main document using the same combined phase as scoped UI. */
export function subscribeForegroundPhase(change: (visible: boolean) => void): () => void {
  return subscribeBackgroundPhase(document, change)
}

/**
 * Only arm foreground work while both visibility facts allow it. Optional edge
 * callbacks receive the initial phase except onResume. Most callers have a shared
 * resume pass (useVisibilityCompensation) and only need the periodic tick here.
 */
export function startForegroundInterval(
  tick: () => void,
  periodMs: number,
  edges?: { onVisible?: () => void; onHidden?: () => void; onResume?: () => void },
): () => void {
  // The facts source also runs outside a page, with no visibility events.
  if (typeof document === 'undefined') {
    edges?.onVisible?.()
    const interval = setInterval(tick, periodMs)
    return () => clearInterval(interval)
  }
  let timer: number | undefined
  const clear = (): void => {
    if (timer !== undefined) window.clearInterval(timer)
    timer = undefined
  }
  const sync = (visible: boolean): void => {
    if (!visible) {
      clear()
      edges?.onHidden?.()
      return
    }
    const handle = window.setInterval(() => {
      if (timer !== handle) return
      // Visibility can change before the queued visibilitychange event.
      if (!shouldRunBackgroundPhase(document.visibilityState)) {
        edges?.onHidden?.()
        return
      }
      tick()
    }, periodMs)
    timer = handle
    edges?.onVisible?.()
  }
  const unsubscribe = subscribeForegroundPhase(visible => {
    sync(visible)
    if (visible) edges?.onResume?.()
  })
  const stop = (): void => {
    unsubscribe()
    clear()
  }
  try {
    sync(shouldRunBackgroundPhase(document.visibilityState))
  } catch (error) {
    stop()
    throw error
  }
  return stop
}
