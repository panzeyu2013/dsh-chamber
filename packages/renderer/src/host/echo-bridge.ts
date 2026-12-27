/** Bind committed host actions to the renderer's pending projection. No React state or transport reads. */
import {
  chamberBridge,
  onSessionRestored,
  recordPendingArchive,
  recordPendingSession,
  recordPendingWorkspace,
  recordPendingWorkspaceRemoval,
  recordWorkspacePlacement,
  removePendingArchive,
  removePendingPlacement,
  removePendingSession,
  removePendingWorkspace,
  removePendingWorkspaceRemoval,
  renamePendingWorkspace,
  sweepPendingArchives,
  sweepPendingRemovals,
  sweepPendingSessions,
  sweepPendingWorkspaces,
  voidPendingSessionPlacement,
  type InstanceAggregate,
  type SessionCreatedFact,
} from '@dsh-chamber/dsh-chamber-client-core'
import type { EchoSnapshot, EchoStore } from './echo-store.ts'

interface EchoSources {
  accepts(sourceId: string): boolean
  aggregate(sourceId: string): InstanceAggregate | undefined
}

// A fork can borrow the parent's membership only when the host supplied no id.
// A cwd group can provide a display path, but never a host workspace identity.
function sessionRecord(fact: SessionCreatedFact, aggregate: InstanceAggregate | undefined) {
  const { workspaceId, parentSessionId } = fact
  if (aggregate?.state !== 'ok') return fact
  const target =
    workspaceId !== undefined
      ? aggregate.workspaces.find(row => row.workspaceId === workspaceId)
      : parentSessionId === undefined
        ? undefined
        : aggregate.workspaces.find(row => row.sessionIds.includes(parentSessionId))
  if (!target) return fact
  return {
    ...fact,
    ...(target.synthetic || target.kind === 'checkout' ? {} : { workspaceId: target.workspaceId }),
    ...(target.path ? { path: target.path } : {}),
  }
}

export function subscribeEchoEvents(store: EchoStore, sources: EchoSources): () => void {
  function listen<T extends { sourceId: string }>(
    subscribe: (listener: (fact: T) => void) => () => void,
    handle: (fact: T, pending: EchoSnapshot, now: number) => void,
  ) {
    return subscribe(fact => {
      if (sources.accepts(fact.sourceId)) handle(fact, store.getSnapshot(), Date.now())
    })
  }

  const off = [
    listen(chamberBridge.onWorkspacePlacement, ({ sourceId, path, afterWorkspaceId }, { placement }, now) => {
      store.commit({ placement: recordWorkspacePlacement(placement, sourceId, { path, afterWorkspaceId }, now) })
    }),
    listen(chamberBridge.onWorkspacePlacementFailed, (fact, { placement }) => {
      store.commit({ placement: removePendingPlacement(placement, fact.sourceId, fact) })
    }),
    listen(chamberBridge.onWorkspaceRemoving, ({ sourceId, workspaceId }, { removal }, now) => {
      store.commit({
        removal: recordPendingWorkspaceRemoval(sweepPendingRemovals(removal, now), sourceId, workspaceId, now),
      })
    }),
    listen(chamberBridge.onWorkspaceRemovingFailed, ({ sourceId, workspaceId }, { removal }) => {
      store.commit({ removal: removePendingWorkspaceRemoval(removal, sourceId, workspaceId) })
    }),
    listen(chamberBridge.onWorkspaceCreated, (fact, { workspace, placement }, now) => {
      const { sourceId, workspaceId, afterWorkspaceId } = fact
      // Match the original request even when the host canonicalized a symlink.
      const path = fact.requestedPath ?? fact.path
      store.commit({
        workspace: recordPendingWorkspace(sweepPendingWorkspaces(workspace, now), sourceId, fact, now),
        placement:
          afterWorkspaceId === undefined
            ? placement
            : recordWorkspacePlacement(placement, sourceId, { path, afterWorkspaceId, workspaceId }, now),
      })
    }),
    listen(chamberBridge.onWorkspaceRemoved, (fact, { workspace, placement }, now) => {
      // The pre-delete intent survives the reply until the host's remove frame.
      store.commit({
        workspace: removePendingWorkspace(sweepPendingWorkspaces(workspace, now), fact.sourceId, fact.workspaceId),
        placement: removePendingPlacement(placement, fact.sourceId, fact),
      })
    }),
    listen(chamberBridge.onWorkspaceRenamed, ({ sourceId, workspaceId, title }, { workspace }) => {
      store.commit({ workspace: renamePendingWorkspace(workspace, sourceId, workspaceId, title) })
    }),
    listen(chamberBridge.onSessionCreated, (fact, { session }, now) => {
      const record = sessionRecord(fact, sources.aggregate(fact.sourceId))
      store.commit({ session: recordPendingSession(sweepPendingSessions(session, now), fact.sourceId, record, now) })
      chamberBridge.requestSessionListRefresh(
        fact.sourceId,
        'create',
        fact.blank && fact.workingDirectory === undefined ? fact.sessionId : undefined,
      )
    }),
    listen(chamberBridge.onSessionRemoved, ({ sourceId, sessionId }, { session, archive }, now) => {
      store.commit({
        session: removePendingSession(session, sourceId, sessionId),
        archive: recordPendingArchive(sweepPendingArchives(archive, now), sourceId, sessionId, now),
      })
    }),
    listen(chamberBridge.onSessionPlacementFailed, ({ sourceId, sessionId }, { session }) => {
      store.commit({ session: voidPendingSessionPlacement(session, sourceId, sessionId) })
    }),
    listen(onSessionRestored, ({ sourceId, sessionId }, { archive }) => {
      store.commit({ archive: removePendingArchive(archive, sourceId, sessionId) })
    }),
  ]
  return () => {
    for (const unsubscribe of off) unsubscribe()
  }
}
