/**
 * Liveness and timeout behavior (part 4 of the test/proxy split): upstream
 * and idle timeouts, request-body/concurrency budgets, the long-RPC exemption
 * window, WS handshake timeouts and the WS heartbeat.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createInstanceProxy } from '../../src/instance-proxy.ts'
import type { ProxyRequest } from '../../src/instance-proxy.ts'
import { MAX_BUFFERED_REQUEST_BYTES, getProcessBufferedRequestBytes, matchesLongRpcPath } from '../../src/proxy-forward.ts'
import { startWsHeartbeat } from '../../src/ws-heartbeat.ts'
import { DEFAULT_DSH_START_PORT } from '../../src/spawn-dsh.ts'
import { pongFrame } from '../support/utils.ts'
import {
  fakeHttpRequest,
  fakeRequest,
  fakeResponse,
  fakeSocket,
  makeProxy,
  quietLogger,
  sleep,
  proxyFor,
} from '../support/proxy-fakes.ts'

// ---------------------------------------------------------------------------
// Upstream timeout (design 03 §3.4: silence → explicit 504, never a hang)
// ---------------------------------------------------------------------------

test('http: an upstream that never answers headers → explicit 504 upstream_timeout', async () => {
  const upstream = fakeHttpRequest(() => undefined) // hang: no response, no error
  const proxy = proxyFor(upstream.fn, { upstreamTimeoutMs: 40 })
  const res = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/session/list', 'GET'), res)
  assert.equal(res.status, null) // not answered synchronously — the timeout decides
  await sleep(80)
  assert.equal(res.status, 504)
  assert.equal(res.headers['content-type'], 'application/json')
  assert.ok(res.body.includes('upstream_timeout'))
  assert.ok(res.body.includes('timed out'))
  // The hung upstream was aborted, not left streaming into the void.
  assert.equal((upstream.calls[0].options.signal as AbortSignal).aborted, true)
})

test('http: a responding upstream stays unaffected by the timeout guard', async () => {
  const { proxy } = makeProxy()
  const res = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/session/list', 'GET'), res)
  await sleep(80)
  assert.equal(res.status, 200) // fast upstream: timeout guard cleared, no 504
})

test('http: IncomingMessage close after parsing does not abort a live upstream request', async () => {
  let pending: EventEmitter | null = null
  const captured = { signal: null as AbortSignal | null }
  const fn: any = (_url: URL, options: { signal: AbortSignal }) => {
    captured.signal = options.signal
    const request = new EventEmitter() as any
    request.write = () => true
    request.end = () => { pending = request }
    return request
  }
  const proxy = proxyFor(fn, { upstreamTimeoutMs: 200, getLocalDshPort: () => 17510 })
  const request = fakeRequest('/api/i/local/api/session/list', 'GET')
  const response = fakeResponse()
  await proxy.handleHttp(request, response)
  ;(request as unknown as EventEmitter).emit('close')
  assert.equal(captured.signal?.aborted, false)
  assert.equal(proxy.getDiagnostics().activeHttpRequests, 1)

  const upstream = pending as EventEmitter | null
  assert.ok(upstream !== null)
  const upstreamResponse = new EventEmitter() as any
  upstreamResponse.statusCode = 200
  upstreamResponse.headers = { 'content-type': 'application/json' }
  upstreamResponse.destroy = () => upstreamResponse.emit('close')
  upstreamResponse.pause = () => {}
  upstreamResponse.resume = () => {}
  upstream.emit('response', upstreamResponse)
  upstreamResponse.emit('data', Buffer.from('{"ok":true}'))
  upstreamResponse.emit('end')
  assert.equal(response.status, 200)
  assert.equal(response.body, '{"ok":true}')
  assert.equal(proxy.getDiagnostics().activeHttpRequests, 0)
})

test('http: unfinished downstream response close aborts upstream and clears timeout', async () => {
  const captured = { signal: null as AbortSignal | null }
  const fn: any = (_url: URL, options: { signal: AbortSignal }) => {
    captured.signal = options.signal
    const request = new EventEmitter() as any
    request.write = () => true
    request.end = () => {}
    return request
  }
  const proxy = proxyFor(fn, { upstreamTimeoutMs: 30, getLocalDshPort: () => 17510 })
  const response = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/session/list', 'GET'), response)
  ;(response as unknown as EventEmitter).emit('close')
  assert.equal(captured.signal?.aborted, true)
  assert.equal(proxy.getDiagnostics().activeHttpRequests, 0)
  await sleep(60)
  assert.equal(response.status, null, 'a cleared timeout must not write after the client disconnected')
})

test('http: cancellation and body timeout each retire both request and response callbacks', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const contentType of ['application/json', 'text/event-stream']) {
    for (const expired of [false, true]) {
      const origin = Object.assign(new EventEmitter(), {
        statusCode: 200, headers: { 'content-type': contentType }, destroy() {},
      })
      const fn: any = () => {
        const request = new EventEmitter()
        return Object.assign(request, { end() { request.emit('response', origin) } })
      }
      const proxy = proxyFor(fn, { upstreamTimeoutMs: 100, sseIdleTimeoutMs: 100 })
      proxy.registerTransport('dsh:hold', 'http://127.0.0.1:9')
      let probes = 0
      proxy.onUpstreamFailure(() => { probes++ })
      const res = fakeResponse()
      await proxy.handleHttp(fakeRequest('/api/i/dsh-hold/api/test'), res)
      origin.emit('data', Buffer.from('partial'))
      if (expired) t.mock.timers.tick(100)
      else res.destroy()
      // Node reports a torn response on IncomingMessage even if our own
      // cancellation caused it. A delayed data event must not restart idle.
      origin.emit('error', new Error('aborted'))
      origin.emit('data', Buffer.from('late'))
      t.mock.timers.tick(200)
      assert.equal(proxy.getDiagnostics().failures, expired ? 1 : 0)
      assert.equal(probes, expired ? 1 : 0)
      assert.equal(proxy.getDiagnostics().activeHttpRequests, 0)
      assert.equal(res.body, 'partial')
      proxy.closeAllStreams()
    }
  }
})

test('http: a response racing cancellation cannot write new headers or arm a body timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const request = Object.assign(new EventEmitter(), { end() {} })
  const proxy = proxyFor((() => request) as any, { upstreamTimeoutMs: 100 })
  const res = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/test'), res)
  res.destroy()
  let discarded = false
  const late = Object.assign(new EventEmitter(), {
    statusCode: 200, headers: {}, destroy() { discarded = true },
  })
  request.emit('response', late)
  t.mock.timers.tick(200)
  assert.equal(discarded, true)
  assert.equal(res.status, null)
  assert.equal(proxy.getDiagnostics().failures, 0)
})

test('http: concurrent request budget rejects excess work before opening another upstream', async () => {
  const upstream = fakeHttpRequest(() => undefined)
  const proxy = proxyFor(upstream.fn, { maxConcurrentHttpRequests: 1, upstreamTimeoutMs: 30 })
  const first = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/session/list', 'GET'), first)
  assert.equal(proxy.getDiagnostics().activeHttpRequests, 1)
  const second = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/session/list', 'GET'), second)
  assert.equal(second.status, 503)
  assert.match(second.body, /resource_exhausted/)
  assert.equal(upstream.calls.length, 1)
  await sleep(50)
  assert.equal(proxy.getDiagnostics().activeHttpRequests, 0)
})

test('http: a stalled client upload releases its body and request budgets with 408', async () => {
  const upstream = fakeHttpRequest(() => ({
    response: { status: 200, headers: {}, body: 'unexpected' },
  }))
  const emitter = new EventEmitter()
  let iteratorReturned = false
  const stalled = Object.assign(emitter, {
    url: '/api/i/local/api/upload',
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    [Symbol.asyncIterator]() {
      return {
        next: () => new Promise<IteratorResult<Buffer>>(() => {}),
        return: async () => {
          iteratorReturned = true
          return { done: true, value: undefined }
        },
      }
    },
  }) as unknown as ProxyRequest
  const proxy = proxyFor(upstream.fn, { clientBodyIdleTimeoutMs: 30 })
  const response = fakeResponse()
  await proxy.handleHttp(stalled, response)
  assert.equal(response.status, 408)
  assert.match(response.body, /request_timeout/)
  assert.equal(upstream.calls.length, 0)
  assert.equal(proxy.getDiagnostics().activeHttpRequests, 0)
  assert.equal(proxy.getDiagnostics().bufferedRequestBytes, 0)
  assert.equal(iteratorReturned, true)
})

test('http: request-body bytes stay reserved while upstream write is backpressured', async () => {
  let pendingRequest: EventEmitter | null = null
  let first = true
  const fn: any = () => {
    const req = new EventEmitter() as any
    req.write = () => {
      if (first) {
        first = false
        pendingRequest = req
        return false
      }
      return true
    }
    req.end = () => {
      req.emit('finish')
      const upstreamRes = new EventEmitter() as any
      upstreamRes.statusCode = 200
      upstreamRes.headers = { 'content-type': 'application/json' }
      upstreamRes.destroy = () => upstreamRes.emit('close')
      req.emit('response', upstreamRes)
      upstreamRes.emit('data', Buffer.from('{}'))
      upstreamRes.emit('end')
    }
    return req
  }
  const proxy = proxyFor(fn, { maxBufferedRequestBytes: 3, getLocalDshPort: () => 17510 })
  const response = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/upload', 'POST', { 'content-length': '3' }, 'abc'), response)
  assert.equal(response.status, null)
  assert.equal(proxy.getDiagnostics().bufferedRequestBytes, 3)
  assert.equal(getProcessBufferedRequestBytes(), 3, 'the reservation is shared process-wide, not only per proxy owner')

  const rejected = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/upload', 'POST', { 'content-length': '1' }, 'x'), rejected)
  assert.equal(rejected.status, 503)
  assert.match(rejected.body, /resource_exhausted/)

  const blocked = pendingRequest as EventEmitter | null
  assert.ok(blocked !== null)
  blocked.emit('drain')
  assert.equal(response.status, 200)
  assert.equal(proxy.getDiagnostics().bufferedRequestBytes, 0)
  assert.equal(getProcessBufferedRequestBytes(), 0)
})

test('http: a stalled upstream body flush hits the upload budget, not the header timeout', async () => {
  const observed: { signal: AbortSignal | null } = { signal: null }
  const fn: any = (_url: URL, options: { signal?: AbortSignal }) => {
    observed.signal = options.signal ?? null
    const req = new EventEmitter() as any
    // Backpressure forever: the body never drains, so the transfer cannot finish.
    req.write = () => false
    req.end = () => {}
    req.destroy = () => req.emit('close')
    if (options.signal !== undefined) {
      options.signal.addEventListener('abort', () => req.emit('error', new Error('Aborted')), { once: true })
    }
    return req
  }
  const proxy = proxyFor(fn, {
    uploadMaxBudgetMs: 40,
    uploadIdleTimeoutMs: 1_000,
    uploadMinBytesPerSec: 1,
    upstreamTimeoutMs: 5_000,
    getLocalDshPort: () => 17510,
  })
  const response = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/upload', 'POST', { 'content-length': '5' }, 'hello'), response)
  assert.equal(response.status, null)
  await sleep(90)
  assert.equal(response.status, 504)
  assert.ok(response.body.includes('upstream_timeout'))
  assert.equal((JSON.parse(response.body) as { details?: unknown }).details, undefined,
    'a body that never finished must not be reported as possibly applied')
  assert.equal(observed.signal?.aborted, true)
  assert.equal(proxy.getDiagnostics().bufferedRequestBytes, 0)
})

test('http: a body-less request never claims details.phase=after-body', async () => {
  const upstream = fakeHttpRequest(() => undefined) // hang: no response, no error
  const proxy = proxyFor(upstream.fn, { upstreamTimeoutMs: 40 })
  const res = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/session/list', 'GET'), res)
  await sleep(80)
  assert.equal(res.status, 504)
  const body = JSON.parse(res.body) as { code: string; details?: unknown }
  assert.equal(body.code, 'upstream_timeout')
  assert.equal(body.details, undefined, 'nothing can "have applied" for a GET')
})

test('http: an upstream body flush idle aborts with a plain 504 (no after-body)', async () => {
  const fn: any = (_url: URL, options: { signal?: AbortSignal }) => {
    const req = new EventEmitter() as any
    // Accept one chunk, then never drain: no progress means the idle timer owns it.
    let first = true
    req.write = () => { const accepted = first; first = false; return accepted }
    req.end = () => {}
    req.destroy = () => req.emit('close')
    if (options.signal !== undefined) {
      options.signal.addEventListener('abort', () => req.emit('error', new Error('Aborted')), { once: true })
    }
    return req
  }
  const proxy = proxyFor(fn, { uploadIdleTimeoutMs: 20, getLocalDshPort: () => 17510 })
  const res = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/upload', 'POST', { 'content-length': '200000' }, 'x'.repeat(200_000)), res)
  await sleep(80)
  assert.equal(res.status, 504)
  const body = JSON.parse(res.body) as { code: string; details?: unknown }
  assert.equal(body.code, 'upstream_timeout')
  assert.equal(body.details, undefined, 'the body never finished, so its outcome is not unknown')
})

test('http: a buffered body is fed in bounded slices so progress can reset the upload idle timer', async () => {
  let writes = 0
  const fn: any = () => {
    const req = new EventEmitter() as any
    req.write = () => { writes += 1; return true }
    req.end = () => {
      req.emit('finish')
      const upstream = new EventEmitter() as any
      upstream.statusCode = 200
      upstream.headers = { 'content-type': 'application/json' }
      upstream.destroy = () => upstream.emit('close')
      req.emit('response', upstream)
      upstream.emit('data', Buffer.from('{}'))
      upstream.emit('end')
    }
    return req
  }
  const proxy = proxyFor(fn, { getLocalDshPort: () => 17510 })
  const response = fakeResponse()
  const body = 'x'.repeat(200_000)
  await proxy.handleHttp(fakeRequest('/api/i/local/api/upload', 'POST', { 'content-length': String(body.length) }, body), response)
  assert.equal(response.status, 200)
  assert.ok(writes > 1, 'one giant write would make the idle timer unreachable on a slow uplink')
})

test('http: an upstream reset after the body finished reports after-body, not a plain retryable failure', async () => {
  const fn: any = () => {
    const req = new EventEmitter() as any
    req.write = () => true
    req.end = () => {
      req.emit('finish')
      queueMicrotask(() => req.emit('error', new Error('socket reset after write')))
    }
    return req
  }
  const proxy = proxyFor(fn, { getLocalDshPort: () => 17510 })
  const response = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/upload', 'POST', { 'content-length': '5' }, 'hello'), response)
  await sleep(20)
  assert.equal(response.status, 502)
  const body = JSON.parse(response.body) as { code: string; details?: { phase?: string } }
  assert.equal(body.code, 'upstream_failed')
  assert.equal(body.details?.phase, 'after-body')
})

test('http: non-SSE timeout is idle-based and re-arms on every body chunk', async () => {
  const fn: any = () => {
    const req = new EventEmitter() as any
    req.write = () => true
    req.end = () => {
      const res = new EventEmitter() as any
      res.statusCode = 200
      res.headers = { 'content-type': 'application/json' }
      res.destroy = () => {}
      res.pause = () => {}
      res.resume = () => {}
      req.emit('response', res)
      let count = 0
      const interval = setInterval(() => {
        count += 1
        res.emit('data', Buffer.from('x'))
        if (count === 4) {
          clearInterval(interval)
          res.emit('end')
        }
      }, 20)
    }
    return req
  }
  const proxy = createInstanceProxy({
    logger: quietLogger,
    getLocalState: () => 'ready',
    getLocalDshPort: () => DEFAULT_DSH_START_PORT,
    httpRequest: fn,
    // 20ms chunk cadence against a 100ms idle window: a 5x margin so a CI
    // pause between chunks can never trip the idle timeout spuriously.
    upstreamTimeoutMs: 100,
  })
  const response = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/slow', 'GET'), response)
  await sleep(110)
  assert.equal(response.status, 200)
  assert.equal(response.body, 'xxxx')
  assert.equal(proxy.getDiagnostics().failures, 0)
})

// ---------------------------------------------------------------------------
// Long-RPC window (design 03 §3.4): /api/commands/execute (the
// single funnel for every upstream slash command — /compact LLM summarization,
// dsh-command-compact → dsh-compaction-basic, a ~627k-token manual
// compaction long enough to cross the ordinary idle window) and
// /api/archiveCleanup/purge (chamber archived-session cleanup host domain,
// design 24 — unbounded fs deletions, client budget 5 min) carry host business
// with NO upstream cap and out-of-band progress, so the ordinary idle window
// must not fabricate a client disconnect for them. Exempted requests are POST
// on one of the EXACT upstream paths and get LONG_RPC_UPSTREAM_TIMEOUT_MS as
// an insurance fuse (NOT an SLA); everything else keeps the ordinary window.
// Timing discipline: assertions depend on single-process timer deadline ORDER
// (a CI stall delays all timers equally and cannot flip the verdict), not on
// absolute time — keep every gap >=50ms so scheduling noise cannot reorder.
// ---------------------------------------------------------------------------

test('long-RPC predicate: decision table (0 timers)', () => {
  const paths = ['/api/commands/execute', '/api/archiveCleanup/purge']
  assert.equal(matchesLongRpcPath('POST', '/api/commands/execute', paths), true)
  assert.equal(matchesLongRpcPath('POST', '/api/archiveCleanup/purge', paths), true)
  assert.equal(matchesLongRpcPath('post', '/api/commands/execute', paths), true) // method is case-insensitive
  assert.equal(matchesLongRpcPath('GET', '/api/commands/execute', paths), false) // method-scoped
  assert.equal(matchesLongRpcPath('PUT', '/api/commands/execute', paths), false)
  assert.equal(matchesLongRpcPath('POST', '/api/session/list', paths), false) // path-scoped
  assert.equal(matchesLongRpcPath('POST', '/api/commands/execute/', paths), false) // exact — no trailing slash
  assert.equal(matchesLongRpcPath('POST', '/x/api/commands/execute', paths), false) // exact — no prefix nesting
  assert.equal(matchesLongRpcPath('POST', '/api/commands/execute/child', paths), false) // no nested sub-resource
  assert.equal(matchesLongRpcPath('POST', '/api/ARCHIVECLEANUP/purge', paths), false) // case-sensitive
  assert.equal(matchesLongRpcPath('POST', '/api/commands/execute', []), false) // empty list disables the exemption
})

/** A fake upstream that answers only after `delayMs`, wiring abort like the
 * real transport (an aborted request emits 'error' and never answers). */
