/**
 * For password-authenticated gateways, re-login ~60s before the cached session expires. Once the
 * current registration accepts the new Cookie, publish it for probes and future proxy requests.
 *
 * Armed on ready keyed per instance id (re-arm replaces the timer), disarmed when ready is left, and
 * the fired refresh re-checks live facts so a stale timer cannot clobber a newer registration. A
 * failed pre-expiry re-login keeps the old registration and retries at expiry; one that fails AFTER
 * the old cookie died triggers ONE controlled reconnect (verifyUp re-authenticates with the stored
 * password), only while still ready on the SAME origin, with no further timer armed.
 */

import { RecoveryAdmission } from './transport-recovery-admission.ts'
import { buildGatewaySessionOrigin } from './gateway-session.ts'
import type { GatewaySessionManager, GatewaySessionOrigin, GatewaySessionResult } from './gateway-session.ts'

/** Lead time before the cached session's expiry at which the refresh fires (~60s): the login has
 *  time to complete and the fresh cookie registers well before the server rejects the old one
 *  (the cached cookie dies at TTL − 5min, so the refresh lands at TTL − 6min). */
export const GATEWAY_SESSION_REFRESH_LEAD_MS = 60_000

/** Host authority presented through an SSH local-forward to a gateway: the SSH destination
 *  (`spec.host`) may be a ~/.ssh/config alias or arbitrary DNS name and is NOT the HTTP authority
 *  seen by the remote gateway, while the forward always terminates at remote 127.0.0.1:<remotePort>.
 *  Use that literal loopback authority for login, identity probe, proxying and the session cache key. */
export function gatewayTunnelAuthority(remotePort: number): string {
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
    throw new TypeError('gateway tunnel remote port must be an integer in 1..65535')
  }
  return `127.0.0.1:${remotePort}`
}

/** Build the session origin for a ready transport URL: an ssh tunnel endpoint is a loopback http
 *  origin, a direct http(s) endpoint is the configured origin — the SAME derivation verifyUp and the
 *  ready registration use, so the cached session key matches. `insecureHttp` is the scheme selector
 *  the session manager's origin gate requires (for a tunnel a scheme fact, not an "insecure"
 *  judgement). `spkiPin` rides the origin, so the refresh login is pinned exactly like verifyUp.
 *  `socketPath` (POSIX ssh tunnels) rides it too: the refresh login reaches the same UDS listener
 *  verifyUp used, so a password gateway keeps re-authenticating after the transport switches shape.
 *  Returns null for a structurally invalid URL (programmer-error guard). */
export function gatewaySessionOriginForUrl(
  url: string,
  spkiPin?: string,
  authority?: string,
  scope?: string,
  socketPath?: string,
): GatewaySessionOrigin | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    (parsed.pathname !== '/' && parsed.pathname !== '') ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return null
  }
  if (scope === undefined) return null
  return buildGatewaySessionOrigin({
    baseUrl: url,
    insecureHttp: parsed.protocol === 'http:',
    scope,
    spkiPin,
    authority,
    ...(socketPath === undefined ? {} : { socketPath }),
  })
}

/** Dial facts and identity captured from one committed proxy registration. */
export interface GatewaySessionRefreshTarget {
  readonly recordGen: number
  readonly transportGen: number
  readonly origin: GatewaySessionOrigin
}

export interface GatewaySessionRefreshDeps {
  admission?: RecoveryAdmission
  sessionManager: Pick<GatewaySessionManager, 'renewSession' | 'expiresAt'>
  targetFor(id: string): GatewaySessionRefreshTarget | null
  passwordFor(id: string): string | null
  tokenFor(id: string): string | null
  /** Commit the Cookie against the captured registration. */
  register(id: string, target: GatewaySessionRefreshTarget, cookie: string): boolean
  /**
   * Controlled reconnect of one instance's transport — the bounded recovery for a re-login that
   * failed AFTER the old cookie died, without which a healthy transport would ride the dead cookie
   * and the proxy would answer 401 indefinitely. Wired to the transport runtime's EXISTING public
   * API: disconnect (emits idle → the control plane unregisters and this refresh disarms) then
   * connect (a fresh transport whose verifyUp re-authenticates with the stored password). Called AT
   * MOST once per refresh fire and only while still ready on the same origin; must never throw into
   * the refresh controller.
   */
  reconnect(id: string): void
  /** Non-secret warning logger (residual-window reports never carry a credential or cookie value). */
  warn(message: string): void
  /** Epoch-ms clock (defaults to Date.now; must match the session manager's clock). */
  now?(): number
  /** Timer scheduling (defaults to global unref'd setTimeout; tests capture callbacks). */
  schedule?(fn: () => void, delayMs: number): unknown
  cancel?(timer: unknown): void
}

