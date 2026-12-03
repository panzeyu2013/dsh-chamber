/** gateway-session unit tests (design 17 §7.3/§9.3) — part 1: the password → JWT cookie login
 *  exchange against a real node:http stub (success, expiry re-login, 400/413/401 classification,
 *  429 backoff, 503, network failures, URL scheme) and the SPKI-pinned https login request shape
 *  (siblings: gateway-session-lifecycle.test.ts; part 1b carries the refresh
 *  orchestration auth boundaries merged in during the round-2 trim). */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { buildGatewaySessionOrigin, createGatewaySessionManager, GATEWAY_LOGIN_RATE_LIMIT_BACKOFF_MS, GATEWAY_SESSION_EXPIRY_SKEW_MS, GATEWAY_SESSION_TTL_MS, type GatewayHttpRequest, type GatewaySessionOrigin, type GatewaySessionResult } from '../../gateway-session.ts'
import { createGatewaySessionRefresh, gatewaySessionOriginForUrl, GATEWAY_SESSION_REFRESH_LEAD_MS, type GatewaySessionRefreshDeps } from '../../gateway-session-refresh.ts'
import { COOKIE, PASSWORD, loginHandler, startGateway, stubRequestFactory, assertFailure, type LoginRecord } from '../support/gateway-session-fixtures.ts'

test('ensureSession: 302 + set-cookie succeeds, caches the bare cookie value, attributes stripped (design 17 §7.1/§7.3)', async () => {
  const logins: LoginRecord[] = []
  const gw = await startGateway(loginHandler(logins))
  const mgr = createGatewaySessionManager()
  try {
    const result = await mgr.ensureSession(gw.origin, PASSWORD)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.cookie, COOKIE, 'the returned cookie is header-ready dsh_gateway_session=<jwt>, attributes stripped')
    assert.equal(mgr.cachedCookie(gw.origin), COOKIE, 'the cached cookie is the same header-ready value')

    assert.equal(logins.length, 1)
    assert.equal(logins[0].path, '/auth/login', 'login posts to /auth/login')
    assert.equal(logins[0].headers['content-type'], 'application/json')
    assert.equal(JSON.parse(logins[0].body).password, PASSWORD, 'the body is JSON {password}')
    assert.equal(logins[0].headers['content-length'], String(Buffer.byteLength(logins[0].body)))
  } finally {
    mgr.dispose()
    await gw.close()
  }
})

test('the cached cookie expires after 12h − 5min and ensureSession re-logs in (design 17 §7.1/§9.3)', async () => {
  let nowMs = 1_000_000_000
  const logins: LoginRecord[] = []
  const gw = await startGateway(loginHandler(logins))
  const mgr = createGatewaySessionManager({ now: () => nowMs })
  try {
    assert.equal((await mgr.ensureSession(gw.origin, PASSWORD)).ok, true)
    assert.equal(mgr.cachedCookie(gw.origin), COOKIE, 'a fresh cookie is served')

    // Just before the expiry instant the cookie is still served…
    nowMs += GATEWAY_SESSION_TTL_MS - GATEWAY_SESSION_EXPIRY_SKEW_MS - 1
    assert.equal(mgr.cachedCookie(gw.origin), COOKIE)
    // …and at the expiry instant it is gone, so the next login happens anew.
    nowMs += 1
    assert.equal(mgr.cachedCookie(gw.origin), null, 'an expired cookie is never served')

    assert.equal((await mgr.ensureSession(gw.origin, PASSWORD)).ok, true)
    assert.equal(logins.length, 2, 'expiry forced a second login')
    assert.equal(mgr.cachedCookie(gw.origin), COOKIE, 'the re-login refilled the cache')
  } finally {
    mgr.dispose()
    await gw.close()
  }
})

test('401 → invalid_credentials and nothing is cached (design 17 §7.3 three-state)', async () => {
  const gw = await startGateway(loginHandler([], 401, null))
  const mgr = createGatewaySessionManager()
  try {
    const result = await mgr.ensureSession(gw.origin, 'wrong password')
    assertFailure(result, 'invalid_credentials')
    assert.match(result.error, /rejected the password login \(HTTP 401\)/)
    assert.equal(mgr.cachedCookie(gw.origin), null, 'a failed login caches nothing')
  } finally {
    mgr.dispose()
    await gw.close()
  }
})

test('login failure classification: 400/413/401 → invalid_credentials, 429 → rate_limited, 503 → auth_busy', async () => {
  const statuses = [400, 413, 401, 429, 503]
  const gw = await startGateway((_req, res) => {
    res.writeHead(statuses.shift() ?? 500)
    res.end()
  })
  let nowMs = 1_000_000_000
  const mgr = createGatewaySessionManager({ now: () => nowMs })
  try {
    const expected: Array<[number, 'invalid_credentials' | 'rate_limited' | 'auth_busy']> = [
      [400, 'invalid_credentials'],
      [413, 'invalid_credentials'],
      [401, 'invalid_credentials'],
      [429, 'rate_limited'],
    ]
    for (const [status, code] of expected) {
      const result = await mgr.ensureSession(gw.origin, PASSWORD)
      assertFailure(result, code)
      assert.equal(mgr.cachedCookie(gw.origin), null, 'no failure status caches a cookie')
      assert.equal(result.error.includes(String(status)), true, 'the classified message names the status')
    }
    // The 429 armed a 5-minute courtesy backoff (design 17 §13.5) — advance
    // the clock past it so the 503 classification still reaches the network.
    nowMs += GATEWAY_LOGIN_RATE_LIMIT_BACKOFF_MS + 1000
    const last = await mgr.ensureSession(gw.origin, PASSWORD)
    assertFailure(last, 'auth_busy')
    assert.equal(last.error.includes('503'), true, 'the classified message names the status')
    assert.equal(statuses.length, 0, 'every status was consumed')
  } finally {
    mgr.dispose()
    await gw.close()
  }
})