function delayedHttpRequest(delayMs: number, body = '{"ok":true}') {
  const calls: Array<{ url: URL; options: Record<string, unknown> }> = []
  const fn: any = (url: URL, options: Record<string, unknown>) => {
    calls.push({ url, options })
    const request = new EventEmitter() as any
    request.write = () => true
    let timer: ReturnType<typeof setTimeout> | null = null
    request.end = () => {
      request.emit('finish')
      timer = setTimeout(() => {
        const upstreamRes = new EventEmitter() as any
        upstreamRes.statusCode = 200
        upstreamRes.headers = { 'content-type': 'application/json' }
        upstreamRes.destroy = () => upstreamRes.emit('close')
        upstreamRes.pause = () => {}
        upstreamRes.resume = () => {}
        request.emit('response', upstreamRes)
        upstreamRes.emit('data', Buffer.from(body))
        upstreamRes.emit('end')
      }, delayMs)
    }
    const signal = options?.signal as AbortSignal | undefined
    if (signal !== undefined) {
      if (signal.aborted) process.nextTick(() => request.emit('error', new Error('Aborted')))
      else signal.addEventListener('abort', () => {
        if (timer !== null) clearTimeout(timer)
        request.emit('error', new Error('Aborted'))
      }, { once: true })
    }
    return request
  }
  return { fn, calls }
}

