/**
 * WS upgrade forwarding (part 3 of the test/proxy split): stream-path
 * recognition, upstream-leg TCP keepalive arming, explicit upgrade
 * rejections, splice teardown on either leg, diagnostics counters,
 * registerTransport validation and handshake header filtering.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { DEFAULT_DSH_START_PORT } from '../../src/spawn-dsh.ts'
import { encodeCloseFrame } from '../../src/ws-frames.ts'
import { pongFrame } from '../support/utils.ts'
import {
  fakeHttpRequest,
  fakeRequest,
  fakeResponse,
  fakeSocket,
  makeProxy,
  proxyFor,
} from '../support/proxy-fakes.ts'

// ---------------------------------------------------------------------------
// WS upgrade: stream-path recognition + forward shape
// ---------------------------------------------------------------------------

test('upgrade: only the remote.mux stream path forwards; other WS paths answer 404', async () => {
  const { proxy, upstream } = makeProxy()
  const muxSocket = fakeSocket()
  await proxy.handleUpgrade(
    fakeRequest('/api/i/local/api/remote.mux', 'GET', { upgrade: 'websocket', 'sec-websocket-key': 'k' }),
    muxSocket,
    Buffer.alloc(0),
  )
  assert.equal(upstream.calls.length, 1)
  const call = upstream.calls[0]
  // The upstream target stays http(s): node's http.request performs the
  // upgrade handshake itself and rejects ws: URLs (real-runtime regression:
  // ERR_INVALID_PROTOCOL on every forwarded WS upgrade).
  assert.equal(call.url.protocol, 'http:')
  assert.equal(call.url.pathname, '/api/remote.mux')
  assert.equal((call.options.headers as Record<string, string>).upgrade, 'websocket')
  assert.equal((call.options.headers as Record<string, string>).host, `127.0.0.1:${DEFAULT_DSH_START_PORT}`)

  proxy.registerTransport('ssh:rem', 'http://127.0.0.1:22003')
  const hostSocket = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/ssh-rem/api/remote.mux', 'GET'), hostSocket, Buffer.alloc(0))
  assert.equal(upstream.calls.length, 2)
  assert.equal(upstream.calls[1].url.pathname, '/api/remote.mux')

  // Paths outside WS_STREAM_PATHS are "other" paths: the proxy gate answers
  // 404 instead of forwarding a doomed upgrade.
  const other = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/events.mux', 'GET'), other, Buffer.alloc(0))
  assert.match(other.written, /404/)
  assert.ok(other.closed)
  assert.equal(upstream.calls.length, 2)
})

// ---------------------------------------------------------------------------
// upstream-leg TCP keepalive (direct-http liveness)
// ---------------------------------------------------------------------------

/** An upgrade factory exposing every spliced upstream socket with its
 * TCP-keepalive configuration (net.Socket.setKeepAlive recording). */
function keepAliveUpgradeFactory() {
  const upstreamSockets: any[] = []
  const fn: any = () => {
    const req = new EventEmitter() as any
    req.write = () => true
    req.end = () => {
      const upstreamRes = new EventEmitter() as any
      upstreamRes.statusCode = 101
      upstreamRes.headers = { upgrade: 'websocket', connection: 'Upgrade' }
      const upstreamSocket = new EventEmitter() as any
      upstreamSocket.write = () => true
      upstreamSocket.destroy = () => { upstreamSocket.destroyed = true }
      upstreamSocket.pipe = (target: unknown) => target
      upstreamSocket.keepAliveCalls = []
      upstreamSocket.setKeepAlive = (enable: boolean, delay?: number) => {
        upstreamSocket.keepAliveCalls.push({ enable, delay })
      }
      upstreamSockets.push(upstreamSocket)
      req.emit('upgrade', upstreamRes, upstreamSocket, Buffer.alloc(0))
    }
    return req
  }
  return { fn, upstreamSockets }
}

