/**
 * Neutral indexes for projecting the same session facts from host and client.
 * Callers own the observation lifetime. No request bodies or transport handles.
 */
import type { SessionStatePendingKind } from './session-state.ts'
export { aggregateSubagentLineage, type SubagentDescendants } from './subagent-lineage.ts'

/**
 * Several requests can be outstanding for one session. The wire has a
 * single pendingKind, so project the most recent remaining request. An
 * event id belongs to one request, including across duplicate deliveries.
 */
export function createPendingRequestIndex() {
  // Each session forms an ordered list. Index the nodes by event id so
  // cancellation (even in the middle) never scans other pending requests.
  interface Request {
    id: string
    sessionId: string
    kind: SessionStatePendingKind
    older?: Request
    newer?: Request
  }
  const byEvent = new Map<string, Request>()
  const latest = new Map<string, Request>()

  return {
    add(id: string, sessionId: string, kind: SessionStatePendingKind): boolean {
      if (byEvent.has(id)) return false
      const older = latest.get(sessionId)
      const request: Request = { id, sessionId, kind, older }
      if (older) older.newer = request
      latest.set(sessionId, request)
      byEvent.set(id, request)
      return true
    },
    remove(id: string) {
      const request = byEvent.get(id)
      if (!request) return
      const { sessionId, older, newer } = request
      byEvent.delete(id)
      if (older) older.newer = newer
      if (newer) newer.older = older
      else if (older) latest.set(sessionId, older)
      else latest.delete(sessionId)
      return { sessionId, kind: latest.get(sessionId)?.kind ?? null }
    },
    forget(sessionId: string) {
      let request = latest.get(sessionId)
      while (request) {
        byEvent.delete(request.id)
        request = request.older
      }
      latest.delete(sessionId)
    },
    clear() {
      byEvent.clear()
      latest.clear()
    },
  }
}