test('a 429 login failure arms a bounded courtesy backoff that suppresses further login requests (design 17 §13.5)', async () => {
  let nowMs = 1_000_000_000
  let requests = 0
  const gw = await startGateway((_req, res) => {
    requests += 1
    res.writeHead(429)
    res.end()
  })
  const mgr = createGatewaySessionManager({ now: () => nowMs })
  try {
    const first = await mgr.ensureSession(gw.origin, PASSWORD)
    assertFailure(first, 'rate_limited')
    assert.equal(requests, 1)
    // Inside the backoff window the manager answers WITHOUT touching the
    // network — a reconnect loop must not hammer /auth/login with cheap 429s.
    const second = await mgr.ensureSession(gw.origin, PASSWORD)
    assertFailure(second, 'rate_limited')
    assert.equal(requests, 1, 'no request issued while the origin is throttled')
    assert.match(second.error, /backing off/)
    // After the window the manager tries the network again.
    nowMs += GATEWAY_LOGIN_RATE_LIMIT_BACKOFF_MS + 1000
    const third = await mgr.ensureSession(gw.origin, PASSWORD)
    assertFailure(third, 'rate_limited')
    assert.equal(requests, 2, 'the network is tried again after the backoff window')
    // A successful login clears the backoff.
    mgr.dispose()
  } finally {
    await gw.close()
  }
})

test('a successful login clears an armed 429 backoff', async () => {
  let nowMs = 1_000_000_000
  let failNext = true
  const gw = await startGateway((_req, res) => {
    if (failNext) {
      failNext = false
      res.writeHead(429)
      res.end()
      return
    }
    res.writeHead(302, { 'set-cookie': 'dsh_gateway_session=abc.def; Path=/; HttpOnly' })
    res.end()
  })
  const mgr = createGatewaySessionManager({ now: () => nowMs })
  try {
    assertFailure(await mgr.ensureSession(gw.origin, PASSWORD), 'rate_limited')
    const throttled = await mgr.ensureSession(gw.origin, PASSWORD)
    assertFailure(throttled, 'rate_limited')
    assert.match(throttled.error, /backing off/, 'the backoff window answers without a request')
    // Advance past the window; the login succeeds and clears the backoff.
    nowMs += GATEWAY_LOGIN_RATE_LIMIT_BACKOFF_MS + 1000
    const ok = await mgr.ensureSession(gw.origin, PASSWORD)
    assert.equal(ok.ok, true)
    assert.equal(mgr.cachedCookie(gw.origin)?.startsWith('dsh_gateway_session='), true)
    // A fresh failure after a success is a NEW network attempt (no stale
    // backoff): flip the server to 429 again and confirm the request is made.
    failNext = true
    nowMs += 1000
    assertFailure(await mgr.ensureSession(gw.origin, PASSWORD), 'rate_limited')
  } finally {
    mgr.dispose()
    await gw.close()
  }
})

test('a 3xx login answer without the session cookie is an other-failure, never a session', async () => {
  const gw = await startGateway((_req, res) => {
    res.writeHead(302, { location: '/' })
    res.end()
  })
  const mgr = createGatewaySessionManager()
  try {
    const result = await mgr.ensureSession(gw.origin, PASSWORD)
    assertFailure(result, 'other')
    assert.match(result.error, /login redirect without a dsh_gateway_session cookie/)
    assert.equal(mgr.cachedCookie(gw.origin), null)
  } finally {
    mgr.dispose()
    await gw.close()
  }
})

test('a refused login names the cause instead of collapsing into "network error"', async () => {
  // Direct origin (no tunnel authority): nothing listens at the gateway address.
  const direct = createGatewaySessionManager({ request: stubRequestFactory({ networkError: true }) })
  try {
    const origin = { baseUrl: 'http://127.0.0.1:1', insecureHttp: true, scope: 'test:refused-direct' }
    const result = await direct.ensureSession(origin, PASSWORD)
    assertFailure(result, 'network')
    assert.match(result.error, /nothing is listening at the gateway address \(ECONNREFUSED\)/u)
    assert.doesNotMatch(result.error, /network error/u)
  } finally {
    direct.dispose()
  }
  // Tunneled origin (authority present): a refusal may be the gateway process OR
  // the tunnel's forward, so the copy must not assert that the tunnel is up.
  const tunneled = createGatewaySessionManager({ request: stubRequestFactory({ networkError: true }) })
  try {
    const origin = { baseUrl: 'http://127.0.0.1:1', insecureHttp: true, scope: 'test:refused-tunnel', authority: 'gw.example.com:30801' }
    const result = await tunneled.ensureSession(origin, PASSWORD)
    assertFailure(result, 'network')
    assert.match(result.error, /the login connection was refused \(ECONNREFUSED\)/u)
    assert.match(result.error, /gateway may not be running, or the SSH tunnel\/forward may be down/u)
    assert.doesNotMatch(result.error, /the SSH tunnel is up/u, 'the copy must not assert a liveness fact it cannot observe')
  } finally {
    tunneled.dispose()
  }
})

