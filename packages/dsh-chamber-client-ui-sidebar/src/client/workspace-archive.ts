/** A workspace row can be painted by a different shell. Ask its owner for the
 * full membership and access decision, and send exactly one Host operation. */
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { chamberBridge, isValidProducerSourceFingerprint, type ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { instanceGraphRelease } from '@dsh-chamber/dsh-chamber-client-core/client-plugin-loader'
import { compareSemver } from '@dsh-chamber/dsh-chamber-client-core/semver'
import { findConnectedSidebarSource } from './sidebar-row-menu.ts'

/** The owner always passes remoteAccess, even on releases predating this method. */
const ARCHIVE_ALL_SINCE = '0.2.3-alpha.4'

interface ArchiveOwner {
  fingerprint: string
  generation: number
  allowed(workspaceId: string): boolean
  snapshot(): Pick<WorkspaceSnapshot, 'phase' | 'state' | 'items' | 'archivedSessionIds'>
  archive(workspaceId: string): Promise<readonly string[]>
  announce(ids: readonly string[]): void
}

const owners = new Map<string, ArchiveOwner>()

export function bindWorkspaceArchive(ctx: Context): void {
  const id = ctx.get<string | undefined>('chamberInstanceId', false)
  const fingerprint = ctx.get<string | undefined>('chamberSourceFingerprint', false)
  const generation = ctx.get<number | undefined>('chamberBootGeneration', false) ?? 0
  if (id === undefined || !isValidProducerSourceFingerprint(id, fingerprint)) return
  ctx.inject(['uiWorkspace', 'workspaces', 'remoteAccess'], (scope: Context) => {
    const navigation = scope.get<{ archiveAllSessions?(workspaceId: string): Promise<readonly string[]> }>('uiWorkspace')
    const archive = navigation.archiveAllSessions?.bind(navigation)
    if (!archive) return
    scope.effect(() => {
      // A delayed older boot cannot replace the currently mounted source.
      if ((owners.get(id)?.generation ?? 0) > generation) return
      const owner: ArchiveOwner = {
        fingerprint, generation,
        allowed: workspaceId => scope.remoteAccess.source('workspace', workspaceId, 'workspace/archiveAllSessions').getSnapshot(),
        snapshot: () => scope.workspaces.list.getSnapshot(),
        archive,
        announce: ids => scope.emit('workspace/sessions-archived', ids),
      }
      owners.set(id, owner)
      return () => { if (owners.get(id) === owner) owners.delete(id) }
    }, 'dsh-chamber: workspace archive owner')
  })
}

export interface WorkspaceArchiveRequest {
  sourceId: string
  sourceLabel: string
  sourceFingerprint: string
  title: string
  count: number
  confirm(): Promise<'archived' | 'changed' | 'active' | 'failed'>
}

/** A menu action and its confirmation are both scoped to this boot. Recheck
 * permissions and membership at commit so a stale prompt cannot grow its scope. */
export function workspaceArchiveRequest(
  { id: sourceId, label: sourceLabel, sourceFingerprint }: ChamberServerAggregate,
  workspaceId: string,
  title: string,
): WorkspaceArchiveRequest | undefined {
  const owner = owners.get(sourceId)
  if (owner?.fingerprint !== sourceFingerprint) return
  const members = () => {
    const source = findConnectedSidebarSource(sourceId, sourceFingerprint)
    const version = instanceGraphRelease(sourceId)
    if (source === undefined || source.linkUp === false || owners.get(sourceId) !== owner
      || version === undefined || (compareSemver(version, ARCHIVE_ALL_SINCE) ?? -1) < 0
      || !owner.allowed(workspaceId)) return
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
    sourceId, sourceLabel, sourceFingerprint, title, count: expected.size,
    async confirm() {
      const current = members()
      if (!current?.length || current.length !== expected.size || current.some(id => !expected.has(id))) return 'changed'
      let archived: readonly string[]
      try {
        archived = await owner.archive(workspaceId)
      } catch (error) {
        const code = (error as { rpcError?: { code?: unknown } } | null)?.rpcError?.code
        return code === 'workspace/sessions-active' ? 'active' : 'failed'
      }
      // An old completion must never remove rows or notify Forge in a replacement boot.
      if (archived.length && owners.get(sourceId) === owner && findConnectedSidebarSource(sourceId, sourceFingerprint)) {
        for (const sessionId of archived) chamberBridge.reportSessionRemoved({ sourceId, sessionId })
        chamberBridge.requestRefresh(sourceId)
        owner.announce(archived)
      }
      return 'archived'
    },
  }
}
