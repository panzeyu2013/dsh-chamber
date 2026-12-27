import { EDITABLE_COMPOSER, MAIN_SESSION_BODY, SESSION_PRESENTATION_ATTRIBUTES } from '../session-surface.ts'
import { PRESENTATION_THRESHOLDS } from '@dsh-chamber/dsh-stream-state'

/** An accepted open may precede layout on a cold shell. Observe only its own DOM,
 * only after dispatch, until the matching main editor can actually accept focus. */
export function watchTargetEditor(
  root: HTMLElement,
  sessionId: string,
  ready: (editor: HTMLElement) => void,
  expired: () => void,
): () => void {
  let observer: MutationObserver | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    observer?.disconnect()
    clearTimeout(timer)
  }
  const check = () => {
    if (!root.hasAttribute('data-chamber-shell-ready')) return false
    const body = root.querySelector(MAIN_SESSION_BODY)
    if (!body || body.getAttribute('data-conversation-session') !== sessionId) return false
    const editor = body.querySelector<HTMLElement>(EDITABLE_COMPOSER)
    if (!editor || editor.closest('[inert]')) return false
    stop()
    ready(editor)
    return true
  }
  if (!check()) {
    observer = new MutationObserver(check)
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [...SESSION_PRESENTATION_ATTRIBUTES, 'data-chamber-shell-ready', 'inert'],
    })
    timer = setTimeout(() => {
      stop()
      expired()
    }, PRESENTATION_THRESHOLDS.surfaceMaxHoldMs)
  }
  return stop
}
