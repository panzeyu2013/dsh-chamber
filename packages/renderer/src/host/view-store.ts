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
export interface ViewSnapshot {
  active: string
  painted: string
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
  select(viewId: string, paintReady?: boolean): void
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
    if (next.active === snapshot.active && next.painted === snapshot.painted) return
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
    select(viewId, paintReady) { emit({ active: viewId, painted: paintReady ? viewId : snapshot.painted }) },
    paint(viewId) { emit({ ...snapshot, painted: viewId }) },
    retire(retired, fallback) {
      emit({
        active: retired.has(snapshot.active) ? fallback : snapshot.active,
        painted: retired.has(snapshot.painted) ? fallback : snapshot.painted,
      })
    },
  }
}
