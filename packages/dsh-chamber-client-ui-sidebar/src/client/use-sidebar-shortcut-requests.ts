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
import { chamberBridge } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { getPaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'
import { expandSearch, getSearchStates } from '@dsh-chamber/dsh-chamber-client-core/search-state'
import {
  shouldHandleShortcut, subscribeShortcutRequests,
  type ShortcutRequestStamp,
} from '@dsh-chamber/dsh-chamber-client-core/shortcut-requests'
import { getViewPrefs, updateViewPrefs } from '@dsh-chamber/dsh-chamber-client-core/view-prefs'

export interface SidebarShortcutRequestOptions {
  readonly chamberInstanceId: string | undefined
  readonly searchWired: boolean
  readonly addWired: boolean
  readonly collapsed: boolean
  readonly toggleSidebar: () => void
  readonly openWorkspaceBrowser: (sourceId: string) => void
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
  useEffect(() => {
    const id = options.chamberInstanceId
    if (id === undefined || (!options.searchWired && !options.addWired)) return
    return subscribeShortcutRequests((request) => {
      // Only the shell whose ctx is currently painted may act. `undefined` (boot) fails
      // closed on purpose: two shells must never open the same request.
      if (getPaintedSource() !== id) return
      if (request.kind === 'search' && !options.searchWired) return
      if (request.kind === 'add' && !options.addWired) return
      const now = performance.now()
      if (last.current.sourceId !== id) {
        last.current = { sourceId: id, kind: '', at: 0 }
      }
      if (!shouldHandleShortcut(last.current, request.kind, now)) return
      const server = chamberBridge.getServers().find(candidate => candidate.id === id)
      if (server?.connected !== true) return
      // The header hides both entries while the aggregate is broken (unless a search
      // capsule is already open); the keyboard must not open a second surface behind
      // the error row.
      if (server.aggregateError !== undefined
        && (request.kind !== 'search' || getSearchStates().get(id)?.expanded !== true)) return
      // Only a request that actually reaches an action consumes the coalesce stamp;
      // a boot/aggregate/disconnected no-op must not suppress the next valid edge.
      last.current = { sourceId: id, kind: request.kind, at: now }
      if (request.kind === 'search') {
        if (options.collapsed) options.toggleSidebar()
        expandSourceFold(id)
        expandSearch(id, { focus: true })
        return
      }
      options.openWorkspaceBrowser(id)
    })
  }, [
    options.chamberInstanceId, options.searchWired, options.addWired, options.collapsed,
    options.toggleSidebar, options.openWorkspaceBrowser,
  ])
}
