/**
 * Gateway password-session manager: the desktop trades the stored UI password
 * for the gateway's 12-hour HS256 JWT cookie (`dsh_gateway_session`) at
 * `POST /auth/login`; callers inject that cookie as the bounded `Cookie`
 * header of a gateway-kind transport, and it only ever reaches its own origin.
 *
 * Password and cookie never enter logs or any file — main-process memory only,
 * keyed by scheme + Host authority + a stable connection-and-target scope (never
 * by the network baseUrl: an ssh tunnel re-allocates its loopback port on every
 * reconnect while the same target's gateway session remains valid), never seen
 * by the renderer. The 3xx set-cookie answer is handled MANUALLY; an https
 * `spkiPin` pins the login like the identity probe, a mismatch being terminal
 * `other`, never transient `network`.
 */

import { request as nodeHttpRequest } from 'node:http'
import { request as nodeHttpsRequest } from 'node:https'
import { createHash } from 'node:crypto'
import type { ClientRequest, IncomingMessage } from 'node:http'
import type { TransportInstanceSpec } from './transport-provider.ts'
import { classifyProbeFailure } from './transport-health.ts'
import {
  attachSpkiPinVerifier,
  SPKI_PIN_MISMATCH_CODE,
  GATEWAY_SESSION_COOKIE_NAME as PROTO_SESSION_COOKIE_NAME,
  GATEWAY_SESSION_COOKIE_VALUE_MAX_CHARS as PROTO_SESSION_COOKIE_VALUE_MAX_CHARS,
  GATEWAY_SESSION_TTL_SECONDS as PROTO_SESSION_TTL_SECONDS,
} from './control-plane-module.ts'

/** Injectable outbound request factory (defaults to the node:http/https
 *  request chosen by the origin scheme; tests inject a fake/spy). */
export type GatewayHttpRequest = typeof nodeHttpRequest

/** One gateway login target: the http(s) origin the transport proxies to. */
export interface GatewaySessionOrigin {
  /** Gateway origin, e.g. `https://gw.example.com` — origin form, no
   *  credentials/path/query (mirrors instance-proxy's baseUrl gate). */
  baseUrl: string
  /** true = plaintext http (the user's explicit `insecureHttp` choice);
   *  false = https (the default). */
  insecureHttp: boolean
  /** Optional SPKI certificate pin: an https login is pinned like the identity
   *  probe (rejectUnauthorized:false + agent:false + secureConnect verifier), so
   *  an internal-CA login can succeed and a mismatch is a deterministic `other`
   *  (terminal), never transient `network`. http origins never carry a pin. */
  spkiPin?: string
  /** Optional upstream Host override for an ssh-tunneled target: it connects
   *  to the loopback tunnel endpoint but must present the REMOTE gateway
   *  authority, whose port must equal the gateway's listen port. The login POST
   *  and the cache key both carry it, so the minted cookie is exactly the one
   *  later probe/registration reuse. Absent = the URL's own authority. */
  authority?: string
  /** POSIX ssh tunnel only: the tunnel's Unix socket. The login POST dials this
   *  socket while the URL/Host keep their authority semantics; absent = TCP.
   *  Deliberately NOT part of the cache key (the socket path is per instance id,
   *  not per target identity; the key must survive reconnects). */
  socketPath?: string
  /** Stable connection/target generation scope used ONLY in the in-memory cache
   *  key (never an HTTP header). Every gateway origin carries it: it must be stable
   *  across reconnects (the tunnel's local port is not identity) while local-port
   *  reuse and the shared remote loopback authority never leak a cookie across
   *  hosts/connections. */
  scope: string
}

/**
 * THE construction point of a session origin (direct provider, ssh tunnel
 * provider and refresh controller all come through here), so login, cache key
 * and proxy registration can never disagree about which fields form an origin.
 * Optional keys stay ABSENT (not undefined/null) — the cache key serializes
 * this object.
 */