test('long-RPC window: commands/execute answers after the ordinary idle window', async () => {
  const upstream = delayedHttpRequest(150)
  const proxy = proxyFor(upstream.fn, { upstreamTimeoutMs: 40, longRpcUpstreamTimeoutMs: 400 })
  const res = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/commands/execute', 'POST'), res)
  assert.equal(res.status, null)
  await sleep(60) // already past the ordinary 40ms window — the old code would have cut here
  assert.equal(res.status, null)
  assert.equal((upstream.calls[0].options.signal as AbortSignal).aborted, false)
  await sleep(180) // total 240 >= the 150ms answer
  assert.equal(res.status, 200)
  assert.equal(res.body, '{"ok":true}')
  // The proxy never invented a client disconnect for the slow business.
  assert.equal((upstream.calls[0].options.signal as AbortSignal).aborted, false)
  assert.equal(proxy.getDiagnostics().failures, 0)
  assert.equal(proxy.getDiagnostics().longRpcRequests, 1)
  assert.equal(proxy.getDiagnostics().longRpcTimeouts, 0)
})

test('long-RPC window is path-scoped: POST on an ordinary endpoint keeps the ordinary idle window', async () => {
  const upstream = delayedHttpRequest(150)
  const proxy = proxyFor(upstream.fn, { upstreamTimeoutMs: 40, longRpcUpstreamTimeoutMs: 400 })
  const res = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/session/list', 'POST'), res)
  assert.equal(res.status, null)
  await sleep(240) // the 150ms answer arrives after the 40ms cut
  assert.equal(res.status, 504)
  assert.ok(res.body.includes('upstream_timeout'))
  assert.equal(proxy.getDiagnostics().failures, 1)
  assert.equal(proxy.getDiagnostics().longRpcRequests, 0)
})

