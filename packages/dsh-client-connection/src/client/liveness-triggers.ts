import type { ConnectionController } from './connection.ts'

/** The desktop bridge projects this event onto the shared page on system wake. */
export const SYSTEM_RESUME_EVENT = 'dsh-chamber:system-resume'

interface BrowserNetworkTarget {
  readonly navigator?: { readonly onLine?: boolean }
  addEventListener(type: string, listener: () => void): void
  removeEventListener(type: string, listener: () => void): void
}

/** Remote carriers follow the browser's network gate. A wake can repair a missed
 * online edge or let a parked source try once with its ordinary jitter. */
export function watchBrowserNetwork(
  controller: Pick<ConnectionController, 'setNetworkAvailable' | 'resumeFromSleep'>,
  browser: BrowserNetworkTarget | undefined = (globalThis as { window?: BrowserNetworkTarget }).window,
): () => void {
  const initial = browser?.navigator?.onLine
  if (browser === undefined || initial === undefined) return () => {}
  const online = (): void => controller.setNetworkAvailable(true)
  const offline = (): void => controller.setNetworkAvailable(false)
  const resume = (): void => controller.resumeFromSleep(browser.navigator?.onLine !== false)
  controller.setNetworkAvailable(initial)
  browser.addEventListener('online', online)
  browser.addEventListener('offline', offline)
  browser.addEventListener(SYSTEM_RESUME_EVENT, resume)
  return () => {
    browser.removeEventListener('online', online)
    browser.removeEventListener('offline', offline)
    browser.removeEventListener(SYSTEM_RESUME_EVENT, resume)
  }
}