export function buildGatewaySessionOrigin(input: {
  baseUrl: string
  insecureHttp: boolean
  scope: string
  spkiPin?: string | null
  authority?: string | undefined
  socketPath?: string | undefined
}): GatewaySessionOrigin {
  return {
    baseUrl: input.baseUrl,
    insecureHttp: input.insecureHttp,
    scope: input.scope,
    ...(input.spkiPin === undefined || input.spkiPin === null ? {} : { spkiPin: input.spkiPin }),
    ...(input.authority === undefined ? {} : { authority: input.authority }),
    ...(input.socketPath === undefined ? {} : { socketPath: input.socketPath }),
  }
}

/**
 * THE in-memory session key, shared by every construction point (direct verifyUp,
 * ssh-tunnel verifyUp, refresh, ready registration and the invalidation paths):
 * the exact connection-target scope is the identity, the scheme and the optional
 * Host authority qualify it. The network baseUrl is deliberately absent — an ssh
 * tunnel allocates a NEW loopback port on every reconnect, yet the same target's
 * gateway session must survive it; for a direct endpoint the scope digest already
 * binds host+port. The key ends with `|scope:<scope>` so invalidateScope can
 * still clear every historical generation by suffix.
 */
export function gatewaySessionKeyFor(origin: GatewaySessionOrigin, protocol: 'http:' | 'https:'): string {
  const authorityPart = origin.authority === undefined ? '' : `|host:${origin.authority}`
  return `${protocol}//${authorityPart}|scope:${origin.scope}`
}

/** Stable, non-secret session ownership scope: the id distinguishes parallel
 *  connections, the target digest stops a same-id retarget inheriting a prior
 *  generation's session, and local tunnel ports are excluded so
 *  refresh/registration find the verifyUp cookie for that generation. */
export function gatewaySessionScopeForConnection(
  spec: Pick<TransportInstanceSpec, 'id' | 'transport' | 'host' | 'user' | 'sshPort' | 'remotePort'>,
): string {
  const target =
    spec.transport === 'ssh'
      ? ['ssh', spec.host, spec.user, spec.sshPort, spec.remotePort]
      : ['http', spec.host, spec.remotePort]
  const digest = createHash('sha256').update(JSON.stringify(target)).digest('hex')
  return `v1:${spec.id}:${digest}`
}

export type GatewayRegistrationAuthDecision =
  | { ok: true; headers: Record<string, string> }
  | { ok: false; reason: 'password_session_missing' }

export type GatewayRegistrationAuthProof = 'cookie' | 'bearer'

/** Fail-closed ready-registration auth decision. Password-only targets may
 *  register only with the exact scoped cookie proven by verifyUp. A configured
 *  bearer is an independent OR-principal, so token+password may intentionally
 *  register bearer-only when password login fell back to the valid token. */
export function gatewayRegistrationAuthHeaders(
  token: string | null,
  passwordConfigured: boolean,
  cookie: string | null,
  proof: GatewayRegistrationAuthProof | null,
): GatewayRegistrationAuthDecision {
  if (passwordConfigured && cookie === null && !(token !== null && proof === 'bearer')) {
    return { ok: false, reason: 'password_session_missing' }
  }
  if (passwordConfigured && cookie !== null && proof !== 'cookie') {
    return { ok: false, reason: 'password_session_missing' }
  }
  const headers: Record<string, string> = {}
  if (token !== null) headers.authorization = `Bearer ${token}`
  if (passwordConfigured && cookie !== null) headers.cookie = cookie
  return { ok: true, headers }
}

/** Outcome of one login attempt: on success `cookie` is the header-ready
 *  `dsh_gateway_session=<value>` string — main-process memory only, never
 *  logged or persisted. */
export type GatewaySessionResult =
  | { ok: true; cookie: string }
  | {
      ok: false
      error: string
      code: 'invalid_credentials' | 'rate_limited' | 'auth_busy' | 'server' | 'network' | 'other' | 'stale'
    }

