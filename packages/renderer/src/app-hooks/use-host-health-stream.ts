/**
 * Host health stream + low-frequency polling. The control plane streams every machine
 * transition (starting -> ready flips immediately, no periodic health poll); the page
 * channel reconnects and the health subscription snapshots on subscribe, and a failed
 * stream falls back to one-shot /health. The connection rows and the registry poll on the
 * same slow cadence (background phases skipped; the visibility effect compensates), and
 * beforeunload disposes every shell. Split out of App.tsx (B1-3i).
 */
import { useEffect } from 'react'
import { api, type HealthResponse } from '../api.ts'
import { CONNECTIONS_POLL_MS } from '../host/budgets.ts'
import { startForegroundInterval } from '../background-phase.ts'

export interface HostHealthStreamInputs {
  refreshHealth: () => Promise<unknown>
  refreshConnections: () => Promise<unknown>
  refreshRemotes: () => Promise<unknown>
  pollAggregatesRef: { current: () => void }
  setHealth: (value: HealthResponse) => void
  setHealthError: (value: string | null) => void
  setHealthErrorAt: (value: number | null) => void
  rosterGate: { isListenerReady(): boolean }
  disposeAllShells: () => void
}

export function useHostHealthStream(inputs: HostHealthStreamInputs): void {
  const {
    refreshHealth,
    refreshConnections,
    refreshRemotes,
    pollAggregatesRef,
    setHealth,
    setHealthError,
    setHealthErrorAt,
    rosterGate,
    disposeAllShells,
  } = inputs
  useEffect(() => {
    let cancelled = false

    void refreshHealth()
    void refreshConnections()
    pollAggregatesRef.current()

    // Local status push channel: the control plane streams every machine transition (starting →
    // ready flips immediately, no periodic health poll). The page channel reconnects and the health
    // subscription snapshots on subscribe; a failed stream falls back to one-shot /health.
    const healthEvents = api.host.healthEvents()
    healthEvents.onmessage = event => {
      if (cancelled) return
      try {
        const payload = JSON.parse(event.data) as HealthResponse
        if (payload?.ok === true && payload?.dsh !== undefined) {
          setHealth(payload)
          setHealthError(null)
          setHealthErrorAt(null)
        }
      } catch {
        // 畸形帧忽略——流的下一帧快照会覆盖
      }
    }
    healthEvents.onerror = () => {
      if (cancelled) return
      void refreshHealth()
    }

    // Connection rows and the registry share a cadence and resume pass.
    // Only the registry waits for the desktop push listener handshake.
    const stopPolling = startForegroundInterval(() => {
      if (cancelled) return
      void refreshConnections()
      if (rosterGate.isListenerReady()) void refreshRemotes()
    }, CONNECTIONS_POLL_MS)

    window.addEventListener('beforeunload', disposeAllShells)

    return () => {
      cancelled = true
      stopPolling()
      healthEvents.close()
      window.removeEventListener('beforeunload', disposeAllShells)
    }
  }, [
    refreshHealth,
    refreshConnections,
    refreshRemotes,
    disposeAllShells,
    pollAggregatesRef,
    rosterGate,
    setHealth,
    setHealthError,
    setHealthErrorAt,
  ])
}
