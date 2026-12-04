/**
 * Remote registry projection as ONE store: the authoritative instance list
 * plus the per-raw-id tunnel projections. Replaces the useState + render-time
 * ref mirrors (and the "write ref, then setState" pairs) that let event
 * callbacks read the latest value without re-creating their identity.
 *
 * Reads are synchronous snapshot reads (`getSnapshot()`); writes are store
 * updates, so the rendered value and the callback value can no longer diverge.
 */

import { createListenerSet, linkEpochOf, linkReady, retainTransportStatuses } from '@dsh-chamber/dsh-chamber-client-core'
import type { SshInstanceSpec, SshStatusProjection } from '../global.d.ts'
import { statusWriteAccepted } from '../transport-source.ts'

type IncomingStatus = Omit<Parameters<typeof statusWriteAccepted>[0], 'instances' | 'previous'>

/** A successful per-source proof. A suspect route may still forward traffic. */
export function transportRecovered(previous: SshStatusProjection | undefined, current: SshStatusProjection | undefined): boolean {
  if (!previous || !current || previous.kind !== current.kind || previous.transport !== current.transport
    || previous.order?.owner !== current.order?.owner) return false
  if (!linkReady(current) || current.link?.state === 'suspect') return false
  return !linkReady(previous) || previous.link?.state === 'suspect' || linkEpochOf(current) > linkEpochOf(previous)
    || (current.link?.verifiedAt ?? 0) > (previous.link?.verifiedAt ?? 0)
}

export interface RemotesSnapshot {
  instances: SshInstanceSpec[]
  status: Record<string, SshStatusProjection>
}

export interface RemotesStore {
  subscribe(listener: () => void): () => void
  getSnapshot(): RemotesSnapshot
  setInstances(next: SshInstanceSpec[], sampled?: Record<string, SshStatusProjection | null>): void
  setStatus(update: (prev: Record<string, SshStatusProjection>) => Record<string, SshStatusProjection>): void
  /** True when the observation was accepted and published to subscribers. */
  receiveStatus(input: IncomingStatus): boolean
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
    setInstances(next, sampled) {
      emit({ instances: next, status: retainTransportStatuses(next, snapshot.status, sampled) })
    },
    setStatus(update) { emit({ status: update(snapshot.status) }) },
    receiveStatus(input) {
      const { id, projection } = input
      const previous = Object.hasOwn(snapshot.status, id) ? snapshot.status[id] : undefined
      if (projection === null || !statusWriteAccepted({ ...input, previous, instances: snapshot.instances })) return false
      emit({ status: { ...snapshot.status, [id]: projection } })
      return true
    },
  }
}
