/** No-listen composition tests for gateway boundary → auth → route dispatch.
 *
 * Split siblings: dispatch-credential-routes.test.ts and
 * boundary-login-page.test.ts; shared helpers live in
 * test/support/dispatch-harness.ts.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { ApiRequest } from '@dsh-chamber/control-plane'
import { type AuthProvider } from '../../src/auth.ts'
import { renderBoundaryErrorPage } from '../../src/login-page.ts'
import { FakeRequest, gatewayRequest } from '../support/utils.ts'
import type { WarmupDeps } from '../../src/warmup.ts'
import { TOKEN, setup, realAuth, readAudit, runHttp } from '../support/dispatch-harness.ts'

test('login page has a self form-action and accepts its form-urlencoded body', async () => {
  let loginBody: unknown
  const auth: AuthProvider = {
    kind: 'password',
    async verify() { return null },
    async login(body) { loginBody = body; return { setCookie: 'session=cookie; HttpOnly' } },
  }
  const { dispatch } = setup(auth)
  const get = await runHttp(dispatch, gatewayRequest('GET', '/auth/login'))
  assert.equal(get.status, 200)
  assert.match(String(get.headers['content-security-policy']), /form-action 'self'/)
  assert.doesNotMatch(String(get.headers['content-security-policy']), /script-src/)

  const post = await runHttp(dispatch, gatewayRequest('POST', '/auth/login', { 'content-type': 'application/x-www-form-urlencoded' }), 'password=hunter2')
  assert.equal(post.status, 302)
  assert.deepEqual(loginBody, { password: 'hunter2' })
  assert.equal(post.headers.location, '/')
})

test('unauthenticated document navigation reaches /auth/login while API, health and asset paths 401', async () => {
  let verifyCalls = 0
  const auth: AuthProvider = {
    kind: 'password',
    async verify() { verifyCalls += 1; return null },
    async login() { return {} },
  }
  const { dispatch } = setup(auth)

  const navigation = await runHttp(dispatch, gatewayRequest('GET', '/', { accept: 'text/html,application/xhtml+xml' }))
  assert.equal(navigation.status, 302)
  assert.equal(navigation.headers.location, '/auth/login')

  const api = await runHttp(dispatch, gatewayRequest('GET', '/api/connections', { accept: 'text/html' }))
  assert.equal(api.status, 401)

  const healthMutation = await runHttp(dispatch, gatewayRequest('POST', '/health'))
  assert.equal(healthMutation.status, 401)

  const asset = await runHttp(dispatch, gatewayRequest('GET', '/assets/app.js', { accept: '*/*' }))
  assert.equal(asset.status, 401)
  assert.equal(verifyCalls, 4)
})

test('a throwing warm-up links() seam keeps the login page intact and warns exactly once', async () => {
  // The dispatch catch around warmup.links() is defensive (links() contracts to
  // fail soft), but it must never swallow a contract break silently — and it
  // must not turn every render into a log line. A throwing port seam is the
  // reachable trigger: readyPort() calls getLocalDshPort() before anything is
  // caught inside links().
  const auth: AuthProvider = { kind: 'password', async verify() { return null }, async login() { return {} } }
  const warns: string[] = []
  const warmup: WarmupDeps = {
    enabled: true,
    getLocalDshPort() { throw new Error('warm-up port seam fault') },
    getLocalState: () => 'ready',
    getSecret: () => 'secret',
    logger: { warn() {} },
  }
  const { dispatch } = setup(auth, undefined, undefined, undefined, warmup, {
    log() {}, warn(line: string) { warns.push(line) }, error() {},
  })
  const first = await runHttp(dispatch, gatewayRequest('GET', '/auth/login'))
  const second = await runHttp(dispatch, gatewayRequest('GET', '/auth/login'))
  assert.equal(first.status, 200, 'the login page still renders')
  assert.equal(second.status, 200)
  assert.ok(String(first.body).includes('<!doctype html>'))
  assert.equal(
    warns.filter(line => line.includes('warm-up links unavailable')).length,
    1,
    `the contract break is recorded once, not per render: ${warns.join(' | ')}`,
  )
})

