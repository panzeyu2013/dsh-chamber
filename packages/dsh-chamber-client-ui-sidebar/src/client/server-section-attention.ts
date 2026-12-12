import { useMemo } from 'react'
import {
  chamberBridge,
  type ChamberServerAggregate,
  type ChamberServerWorkspace,
} from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import {
  SESSION_ROWS_ATTENTION_AUTO_MAX,
  SESSION_ROWS_VISIBLE_FIRST,
} from '@dsh-chamber/dsh-chamber-client-core/session-row-window'
import { usePaintedExternalStore } from './sidebar-painted.ts'
import { sidebarProjection } from './sidebar-projection-store.ts'

type Candidate = { sessionId: string; index: number }
const NO_ATTENTION: ReadonlyMap<string, number> = new Map()
const skipSubscription = () => () => {}

/** Only slots beyond the default window can affect disclosure or row mounting. */
export function windowAttentionCandidates(
  sessions: readonly ChamberServerWorkspace['sessions'][number][],
): Candidate[] {
  const leadingBlank = sessions[0]?.blank === true ? 1 : 0
  const end = Math.min(sessions.length - leadingBlank, SESSION_ROWS_ATTENTION_AUTO_MAX)
  const candidates: Candidate[] = []
  for (let index = SESSION_ROWS_VISIBLE_FIRST; index < end; index += 1) {
    candidates.push({ sessionId: sessions[index + leadingBlank]!.id, index })
  }
  return candidates
}

/** In the common case the bounded attention prefix fits inside the default window. */
export function useServerSectionAttention(
  { id, sourceFingerprint }: ChamberServerAggregate,
  workspaces: readonly ChamberServerWorkspace[],
  sessionsOf: (workspace: ChamberServerWorkspace) => ChamberServerWorkspace['sessions'],
  currentId: string | undefined,
  enabled: boolean,
): ReadonlyMap<string, number> {
  const candidates = useMemo(() => {
    const result = new Map<string, Candidate[]>()
    if (enabled)
      for (const workspace of workspaces) {
        const rows = windowAttentionCandidates(sessionsOf(workspace))
        if (rows.length > 0) result.set(workspace.id, rows)
      }
    return result
  }, [workspaces, sessionsOf, enabled])
  const read = useMemo(() => {
    let result = NO_ATTENTION
    let previous: NonNullable<ChamberServerAggregate['runtime']>['sessions'] | undefined
    let initialized = false
    return () => {
      if (candidates.size === 0) return NO_ATTENTION
      const sessions = sidebarProjection.getSource({ id, sourceFingerprint })?.runtime?.sessions
      if (initialized && previous === sessions) return result
      previous = sessions
      initialized = true
      const next = new Map<string, number>()
      for (const [workspaceId, rows] of candidates) {
        for (let cursor = rows.length - 1; cursor >= 0; cursor--) {
          const { sessionId, index } = rows[cursor]
          const fact = sessions?.[sessionId]
          if (
            sessionId === currentId ||
            fact?.running === true ||
            (fact?.runningSubagents ?? 0) > 0 ||
            fact?.pending !== undefined ||
            fact?.completed === true
          ) {
            next.set(workspaceId, index)
            break
          }
        }
      }
      if (next.size !== result.size || [...next].some(([key, value]) => result.get(key) !== value)) result = next
      return result
    }
  }, [id, sourceFingerprint, currentId, candidates])
  return usePaintedExternalStore(candidates.size === 0 ? skipSubscription : chamberBridge.subscribe, read)
}