test('reset, DNS and unreachable socket failures each name their own cause', async () => {
  const cases = [
    { code: 'ECONNRESET', pattern: /closed the login connection without answering \(ECONNRESET\)/u },
    { code: 'EPIPE', pattern: /closed the login connection without answering \(EPIPE\)/u },
    { code: 'ENOTFOUND', pattern: /host name does not resolve \(ENOTFOUND\)/u },
    { code: 'EAI_AGAIN', pattern: /host name does not resolve \(EAI_AGAIN\)/u },
    { code: 'EHOSTUNREACH', pattern: /host is unreachable \(EHOSTUNREACH\)/u },
    { code: 'ENETUNREACH', pattern: /host is unreachable \(ENETUNREACH\)/u },
  ]
  for (const item of cases) {
    const mgr = createGatewaySessionManager({
      request: stubRequestFactory({ networkError: true, networkErrorCode: item.code }),
    })
    try {
      const result = await mgr.ensureSession(
        { baseUrl: 'http://127.0.0.1:1', insecureHttp: true, scope: 'test:code:' + item.code },
        PASSWORD,
      )
      assertFailure(result, 'network')
      assert.match(result.error, item.pattern, item.code)
      assert.doesNotMatch(result.error, /network error/u)
    } finally {
      mgr.dispose()
    }
  }
  // A reset through a tunnel still points the operator at the remote service.
  const tunneled = createGatewaySessionManager({
    request: stubRequestFactory({ networkError: true, networkErrorCode: 'ECONNRESET' }),
  })
  try {
    const result = await tunneled.ensureSession(
      { baseUrl: 'http://127.0.0.1:1', insecureHttp: true, scope: 'test:code:tunnel', authority: 'gw.example.com:30801' },
      PASSWORD,
    )
    assertFailure(result, 'network')
    assert.match(result.error, /check its service on the remote host/u)
  } finally {
    tunneled.dispose()
  }
})

test('an unclassified socket failure still reports its code', async () => {
  const mgr = createGatewaySessionManager({ request: stubRequestFactory({ networkError: true, networkErrorCode: 'EACCES' }) })
  try {
    const result = await mgr.ensureSession({ baseUrl: 'http://127.0.0.1:1', insecureHttp: true, scope: 'test:code' }, PASSWORD)
    assertFailure(result, 'network')
    assert.match(result.error, /\(EACCES\)/u)
  } finally {
    mgr.dispose()
  }
})

test('a network-level failure classifies as network (unreachable gateway)', async () => {
  const mgr = createGatewaySessionManager({ request: stubRequestFactory({ networkError: true }) })
  try {
    const result = await mgr.ensureSession({ baseUrl: 'http://127.0.0.1:1', insecureHttp: true, scope: 'test:network' }, PASSWORD)
    assertFailure(result, 'network')
    assert.equal(mgr.cachedCookie({ baseUrl: 'http://127.0.0.1:1', insecureHttp: true, scope: 'test:network' }), null)
  } finally {
    mgr.dispose()
  }
})

test('insecureHttp selects plain http end-to-end; a https origin builds an https login URL (design 17 §13.1)', async () => {
  const logins: LoginRecord[] = []
  const gw = await startGateway(loginHandler(logins))
  const mgr = createGatewaySessionManager()
  try {
    // insecureHttp: true → plain http against the http stub succeeds.
    const result = await mgr.ensureSession(gw.origin, PASSWORD)
    assert.equal(result.ok, true, 'a plain-http gateway login succeeds over insecureHttp')
  } finally {
    mgr.dispose()
    await gw.close()
  }

  // insecureHttp: false → the login URL must be https (verified without TLS
  // through an injected factory that answers with a stub response).
  const seen: string[] = []
  const httpsMgr = createGatewaySessionManager({ request: stubRequestFactory({ seenUrl: url => seen.push(String(url)) }) })
  try {
    const result = await httpsMgr.ensureSession({ baseUrl: 'https://gw.example.com:8443', insecureHttp: false, scope: 'test:https' }, PASSWORD)
    assert.equal(result.ok, true)
    if (result.ok) assert.equal(result.cookie, COOKIE)
    assert.deepEqual(seen, ['https://gw.example.com:8443/auth/login'])
  } finally {
    httpsMgr.dispose()
  }
})

// ---------------------------------------------------------------------------
// The login request is SPKI-pinned exactly like the identity probe —
// an https origin with a configured `spkiPin` requests with
// rejectUnauthorized:false + agent:false and the socket verifier, a
// mismatched peer is classified 'other' (terminal in the verifyUp
// three-state, never the forever-transient 'network' that made an
// internal-CA gateway login fail → never ready), and the pin is inert for
// http origins (no TLS layer).
// ---------------------------------------------------------------------------

