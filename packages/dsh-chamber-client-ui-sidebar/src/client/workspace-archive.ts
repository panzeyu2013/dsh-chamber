/** A workspace row can be painted by a different shell. Ask its owner for the
 * full membership and access decision, and send exactly one Host operation. */
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import {
  chamberBridge,
  isValidProducerSourceFingerprint,
  type ChamberServerAggregate,
} from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { instanceGraphRelease } from '@dsh-chamber/dsh-chamber-client-core/client-plugin-loader'
import { compareSemver } from '@dsh-chamber/dsh-chamber-client-core/semver'
import { findConnectedSidebarSource } from './sidebar-row-menu.ts'

/** The owner always passes remoteAccess, even on releases predating this method. */
const ARCHIVE_ALL_SINCE = '0.2.3-alpha.4'

type Subscribe = (listener: () => void) => () => void

interface ArchiveOwner {
  watchDeletion(ids: readonly string[], listener: () => void): () => void
  watchArchive(workspaceId: string, listener: () => void): () => void
  canDelete(sessionId: string, archivedOnly: boolean): boolean
  deleteSession?(sessionId: string): Promise<readonly string[]>
  fingerprint: string
  generation: number
  allowed(workspaceId: string): boolean
  snapshot(): Pick<WorkspaceSnapshot, 'phase' | 'state' | 'items' | 'archivedSessionIds'>
  archive?(workspaceId: string): Promise<readonly string[]>
  announce(ids: readonly string[]): void
}

const owners = new Map<string, ArchiveOwner>()
const ownerChanges = new Set<(id: string) => void>()

/** Popup and manager subscriptions exist only while visible. Rebind on boot
 * replacement even if the source has the same id, fingerprint and rows. */
export function observeDeletion(id: string, fingerprint: string, ids: readonly string[]): { subscribe: Subscribe } {
  return observeOwner(id, fingerprint, (owner, listener) => owner.watchDeletion(ids, listener))
}

export function awaitingWorkspaceBaseline(id: string, fingerprint: string): boolean {
  const owner = owners.get(id)
  return owner?.fingerprint !== fingerprint || owner.snapshot().phase !== 'ready'
}

export function observeWorkspaceArchive(id: string, fingerprint: string, workspaceId: string) {
  return observeOwner(id, fingerprint, (owner, listener) => owner.watchArchive(workspaceId, listener))
}

function observeOwner(
  id: string,
  fingerprint: string,
  watch: (owner: ArchiveOwner, listener: () => void) => () => void,
): { subscribe: Subscribe } {
  return {
    subscribe(listener) {
      let detach: (() => void) | undefined
      const bind = () => {
        detach?.()
        const owner = owners.get(id)
        detach = owner?.fingerprint === fingerprint ? watch(owner, listener) : undefined
      }
      const changed = (sourceId: string) => {
        if (sourceId !== id) return
        bind()
        listener()
      }
      bind()
      ownerChanges.add(changed)
      const release = chamberBridge.retainSource(id, fingerprint)
      return () => {
        release()
        ownerChanges.delete(changed)
        detach?.()
      }
    },
  }
}

export function bindWorkspaceArchive(ctx: Context): void {
  const id = ctx.get<string | undefined>('chamberInstanceId')
  const fingerprint = ctx.get<string | undefined>('chamberSourceFingerprint')
  const generation = ctx.get<number | undefined>('chamberBootGeneration') ?? 0
  if (id === undefined || !isValidProducerSourceFingerprint(id, fingerprint)) return
  ctx.inject(['uiWorkspace', 'workspaces', 'remoteAccess'], (scope: Context) => {
    const navigation = scope.get<{
      deleteSession?(id: string): Promise<readonly string[]>
      archiveAllSessions?(workspaceId: string): Promise<readonly string[]>
    }>('uiWorkspace')
    const archive = navigation.archiveAllSessions?.bind(navigation)
    const remove = navigation.deleteSession?.bind(navigation)
    scope.effect(() => {
      // A delayed older boot cannot replace the currently mounted source.
      if ((owners.get(id)?.generation ?? 0) > generation) return
      let archived: readonly string[] | undefined
      let archivedSet = new Set<string>()
      const permission = (sessionId: string) =>
        scope.remoteAccess.source('session', sessionId, 'workspace/deleteSession')
      const owner: ArchiveOwner = {
        watchArchive(workspaceId, listener) {
          const offList = scope.workspaces.list.subscribe(listener)
          const offAccess = scope.remoteAccess
            .source('workspace', workspaceId, 'workspace/archiveAllSessions')
            .subscribe(listener)
          return () => {
            offList()
            offAccess()
          }
        },
        watchDeletion(ids, listener) {
          const off = [scope.workspaces.list.subscribe(listener)]
          for (const sessionId of ids) off.push(permission(sessionId).subscribe(listener))
          return () => {
            for (const dispose of off) dispose()
          }
        },
        fingerprint,
        generation,
        canDelete(sessionId, archivedOnly) {
          const snapshot = scope.workspaces.list.getSnapshot()
          if (archivedOnly && archived !== snapshot.archivedSessionIds) {
            archived = snapshot.archivedSessionIds
            archivedSet = new Set(archived)
          }
          return (
            remove !== undefined &&
            snapshot.state === 'idle' &&
            snapshot.phase === 'ready' &&
            snapshot.capabilities?.sessionDelete === true &&
            !snapshot.deletingSessionIds?.includes(sessionId) &&
            (!archivedOnly || archivedSet.has(sessionId)) &&
            permission(sessionId).getSnapshot()
          )
        },
        deleteSession: remove,
        allowed: workspaceId =>
          scope.remoteAccess.source('workspace', workspaceId, 'workspace/archiveAllSessions').getSnapshot(),
        snapshot: () => scope.workspaces.list.getSnapshot(),
        archive,
        announce: ids => scope.emit('workspace/sessions-archived', ids),
      }
      owners.set(id, owner)
      for (const changed of [...ownerChanges]) changed(id)
      return () => {
        if (owners.get(id) !== owner) return
        owners.delete(id)
        for (const changed of [...ownerChanges]) changed(id)
      }
    }, 'dsh-chamber: workspace archive owner')
  })
}

