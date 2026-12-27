import {
  DEFAULT_BASELINE_TIMEOUT_MS,
  SESSION_LIST_MAX_RESPONSE_BYTES,
  SESSION_LIST_PAYLOAD,
  call as controlPlaneCall,
  parseSessionListBaselineItems,
  type MuxUnaryCall,
  type SessionMuxStatus,
  type SessionListBaselineItem,
  type SessionTurnEnd,
} from '@dsh-chamber/control-plane'

import type { SessionStateObserverStatus, CompletionEdge, SessionStateObserverDeps } from '../session-state-types.ts'
import type { SessionMux } from '@dsh-chamber/control-plane'

/** Poll and follow answers belong to one host and event-stream generation.
 * The carrier can finish after cancellation, including after a same-URL restart. */
export function createObserverReads(
  deps: SessionStateObserverDeps,
  mux: SessionMux,
  now: () => number,
  applyBaseline: (items: readonly SessionListBaselineItem[], at: number, canClassify: boolean) => void,
  onBaselineError: (error: unknown) => void,
) {
  const store = deps.store
  const call: MuxUnaryCall = deps.call ?? (controlPlaneCall as unknown as MuxUnaryCall)
  const baselineTimeoutMs = deps.baselineTimeoutMs ?? DEFAULT_BASELINE_TIMEOUT_MS
  let followReads = 0
  let followFailures = 0
  let lastPollBaselineAt = 0
  let poll: { baseUrl: string; controller: AbortController } | null = null

  function cancelPoll(): void {
    const previous = poll
    poll = null
    previous?.controller.abort()
  }
  // Both ready edges end the previous generation. A cancelled follow resolving
  // null must not arm unread. A later baseline can retry the same edge.
  let readingEdges = new Set<CompletionEdge>()

  function retire() {
    readingEdges = new Set()
    cancelPoll()
    lastPollBaselineAt = 0
  }
  // The poll belongs to this host and this offline interval. A transport can still
  // resolve after abort, so check ownership again on both success and failure.
  async function pollBaseline(): Promise<void> {
    const baseUrl = deps.getBaseUrl()
    if (poll?.baseUrl === baseUrl) return
    cancelPoll()
    if (baseUrl === null) return
    lastPollBaselineAt = now()
    const current = { baseUrl, controller: new AbortController() }
    poll = current
    const ownsPoll = () => poll === current && !mux.status().ready && deps.getBaseUrl() === baseUrl
    try {
      const response = await call(baseUrl, 'session/list', SESSION_LIST_PAYLOAD, {
        signal: current.controller.signal,
        timeoutMs: baselineTimeoutMs,
        maxResponseBytes: SESSION_LIST_MAX_RESPONSE_BYTES,
      })
      if (!ownsPoll()) return
      if (response.result.ok !== true)
        throw new Error('session/list failed: ' + (response.result.error?.code ?? 'unknown'))
      const items = parseSessionListBaselineItems(response.result.value)
      if (items === null) throw new Error('session/list returned a malformed baseline')
      applyBaseline(items, now(), false)
    } catch (error) {
      if (ownsPoll()) onBaselineError(error)
    } finally {
      if (poll === current) poll = null
    }
  }
  async function probeCompletion(edge: CompletionEdge): Promise<void> {
    const baseUrl = deps.getBaseUrl()
    if (baseUrl === null || !mux.status().ready) return
    const owner = readingEdges
    if (owner.has(edge)) return
    owner.add(edge)
    followReads += 1
    let turnEnd: SessionTurnEnd | null = null
    try {
      turnEnd = await mux.followTurnEndOnce(edge.sessionId)
    } catch {
      turnEnd = null
    } finally {
      owner.delete(edge)
    }
    if (owner !== readingEdges || deps.getBaseUrl() !== baseUrl || !mux.status().ready) return
    const unreadable = turnEnd === null
    if (unreadable) {
      followFailures += 1
    }
    store.settleCompletion(edge, { at: now(), turnEnd, unreadable })
  }

  return {
    retire,
    pollBaseline,
    probeCompletion,
    pollIfDue(interval: number) {
      if (now() - lastPollBaselineAt >= interval) void pollBaseline()
    },
    status(degraded: boolean, lastError: string | null): SessionStateObserverStatus {
      const muxStatus: SessionMuxStatus = mux.status()
      return {
        mode: muxStatus.ready ? 'sse' : store.mode() === 'off' ? 'off' : 'poll',
        ready: muxStatus.ready,
        baselineAt: muxStatus.lastBaselineAt,
        lastEventAt: muxStatus.lastEventAt,
        eventsReceived: muxStatus.eventsReceived,
        muxBaselines: muxStatus.baselines,
        reconnects: muxStatus.reconnects,
        lastError: muxStatus.lastError ?? lastError,
        degraded: degraded || followFailures > 0 || muxStatus.eventsDegraded,
        heldWaterfalls: muxStatus.heldWaterfalls,
        followReads,
        followFailures,
        clientId: muxStatus.clientId,
      }
    },
  }
}
