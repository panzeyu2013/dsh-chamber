import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { chamberBridge } from '@dsh-chamber/dsh-chamber-client-core'
import { LOCAL_INSTANCE_ID } from '../local-instance.ts'
import { shouldRunBackgroundPhase } from '../background-phase.ts'
import { reconcileSourceResidence } from '../source-residence.ts'
import type { SourceOwnershipRegistry } from '../deep-link-activation.ts'
import type { ViewScheduler, ViewSchedulerDeps } from './use-view-scheduler.ts'

type ResidenceDeps = Pick<
  ViewSchedulerDeps,
  | 'activeView'
  | 'paintedView'
  | 'mountedViews'
  | 'setMountedViews'
  | 'settingsTargetRef'
  | 'pendingViewRef'
  | 'harvestIntentRef'
  | 'prewarmSuppressedRef'
  | 'autoPrewarmedRef'
  | 'harvestCandidatesRef'
  | 'harvestStateRef'
> &
  Pick<ViewScheduler, 'reclaimView' | 'prewarmEligible'> & {
    sourceLifecyclesRef: { current: SourceOwnershipRegistry | null }
  }

export function useSourceResidence({
  activeView,
  paintedView,
  mountedViews,
  setMountedViews,
  settingsTargetRef,
  pendingViewRef,
  harvestIntentRef,
  prewarmSuppressedRef,
  autoPrewarmedRef,
  harvestCandidatesRef,
  harvestStateRef,
  reclaimView,
  prewarmEligible,
  sourceLifecyclesRef,
}: ResidenceDeps) {
  const temporaryViews = useRef(new Map<string, string>())
  const residences = useSyncExternalStore(chamberBridge.onSourceResidence, chamberBridge.sourceResidences)
  useLayoutEffect(() => {
    reconcileSourceResidence(temporaryViews.current, residences, {
      current: id => sourceLifecyclesRef.current!.capture(id)?.fingerprint,
      mounted: id => mountedViews.includes(id),
      adopted: id =>
        id === activeView || id === paintedView || id === settingsTargetRef.current || id === pendingViewRef.current,
      harvesting: id => harvestIntentRef.current.has(id),
      mount: id => {
        prewarmSuppressedRef.current.delete(id)
        setMountedViews(prev => (prev.includes(id) ? prev : [...prev, id]))
      },
      release: id => {
        // A borrowed harvest slot must continue the normal baseline retry policy.
        reclaimView(id, autoPrewarmedRef.current.has(id) ? 'harvest' : 'release')
      },
    })
  }, [
    residences,
    setMountedViews,
    mountedViews,
    activeView,
    paintedView,
    reclaimView,
    sourceLifecyclesRef,
    settingsTargetRef,
    pendingViewRef,
    harvestIntentRef,
    prewarmSuppressedRef,
    autoPrewarmedRef,
  ])
  // A speculative source that supplied its baseline can yield to another baseline request.
  useEffect(() => {
    if (!shouldRunBackgroundPhase(document.visibilityState) || harvestCandidatesRef.current.size === 0) return
    const warm = mountedViews.find(
      id =>
        id !== LOCAL_INSTANCE_ID &&
        id !== activeView &&
        !residences.has(id) &&
        autoPrewarmedRef.current.has(id) &&
        harvestStateRef.current[id]?.satisfied === true,
    )
    if (warm !== undefined) reclaimView(warm, 'harvest')
  }, [
    residences,
    mountedViews,
    activeView,
    prewarmEligible,
    reclaimView,
    autoPrewarmedRef,
    harvestCandidatesRef,
    harvestStateRef,
  ])
}