test('S2: a gateway-<id> WS upgrade arms TCP keepalive on the upstream leg before the splice', async () => {
  // gateway-<id> is the desktop's http(s) direct shape: no ssh keepalive
  // covers its upstream leg, so the proxy arms OS-level TCP keepalive so a
  // half-open connection eventually surfaces (or stays NAT-alive) instead of
  // freezing the splice silently.
  const factory = keepAliveUpgradeFactory()
  const proxy = proxyFor(factory.fn, { getLocalDshPort: () => 17510 })
  proxy.registerTransport('gateway:gw-s2', 'http://192.0.2.10:30801', undefined, { transport: 'http' })
  const down = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/gateway-gw-s2/api/remote.mux', 'GET'), down, Buffer.alloc(0))
  assert.equal(proxy.getDiagnostics().activeStreams, 1)
  assert.equal(factory.upstreamSockets.length, 1)
  assert.deepEqual(factory.upstreamSockets[0].keepAliveCalls, [{ enable: true, delay: 30_000 }])
})

test('S2: a dsh-<id> direct-http (non-loopback) WS upgrade also arms TCP keepalive', async () => {
  // The discriminator is the RESOLVED upstream host, not the
  // source-id kind — a dsh-kind target with the http transport (registered at
  // a non-loopback base URL) has the same no-ssh-keepalive freeze class as a
  // gateway-kind direct target and must arm keepalive too.
  const factory = keepAliveUpgradeFactory()
  const proxy = proxyFor(factory.fn, { getLocalDshPort: () => 17510 })
  proxy.registerTransport('dsh:direct-http', 'http://192.0.2.20:30800', undefined, { transport: 'http' })
  const down = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/dsh-direct-http/api/remote.mux', 'GET'), down, Buffer.alloc(0))
  assert.equal(proxy.getDiagnostics().activeStreams, 1)
  assert.equal(factory.upstreamSockets.length, 1)
  assert.deepEqual(factory.upstreamSockets[0].keepAliveCalls, [{ enable: true, delay: 30_000 }])
})

test('S2: local / dsh-<id> / ssh-<id> WS upgrades leave the upstream leg keepalive-free', async () => {
  // ssh tunnels are covered by ssh keepalive and loopback (local) legs
  // cannot die half-open — those splices keep the documented no-heartbeat
  // design (proxy-forward.ts WS_PING_* note); the keepalive must only be
  // armed when tcpKeepAliveMs is configured.
  const factory = keepAliveUpgradeFactory()
  const proxy = proxyFor(factory.fn)
  proxy.registerTransport('dsh:rem', 'http://127.0.0.1:22011')
  proxy.registerTransport('ssh:legacy', 'http://127.0.0.1:22012')
  const localSocket = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux', 'GET'), localSocket, Buffer.alloc(0))
  const dshSocket = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/dsh-rem/api/remote.mux', 'GET'), dshSocket, Buffer.alloc(0))
  const sshSocket = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/ssh-legacy/api/remote.mux', 'GET'), sshSocket, Buffer.alloc(0))
  assert.equal(proxy.getDiagnostics().activeStreams, 3)
  assert.equal(factory.upstreamSockets.length, 3)
  for (const upstreamSocket of factory.upstreamSockets) {
    assert.deepEqual(upstreamSocket.keepAliveCalls, [], 'local/dsh/ssh legs must not arm TCP keepalive')
  }
})

test('upgrade: a 503 instance resolution rejects the socket explicitly', async () => {
  const { proxy, upstream } = makeProxy({ state: 'stopped', port: null })
  const socket = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux', 'GET'), socket, Buffer.alloc(0))
  assert.match(socket.written, /503 Service Unavailable/)
  assert.match(socket.written, /instance_unavailable/)
  assert.ok(socket.closed)
  assert.equal(upstream.calls.length, 0)
})

