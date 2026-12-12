/**
 * Serving-gate phase mirror: waitForServing reads the ref, so the effect writes it once per
 * servers/remoteStatus change (never during render). Remote sources read the RAW transport
 * projection (same source as deferredBootIds): deriveServers publishes SOURCE_PHASE_UNKNOWN
 * for a missing projection, and folding that synthetic value into the gate would fast-judge a
 * delayed projection as 'not connected'. Local keeps its derived phase; undefined = fact not
 * here yet, the gate keeps waiting within its budget. Extracted from App.tsx (B1-3k).
 */
import { useCallback, useEffect, useRef } from 'react'
import { waitForCondition } from '@dsh-chamber/dsh-stream-state'
import type { SourceOwnershipRegistry } from '../deep-link-activation.ts'
import { SERVING_POLL_MS, SERVING_WAIT_MS } from '../host/budgets.ts'
import { WAIT_SCHEDULER } from '../wait-scheduler.ts'
import { LOCAL_INSTANCE_ID } from '../local-instance.ts'
import { decideServingGate, servingGatePhase } from '../source-readiness.ts'
import { rawInstanceIdFromSourceId } from '../transport-source.ts'

export interface ServingGatePhasesInputs {
  servers: readonly { id: string; phase: string }[]
  remoteStatus: Record<string, unknown>
  serversPhaseRef: { current: Record<string, string | undefined> }
  servingPhaseListeners: { current: ReadonlySet<() => void> }
}

export function useServingGatePhases(inputs: ServingGatePhasesInputs): void {
  const { servers, remoteStatus, serversPhaseRef, servingPhaseListeners } = inputs
  useEffect(() => {
    const phases: Record<string, string | undefined> = {}
    for (const server of servers) {
      if (server.id === LOCAL_INSTANCE_ID) {
        phases[server.id] = server.phase
        continue
      }
      const rawId = rawInstanceIdFromSourceId(server.id)
      // 纯函数决定语义：原始投影缺席 → undefined（等）；在场 → 派生相位（含托管折叠的终态词表）。
      phases[server.id] =
        rawId === null ? server.phase : servingGatePhase(server.phase, remoteStatus[rawId] !== undefined)
    }
    serversPhaseRef.current = phases
    for (const listener of servingPhaseListeners.current) listener()
  }, [servers, remoteStatus, serversPhaseRef, servingPhaseListeners])
}

/** Wait for a boot graph's source to serve, using phase changes to wake existing waiters. */
export function useServingWait(sourceLifecyclesRef: { current: SourceOwnershipRegistry | null }) {
  const serversPhaseRef = useRef<Record<string, string | undefined>>({})
  const servingPhaseListeners = useRef(new Set<() => void>())
  const waitForServing = useCallback(
    async (instanceId: string): Promise<boolean> => {
      const owners = sourceLifecyclesRef.current
      const owner = owners?.capture(instanceId) ?? null
      if (owners === null || owner === null) return false
      let terminalSinceMs: number | null = null
      const wake = new AbortController()
      const observePhase = (): void => {
        if (serversPhaseRef.current[instanceId] === 'ready' || !owners.owns(owner)) wake.abort()
      }
      servingPhaseListeners.current.add(observePhase)
      try {
        const outcome = await waitForCondition(
          {
            pollMs: SERVING_POLL_MS,
            boundMs: SERVING_WAIT_MS,
            scheduler: WAIT_SCHEDULER,
            now: Date.now,
            isDone: () => {
              if (!owners.owns(owner)) return true
              const decision = decideServingGate({
                phase: serversPhaseRef.current[instanceId],
                nowMs: Date.now(),
                terminalSinceMs,
              })
              if (decision.action !== 'wait') return true
              terminalSinceMs = decision.terminalSinceMs
              return false
            },
          },
          wake.signal,
        )
        return outcome !== 'expired' && owners.owns(owner) && serversPhaseRef.current[instanceId] === 'ready'
      } finally {
        servingPhaseListeners.current.delete(observePhase)
      }
    },
    [sourceLifecyclesRef],
  )
  return { waitForServing, serversPhaseRef, servingPhaseListeners }
}
