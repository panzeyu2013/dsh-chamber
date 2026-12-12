/**
 * Resident guard hook — the runtime half of the keep-all (resident shells) policy.
 *
 * One owner for: (a) per-shell last-active / last-input observations, (b) the page-level
 * resident snapshot published to the settings panel, (c) hard-cap release, (d) manual
 * release requests from the panel, and (e) the v1.1 memory-pressure valve (armed only
 * during multi-shell residency or pending prewarm recovery in a runnable phase; it probes the
 * host memory snapshot through settings.get and degrades to no-op when the platform
 * cannot answer).
 *
 * The policy itself is pure (../resident-policy.ts) and the published projection is a pure
 * builder too (../resident-snapshot.ts, node-tested directly): this hook only observes,
 * decides WHICH shell (one at a time, staggered), and calls the single disposal entry
 * (App's reclaimView). Decisions read the LIVE view store and the two live target refs
 * (pending switch / settings-panel target) — never a render-time mirror — so the guard
 * and the disposal entry agree on who is protected. Releases write the existing
 * prewarmSuppressed mark inside reclaimView so the background slot cannot immediately
 * re-boot what the user (or the valve) just released.
 *
 * Performance budget: the steady state installs no timer (the pressure valve is the only
 * periodic task and requires multiple mounts or pending prewarm recovery with the front phase
 * runnable (page visible AND the shell window visible/unoccluded through the one upstream
 * gate shouldRunBackgroundPhase); DOM node counts
 * are collected ONLY while the settings panel is subscribed, and the snapshot is built at
 * most once per relevant React commit (one dedicated publish effect).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { SourceOwnershipRegistry } from '../deep-link-activation.ts'
import { monotonicNow } from '../monotonic-now.ts'
import { startResidentPressureMonitor } from '../resident-pressure.ts'
import { useInputActivity } from './use-input-activity.ts'
import {
  residentBridge,
  type ResidentReleaseFact,
} from '@dsh-chamber/dsh-chamber-client-core'
import {
  RESIDENT_HARD_CAP,
  type ReleaseContext,
} from '../resident-policy.ts'
import { buildResidentSnapshot } from '../resident-snapshot.ts'

/** Minimal structural shell-state shape the guard needs (avoids importing shell.ts). */
export interface ResidentShellStateLike {
  readonly booted: boolean
  readonly error: string | null
}

/** Live view snapshot the guard reads at decision time (App's viewStore). */
export interface ResidentViewSnapshot {
  readonly active: string
  readonly painted: string
}

export interface ResidentGuardDeps {
  readonly mountedViews: readonly string[]
  readonly activeView: string
  readonly paintedView: string
  /** Live active/painted authority (viewStore.getSnapshot()); decisions must not use a stale mirror. */
  readonly viewStore: {
    getSnapshot(): ResidentViewSnapshot
    subscribe(listener: () => void): () => void
  }
  /** In-flight switch target (live ref). */
  readonly pendingView: { readonly current: string | null }
  /** Settings-panel target source while the panel is open (live ref). */
  readonly settingsTarget: { readonly current: string | undefined }
  readonly shellStates: Readonly<Record<string, ResidentShellStateLike>>
  readonly localId: string
  /** Auto-prewarmed (system speculative) shell set; released first under the cap. */
  readonly autoPrewarmed: { has(id: string): boolean }
  /** Roster label per source id (local included). */
  readonly labels: Readonly<Record<string, string>>
  /** The single disposal entry (App's reclaimView). */
  readonly reclaimView: (id: string, reason?: 'release' | 'harvest' | 'pressure') => void
  readonly owners: SourceOwnershipRegistry
  readonly pressurePrewarmPending: boolean
  readonly resumePressurePrewarm: () => void
}

function isSettledShell(state: ResidentShellStateLike | undefined): boolean {
  return state !== undefined && (state.booted || state.error !== null)
}

function liveView(deps: ResidentGuardDeps): ResidentViewSnapshot {
  return deps.viewStore.getSnapshot()
}

/**
 * One shell's DOM node count (subtree only; the shell root itself is excluded). CSS.escape is
 * the selector authority (same discipline as the reveal gate); any selector throw reads as
 * "unavailable" and must never break an effect.
 */