test('upgrade: local degraded still forwards (design 02 §3.5)', async () => {
  const upstream = fakeHttpRequest(() => ({ upgrade: { status: 101, headers: {} } }))
  const proxy = proxyFor(upstream.fn, { getLocalState: () => 'degraded', getLocalDshPort: () => 17510 })
  const socket = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux', 'GET'), socket, Buffer.alloc(0))
  assert.equal(upstream.calls.length, 1, 'degraded must reach the upstream upgrade')
  assert.match(socket.written, /101/, 'the degraded upgrade must be accepted, not 503')
})

test('upgrade: a non-101 upstream reply rejects explicitly (no unhandled stream)', async () => {
  // The instance answers the WS upgrade with a plain HTTP response (unknown
  // path / connection plugin not mounted): the proxy must drain-and-destroy
  // the reply and reject the client — never leave an unlistened stream whose
  // late RST would become an uncaught ECONNRESET.
  const upstream = fakeHttpRequest(() => ({
    response: { status: 404, headers: { 'content-type': 'application/json' }, body: '{"error":"nope"}' },
  }))
  const proxy = proxyFor(upstream.fn)
  const socket = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux', 'GET'), socket, Buffer.alloc(0))
  assert.match(socket.written, /502 Bad Gateway/)
  assert.match(socket.written, /upstream_failed/)
  assert.ok(socket.closed)
})

test('upgrade: an upstream connect failure rejects 502 upstream_failed (matches the HTTP path)', async () => {
  // Design 04 §4.2: upstream connect refusal → 502 upstream_failed — the WS
  // leg must not answer 503 instance_unavailable (reserved for "no tunnel /
  // not ready"), which would mislead operators into debugging the wrong layer.
  const upstream = fakeHttpRequest(() => ({ error: new Error('ECONNREFUSED 127.0.0.1:17510') }))
  const proxy = proxyFor(upstream.fn, { getLocalDshPort: () => 17510 })
  const socket = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux', 'GET'), socket, Buffer.alloc(0))
  assert.match(socket.written, /502 Bad Gateway/)
  assert.match(socket.written, /upstream_failed/)
  assert.ok(socket.closed)
})

// ---------------------------------------------------------------------------
// Splice teardown: peer-FIN write errors must be consumed, never uncaught
// ---------------------------------------------------------------------------

/** A captured-upgrade http.request factory: exposes the spliced upstream
 * socket so tests can drive its error/close events. */
function fakeUpgradeRequest(upstreamHead: Buffer = Buffer.alloc(0)) {
  let captured: EventEmitter | null = null
  const fn: any = () => {
    const req = new EventEmitter() as any
    req.write = () => true
    req.end = () => {
      const upstreamRes = new EventEmitter() as any
      upstreamRes.statusCode = 101
      upstreamRes.headers = { upgrade: 'websocket', connection: 'Upgrade' }
      const upstreamSocket = new EventEmitter() as any
      upstreamSocket.write = () => true
      upstreamSocket.pipe = (target: unknown) => target
      upstreamSocket.destroy = () => { upstreamSocket.destroyed = true }
      captured = upstreamSocket
      req.emit('upgrade', upstreamRes, upstreamSocket, upstreamHead)
    }
    return req
  }
  return { fn, get upstreamSocket() { return captured } }
}

