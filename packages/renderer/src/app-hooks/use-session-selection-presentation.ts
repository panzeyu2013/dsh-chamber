import { useLayoutEffect, useState, useSyncExternalStore, type RefObject } from 'react'
import { chamberBridge } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import {
  finishSessionSelection,
  getSessionSelection,
  subscribeSessionSelection,
  type SessionSelection,
} from '@dsh-chamber/dsh-chamber-client-core/open-intent'
import { MAIN_SESSION_BODY, readSessionPresentation, SESSION_PRESENTATION_ATTRIBUTES } from '../session-surface.ts'

const FEEDBACK_DELAY_MS = 160
const noSelection = () => undefined
const skipSubscription = () => () => {}

interface SelectionPresentationInputs {
  containerRef: RefObject<HTMLDivElement | null>
  instanceId: string
  sourceFingerprint: string
  visible: boolean
  holdOutgoingConversation: boolean
  retryToken: number | undefined
  failedSessionId: string | undefined
}

/** Guard the visible conversation and hand off the sidebar override when the target lands. */
export function useSessionSelectionPresentation({
  containerRef,
  instanceId,
  sourceFingerprint,
  visible,
  holdOutgoingConversation,
  retryToken,
  failedSessionId,
}: SelectionPresentationInputs) {
  const selection = useSyncExternalStore(
    visible ? subscribeSessionSelection : skipSubscription,
    visible ? getSessionSelection : noSelection,
  )
  const [waitingFor, setWaitingFor] = useState<SessionSelection>()
  useLayoutEffect(() => {
    const root = containerRef.current
    if (!visible || root === null || (selection === undefined && !holdOutgoingConversation)) return

    const targetSource = selection?.sourceId === instanceId && selection.sourceFingerprint === sourceFingerprint
    let held: HTMLElement | null = null
    let presented = false
    let feedbackTimer: ReturnType<typeof setTimeout> | undefined
    const reconcile = () => {
      if (selection !== undefined && getSessionSelection() !== selection) return
      const body = root.querySelector<HTMLElement>(MAIN_SESSION_BODY)
      const targetBody =
        selection !== undefined && targetSource && body?.dataset.conversationSession === selection.sessionId
      const lock = selection === undefined ? holdOutgoingConversation : !targetBody
      const nextHeld = lock ? body : null
      if (held !== nextHeld) {
        if (held !== null) held.inert = false
        held = nextHeld?.inert === false ? nextHeld : null
        if (held !== null) held.inert = true
      }
      if (selection === undefined || !targetBody) return
      const wasPresented = presented
      const surface = readSessionPresentation(root, selection.sessionId)
      presented = failedSessionId === selection.sessionId || surface === 'ready' || surface === 'preparing'
      if (!presented) return

      clearTimeout(feedbackTimer)
      if (!wasPresented) setWaitingFor(current => (current === selection ? undefined : current))
      const projected = chamberBridge.getServers().find(server => server.id === instanceId)
      if (projected?.sourceFingerprint === sourceFingerprint && projected.runtime?.current === selection.sessionId) {
        finishSessionSelection(selection.signal)
      }
    }

    reconcile()
    if (selection !== undefined && !presented) {
      feedbackTimer = setTimeout(() => {
        if (getSessionSelection() === selection) setWaitingFor(selection)
      }, FEEDBACK_DELAY_MS)
    }
    const observer = new MutationObserver(reconcile)
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [...SESSION_PRESENTATION_ATTRIBUTES],
    })
    const unsubscribe = targetSource ? chamberBridge.subscribe(reconcile) : undefined
    return () => {
      clearTimeout(feedbackTimer)
      observer.disconnect()
      unsubscribe?.()
      if (held !== null) held.inert = false
    }
  }, [
    visible,
    containerRef,
    selection,
    instanceId,
    sourceFingerprint,
    holdOutgoingConversation,
    retryToken,
    failedSessionId,
  ])
  return { selection, waiting: selection !== undefined && waitingFor === selection }
}
