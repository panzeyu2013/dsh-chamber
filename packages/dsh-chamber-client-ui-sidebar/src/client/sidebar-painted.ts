/**
 * Painted-shell gate for the sidebar's page-level subscriptions (design 06 §2.5).
 *
 * The projection itself defers behind `painted-source`; every OTHER page-level store the
 * sidebar reads (git flags, search state, panel axis, todo prefs, reading seats) can also
 * publish independently. Hidden shells detach and keep their last visible value. A reveal
 * reads the live snapshot in the same render and reattaches its subscription.
 * Fail-open like the projection: unknown painted fact = visible.
 */
import { createContext, useCallback, useContext, useMemo, useRef, useSyncExternalStore } from 'react'
import { chamberBridge } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import {
  getSourceSearch,
  subscribeSourceSearch,
  type SourceSearchState,
} from '@dsh-chamber/dsh-chamber-client-core/search-state'
import { getViewPrefs, subscribeViewPrefs } from '@dsh-chamber/dsh-chamber-client-core/view-prefs'
import {
  getWorkspaceGitFlagsVersion,
  subscribeWorkspaceGitFlags,
} from '@dsh-chamber/dsh-chamber-client-core/workspace-git-flags'
import { paintedSnapshot, type PaintedSnapshotBox } from './painted-snapshot.ts'
import { sameSidebarRowFacts, sidebarProjection, type SidebarRowFacts } from './sidebar-projection-store.ts'

/**
 * Git-flags version a hidden shell reports: a monotonic version store starts at 0, so -1 can
 * never collide, and the hidden snapshot stays identity-stable (no re-render on publish).
 */
export const HIDDEN_GIT_FLAGS_VERSION = -1
const skipSubscription = (): (() => void) => () => {}

/** Whether navigation is placed in the on-screen shell. */
export const SidebarPaintedContext = createContext(true)

/** Whether this shell is painted (fail-open when the provider is absent). */
export function useSidebarPainted(): boolean {
  return useContext(SidebarPaintedContext)
}

/**
 * Painted-gated git-flags version — the one consumer of the layout channel that must
 * freeze while hidden (design 06 §2.5). The version store is monotonic, so the frozen
 * value is -1: it can never collide with a published version and keeps the hidden
 * snapshot identity-stable.
 */
export function usePaintedGitFlagsVersion(): number {
  const painted = useSidebarPainted()
  return useSyncExternalStore(
    painted ? subscribeWorkspaceGitFlags : skipSubscription,
    () => (painted ? getWorkspaceGitFlagsVersion() : HIDDEN_GIT_FLAGS_VERSION),
    () => getWorkspaceGitFlagsVersion(),
  )
}

/**
 * Subscribe to a page-level store with a painted gate.
 * While hidden the snapshot stays at its last visible value and the listener detaches.
 * While painted the selected snapshot is compared after each store publish.
 * The snapshot rule is `paintedSnapshot` — the SAME pure read-through the projection uses.
 * getSnapshot must perform the live read: React's subscription handler compares its stored
 * snapshot against getSnapshot(), so a captured constant would swallow every publish (the
 * gate would freeze the PAINTED shell too).
 * @param subscribe - store subscription.
 * @param read - live snapshot reader; it MUST return a stable identity while the store is
 *   unchanged (the standard useSyncExternalStore contract) — an allocating reader would
 *   make every comparison fail and render in a loop.
 * @param paintedOverride - gate value for callers above the provider (shell-level hooks).
 * @remarks The frozen value belongs to this component INSTANCE: callers that can re-target
 *   the reader (a source id changing without unmount) must key the component by that id so
 *   the instance is remounted; the freeze is never keyed by reader identity because inline
 *   readers change identity on every render (that would unfreeze hidden shells).
 * @returns the visible-value snapshot.
 */
export function usePaintedExternalStore<T>(
  subscribe: (listener: () => void) => () => void,
  read: () => T,
  paintedOverride?: boolean,
): T {
  const contextPainted = useSidebarPainted()
  const painted = paintedOverride ?? contextPainted
  const lastVisibleRef = useRef<PaintedSnapshotBox<T> | undefined>(undefined)
  const getSnapshot = (): T => paintedSnapshot(painted, lastVisibleRef, read)
  return useSyncExternalStore(painted ? subscribe : skipSubscription, getSnapshot, getSnapshot)
}

/** The page list and the shell's own actions read the same browse facts. */
export function useSidebarBrowseSnapshot(painted: boolean) {
  const servers = usePaintedExternalStore(chamberBridge.subscribe, sidebarProjection.getBrowseSources, painted)
  const viewPrefs = usePaintedExternalStore(subscribeViewPrefs, getViewPrefs, painted)
  return { servers, viewPrefs }
}

/** Read one source's search state. A null source means the consumer needs no search updates. */
export function usePaintedSourceSearch<T>(
  sourceId: string | null,
  select: (search: SourceSearchState | undefined) => T,
  painted?: boolean,
): T {
  const subscribe = useCallback(
    (listener: () => void) => (sourceId === null ? skipSubscription() : subscribeSourceSearch(sourceId, listener)),
    [sourceId],
  )
  return usePaintedExternalStore(
    subscribe,
    () => select(sourceId === null ? undefined : getSourceSearch(sourceId)),
    painted,
  )
}

/** Read just one session's presentation facts from the latest published source. */
export function useSidebarRowFacts(
  sourceId: string,
  sourceFingerprint: string,
  sessionId: string,
): SidebarRowFacts | undefined {
  const row = useMemo(() => {
    const source = { id: sourceId, sourceFingerprint }
    let snapshot: SidebarRowFacts | undefined
    return {
      subscribe: (listener: () => void) => sidebarProjection.subscribeRow(sourceId, sessionId, listener),
      read: () => {
        const facts = sidebarProjection.getSource(source)?.runtime?.sessions[sessionId]
        if (!sameSidebarRowFacts(snapshot, facts)) snapshot = facts
        return snapshot
      },
    }
  }, [sourceId, sourceFingerprint, sessionId])
  return usePaintedExternalStore(row.subscribe, row.read)
}