test('long-RPC window is method-scoped: GET on commands/execute keeps the ordinary idle window', async () => {
  const upstream = delayedHttpRequest(150)
  const proxy = proxyFor(upstream.fn, { upstreamTimeoutMs: 40, longRpcUpstreamTimeoutMs: 400 })
  const res = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/commands/execute', 'GET'), res)
  assert.equal(res.status, null)
  await sleep(240)
  assert.equal(res.status, 504)
  assert.ok(res.body.includes('upstream_timeout'))
  assert.equal(proxy.getDiagnostics().failures, 1)
  assert.equal(proxy.getDiagnostics().longRpcRequests, 0)
})

test('long-RPC window keeps a fuse: total silence → explicit 504 upstream_timeout', async () => {
  const upstream = fakeHttpRequest(() => undefined)
  const proxy = proxyFor(upstream.fn, { upstreamTimeoutMs: 40, longRpcUpstreamTimeoutMs: 80 })
  const res = fakeResponse()
  try {
    await proxy.handleHttp(fakeRequest('/api/i/local/api/commands/execute', 'POST'), res)
    assert.equal(res.status, null) // not answered synchronously — the fuse decides
    await sleep(220)
    assert.equal(res.status, 504)
    assert.ok(res.body.includes('upstream_timeout'))
    // The hung upstream was aborted at the long-RPC fuse, not earlier.
    assert.equal((upstream.calls[0].options.signal as AbortSignal).aborted, true)
    assert.equal(proxy.getDiagnostics().failures, 1)
    assert.equal(proxy.getDiagnostics().longRpcRequests, 1)
    assert.equal(proxy.getDiagnostics().longRpcTimeouts, 1)
  } finally {
    // Watchdog: if the long-window injection is ever ignored (the 30-minute
    // default fuse), the failing assertions above must not leave a pending
    // fuse timer that hangs the whole test process — client-side teardown
    // clears it.
    res.destroy()
  }
})

