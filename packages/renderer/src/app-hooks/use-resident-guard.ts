/**
 * Publish resident diagnostics and admit manual or budgeted releases. DOM walks are
 * scoped to the subscribed diagnostics panel.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { shouldRunBackgroundPhase, subscribeBackgroundPhase } from '../background-phase.ts'
import { afterNextPaint } from '../frame-coalescer.ts'
import { presentationInteractionHeld, useInputActivity } from './use-input-activity.ts'
import { findInstanceView } from './use-view-reveal.ts'
import { residentBridge, type ResidentReleaseFact } from '@dsh-chamber/dsh-chamber-client-core'
import { buildResidentSnapshot } from '../resident-snapshot.ts'
import { olderIdleViews } from '../resident-budget.ts'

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

interface PendingRelease {
  readonly shell: ResidentShellStateLike
  readonly fact: ResidentReleaseFact
}

export interface ResidentGuardDeps {
  readonly mountedViews: readonly string[]
  readonly activeView: string
  readonly paintedView: string
  /** Live active/painted authority (viewStore.getSnapshot()); decisions must not use a stale mirror. */
  readonly viewStore: { getSnapshot(): ResidentViewSnapshot; getLastHidden(): { sourceId: string } | undefined }
  /** In-flight switch target (live ref). */
  readonly pendingView: { readonly current: string | null }
  /** Settings-panel target source while the panel is open (live ref). */
  readonly settingsTarget: { readonly current: string | undefined }
  readonly shellStates: Readonly<Record<string, ResidentShellStateLike>>
  readonly localId: string
  /** Roster label per source id (local included). */
  readonly labels: Readonly<Record<string, string>>
  /** Whether the scheduler accepted the disposal and enqueued the unmount. */
  readonly reclaimView: (id: string, reason: 'release') => boolean
  readonly mayReleaseIdleInstance: (id: string) => boolean
}

/** Only sample a stable set of views while the diagnostic panel is listening. */
const DOM_SAMPLE_QUIET_MS = 1_000
const RECENT_HIDDEN_REMOTES = 2
const IDLE_RELEASE_MS = 30_000

function monotonicNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
}

function isSettledShell(state: ResidentShellStateLike | undefined): state is ResidentShellStateLike {
  return state !== undefined && (state.booted || state.error !== null)
}

function liveView(deps: ResidentGuardDeps): ResidentViewSnapshot {
  return deps.viewStore.getSnapshot()
}

/**
 * Count descendants of the same shell root used by the reveal gate.
 */