/** The session manager surface. */
export interface GatewaySessionManager {
  /** Perform `POST /auth/login` with a JSON `{password}` body: resolves with
   *  the session cookie on a 3xx + `dsh_gateway_session` set-cookie (cached 12h
   *  − 5min), or a classified failure; throws TypeError for a structurally
   *  invalid origin (programmer error, mirroring instance-proxy's baseUrl gate). */
  ensureSession(origin: GatewaySessionOrigin, password: string, signal?: AbortSignal): Promise<GatewaySessionResult>
  /** Publish a successful renewal only if the current route accepts its Cookie synchronously. */
  renewSession(
    origin: GatewaySessionOrigin,
    password: string,
    accept: (cookie: string) => boolean,
    signal?: AbortSignal,
  ): Promise<GatewaySessionResult>
  /** Exact-session generation. Invalidation and successful renewal supersede old credential flows. */
  generation(origin: GatewaySessionOrigin): number
  /** Current-generation proof from verification or an accepted renewal. */
  registrationAuthProof(origin: GatewaySessionOrigin): GatewayRegistrationAuthProof | null
  setRegistrationAuthProof(origin: GatewaySessionOrigin, proof: GatewayRegistrationAuthProof | null): void
  /** Cached header-ready cookie for the origin, or null when absent or past
   *  expiry. Synchronous — the proxy's fast path. */
  cachedCookie(origin: GatewaySessionOrigin): string | null
  /** Epoch-ms expiry of the cached session (12h TTL − 5min skew), or null when
   *  nothing is cached. The live-proxy self-healing scheduler uses it to fire a
   *  pre-expiry re-login ~60s before the cookie dies, so a REGISTERED transport
   *  never rides an expired cookie. */
  expiresAt(origin: GatewaySessionOrigin): number | null
  /** Drop the cached cookie (called after a proxied 401 → re-login once). */
  invalidate(origin: GatewaySessionOrigin): void
  /** Drop every direct/tunnel origin owned by one exact connection target scope,
   *  across historical local ports. */
  invalidateScope(scope: string): void
  /** Clear every cached session (main-process shutdown). */
  dispose(): void
}

/** Dependency seams (tests inject a fake request factory / a clock). */
export interface GatewaySessionDeps {
  /** Injectable outbound request factory (defaults to the node request per scheme). */
  request?: GatewayHttpRequest
  /** Injectable epoch-ms clock (defaults to `Date.now`); tests advance it to
   *  force cookie expiry. */
  now?: () => number
}

/** Server-side session TTL (12 hours) from the shared wire-protocol source
 *  (seconds there, milliseconds here for Date.now arithmetic). */
export const GATEWAY_SESSION_TTL_MS = PROTO_SESSION_TTL_SECONDS * 1000
/** Client-side expiry skew: re-login before the server rejects the cookie, so a
 *  proxied request never races the 401 → re-login window. */
export const GATEWAY_SESSION_EXPIRY_SKEW_MS = 5 * 60 * 1000
/** Login request timeout — a blackholed gateway must not hang the desktop. */
export const GATEWAY_LOGIN_TIMEOUT_MS = 10_000
/** Client-side backoff after a 429: ensureSession returns the cached
 *  rate_limited failure WITHOUT another request, so a reconnect loop never
 *  hammers /auth/login. The server limiter remains the real authority — this is
 *  a bounded courtesy, not a bypass. */
export const GATEWAY_LOGIN_RATE_LIMIT_BACKOFF_MS = 5 * 60 * 1000
/** Lower/upper clamp for a server-provided 429 Retry-After. The lower bound is a
 *  courtesy floor: verifyUp re-enters the login leg, and the gateway limiter locks
 *  a client out after 10 attempts/5min (LOCK 15min), so honoring a 1s hint would
 *  burn the burst budget faster than the server can recover. */
export const GATEWAY_LOGIN_RETRY_AFTER_MIN_MS = 30_000
export const GATEWAY_LOGIN_RETRY_AFTER_MAX_MS = 15 * 60 * 1000
/** RFC 7231 IMF-fixdate only. Date.parse() accepts loose strings ("1.5", "-5"),
 *  which would silently become a 2001 timestamp; a non-date must fall back to the
 *  local 5min courtesy window instead. */