test('long-RPC window: an explicit empty path list disables the exemption', async () => {
  const upstream = fakeHttpRequest(() => undefined) // hang
  const proxy = proxyFor(upstream.fn, { upstreamTimeoutMs: 40, longRpcUpstreamTimeoutMs: 400, longRpcPaths: [] })
  const res = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/commands/execute', 'POST'), res)
  assert.equal(res.status, null)
  await sleep(120) // ordinary 40ms window decides despite the long-window injection
  assert.equal(res.status, 504)
  assert.ok(res.body.includes('upstream_timeout'))
  assert.equal(proxy.getDiagnostics().longRpcRequests, 0)
})

test('long-RPC window: archiveCleanup/purge (chamber host domain) is exempted too', async () => {
  const upstream = delayedHttpRequest(150)
  const proxy = proxyFor(upstream.fn, { upstreamTimeoutMs: 40, longRpcUpstreamTimeoutMs: 400 })
  const res = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/archiveCleanup/purge', 'POST'), res)
  assert.equal(res.status, null)
  await sleep(240)
  assert.equal(res.status, 200)
  assert.equal(proxy.getDiagnostics().longRpcRequests, 1)
})

test('long-RPC window: after headers, a sparse non-SSE body idles across ordinary windows', async () => {
  const fn: any = () => {
    const request = new EventEmitter() as any
    request.write = () => true
    request.end = () => {
      const upstreamRes = new EventEmitter() as any
      upstreamRes.statusCode = 200
      upstreamRes.headers = { 'content-type': 'application/json' }
      upstreamRes.destroy = () => upstreamRes.emit('close')
      upstreamRes.pause = () => {}
      upstreamRes.resume = () => {}
      request.emit('response', upstreamRes)
      // Header→first-chunk and chunk→chunk gaps both exceed the ordinary 40ms
      // window: only the long-RPC re-arms (response + data handlers) keep this
      // response alive.
      setTimeout(() => upstreamRes.emit('data', Buffer.from('a')), 70)
      setTimeout(() => upstreamRes.emit('data', Buffer.from('b')), 140)
      setTimeout(() => upstreamRes.emit('end'), 150)
    }
    return request
  }
  const proxy = proxyFor(fn, { upstreamTimeoutMs: 40, longRpcUpstreamTimeoutMs: 400 })
  const res = fakeResponse()
  await proxy.handleHttp(fakeRequest('/api/i/local/api/commands/execute', 'POST'), res)
  await sleep(120) // past two ordinary windows; second chunk not yet sent
  assert.equal(res.status, 200)
  assert.equal((proxy.getDiagnostics().failures), 0)
  await sleep(140) // total 260 >= end at 150ms
  assert.equal(res.body, 'ab')
  assert.equal(proxy.getDiagnostics().failures, 0)
  assert.equal(proxy.getDiagnostics().longRpcRequests, 1)
  assert.equal(proxy.getDiagnostics().longRpcTimeouts, 0)
})

