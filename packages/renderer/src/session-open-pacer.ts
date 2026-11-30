import type { ViewStore } from './host/view-store.ts'
import { LOCAL_INSTANCE_ID } from './local-instance.ts'

const OPEN_SPACING_MS = 120
const FIRST_ITEM_LEASE_MS = 1_200
const MAX_BACKGROUND_OPENINGS = 2

type ReleaseOpening = () => void
export type WaitForSessionOpen = (sourceId: string, signal: AbortSignal) =>
  ReleaseOpening | Promise<ReleaseOpening | undefined> | undefined

interface WaitingOpen {
  sourceId: string
  settle(release?: ReleaseOpening): void
}

/** Limit concurrent background journal openings until the first item arrives. */
export function createSessionOpenPacer(viewStore: ViewStore): WaitForSessionOpen {
  const queued = new Set<WaitingOpen>()
  let openings = 0
  let nextOpenAt = 0
  let wake: ReturnType<typeof setTimeout> | undefined
  let unsubscribe: (() => void) | undefined

  function isInteractive(sourceId: string): boolean {
    const view = viewStore.getSnapshot()
    return sourceId === LOCAL_INSTANCE_ID || sourceId === view.active || sourceId === view.painted
  }

  function acquire(): ReleaseOpening {
    openings += 1
    nextOpenAt = performance.now() + OPEN_SPACING_MS
    let held = true
    const release = (): void => {
      if (!held) return
      held = false
      clearTimeout(expiry)
      openings -= 1
      drain()
    }
    const expiry = setTimeout(release, FIRST_ITEM_LEASE_MS)
    return release
  }

  function drain(): void {
    if (wake !== undefined) clearTimeout(wake)
    wake = undefined
    const first = queued.values().next().value
    if (first === undefined) {
      unsubscribe?.()
      unsubscribe = undefined
      return
    }
    if (openings >= MAX_BACKGROUND_OPENINGS) return
    const remaining = nextOpenAt - performance.now()
    if (remaining > 0) {
      wake = setTimeout(drain, Math.ceil(remaining))
      return
    }
    first.settle(acquire())
    drain()
  }

  function promoteInteractive(): void {
    for (const waiter of queued) {
      if (isInteractive(waiter.sourceId)) waiter.settle()
    }
    drain()
  }

  return (sourceId, signal) => {
    signal.throwIfAborted()
    if (isInteractive(sourceId)) return
    if (queued.size === 0 && openings < MAX_BACKGROUND_OPENINGS && performance.now() >= nextOpenAt) return acquire()
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        queued.delete(waiter)
        signal.removeEventListener('abort', abort)
      }
      const abort = (): void => {
        cleanup()
        reject(signal.reason)
        drain()
      }
      const waiter: WaitingOpen = {
        sourceId,
        settle(release) { cleanup(); resolve(release) },
      }
      queued.add(waiter)
      signal.addEventListener('abort', abort, { once: true })
      unsubscribe ??= viewStore.subscribe(promoteInteractive)
      drain()
    })
  }
}