test('upgrade splice: a heartbeat never splits the 101 head, extended header or payload of a slow frame', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  // A fragmented message starts in the 101 packet. The continuation and
  // another partial frame later share one chunk. TCP segmentation is arbitrary.
  const first = Buffer.alloc(10 + 65_537, 0x41)
  first[0] = 0x01
  first[1] = 127
  first.writeBigUInt64BE(65_537n, 2)
  const factory = fakeUpgradeRequest(first.subarray(0, 1))
  const proxy = proxyFor(factory.fn, { wsPingIntervalMs: 30_000 })
  const down = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux'), down, Buffer.alloc(0))
  const up = factory.upstreamSocket
  assert.ok(up !== null)
  up.on('data', chunk => down.write(chunk)) // stand in for the fake socket's no-op pipe
  const tick = () => t.mock.timers.tick(30_000)
  const wire = () => Buffer.concat(down.writtenBuffers.slice(1)) // strip only the HTTP 101
  assert.deepEqual(wire(), first.subarray(0, 1))
  for (const chunk of [first.subarray(1, 7), first.subarray(7, 120)]) {
    up.emit('data', chunk)
    tick()
    assert.equal(down.closed, false)
  }
  up.emit('data', first.subarray(120))
  assert.deepEqual(wire(), first)
  tick()
  const ping = down.writtenBuffers.at(-1)!
  assert.equal(ping[0], 0x89, 'between fragments a control frame is legal')
  ;(down as unknown as EventEmitter).emit('data', pongFrame(ping.subarray(2), true))
  const tail = Buffer.from([0x80, 1, 0x42, 0x81, 2, 0x43, 0x44])
  up.emit('data', tail.subarray(0, -1))
  tick()
  tick()
  assert.equal(down.closed, false, 'no missing pong can be charged while a ping was deferred')
  up.emit('data', tail.subarray(-1))
  assert.deepEqual(wire(), Buffer.concat([first, ping, tail]))
  tick()
  assert.equal(down.writtenBuffers.at(-1)![0], 0x89, 'resume at the next safe tick')
  tick()
  assert.equal(down.closed, true, 'a real lost pong must still tear down the splice')
})

test('upgrade splice: a masked frame split in the client head does not hide subsequent pongs', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const proxy = proxyFor(fakeUpgradeRequest().fn, { wsPingIntervalMs: 30_000 })
  const down = fakeSocket()
  const frame = Buffer.from([0x81, 0x81, 1, 2, 3, 4, 0x41 ^ 1])
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux'), down, frame.subarray(0, 6))
  const pong = pongFrame(down.writtenBuffers.at(-1)!.subarray(2), true)
  ;(down as unknown as EventEmitter).emit('data', Buffer.concat([frame.subarray(6), pong]))
  t.mock.timers.tick(30_000)
  assert.equal(down.closed, false)
  proxy.closeAllStreams()
})

test('upgrade: downstream FIN cancels the timer and discards a late 101 even if upstream ignores abort', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const request = Object.assign(new EventEmitter(), { end() {} })
  const proxy = proxyFor((() => request) as any, { upstreamTimeoutMs: 1_000 })
  const down = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux'), down, Buffer.alloc(0))
  ;(down as unknown as EventEmitter).emit('end')
  assert.equal(proxy.getDiagnostics().pendingUpgrades, 0)
  assert.equal(down.closed, true)
  t.mock.timers.tick(2_000)
  const late = fakeSocket()
  request.emit('upgrade', { statusCode: 101, headers: {} }, late, Buffer.alloc(0))
  assert.equal(late.closed, true)
  assert.equal(down.written, '')
  assert.equal(proxy.getDiagnostics().activeStreams, 0)
  assert.equal(proxy.getDiagnostics().failures, 0)
})

test('upgrade splice: an error on the upstream end tears both down exactly once', async () => {
  const factory = fakeUpgradeRequest()
  const proxy = proxyFor(factory.fn)
  const down = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux', 'GET'), down, Buffer.alloc(0))
  const up = factory.upstreamSocket
  assert.ok(up !== null)
  assert.equal(proxy.getDiagnostics().activeStreams, 1)
  // The peer FIN'd this socket (app exit): writeAfterFIN destroys with an
  // EPIPE "ended by the other party" 'error' — must be consumed and tear
  // down both ends, never surface as an uncaught exception.
  up.emit('error', new Error('This socket has been ended by the other party'))
  assert.equal(proxy.getDiagnostics().activeStreams, 0)
  assert.ok(down.closed)
  assert.ok((up as any).destroyed)
  // The destroy triggers 'close' on both ends: teardown stays single.
  up.emit('close')
  ;(down as unknown as EventEmitter).emit('close')
  assert.equal(proxy.getDiagnostics().activeStreams, 0)
})