test('upgrade: a WebSocket handshake that never completes → explicit 504 on the socket', async () => {
  const upstream = fakeHttpRequest(() => undefined) // hang
  const proxy = proxyFor(upstream.fn, { upstreamTimeoutMs: 40 })
  const socket = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux'), socket, Buffer.alloc(0))
  await sleep(80)
  assert.ok(socket.closed)
  assert.ok(socket.written.includes('504'), `socket got: ${socket.written}`)
  assert.ok(socket.written.includes('upstream_timeout'))
})

test('upgrade: request close does not abort the handshake; downstream socket close does', async () => {
  const captured = { signal: null as AbortSignal | null }
  const fn: any = (_url: URL, options: { signal: AbortSignal }) => {
    captured.signal = options.signal
    const request = new EventEmitter() as any
    request.write = () => true
    request.end = () => {}
    return request
  }
  const proxy = proxyFor(fn, { upstreamTimeoutMs: 200, getLocalDshPort: () => 17510 })
  const request = fakeRequest('/api/i/local/api/remote.mux')
  const socket = fakeSocket()
  await proxy.handleUpgrade(request, socket, Buffer.alloc(0))
  ;(request as unknown as EventEmitter).emit('close')
  assert.equal(captured.signal?.aborted, false)
  ;(socket as unknown as EventEmitter).emit('close')
  assert.equal(captured.signal?.aborted, true)
})

test('transport revoke is owner-scoped and closeAllStreams aborts every remaining pending WebSocket handshake', async () => {
  const upstream = fakeHttpRequest(() => undefined)
  const proxy = proxyFor(upstream.fn, { upstreamTimeoutMs: 5_000 })
  proxy.registerTransport('dsh:pending', 'http://127.0.0.1:19191')
  const local = fakeSocket()
  const remote = fakeSocket()
  // The mux is the only stream path — both pending handshakes ride
  // /api/remote.mux.
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux'), local, Buffer.alloc(0))
  await proxy.handleUpgrade(fakeRequest('/api/i/dsh-pending/api/remote.mux'), remote, Buffer.alloc(0))
  assert.equal(proxy.getDiagnostics().pendingUpgrades, 2)

  proxy.unregisterTransport('dsh:pending')
  assert.equal(remote.closed, true)
  assert.equal(local.closed, false, 'revoking one remote transport must not close the local handshake')
  assert.equal((upstream.calls[1]?.options.signal as AbortSignal | undefined)?.aborted, true)
  assert.equal((upstream.calls[0]?.options.signal as AbortSignal | undefined)?.aborted, false)
  assert.equal(proxy.getDiagnostics().pendingUpgrades, 1)

  proxy.closeAllStreams()

  assert.equal(local.closed, true)
  assert.equal((upstream.calls[0]?.options.signal as AbortSignal | undefined)?.aborted, true)
  assert.equal(proxy.getDiagnostics().pendingUpgrades, 0)
})

// ---------------------------------------------------------------------------
// WebSocket heartbeat (design 14 extension: sleep/wake silent-death recovery)
// ---------------------------------------------------------------------------

/** An upgrade factory that exposes the spliced upstream socket and records its writes. */
function heartbeatUpgradeFactory() {
  let captured: any = null
  const fn: any = () => {
    const req = new EventEmitter() as any
    req.write = () => true
    req.end = () => {
      const upstreamRes = new EventEmitter() as any
      upstreamRes.statusCode = 101
      upstreamRes.headers = { upgrade: 'websocket', connection: 'Upgrade' }
      const upstreamSocket = new EventEmitter() as any
      upstreamSocket.writes = []
      upstreamSocket.write = (data: unknown) => {
        upstreamSocket.writes.push(Buffer.from(data as Buffer))
        return true
      }
      upstreamSocket.destroy = () => { upstreamSocket.destroyed = true }
      upstreamSocket.pipe = (target: unknown) => target
      captured = upstreamSocket
      req.emit('upgrade', upstreamRes, upstreamSocket, Buffer.alloc(0))
    }
    return req
  }
  return { fn, get upstreamSocket() { return captured } }
}

