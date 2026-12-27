import {
  DEFAULT_FOLLOW_TIMEOUT_MS,
  DEFAULT_MUX_RECONNECT_MAX_MS,
  DEFAULT_MUX_RECONNECT_MIN_MS,
  DEFAULT_WATERFALL_GRACE_MS,
  authCookieFor,
  createSessionMux,
  type MuxKickReason,
  type SessionListBaselineItem,
  type SessionStateHostInfo,
  type SessionStateHostState,
} from '@dsh-chamber/control-plane'

import type { SessionStateObserver, SessionStateObserverDeps } from '../session-state-types.ts'
import { createObserverReads } from './observer-reads.ts'

/** Event-silence window handed to the mux (R21). */
export const DEFAULT_EVENT_SILENCE_MS = 45_000
/** Periodic full baseline in sse mode (correctness component). */
export const DEFAULT_RECONCILE_MS = 60_000
/** Baseline cadence while the live event stream is unavailable (poll mode). */
export const DEFAULT_POLL_MS = 15_000
export const DEFAULT_TICK_MS = 5_000
export function createSessionStateObserver(deps: SessionStateObserverDeps): SessionStateObserver {
  const store = deps.store
  const now = deps.now ?? (() => Date.now())
  const reconcileMs = deps.reconcileMs ?? DEFAULT_RECONCILE_MS
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS
  const tickMs = deps.tickMs ?? DEFAULT_TICK_MS
  let degraded = false
  let lastError: string | null = null
  let started = false
  let lastHost: string | null = null
  let ticker: ReturnType<typeof setInterval> | null = null

  function refreshHost(): boolean {
    const state: SessionStateHostState = started ? deps.getHostState() : 'stopped'
    const baseUrl = started ? deps.getBaseUrl() : null
    const serviceable = baseUrl !== null && (state === 'ready' || state === 'degraded')
    const nextHost = serviceable ? baseUrl : null
    const changed = nextHost !== lastHost
    if (changed) {
      lastHost = nextHost
      reads.retire()
    }
    store.setHost({ state, serviceable })
    return changed
  }

  // Only lifecycle edges and the periodic tick can initiate a rebind. Mux
  // status callbacks may be synchronous and must never open a second socket.
  function syncEndpoint() {
    if (refreshHost()) mux.kick('host-ready')
  }

  let lastReady = false
  function refreshMode(): void {
    if (!started) return
    const status = mux.status()
    if (status.ready !== lastReady) {
      lastReady = status.ready
      reads.retire()
      store.clearGoalActivations(now())
    }
    store.setMode(lastReady ? 'sse' : 'poll')
  }

  function applyBaseline(items: readonly SessionListBaselineItem[], at: number, canClassify: boolean): void {
    const edges = store.applyBaseline(items, { at })
    refreshHost()
    // Poll mode has no follow carrier: an unreadable tail there would fabricate
    // unread on every user stop, so offline edges degrade to unknown, not armed.
    if (!canClassify) {
      if (edges.length > 0) degraded = true
      return
    }
    for (const edge of edges) void reads.probeCompletion(edge)
  }

  function onTick(): void {
    if (!started) return
    if (lastHost !== deps.getBaseUrl()) syncEndpoint()
    const muxStatus = mux.status()
    if (muxStatus.ready) {
      // Periodic reconciliation is a correctness component: forwarded emit events have no retransmission.
      if (now() - (muxStatus.lastBaselineAt ?? 0) >= reconcileMs) mux.kick('tick')
      return
    }
    reads.pollIfDue(pollMs)
  }

  function onBaselineError(error: unknown): void {
    degraded = true
    lastError = error instanceof Error ? error.message : String(error)
    store.setHost({ state: 'unknown', serviceable: false })
  }

  function onStatus(sessionId: string, running: boolean, at: number): void {
    const edges = store.applyStatus(sessionId, running, at)
    for (const edge of edges) void reads.probeCompletion(edge)
  }

  const mux =
    deps.mux ??
    createSessionMux({
      getBaseUrl: deps.getBaseUrl,
      authCookieFor,
      call: deps.call,
      openSocket: deps.openSocket,
      otherMuxClientsAttached: deps.otherMuxClientsAttached,
      onBaseline: (items, info) => {
        applyBaseline(items, info.at, true)
      },
      onBaselineError,
      onStatus,
      onActivity: (sessionId, updatedAt, at) => store.applyActivity(sessionId, updatedAt, at),
      onAdded: (item, at) => store.applyAdded(item, at),
      onRemoved: (sessionId, at) => store.applyRemoved(sessionId, at),
      onGoalActivation: event => store.applyGoalActivation(event, now()),
      onPending: (sessionId, kind, eventId, at) => store.applyPending(sessionId, kind, at, eventId),
      onCancel: (eventId, at) => store.cancelPending(eventId, at),
      onStatusChange: () => {
        refreshMode()
        refreshHost()
      },
      onSilence: () => {
        degraded = true
      },
      onWarn: message => {
        deps.logger.warn('gateway session-state: ' + message)
      },
      now,
      waterfallGraceMs: deps.waterfallGraceMs ?? DEFAULT_WATERFALL_GRACE_MS,
      reconnectMinMs: deps.reconnectMinMs ?? DEFAULT_MUX_RECONNECT_MIN_MS,
      reconnectMaxMs: deps.reconnectMaxMs ?? DEFAULT_MUX_RECONNECT_MAX_MS,
      followTimeoutMs: DEFAULT_FOLLOW_TIMEOUT_MS,
      silenceTimeoutMs: deps.silenceTimeoutMs ?? DEFAULT_EVENT_SILENCE_MS,
    })

  const reads = createObserverReads(deps, mux, now, applyBaseline, onBaselineError)
  return {
    start(): void {
      if (started) return syncEndpoint()
      started = true
      store.setMode('poll')
      refreshHost()
      mux.start()
      refreshMode()
      if (ticker === null) {
        ticker = setInterval(onTick, tickMs)
        ticker.unref?.()
      }
    },

    stop(): void {
      if (ticker !== null) {
        clearInterval(ticker)
        ticker = null
      }
      if (!started) {
        refreshHost()
        return
      }
      started = false
      reads.retire()
      // dropSocket releases every held request through onCancel.
      mux.stop()
      if (lastReady) store.clearGoalActivations(now())
      lastReady = false
      refreshHost()
    },

    kick(reason: MuxKickReason): void {
      if (!started) return
      mux.kick(reason)
      refreshMode()
      // A host-ready kick may find the event stream still unavailable; baseline once instead of waiting a tick.
      if (reason === 'host-ready' && !mux.status().ready) void reads.pollBaseline()
    },

    status: () => reads.status(degraded, lastError),
    hostInfo(): SessionStateHostInfo {
      return {
        now: now(),
        serviceable: started && lastHost !== null && lastHost === deps.getBaseUrl(),
        state: started ? deps.getHostState() : 'stopped',
      }
    },
  }
}
