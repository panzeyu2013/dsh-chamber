/**
 * Page-wide open-in app-list coordinator.
 *
 * The composite imports this module once and mounts the plugin in N cordis
 * contexts, so every ctx shares ONE app-list probe — a main-process fact over
 * `window.dshChamber.openIn.apps()` (the renderer is sandboxed).
 *
 * Fail-closed: an unknown, in-flight or failed probe resolves to `null` — the
 * button never renders on uncertainty.
 */

import { parseOpenInApps, sameOpenInApps, type OpenInApp } from './capabilities.ts'

export type { OpenInApp, OpenInSource } from './capabilities.ts'

/** The window.dshChamber slice this plugin consumes (structural subset of the
 *  desktop preload bridge; `apps()` already resolves the bare array). Local
 *  interface on purpose — the plugin stays out of the renderer’s Window merge. */
export interface OpenInBridgeSurface {
  dshChamber?: {
    platform?: string | null
    openIn?: {
      apps(): Promise<unknown>
      open(
        appId: string,
        instanceId: string,
        path: string,
        sourceFingerprint: string,
        target?: 'file',
      ): Promise<unknown>
    }
  }
}

/** Bound translator shape (the locale service's bind return, loosely typed). */
export type Translate = (key: string, params?: Record<string, unknown>) => string

let apps: OpenInApp[] | null = null
let appsPromise: Promise<OpenInApp[] | null> | null = null
/** Only the current flight may publish results or release the focus gate. */
let activeProbe: symbol | undefined
const listeners = new Set<() => void>()
export const OPEN_IN_APP_PROBE_RETRY_LIMIT = 3
export const OPEN_IN_APP_PROBE_RETRY_MS = 500

export interface OpenInAppProbeOptions {
  /** Test seam: production uses a real bounded delay between IPC attempts. */
  wait?: (delayMs: number) => Promise<void>
}

function waitForProbeRetry(delayMs: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, delayMs))
}

function publish(next: OpenInApp[] | null): OpenInApp[] | null {
  if (sameOpenInApps(apps, next)) return apps
  apps = next
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // A broken subscriber cannot trigger another IPC attempt or starve other sources.
    }
  }
  return apps
}

/** Current app list; null = not yet probed. The button renders only on a non-empty filtered list. */
export function getOpenInApps(): OpenInApp[] | null {
  return apps
}

/** Single-flight app-list probe shared across N-ctx; resolves the shared list.
 *  A MISSING bridge is NOT memoized (the preload exposes it only after an async
 *  `dsh-chamber:info` round-trip), so a pre-hydration probe stays retryable; a
 *  real IPC rejection gets three delayed attempts inside the same page-wide
 *  flight. Success or final exhaustion is memoized until an explicit lifecycle
 *  signal calls refreshApps(), so N buttons are not an implicit retry loop. */
export function getApps(options: OpenInAppProbeOptions = {}): Promise<OpenInApp[] | null> {
  if (appsPromise !== null) return appsPromise
  const bridge = (window as unknown as OpenInBridgeSurface).dshChamber?.openIn
  if (bridge === undefined) {
    // Bridge not hydrated yet: keep the unknown state and allow a retry.
    return Promise.resolve(publish(null))
  }
  const ticket = Symbol()
  activeProbe = ticket
  appsPromise = (async () => {
    const wait = options.wait ?? waitForProbeRetry
    for (let attempt = 1; attempt <= OPEN_IN_APP_PROBE_RETRY_LIMIT; attempt += 1) {
      try {
        const result = await bridge.apps()
        if (activeProbe !== ticket) return apps
        return publish(parseOpenInApps(result))
      } catch {
        if (activeProbe !== ticket) return apps
        if (attempt < OPEN_IN_APP_PROBE_RETRY_LIMIT) {
          await wait(OPEN_IN_APP_PROBE_RETRY_MS)
          if (activeProbe !== ticket) return apps
        }
      }
    }
    // Exhaustion stays memoized so staggered mounts cannot start retry waves.
    return publish(null)
  })().finally(() => {
    if (activeProbe === ticket) activeProbe = undefined
  })
  return appsPromise
}

/** Opening the menu explicitly requests a fresh snapshot, even during a probe. */
export function refreshApps(): Promise<OpenInApp[] | null> {
  activeProbe = undefined
  appsPromise = null
  return getApps()
}

/** The host platform string ('darwin' | 'win32' | 'linux' | …) or null, for the
 *  platform-appropriate Finder/Explorer/file-manager wording. */
export function bridgePlatform(): string | null {
  return (window as unknown as OpenInBridgeSurface).dshChamber?.platform ?? null
}

export function subscribeOpenIn(listener: () => void): () => void {
  listeners.add(listener)
  if (listeners.size === 1) window.addEventListener('focus', refreshAppsOnFocus)
  // Every source can be the first after bridge hydration. Settled and pending
  // probes are shared across all mounts, including late sources.
  void getApps()
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) window.removeEventListener('focus', refreshAppsOnFocus)
  }
}

/** Focus revalidates settled data. An existing read (including retries) suffices. */
function refreshAppsOnFocus(): void {
  if (activeProbe === undefined) void refreshApps()
}