/** The refresh controller surface. */
export interface GatewaySessionRefresh {
  /** Arm (or re-arm) the pre-expiry refresh. No-op for a non-password / not-ready / no-session
   *  target; a simultaneous bearer token does not shadow the independent password session. */
  arm(id: string): void
  /** Cancel the instance's pending refresh (leaving ready / removal / quit). */
  disarm(id: string): void
  /** Cancel every pending refresh (app quit). */
  dispose(): void
}

export function createGatewaySessionRefresh(deps: GatewaySessionRefreshDeps): GatewaySessionRefresh {
  const admission = deps.admission ?? new RecoveryAdmission(4)
  const active = new Map<string, AbortController>()
  const now = deps.now ?? (() => Date.now())
  const schedule =
    deps.schedule ??
    ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms)
      // Never hold the app open for a refresh (quit / disconnect disarm).
      timer.unref?.()
      return timer
    })
  const cancel = deps.cancel ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>))
  const timers = new Map<string, { handle: unknown; epoch: number }>()
  /** Per-id connection generation: arm AND disarm advance it, so an old in-flight login cannot
   *  affect a deleted/recreated connection even when every visible fact is identical. */
  const epochs = new Map<string, number>()

  function bumpEpoch(id: string): number {
    const next = (epochs.get(id) ?? 0) + 1
    epochs.set(id, next)
    return next
  }

  function epochIsCurrent(id: string, epoch: number): boolean {
    return epochs.get(id) === epoch
  }

  function clearTimer(id: string): void {
    admission.cancel(id, 'renewal')
    active.get(id)?.abort()
    active.delete(id)
    const timer = timers.get(id)
    if (timer !== undefined) {
      cancel(timer.handle)
      timers.delete(id)
    }
  }

  function scheduleRefresh(id: string, epoch: number, delayMs: number): void {
    if (!epochIsCurrent(id, epoch)) return
    const handle = schedule(() => {
      void admission
        .run(id, () => refresh(id, epoch), false, 'renewal')
        .catch(() => deps.warn('gateway session renewal failed'))
    }, delayMs)
    // A custom scheduler may synchronously trigger a generation change.
    if (!epochIsCurrent(id, epoch)) {
      cancel(handle)
      return
    }
    timers.set(id, { handle, epoch })
  }

  /** Renew against the current registration, then re-arm for the accepted session. */
  async function refresh(id: string, epoch: number): Promise<void> {
    const scheduled = timers.get(id)
    if (scheduled?.epoch === epoch) timers.delete(id)
    if (!epochIsCurrent(id, epoch)) return
    const target = deps.targetFor(id)
    const password = deps.passwordFor(id)
    if (target === null || password === null) return
    const token = deps.tokenFor(id)
    const isCurrent = () =>
      epochIsCurrent(id, epoch) &&
      deps.targetFor(id)?.recordGen === target.recordGen &&
      deps.passwordFor(id) === password &&
      deps.tokenFor(id) === token
    const abort = new AbortController()
    active.set(id, abort)
    let login: GatewaySessionResult
    try {
      login = await deps.sessionManager.renewSession(
        target.origin,
        password,
        cookie => isCurrent() && deps.register(id, target, cookie),
        abort.signal,
      )
    } catch {
      login = { ok: false, code: 'other', error: 'gateway session renewal did not complete' }
    } finally {
      if (active.get(id) === abort) active.delete(id)
    }
    if (login.ok) {
      // The accepted Cookie may have advanced the registration's recordGen.
      if (epochIsCurrent(id, epoch)) arm(id)
      return
    }
    // The verifier or replacement owns recovery after a concurrent invalidation.
    if (login.code === 'stale' || !isCurrent()) return
    const expiresAt = deps.sessionManager.expiresAt(target.origin)
    if (expiresAt !== null && expiresAt > now()) {
      if (isCurrent()) scheduleRefresh(id, epoch, expiresAt - now())
      return
    }
    if (!isCurrent()) return
    deps.warn(
      `gateway session refresh failed for ${id} (${login.error}) and the cached session has expired — reconnecting once to re-authenticate`,
    )
    if (isCurrent()) deps.reconnect(id)
  }

  function arm(id: string): void {
    clearTimer(id)
    const epoch = bumpEpoch(id)
    const target = deps.targetFor(id)
    if (target === null || deps.passwordFor(id) === null) return
    const expiresAt = deps.sessionManager.expiresAt(target.origin)
    if (expiresAt === null) return
    scheduleRefresh(id, epoch, Math.max(0, expiresAt - now() - GATEWAY_SESSION_REFRESH_LEAD_MS))
  }

  return {
    arm,
    disarm: id => {
      clearTimer(id)
      bumpEpoch(id)
    },
    dispose() {
      for (const id of new Set([...epochs.keys(), ...timers.keys()])) {
        clearTimer(id)
        bumpEpoch(id)
      }
    },
  }
}
