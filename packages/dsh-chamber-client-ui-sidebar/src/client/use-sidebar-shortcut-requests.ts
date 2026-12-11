/**
 * Painted-shell consumer of page-level shortcut requests (P1-4).
 *
 * The page bus carries only a kind: the shell that is currently painted decides
 * which source the gesture is for. Hidden shells still publish (their ShortcutsService
 * may be the one that consumed the key), but they never open UI. A request is
 * dropped when no shell is painted, when the source is disconnected, or when the
 * matching bridge signal is not ready; there is no queue and no replay.
 */
import { useEffect, useRef } from 'react'
import { chamberBridge, type ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { getPaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'
import { expandSearch, getSourceSearch } from '@dsh-chamber/dsh-chamber-client-core/search-state'
import { subscribeShortcutRequests, type ShortcutRequestStamp } from '@dsh-chamber/dsh-chamber-client-core/shortcut-requests'
import { getViewPrefs, updateViewPrefs } from '@dsh-chamber/dsh-chamber-client-core/view-prefs'
import { decidePageShortcut } from './sidebar-shortcut-decision.ts'

export interface SidebarShortcutRequestOptions {
  readonly chamberInstanceId: string | undefined
  readonly searchWired: boolean
  readonly addWired: boolean
  readonly collapsed: boolean
  readonly toggleSidebar: () => void
  readonly openWorkspaceBrowser: (server: ChamberServerAggregate) => void
}

interface ConsumerStamp extends ShortcutRequestStamp {
  readonly sourceId: string | undefined
}

/** Expand the source extra-fold when the page-level search shortcut asks for its capsule. */
function expandSourceFold(sourceId: string): void {
  if (getViewPrefs().sourceFolded?.[sourceId] !== true) return
  updateViewPrefs(prev => {
    const sourceFolded = { ...(prev.sourceFolded ?? {}) }
    delete sourceFolded[sourceId]
    return { ...prev, sourceFolded }
  })
}

/**
 * Subscribe this shell to page shortcut requests.
 * @param options - instance identity, per-kind readiness, collapse state, actions.
 */
export function useSidebarShortcutRequests(options: SidebarShortcutRequestOptions): void {
  const last = useRef<ConsumerStamp>({ sourceId: undefined, kind: '', at: 0 })
  // Actions/callbacks are refreshed by the render but are not subscription keys: the
  // dialog opener is a fresh closure every render, so depending on it would rebuild the
  // page-bus subscription on every sidebar render.
  const stable = useRef(options)
  stable.current = options
  useEffect(() => {
    const initial = stable.current
    const id = initial.chamberInstanceId
    if (id === undefined || (!initial.searchWired && !initial.addWired)) return
    return subscribeShortcutRequests((request) => {
      const current = stable.current
      const now = performance.now()
      if (last.current.sourceId !== id) {
        last.current = { sourceId: id, kind: '', at: 0 }
      }
      const server = chamberBridge.getServers().find(candidate => candidate.id === id)
      if (server === undefined) return
      const action = decidePageShortcut({
        kind: request.kind,
        paintedSource: getPaintedSource(),
        instanceId: id,
        searchWired: current.searchWired,
        addWired: current.addWired,
        connected: server.connected,
        aggregateError: server.aggregateError !== undefined,
        searchExpanded: getSourceSearch(id)?.expanded === true,
        stamp: last.current,
        now,
      })
      if (action === null) return
      // Only a request that actually reaches an action consumes the coalesce stamp;
      // a boot/aggregate/disconnected no-op must not suppress the next valid edge.
      last.current = { sourceId: id, kind: action, at: now }
      if (action === 'search') {
        if (current.collapsed) current.toggleSidebar()
        expandSourceFold(id)
        expandSearch(id, { focus: true })
        return
      }
      current.openWorkspaceBrowser(server)
    })
  }, [
    options.chamberInstanceId, options.searchWired, options.addWired,
  ])
}
