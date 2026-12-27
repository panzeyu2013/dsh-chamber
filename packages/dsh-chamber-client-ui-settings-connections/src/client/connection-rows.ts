import {
  acceptsTransportStatus,
  createListenerSet,
  retainTransportStatuses,
} from '@dsh-chamber/dsh-chamber-client-core'
import type { DesktopSshSurface, SshInstanceSpec, SshStatusProjection } from '../global.d.ts'

export async function loadConnectionSnapshot(bridge: DesktopSshSurface) {
  const health = await bridge.rosterSnapshot?.()
  if (health?.degraded) throw new Error(health.reason ?? 'Connection registry unavailable')
  const sshPasswordSupported = health?.sshPasswordSupported
  if (health?.snapshot?.version === 1) return { ...health.snapshot, sshPasswordSupported }
  return { instances: await bridge.instances_get(), status: undefined, sshPasswordSupported }
}

/** React callbacks, bridge subscriptions and asynchronous reads all see the same
 * committed rows. Credential edits may update their presentation fields locally. */
export function createConnectionRows() {
  const listeners = createListenerSet()
  let snapshot: { instances: SshInstanceSpec[]; statuses: Record<string, SshStatusProjection> } = {
    instances: [],
    statuses: {},
  }
  let rosterRequest = 0
  const beginRead = () => ++rosterRequest
  const current = (ticket: number) => ticket === rosterRequest
  return {
    getSnapshot: () => snapshot,
    subscribe: listeners.subscribe,
    beginRead,
    current,
    setInstances(
      update: SshInstanceSpec[] | ((previous: SshInstanceSpec[]) => SshInstanceSpec[]),
      sampled?: Record<string, SshStatusProjection | null>,
    ) {
      const instances = typeof update === 'function' ? update(snapshot.instances) : update
      snapshot = { instances, statuses: retainTransportStatuses(instances, snapshot.statuses, sampled) }
      listeners.notify()
    },
    owns(row: SshInstanceSpec): boolean {
      const installed = snapshot.instances.find(candidate => candidate.id === row.id)
      return !!installed && connectionKey(installed) === connectionKey(row)
    },
    publish(id: string, status: SshStatusProjection | null): boolean {
      const row = snapshot.instances.find(candidate => candidate.id === id)
      const previous = Object.hasOwn(snapshot.statuses, id) ? snapshot.statuses[id] : undefined
      if (!status || !acceptsTransportStatus(row, status, previous)) return false
      snapshot = { ...snapshot, statuses: { ...snapshot.statuses, [id]: status } }
      listeners.notify()
      return true
    },
  }
}

export function connectionKey(spec: SshInstanceSpec): string {
  return JSON.stringify([spec.id, spec.kind, spec.sourceFingerprint, spec.statusOwner])
}

export function ssh(): DesktopSshSurface | null {
  return window.dshChamber?.desktopSsh ?? null
}