test('upgrade splice: an error on the downstream end tears both down exactly once', async () => {
  const factory = fakeUpgradeRequest()
  const proxy = proxyFor(factory.fn)
  const down = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux', 'GET'), down, Buffer.alloc(0))
  const up = factory.upstreamSocket
  assert.ok(up !== null)
  assert.equal(proxy.getDiagnostics().activeStreams, 1)
  ;(down as unknown as EventEmitter).emit('error', new Error('EPIPE'))
  assert.equal(proxy.getDiagnostics().activeStreams, 0)
  assert.ok((up as any).destroyed)
  assert.ok(down.closed)
  up.emit('close')
  ;(down as unknown as EventEmitter).emit('close')
  assert.equal(proxy.getDiagnostics().activeStreams, 0)
})

test('http stream: a client response error aborts the upstream, never uncaught', async () => {
  const captured = { signal: null as AbortSignal | null }
  const fn: any = (_url: URL, options: { signal: AbortSignal }) => {
    captured.signal = options.signal
    const request = new EventEmitter() as any
    request.write = () => true
    request.end = () => {
      request.emit('finish')
      const upstreamResponse = new EventEmitter() as any
      upstreamResponse.statusCode = 200
      upstreamResponse.headers = { 'content-type': 'text/event-stream' }
      upstreamResponse.destroy = () => upstreamResponse.emit('close')
      upstreamResponse.pause = () => {}
      upstreamResponse.resume = () => {}
      request.emit('response', upstreamResponse)
      upstreamResponse.emit('data', Buffer.from('data: live\n\n'))
    }
    return request
  }
  const proxy = proxyFor(fn, { getLocalDshPort: () => 17510 })
  const res = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/session/list', 'GET'), res)
  assert.equal(captured.signal?.aborted, false)
  // The client connection died mid-stream (app exit): res.write becomes
  // writeAfterFIN — the 'error' must be consumed and abort the upstream.
  ;(res as unknown as EventEmitter).emit('error', new Error('This socket has been ended by the other party'))
  assert.equal(captured.signal?.aborted, true)
})

test('diagnostics: plain counters, no sensitive data', async () => {
  const { proxy } = makeProxy()
  proxy.registerTransport('ssh:srv2', 'http://127.0.0.1:22002')
  const res = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/session/list', 'GET'), res)
  const diag = proxy.getDiagnostics()
  assert.equal(diag.requests, 1)
  assert.equal(diag.failures, 0)
  assert.equal(diag.activeStreams, 0)
  assert.equal(diag.transports, 1)
  assert.equal(JSON.stringify(diag).includes('22002'), false)
})

test('registerTransport validates connectionId/baseUrl fail-loud', () => {
  const { proxy } = makeProxy()
  assert.throws(() => proxy.registerTransport('', 'http://127.0.0.1:1'), TypeError)
  assert.throws(() => proxy.registerTransport('ssh:x', 'not-a-url'), TypeError)
  assert.throws(() => proxy.registerTransport('ssh:x', 'file:///etc/passwd'), TypeError)
  assert.throws(() => proxy.registerTransport('ssh:x', 'https://127.0.0.1:8080'), /HTTP loopback origin/)
  assert.throws(() => proxy.registerTransport('ssh:x', 'http://example.com:8080'), /loopback/)
  assert.throws(() => proxy.registerTransport('ssh:x', 'http://127.0.0.1:8080/path'), /loopback/)
  assert.throws(() => proxy.registerTransport('dsh:x', 'http://127.0.0.1:8080', undefined, { transport: 'ftp' as 'http' }), /transport/)
  // dsh:<id> is the canonical dsh-kind connectionId; ssh:<id> is its legacy
  // alias; both are accepted, everything else fails.
  assert.throws(() => proxy.registerTransport('weird:x', 'http://127.0.0.1:1'), /connectionId/)
  proxy.registerTransport('dsh:ok', 'http://127.0.0.1:22001')
  proxy.registerTransport('ssh:ok', 'http://127.0.0.1:22002')
  proxy.registerTransport('gateway:ok', 'http://gw.example.com:8080')
  proxy.registerTransport('dsh:http-direct', 'https://dsh.example.com:8443', undefined, { transport: 'http' })
  // dsh targets (incl. the legacy ssh spelling) never accept headers.
  assert.throws(() => proxy.registerTransport('dsh:x', 'http://127.0.0.1:1', { authorization: 'Bearer s' }), /cannot inject/)
  assert.throws(() => proxy.registerTransport('ssh:x', 'http://127.0.0.1:1', { cookie: 'dsh_gateway_session=a' }), /cannot inject/)
})

