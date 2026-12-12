import { shouldRunBackgroundPhase, subscribeBackgroundPhase } from '../background-phase.ts'
import { afterNextPaint } from '../frame-coalescer.ts'
import { monotonicNow } from '../monotonic-now.ts'
import type { HiddenView, ViewStore } from './view-store.ts'

export const WARM_CONVERSATION_MS = 3_000
export const MAX_WARM_CONVERSATION_ELEMENTS = 4_096

function isOffscreen(viewStore: ViewStore, sourceId: string): boolean {
  const { active, painted } = viewStore.getSnapshot()
  return active !== sourceId && painted !== sourceId
}

/** The view store can supersede a return before React commits either selection. */
export function afterBackgroundPaint(viewStore: ViewStore | undefined, sourceId: string, park: () => void): () => void {
  let unsubscribe: (() => void) | undefined
  const stopWaiting = (): void => {
    unsubscribe?.()
    unsubscribe = undefined
  }
  const afterPaint = (): void => {
    if (viewStore === undefined || isOffscreen(viewStore, sourceId)) {
      park()
      return
    }
    unsubscribe = viewStore.subscribe(() => {
      if (unsubscribe === undefined || !isOffscreen(viewStore, sourceId)) return
      stopWaiting()
      cancelPaint = afterNextPaint(afterPaint)
    })
  }
  let cancelPaint = afterNextPaint(afterPaint)
  return () => {
    cancelPaint()
    stopWaiting()
  }
}

/** Keep the last displayed Chat body briefly while its main slot fits the DOM budget. */
export function retainWarmConversation(
  container: HTMLElement,
  viewStore: ViewStore,
  hidden: HiddenView,
  park: () => void,
): (() => void) | undefined {
  const page = container.ownerDocument
  const remaining = hidden.hiddenAt + WARM_CONVERSATION_MS - monotonicNow()
  if (
    remaining <= 0 ||
    viewStore.getLastHidden() !== hidden ||
    !isOffscreen(viewStore, hidden.sourceId) ||
    !shouldRunBackgroundPhase(page.visibilityState) ||
    typeof MutationObserver !== 'function'
  )
    return undefined

  const main = container.querySelector(':scope > [data-slot="root"] [data-slot="main"]')
  if (main === null) return undefined
  const conversation = main.querySelector('[data-conversation-content][data-content-phase="active"]')
  const sessionId = conversation?.getAttribute('data-conversation-session')
  if (conversation == null || !sessionId) return undefined
  const elements = main.getElementsByTagName('*')
  if (elements.length > MAX_WARM_CONVERSATION_ELEMENTS) return undefined

  let retained = true
  let expired = false
  const cancel = (): void => {
    if (!retained) return
    retained = false
    clearTimeout(timer)
    observer.disconnect()
    unsubscribeView()
    unsubscribeVisibility()
  }
  const expire = (): void => {
    if (!retained) return
    expired = true
    if (!isOffscreen(viewStore, hidden.sourceId)) return
    cancel()
    park()
  }
  const observer = new MutationObserver(records => {
    if (
      !container.contains(main) ||
      !main.contains(conversation) ||
      conversation.getAttribute('data-conversation-session') !== sessionId ||
      conversation.getAttribute('data-content-phase') !== 'active' ||
      (records.some(record => main.contains(record.target)) && elements.length > MAX_WARM_CONVERSATION_ELEMENTS)
    )
      expire()
  })
  observer.observe(container, {
    childList: true,
    subtree: true,
    attributeFilter: ['data-conversation-session', 'data-content-phase'],
  })
  const unsubscribeView = viewStore.subscribe(() => {
    // Selection may be replaced before React commits. Keep observing until the
    // source takes over or the pending return leaves it offscreen again.
    if (expired || viewStore.getLastHidden() !== hidden) expire()
  })
  const unsubscribeVisibility = subscribeBackgroundPhase(page, visible => {
    if (!visible) expire()
  })
  const timer = setTimeout(expire, remaining)
  return cancel
}
