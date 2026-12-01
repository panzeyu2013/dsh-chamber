/**
 * The view pair as ONE authority: `active` = the committed selection,
 * `painted` = the view actually on screen. The reveal gate keeps them apart on
 * purpose (a switch paints only when the target's first frame is usable), and
 * every event callback, microtask and resident guard must read the latest pair
 * synchronously — they used to read render-time ref mirrors of two useStates.
 *
 * retire() is the load-bearing operation: an authoritative roster removal falls
 * back to `fallback` for BOTH fields in one synchronous beat (before React
 * commits), so a callback firing in between can never act on a retired view.
 */

import { createListenerSet } from '@dsh-chamber/dsh-chamber-client-core'
import { afterNextPaint } from '../frame-coalescer.ts'

export interface ViewSnapshot {
  active: string
  painted: string
  /** A cross-source navigation waiting for this session's main body. */
  revealSession?: string
}

export interface WarmHistoryOpening {
  getSnapshot(): boolean
  subscribe(listener: () => void): () => void
  start(): () => void
}

/** Let an opening composer finish a layout before a withheld, already-loaded transcript mounts. */
export function scopeWarmHistoryOpening(
  store: ViewStore,
  sourceId: string,
  ownsShell: () => boolean,
  schedule: typeof afterNextPaint = afterNextPaint,
): (sessionId: string) => WarmHistoryOpening | undefined {
  return (sessionId) => {
    const eligible = (view: ViewSnapshot): boolean => ownsShell() && view.active === sourceId
      && view.painted !== sourceId && view.revealSession === sessionId
    if (!eligible(store.getSnapshot())) return undefined

    let released = false
    const listeners = createListenerSet()
    return {
      getSnapshot: () => released || (ownsShell() && store.getSnapshot().painted === sourceId),
      subscribe: listeners.subscribe,
      start() {
        if (released) return () => {}
        let disposed = false
        let owner: ViewSnapshot | undefined
        let cancel: (() => void) | undefined
        const close = (): void => {
          if (disposed) return
          disposed = true
          cancel?.()
          unsubscribe()
        }
        const publish = (): void => {
          close()
          released = true
          listeners.notify()
        }
        const refresh = (): void => {
          if (disposed) return
          const view = store.getSnapshot()
          if (view === owner) return
          cancel?.()
          cancel = undefined
          owner = view
          if (!ownsShell()) { close(); return }
          if (view.painted === sourceId) { publish(); return }
          if (eligible(view)) {
            cancel = schedule(() => {
              if (disposed) return
              if (!ownsShell()) { close(); return }
              if (store.getSnapshot() === view) publish()
            })
          }
          // A replaced request leaves this body parked. A new request or direct
          // paint for this source may release it while the resident shell stays mounted.
        }
        const unsubscribe = store.subscribe(refresh)
        refresh()
        return close
      },
    }
  }
}

export interface ViewStore {
  subscribe(listener: () => void): () => void
  /** Synchronous latest pair for callbacks, microtasks and guards. */
  getSnapshot(): ViewSnapshot
  /** Changes only when active selection changes, even if it later returns to the same source. */
  getSelectionRevision(): number
  /** The most recently hidden shell, with a distinct object per switch. */
  getLastHidden(): { sourceId: string } | undefined
  /** Commit a selection. A ready presentation can land in the same snapshot. */
  select(viewId: string, paintReady?: boolean, revealSession?: string): void
  /** Land a view on screen. */
  paint(viewId: string): void
  /** Authoritative retirement: both fields fall back in the same beat. */
  retire(retired: ReadonlySet<string>, fallback: string): void
}

export function createViewStore(initial: string): ViewStore {
  let snapshot: ViewSnapshot = { active: initial, painted: initial }
  let selectionRevision = 0
  let lastHidden: { sourceId: string } | undefined
  const listeners = createListenerSet()
  const emit = (next: ViewSnapshot): void => {
    if (next.active === snapshot.active && next.painted === snapshot.painted
      && next.revealSession === snapshot.revealSession) return
    if (next.active !== snapshot.active) selectionRevision += 1
    if (next.painted !== snapshot.painted) lastHidden = { sourceId: snapshot.painted }
    snapshot = next
    listeners.notify()
  }
  return {
    subscribe: listeners.subscribe,
    getSnapshot: () => snapshot,
    getSelectionRevision: () => selectionRevision,
    getLastHidden: () => lastHidden,
    select(viewId, paintReady, revealSession) {
      const painted = paintReady ? viewId : snapshot.painted
      emit({ active: viewId, painted, ...(painted === viewId || revealSession === undefined ? {} : { revealSession }) })
    },
    paint(viewId) { emit({ active: snapshot.active, painted: viewId }) },
    retire(retired, fallback) {
      const active = retired.has(snapshot.active) ? fallback : snapshot.active
      const painted = retired.has(snapshot.painted) ? fallback : snapshot.painted
      const revealSession = active === snapshot.active && active !== painted ? snapshot.revealSession : undefined
      emit({ active, painted, ...(revealSession === undefined ? {} : { revealSession }) })
    },
  }
}
