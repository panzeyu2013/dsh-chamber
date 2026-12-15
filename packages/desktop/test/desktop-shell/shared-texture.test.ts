import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { createSharedTexture, observeTexturePeer } from '../../shared-texture-host.ts'

test('a texture claim owns exactly one native connection, stale events cannot end a new claim', async () => {
  const lost: Array<() => void> = []
  const closed: object[] = []
  const service = createSharedTexture({
    connect(endpoint, onLost) {
      assert.equal(endpoint, 'endpoint')
      lost.push(onLost)
      return { native: { id: lost.length }, sink: { external: lost.length } }
    },
    close(native) { closed.push(native) },
  }, 'endpoint')
  const first = service.claim()
  assert.throws(() => service.claim())
  const sink = await first.nativeSink()
  assert.equal(sink, await first.nativeSink())
  lost[0]!()
  assert.notEqual(sink, await first.nativeSink())
  first.release()
  const second = service.claim()
  await second.nativeSink()
  first.release()
  lost[1]!()
  assert.deepEqual(closed, [{ id: 1 }, { id: 2 }])
  await assert.rejects(first.nativeSink())
  assert.equal((await second.capabilities()).supported, true)
  service.stop()
  second.release()
  assert.equal((await second.capabilities()).supported, false)
  assert.deepEqual(closed, [{ id: 1 }, { id: 2 }, { id: 3 }])
  assert.throws(() => service.claim())
})

test('only the spawned PID can be paired and a late endpoint dies with its child', async () => {
  const events = new EventEmitter()
  const calls: unknown[] = []
  const sent: unknown[] = []
  const child = Object.assign(events, { pid: 42, connected: true, send: (message: unknown) => sent.push(message) })
  observeTexturePeer(child as unknown as ChildProcess, async (method, payload) => {
    assert.equal(method, 'setTexturePeer')
    calls.push(payload)
    return 'private'
  }, () => {})
  events.emit('message', { type: 'unknown' })
  events.emit('message', { type: 'chamber:open-texture-peer', pid: 7 })
  events.emit('message', { type: 'chamber:open-texture-peer', pid: 9 })
  // An exit may arrive before Node has flipped child.connected.
  events.emit('exit')
  events.emit('disconnect')
  await Promise.resolve()
  assert.deepEqual(calls, [{ pid: 42, open: true }, { pid: 42, open: false }])
  assert.deepEqual(sent, [])
  assert.equal(events.listenerCount('message'), 0)
})

test('an active managed host gets its private endpoint once, disconnect releases the same PID', async () => {
  const calls: unknown[] = []
  const sent: unknown[] = []
  let changes = 0
  const child = Object.assign(new EventEmitter(), { pid: 47, connected: true, send: (data: unknown) => sent.push(data) })
  observeTexturePeer(child as unknown as ChildProcess, async (_method, payload) => {
    calls.push(payload)
    return 'private'
  }, () => { changes++ })
  child.emit('message', { type: 'chamber:open-texture-peer' })
  await Promise.resolve()
  child.emit('message', { type: 'chamber:open-texture-peer' })
  child.emit('disconnect')
  child.emit('exit')
  await Promise.resolve()
  assert.equal(changes, 2)
  assert.deepEqual(sent, [{ type: 'chamber:texture-peer', endpoint: 'private' }])
  assert.deepEqual(calls, [{ pid: 47, open: true }, { pid: 47, open: false }])
})
