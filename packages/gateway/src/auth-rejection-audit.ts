import { appendAuditEvent } from './audit.ts'
/** Path CATEGORY for audit details: a target may carry a capability token or a
 * session query, so only the coarse class is recorded — never path or query. */
function auditPathCategory(pathname: string): string {
  if (pathname === '/api' || pathname.startsWith('/api/')) return 'api'
  if (pathname === '/plugins' || pathname.startsWith('/plugins/')) return 'plugins'
  if (pathname === '/chamber' || pathname.startsWith('/chamber/')) return 'chamber'
  if (pathname.startsWith('/auth/')) return 'auth'
  return 'root'
}

/** Debounce window (ms) for repeated IDENTICAL auth-boundary rejections. Each
 * `appendAuditEvent` is an append + fsync, so a credential-less burst would pin
 * the event loop on disk I/O; the MECHANISM, not a measurement, motivates it. */
export const AUTH_REJECTION_DEBOUNCE_MS = 1000

/** Cap on simultaneously open debounce windows, keyed by (client, code, path
 * category). Client identities are unbounded, so at the cap the oldest window
 * is published early — its aggregate record still lands. */
export const MAX_AUTH_REJECTION_WINDOWS = 256

/** Seam for the auth-rejection debounce: the window state belongs to ONE
 * `createGatewayDispatch` instance, never a module-global singleton. */
export interface AuthRejectionDebounce {
  /** Milliseconds since epoch (default `Date.now`). */
  now?: () => number
  /** Window override; defaults to `AUTH_REJECTION_DEBOUNCE_MS`. */
  windowMs?: number
  /** One-shot window-end scheduler returning its cancel handle; default is an
   * unref'd `setTimeout` (a flush timer must never hold the process open). */
  schedule?: (flush: () => void, ms: number) => () => void
}

/** The non-secret client identifier for login/credential events: the
 * boundary-derived client address, falling back to the socket peer (both IPs). */
function clientIdent(clientAddress: string | undefined, socketAddr: string | undefined): string {
  return clientAddress !== undefined && clientAddress !== '' ? clientAddress : (socketAddr ?? '')
}

export function createRejectionAudit(auditFile: string | null | undefined, rejectionDebounce: AuthRejectionDebounce) {
  const rejectionWindowMs = rejectionDebounce.windowMs ?? AUTH_REJECTION_DEBOUNCE_MS
  const rejectionNow = rejectionDebounce.now ?? Date.now
  const scheduleRejectionFlush =
    rejectionDebounce.schedule ??
    ((flush: () => void, ms: number) => {
      const timer = setTimeout(flush, ms)
      timer.unref?.()
      return (): void => {
        clearTimeout(timer)
      }
    })
  /** One open debounce window: start, identical-refusal count, detail, cancel. */
  interface RejectionWindow {
    start: number
    count: number
    detail: string
    cancel: () => void
  }
  /** Open windows keyed by client + code + path category: identical refusals
   * coalesce, different keys never do. Bounded — distinct clients (a proxied or
   * IPv6 source can mint many) must not grow the map without limit, so at the
   * cap the OLDEST window is published early. */
  const rejectionWindows = new Map<string, RejectionWindow>()

  /** Close one window, appending its coalesced record when suppressed refusals
   * exist. `expected` pins the entry so a late timer cannot flush a successor. */
  function closeRejectionWindow(key: string, expected: RejectionWindow): void {
    const open = rejectionWindows.get(key)
    if (open === undefined || open !== expected) return
    rejectionWindows.delete(key)
    open.cancel()
    if (open.count < 2 || auditFile === undefined || auditFile === null) return
    appendAuditEvent(auditFile, {
      ts: new Date(rejectionNow()).toISOString(),
      event: 'auth_rejected',
      kind: 'gateway',
      detail: `${open.detail},count:${open.count}`,
    })
  }

  /** Publish the oldest window when the map is at its cap (Map insertion order;
   * every window lives <= one window width). */
  function evictOldestRejectionWindow(): void {
    for (const [key, open] of rejectionWindows) {
      closeRejectionWindow(key, open)
      return
    }
  }

  /** Close every still-open window (the `quiesce()` fence drain and the
   * post-listener-close `flushAuditWindows`): the counts live in memory. */
  function flushRejectionWindows(): void {
    for (const [key, open] of [...rejectionWindows]) closeRejectionWindow(key, open)
  }

  /**
   * Authentication-face audit: one NON-SECRET event per auth-boundary rejection —
   * machine code, client identifier and a path CATEGORY; never a credential/header
   * value, never the concrete path or query.
   *
   * Each append is one synchronous fsync, so refusals identical in
   * (client, code, path category) coalesce inside `AUTH_REJECTION_DEBOUNCE_MS`: the
   * first lands immediately, the rest are counted and ONE aggregate record carrying
   * `count:<n>` lands at window close (a burst of N writes 2 lines). Client verdicts
   * never change; login_* / credential_* keep one record each; the 302 to the login
   * page, 503 auth_busy and the stale 401 of a revoked generation are NOT audited.
   */
  function auditAuthRejection(
    code: string,
    clientAddress: string | undefined,
    socketAddr: string | undefined,
    pathname?: string,
  ): void {
    if (auditFile === undefined || auditFile === null) return
    const client = `client:${clientIdent(clientAddress, socketAddr)}`
    const category = pathname === undefined ? '' : auditPathCategory(pathname)
    const detail = category === '' ? `code:${code},${client}` : `code:${code},${client},path:${category}`
    const key = `${client}\u0000${code}\u0000${category}`
    const at = rejectionNow()
    const open = rejectionWindows.get(key)
    if (open !== undefined) {
      if (at >= open.start && at - open.start < rejectionWindowMs) {
        // In-window duplicate: coalesced into the count, no append.
        open.count += 1
        return
      }
      // Window elapsed but its timer has not run: publish its count first.
      closeRejectionWindow(key, open)
    }
    appendAuditEvent(auditFile, {
      ts: new Date(at).toISOString(),
      event: 'auth_rejected',
      kind: 'gateway',
      detail,
    })
    const entry: RejectionWindow = { start: at, count: 1, detail, cancel: () => {} }
    if (rejectionWindows.size >= MAX_AUTH_REJECTION_WINDOWS) evictOldestRejectionWindow()
    rejectionWindows.set(key, entry)
    entry.cancel = scheduleRejectionFlush(() => closeRejectionWindow(key, entry), rejectionWindowMs)
  }

  return { auditAuthRejection, flushAuditWindows: flushRejectionWindows }
}
