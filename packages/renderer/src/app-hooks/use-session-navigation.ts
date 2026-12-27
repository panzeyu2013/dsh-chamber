import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import { newSessionDraft } from '../composer/new-session-draft.ts'
import { chamberBridge } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import {
  armOpenIntent,
  beginSessionNavigation,
  cancelSessionNavigation,
  getOpenIntentsSnapshot,
  getSessionSelection,
  releaseOpenIntent,
  subscribeSessionSelection,
} from '@dsh-chamber/dsh-chamber-client-core/open-intent'
import { PRESENTATION_THRESHOLDS } from '@dsh-chamber/dsh-stream-state'
import type { SourceOwnershipRegistry } from '../deep-link-activation.ts'
import type { FactsStore } from '../host/facts-store.ts'
import type { ViewStore } from '../host/view-store.ts'
import { frameText, readDocumentLocale } from '../locales.ts'
import { monotonicNow } from '../monotonic-now.ts'
import { readSessionPresentation, sessionRevealMode } from '../session-surface.ts'
import { isSettledShellState, openInstanceSession, sourceRetainsOpenSession, type ShellState } from '../shell.ts'
import type { BootDeferralReason } from '../source-readiness.ts'
import { errorMessage } from '../status.ts'
import { findInstanceView, readTargetPresentation } from './use-view-reveal.ts'
import type { useViewSelection } from './use-view-selection.ts'

interface SessionNavigationInputs {
  factsStore: FactsStore
  viewStore: ViewStore
  shellStates: Readonly<Record<string, ShellState | undefined>>
  deferredBootReasons: ReadonlyMap<string, BootDeferralReason>
  sourceLifecyclesRef: RefObject<SourceOwnershipRegistry | null>
  selectView: ReturnType<typeof useViewSelection>['selectView']
  retryView: (sourceId: string) => void
  stepCompletionArmFor: (sourceId: string) => void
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
  factsStore,
  viewStore,
  shellStates,
  deferredBootReasons,
  sourceLifecyclesRef,
  selectView,
  retryView,
  stepCompletionArmFor,
}: SessionNavigationInputs) {
  // The map is rebuilt on source projection updates. Read the latest committed
  // routing facts without resubscribing the sidebar and notification commands.
  const deferrals = useRef(deferredBootReasons)
  const committedShells = useRef(shellStates)
  useLayoutEffect(() => {
    deferrals.current = deferredBootReasons
    committedShells.current = shellStates
  }, [deferredBootReasons, shellStates])
  return useCallback(
    async (sourceId: string, sessionId: string, fromSidebar = false, creation?: AbortSignal) => {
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

      const shellStates = committedShells.current
      const targetShell = shellStates[sourceId]
      const swiftSidebar = fromSidebar && window.dshChamber?.browser !== undefined
      const isCurrent = () => factsStore.getSnapshot().runtime[sourceId]?.current === sessionId
      const visibleTarget =
        swiftSidebar && viewStore.getSnapshot().painted === sourceId && isCurrent() ? findInstanceView(sourceId) : null
      const visible = visibleTarget === null ? 'unbound' : readSessionPresentation(visibleTarget, sessionId)
      const alreadyVisible = visible === 'ready' || visible === 'preparing'
      const showPendingSelection = swiftSidebar && !alreadyVisible
      const signal = beginSessionNavigation(
        showPendingSelection ? { sourceId, sourceFingerprint: owner.fingerprint, sessionId } : undefined,
      )
      newSessionDraft.opening(creation, sourceId, owner.fingerprint, signal)
      const owns = () => !signal.aborted && lifecycles.owns(owner)
      const deadline = monotonicNow() + PRESENTATION_THRESHOLDS.surfaceMaxHoldMs
      const restorePainted = () => {
        const view = viewStore.getSnapshot()
        const revealSignal = view.sessionReveal?.signal
        if (revealSignal === signal || (revealSignal?.aborted && getSessionSelection() === undefined)) {
          viewStore.select(view.painted)
        }
      }
      const abandonReveal = () =>
        queueMicrotask(() => {
          if (getSessionSelection() === undefined) restorePainted()
        })
      signal.addEventListener('abort', abandonReveal, { once: true })

      try {
        // Both consumers get this click in the same turn. The reveal gate owns
        // when the new body replaces the old one, independently of sidebar paint.
        if (!owns()) return
        const hotOpen = viewStore.getSnapshot().painted === sourceId && isSettledShellState(targetShell)
        const revealSession = swiftSidebar && !hotOpen ? sessionId : undefined
        const readySurface =
          revealSession !== undefined &&
          targetShell?.booted === true &&
          isCurrent() &&
          getOpenIntentsSnapshot()[sourceId] === undefined
            ? findInstanceView(sourceId)
            : null
        const mode = sessionRevealMode(targetShell, deferrals.current.get(sourceId))
        const paintReady =
          readySurface !== null && readTargetPresentation(readySurface, sourceId, sessionId, mode) === 'ready'
        const sessionReveal =
          revealSession === undefined || paintReady
            ? undefined
            : {
                sessionId,
                signal,
                stageHistory: !sourceRetainsOpenSession(sourceId, owner.fingerprint, sessionId),
              }
        if (swiftSidebar && targetShell?.error != null) retryView(sourceId)
        const intentOwner = hotOpen || paintReady ? undefined : armOpenIntent(sourceId, sessionId, signal)
        try {
          if (!selectView(sourceId, { signal, paintReady, sessionReveal })) {
            throw new Error(frameText(readDocumentLocale(), 'open.failed.sourceGone', { source: sourceId }))
          }
          if (!owns()) return
          await openInstanceSession(sourceId, sessionId, signal)
          if (owns() && intentOwner === undefined) stepCompletionArmFor(sourceId)
        } finally {
          if (intentOwner !== undefined) releaseOpenIntent(sourceId, intentOwner)
        }
        if (!owns()) return
        if (showPendingSelection && !(await waitForPresentation(signal, deadline))) {
          throw new Error(frameText(readDocumentLocale(), 'sessionOpen.failed'))
        }
      } catch (error) {
        if (!owns()) return
        restorePainted()
        cancelSessionNavigation(signal)
        return report(frameText(readDocumentLocale(), 'open.failed.detail', { detail: errorMessage(error) }))
      } finally {
        signal.removeEventListener('abort', abandonReveal)
        if (!owns()) newSessionDraft.end(signal)
      }
      if (owns()) {
        newSessionDraft.opened(signal, sessionId)
        report()
      }
    },
    [factsStore, viewStore, sourceLifecyclesRef, selectView, retryView, stepCompletionArmFor],
  )
}
