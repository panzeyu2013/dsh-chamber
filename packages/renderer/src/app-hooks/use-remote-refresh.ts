/**
 * Refresh the connection rows, host health and transport status. An accepted
 * transport recovery can wake a waiting page connection.
 *
 * Stores and ownership guards are explicit inputs, so callers can retain the
 * refresh callbacks across renders.
 */
import { useCallback } from 'react'
import type { SshStatusProjection } from '../global.d.ts'
import api from '../api.ts'
import { errorMessage } from '../status.ts'
import { sourceIdForRawInstance } from '../transport-source.ts'
import type { RosterGate } from '../host/roster-gate.ts'
import type { RemotesStore } from '../host/remotes-store.ts'
import type { SourceOwnershipRegistry } from '../deep-link-activation.ts'

export interface RemoteRefreshInputs {
  setConnections: (next: Awaited<ReturnType<typeof api.connections.list>>) => void
  setHealth: (next: Awaited<ReturnType<typeof api.host.health>>) => void
  setHealthError: (next: string | null) => void
  setHealthErrorAt: (value: number | null | ((previous: number | null) => number | null)) => void
  remotesStore: RemotesStore
  sourceLifecyclesRef: { current: SourceOwnershipRegistry | null }
  liveServerIdsRef: { current: Set<string> }
  rosterGate: RosterGate
  remoteRosterRefreshSeqRef: { current: number }
}

export function useRemoteRefresh(inputs: RemoteRefreshInputs) {
  const {
    setConnections,
    setHealth,
    setHealthError,
    setHealthErrorAt,
    remotesStore,
    sourceLifecyclesRef,
    liveServerIdsRef,
    rosterGate,
    remoteRosterRefreshSeqRef,
  } = inputs

  const refreshConnections = useCallback(async () => {
    try {
      setConnections(await api.connections.list())
    } catch {
      // 控制面不可达由页面通道的 health 推送与一次性 /health 回读呈现；连接行保持现状
    }
  }, [setConnections])

  const refreshHealth = useCallback(async () => {
    try {
      setHealth(await api.host.health())
      setHealthError(null)
      setHealthErrorAt(null)
    } catch (err) {
      if (err instanceof Error && err.name === 'ControlPlaneBusyError') return
      setHealthError(errorMessage(err))
      setHealthErrorAt(prev => prev ?? Date.now())
    }
  }, [setHealth, setHealthError, setHealthErrorAt])

  const refreshRemoteStatus = useCallback(
    async (
      id: string,
      expectedSourceId?: string,
      read?: () => Promise<SshStatusProjection | null | void>,
    ): Promise<'current' | 'roster-changed' | void> => {
      const ssh = window.dshChamber?.desktopSsh
      if (ssh === undefined) return
      const sourceId = expectedSourceId ?? sourceIdForRawInstance(id, remotesStore.getSnapshot().instances)
      if (sourceId === null) return
      const sourceOwner = sourceLifecyclesRef.current!.capture(sourceId)
      if (sourceOwner === null) return
      const before = remotesStore.getSnapshot().status[id]
      try {
        const projection = await (read ? read() : ssh.status(id))
        if (!sourceLifecyclesRef.current!.owns(sourceOwner)) return
        // status(id) returns null only when the sidecar no longer has this
        // registry row. A hint callback may also return null for its own reasons.
        if (projection === null && read === undefined) return 'roster-changed'
        if (!projection) return
        const currentRow = remotesStore.getSnapshot().instances.find(row => row.id === id)
        if (projection.order && currentRow?.statusOwner !== projection.order.owner) return 'roster-changed'
        if (!projection.order && before !== remotesStore.getSnapshot().status[id]) return
        // Write-time rows decide (design 06 §4.8): a projection from a replaced transport
        // mechanism must never overwrite the installed row; the owner proof captured before
        // the await still gates the write.
        const accepted = remotesStore.receiveStatus({
          id,
          projection,
          expectedSourceId,
          live: liveServerIdsRef.current,
          ownerHeld: sourceLifecyclesRef.current!.owns(sourceOwner),
        })
        if (accepted) return 'current'
        const latest = remotesStore.getSnapshot().status[id]?.order
        if (latest && projection.order?.owner === latest.owner && latest.revision >= projection.order.revision)
          return 'current'
      } catch {
        // A failed read leaves the last accepted projection in place.
      }
    },
    [liveServerIdsRef, remotesStore, sourceLifecyclesRef],
  )

  /** Invalidate the roster synchronously before an instances-changed refresh:
   * the gate opens a NEW generation, so an event-side push can never observe
   * the previous generation as settled (the store read is synchronous). */
  const invalidateRemoteRoster = useCallback(() => {
    remoteRosterRefreshSeqRef.current += 1
    rosterGate.invalidate()
  }, [rosterGate, remoteRosterRefreshSeqRef])
  return { refreshConnections, refreshHealth, refreshRemoteStatus, invalidateRemoteRoster }
}
