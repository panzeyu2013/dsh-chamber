import { LISTENER_READY_RETRY_LIMIT, LISTENER_READY_RETRY_MS } from './host/budgets.ts'

/**
 * Call after the intent listener is installed. A replacement sidecar starts
 * with all delivery queues held, even if the current document was ready.
 * Each sidecar owns its own retry budget and at most one pending timer.
 */
export function bindDeliveryReadiness(
  target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>,
  channel: 'deep-link' | 'notifications',
  ready: () => Promise<boolean>,
): () => void {
  let generation = 0
  let retry: ReturnType<typeof setTimeout> | undefined

  const restart = (): void => {
    clearTimeout(retry)
    const owner = ++generation
    const signal = async (attempt: number): Promise<void> => {
      // Let the caller finish installing all subscriptions before ready can
      // synchronously drain a queue. Unmounting here must cancel the call too.
      await Promise.resolve()
      if (generation !== owner) return
      try {
        if ((await ready()) !== true) throw new Error(channel + ' ready returned false')
      } catch (error) {
        if (generation !== owner) return
        if (attempt >= LISTENER_READY_RETRY_LIMIT) {
          console.error('[' + channel + '] readiness handshake exhausted its retry budget:', error)
          return
        }
        retry = setTimeout(() => {
          void signal(attempt + 1)
        }, LISTENER_READY_RETRY_MS)
      }
    }
    void signal(1)
  }
  target.addEventListener('dsh-chamber:sidecar-ready', restart)
  restart()
  return () => {
    generation++
    clearTimeout(retry)
    target.removeEventListener('dsh-chamber:sidecar-ready', restart)
  }
}