function shellDomNodes(id: string): number | undefined {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return undefined
  try {
    const root = findInstanceView(id)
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
  useInputActivity()
  const idleBudgetEnabled = useSyncExternalStore(residentBridge.subscribeIdleBudget, residentBridge.idleBudgetEnabled)
  const depsRef = useRef(deps)
  depsRef.current = deps
  const lastActiveAtRef = useRef<Record<string, number>>({})
  const everMountedRef = useRef<Set<string>>(new Set())
  const releasingRef = useRef(new Map<string, PendingRelease | undefined>())
  const lastReleaseRef = useRef<ResidentReleaseFact | undefined>(undefined)
  const domCountsRef = useRef(new WeakMap<ResidentShellStateLike, number>())

  /** Publish logical state and the last sampled counts without walking a live subtree. */
  const publish = useCallback(() => {
    const d = depsRef.current
    const view = liveView(d)
    const collectDomNodes = residentBridge.subscriberCount() > 0
    residentBridge.publish(
      buildResidentSnapshot({
        mountedIds: d.mountedViews,
        activeId: view.active,
        paintedId: view.painted,
        shellStates: d.shellStates,
        labels: d.labels,
        releasedIds: everMountedRef.current,
        lastActiveAt: lastActiveAtRef.current,
        now: monotonicNow(),
        settingsTargetId: d.settingsTarget.current ?? null,
        ...(collectDomNodes
          ? {
              domNodes: (id: string) => {
                const shell = d.shellStates[id]
                return shell === undefined ? undefined : domCountsRef.current.get(shell)
              },
            }
          : {}),
        ...(lastReleaseRef.current === undefined ? {} : { lastRelease: lastReleaseRef.current }),
      }),
    )
  }, [])

  const releaseSource = useCallback((id: string, automatic = false): boolean => {
    const d = depsRef.current
    const view = liveView(d)
    if (id === d.localId || releasingRef.current.has(id) || !d.mountedViews.includes(id)) return false
    if (id === view.active || id === view.painted || id === d.pendingView.current || id === d.settingsTarget.current)
      return false
    const shell = d.shellStates[id]
    if (!isSettledShell(shell)) return false
    const surface = findInstanceView(id)
    if (surface !== null && presentationInteractionHeld(surface)) return false
    if (automatic && !d.mayReleaseIdleInstance(id)) return false
    releasingRef.current.set(id, undefined)
    let accepted = false
    try {
      accepted = d.reclaimView(id, 'release')
    } finally {
      if (!accepted) releasingRef.current.delete(id)
    }
    if (!accepted) return false
    releasingRef.current.set(id, {
      shell,
      fact: { sourceId: id, at: monotonicNow(), ...(automatic ? { automatic: true } : {}) },
    })
    return true
  }, [])

  // Timestamp visible usage for the diagnostics panel's hidden duration.
  useLayoutEffect(() => {
    const d = depsRef.current
    if (d.paintedView === '') return
    const now = monotonicNow()
    const hidden = d.viewStore.getLastHidden()
    if (hidden !== undefined) lastActiveAtRef.current[hidden.sourceId] = now
    lastActiveAtRef.current[d.paintedView] = now
  }, [deps.paintedView])

  // Publish successful release only after the scheduler has unmounted the shell.
  useEffect(() => {
    const d = depsRef.current
    for (const [id, release] of releasingRef.current) {
      if (release === undefined) continue
      if (!d.mountedViews.includes(id)) {
        lastReleaseRef.current = release.fact
      } else if (d.shellStates[id] === release.shell) {
        continue
      }
      releasingRef.current.delete(id)
    }
    for (const id of d.mountedViews) {
      everMountedRef.current.add(id)
      lastActiveAtRef.current[id] ??= monotonicNow()
    }
    for (const id of everMountedRef.current) {
      if (d.mountedViews.includes(id)) continue
      delete lastActiveAtRef.current[id]
      if (!Object.hasOwn(d.labels, id)) everMountedRef.current.delete(id)
    }
  }, [deps.mountedViews, deps.labels, deps.shellStates])

  useEffect(() => residentBridge.onReleaseRequest(releaseSource), [releaseSource])

  useEffect(() => {
    if (!idleBudgetEnabled || typeof document === 'undefined') return
    let cancel: (() => void) | undefined
    const schedule = (visible: boolean): void => {
      cancel?.()
      cancel = undefined
      if (!visible) return
      const d = depsRef.current
      const view = liveView(d)
      if (view.active !== view.painted || view.painted === '') return
      const activeAt = (id: string): number => lastActiveAtRef.current[id] ?? 0
      const hidden = d.mountedViews.filter(
        id => id !== d.localId && id !== view.painted && d.shellStates[id]?.booted === true,
      )
      const older = olderIdleViews(hidden, lastActiveAtRef.current, RECENT_HIDDEN_REMOTES)
      if (older.length === 0) return
      const quietUntil = activeAt(view.painted) + IDLE_RELEASE_MS
      const check = (): void => {
        cancel = afterNextPaint(
          () => {
            const current = liveView(depsRef.current)
            if (
              current.active !== view.active ||
              current.painted !== view.painted ||
              !residentBridge.idleBudgetEnabled() ||
              !shouldRunBackgroundPhase(document.visibilityState)
            )
              return
            for (const id of older) {
              if (monotonicNow() - activeAt(id) >= IDLE_RELEASE_MS && releaseSource(id, true)) return
            }
            // Task completion and closing a tab can make a view releasable without changing shell state.
            wait(IDLE_RELEASE_MS)
          },
          { requireFrame: true },
        )
      }
      const wait = (delay: number): void => {
        const timer = setTimeout(check, delay)
        cancel = () => clearTimeout(timer)
      }
      wait(Math.max(0, quietUntil - monotonicNow()))
    }
    const unsubscribe = subscribeBackgroundPhase(document, schedule)
    schedule(shouldRunBackgroundPhase(document.visibilityState))
    return () => {
      cancel?.()
      unsubscribe()
    }
  }, [idleBudgetEnabled, deps.activeView, deps.paintedView, deps.mountedViews, deps.shellStates, releaseSource])

  // DOM walks are driven by diagnostics, one shell after each paint for a settled view.
  useEffect(() => {
    if (typeof document === 'undefined') return
    let cancelSample: (() => void) | undefined
    let runnable = shouldRunBackgroundPhase(document.visibilityState)
    const refresh = (): void => {
      cancelSample?.()
      cancelSample = undefined
      if (!runnable || residentBridge.subscriberCount() === 0) return
      const d = depsRef.current
      const view = liveView(d)
      if (view.active !== view.painted || d.mountedViews.length === 0) return
      let index = 0
      const sample = (): void => {
        cancelSample = undefined
        const current = liveView(d)
        if (
          !runnable ||
          residentBridge.subscriberCount() === 0 ||
          current.active !== view.active ||
          current.painted !== view.painted
        )
          return
        const id = d.mountedViews[index++]!
        const shell = d.shellStates[id]
        if (shell !== undefined && depsRef.current.shellStates[id] === shell) {
          const count = shellDomNodes(id)
          if (count === undefined) domCountsRef.current.delete(shell)
          else domCountsRef.current.set(shell, count)
        }
        if (index === d.mountedViews.length) publish()
        else cancelSample = afterNextPaint(sample, { requireFrame: true })
      }
      const quiet = setTimeout(() => {
        cancelSample = afterNextPaint(sample, { requireFrame: true })
      }, DOM_SAMPLE_QUIET_MS)
      cancelSample = () => clearTimeout(quiet)
    }
    const unsubscribe = residentBridge.onRefresh(refresh)
    const unsubscribeVisibility = subscribeBackgroundPhase(document, next => {
      runnable = next
      refresh()
    })
    refresh()
    return () => {
      cancelSample?.()
      unsubscribe()
      unsubscribeVisibility()
    }
  }, [deps.mountedViews, deps.shellStates, deps.activeView, deps.paintedView, publish])

  // Publish once after changes to the mounted views, labels, shell state or selection.
  useEffect(() => {
    publish()
  }, [deps.mountedViews, deps.labels, deps.shellStates, deps.activeView, deps.paintedView, publish])
}
