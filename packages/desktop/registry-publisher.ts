import { IPC_CHANNELS } from './ipc-events.ts'
import { attemptCommittedRegistryPush } from './transport-manager.ts'

export type RegistryDelta = {
  removedIds: string[]
  retiredIds: string[]
  retiredSources: Array<{ sourceId: string; fingerprint: string }>
  reconcileSources?: boolean
}
type PublisherEdges = { mainWindowAlive(): boolean; rendererPush(channel: string, payload: unknown): boolean }
const MAX_PENDING_IDENTITIES = 1024

/** Coalesces rejected registry deltas by source incarnation, never by a reused id. */
export function createRegistryPublisher(edges: PublisherEdges, logTag: string) {
  const pending = new Map<string, { sourceId: string; fingerprint: string }>()
  const removed = new Set<string>()
  const retired = new Set<string>()
  let dirty = false
  let reconcileSources = false
  function retry(): void {
    if (!dirty || !edges.mainWindowAlive()) return
    const payload: RegistryDelta = {
      removedIds: [...removed],
      retiredIds: [...retired],
      retiredSources: [...pending.values()],
      ...(reconcileSources ? { reconcileSources: true } : {}),
    }
    const result = attemptCommittedRegistryPush(() => {
      if (!edges.mainWindowAlive() || !edges.rendererPush(IPC_CHANNELS.SSH_INSTANCES_CHANGED, payload))
        throw new Error('renderer unavailable')
    })
    if (!result.sent) {
      console.warn(`${logTag} committed registry push deferred: ${result.error}`)
      return
    }
    dirty = false
    reconcileSources = false
    pending.clear()
    removed.clear()
    retired.clear()
  }
  function publish(delta: RegistryDelta): void {
    dirty = true
    if (delta.reconcileSources) reconcileSources = true
    for (const id of delta.removedIds) removed.add(id)
    for (const id of delta.retiredIds) retired.add(id)
    for (const source of delta.retiredSources) {
      const key = `${source.sourceId}\0${source.fingerprint}`
      if (pending.has(key)) continue
      if (pending.size >= MAX_PENDING_IDENTITIES) {
        // A complete roster reconciliation supersedes the bounded delta history.
        reconcileSources = true
        pending.clear()
      }
      pending.set(key, source)
    }
    // IDs are compatibility metadata; cap them alongside the identity backlog.
    while (removed.size > MAX_PENDING_IDENTITIES) removed.delete(removed.values().next().value!)
    while (retired.size > MAX_PENDING_IDENTITIES) retired.delete(retired.values().next().value!)
    retry()
  }
  function publishStatus(push: () => boolean): void {
    if (!edges.mainWindowAlive()) return
    const result = attemptCommittedRegistryPush(() => {
      if (!edges.mainWindowAlive() || !push()) throw new Error('renderer unavailable')
    })
    if (!result.sent) console.warn(`${logTag} committed status push failed: ${result.error}`)
  }
  return { publish, retry, publishStatus }
}

let publisher: ReturnType<typeof createRegistryPublisher> | null = null
export function configureRegistryPublisher(edges: PublisherEdges, logTag: string) {
  publisher = createRegistryPublisher(edges, logTag)
  return publisher
}
export function retryRegistryPublication(): void {
  publisher?.retry()
}