test('registerTransport validates the SPKI pin: gateway+https only, 64-hex format (S23)', () => {
  const { proxy } = makeProxy()
  const PIN = 'a'.repeat(64)
  // gateway + https + valid pin → accepted.
  proxy.registerTransport('gateway:pinned', 'https://gw.example.com', undefined, { tls: { spkiPin: PIN } })
  // Format gate: ^[0-9a-fA-F]{64}$.
  assert.throws(() => proxy.registerTransport('gateway:x', 'https://gw.example.com', undefined, { tls: { spkiPin: 'xyz' } }), /spkiPin/)
  assert.throws(() => proxy.registerTransport('gateway:x', 'https://gw.example.com', undefined, { tls: { spkiPin: 'a'.repeat(63) } }), /spkiPin/)
  assert.throws(() => proxy.registerTransport('gateway:x', 'https://gw.example.com', undefined, { tls: { spkiPin: 'g'.repeat(64) } }), /spkiPin/)
  assert.throws(() => proxy.registerTransport('gateway:x', 'https://gw.example.com', undefined, { tls: { spkiPin: 'abc' } }), /spkiPin/)
  // http + pin → refused: TLS 保护不存在时 pin 无意义（S23）.
  assert.throws(() => proxy.registerTransport('gateway:x', 'http://gw.internal:8080', undefined, { tls: { spkiPin: PIN } }), /https gateway origin/)
  // dsh/ssh targets never carry a pin (no TLS trust decision to pin).
  assert.throws(() => proxy.registerTransport('dsh:x', 'http://127.0.0.1:1', undefined, { tls: { spkiPin: PIN } }), /cannot use an SPKI/)
  assert.throws(() => proxy.registerTransport('ssh:x', 'http://127.0.0.1:1', undefined, { tls: { spkiPin: PIN } }), /cannot use an SPKI/)
  // An empty opts bag is a no-op.
  proxy.registerTransport('gateway:noopts', 'https://gw.example.com', undefined, {})
  proxy.registerTransport('gateway:noopts2', 'https://gw.example.com', undefined, { tls: {} })
})

test('upgrade response forwards only WebSocket handshake headers', async () => {
  const upstream = fakeHttpRequest(() => ({
    upgrade: {
      status: 101,
      headers: {
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-accept': 'accepted',
        'set-cookie': 'secret=remote',
        'x-upstream-secret': 'nope',
      },
    },
  }))
  const proxy = proxyFor(upstream.fn)
  const socket = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux', 'GET'), socket, Buffer.alloc(0))
  assert.match(socket.written, /sec-websocket-accept: accepted/i)
  assert.doesNotMatch(socket.written, /set-cookie|x-upstream-secret/i)
})


test('upgrade splice: close codes from both legs land in diagnostics', async () => {
  const factory = fakeUpgradeRequest()
  const proxy = proxyFor(factory.fn)
  const down = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux', 'GET'), down, Buffer.alloc(0))
  const up = factory.upstreamSocket
  assert.ok(up !== null)
  // Host→proxy close is unmasked; browser→proxy close is masked.
  up.emit('data', encodeCloseFrame(4002, 'malformed'))
  const maskedPayload = Buffer.from([0x03 ^ 1, 0xe8 ^ 2])
  ;(down as unknown as EventEmitter).emit('data', Buffer.from([0x88, 0x82, 1, 2, 3, 4, ...maskedPayload]))
  up.emit('close')
  const diagnostics = proxy.getDiagnostics()
  assert.equal(diagnostics.wsCloseCodes['up:4002'], 1)
  assert.equal(diagnostics.wsCloseCodes['down:1000'], 1)
})