test('ensureSession: an https origin with an SPKI pin requests with rejectUnauthorized:false + agent:false (the pinned login, S23/P1-2)', async () => {
  const seen: Array<{ url: unknown; options: Record<string, unknown> }> = []
  // This unit only inspects request options. The real certificate match and
  // pre-write dispatch path is exercised against real TLS in
  // gateway-provider.test.ts; emit a network failure so the fake socket need
  // not counterfeit a certificate.
  const factory = stubRequestFactory({ networkError: true })
  const wrapped = ((url: unknown, options: unknown, cb: unknown) => {
    seen.push({ url, options: (options ?? {}) as Record<string, unknown> })
    return (factory as unknown as (u: unknown, o: unknown, c: unknown) => unknown)(url, options, cb)
  }) as unknown as GatewayHttpRequest
  const mgr = createGatewaySessionManager({ request: wrapped })
  try {
    const origin: GatewaySessionOrigin = { baseUrl: 'https://gw.example.com:8443', insecureHttp: false, spkiPin: 'a'.repeat(64), scope: 'test:pin-a' }
    const result = await mgr.ensureSession(origin, PASSWORD)
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.code, 'network')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].options.rejectUnauthorized, false, 'the pin replaces CA trust — the internal-CA case')
    assert.equal(seen[0].options.agent, false, 'agent:false opens a fresh connection so the secureConnect verifier always fires')
  } finally {
    mgr.dispose()
  }
})

test('ensureSession: a peer failing the SPKI pin check is classified other (terminal), never network (S23/P1-2)', async () => {
  // What the socket verifier produces on a mismatch: the request is destroyed
  // with ERR_SPKI_PIN_MISMATCH (the real-TLS path is covered against a real
  // node:https server in gateway-provider.test.ts). The manager must classify
  // that code as deterministic 'other' — the verifyUp flow maps it TERMINAL —
  // never the transient 'network' that would keep the password flow retrying
  // forever (内部 CA 场景登录必失败 → network → 永不 ready).
  const factory = ((_url: unknown, _options: unknown, _cb: unknown) => {
    const req = new EventEmitter() as unknown as {
      on(event: string, listener: (...args: unknown[]) => void): unknown
      emit(event: string, ...args: unknown[]): boolean
      end(): void
      destroy(): void
    }
    req.end = () => {}
    req.destroy = () => {}
    setImmediate(() => {
      const error: NodeJS.ErrnoException = new Error('SPKI pin mismatch')
      error.code = 'ERR_SPKI_PIN_MISMATCH'
      req.emit('error', error)
    })
    return req
  }) as unknown as GatewayHttpRequest
  const mgr = createGatewaySessionManager({ request: factory })
  try {
    const origin: GatewaySessionOrigin = { baseUrl: 'https://gw.example.com:8443', insecureHttp: false, spkiPin: 'b'.repeat(64), scope: 'test:pin-b' }
    const result = await mgr.ensureSession(origin, PASSWORD)
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.equal(result.code, 'other', 'a pin mismatch is deterministic protocol evidence — terminal in the verifyUp three-state')
      assert.match(result.error, /证书固定不匹配（SPKI）——gateway 证书已更换或 pin 错误/)
    }
    assert.equal(mgr.cachedCookie(origin), null, 'a failed pinned login caches nothing')
  } finally {
    mgr.dispose()
  }
})

test('ensureSession: an http origin with a pin stays unpinned (no TLS layer — the pin is inert, the probe guard mirrored)', async () => {
  const seen: Array<Record<string, unknown>> = []
  const factory = stubRequestFactory()
  const wrapped = ((url: unknown, options: unknown, cb: unknown) => {
    seen.push((options ?? {}) as Record<string, unknown>)
    return (factory as unknown as (u: unknown, o: unknown, c: unknown) => unknown)(url, options, cb)
  }) as unknown as GatewayHttpRequest
  const mgr = createGatewaySessionManager({ request: wrapped })
  try {
    const origin: GatewaySessionOrigin = { baseUrl: 'http://gw.example.com:8080', insecureHttp: true, spkiPin: 'a'.repeat(64), scope: 'test:http-pin' }
    const result = await mgr.ensureSession(origin, PASSWORD)
    assert.equal(result.ok, true, 'an http login with a stray pin still succeeds (the pin cannot apply)')
    assert.equal('rejectUnauthorized' in seen[0], false, 'an http login never requests pin options')
    assert.equal('agent' in seen[0], false)
  } finally {
    mgr.dispose()
  }
})
test('a POSIX UDS tunnel login dials socketPath while the Host authority stays remote', async () => {
  const calls: Array<{ url: string; options: any }> = []
  const request = ((url: unknown, options: unknown, cb: (res: any) => void) => {
    calls.push({ url: String(url), options })
    const req = new EventEmitter() as any
    req.end = () => {}
    req.destroy = () => {}
    setImmediate(() => {
      const res = new EventEmitter() as any
      res.statusCode = 302
      res.headers = { 'set-cookie': [COOKIE] }
      res.resume = () => res
      cb(res)
    })
    return req
  }) as GatewayHttpRequest
  const mgr = createGatewaySessionManager({ request })
  const origin = buildGatewaySessionOrigin({
    baseUrl: 'http://127.0.0.1:2222',
    insecureHttp: true,
    scope: 'uds:login',
    authority: '127.0.0.1:2222',
    socketPath: '/tmp/dsh-uds-login.sock',
  })
  const result = await mgr.ensureSession(origin, PASSWORD)
  assert.equal(result.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.url, 'http://127.0.0.1:2222/auth/login')
  assert.equal(calls[0]!.options.socketPath, '/tmp/dsh-uds-login.sock')
  assert.equal(calls[0]!.options.headers.host, '127.0.0.1:2222')
  assert.equal(mgr.cachedCookie(origin), COOKIE)
})