test('heartbeat: pings the browser only and keeps a ponging stream alive', async () => {
  const factory = heartbeatUpgradeFactory()
  const proxy = proxyFor(factory.fn, { wsPingIntervalMs: 20, wsPingMissesBeforeTeardown: 1 })
  const down = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux', 'GET'), down, Buffer.alloc(0))
  const up = factory.upstreamSocket
  assert.ok(up !== null)
  assert.equal(proxy.getDiagnostics().activeStreams, 1)

  // The browser answers with masked pongs (client→server).
  const respond = () => {
    ;(down as unknown as EventEmitter).emit('data', pongFrame(Buffer.from('down'), true))
  }
  respond() // answer the immediate first ping
  const responder = setInterval(respond, 15)
  await sleep(120) // ~6 ping cycles
  clearInterval(responder)

  assert.equal(proxy.getDiagnostics().activeStreams, 1, 'a ponging stream must stay spliced')
  assert.equal(down.closed, false)
  assert.equal((up as any).destroyed, undefined)
  // Downstream pings are unmasked (the proxy is the ws server to the browser);
  // the upstream leg deliberately gets NO pings (SSH keepalive / socket
  // events own its liveness).
  const downPing = down.writtenBuffers.find(chunk => chunk.length >= 2 && chunk[0] === 0x89)
  assert.ok(downPing !== undefined, 'downstream got a ping frame')
  assert.equal(downPing[1] & 0x80, 0, 'downstream pings are unmasked (server role)')
  const upPing = up.writes.find((chunk: Buffer) => chunk.length >= 2 && chunk[0] === 0x89)
  assert.equal(upPing, undefined, 'upstream must receive no pings (downstream-only heartbeat)')
})

test('heartbeat: missed pongs tear the splice down so the browser reconnects', async () => {
  const factory = heartbeatUpgradeFactory()
  const proxy = proxyFor(factory.fn, { wsPingIntervalMs: 20, wsPingMissesBeforeTeardown: 1 })
  const down = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux', 'GET'), down, Buffer.alloc(0))
  const up = factory.upstreamSocket
  assert.ok(up !== null)
  assert.equal(proxy.getDiagnostics().activeStreams, 1)
  // No browser pongs: the leg is silently dead — the heartbeat must tear it down.
  await sleep(90)
  assert.equal(proxy.getDiagnostics().activeStreams, 0)
  assert.equal(down.closed, true, 'the browser socket must be closed (pump reconnects)')
  assert.equal((up as any).destroyed, true, 'the upstream socket must be destroyed')
})

test('heartbeat: teardown by other means stops the heartbeat (no stray pings after)', async () => {
  const factory = heartbeatUpgradeFactory()
  const proxy = proxyFor(factory.fn, { wsPingIntervalMs: 20, wsPingMissesBeforeTeardown: 1 })
  const down = fakeSocket()
  await proxy.handleUpgrade(fakeRequest('/api/i/local/api/remote.mux', 'GET'), down, Buffer.alloc(0))
  const up = factory.upstreamSocket
  assert.ok(up !== null)
  const pingsBefore = down.writtenBuffers.filter(chunk => chunk.length >= 2 && chunk[0] === 0x89).length
  ;(down as unknown as EventEmitter).emit('error', new Error('EPIPE')) // browser-side splice error
  assert.equal(proxy.getDiagnostics().activeStreams, 0)
  await sleep(70)
  const pingsAfter = down.writtenBuffers.filter(chunk => chunk.length >= 2 && chunk[0] === 0x89).length
  assert.equal(pingsAfter, pingsBefore, 'no pings may be injected after teardown')
})

test('heartbeat: a throwing write self-cleans (onDead once, interval stopped)', async () => {
  // The first ping write fails synchronously (socket already destroyed): the
  // heartbeat must tear itself down — onDead exactly once, never an armed
  // interval firing onDead every cycle.
  const down = new EventEmitter() as any
  down.write = () => { throw new Error('socket destroyed') }
  let dead = 0
  const heartbeat = startWsHeartbeat({
    downstream: down,
    intervalMs: 20,
    missesBeforeTeardown: 1,
    onDead: () => { dead += 1 },
  })
  await sleep(100)
  assert.equal(dead, 1, 'onDead must fire exactly once (the interval is stopped)')
  heartbeat.stop()
})


// ---------------------------------------------------------------------------
// Process-wide inbound buffered budget, end to end through createInstanceProxy.
// The byte budget is a PROCESS-wide reservation shared by every proxy owner: the
// request that would push the total over the cap must be refused even while each
// instance's OWN counter is still well under its share.
// ---------------------------------------------------------------------------

