import { EventEmitter } from 'node:events'
import type { InstanceState } from './transport-instance-state.ts'
import type { StatusChangedListener } from './transport-manager-contract.ts'
import type { TransportStatusProjection } from './transport-provider.ts'

/** Callbacks run synchronously and can disconnect or replace a route. A nested
 * status publication supersedes the remaining deliveries of the earlier one.
 * The projection stays on the dispatch stack only, never in a second cache. */
export function createTransportEvents(
  status: (id: string) => TransportStatusProjection | null,
  isCurrentState: (id: string, state: InstanceState) => boolean,
  warn: (message: string) => void,
) {
  const bus = new EventEmitter()
  const dispatching = new Map<string, TransportStatusProjection>()

  function emitStatus(id: string, state: InstanceState): void {
    if (!bus.listenerCount('status-changed') || !isCurrentState(id, state)) return
    const projection = status(id)
    if (!projection) return
    dispatching.set(id, projection)
    try {
      for (const listener of bus.listeners('status-changed')) {
        if (dispatching.get(id) !== projection || !isCurrentState(id, state)) break
        try {
          listener(id, projection)
        } catch {
          warn(`transport-manager: status listener threw for ${id}`)
        }
      }
    } finally {
      dispatching.delete(id)
    }
  }

  function emitVerified(id: string, stillReady: () => boolean): void {
    for (const listener of bus.listeners('verified')) {
      if (!stillReady()) break
      try {
        listener(id)
      } catch {
        warn(`transport-manager: verified listener threw for ${id}`)
      }
    }
  }

  return {
    emitStatus,
    emitVerified,
    onStatusChanged(listener: StatusChangedListener) {
      bus.on('status-changed', listener)
      return () => bus.removeListener('status-changed', listener)
    },
    onVerified(listener: (id: string) => void) {
      bus.on('verified', listener)
      return () => bus.removeListener('verified', listener)
    },
    dispose() {
      bus.removeAllListeners()
      dispatching.clear()
    },
  }
}
