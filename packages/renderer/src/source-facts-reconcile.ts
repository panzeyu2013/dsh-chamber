import { getPaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'
import { shouldRunBackgroundPhase } from './background-phase.ts'
import { LOCAL_INSTANCE_ID } from './local-instance.ts'

type ReconcileSources = ReadonlyMap<string, { reconcile(reason?: 'resume'): void }>

/** A source's own observer owns its baseline. Space out the page's requests to those observers. */
export function createFactsReconcileQueue(facts: ReconcileSources, mux: ReconcileSources) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let forcePending = false
  const cancel = (): void => {
    clearTimeout(timer)
    timer = undefined
    forcePending = false
  }
  const runSource = (id: string, reason?: 'resume'): void => {
    facts.get(id)?.reconcile(reason)
    mux.get(id)?.reconcile(reason)
  }
  const reconcile = (reason?: 'resume'): void => {
    // A foreground edge may supersede the timer while a restart still owes
    // remote sources their forced read (including across a hidden interval).
    const effectiveReason = forcePending ? undefined : reason
    cancel()
    const sourceIds = new Set([...facts.keys(), ...mux.keys()])
    const painted = getPaintedSource()
    if (painted !== undefined && sourceIds.delete(painted)) runSource(painted, effectiveReason)
    if (sourceIds.delete(LOCAL_INSTANCE_ID)) runSource(LOCAL_INSTANCE_ID, effectiveReason)
    const next = (): void => {
      timer = undefined
      if (!shouldRunBackgroundPhase(document.visibilityState)) return
      const item = sourceIds.values().next()
      if (item.done === true) return
      sourceIds.delete(item.value)
      runSource(item.value, effectiveReason)
      arm()
    }
    const arm = (): void => {
      forcePending = sourceIds.size !== 0 && effectiveReason === undefined
      if (sourceIds.size !== 0) timer = setTimeout(next, 100)
    }
    arm()
  }
  return { reconcile: () => reconcile(), reconcileOnResume: () => reconcile('resume'), cancel }
}

interface Observer {
  reconcile(reason?: 'resume'): void
  stop(): void
}

/** A page owns the queue, readiness listener and both sets of observers.
 * Closing the page must not execute the source-retirement side effects. */
export function bindFactsReconciliation(
  events: EventTarget,
  gateways: Map<string, Observer>,
  mux: Map<string, Observer>,
  gatewayTeardown: Map<string, () => void>,
  muxTeardown: Map<string, () => void>,
  identities: Map<string, string>,
) {
  const queue = createFactsReconcileQueue(gateways, mux)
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
      for (const observers of [gateways, mux]) {
        for (const observer of observers.values()) observer.stop()
        observers.clear()
      }
      gatewayTeardown.clear()
      muxTeardown.clear()
      identities.clear()
    },
  }
}
