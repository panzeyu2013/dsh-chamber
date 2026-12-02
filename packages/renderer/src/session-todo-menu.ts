import { chamberBridge, type ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { orderServersForDisplay } from '@dsh-chamber/dsh-chamber-client-core/derive'
import { getPaintedSource, subscribePaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'
import { deriveTodoAttention, type TodoAttentionKind } from '@dsh-chamber/dsh-chamber-client-core/todo-attention'
import { getTodoPrefs, subscribeTodoPrefs, type SidebarTodoPrefs } from '@dsh-chamber/dsh-chamber-client-core/todo-prefs'
import { getViewPrefs, subscribeViewPrefs } from '@dsh-chamber/dsh-chamber-client-core/view-prefs'
import { deliveryMatchesCurrentSource, type SourceOwnershipRegistry } from './deep-link-activation.ts'
import { currentPageForeground, subscribePageForeground } from './page-attention.ts'

const MENU_LIMIT = 8
const SIDECAR_READY = 'dsh-chamber:sidecar-ready'

export interface SessionTodoMenuTarget {
  sourceId: string
  sourceFingerprint: string
  sessionId: string
}

interface SessionTodoMenuItem extends SessionTodoMenuTarget {
  title: string
  sourceLabel: string
  kind: TodoAttentionKind
  stale: boolean
}

interface SessionTodoMenuSnapshot {
  items: SessionTodoMenuItem[]
  remaining: number
}

export interface SessionTodoMenuSurface {
  publish(snapshot: SessionTodoMenuSnapshot): Promise<boolean>
  onOpen(callback: (target: SessionTodoMenuTarget) => void): () => void
}

function boundedMenuText(value: string, limit: number): string {
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '')
}

export function projectSessionTodoMenu(
  servers: readonly ChamberServerAggregate[],
  prefs: SidebarTodoPrefs,
  viewingSourceId: string | undefined,
): SessionTodoMenuSnapshot {
  if (!prefs.enabled) return { items: [], remaining: 0 }
  const byId = new Map(servers.map(source => [source.id, source]))
  const entries = deriveTodoAttention(servers, {
    viewingSourceId,
    viewingSessionId: viewingSourceId === undefined ? undefined : byId.get(viewingSourceId)?.runtime?.current,
    filters: { ask: prefs.onAsk, request: prefs.onRequest, completed: prefs.onComplete },
  })
  const items = entries.slice(0, MENU_LIMIT).map(entry => {
    const source = byId.get(entry.sourceId)!
    return {
      sourceId: source.id,
      sourceFingerprint: source.sourceFingerprint,
      sessionId: entry.sessionId,
      title: boundedMenuText(entry.displayTitle, 256),
      sourceLabel: boundedMenuText(source.label || source.id, 128),
      kind: entry.kind,
      stale: entry.stale === true,
    }
  })
  return { items, remaining: entries.length - items.length }
}

export function hasSessionTodoMenuTarget(
  servers: readonly ChamberServerAggregate[],
  target: SessionTodoMenuTarget,
): boolean {
  const source = servers.find(server => server.id === target.sourceId && server.sourceFingerprint === target.sourceFingerprint)
  return source?.workspaces.some(workspace => workspace.sessions.some(session =>
    session.id === target.sessionId && session.archived !== true,
  )) === true
}

/** One subscription set for the page, including when the AppKit window is hidden. */
export function attachSessionTodoMenu(
  bridgeReady: boolean,
  getOwners: () => SourceOwnershipRegistry | null,
): (() => void) | undefined {
  const bridge = window.dshChamber?.sessionTodoMenu
  if (!bridgeReady || bridge === undefined) return
  let disposed = false
  let scheduled = false
  let serverOrder = getViewPrefs().serverOrder
  let publication: { signature: string } | undefined
  const publish = (): void => {
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (disposed) return
      const servers = orderServersForDisplay(chamberBridge.getServers(), serverOrder)
      const snapshot = projectSessionTodoMenu(servers, getTodoPrefs(),
        currentPageForeground() ? getPaintedSource() : undefined)
      const signature = JSON.stringify(snapshot)
      if (signature === publication?.signature) return
      const attempt = { signature }
      publication = attempt
      const discard = (): void => {
        if (publication === attempt) publication = undefined
      }
      void bridge.publish(snapshot).then(ok => { if (!ok) discard() }, discard)
    })
  }
  const unsubscribes = [
    bridge.onOpen(target => {
      const owners = getOwners()
      if (!target || owners === null || !deliveryMatchesCurrentSource(owners, target.sourceId, target.sourceFingerprint)) return
      if (hasSessionTodoMenuTarget(chamberBridge.getServers(), target)) chamberBridge.requestOpenSession(target.sourceId, target.sessionId)
    }),
    chamberBridge.subscribe(publish), subscribeTodoPrefs(publish),
    subscribePaintedSource(publish), subscribePageForeground(publish),
    subscribeViewPrefs(() => {
      const next = getViewPrefs().serverOrder
      if (next === serverOrder) return
      serverOrder = next
      publish()
    }),
  ]
  const republish = (): void => {
    publication = undefined
    publish()
  }
  window.addEventListener(SIDECAR_READY, republish)
  publish()
  return () => {
    disposed = true
    window.removeEventListener(SIDECAR_READY, republish)
    for (const unsubscribe of unsubscribes) unsubscribe()
  }
}
