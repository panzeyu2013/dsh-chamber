/**
 * Reveal-gate wiring (the rules live in reveal-gate.ts): while the hold window is
 * open, observe the requested active body and its loading composer. Network loading can proceed
 * with the target editor visible. Local reading restoration has a short grace period.
 * A replaced selection or session intent invalidates the queued reveal.
 */
import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { ViewSnapshot, ViewStore } from '../host/view-store.ts'
import { LOCAL_INSTANCE_ID } from '../local-instance.ts'
import { monotonicNow } from '../monotonic-now.ts'
import { PERF_MARKS, perfMark } from '../perf-marks.ts'
import { revealHoldStartedAt, shouldReveal, type RevealReason } from '../reveal-gate.ts'
import {
  readSessionPresentation,
  sessionRevealMode,
  SESSION_PRESENTATION_ATTRIBUTES,
  type SessionPresentation,
  type SessionRevealMode,
} from '../session-surface.ts'
import { isSettledShellState, readInstanceSessionStreamHealth, type ShellState } from '../shell.ts'
import type { BootDeferralReason } from '../source-readiness.ts'
import { runViewTransition, type PaintIntent } from '../view-transition.ts'

export function findInstanceView(instanceId: string): HTMLElement | null {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return document.querySelector<HTMLElement>(`.instance-view[data-instance="${CSS.escape(instanceId)}"]`)
  }
  for (const view of document.querySelectorAll<HTMLElement>('.instance-view')) {
    if (view.dataset.instance === instanceId) return view
  }
  return null
}

/** Both a synchronous revisit and a delayed handoff need the same cache proof. */
export function readTargetPresentation(
  root: HTMLElement,
  sourceId: string,
  sessionId: string,
  mode: SessionRevealMode,
): SessionPresentation {
  const state = readSessionPresentation(root, sessionId, mode)
  if (
    mode === 'cached' &&
    state === 'ready' &&
    readInstanceSessionStreamHealth(sourceId, sessionId)?.openState !== 'open'
  )
    return 'pending'
  return state
}

export function useViewReveal(
  viewStore: ViewStore,
  view: ViewSnapshot,
  shellStates: Readonly<Record<string, ShellState | undefined>>,
  mountedViews: readonly string[],
  liveServerIdsRef: RefObject<ReadonlySet<string>>,
  targetDeferral: BootDeferralReason | undefined,
): void {
  const holdStartedAt = useRef<number | null>(null)
  const [revealTick, setRevealTick] = useState(0)
  useLayoutEffect(() => {
    const { active: selected, painted, sessionReveal } = view
    const revealSignal = sessionReveal?.signal
    const revealSession = sessionReveal?.sessionId
    if (revealSignal?.aborted) return
    const nowMs = monotonicNow()
    holdStartedAt.current = revealHoldStartedAt(holdStartedAt.current, { inFlight: selected !== painted, nowMs })
    const targetState = shellStates[selected]
    const targetSettled = isSettledShellState(targetState)
    const targetMountable =
      selected === LOCAL_INSTANCE_ID || (mountedViews.includes(selected) && liveServerIdsRef.current.has(selected))
    // Keep the outgoing sidebar through the mount commit, connection deferral,
    // and any boot failure reported back to the requesting row.
    const preserveSidebar = revealSignal !== undefined && shellStates[painted]?.booted === true
    const mode = sessionRevealMode(targetState, targetDeferral)
    if (preserveSidebar && (!targetMountable || mode === 'wait')) return
    const presentation = (root: HTMLElement, sessionId: string): SessionPresentation => {
      const state = readTargetPresentation(root, selected, sessionId, mode)
      if (
        mode === 'live' &&
        state !== 'unbound' &&
        state !== 'ready' &&
        readInstanceSessionStreamHealth(selected, sessionId)?.openState === 'error'
      )
        return 'ready'
      return state
    }
    const surface = revealSession !== undefined && targetSettled ? findInstanceView(selected) : null
    const initial = surface === null || revealSession === undefined ? 'unbound' : presentation(surface, revealSession)
    const targetSessionPending = revealSession !== undefined && initial !== 'ready'
    const targetSessionLoading = initial === 'preparing'
    const verdict = shouldReveal({
      selectedViewId: selected,
      paintedViewId: painted,
      targetMountable,
      targetSettled,
      targetFailed: (targetState?.error ?? null) !== null,
      targetSessionPending,
      targetSessionLoading,
      targetBootDeferred: targetDeferral !== undefined && mode === 'wait',
      holdStartedAtMs: holdStartedAt.current,
      nowMs,
    })
    // The route can change while a reveal microtask is queued, even when the
    // view snapshot and request both stay current.
    let disposed = false
    const ownsReveal = (): boolean => !disposed && !revealSignal?.aborted && viewStore.getSnapshot() === view
    const enqueueReveal = (reason: RevealReason): void => {
      // The transition fallback can call flushSync. Leave the layout commit
      // before dispatching and recheck ownership again inside the transition.
      queueMicrotask(() => {
        if (!ownsReveal()) return
        const mountable =
          selected === LOCAL_INSTANCE_ID || (mountedViews.includes(selected) && liveServerIdsRef.current.has(selected))
        const target = mountable ? selected : LOCAL_INSTANCE_ID
        if (viewStore.getSnapshot().painted === target) return
        const paint = (): PaintIntent => {
          try {
            const el = findInstanceView(target)
            return el !== null && el.querySelector('.instance-loading') === null ? 'crossfade' : 'cut'
          } catch {
            return 'cut'
          }
        }
        const reveal = (): void => {
          if (!ownsReveal()) return
          if (target !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(target)) return
          if (revealSession !== undefined && (reason === 'settled' || reason === 'loading')) {
            const currentSurface = findInstanceView(target)
            const current = currentSurface === null ? 'unbound' : presentation(currentSurface, revealSession)
            if (current !== 'ready' && !(reason === 'loading' && current === 'preparing')) {
              setRevealTick(tick => tick + 1)
              return
            }
          }
          viewStore.paint(target)
          perfMark(PERF_MARKS.appViewReveal, target)
        }
        if (window.dshChamber?.browser !== undefined) reveal()
        else runViewTransition(reveal, 'view', paint)
      })
    }
    if (verdict.reveal) {
      if (preserveSidebar && verdict.reason === 'expired') return
      enqueueReveal(verdict.reason)
      return () => {
        disposed = true
      }
    }
    if (verdict.reason !== 'painted') return
    const timeout = setTimeout(() => setRevealTick(tick => tick + 1), verdict.wakeAfterMs)
    // DOM mutations already arrive as a batch after the conversation commits.
    // Reveal in that turn to avoid waiting behind another render/backfill frame.
    let observedLoading = targetSessionLoading
    const observer: MutationObserver | undefined =
      surface === null || revealSession === undefined
        ? undefined
        : new MutationObserver(() => {
            if (!ownsReveal()) return
            const state = presentation(surface, revealSession)
            if (state === 'ready') {
              observer?.disconnect()
              enqueueReveal('settled')
              return
            }
            const loading = state === 'preparing'
            if (loading === observedLoading) return
            observedLoading = loading
            setRevealTick(tick => tick + 1)
          })
    if (surface !== null) {
      observer?.observe(surface, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: [...SESSION_PRESENTATION_ATTRIBUTES],
      })
    }
    return () => {
      disposed = true
      clearTimeout(timeout)
      observer?.disconnect()
    }
  }, [viewStore, view, shellStates, mountedViews, liveServerIdsRef, targetDeferral, revealTick])
}
