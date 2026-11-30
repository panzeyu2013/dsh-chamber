import { getPaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'
import { shouldRunBackgroundPhase } from './background-phase.ts'
import { LOCAL_INSTANCE_ID } from './local-instance.ts'

type ReconcileSources = ReadonlyMap<string, { reconcile(): void }>

/** A source's own observer owns its baseline. Space out the page's requests to those observers. */
export function createFactsReconcileQueue(facts: ReconcileSources, mux: ReconcileSources) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancel = (): void => {
    clearTimeout(timer)
    timer = undefined
  }
  const runSource = (id: string): void => {
    facts.get(id)?.reconcile()
    mux.get(id)?.reconcile()
  }
  const reconcile = (): void => {
    cancel()
    const sourceIds = new Set([...facts.keys(), ...mux.keys()])
    const painted = getPaintedSource()
    if (painted !== undefined && sourceIds.delete(painted)) runSource(painted)
    if (sourceIds.delete(LOCAL_INSTANCE_ID)) runSource(LOCAL_INSTANCE_ID)
    const remaining = sourceIds.values()
    const next = (): void => {
      timer = undefined
      if (!shouldRunBackgroundPhase(document.visibilityState)) return
      const item = remaining.next()
      if (item.done === true) return
      runSource(item.value)
      timer = setTimeout(next, 100)
    }
    if (sourceIds.size !== 0) timer = setTimeout(next, 100)
  }
  return { reconcile, cancel }
}