export interface WorkspaceArchiveRequest {
  kind: 'archiveWorkspace'
  sourceId: string
  sourceLabel: string
  sourceFingerprint: string
  title: string
  count: number
  confirm(): Promise<'archived' | 'changed' | 'active' | 'failed' | 'unknown'>
}

/** A menu action and its confirmation are both scoped to this boot. Recheck
 * permissions and membership at commit so a stale prompt cannot grow its scope. */
export function workspaceArchiveRequest(
  { id: sourceId, label: sourceLabel, sourceFingerprint }: ChamberServerAggregate,
  workspaceId: string,
  title: string,
): WorkspaceArchiveRequest | undefined {
  const owner = owners.get(sourceId)
  // Archive-all stays unavailable without its Host command; deletion ownership
  // is independent and remains published on the same owner.
  if (owner?.fingerprint !== sourceFingerprint || owner.archive === undefined) return
  const archive = owner.archive
  const owns = () =>
    owners.get(sourceId) === owner && findConnectedSidebarSource(sourceId, sourceFingerprint) !== undefined
  const members = () => {
    const source = findConnectedSidebarSource(sourceId, sourceFingerprint)
    const version = instanceGraphRelease(sourceId)
    if (
      source === undefined ||
      source.linkUp === false ||
      owners.get(sourceId) !== owner ||
      version === undefined ||
      (compareSemver(version, ARCHIVE_ALL_SINCE) ?? -1) < 0 ||
      !owner.allowed(workspaceId)
    )
      return
    const snapshot = owner.snapshot()
    if (snapshot.phase !== 'ready' || snapshot.state !== 'idle') return
    const workspace = snapshot.items.find(row => row.workspaceId === workspaceId)
    const archived = new Set(snapshot.archivedSessionIds)
    return workspace?.sessionIds.filter(id => !archived.has(id))
  }
  const initial = members()
  if (initial === undefined) return
  const expected = new Set(initial)
  return {
    kind: 'archiveWorkspace',
    sourceId,
    sourceLabel,
    sourceFingerprint,
    title,
    count: expected.size,
    async confirm() {
      const current = members()
      if (!current?.length || current.length !== expected.size || current.some(id => !expected.has(id)))
        return 'changed'
      const release = chamberBridge.retainSource(sourceId, sourceFingerprint)
      try {
        let archived: readonly string[]
        try {
          archived = await archive(workspaceId)
        } catch (error) {
          if (!owns()) return 'changed'
          // The generated command returns a structured RPC failure for a definite
          // refusal. Missing transport replies can have applied. Never replay them.
          const code = (error as { rpcError?: { code?: unknown } } | null)?.rpcError?.code
          if (code === 'workspace/sessions-active') return 'active'
          if (typeof code === 'string') return 'failed'
          chamberBridge.requestRefresh(sourceId)
          return 'unknown'
        }
        // An old completion must never remove rows or notify Forge in a replacement boot.
        if (!owns()) return 'changed'
        if (!Array.isArray(archived) || !archived.every(id => typeof id === 'string')) {
          chamberBridge.requestRefresh(sourceId)
          return 'unknown'
        }
        for (const sessionId of archived) chamberBridge.reportSessionRemoved({ sourceId, sessionId })
        chamberBridge.requestRefresh(sourceId)
        if (archived.length) owner.announce(archived)
        return 'archived'
      } finally {
        release()
      }
    },
  }
}

/** Capture one boot at confirmation time. A replacement must never receive its writes. */
export function deletionOwner({ id, sourceFingerprint }: ChamberServerAggregate) {
  const owner = owners.get(id)
  if (!owner?.deleteSession || owner.fingerprint !== sourceFingerprint) return
  const current = () => {
    const source = findConnectedSidebarSource(id, sourceFingerprint)
    return owners.get(id) === owner && source !== undefined && source.linkUp !== false
  }
  return {
    allowed: (sessionId: string, archivedOnly: boolean) => current() && owner.canDelete(sessionId, archivedOnly),
    retain: () => chamberBridge.retainSource(id, sourceFingerprint),
    remove: owner.deleteSession,
    publish(ids: readonly string[], reconcile: boolean) {
      if (!current()) return
      for (const sessionId of ids) chamberBridge.reportSessionRemoved({ sourceId: id, sessionId })
      if (reconcile) chamberBridge.requestSessionListRefresh(id, 'delete')
      chamberBridge.requestRefresh(id)
    },
  }
}
