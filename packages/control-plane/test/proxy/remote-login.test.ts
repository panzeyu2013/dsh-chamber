import assert from 'node:assert/strict'
import { createServer, request, type RequestListener } from 'node:http'
import { test, type TestContext } from 'node:test'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createInstanceProxy } from '../../src/instance-proxy.ts'
import { createRemoteLoginRelay, REMOTE_LOGIN_PATH } from '../../src/remote-login.ts'
import { quietLogger, GATEWAY_AUTHORIZATION } from '../support/proxy-fakes.ts'

const proof = 'a'.repeat(64)
const callback = '/oauth/callback?code=c%2B1&state=s'
const success = { location: 'https://platform.deepseek.com/dsh/authorized?login_source=web' }

async function serve(t: TestContext, handler: RequestListener) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}`
}

async function fixture(t: TestContext, timeout?: number) {
  const proxy = createInstanceProxy({ logger: quietLogger, getLocalState: () => 'ready', getLocalDshPort: () => 17510 })
  const relay = createRemoteLoginRelay(proxy, timeout)
  t.after(() => { relay.closeAll(); proxy.closeAllStreams() })
  const origin = await serve(t, (req, res) => {
    void relay.handle(req, res, req.socket.localPort!)
  })
  const post = (id: string, action = 'begin', source = proof, from = origin) =>
    fetch(origin + REMOTE_LOGIN_PATH, { method: 'POST', headers: {
      origin: from, 'x-chamber-instance': id, 'x-chamber-source': source, 'x-chamber-login': action,
    } })
  async function begin(id: string) {
    const res = await post(id)
    assert.equal(res.status, 200)
    return await res.json() as { origin: string; nonce: string }
  }
  return { proxy, post, begin, relay, origin }
}

test('each login forwards only to its pinned host, ignores browser headers and never renders remote content', async t => {
  const { proxy, post, begin } = await fixture(t)
  const seen: unknown[] = []
  for (const id of ['one', 'two']) {
    const target = await serve(t, (req, res) => {
      seen.push([id, req.headers.host, req.url, req.headers.cookie, req.headers.authorization])
      if (req.url?.includes('wrong')) return void res.writeHead(400).end()
      res.writeHead(302, { ...success, 'set-cookie': 'secret=1' }).end('<script>untrusted</script>')
    })
    proxy.registerTransport('dsh:' + id, target, undefined, { transport: 'ssh', sourceFingerprint: proof })
  }
  assert.equal((await post('local')).status, 400)
  assert.equal((await post('dsh-one', 'begin', proof, 'https://other.example')).status, 403)
  assert.equal((await post('dsh-one', 'begin', 'b'.repeat(64))).status, 409)
  const first = await begin('dsh-one')
  const second = await begin('dsh-two')
  assert.notEqual(first.origin, second.origin)
  assert.equal((await post('dsh-one')).status, 409)
  assert.equal((await post('dsh-one', second.nonce)).status, 409)
  const forgedHost = await new Promise<number | undefined>((resolve, reject) => {
    request(first.origin + callback, { headers: { host: '127.0.0.1:17500' } }, res => {
      res.resume()
      resolve(res.statusCode)
    }).on('error', reject).end()
  })
  assert.equal(forgedHost, 400)
  for (const path of ['/other?code=c&state=s', callback + '&code=x', callback + '&state=x', '/oauth/callback?code=c']) {
    assert.equal((await fetch(first.origin + path)).status, 400)
  }
  assert.equal(seen.length, 0)
  assert.equal((await fetch(first.origin + callback.replace('state=s', 'state=wrong'))).status, 400)
  for (const lease of [second, first]) {
    const res = await fetch(lease.origin + callback + '&extra=ignored', { headers: { cookie: 'private=1', authorization: 'Bearer x' } })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('set-cookie'), null)
    assert.equal(res.headers.get('location'), null)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.doesNotMatch(await res.text(), /untrusted|state=|code=/)
    await assert.rejects(fetch(lease.origin + callback))
  }
  const a = new URL(first.origin).host
  assert.deepEqual(seen, [
    ['one', a, callback.replace('state=s', 'state=wrong'), undefined, undefined],
    ['two', new URL(second.origin).host, callback, undefined, undefined],
    ['one', a, callback, undefined, undefined],
  ])
})

test('insecure HTTP, down links, same-id replacement, cancellation, expiry and shutdown fail closed', async t => {
  const { proxy, post, begin, relay } = await fixture(t, 120)
  let hits = 0
  const url = await serve(t, (_, res) => { hits++; res.end() })
  const name = 'dsh:box'
  const id = 'dsh-box'
  const options = { transport: 'ssh', sourceFingerprint: proof } as const
  proxy.registerTransport(name, url, undefined, { transport: 'http', sourceFingerprint: proof })
  assert.equal((await post(id)).status, 426)
  proxy.registerTransport(name, url, undefined, options)
  proxy.setTransportHealth(name, 'down')
  assert.equal((await post(id)).status, 409)
  proxy.setTransportHealth(name, 'healthy')
  const cancelled = await begin(id)
  assert.equal((await post(id, cancelled.nonce)).status, 204)
  await assert.rejects(fetch(cancelled.origin + callback))
  for (const revoke of [
    () => proxy.registerTransport(name, url, undefined, options),
    () => delay(160),
    () => relay.closeAll(),
    () => proxy.unregisterTransport(name),
  ]) {
    const lease = await begin(id)
    await revoke()
    await assert.rejects(fetch(lease.origin + callback))
  }
  assert.equal(hits, 0)
})

test('ownership verification probes only the bound callback origin and never closes the listener', async t => {
  const { proxy, post, begin } = await fixture(t)
  let boundHost = ''
  const seen: unknown[] = []
  const host = await serve(t, (req, res) => {
    seen.push([req.method, req.url, req.headers.host])
    if (req.url?.startsWith('/oauth/callback') && req.headers.host === boundHost) {
      if (req.url.includes('code=chamber-ownership-probe')) return void res.writeHead(400).end()
      return void res.writeHead(302, success).end()
    }
    res.writeHead(404).end()
  })
  const mismatched = await serve(t, (_req, res) => {
    res.writeHead(404).end()
  })
  proxy.registerTransport('dsh:probe', host, undefined, { transport: 'ssh', sourceFingerprint: proof })
  proxy.registerTransport('dsh:other', mismatched, undefined, { transport: 'ssh', sourceFingerprint: proof })
  const lease = await begin('dsh-probe')
  boundHost = new URL(lease.origin).host
  const verified = await post('dsh-probe', 'verify:' + lease.nonce)
  assert.equal(verified.status, 200)
  assert.deepEqual(await verified.json(), { owned: true })
  assert.deepEqual(seen, [['GET', '/oauth/callback?code=chamber-ownership-probe&state=chamber-ownership-probe', boundHost]])
  assert.equal((await post('dsh-probe', 'verify:wrong')).status, 409)
  const callbackRes = await fetch(lease.origin + callback)
  assert.equal(callbackRes.status, 200)
  assert.equal((await post('dsh-probe', 'verify:' + lease.nonce)).status, 409)

  const other = await begin('dsh-other')
  const falseVerify = await post('dsh-other', 'verify:' + other.nonce)
  assert.equal(falseVerify.status, 200)
  assert.deepEqual(await falseVerify.json(), { owned: false })
  // The listener survives a negative probe so its owner can release or reuse it.
  assert.equal((await post('dsh-other', other.nonce)).status, 204)
})

test('authenticated SSH gateway probe, authority, private POST body, session renewal and old gateway refusal', async t => {
  const { proxy, post, begin } = await fixture(t)
  const seen: unknown[] = []
  let enabled = false
  const url = await serve(t, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    seen.push([req.method, req.url, req.headers.host, req.headers['x-chamber-callback-port'], req.headers.cookie, body])
    if (req.method === 'HEAD') return void res.writeHead(204, enabled ? { 'x-chamber-remote-login': '1' } : {}).end()
    if (body.includes('chamber-ownership-probe')) return void res.writeHead(400).end()
    res.writeHead(302, { location: 'https://untrusted.example/' }).end()
  })
  const options = { transport: 'ssh', sourceFingerprint: proof, authority: '127.0.0.1:3000' } as const
  const name = 'gateway:box'
  const headers = { authorization: GATEWAY_AUTHORIZATION, cookie: 'dsh_gateway_session=old' }
  proxy.registerTransport(name, url, undefined, options)
  assert.equal((await post('gateway-box')).status, 403)
  proxy.registerTransport(name, url, headers, options)
  assert.equal((await post('gateway-box')).status, 501)
  enabled = true
  const lease = await begin('gateway-box')
  const { origin } = lease
  const verified = await post('gateway-box', 'verify:' + lease.nonce)
  assert.equal(verified.status, 200)
  assert.deepEqual(await verified.json(), { owned: true })
  const renewed = { ...headers, cookie: 'dsh_gateway_session=renewed' }
  proxy.registerTransport(name, url, renewed, { ...options, renewGatewaySession: true })
  const response = await fetch(origin + callback)
  assert.equal(response.status, 502)
  assert.equal(response.headers.get('location'), null)
  assert.deepEqual(seen, [
    ['HEAD', '/chamber/oauth/callback', options.authority, undefined, headers.cookie, ''],
    ['HEAD', '/chamber/oauth/callback', options.authority, undefined, headers.cookie, ''],
    ['POST', '/chamber/oauth/callback', options.authority, new URL(origin).port, headers.cookie, 'code=chamber-ownership-probe&state=chamber-ownership-probe'],
    ['POST', '/chamber/oauth/callback', options.authority, new URL(origin).port, renewed.cookie, callback.split('?')[1]],
  ])
})

test('packaged Swift localhost and Windows IPv4 must each present their exact page Origin', async t => {
  const { origin, proxy } = await fixture(t)
  proxy.registerTransport('dsh:lab', origin, undefined, { transport: 'ssh', sourceFingerprint: proof })
  const port = new URL(origin).port
  const post = (host: string, from: string) => new Promise<number | undefined>((resolve, reject) => {
    request(origin + REMOTE_LOGIN_PATH, { method: 'POST', headers: {
      host, origin: from, 'x-chamber-instance': 'dsh-lab', 'x-chamber-source': proof, 'x-chamber-login': 'begin',
    } }, res => {
      res.resume()
      resolve(res.statusCode)
    }).on('error', reject).end()
  })
  assert.equal(await post('localhost:' + port, origin), 403)
  const other = 'localhost:' + (Number(port) === 17501 ? 17502 : 17501)
  assert.equal(await post(other, 'http://' + other), 403)
  assert.equal(await post('untrusted:' + port, 'http://untrusted:' + port), 403)
  assert.equal(await post('localhost:' + port, 'http://localhost:' + port), 200)
})

test('the SSH Unix socket carries the callback even when the nominal TCP destination is unreachable',
  { skip: process.platform === 'win32' }, async t => {
    const { proxy, begin } = await fixture(t)
    const dir = mkdtempSync(join(tmpdir(), 'oauth-uds-'))
    const socketPath = join(dir, 'remote.sock')
    const server = createServer((req, res) => {
      assert.equal(req.url, callback)
      res.writeHead(302, success).end()
    })
    server.listen(socketPath)
    await once(server, 'listening')
    t.after(async () => {
      server.close()
      await once(server, 'close')
      rmSync(dir, { recursive: true, force: true })
    })
    proxy.registerTransport('dsh:uds', 'http://127.0.0.1:1', undefined, { transport: 'ssh', socketPath, sourceFingerprint: proof })
    const lease = await begin('dsh-uds')
    assert.equal((await fetch(lease.origin + callback)).status, 200)
  })