test('buildGatewaySessionOrigin is the single origin construction point (optional keys stay absent)', () => {
  assert.deepEqual(
    buildGatewaySessionOrigin({ baseUrl: 'https://gw.example.com', insecureHttp: false, scope: 's' }),
    { baseUrl: 'https://gw.example.com', insecureHttp: false, scope: 's' },
  )
  assert.deepEqual(
    buildGatewaySessionOrigin({ baseUrl: 'http://127.0.0.1:1', insecureHttp: true, scope: 's', spkiPin: null, authority: undefined }),
    { baseUrl: 'http://127.0.0.1:1', insecureHttp: true, scope: 's' },
    'null/undefined optionals must not create keys (the session cache key serializes this object)',
  )
  const pinned = buildGatewaySessionOrigin({
    baseUrl: 'https://gw.example.com', insecureHttp: false, scope: 's', spkiPin: 'ab', authority: '127.0.0.1:30801',
  })
  assert.deepEqual(pinned, {
    baseUrl: 'https://gw.example.com', insecureHttp: false, scope: 's', spkiPin: 'ab', authority: '127.0.0.1:30801',
  })
  assert.equal(Object.hasOwn(pinned, 'spkiPin'), true)
  assert.equal(Object.hasOwn(buildGatewaySessionOrigin({ baseUrl: 'https://gw.example.com', insecureHttp: false, scope: 's' }), 'spkiPin'), false)
})

// ---------------------------------------------------------------------------
// part 1b — refresh orchestration auth boundaries. Same production session
// module as the real-manager cycle (which covers the scheduler's happy path);
// this section pins the auth/fact-binding negative cases.
// ---------------------------------------------------------------------------

/** A fake session manager slice + a captured schedule/cancel, so the refresh
 *  orchestration is driven deterministically (no real 12h waits). */
function refreshHarness(overrides: Partial<GatewaySessionRefreshDeps> = {}) {
  const state = {
    nowMs: 1_000_000_000,
    TTL: GATEWAY_SESSION_TTL_MS - GATEWAY_SESSION_EXPIRY_SKEW_MS,
    expiries: new Map<string, number>(),
    logins: [] as Array<{ origin: GatewaySessionOrigin; password: string }>,
    registered: [] as Array<{ id: string; cookie: string }>,
    warned: [] as string[],
    failNextLogin: null as Extract<GatewaySessionResult, { ok: false }> | null,
    holdLogins: false,
    releaseLogin: null as (() => void) | null,
    scheduled: [] as Array<{ fn: () => void; delayMs: number }>,
    cancelled: [] as unknown[],
    reconnects: [] as string[],
    readyUrls: new Map<string, string>(),
    tokens: new Map<string, string>(),
    passwords: new Map<string, string>(),
    pins: new Map<string, string>(),
    authorities: new Map<string, string>(),
    scopes: new Map<string, string>(),
    socketPaths: new Map<string, string>(),
    recordGens: new Map<string, number>(),
  }
  const keyFor = (origin: Pick<GatewaySessionOrigin, 'insecureHttp' | 'baseUrl'>) => (origin.insecureHttp ? 'http' : 'https') + '|' + origin.baseUrl
  const deps: GatewaySessionRefreshDeps = {
    sessionManager: {
      renewSession: async (origin, password, accept) => {
        state.logins.push({ origin, password })
        const result: GatewaySessionResult = state.failNextLogin ?? { ok: true, cookie: COOKIE }
        state.failNextLogin = null
        if (state.holdLogins) {
          await new Promise<void>(resolve => { state.releaseLogin = resolve })
        }
        if (!result.ok) return result
        if (!accept(result.cookie)) return { ok: false, code: 'other', error: 'renewal refused' }
        state.expiries.set(keyFor(origin), state.nowMs + state.TTL)
        return result
      },
      expiresAt: origin => {
        const expiry = state.expiries.get(keyFor(origin))
        if (expiry === undefined || expiry <= state.nowMs) return null
        return expiry
      },
    },
    passwordFor: id => state.passwords.get(id) ?? null,
    tokenFor: id => state.tokens.get(id) ?? null,
    targetFor: id => {
      const url = state.readyUrls.get(id)
      if (url === undefined) return null
      const origin = gatewaySessionOriginForUrl(url, state.pins.get(id), state.authorities.get(id),
        state.scopes.get(id) ?? 'test:' + id, state.socketPaths.get(id))
      return origin === null ? null : { origin, recordGen: state.recordGens.get(id) ?? 1, transportGen: 1 }
    },
    register: (id, _target, cookie) => { state.registered.push({ id, cookie }); return true },
    reconnect: id => state.reconnects.push(id),
    warn: message => state.warned.push(message),
    now: () => state.nowMs,
    schedule: (fn, delayMs) => { state.scheduled.push({ fn, delayMs }); return state.scheduled.length },
    cancel: timer => state.cancelled.push(timer),
    ...overrides,
  }
  const refresh = createGatewaySessionRefresh(deps)

  async function fireNext(): Promise<void> {
    const entry = state.scheduled.shift()
    assert.ok(entry !== undefined, 'expected a scheduled refresh')
    state.nowMs += entry.delayMs
    entry.fn()
    await new Promise(resolve => setTimeout(resolve, 0))
  }

  return { deps, refresh, state, keyFor, fireNext }
}

