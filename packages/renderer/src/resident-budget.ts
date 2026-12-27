interface IdleSessionState {
  readonly running: boolean
  readonly openState: string
  readonly historyLoadStatus: string
  readonly awaitingFirstTurn: boolean
  readonly pendingSubmissions: readonly unknown[]
}

interface IdleSessionRow {
  readonly id: string
  readonly running: boolean
  readonly retainedBy: Readonly<Record<string, number>>
}

interface SessionReadFace {
  readonly list: { getSnapshot(): { phase: string; byId: Readonly<Record<string, IdleSessionRow>> } }
  binding(id: string): { ctx: unknown; session: { getSnapshot(): IdleSessionState } } | undefined
}

interface InputReadFace {
  readonly input: {
    for(scope: unknown): {
      state: {
        getSnapshot(): {
          phase: string
          draft: string
          attachmentIds: readonly unknown[]
          chamberUnconfirmed?: unknown
        }
      }
    }
  }
}

/** Positive evidence that a source can cold-start without interrupting its UI state. */
export function canReleaseIdleView(context: { get(key: string, required: false): unknown }): boolean {
  try {
    const savedReading = context.get('chamberHasAnySavedReadingPosition', false) as (() => boolean) | undefined
    const sidebar = context.get('sidebarRight', false) as
      | {
          openTabs: { getSnapshot(): readonly { sessionId: string }[] }
        }
      | undefined
    const tabs = sidebar?.openTabs.getSnapshot()
    if (savedReading?.() !== false || tabs === undefined) return false

    const sessions = context.get('sessions', false) as SessionReadFace | undefined
    const catalog = sessions?.list.getSnapshot()
    if (sessions === undefined || catalog?.phase !== 'ready') return false
    // The inventory starts from page storage, which can include other sources.
    if (
      tabs.some(
        tab =>
          typeof tab.sessionId !== 'string' ||
          Object.hasOwn(catalog.byId, tab.sessionId) ||
          sessions.binding(tab.sessionId) !== undefined,
      )
    )
      return false
    const conversation = context.get('conversation', false) as InputReadFace | undefined
    return Object.values(catalog.byId).every(row => {
      if (row.running) return false
      const retainers = Object.keys(row.retainedBy)
      if (retainers.length === 0) return true
      // The selected session mounts a right-sidebar seat even with no tabs.
      // Its reference requires the same idle checks as the main conversation.
      if (retainers.some(source => source !== 'mainView' && source !== 'recentViews' && source !== 'sidebarView'))
        return false
      const binding = sessions.binding(row.id)
      if (binding === undefined) return false
      const session = binding.session.getSnapshot()
      const input = conversation?.input.for(binding.ctx).state.getSnapshot()
      return (
        !session.running &&
        session.openState === 'open' &&
        session.historyLoadStatus === 'idle' &&
        !session.awaitingFirstTurn &&
        session.pendingSubmissions.length === 0 &&
        input?.phase === 'plain' &&
        input.chamberUnconfirmed === undefined &&
        input.draft === '' &&
        input.attachmentIds.length === 0
      )
    })
  } catch {
    return false
  }
}

/** Reserve the most recently used sources and consider older ones in LRU order. */
export function olderIdleViews(
  ids: readonly string[],
  lastActiveAt: Readonly<Record<string, number>>,
  reserve: number,
): string[] {
  return [...ids]
    .sort((a, b) => (lastActiveAt[b] ?? 0) - (lastActiveAt[a] ?? 0))
    .slice(reserve)
    .reverse()
}
