/** One publication per mutation, authoritative push, fallback pull or source retirement. */
import {
  createListenerSet,
  forgetPendingArchives,
  forgetPendingPlacements,
  forgetPendingRemovals,
  forgetPendingSessions,
  forgetPendingWorkspaces,
  reconcilePendingArchives,
  reconcilePendingPlacements,
  reconcilePendingRemovals,
  reconcilePendingSessions,
  reconcilePendingWorkspaces,
  refreshPendingArchives,
  sweepPendingArchives,
  sweepPendingPlacements,
  sweepPendingRemovals,
  sweepPendingSessions,
  sweepPendingWorkspaces,
  type InstanceSnapshot,
  type SessionArchiveLedger,
  type SessionEchoLedger,
  type WorkspaceEchoLedger,
  type WorkspacePlacementLedger,
  type WorkspaceRemovalLedger,
} from '@dsh-chamber/dsh-chamber-client-core'

export interface EchoSnapshot {
  readonly placement: WorkspacePlacementLedger
  readonly removal: WorkspaceRemovalLedger
  readonly workspace: WorkspaceEchoLedger
  readonly session: SessionEchoLedger
  readonly archive: SessionArchiveLedger
}

export type EchoStore = ReturnType<typeof createEchoStore>

export function createEchoStore() {
  let snapshot: EchoSnapshot = { placement: {}, removal: {}, workspace: {}, session: {}, archive: {} }
  const listeners = createListenerSet()

  function commit(change: Partial<EchoSnapshot>): void {
    for (const key of Object.keys(change) as (keyof EchoSnapshot)[]) {
      if (change[key] === snapshot[key]) continue
      snapshot = { ...snapshot, ...change }
      listeners.notify()
      return
    }
  }

  // Both clocks expire local intents. An archive lease needs its own clock:
  // only a pull can renew it, and renewal must precede expiry.
  function sweep(now: number) {
    return {
      workspace: sweepPendingWorkspaces(snapshot.workspace, now),
      placement: sweepPendingPlacements(snapshot.placement, now),
      removal: sweepPendingRemovals(snapshot.removal, now),
      session: sweepPendingSessions(snapshot.session, now),
    }
  }

  return {
    subscribe: listeners.subscribe,
    getSnapshot: () => snapshot,
    commit,

    reconcilePush(sourceId: string, rows: InstanceSnapshot, now: number) {
      const pending = sweep(now)
      commit({
        workspace: reconcilePendingWorkspaces(pending.workspace, sourceId, rows.workspaces),
        placement: reconcilePendingPlacements(pending.placement, sourceId, rows.workspaces),
        removal: reconcilePendingRemovals(pending.removal, sourceId, rows.workspaces),
        session: reconcilePendingSessions(pending.session, sourceId, rows.workspaces, rows.sessions),
        archive:
          rows.archiveSetKnown === true
            ? reconcilePendingArchives(snapshot.archive, sourceId, rows.archivedSessionIds)
            : snapshot.archive,
      })
    },

    reconcilePull(sourceId: string, rows: InstanceSnapshot, mounted: boolean, now: number) {
      const pending = sweep(now)
      // A mounted source retains its host membership even when a poll groups by cwd.
      if (!mounted) {
        pending.session = reconcilePendingSessions(pending.session, sourceId, rows.workspaces, rows.sessions)
      }
      let archive = snapshot.archive
      if (archive[sourceId] !== undefined) {
        const listed = new Set(rows.sessions.map(session => session.sessionId))
        archive = refreshPendingArchives(archive, sourceId, listed, now)
      }
      commit({ ...pending, archive: sweepPendingArchives(archive, now) })
    },

    retire(retired: ReadonlySet<string>) {
      commit({
        workspace: forgetPendingWorkspaces(snapshot.workspace, retired),
        placement: forgetPendingPlacements(snapshot.placement, retired),
        removal: forgetPendingRemovals(snapshot.removal, retired),
        session: forgetPendingSessions(snapshot.session, retired),
        archive: forgetPendingArchives(snapshot.archive, retired),
      })
    },
  }
}