test('session refresh: the SPKI pin rides the refresh login origin', async () => {
  const PIN = 'a'.repeat(64)
  const h = refreshHarness()
  h.state.readyUrls.set('gw-1', 'https://gw.example.com:8443')
  h.state.passwords.set('gw-1', PASSWORD)
  h.state.pins.set('gw-1', PIN)
  h.state.expiries.set(h.keyFor({ baseUrl: 'https://gw.example.com:8443', insecureHttp: false }), h.state.nowMs + h.state.TTL)
  h.refresh.arm('gw-1')
  await h.fireNext()
  assert.deepEqual(h.state.registered[0], { id: 'gw-1', cookie: COOKIE })
  assert.equal(h.state.logins.length, 1)
  assert.equal(h.state.logins[0].origin.spkiPin, PIN, 'the refresh login origin carries the configured SPKI pin')
})

test('session refresh: delete/recreate at the same direct URL makes an old held success unable to register', async () => {
  const h = refreshHarness()
  const id = 'gw-same'
  const origin = { baseUrl: 'https://gw.example.com:8443', insecureHttp: false }
  h.state.readyUrls.set(id, origin.baseUrl)
  h.state.passwords.set(id, PASSWORD)
  h.state.expiries.set(h.keyFor(origin), h.state.nowMs + h.state.TTL)
  h.state.holdLogins = true
  h.refresh.arm(id)
  const oldFire = h.state.scheduled.shift()
  assert.ok(oldFire !== undefined)
  h.state.nowMs += oldFire.delayMs
  oldFire.fn()
  assert.equal(typeof h.state.releaseLogin, 'function')

  h.refresh.disarm(id)
  h.state.readyUrls.delete(id)
  h.state.passwords.delete(id)
  h.state.readyUrls.set(id, origin.baseUrl)
  h.state.passwords.set(id, PASSWORD)
  h.state.expiries.set(h.keyFor(origin), h.state.nowMs + h.state.TTL)
  h.refresh.arm(id)
  h.state.releaseLogin?.()
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.equal(h.state.registered.length, 0, 'the deleted generation cookie never registers on the recreated id')
  assert.equal(h.state.scheduled.length, 1, 'only the recreated generation timer remains')
})

test('session refresh: delete/recreate at the same direct URL makes an old held failure unable to reconnect', async () => {
  const h = refreshHarness()
  const id = 'gw-same'
  const origin = { baseUrl: 'https://gw.example.com:8443', insecureHttp: false }
  h.state.readyUrls.set(id, origin.baseUrl)
  h.state.passwords.set(id, PASSWORD)
  h.state.expiries.set(h.keyFor(origin), h.state.nowMs + h.state.TTL)
  h.state.failNextLogin = { ok: false, code: 'network', error: 'held old-generation network failure' }
  h.state.holdLogins = true
  h.refresh.arm(id)
  const oldFire = h.state.scheduled.shift()
  assert.ok(oldFire !== undefined)
  h.state.nowMs += oldFire.delayMs
  oldFire.fn()
  assert.equal(typeof h.state.releaseLogin, 'function')

  h.refresh.disarm(id)
  h.state.expiries.delete(h.keyFor(origin))
  h.state.readyUrls.set(id, origin.baseUrl)
  h.state.passwords.set(id, PASSWORD)
  h.state.expiries.set(h.keyFor(origin), h.state.nowMs + h.state.TTL)
  h.refresh.arm(id)
  h.state.releaseLogin?.()
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.equal(h.state.warned.length, 0, 'the old failure cannot warn against the recreated generation')
  assert.equal(h.state.reconnects.length, 0, 'the old failure cannot reconnect the recreated generation')
  assert.equal(h.state.scheduled.length, 1)
})

