import { getPaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'
import { shouldRunBackgroundPhase } from './background-phase.ts'
import { LOCAL_INSTANCE_ID } from './local-instance.ts'

import type { FactsObservers } from './session-facts-observers.ts'

interface Reconciler {
  reconcile(reason?: 'resume'): void
}

/** Sidecar restart forces a baseline for the observers present at that edge.
 * A later resume preserves only their outstanding reads. Retired observers
 * cannot hold a replacement's slot or transfer their forced read to it. */
export function createFactsReconcileQueue(sources: ReadonlyMap<string, Reconciler>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending: Map<string, Reconciler> | undefined
  let forced = new WeakSet<Reconciler>()

  function cancel() {
    clearTimeout(timer)
    timer = undefined
    pending = undefined
    forced = new WeakSet()
  }

  function reconcile(reason?: 'resume') {
    clearTimeout(timer)
    const wave = new Map(sources)
    pending = wave
    if (reason === undefined) forced = new WeakSet(wave.values())
    const run = (id: string): boolean => {
      const observer = wave.get(id)
      if (!observer || pending !== wave) return false
      wave.delete(id)
      if (sources.get(id) !== observer) return false
      observer.reconcile(forced.delete(observer) ? undefined : 'resume')
      return true
    }
    const ids = wave.keys()
    const arm = () => {
      if (pending !== wave) return
      if (!wave.size) pending = undefined
      else timer = setTimeout(next, 100)
    }
    const next = () => {
      if (pending !== wave) return
      if (!shouldRunBackgroundPhase(document.visibilityState)) {
        pending = undefined
        return
      }
      for (const id of ids) if (run(id)) break
      arm()
    }
    const painted = getPaintedSource()
    if (painted !== undefined) run(painted)
    run(LOCAL_INSTANCE_ID)
    arm()
  }
  return { reconcile: () => reconcile(), reconcileOnResume: () => reconcile('resume'), cancel }
}

export function bindFactsReconciliation(events: EventTarget, observers: FactsObservers) {
  const queue = createFactsReconcileQueue(observers.active)
  events.addEventListener('dsh-chamber:sidecar-ready', queue.reconcile)
  let disposed = false
  return {
    reconcileOnResume() {
      if (!disposed) queue.reconcileOnResume()
    },
    dispose() {
      if (disposed) return
      disposed = true
      events.removeEventListener('dsh-chamber:sidecar-ready', queue.reconcile)
      queue.cancel()
      observers.dispose()
    },
  }
}