test('a forbidden external origin is rejected before auth or dsh proxying', async () => {
  let verifyCalls = 0
  const auth: AuthProvider = { kind: 'token', async verify() { verifyCalls += 1; return { kind: 'token', id: 'x', issuedAt: 0 } } }
  const state = setup(auth)
  const res = await runHttp(state.dispatch, gatewayRequest('POST', '/api/session/create', { origin: 'http://attacker.example' }))
  assert.equal(res.status, 403)
  assert.equal(verifyCalls, 0)
  assert.equal(state.httpProxyCalls, 0)
})

test('boundary rejections: browsers get the HTML error page, API clients keep JSON + detail', async () => {
  const auth: AuthProvider = { kind: 'token', async verify() { return null } }
  const { dispatch } = setup(auth)

  // A browser document navigation from another site (no Origin, cross-site
  // sec-fetch) is answered with the rendered HTML page — never raw JSON.
  const html = await runHttp(dispatch, gatewayRequest('GET', '/', { 'sec-fetch-site': 'cross-site', accept: 'text/html,application/xhtml+xml' }))
  assert.equal(html.status, 403)
  assert.match(String(html.headers['content-type']), /^text\/html/)
  assert.match(String(html.headers['content-security-policy']), /form-action 'self'/)
  assert.match(String(html.headers['content-security-policy']), /img-src data:/)
  assert.doesNotMatch(String(html.headers['content-security-policy']), /script-src/)
  const page = String(html.body)
  assert.match(page, /<!doctype html>/i)
  assert.ok(page.includes('Access denied'))
  assert.ok(page.includes('no Origin header'))
  assert.doesNotMatch(page, /<script/i)
  assert.doesNotMatch(page, /value="/)

  // A browser form POST with a mismatched Origin also renders HTML.
  const htmlPost = await runHttp(dispatch, gatewayRequest('POST', '/auth/login', { origin: 'http://attacker.example', accept: 'text/html', 'content-type': 'application/x-www-form-urlencoded' }))
  assert.equal(htmlPost.status, 403)
  assert.match(String(htmlPost.headers['content-type']), /^text\/html/)
  assert.ok(String(htmlPost.body).includes('origin'), 'the page explains the failing check')

  // An API client without an HTML Accept keeps the JSON shape + additive detail.
  const api = await runHttp(dispatch, gatewayRequest('POST', '/api/session/create', { origin: 'http://attacker.example', accept: 'application/json' }))
  assert.equal(api.status, 403)
  assert.match(String(api.headers['content-type']), /application\/json/)
  const body = JSON.parse(String(api.body)) as { error: string; code: string; detail?: string }
  assert.equal(body.code, 'origin_forbidden')
  assert.equal(body.error, 'request origin is not allowed')
  assert.ok(body.detail !== undefined && /attacker\.example/.test(body.detail), 'JSON clients get a non-secret detail line')

  // HEAD browsers get the HTML headers and status, no body.
  const head = await runHttp(dispatch, gatewayRequest('HEAD', '/', { 'sec-fetch-site': 'cross-site', accept: 'text/html' }))
  assert.equal(head.status, 403)
  assert.match(String(head.headers['content-type']), /^text\/html/)
  assert.equal(String(head.body), '')
})

test('a host-rejected browser GET renders the 421 page with the offending Host', async () => {
  const auth: AuthProvider = { kind: 'token', async verify() { return null } }
  const { dispatch } = setup(auth)
  const res = await runHttp(dispatch, new FakeRequest('GET', '/', {
    host: '203.0.113.9:3000',
    accept: 'text/html',
  }))
  assert.equal(res.status, 421)
  const page = String(res.body)
  assert.ok(page.includes('203.0.113.9:3000'), 'the offending Host value is shown')
  assert.ok(page.includes('HTTP 421'))
  assert.match(String(res.headers['content-type']), /^text\/html/)
})

test('echoed boundary values are HTML-escaped and over-long values are capped', () => {
  // Hostile or unbounded request values can only ever reach the rendered page
  // as text.
  const hostile = 'http://evil.example/<img src=x onerror=alert(1)>&"\u0027'
  const escaped = renderBoundaryErrorPage({
    lang: 'en', status: 403, code: 'origin_forbidden', reasonKind: 'origin_invalid', origin: hostile,
  })
  assert.ok(!escaped.includes('<img src=x'), 'a hostile value must not reach the output as markup')
  assert.ok(escaped.includes('&lt;img'))
  assert.ok(escaped.includes('&amp;'), 'ampersands are escaped')
  assert.ok(escaped.includes('&quot;') && escaped.includes('&#39;'), 'quotes are escaped')

  const long = 'http://evil.example/' + 'x'.repeat(500)
  const capped = renderBoundaryErrorPage({
    lang: 'en', status: 403, code: 'origin_forbidden', reasonKind: 'origin_invalid', origin: long,
  })
  assert.ok(!capped.includes('x'.repeat(500)))
  assert.ok(capped.includes('…'))
})

test('every boundary reason kind renders its explanation (en) and the zh copy renders', () => {
  // The page copy for every reason kind, plus the zh rendering and the fix
  // hints.
  const cases = [
    ['malformed_headers', 400, 'bad_request', 'malformed or duplicated'],
    ['host_rejected', 421, 'misdirected_request', 'did not carry a Host header'],
    ['origin_invalid', 403, 'origin_forbidden', 'not a valid browser origin'],
    ['origin_mismatch', 403, 'origin_forbidden', 'same-origin browser requests'],
    ['cross_site_no_origin', 403, 'origin_forbidden', 'no Origin header'],
  ] as const
  for (const [reasonKind, status, code, marker] of cases) {
    const html = renderBoundaryErrorPage({ lang: 'en', status, code, reasonKind })
    assert.ok(html.includes(marker), reasonKind)
    assert.doesNotMatch(html, /<script/i)
    assert.doesNotMatch(html, /value="/)
  }
  const mismatch = renderBoundaryErrorPage({ lang: 'en', status: 403, code: 'origin_forbidden', reasonKind: 'origin_mismatch', origin: 'http://a.example', authority: 'http://b.example' })
  assert.ok(mismatch.includes('--cors-origin'), 'the cross-site fix hint names the --cors-origin flag')
  assert.ok(renderBoundaryErrorPage({ lang: 'en', status: 421, code: 'misdirected_request', reasonKind: 'host_rejected' }).includes('did not carry a Host header'))
  const zh = renderBoundaryErrorPage({ lang: 'zh', status: 421, code: 'misdirected_request', reasonKind: 'host_rejected', host: '203.0.113.9:30801' })
  assert.match(zh, /<html lang="zh">/)
  assert.ok(zh.includes('访问被拒绝') && zh.includes('HTTP 421'))
})

test('WS applies the same Host policy before auth and proxies an allowed authenticated stream', async () => {
  let verifyCalls = 0
  const auth: AuthProvider = {
    kind: 'token',
    async verify(req) {
      verifyCalls += 1
      return req.headers.authorization === 'Bearer secret' ? { kind: 'token', id: 'x', issuedAt: 0 } : null
    },
  }
  const state = setup(auth)
  let rejection = ''
  const badSocket = { end(value: string) { rejection = value }, destroy() {} }
  await state.dispatch.upgradeMiddleware(new FakeRequest('GET', '/api/remote.mux', {
    host: '192.168.1.10:3000',
  }) as unknown as ApiRequest, badSocket as never, Buffer.alloc(0), {} as never)
  assert.match(rejection, /421 Misdirected Request/)
  assert.equal(verifyCalls, 0)

  const goodSocket = { end() {}, destroy() {} }
  await state.dispatch.upgradeMiddleware(gatewayRequest('GET', '/api/remote.mux', { origin: 'http://gateway.example:3000', authorization: 'Bearer secret' }) as unknown as ApiRequest, goodSocket as never, Buffer.alloc(0), {} as never)
  assert.equal(verifyCalls, 1)
  assert.equal(state.upgradeProxyCalls, 1)
})

test('an authenticated client cannot open /api/page-channel on the gateway origin', async () => {
  // design 26 §2：页面通道只挂在控制面 origin；gateway 的升级面不挂它。落到控制面的
  // defaultUpgrade 会把这个带 health/pluginGraph 上游的通道整体服务给已认证客户端，
  // 所以这里必须是显式拒绝，而不是「未认领、随意穿过」。
  const auth: AuthProvider = {
    kind: 'token',
    async verify(req) {
      return req.headers.authorization === 'Bearer secret' ? { kind: 'token', id: 'x', issuedAt: 0 } : null
    },
  }
  const state = setup(auth)
  let rejection = ''
  const socket = { end(value: string) { rejection = value }, destroy() {} }
  const claimed = await state.dispatch.upgradeMiddleware(
    gatewayRequest('GET', '/api/page-channel', { origin: 'http://gateway.example:3000', authorization: 'Bearer secret' }) as unknown as ApiRequest,
    socket as never,
    Buffer.alloc(0),
    {} as never,
  )
  assert.equal(claimed, true, 'the gateway claims and refuses the path instead of falling through')
  assert.match(rejection, /404 Not Found/)
  assert.match(rejection, /not mounted/)
  assert.equal(state.upgradeProxyCalls, 0, 'the page channel is never proxied or served here')
})

test('WS auth-boundary rejections are audited as auth_rejected (401/421/400) without the refused credential', async () => {
  const { auth, auditFile, cleanup } = realAuth({ config: { kind: 'token', token: TOKEN } })
  try {
    const { dispatch } = setup(auth, undefined, auditFile)
    const reject = async (req: FakeRequest): Promise<string> => {
      let rejection = ''
      const socket = { end(value: string) { rejection = value }, destroy() {} }
      await dispatch.upgradeMiddleware(req as unknown as ApiRequest, socket as never, Buffer.alloc(0), {} as never)
      return rejection
    }
    const refused = await reject(gatewayRequest('GET', '/api/remote.mux?capability=QUERY-SECRET', { authorization: `Bearer ${'f'.repeat(32)}` }))
    assert.match(refused, /401 Unauthorized/)
    const misdirected = await reject(new FakeRequest('GET', '/api/remote.mux', { host: 'attacker.example' }))
    assert.match(misdirected, /421 Misdirected Request/)
    const badTarget = await reject(gatewayRequest('GET', '/\\\\attacker.example/api/remote.mux'))
    assert.match(badTarget, /400 Bad Request/)

    // The same §13.4.4 projection as the HTTP gate: code + client + path
    // category (the malformed target has no category to record).
    const events = readAudit(auditFile)
    assert.deepEqual(events.map(event => event.event), ['auth_rejected', 'auth_rejected', 'auth_rejected'])
    assert.deepEqual(events.map(event => event.detail), [
      'code:unauthorized,client:203.0.113.8,path:api',
      'code:misdirected_request,client:203.0.113.8,path:api',
      'code:bad_request,client:203.0.113.8',
    ])
    const raw = readFileSync(auditFile, 'utf8')
    assert.equal(raw.includes('f'.repeat(32)), false, 'the refused bearer token never enters the audit log')
    assert.equal(raw.includes('QUERY-SECRET'), false, 'the request query never enters the audit log')
  } finally { cleanup() }
})

test('a saturated scrypt work gate on verify answers 503 auth_busy, never 500', async () => {
  // The verify path must map auth_busy → 503 like the login path — letting
  // the rejection fall through to the shell as a generic 500 internal would
  // show an attacker flooding bogus Bearer tokens 500s while legitimate
  // clients are squeezed out (design §5.3).
  const auth: AuthProvider = {
    kind: 'token',
    async verify() {
      const error = new Error('password verifier is busy') as Error & { code?: string }
      error.code = 'auth_busy'
      throw error
    },
  }
  const { dispatch } = setup(auth)
  const res = await runHttp(dispatch, gatewayRequest('GET', '/api/connections', { authorization: 'Bearer whatever' }))
  assert.equal(res.status, 503)
  assert.equal(JSON.parse(res.body).code, 'auth_busy')
})

test('WS upgrade maps a saturated verify work gate to 503 auth_busy like HTTP', async () => {
  const auth: AuthProvider = {
    kind: 'token',
    async verify() {
      const error = new Error('password verifier is busy') as Error & { code?: string }
      error.code = 'auth_busy'
      throw error
    },
  }
  const state = setup(auth)
  let rejection = ''
  const socket = { end(value: string) { rejection = value }, destroy() {} }
  await state.dispatch.upgradeMiddleware(gatewayRequest('GET', '/api/remote.mux', { authorization: 'Bearer whatever' }) as unknown as ApiRequest, socket as never, Buffer.alloc(0), {} as never)
  assert.match(rejection, /503 Service Unavailable/)
  assert.match(rejection, /auth_busy/)
  assert.equal(state.upgradeProxyCalls, 0, 'a busy verify never reaches the proxy')
})

test('remote sign-in relay authenticates first and only restores the fixed loopback callback', async () => {
  const path = '/chamber/oauth/callback'
  const headers = {
    authorization: 'Bearer secret',
    cookie: 'gateway=private',
    'content-type': 'application/x-www-form-urlencoded',
    'x-chamber-callback-port': '49156',
  }
  const { dispatch } = setup({ kind: 'token', async verify(req) {
    return req.headers.authorization === 'Bearer secret' ? { kind: 'token', id: 'test', issuedAt: 0 } : null
  } })
  const calls: unknown[] = []
  const ctx = { instanceProxy: {
    async handleLocalOAuthCallback(req: ApiRequest, res: { writeHead(status: number): void; end(): void }, url: URL) {
      calls.push([req.method, req.headers, url.pathname, url.search])
      res.writeHead(302)
      res.end()
    },
  } } as never
  const body = 'code=one%2Btwo&state=secret'
  assert.equal((await runHttp(dispatch, gatewayRequest('HEAD', path))).status, 401)
  assert.equal((await runHttp(dispatch, gatewayRequest('POST', path), body, ctx)).status, 401)
  const probe = await runHttp(dispatch, gatewayRequest('HEAD', path, headers))
  assert.equal(probe.status, 204)
  assert.equal(probe.headers['x-chamber-remote-login'], '1')
  assert.equal((await runHttp(dispatch, gatewayRequest('GET', path, headers))).status, 405)
  const none = setup({ kind: 'none', async verify() { return { kind: 'none', id: 'none', issuedAt: 0 } } })
  assert.equal((await runHttp(none.dispatch, gatewayRequest('HEAD', path))).status, 403)
  for (const port of ['0', '65536', '80', '1234/foo', '127.0.0.1:4567']) {
    const req = gatewayRequest('POST', path, { ...headers, 'x-chamber-callback-port': port })
    assert.equal((await runHttp(dispatch, req, body, ctx)).status, 400)
  }
  assert.equal((await runHttp(dispatch, gatewayRequest('POST', path, headers), body + '&code=extra', ctx)).status, 400)
  assert.equal((await runHttp(dispatch, gatewayRequest('POST', path, headers), body + '&host=elsewhere', ctx)).status, 302)
  assert.deepEqual(calls, [['GET', { host: '127.0.0.1:49156' }, '/oauth/callback', '?' + body]])
})