function shellDomNodes(id: string): number | undefined {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return undefined
  try {
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id
    const root = document.querySelector('.instance-view[data-instance="' + escaped + '"]')
    if (root === null) return undefined
    // Scoped live collection: the engine answers length without materializing a NodeList of
    // every descendant (querySelectorAll would allocate one per publish while the panel is open).
    const nodes = root.getElementsByTagName('*').length
    return nodes > 0 ? nodes : undefined
  } catch {
    return undefined
  }
}

export function useResidentGuard(deps: ResidentGuardDeps) {
  const { lastInputAt, clearInput } = useInputActivity()
  const depsRef = useRef(deps)
  depsRef.current = deps
  const lastActiveAtRef = useRef<Record<string, number>>({})
  const everMountedRef = useRef<Set<string>>(new Set())
  const wasMountedRef = useRef<Set<string>>(new Set())
  const releasedRef = useRef<Set<string>>(new Set())
  const inFlightRef = useRef<Set<string>>(new Set())
  const lastReleaseRef = useRef<ResidentReleaseFact | undefined>(undefined)
  const [memoryAllowsLayout, setMemoryAllowsLayout] = useState(true)

  /** Last-input timestamps for mounted sources (budget: mounted only). */
  const buildLastInputRecord = useCallback((d: ResidentGuardDeps): Record<string, number> => {
    const out: Record<string, number> = {}
    for (const id of d.mountedViews) {
      const at = lastInputAt(id)
      if (at !== undefined) out[id] = at
    }
    return out
  }, [lastInputAt])

  /** Build the current release context from the latest live facts (pure input). */
  const buildContext = useCallback((): ReleaseContext => {
    const d = depsRef.current
    const view = liveView(d)
    const booting = new Set<string>()
    const resident = new Set<string>()
    const autoPrewarmed = new Set<string>()
    for (const id of d.mountedViews) {
      if (id === d.localId) continue
      const state = d.shellStates[id]
      if (!isSettledShell(state)) booting.add(id)
      else resident.add(id)
      if (d.autoPrewarmed.has(id)) autoPrewarmed.add(id)
    }
    return {
      mountedIds: d.mountedViews,
      activeId: view.active,
      paintedId: view.painted,
      pendingId: d.pendingView.current,
      settingsTargetId: d.settingsTarget.current ?? null,
      bootingIds: booting,
      autoPrewarmedIds: autoPrewarmed,
      residentIds: resident,
      lastActiveAt: lastActiveAtRef.current,
      lastInputAt: buildLastInputRecord(d),
      now: monotonicNow(),
    }
  }, [])

  /** Publish the page-level snapshot (pure projection; DOM counts only while the panel subscribes). */
  const publish = useCallback(() => {
    const d = depsRef.current
    const view = liveView(d)
    const releasedIds = new Set<string>()
    for (const id of releasedRef.current) {
      if (Object.prototype.hasOwnProperty.call(d.labels, id)) releasedIds.add(id)
    }
    const collectDomNodes = residentBridge.subscriberCount() > 0
    residentBridge.publish(buildResidentSnapshot({
      mountedIds: d.mountedViews,
      activeId: view.active,
      paintedId: view.painted,
      shellStates: d.shellStates,
      labels: d.labels,
      releasedIds,
      autoPrewarmed: d.autoPrewarmed,
      lastActiveAt: lastActiveAtRef.current,
      now: monotonicNow(),
      settingsTargetId: d.settingsTarget.current ?? null,
      ...(collectDomNodes ? { domNodes: shellDomNodes } : {}),
      ...(lastReleaseRef.current === undefined ? {} : { lastRelease: lastReleaseRef.current }),
    }))
  }, [])

  const releaseSource = useCallback((id: string, reason: ResidentReleaseFact['reason'] = 'manual'): boolean => {
    const d = depsRef.current
    const view = liveView(d)
    if (id === d.localId || inFlightRef.current.has(id)) return false
    if (!d.mountedViews.includes(id)) return false
    if (id === view.active || id === view.painted) return false
    if (id === d.pendingView.current || id === d.settingsTarget.current) return false
    if (!isSettledShell(d.shellStates[id])) return false
    inFlightRef.current.add(id)
    try {
      d.reclaimView(id, reason === 'pressure' ? 'pressure' : 'release')
    } finally {
      inFlightRef.current.delete(id)
    }
    lastReleaseRef.current = { sourceId: id, reason, at: monotonicNow() }
    return true
  }, [])

  // Observe the painted shell for the LRU clock.
  useEffect(() => {
    const d = depsRef.current
    if (d.paintedView === '') return
    lastActiveAtRef.current[d.paintedView] = monotonicNow()
  }, [deps.paintedView])

  // Track mount/unmount, released history and input cleanup.
  useEffect(() => {
    const d = depsRef.current
    for (const id of d.mountedViews) {
      everMountedRef.current.add(id)
      const wasReleased = releasedRef.current.delete(id)
      // A remount is a fresh use: stale activity would make it the immediate LRU candidate
      // and would show a bogus hidden duration in the panel.
      if (wasReleased || lastActiveAtRef.current[id] === undefined) lastActiveAtRef.current[id] = monotonicNow()
    }
    // Input protection only applies while a shell is mounted; released/deleted shells drop it.
    for (const id of wasMountedRef.current) {
      if (!d.mountedViews.includes(id)) clearInput(id)
    }
    wasMountedRef.current = new Set(d.mountedViews)
    // Released history is bounded by the registry: a deleted source leaves both sets.
    for (const id of [...everMountedRef.current]) {
      if (!d.mountedViews.includes(id) && !Object.prototype.hasOwnProperty.call(d.labels, id)) everMountedRef.current.delete(id)
    }
    for (const id of [...everMountedRef.current]) {
      if (!d.mountedViews.includes(id) && Object.prototype.hasOwnProperty.call(d.labels, id)) releasedRef.current.add(id)
    }
    for (const id of [...releasedRef.current]) {
      if (!Object.prototype.hasOwnProperty.call(d.labels, id)) releasedRef.current.delete(id)
    }
    for (const id of Object.keys(lastActiveAtRef.current)) {
      if (!d.mountedViews.includes(id) && !Object.prototype.hasOwnProperty.call(d.labels, id)) delete lastActiveAtRef.current[id]
    }
  }, [deps.mountedViews, deps.labels, clearInput])

  // Manual release requests from the settings panel (page-level command channel).
  useEffect(() => residentBridge.onReleaseRequest((sourceId) => { releaseSource(sourceId, 'manual') }), [releaseSource])

  // Panel opened: republish now that DOM counts are worth collecting (the panel subscribes first).
  useEffect(() => residentBridge.onRefresh(() => { publish() }), [publish])

  // Preserve one observation sequence across 2→3 mounts and pressure recovery.
  const monitor = useRef<ReturnType<typeof startResidentPressureMonitor> | undefined>(undefined)
  const pressureArmed = deps.mountedViews.length > 1 || deps.pressurePrewarmPending
  useEffect(() => {
    if (!pressureArmed || typeof document === 'undefined' || typeof window === 'undefined') return
    const settings = window.dshChamber?.settings
    monitor.current = startResidentPressureMonitor({
      now: monotonicNow,
      owners: deps.owners,
      armed: () => depsRef.current.mountedViews.length > 1 || depsRef.current.pressurePrewarmPending,
      viewStore: deps.viewStore,
      overCap: () => depsRef.current.mountedViews.length > RESIDENT_HARD_CAP,
      releaseCap: id => releaseSource(id, 'cap'),
      ...(settings?.get ? { read: async () => (await settings.get())?.system } : {}),
      context: buildContext,
      release: id => { releaseSource(id, 'pressure') },
      allowLayout: setMemoryAllowsLayout,
      resumePrewarm: () => depsRef.current.resumePressurePrewarm(),
    })
    return () => {
      monitor.current?.stop()
      monitor.current = undefined
    }
  }, [pressureArmed, deps.owners, deps.viewStore, buildContext, releaseSource])
  useEffect(() => { monitor.current?.refreshCap() }, [deps.mountedViews])

  // ONE publish per relevant commit: mount/label/shell-state/active/painted changes all land here.
  // (Keeping a single effect avoids the former two-publish-per-state-change duplicate projection.)
  useEffect(() => {
    publish()
  }, [deps.mountedViews, deps.labels, deps.shellStates, deps.activeView, deps.paintedView, publish])

  return { releaseSource, memoryAllowsLayout }
}
