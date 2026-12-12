/**
 * First authoritative roster acquisition: retry transient IPC failures on a short bounded
 * cadence. Exhaustion keeps the one pending activation held, with the 30s registry poll as
 * the long-tail recovery. Split out of App.tsx (B1-3f); every input is explicit.
 */
import { useEffect } from 'react'
import { rosterSettled, type RosterGate, type RosterGateSnapshot } from '../host/roster-gate.ts'
import { REMOTE_ROSTER_RETRY_LIMIT, REMOTE_ROSTER_RETRY_MS } from '../host/budgets.ts'

export interface RosterAcquisitionInputs {
  sshBridgeReady: boolean
  rosterGate: Pick<RosterGate, 'getSnapshot'>
  refreshRemotes: () => Promise<boolean>
  roster: RosterGateSnapshot
}

export function useRosterAcquisition(inputs: RosterAcquisitionInputs): void {
  const { sshBridgeReady, rosterGate, refreshRemotes, roster } = inputs
  useEffect(() => {
    if (sshBridgeReady) return startRosterAcquisition(rosterGate, roster, refreshRemotes)
  }, [sshBridgeReady, rosterGate, roster, refreshRemotes])
}

/** Stale effects and timers can run between an invalidation and React's cleanup. */
export function startRosterAcquisition(
  gate: RosterAcquisitionInputs['rosterGate'],
  roster: RosterGateSnapshot,
  refreshRemotes: () => Promise<boolean>,
): (() => void) | undefined {
  if (!roster.listenerReady || rosterSettled(roster) || gate.getSnapshot() !== roster) return
  let cancelled = false
  let attempts = 0
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  const current = (): boolean => !cancelled && gate.getSnapshot() === roster
  const attempt = (): void => {
    if (!current()) return
    attempts += 1
    void refreshRemotes().then(settled => {
      if (settled || !current()) return
      if (attempts >= REMOTE_ROSTER_RETRY_LIMIT) {
        console.error('[renderer] remote instances roster unavailable; pending deep-link activation remains held')
        return
      }
      retryTimer = setTimeout(attempt, REMOTE_ROSTER_RETRY_MS)
    })
  }
  attempt()
  return () => {
    cancelled = true
    clearTimeout(retryTimer)
  }
}
