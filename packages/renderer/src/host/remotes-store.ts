/**
 * Remote registry projection as ONE store: the authoritative instance list
 * plus the per-raw-id tunnel projections. Replaces the useState + render-time
 * ref mirrors (and the "write ref, then setState" pairs) that let event
 * callbacks read the latest value without re-creating their identity.
 *
 * Reads are synchronous snapshot reads (`getSnapshot()`); writes are store
 * updates, so the rendered value and the callback value can no longer diverge.
 */

import { createListenerSet, linkReady } from '@dsh-chamber/dsh-chamber-client-core'
import type { SshInstanceSpec, SshStatusProjection } from '../global.d.ts'
import { sourceIdForTransport, statusWriteAccepted } from '../transport-source.ts'

type IncomingStatus = Omit<Parameters<typeof statusWriteAccepted>[0], 'instances'>

export interface RemotesSnapshot {
  instances: SshInstanceSpec[]
  status: Record<string, SshStatusProjection>
}

export interface RemotesStore {
  subscribe(listener: () => void): () => void
  getSnapshot(): RemotesSnapshot
  setInstances(next: SshInstanceSpec[]): void
  setStatus(update: (prev: Record<string, SshStatusProjection>) => Record<string, SshStatusProjection>): void
  /** Publish an accepted observation and return the source on a rising-to-ready edge. */
  receiveStatus(input: IncomingStatus): string | undefined
}

export function createRemotesStore(seed?: Partial<RemotesSnapshot>): RemotesStore {
  let snapshot: RemotesSnapshot = { instances: seed?.instances ?? [], status: seed?.status ?? {} }
  const listeners = createListenerSet()
  const emit = (next: Partial<RemotesSnapshot>): void => {
    const merged = { ...snapshot, ...next }
    if (merged.instances === snapshot.instances && merged.status === snapshot.status) return
    snapshot = merged
    listeners.notify()
  }
  return {
    subscribe: listeners.subscribe,
    getSnapshot: () => snapshot,
    setInstances(next) { emit({ instances: next }) },
    setStatus(update) { emit({ status: update(snapshot.status) }) },
    receiveStatus(input) {
      const { id, projection } = input
      if (projection === null || !statusWriteAccepted({ ...input, instances: snapshot.instances })) return
      const previous = Object.hasOwn(snapshot.status, id) ? snapshot.status[id] : undefined
      emit({ status: { ...snapshot.status, [id]: projection } })
      if (snapshot.status[id] === projection && previous !== undefined && !linkReady(previous) && linkReady(projection)) {
        return sourceIdForTransport(projection.kind, id)
      }
    },
  }
}