test('session refresh: in-flight result is bound to the current credentials and committed dial target', async () => {
  const cases: Array<{ name: string; republished?: true; seed(h: ReturnType<typeof refreshHarness>): void; mutate(h: ReturnType<typeof refreshHarness>): void }> = [
    { name: 'password', seed: () => {}, mutate: h => { h.state.passwords.set('gw-facts', 'replacement password value') } },
    { name: 'token', seed: h => { h.state.tokens.set('gw-facts', 'x'.repeat(32)) }, mutate: h => { h.state.tokens.set('gw-facts', 'y'.repeat(32)) } },
    { name: 'SPKI pin', republished: true, seed: h => { h.state.pins.set('gw-facts', 'a'.repeat(64)) }, mutate: h => { h.state.pins.set('gw-facts', 'b'.repeat(64)) } },
    { name: 'authority', republished: true, seed: h => { h.state.authorities.set('gw-facts', '127.0.0.1:30801') }, mutate: h => { h.state.authorities.set('gw-facts', '127.0.0.1:30802') } },
    { name: 'target scope', republished: true, seed: () => {}, mutate: h => { h.state.scopes.set('gw-facts', 'v1:gw-facts:' + 'b'.repeat(64)) } },
    { name: 'socket path', republished: true, seed: () => {}, mutate: h => { h.state.socketPaths.set('gw-facts', '/tmp/gw.sock') } },
  ]
  for (const entry of cases) {
    const h = refreshHarness()
    const origin = { baseUrl: 'http://127.0.0.1:40000', insecureHttp: true }
    h.state.readyUrls.set('gw-facts', origin.baseUrl)
    h.state.passwords.set('gw-facts', PASSWORD)
    entry.seed(h)
    h.state.expiries.set(h.keyFor(origin), h.state.nowMs + h.state.TTL)
    h.state.holdLogins = true
    h.refresh.arm('gw-facts')
    const fire = h.state.scheduled.shift()
    assert.ok(fire !== undefined, entry.name + ': timer armed')
    h.state.nowMs += fire.delayMs
    fire.fn()
    entry.mutate(h)
    if (entry.republished === true) h.state.recordGens.set('gw-facts', 2)
    h.state.releaseLogin?.()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(h.state.registered.length, 0, entry.name + ': stale fact-bound login cannot register')
  }
})

test('session refresh: arm fires one lead before expiry, re-registers the fresh cookie, re-arms, and disarm/dispose cancel', async () => {
  const h = refreshHarness()
  const origin = { baseUrl: 'http://127.0.0.1:40000', insecureHttp: true }
  h.state.readyUrls.set('gw-1', origin.baseUrl)
  h.state.passwords.set('gw-1', PASSWORD)
  h.state.tokens.set('gw-1', 'x'.repeat(32))
  h.state.expiries.set(h.keyFor(origin), h.state.nowMs + h.state.TTL)
  h.refresh.arm('gw-1')
  assert.equal(h.state.scheduled.length, 1)
  assert.equal(h.state.scheduled[0].delayMs, h.state.TTL - GATEWAY_SESSION_REFRESH_LEAD_MS,
    'the refresh fires 60s before the cached session expires')
  // No-ops: no stored password, not ready, and no cached session never schedule.
  h.state.readyUrls.set('gw-2', 'http://127.0.0.1:40003')
  h.refresh.arm('gw-2')
  h.state.passwords.set('gw-3', PASSWORD)
  h.refresh.arm('gw-3')
  h.state.readyUrls.set('gw-4', 'http://127.0.0.1:40004')
  h.state.passwords.set('gw-4', PASSWORD)
  h.refresh.arm('gw-4')
  assert.equal(h.state.scheduled.length, 1, 'only the armed-with-session case schedules')
  await h.fireNext()
  assert.equal(h.state.logins.length, 1, 'the refresh performs exactly one login')
  assert.equal(h.state.logins[0].password, PASSWORD, 'the STORED password is re-exchanged')
  assert.equal(h.state.logins[0].origin.baseUrl, origin.baseUrl)
  assert.deepEqual(h.state.registered[0], { id: 'gw-1', cookie: COOKIE })
  assert.equal(h.state.scheduled.length, 1, 'a fresh session re-arms the next refresh')
  assert.equal(h.state.scheduled[0].delayMs, h.state.TTL - GATEWAY_SESSION_REFRESH_LEAD_MS)
  assert.equal(h.state.reconnects.length, 0, 'a successful refresh never triggers the recovery reconnect')
  h.refresh.disarm('gw-1')
  assert.equal(h.state.cancelled.length, 1, 'disarm cancels the pending timer')
  h.refresh.dispose()
})

test('429 honors a server Retry-After delta-seconds hint (900s) instead of the local 5min', async () => {
  let nowMs = 1_000_000_000
  let requests = 0
  const gw = await startGateway((_req, res) => {
    requests += 1
    res.writeHead(429, { 'retry-after': '900' })
    res.end()
  })
  const mgr = createGatewaySessionManager({ now: () => nowMs })
  try {
    assertFailure(await mgr.ensureSession(gw.origin, PASSWORD), 'rate_limited')
    assert.equal(requests, 1)
    nowMs += 899_000
    assertFailure(await mgr.ensureSession(gw.origin, PASSWORD), 'rate_limited')
    assert.equal(requests, 1, 'still throttled before the server hint expires')
    nowMs += 2_000
    assertFailure(await mgr.ensureSession(gw.origin, PASSWORD), 'rate_limited')
    assert.equal(requests, 2, 'the network is tried after the hint')
  } finally {
    mgr.dispose()
    await gw.close()
  }
})