test('http: the buffered request-body budget is process-wide across instance proxies', async () => {
  // Undeclared (chunked) bodies reserve the unknown-length per-request cap, and a
  // never-settling iterator keeps that reservation held without buffering a byte.
  const pendingChunked = (url: string): ProxyRequest => {
    const emitter = new EventEmitter()
    return Object.assign(emitter, {
      url,
      method: 'POST',
      headers: { 'transfer-encoding': 'chunked' },
      async *[Symbol.asyncIterator]() { await new Promise(() => {}) },
    }) as unknown as ProxyRequest
  }
  // Two DISTINCT owners (two instance proxies) over the same process budget.
  const upstreamA = fakeHttpRequest(() => undefined)
  const upstreamB = fakeHttpRequest(() => undefined)
  const proxyA = proxyFor(upstreamA.fn, { clientBodyIdleTimeoutMs: 60 })
  const proxyB = proxyFor(upstreamB.fn, { clientBodyIdleTimeoutMs: 60 })

  const accepted: ReturnType<typeof fakeResponse>[] = []
  const pending: Promise<void>[] = []
  let rejected: ReturnType<typeof fakeResponse> | undefined
  let heldBeforeReject = 0
  let reservation = 0
  for (let i = 0; i < 12; i += 1) {
    const owner = i % 2 === 0 ? proxyA : proxyB
    const res = fakeResponse()
    const before = getProcessBufferedRequestBytes()
    // The reservation is taken synchronously (before the body read awaits), so the
    // shared counter already reflects the request when handleHttp returns.
    pending.push(owner.handleHttp(pendingChunked('/api/i/local/api/session/list'), res))
    const after = getProcessBufferedRequestBytes()
    if (after === before) {
      rejected = res
      heldBeforeReject = before
      break
    }
    assert.ok(after <= MAX_BUFFERED_REQUEST_BYTES, 'the process-wide reservation must never exceed the cap')
    accepted.push(res)
    reservation = after - before
  }

  assert.ok(rejected !== undefined, 'the process-wide budget must eventually refuse a reservation')
  assert.equal(rejected.status, 503)
  assert.match(rejected.body, /resource_exhausted/)
  assert.match(rejected.body, /proxy request-body budget is exhausted/)
  // The refusal is the SHARED cap: the held total plus this reservation crosses it…
  assert.ok(heldBeforeReject + reservation > MAX_BUFFERED_REQUEST_BYTES,
    'the refused reservation must be the one that crosses the process-wide cap')
  // …while neither owner is over its OWN share, so only the shared pool can explain it.
  const ownA = proxyA.getDiagnostics().bufferedRequestBytes
  const ownB = proxyB.getDiagnostics().bufferedRequestBytes
  assert.equal(ownA + ownB, heldBeforeReject, 'diagnostics expose the split of the shared total')
  assert.ok(ownA < MAX_BUFFERED_REQUEST_BYTES && ownB < MAX_BUFFERED_REQUEST_BYTES,
    'neither owner may be at its own ceiling when the shared cap refuses')
  assert.ok(ownA > 0 && ownB > 0, 'both instance proxies actually hold reservations in the shared pool')

  // Idle bodies time out and release their reservation; the refused request already
  // answered. Nothing may remain reserved against the process-wide budget.
  await Promise.all(pending)
  assert.equal(getProcessBufferedRequestBytes(), 0, 'every reservation must be released')
  for (const res of accepted) {
    assert.equal(res.status, 408)
    assert.match(res.body, /request_timeout/)
  }
})



test('a local cancellation during body acquisition releases the shared budget even without a transport signal', async () => {
  const upstream = fakeHttpRequest(() => undefined)
  const proxy = proxyFor(upstream.fn)
  const request = fakeRequest('/api/i/local/api/upload', 'POST', { 'content-length': '4' })
  let finish!: () => void
  const blocked = new Promise<void>(resolve => { finish = resolve })
  request[Symbol.asyncIterator] = async function* () { await blocked }
  const response = fakeResponse()
  const handling = proxy.handleHttp(request, response)
  assert.equal(proxy.getDiagnostics().bufferedRequestBytes, 4)
  response.destroy()
  await new Promise<void>(resolve => setImmediate(resolve))
  const remaining = proxy.getDiagnostics()
  finish()
  await handling
  proxy.closeAllStreams()
  assert.equal(remaining.bufferedRequestBytes, 0)
  assert.equal(remaining.activeHttpRequests, 0)
  assert.equal(upstream.calls.length, 0)
})

test('a blocked downstream cannot blame the remote link or resume a retired response', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const contentType of ['application/json', 'text/event-stream']) {
    for (const action of ['drain', 'timeout', 'replace']) {
      let probes = 0
      let resumed = 0
      const origin = Object.assign(new EventEmitter(), {
        statusCode: 200, headers: { 'content-type': contentType },
        destroy() {}, pause() {}, resume() { resumed++ },
      })
      const make: any = () => {
        const request = new EventEmitter()
        return Object.assign(request, { end() { request.emit('response', origin) } })
      }
      const proxy = proxyFor(make, { upstreamTimeoutMs: 100, sseIdleTimeoutMs: 100 })
      proxy.registerTransport('dsh:slow', 'http://127.0.0.1:9')
      proxy.onUpstreamFailure(() => { probes++ })
      const res = fakeResponse()
      const events = res as unknown as EventEmitter
      res.write = () => false
      await proxy.handleHttp(fakeRequest('/api/i/dsh-slow/api/test'), res)
      origin.emit('data', Buffer.from('first'))
      assert.equal(events.listenerCount('drain'), 1)
      t.mock.timers.tick(80)
      if (action === 'replace') proxy.registerTransport('dsh:slow', 'http://127.0.0.1:10')
      if (action === 'drain') {
        events.emit('drain')
        await Promise.resolve()
        assert.equal(resumed, 1)
        t.mock.timers.tick(80)
        assert.equal(res.destroyed, false, 'the upstream gets a fresh idle window after pause')
        origin.emit('end')
      }
      t.mock.timers.tick(200)
      assert.equal(probes, 0)
      assert.equal(proxy.getDiagnostics().activeHttpRequests, 0)
      assert.equal(events.listenerCount('drain'), 0)
      events.emit('drain')
      await Promise.resolve()
      assert.equal(resumed, action === 'drain' ? 1 : 0)
      proxy.closeAllStreams()
    }
  }
})