test('upgrade: an upstream 401 completes a local handshake and closes 4401', async () => {
  const fn: any = () => {
    const req = new EventEmitter() as any
    req.write = () => true
    req.end = () => {
      const upstreamRes = new EventEmitter() as any
      upstreamRes.statusCode = 401
      upstreamRes.headers = {}
      upstreamRes.destroy = () => {}
      req.emit('response', upstreamRes)
    }
    return req
  }
  const proxy = proxyFor(fn)
  const down = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux', 'GET', {
    upgrade: 'websocket',
    'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
  }), down, Buffer.alloc(0))
  assert.match(down.written, /HTTP\/1\.1 101/)
  assert.match(down.written, /Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/)
  const close = down.writtenBuffers.find(buffer => buffer.length >= 4 && buffer[0] === 0x88)
  assert.ok(close !== undefined, 'a close frame must follow the 101')
  assert.equal(close.readUInt16BE(2), 4401)
  assert.equal(down.closed, true)
})


test('upgrade: the browser Origin is rewritten to the upstream authority', async () => {
  const upstream = fakeHttpRequest(() => ({ upgrade: { status: 101, headers: {} } }))
  const proxy = proxyFor(upstream.fn)
  const down = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux', 'GET', {
    origin: 'https://evil.example',
  }), down, Buffer.alloc(0))
  const originHeaders = upstream.calls[0].options.headers as Record<string, string | undefined>
  assert.equal(
    originHeaders.origin,
    'http://127.0.0.1:' + String(DEFAULT_DSH_START_PORT),
  )

  const noOrigin = fakeHttpRequest(() => ({ upgrade: { status: 101, headers: {} } }))
  const proxy2 = proxyFor(noOrigin.fn)
  await proxy2.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux', 'GET'), fakeSocket(), Buffer.alloc(0))
  const noOriginHeaders = noOrigin.calls[0].options.headers as Record<string, string | undefined>
  assert.equal(noOriginHeaders.origin, undefined, 'no Origin must not be invented')
})


test('a throwing socket inside the upgrade listener tears down instead of crashing (M4)', async () => {
  const fn: any = () => {
    const req = new EventEmitter() as any
    req.write = () => true
    req.end = () => {
      req.emit('finish')
      setImmediate(() => {
        const upstreamRes = new EventEmitter() as any
        upstreamRes.statusCode = 101
        upstreamRes.headers = {}
        const upstreamSocket = new EventEmitter() as any
        upstreamSocket.write = () => true
        upstreamSocket.pipe = (target: unknown) => target
        upstreamSocket.destroy = () => {}
        req.emit('upgrade', upstreamRes, upstreamSocket, Buffer.alloc(0))
      })
    }
    return req
  }
  const warnings: string[] = []
  const proxy = proxyFor(fn, {
    logger: { log: () => {}, warn: (message: string) => { warnings.push(message) }, error: () => {} },
  })
  const down = fakeSocket()
  let writes = 0
  const throwing = Object.assign(down, {
    write: () => {
      writes += 1
      throw new Error('simulated downstream write failure')
    },
  })
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux', 'GET'), throwing, Buffer.alloc(0))
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.ok(writes > 0, 'the listener reached the write that throws')
  assert.ok(warnings.some(message => /upgrade splice setup failed/u.test(message)), 'the catch path ran (not just a close event)')
  assert.equal(proxy.getDiagnostics().activeStreams, 0, 'the catch released the live stream')
})