test('429 Retry-After below the 30s floor is clamped up (no burst against the limiter)', async () => {
  let nowMs = 1_000_000_000
  let requests = 0
  const gw = await startGateway((_req, res) => {
    requests += 1
    res.writeHead(429, { 'retry-after': '5' })
    res.end()
  })
  const mgr = createGatewaySessionManager({ now: () => nowMs })
  try {
    assertFailure(await mgr.ensureSession(gw.origin, PASSWORD), 'rate_limited')
    nowMs += 29_000
    assertFailure(await mgr.ensureSession(gw.origin, PASSWORD), 'rate_limited')
    assert.equal(requests, 1, 'a 5s hint is raised to the 30s courtesy floor')
    nowMs += 2_000
    assertFailure(await mgr.ensureSession(gw.origin, PASSWORD), 'rate_limited')
    assert.equal(requests, 2, 'the floor elapsed and the network is tried again')
  } finally {
    mgr.dispose()
    await gw.close()
  }
})

test('429 Retry-After HTTP-date is converted to a delay', async () => {
  let nowMs = 1_000_000_000
  let requests = 0
  const gw = await startGateway((_req, res) => {
    requests += 1
    res.writeHead(429, { 'retry-after': new Date(nowMs + 120_000).toUTCString() })
    res.end()
  })
  const mgr = createGatewaySessionManager({ now: () => nowMs })
  try {
    assertFailure(await mgr.ensureSession(gw.origin, PASSWORD), 'rate_limited')
    nowMs += 119_000
    assertFailure(await mgr.ensureSession(gw.origin, PASSWORD), 'rate_limited')
    assert.equal(requests, 1, 'still throttled before the HTTP-date')
    nowMs += 2_000
    assertFailure(await mgr.ensureSession(gw.origin, PASSWORD), 'rate_limited')
    assert.equal(requests, 2, 'the HTTP-date elapsed and the network is tried again')
  } finally {
    mgr.dispose()
    await gw.close()
  }
})

test('a stale 429 (invalidated generation) never arms the shared backoff', async () => {
  let nowMs = 1_000_000_000
  let requests = 0
  let respond: (() => void) | null = null
  const gw = await startGateway((_req, res) => {
    requests += 1
    respond = () => {
      res.writeHead(429, { 'retry-after': '900' })
      res.end()
    }
  })
  const mgr = createGatewaySessionManager({ now: () => nowMs })
  try {
    const pending = mgr.ensureSession(gw.origin, PASSWORD)
    for (let index = 0; index < 200 && respond === null; index += 1) await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(respond !== null, 'the login request reached the stub')
    mgr.invalidate(gw.origin)
    respond!()
    const stale = await pending
    assertFailure(stale, 'stale')
    nowMs += 1_000
    respond = null
    const next = mgr.ensureSession(gw.origin, PASSWORD)
    for (let index = 0; index < 200 && respond === null; index += 1) await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(respond !== null, 'a non-invalidated generation still reaches the network')
    respond!()
    assertFailure(await next, 'rate_limited')
    assert.equal(requests, 2, 'the stale 429 did not suppress the next generation')
  } finally {
    mgr.dispose()
    await gw.close()
  }
})

test('429 Retry-After invalid values fall back to the local 5min window', async () => {
  for (const header of ['-5', '1.5', 'soon']) {
    let nowMs = 1_000_000_000
    let requests = 0
    const gw = await startGateway((_req, res) => {
      requests += 1
      res.writeHead(429, { 'retry-after': header })
      res.end()
    })
    const mgr = createGatewaySessionManager({ now: () => nowMs })
    try {
      assertFailure(await mgr.ensureSession(gw.origin, PASSWORD), 'rate_limited')
      nowMs += 60_000
      assertFailure(await mgr.ensureSession(gw.origin, PASSWORD), 'rate_limited')
      assert.equal(requests, 1, header + ': still throttled at 60s (the local 5min window)')
      nowMs += GATEWAY_LOGIN_RATE_LIMIT_BACKOFF_MS - 60_000 + 1_000
      assertFailure(await mgr.ensureSession(gw.origin, PASSWORD), 'rate_limited')
      assert.equal(requests, 2, header + ': the network is tried after the local window')
    } finally {
      mgr.dispose()
      await gw.close()
    }
  }
})

test('429 Retry-After above the ceiling clamps to 900s; a past HTTP-date clamps to the 30s floor', async () => {
  for (const scenario of [
    { header: '9999', waitMs: 899_000, label: '9999 delta-seconds' },
    { header: new Date(1_000_000_000 - 60_000).toUTCString(), waitMs: 29_000, label: 'past HTTP-date' },
  ]) {
    let nowMs = 1_000_000_000
    let requests = 0
    const gw = await startGateway((_req, res) => {
      requests += 1
      res.writeHead(429, { 'retry-after': scenario.header })
      res.end()
    })
    const mgr = createGatewaySessionManager({ now: () => nowMs })
    try {
      assertFailure(await mgr.ensureSession(gw.origin, PASSWORD), 'rate_limited')
      nowMs += scenario.waitMs
      assertFailure(await mgr.ensureSession(gw.origin, PASSWORD), 'rate_limited')
      assert.equal(requests, 1, scenario.label + ': still throttled inside the clamped window')
      nowMs += 2_000
      assertFailure(await mgr.ensureSession(gw.origin, PASSWORD), 'rate_limited')
      assert.equal(requests, 2, scenario.label + ': the clamped window elapsed')
    } finally {
      mgr.dispose()
      await gw.close()
    }
  }
})
