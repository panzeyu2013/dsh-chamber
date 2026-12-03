import { useCallback, type RefObject } from 'react'
import { chamberBridge } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import {
  armOpenIntent, beginSessionNavigation, cancelSessionNavigation, getOpenIntentsSnapshot,
  getSessionSelection, releaseOpenIntent, subscribeSessionSelection,
} from '@dsh-chamber/dsh-chamber-client-core/open-intent'
import { PRESENTATION_THRESHOLDS } from '@dsh-chamber/dsh-stream-state'
import type { SourceOwnershipRegistry } from '../deep-link-activation.ts'
import { afterNextPaint } from '../frame-coalescer.ts'
import type { FactsStore } from '../host/facts-store.ts'
import type { ViewStore } from '../host/view-store.ts'
import { frameText, readDocumentLocale } from '../locales.ts'
import { monotonicNow } from '../monotonic-now.ts'
import { isSessionLoadingSurface, isSessionPresentationReady } from '../session-surface.ts'
import { isSettledShellState, openInstanceSession, type ShellState } from '../shell.ts'
import { errorMessage } from '../status.ts'
import { findInstanceView } from './use-view-reveal.ts'
import type { useViewSelection } from './use-view-selection.ts'

interface SessionNavigationInputs {
  factsStore: FactsStore
  viewStore: ViewStore
  shellStates: Readonly<Record<string, ShellState | undefined>>
  sourceLifecyclesRef: RefObject<SourceOwnershipRegistry | null>
  selectView: ReturnType<typeof useViewSelection>['selectView']
  retryView: (sourceId: string) => void
  stepCompletionArmFor: (sourceId: string) => void
}

function waitForPaint(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const done = () => {
      cancelPaint()
      signal.removeEventListener('abort', done)
      resolve()
    }
    const cancelPaint = afterNextPaint(done)
    signal.addEventListener('abort', done, { once: true })
  })
}

function waitForPresentation(signal: AbortSignal, deadline: number): Promise<boolean> {
  if (getSessionSelection()?.signal !== signal) return Promise.resolve(true)
  return new Promise(resolve => {
    const finish = (presented: boolean) => {
      clearTimeout(timer)
      unsubscribe()
      resolve(presented)
    }
    const unsubscribe = subscribeSessionSelection(() => {
      if (getSessionSelection()?.signal !== signal) finish(true)
    })
    const timer = setTimeout(() => finish(false), Math.max(0, deadline - monotonicNow()))
  })
}

/** Own a session request from the first sidebar feedback through presentation. */
export function useSessionNavigation({
  factsStore, viewStore, shellStates, sourceLifecyclesRef, selectView, retryView, stepCompletionArmFor,
}: SessionNavigationInputs) {
  return useCallback(async (sourceId: string, sessionId: string, fromSidebar = false) => {
    const report = (message?: string) => {
      if (fromSidebar) {
        chamberBridge.reportOpenSessionOutcome({ sourceId, sessionId, ...(message === undefined ? {} : { message }) })
      } else if (message !== undefined) {
        throw new Error(message)
      }
    }
    const lifecycles = sourceLifecyclesRef.current!
    const owner = lifecycles.capture(sourceId)
    if (owner === null) return report(frameText(readDocumentLocale(), 'open.failed.sourceGone', { source: sourceId }))

    const targetShell = shellStates[sourceId]
    const swiftSidebar = fromSidebar && window.dshChamber?.browser !== undefined
    const isCurrent = () => factsStore.getSnapshot().runtime[sourceId]?.current === sessionId
    const visibleTarget = swiftSidebar && viewStore.getSnapshot().painted === sourceId && isCurrent()
      ? findInstanceView(sourceId) : null
    const alreadyVisible = visibleTarget !== null && (isSessionPresentationReady(visibleTarget, sessionId)
      || isSessionLoadingSurface(visibleTarget, sessionId))
    const preview = swiftSidebar && !alreadyVisible
    const signal = beginSessionNavigation(preview ? { sourceId, sourceFingerprint: owner.fingerprint, sessionId } : undefined)
    const owns = () => !signal.aborted && lifecycles.owns(owner)
    const deadline = monotonicNow() + PRESENTATION_THRESHOLDS.surfaceMaxHoldMs
    const restorePainted = () => {
      const view = viewStore.getSnapshot()
      if (view.revealSignal === signal || (view.revealSignal?.aborted && getSessionSelection() === undefined)) {
        viewStore.select(view.painted)
      }
    }
    const abandonReveal = () => queueMicrotask(() => {
      if (getSessionSelection() === undefined) restorePainted()
    })
    signal.addEventListener('abort', abandonReveal, { once: true })

    try {
      if (preview && document.visibilityState === 'visible') await waitForPaint(signal)
      if (!owns()) return
      const hotOpen = viewStore.getSnapshot().painted === sourceId && isSettledShellState(targetShell)
      const revealSession = swiftSidebar && !hotOpen ? sessionId : undefined
      const readySurface = revealSession !== undefined && targetShell?.booted === true && isCurrent()
        && getOpenIntentsSnapshot()[sourceId] === undefined ? findInstanceView(sourceId) : null
      const paintReady = readySurface !== null && isSessionPresentationReady(readySurface, sessionId)
      if (swiftSidebar && targetShell?.error != null) retryView(sourceId)
      const intentOwner = hotOpen || paintReady ? undefined : armOpenIntent(sourceId, sessionId, signal)
      try {
        if (!selectView(sourceId, undefined, paintReady, revealSession, signal)) {
          throw new Error(frameText(readDocumentLocale(), 'open.failed.sourceGone', { source: sourceId }))
        }
        if (!owns()) return
        await openInstanceSession(sourceId, sessionId, signal)
        if (owns() && intentOwner === undefined) stepCompletionArmFor(sourceId)
      } finally {
        if (intentOwner !== undefined) releaseOpenIntent(sourceId, intentOwner)
      }
      if (!owns()) return
      if (preview && !await waitForPresentation(signal, deadline)) {
        throw new Error(frameText(readDocumentLocale(), 'sessionOpen.failed'))
      }
    } catch (error) {
      if (!owns()) return
      restorePainted()
      cancelSessionNavigation(signal)
      return report(frameText(readDocumentLocale(), 'open.failed.detail', { detail: errorMessage(error) }))
    } finally {
      signal.removeEventListener('abort', abandonReveal)
    }
    if (owns()) report()
  }, [factsStore, viewStore, shellStates, sourceLifecyclesRef, selectView, retryView, stepCompletionArmFor])
}
