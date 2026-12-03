/**
 * OS wake and network restoration can invalidate an open socket. Returning to
 * a long-hidden document only expedites a retry already waiting in backoff.
 * The host mux and proxy continue monitoring established sockets while hidden.
 */

export interface LivenessWindow {
  addEventListener(type: string, listener: () => void): unknown
  removeEventListener(type: string, listener: () => void): unknown
}

export interface LivenessDocument {
  visibilityState: string
  addEventListener(type: string, listener: () => void): unknown
  removeEventListener(type: string, listener: () => void): unknown
}

export interface LivenessTriggerOptions {
  restart: () => void
  retryIfWaiting: () => void
  windowEvents?: readonly string[]
  hiddenReconnectThresholdMs?: number
  /** Minimum gap between reconnects; overlapping/flapping triggers must not churn the loop. */
  minRestartIntervalMs?: number
  /** Browser network gate: offline triggers are ignored (the controller already
   *  suspends). Defaults to `navigator.onLine`; undefined counts as online. */
  isOnline?: () => boolean
  /**
   * Window events that BYPASS `isOnline`: a page frozen across suspend/resume can
   * miss `online` and report offline while the link is back; `reconnect()` skips
   * the suspension branch and forces one bounded attempt. Wake-class events only.
   */
  alwaysFireEvents?: readonly string[]
  now?: () => number
}

export const DEFAULT_HIDDEN_RECONNECT_THRESHOLD_MS = 30_000
/** Default minimum gap between liveness reconnects (= recovery-config `backoffMaxMs` 10_000). */
export const DEFAULT_MIN_RESTART_INTERVAL_MS = 10_000


function browserIsOnline(): boolean {
  const navigator_ = (globalThis as { navigator?: { onLine?: boolean } }).navigator
  return navigator_?.onLine !== false
}

/** Attach the triggers; returns an idempotent detach (no-op without win/doc). */
export function attachLivenessTriggers(
  win: LivenessWindow | undefined,
  doc: LivenessDocument | undefined,
  options: LivenessTriggerOptions,
): () => void {
  const { restart } = options
  const threshold = options.hiddenReconnectThresholdMs ?? DEFAULT_HIDDEN_RECONNECT_THRESHOLD_MS
  const minRestartInterval = options.minRestartIntervalMs ?? DEFAULT_MIN_RESTART_INTERVAL_MS
  const isOnline = options.isOnline ?? browserIsOnline
  const alwaysFire = new Set(options.alwaysFireEvents ?? [])
  const now = options.now ?? Date.now
  // De-dup overlapping triggers: each reconnect re-runs the handshake and re-syncs every session.
  let lastRestart = Number.NEGATIVE_INFINITY
  const fireRestart = (event: string): void => {
    if (!alwaysFire.has(event) && !isOnline()) return
    const at = now()
    if (at - lastRestart < minRestartInterval) return
    lastRestart = at
    restart()
  }
  const windowEntries: Array<[string, () => void]> = []
  if (win !== undefined) {
    for (const type of options.windowEvents ?? []) {
      const onEvent = (): void => { fireRestart(type) }
      win.addEventListener(type, onEvent)
      windowEntries.push([type, onEvent])
    }
  }
  let hiddenSince: number | null = doc?.visibilityState === 'hidden' ? now() : null
  let visibilityListener: (() => void) | undefined
  if (doc !== undefined) {
    visibilityListener = (): void => {
      if (doc.visibilityState === 'hidden') {
        hiddenSince ??= now()
        return
      }
      if (doc.visibilityState === 'visible' && hiddenSince !== null) {
        const hiddenMs = now() - hiddenSince
        hiddenSince = null
        if (hiddenMs >= threshold && isOnline()) options.retryIfWaiting()
      }
    }
    doc.addEventListener('visibilitychange', visibilityListener)
  }
  let detached = false
  return () => {
    if (detached) return
    detached = true
    if (win !== undefined) {
      for (const [type, listener] of windowEntries) win.removeEventListener(type, listener)
    }
    if (doc !== undefined && visibilityListener !== undefined) {
      doc.removeEventListener('visibilitychange', visibilityListener)
    }
  }
}