test('a client RST during the upgrade handshake is absorbed (R4 A-M4)', async () => {
  const fn: any = () => {
    const req = new EventEmitter() as any
    req.write = () => true
    req.end = () => {
      setTimeout(() => {
        const upstreamRes = new EventEmitter() as any
        upstreamRes.statusCode = 401
        upstreamRes.headers = {}
        upstreamRes.destroy = () => {}
        req.emit('response', upstreamRes)
      }, 20)
    }
    return req
  }
  const proxy = proxyFor(fn)
  const down = fakeSocket()
  const pending = proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux', 'GET', {
    upgrade: 'websocket',
    'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
  }), down, Buffer.alloc(0))
  ;(down as unknown as EventEmitter).emit('error', new Error('ECONNRESET'))
  await pending
  await new Promise(resolve => setTimeout(resolve, 40))
  // Reaching here proves the emit did not surface as an uncaughtException.
})


test('a close frame in the client upgrade head is scanned (R5 A-head)', async () => {
  const factory = fakeUpgradeRequest()
  const proxy = proxyFor(factory.fn)
  const down = fakeSocket()
  const close = Buffer.alloc(2)
  close.writeUInt16BE(4003, 0)
  const masked = Buffer.from([0x88, 0x82, 1, 2, 3, 4, close[0] ^ 1, close[1] ^ 2])
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux', 'GET'), down, masked)
  const up = factory.upstreamSocket
  assert.ok(up !== null)
  up.emit('close')
  assert.equal(proxy.getDiagnostics().wsCloseCodes['down:4003'], 1)
})

test('a close frame in the upstream upgrade head is scanned (R5 A-head)', async () => {
  const factory = fakeUpgradeRequest(encodeCloseFrame(4002, 'upstream-bye'))
  const proxy = proxyFor(factory.fn)
  const down = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux', 'GET'), down, Buffer.alloc(0))
  const up = factory.upstreamSocket
  assert.ok(up !== null)
  up.emit('close')
  assert.equal(proxy.getDiagnostics().wsCloseCodes['up:4002'], 1)
})


test('replacement fences pending and live mux sockets before the OS reports close, independently per owner', async () => {
  const requests: EventEmitter[] = []
  const signals: AbortSignal[] = []
  const factory: any = (_url: URL, options: { signal: AbortSignal }) => {
    const request = Object.assign(new EventEmitter(), { end() {} })
    requests.push(request)
    signals.push(options.signal)
    return request
  }
  const proxy = proxyFor(factory)
  const open = async (id: string) => {
    proxy.registerTransport('dsh:' + id, 'http://127.0.0.1:33001')
    const down = fakeSocket()
    down.destroy = () => { down.closed = true } // TCP close will be delivered on a later turn.
    await proxy.handleUpgrade(fakeRequest('/api/i/dsh-' + id + '/api/remote.mux'), down, Buffer.alloc(0))
    return down
  }
  const first = await open('first')
  const second = await open('second')
  try {
    proxy.registerTransport('dsh:first', 'http://127.0.0.1:33002')
    const late = fakeSocket()
    requests[0]!.emit('upgrade', { statusCode: 101, headers: {} }, late, Buffer.alloc(0))
    assert.equal(first.written, '')
    assert.equal(late.closed, true)
    assert.equal(signals[0]!.aborted, true)
    assert.equal(signals[1]!.aborted, false)
    assert.equal(proxy.getDiagnostics().pendingUpgrades, 1)
    const live = fakeSocket()
    live.destroy = () => { live.closed = true }
    requests[1]!.emit('upgrade', { statusCode: 101, headers: {} }, live, Buffer.alloc(0))
    assert.equal(proxy.getDiagnostics().activeStreams, 1)
    proxy.unregisterTransport('dsh:second')
    assert.equal(proxy.getDiagnostics().activeStreams, 0)
    assert.equal(second.closed && live.closed, true)
    assert.equal(proxy.getDiagnostics().failures, 0)
  } finally {
    ;(first as unknown as EventEmitter).emit('close')
    ;(second as unknown as EventEmitter).emit('close')
    proxy.closeAllStreams()
  }
})
