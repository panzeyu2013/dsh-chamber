/** Live row-menu inputs shared by the sidebar and the upstream popup. */
import type { ContextMenuTarget, MenuAction } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { chamberBridge, type ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { observeSessionOpenIn } from '@dsh-chamber/dsh-chamber-client-core/session-open-in'
import { readingReadyOf, subscribeReadingSeats } from './reading-seat.ts'

export const SIDEBAR_ROW_MENU = 'chamber.sidebar.row'

type RowInput = { subscribe(listener: () => void): () => void }

declare module '@deepseek-ai/dsh-client-ui-context-menu/client' {
  interface ContextMenuTargetMap {
    [SIDEBAR_ROW_MENU]: { rowId: string; sourceId: string; input?: RowInput; actions: () => readonly MenuAction[] }
  }
}

/** Resolve the same source incarnation even when another shell paints the row. */
export function findConnectedSidebarSource(sourceId: string, fingerprint: string): ChamberServerAggregate | undefined {
  return chamberBridge
    .getServers()
    .find(source => source.id === sourceId && source.sourceFingerprint === fingerprint && source.connected)
}

const projectedSources = { getSnapshot: chamberBridge.getServers, subscribe: chamberBridge.subscribe }

/** The upstream registry detaches these observers when the popup closes. */
export function observeSidebarRowMenu({ sourceId, input }: { sourceId: string; input?: RowInput }) {
  return [
    projectedSources,
    ...(input ? [input] : []),
    observeSessionOpenIn(sourceId),
    { getSnapshot: () => readingReadyOf(sourceId), subscribe: subscribeReadingSeats },
  ]
}

/** Keep the target identity stable and read updated facts only while resolving its actions. */
export function sidebarRowMenu(
  rowId: string,
  { id: sourceId, sourceFingerprint }: Pick<ChamberServerAggregate, 'id' | 'sourceFingerprint'>,
  actions: (source: ChamberServerAggregate) => readonly MenuAction[],
  input?: RowInput,
): ContextMenuTarget {
  const resolve = () => {
    const source = findConnectedSidebarSource(sourceId, sourceFingerprint)
    return source === undefined ? [] : actions(source)
  }
  return { kind: SIDEBAR_ROW_MENU, value: { rowId, sourceId, actions: resolve, input } }
}