const GATEWAY_RETRY_AFTER_HTTP_DATE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/
/** The session cookie name — shared wire-protocol single source with the gateway
 *  server and the proxy injection gate. */
export const GATEWAY_SESSION_COOKIE_NAME = PROTO_SESSION_COOKIE_NAME
/** Defensive bound on the cookie VALUE (name + 4096) — same shared source as the
 *  instance-proxy injection gate and the gateway token cap. */
export const GATEWAY_SESSION_MAX_COOKIE_CHARS = PROTO_SESSION_COOKIE_VALUE_MAX_CHARS

interface CachedSession {
  cookie: string
  expiresAt: number
}

type RegistrationProof =
  | { generation: number; proof: 'bearer' }
  | { generation: number; proof: 'cookie'; session: CachedSession }

/** Create the per-manager session cache (pure main-process memory). */
export function createGatewaySessionManager(deps: GatewaySessionDeps = {}): GatewaySessionManager {
  const now = deps.now ?? (() => Date.now())
  const cache = new Map<string, CachedSession>()
  /** Per-origin 429 backoff deadline (epoch ms); expired entries clear lazily. */
  const throttledUntil = new Map<string, number>()
  /** Per-key invalidation epochs outlive the cookie/login entry itself: a
   *  deleted connection can never become current again when an old async
   *  verifier resumes after its cache entry was cleared. */
  const generations = new Map<string, number>()
  const registrationProofs = new Map<string, RegistrationProof>()
  /** Login attempts whose late result could otherwise repopulate an invalidated
   *  generation: invalidation marks matching attempts stale, and they may still
   *  settle for their caller but cannot mutate shared cookie/backoff state. */
  interface LoginAttempt {
    invalidated: boolean
    generation: number
  }
  const activeLogins = new Map<string, Set<LoginAttempt>>()
  let disposed = false

  const generationForKey = (key: string): number => generations.get(key) ?? 0

  function readSession(key: string): CachedSession | undefined {
    const entry = cache.get(key)
    if (entry !== undefined && now() >= entry.expiresAt) {
      cache.delete(key)
      if (registrationProofs.get(key)?.proof === 'cookie') registrationProofs.delete(key)
      return undefined
    }
    return entry
  }

  function storeSession(key: string, cookie: string): CachedSession {
    const session = { cookie, expiresAt: now() + GATEWAY_SESSION_TTL_MS - GATEWAY_SESSION_EXPIRY_SKEW_MS }
    cache.set(key, session)
    return session
  }

  const staleResult = (): Extract<GatewaySessionResult, { ok: false }> => ({
    ok: false,
    code: 'stale',
    error: 'the gateway session operation was superseded',
  })

  const invalidateKey = (key: string): void => {
    generations.set(key, generationForKey(key) + 1)
    cache.delete(key)
    throttledUntil.delete(key)
    registrationProofs.delete(key)
    const attempts = activeLogins.get(key)
    if (attempts !== undefined) {
      for (const attempt of attempts) attempt.invalidated = true
    }
  }

  /** Validate the origin and derive the cache key + login URL. Mirrors
   *  instance-proxy's origin gate and the scheme = transport rule. */
  function resolveOrigin(origin: GatewaySessionOrigin): { key: string; url: URL } {
    let parsed: URL
    try {
      parsed = new URL(origin.baseUrl)
    } catch (error) {
      throw new TypeError(`invalid gateway baseUrl: ${(error as Error).message}`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new TypeError('gateway baseUrl must be an http(s) origin')
    }
    if (
      parsed.username !== '' ||
      parsed.password !== '' ||
      (parsed.pathname !== '/' && parsed.pathname !== '') ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      throw new TypeError('gateway baseUrl must be an origin (no credentials/path/query)')
    }
    const expected = origin.insecureHttp ? 'http:' : 'https:'
    if (parsed.protocol !== expected) {
      throw new TypeError(
        `gateway baseUrl scheme ${parsed.protocol} does not match insecureHttp=${origin.insecureHttp}`,
      )
    }
    if (origin.authority !== undefined) {
      // Host override shape guard (mirrors instance-proxy's authority gate):
      // host[:port], bracketed IPv6 allowed, no path/query/userinfo/fragment.
      if (
        typeof origin.authority !== 'string' ||
        origin.authority.length > 253 ||
        !/^(?:[a-zA-Z0-9._-]+|\[[0-9a-fA-F:.]+\])(?::\d{1,5})?$/.test(origin.authority) ||
        origin.authority.includes('://')
      ) {
        throw new TypeError('gateway authority must be a host[:port] without path/query/credentials')
      }
    }
    if (typeof origin.scope !== 'string' || origin.scope.length > 160 || !/^[a-zA-Z0-9._:-]+$/.test(origin.scope)) {
      throw new TypeError('gateway session scope must be a bounded identifier')
    }
    if (origin.socketPath !== undefined) {
      // POSIX ssh-tunnel login target: an absolute filesystem path, no NUL, and
      // only for the plain-http origin a UDS tunnel always is (https over UDS is
      // not a shape this transport produces).
      if (
        typeof origin.socketPath !== 'string' ||
        !origin.socketPath.startsWith('/') ||
        origin.socketPath.includes('\0') ||
        origin.socketPath.length > 200
      ) {
        throw new TypeError('gateway session socketPath must be an absolute filesystem path')
      }
      if (parsed.protocol !== 'http:') {
        throw new TypeError('gateway session socketPath requires an http origin')
      }
    }
    // ONE key constructor for every caller (verifyUp/refresh/registration/
    // invalidation): scheme + Host authority + exact connection-target scope. The
    // network origin is the LOGIN target above, never the identity — a reconnected
    // tunnel presents a new local port for the same session.
    return {
      key: gatewaySessionKeyFor(origin, parsed.protocol as 'http:' | 'https:'),
      url: new URL('/auth/login', parsed),
    }
  }

  /** Parse a 429 Retry-After (delta-seconds or IMF-fixdate) into a clamped delay.
   *  Missing/invalid values return null so the caller keeps the local 5min fallback. */
  function parseRetryAfterMs(value: string | string[] | undefined, at: number): number | null {
    const raw = Array.isArray(value) ? value[0] : value
    if (typeof raw !== 'string') return null
    const trimmed = raw.trim()
    if (trimmed === '') return null
    let ms: number
    if (/^\d+$/.test(trimmed)) {
      ms = Number(trimmed) * 1000
      // An absurd delta overflows to Infinity: clamp to the ceiling rather than
      // silently falling back to the shorter local 5min window.
      if (!Number.isFinite(ms)) return GATEWAY_LOGIN_RETRY_AFTER_MAX_MS
    } else if (GATEWAY_RETRY_AFTER_HTTP_DATE.test(trimmed)) {
      const parsed = Date.parse(trimmed)
      if (!Number.isFinite(parsed)) return null
      ms = parsed - at
    } else {
      return null
    }
    if (!Number.isFinite(ms)) return null
    return Math.min(GATEWAY_LOGIN_RETRY_AFTER_MAX_MS, Math.max(GATEWAY_LOGIN_RETRY_AFTER_MIN_MS, ms))
  }

  /** Extract the header-ready `dsh_gateway_session=<value>` cookie from the
   *  response's set-cookie headers, stripping the `;` attributes; null when
   *  absent, empty, or oversized. */
  function parseSessionCookie(setCookie: string[] | undefined): string | null {
    if (setCookie === undefined) return null
    const prefix = `${GATEWAY_SESSION_COOKIE_NAME}=`
    for (const header of setCookie) {
      if (!header.startsWith(prefix)) continue
      const rest = header.slice(prefix.length)
      const end = rest.indexOf(';')
      const value = (end === -1 ? rest : rest.slice(0, end)).trim()
      if (value.length === 0 || value.length > GATEWAY_SESSION_MAX_COOKIE_CHARS) return null
      return `${prefix}${value}`
    }
    return null
  }

  /** Classify a non-success login status; no secret ever appears in these messages. */
  function loginFailure(statusCode: number): Extract<GatewaySessionResult, { ok: false }> {
    if (statusCode === 401 || statusCode === 400 || statusCode === 413) {
      return {
        ok: false,
        code: 'invalid_credentials',
        error: `the gateway rejected the password login (HTTP ${statusCode}) — re-enter the password`,
      }
    }
    if (statusCode === 429) {
      return {
        ok: false,
        code: 'rate_limited',
        error: 'the gateway is rate-limiting login attempts (429) — back off before retrying',
      }
    }
    if (statusCode === 503) {
      return { ok: false, code: 'auth_busy', error: 'the gateway login service is overloaded (503) — retry shortly' }
    }
    if (statusCode < 600 && classifyProbeFailure({ statusCode }) === 'server') {
      return { ok: false, code: 'server', error: `the gateway login service temporarily failed (HTTP ${statusCode})` }
    }
    return { ok: false, code: 'other', error: `the gateway answered an unexpected login status (HTTP ${statusCode})` }
  }

  /** Classify a login TRANSPORT failure by socket error code. The failure stays
   *  transient ('network': the link may come back), but the text must point at
   *  the likely cause instead of collapsing every case into "network error": a
   *  refused or reset socket through an ssh tunnel means the gateway process (or
   *  the tunnel's forward) is not serving, not that the path is broken. The copy
   *  never asserts WHICH of the two is down: a local -L forward refuses locally
   *  when it is gone and resets when the remote port is closed.
   *  Only the socket's own code is surfaced — never a message that could embed a
   *  credential. */
  function loginTransportFailure(
    error: NodeJS.ErrnoException,
    tunneled: boolean,
  ): Extract<GatewaySessionResult, { ok: false }> {
    const code = error.code ?? 'unknown'
    if (code === 'ECONNREFUSED') {
      return {
        ok: false,
        code: 'network',
        error: tunneled
          ? 'the login connection was refused (ECONNREFUSED) — the gateway may not be running, or the SSH tunnel/forward may be down; check the gateway service and the tunnel on the remote host'
          : 'nothing is listening at the gateway address (ECONNREFUSED) — the gateway process is probably not running',
      }
    }
    if (code === 'ECONNRESET' || code === 'EPIPE') {
      return {
        ok: false,
        code: 'network',
        error:
          'the gateway closed the login connection without answering (' +
          code +
          ') — the gateway process may have exited or failed to start' +
          (tunneled ? '; check its service on the remote host' : ''),
      }
    }
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
      return { ok: false, code: 'network', error: 'the gateway host name does not resolve (' + code + ')' }
    }
    if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
      return { ok: false, code: 'network', error: 'the gateway host is unreachable (' + code + ')' }
    }
    return { ok: false, code: 'network', error: 'the gateway login request failed (' + code + ')' }
  }

  function login(
    origin: GatewaySessionOrigin,
    password: string,
    cacheCookie: boolean,
    signal?: AbortSignal,
  ): Promise<GatewaySessionResult> {
    const { key, url } = resolveOrigin(origin)
    if (disposed || signal?.aborted === true) return Promise.resolve(staleResult())
    // 429 courtesy backoff: while throttled the manager answers the cached
    // rate_limited failure WITHOUT touching the network (a loop must not hammer).
    const until = throttledUntil.get(key)
    if (until !== undefined && now() < until) {
      return Promise.resolve({
        ok: false,
        code: 'rate_limited',
        error: 'the gateway is rate-limiting login attempts (429) — backing off before retrying',
      })
    }
    if (until !== undefined) throttledUntil.delete(key)
    const request = deps.request ?? (origin.insecureHttp ? nodeHttpRequest : nodeHttpsRequest)
    const body = JSON.stringify({ password })
    const attempt: LoginAttempt = { invalidated: false, generation: generationForKey(key) }
    const attempts = activeLogins.get(key) ?? new Set<LoginAttempt>()
    attempts.add(attempt)
    activeLogins.set(key, attempts)
    const result = new Promise<GatewaySessionResult>(resolve => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      let req: ClientRequest | null = null
      /** Server-provided 429 hint for THIS attempt (never shared across generations). */
      let retryAfterMs: number | null = null
      const onAbort = (): void => done(staleResult())
      const done = (result: GatewaySessionResult): void => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        const mayMutateSharedState =
          !disposed && signal?.aborted !== true && !attempt.invalidated && generationForKey(key) === attempt.generation
        if (result.ok && mayMutateSharedState) {
          if (cacheCookie) storeSession(key, result.cookie)
          throttledUntil.delete(key)
        } else if (!result.ok && mayMutateSharedState && result.code === 'rate_limited') {
          throttledUntil.set(key, now() + (retryAfterMs ?? GATEWAY_LOGIN_RATE_LIMIT_BACKOFF_MS))
        } else if (!result.ok && mayMutateSharedState && result.code === 'invalid_credentials') {
          // A rejected password is deterministic — no backoff, no retry.
          throttledUntil.delete(key)
        }
        req?.destroy()
        // Invalidation is not merely a cache-write fence: the old caller must
        // learn its whole generation is dead, or it would probe, fall back to a
        // captured bearer, or start a fresh login after the clear/delete.
        resolve(mayMutateSharedState ? result : staleResult())
      }
      const onResponse = (res: IncomingMessage): void => {
        // Always drain the body so the socket is released.
        res.resume()
        res.on('error', () =>
          done({ ok: false, code: 'network', error: 'the gateway login response was interrupted (network error)' }),
        )
        const status = res.statusCode ?? 0
        if (status === 0) {
          done({ ok: false, code: 'network', error: 'the gateway login response was interrupted (network error)' })
          return
        }
        if (status === 429) retryAfterMs = parseRetryAfterMs(res.headers['retry-after'], now())
        if (status >= 300 && status < 400) {
          // Manual redirect handling: the 3xx carries the session cookie — never followed.
          const cookie = parseSessionCookie(res.headers['set-cookie'])
          if (cookie === null) {
            done({
              ok: false,
              code: 'other',
              error: 'the gateway answered a login redirect without a dsh_gateway_session cookie',
            })
            return
          }
          done({ ok: true, cookie })
          return
        }
        done(loginFailure(status))
      }
      req = request(
        url,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(body)),
            accept: 'application/json',
            // Tunnel Host override: present the REMOTE listener authority so the
            // gateway's request policy (authority port == listen port) accepts it.
            ...(origin.authority === undefined ? {} : { host: origin.authority }),
          },
          // A configured pin turns the login into a PINNED connection exactly like
          // the identity probe: rejectUnauthorized:false (pin replaces CA trust) +
          // agent:false (a fresh socket, so secureConnect always fires); inert for
          // http and pin-less https origins, exactly the probe's guard.
          ...(origin.insecureHttp || origin.spkiPin === undefined ? {} : { rejectUnauthorized: false, agent: false }),
          // POSIX ssh tunnel: the login is reachable only through the UDS listener.
          ...(origin.socketPath === undefined ? {} : { socketPath: origin.socketPath }),
        },
        onResponse,
      )
      req.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code === SPKI_PIN_MISMATCH_CODE) {
          // A mismatched pin is DETERMINISTIC: classified 'other', which the
          // verifyUp flow maps terminal — never transient 'network' (永不 ready).
          done({ ok: false, code: 'other', error: '证书固定不匹配（SPKI）——gateway 证书已更换或 pin 错误' })
          return
        }
        done(loginTransportFailure(error, origin.authority !== undefined))
      })
      if (settled) {
        req.destroy()
        return
      }
      if (signal?.aborted === true) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(
        () =>
          done({
            ok: false,
            code: 'network',
            error: `the gateway did not answer the login request within ${GATEWAY_LOGIN_TIMEOUT_MS}ms`,
          }),
        GATEWAY_LOGIN_TIMEOUT_MS,
      )
      timer.unref()
      const dispatch = (): void => {
        if (!settled) req!.end(body)
      }
      // A pinned connection can write the password only after proving the peer key.
      if (!origin.insecureHttp && origin.spkiPin !== undefined) attachSpkiPinVerifier(req, origin.spkiPin, dispatch)
      else dispatch()
    })
    return result.finally(() => {
      attempts.delete(attempt)
      if (attempts.size === 0) activeLogins.delete(key)
    })
  }

  return {
    ensureSession: (origin, password, signal) => login(origin, password, true, signal),
    async renewSession(origin, password, accept, signal) {
      const { key } = resolveOrigin(origin)
      const previousGeneration = generationForKey(key)
      const result = await login(origin, password, false, signal)
      const isCurrent = () => !disposed && !signal?.aborted && generationForKey(key) === previousGeneration
      if (!isCurrent()) return staleResult()
      if (!result.ok) return result
      let accepted = false
      try {
        accepted = accept(result.cookie)
      } catch {
        /* the existing route can still serve */
      }
      if (!isCurrent()) return staleResult()
      if (!accepted) {
        return { ok: false, code: 'other', error: 'the renewed gateway session could not be registered' }
      }
      // The route and cache publish in one turn. Probes of the previous cookie
      // are stale, including an already-queued 401 or login completion.
      const generation = previousGeneration + 1
      generations.set(key, generation)
      const session = storeSession(key, result.cookie)
      registrationProofs.set(key, { generation, proof: 'cookie', session })
      return result
    },
    generation(origin: GatewaySessionOrigin): number {
      const { key } = resolveOrigin(origin)
      // Materialize the observed key even at generation zero: a verifier may
      // finish a failed login (no cache/throttle/active entry), then await a
      // bearer fallback that invalidateScope must still be able to bump.
      if (!generations.has(key)) generations.set(key, 0)
      return generationForKey(key)
    },
    registrationAuthProof(origin: GatewaySessionOrigin): GatewayRegistrationAuthProof | null {
      const { key } = resolveOrigin(origin)
      const entry = registrationProofs.get(key)
      if (entry === undefined || entry.generation !== generationForKey(key)) return null
      return entry.proof === 'cookie' && entry.session !== readSession(key) ? null : entry.proof
    },
    setRegistrationAuthProof(origin: GatewaySessionOrigin, proof: GatewayRegistrationAuthProof | null): void {
      const { key } = resolveOrigin(origin)
      const generation = generationForKey(key)
      if (proof === 'bearer') {
        registrationProofs.set(key, { generation, proof })
      } else {
        const session = proof === 'cookie' ? readSession(key) : undefined
        if (session === undefined) registrationProofs.delete(key)
        else registrationProofs.set(key, { generation, proof: 'cookie', session })
      }
    },
    cachedCookie(origin: GatewaySessionOrigin): string | null {
      const { key } = resolveOrigin(origin)
      return readSession(key)?.cookie ?? null
    },
    expiresAt(origin: GatewaySessionOrigin): number | null {
      const { key } = resolveOrigin(origin)
      return readSession(key)?.expiresAt ?? null
    },
    invalidate(origin: GatewaySessionOrigin): void {
      const { key } = resolveOrigin(origin)
      invalidateKey(key)
    },
    invalidateScope(scope: string): void {
      if (typeof scope !== 'string' || scope.length > 160 || !/^[a-zA-Z0-9._:-]+$/.test(scope)) {
        throw new TypeError('gateway session scope must be a bounded identifier')
      }
      const suffix = `|scope:${scope}`
      const keys = new Set([
        ...cache.keys(),
        ...throttledUntil.keys(),
        ...activeLogins.keys(),
        ...generations.keys(),
        ...registrationProofs.keys(),
      ])
      for (const key of keys) if (key.endsWith(suffix)) invalidateKey(key)
    },
    dispose(): void {
      disposed = true
      const keys = new Set([
        ...cache.keys(),
        ...throttledUntil.keys(),
        ...activeLogins.keys(),
        ...generations.keys(),
        ...registrationProofs.keys(),
      ])
      for (const key of keys) generations.set(key, generationForKey(key) + 1)
      for (const attempts of activeLogins.values()) {
        for (const attempt of attempts) attempt.invalidated = true
      }
      activeLogins.clear()
      cache.clear()
      throttledUntil.clear()
      registrationProofs.clear()
    },
  }
}
