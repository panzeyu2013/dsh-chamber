/** Project roster snapshots into a background plan and prune retired auto-prewarm entries. */
import { useEffect, useMemo } from 'react'
import { planViewPrewarm } from '../view-prewarm.ts'
import type { HarvestRecord } from '../baseline-harvest.ts'
import type { ShellState } from '../shell.ts'
import type { SetLedgerView } from '@dsh-chamber/dsh-stream-state'
import type { SshInstanceSpec, SshStatusProjection } from '../global.d.ts'
export interface ViewPrewarmDeps {
  activeView: string
  managedRuntime: Record<string, string | null>
  mountedViews: string[]
  remoteInstances: SshInstanceSpec[]
  remoteStatus: Record<string, SshStatusProjection>
  shellStates: Record<string, ShellState>
  autoPrewarmedRef: { current: SetLedgerView }
  harvestCandidatesRef: { current: Set<string> }
  harvestStateRef: { current: Record<string, HarvestRecord> }
  prewarmSuppressedRef: { current: SetLedgerView }
  MAX_PREWARMED_REMOTE_VIEWS: number
}
export function useViewPrewarm({
  activeView,
  managedRuntime,
  mountedViews,
  remoteInstances,
  remoteStatus,
  shellStates,
  autoPrewarmedRef,
  harvestCandidatesRef,
  harvestStateRef,
  prewarmSuppressedRef,
  MAX_PREWARMED_REMOTE_VIEWS,
}: ViewPrewarmDeps) {
  const mounted = useMemo(() => new Set(mountedViews), [mountedViews])
  const {
    live,
    harvesting,
    eligible: prewarmEligible,
  } = useMemo(
    () =>
      planViewPrewarm({
        remoteInstances,
        remoteStatus,
        managedRuntime,
        mounted,
        activeView,
        shellStates,
        autoPrewarmed: autoPrewarmedRef.current,
        suppressed: prewarmSuppressedRef.current,
        harvest: harvestStateRef.current,
        limit: MAX_PREWARMED_REMOTE_VIEWS,
      }),
    [
      remoteInstances,
      remoteStatus,
      mounted,
      activeView,
      managedRuntime,
      shellStates,
      MAX_PREWARMED_REMOTE_VIEWS,
      autoPrewarmedRef,
      harvestStateRef,
      prewarmSuppressedRef,
    ],
  )
  useEffect(() => {
    for (const id of autoPrewarmedRef.current) if (!live.has(id)) autoPrewarmedRef.current.delete(id)
  }, [autoPrewarmedRef, live])
  harvestCandidatesRef.current = harvesting
  return { mounted, prewarmEligible }
}
