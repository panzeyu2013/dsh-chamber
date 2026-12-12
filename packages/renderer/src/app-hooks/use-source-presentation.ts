import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createListenerSet } from '@dsh-chamber/dsh-chamber-client-core'
import type { HiddenView, ViewStore } from '../host/view-store.ts'
import { afterBackgroundPaint, retainWarmConversation } from '../host/warm-conversation.ts'
import { onPresentationInteractionReleased, presentationInteractionHeld } from './use-input-activity.ts'

interface SourcePresentationInputs {
  shown: boolean
  sourceId: string
  sourceFingerprint: string
  retryToken: number | undefined
  viewStore: ViewStore | undefined
  container: RefObject<HTMLElement | null>
}

export function useSourcePresentation({
  shown,
  sourceId,
  sourceFingerprint,
  retryToken,
  viewStore,
  container,
}: SourcePresentationInputs) {
  const [presentation] = useState(() => {
    let mounted = shown
    const listeners = createListenerSet()
    return {
      getSnapshot: () => mounted,
      subscribe: listeners.subscribe,
      set(next: boolean): void {
        if (mounted === next) return
        mounted = next
        listeners.notify()
      },
    }
  })
  const lastConsidered = useRef<HiddenView | undefined>(undefined)
  useLayoutEffect(() => {
    if (shown) {
      presentation.set(true)
      return
    }
    if (!presentation.getSnapshot()) return
    const host = container.current
    const root = host?.closest('[data-instance]')
    if (host === null || root == null) return
    const lastHidden = viewStore?.getLastHidden()
    const candidate =
      lastHidden?.sourceId === sourceId && lastHidden !== lastConsidered.current ? lastHidden : undefined
    if (candidate !== undefined) lastConsidered.current = candidate
    let unsubscribe: (() => void) | undefined
    let cancelWarm: (() => void) | undefined
    const hide = (allowWarm: boolean): void => {
      if (container.current !== host || !root.isConnected) return
      if (presentationInteractionHeld(root)) {
        unsubscribe ??= onPresentationInteractionReleased(root, () => {
          cancel()
          cancel = afterBackgroundPaint(viewStore, sourceId, () => hide(allowWarm))
        })
        return
      }
      unsubscribe?.()
      unsubscribe = undefined
      if (allowWarm && candidate !== undefined && viewStore !== undefined) {
        cancelWarm = retainWarmConversation(host, viewStore, candidate, () => hide(false))
        if (cancelWarm !== undefined) return
      }
      presentation.set(false)
    }
    let cancel = afterBackgroundPaint(viewStore, sourceId, () => hide(true))
    return () => {
      cancel()
      unsubscribe?.()
      cancelWarm?.()
    }
  }, [shown, sourceId, sourceFingerprint, retryToken, viewStore, container, presentation])
  return presentation
}
