/**
 * chamber patch (design 27 §3.5): the official unary carrier must recognize the
 * proxy's after-body marker, so a lost answer is not reported as a plain HTTP
 * failure the UI invites the user to retry. The marker is a stable wire fact:
 * 502/504 + `{ details: { phase: 'after-body' } }`.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createWebConnectionRpc } from '../../src/client/rpc.ts'

function clientWith(response: Response) {
  return createWebConnectionRpc({
    basePath: '/api/i/local',
    doFetch: async () => response,
  })
}

const JSON_HEADERS = { 'content-type': 'application/json' }

test('a workspace file keeps its multipart Blob through the per-instance RPC carrier', async () => {
  const rpc = createWebConnectionRpc({
    basePath: '/api/i/work',
    doFetch: async (url, init) => {
      assert.equal(url, '/api/i/work/api/workspaceFiles/readBytes')
      const { rpcId } = JSON.parse(init.body as string)
      const parts = new FormData()
      parts.set('metadata', JSON.stringify({
        type: 'server-response', rpcId, result: { ok: true, value: { data: null } },
        attachments: [{ path: ['data'], part: 'file', codec: 'bytes' }],
      }))
      parts.set('file', new Blob([Uint8Array.of(0, 255, 128)], { type: 'application/pdf' }))
      return new Response(parts)
    },
  })
  const result = await rpc.call('/api', 'workspaceFiles/readBytes', {})
  assert.ok(result.ok)
  const { data } = result.value as { data: unknown }
  assert.ok(data instanceof Blob)
  assert.equal(data.type, 'application/pdf')
  assert.deepEqual(new Uint8Array(await data.arrayBuffer()), Uint8Array.of(0, 255, 128))
})

test('a 504 after-body answer says the call may have applied', async () => {
  const rpc = clientWith(new Response(JSON.stringify({
    error: 'upstream timed out after the body was sent',
    code: 'upstream_timeout',
    details: { phase: 'after-body' },
  }), { status: 504, headers: JSON_HEADERS }))
  await assert.rejects(
    rpc.call('/api', 'session/rename', {}),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /may have applied/)
      assert.match(error.message, /refresh before retrying/)
      assert.doesNotMatch(error.message, /transport failure/)
      return true
    },
  )
})

test('a 502 after-body answer is the same classified loss', async () => {
  const rpc = clientWith(new Response(JSON.stringify({
    error: 'upstream failed', code: 'upstream_failed', details: { phase: 'after-body' },
  }), { status: 502, headers: JSON_HEADERS }))
  await assert.rejects(rpc.call('/api', 'workspace/delete', {}), /may have applied/)
})

test('a plain 502/504 keeps the transport wording (no marker, no claim)', async () => {
  for (const status of [502, 504]) {
    const rpc = clientWith(new Response(JSON.stringify({ error: 'boom', code: 'upstream_failed' }), {
      status, headers: JSON_HEADERS,
    }))
    await assert.rejects(rpc.call('/api', 'session/list', {}), /transport failure/)
  }
})

test('a non-JSON 504 body stays a transport failure (bounded, fail-soft)', async () => {
  const rpc = clientWith(new Response('<html>bad gateway</html>', {
    status: 504, headers: { 'content-type': 'text/html' },
  }))
  await assert.rejects(rpc.call('/api', 'session/list', {}), /transport failure/)
})

test('an oversized error body is never buffered to find the marker', async () => {
  const rpc = clientWith(new Response(JSON.stringify({
    error: 'x'.repeat(5000), code: 'upstream_failed', details: { phase: 'after-body' },
  }), { status: 504, headers: JSON_HEADERS }))
  // The 4KiB cap cancels the read before the marker is complete: the caller keeps
  // the plain transport wording (conservative, never a claim).
  await assert.rejects(rpc.call('/api', 'session/rename', {}), /transport failure/)
})


test('the local response-loss marker is exclusive to the exact read-only session/events route', async () => {
  for (const [channel, endpoint, expected] of [
    ['/api', 'session/events', true],
    ['/api', 'session/rename', false],
    ['/api', 'session/events/child', false],
    ['/other', 'session/events', false],
  ] as const) {
    const rpc = clientWith(Response.json({ code: 'upstream_timeout', details: { phase: 'after-body' } }, { status: 504 }))
    await assert.rejects(rpc.call(channel, endpoint, {}), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.equal('dshSessionEventsResponseLost' in error && error.dshSessionEventsResponseLost === true, expected)
      if (!expected) assert.match(error.message, /may have applied/)
      return true
    })
  }
})

test('caller abort wins over a racing proxy timeout for a page read', async () => {
  const controller = new AbortController()
  const rpc = createWebConnectionRpc({
    doFetch: async () => {
      controller.abort()
      return Response.json({ code: 'upstream_timeout', details: { phase: 'after-body' } }, { status: 504 })
    },
  })
  await assert.rejects(rpc.call('/api', 'session/events', {}, controller.signal), error => error === controller.signal.reason)
})
