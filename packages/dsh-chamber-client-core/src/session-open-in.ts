/** The painted sidebar can display another boot's sessions. Only that boot can
 * resolve a checkout and launch an application for its exact source identity. */
import { chamberBridge } from './aggregate-store.ts'
import { createListenerSet } from './listener-set.ts'
import { assertSingletonModule } from './singleton.ts'

assertSingletonModule('session-open-in')

interface SessionMenu {
  id: string
  label: string
  disabled: boolean
  separatorBefore: boolean
  children: readonly { id: string; label: string; disabled: boolean; failureLabel: string; run(): Promise<void> }[]
}

interface Provider {
  fingerprint: string
  subscribe(listener: () => void): () => void
  resolve(sessionId: string, current: () => boolean): SessionMenu | undefined
}

const providers = new Map<string, Provider>()
const changes = createListenerSet()

export function registerSessionOpenIn(sourceId: string, provider: Provider): () => void {
  providers.set(sourceId, provider)
  changes.notify()
  return () => {
    if (providers.get(sourceId) !== provider) return
    providers.delete(sourceId)
    changes.notify()
  }
}

/** Subscribe to catalog, path and launch-state changes only while a popup is open. */
export function observeSessionOpenIn(sourceId: string) {
  return {
    getSnapshot: () => providers.get(sourceId),
    subscribe(listener: () => void) {
      let release = providers.get(sourceId)?.subscribe(listener)
      const stop = changes.subscribe(() => {
        release?.()
        release = providers.get(sourceId)?.subscribe(listener)
        listener()
      })
      return () => {
        stop()
        release?.()
      }
    },
  }
}

export function sessionOpenInMenu(sourceId: string, fingerprint: string, sessionId: string): SessionMenu[] {
  const provider = providers.get(sourceId)
  if (!provider || provider.fingerprint !== fingerprint) return []
  const current = () =>
    providers.get(sourceId) === provider &&
    chamberBridge
      .getServers()
      .some(
        row => row.id === sourceId && row.sourceFingerprint === fingerprint && row.connected && row.linkUp !== false,
      )
  const menu = current() ? provider.resolve(sessionId, current) : undefined
  return menu ? [menu] : []
}
