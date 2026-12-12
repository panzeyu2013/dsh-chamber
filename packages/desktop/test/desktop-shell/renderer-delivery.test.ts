import test from 'node:test'
import assert from 'node:assert/strict'
import { createRendererDelivery, type DeliveryResult } from '../../renderer-delivery.ts'
import { IPC_CHANNELS } from '../../ipc-events.ts'

const source = { sourceId: 'dsh-a', fingerprint: 'fingerprint', generation: 1 }
function harness(results: DeliveryResult[]) {
  const frames: Array<{ channel: string; payload: any }> = []
  const delivery = createRendererDelivery(() => true, () => false)
  delivery.configure({
    mainWindowAlive: () => true, webViewLoading: () => false, webViewContentAlive: () => true,
    rendererPush: () => true,
    rendererPushResult(channel, payload) { frames.push({ channel, payload }); return results.shift() ?? 'queued' },
  })
  return { delivery, frames }
}

test('temporary refusal retries on the same document and preserves delivery identity', () => {
  const { delivery, frames } = harness(['retryable', 'queued'])
  delivery.notificationReady()
  delivery.enqueueNotification(source, 'session')
  delivery.retry()
  assert.equal(frames.length, 2)
  assert.equal(frames[0].payload.deliveryId, frames[1].payload.deliveryId)
  assert.ok(frames[1].payload.attempt > frames[0].payload.attempt)
  assert.equal(delivery.notificationAck(frames[0].payload.deliveryId, frames[0].payload.attempt), false)
  assert.equal(delivery.notificationAck(frames[1].payload.deliveryId, frames[1].payload.attempt), true)
})

test('accepted frame is not resent on writability; reload invalidates old ACK', () => {
  const { delivery, frames } = harness(['queued', 'queued'])
  delivery.notificationReady(); delivery.enqueueNotification(source, 'session'); delivery.retry()
  assert.equal(frames.length, 1)
  delivery.reset(); delivery.notificationReady()
  assert.equal(frames.length, 2)
  assert.equal(delivery.notificationAck(frames[0].payload.deliveryId, frames[0].payload.attempt), false)
  assert.equal(delivery.notificationAck(frames[1].payload.deliveryId, frames[1].payload.attempt), true)
})

test('permanent refusal settles only the bad frame and retirement clears held work', () => {
  const { delivery, frames } = harness(['permanent', 'queued'])
  delivery.enqueueNotification(source, 'bad'); delivery.enqueueNotification(source, 'good'); delivery.notificationReady()
  assert.deepEqual(frames.map(x => x.payload.sessionId), ['bad', 'good'])
  delivery.reset(); delivery.retireSources([source.sourceId]); delivery.notificationReady()
  assert.equal(frames.length, 2)
})

test('resume coalesces while unavailable and retries on writable', () => {
  const { delivery, frames } = harness(['retryable', 'retryable', 'queued'])
  delivery.resume(1); delivery.resume(2); delivery.retry()
  assert.deepEqual(frames.map(x => x.payload.timestamp), [1, 2, 2])
  assert.ok(frames.every(x => x.channel === IPC_CHANNELS.SYSTEM_RESUME))
})

test('each ready result only reports its own queue', () => {
  const { delivery, frames } = harness(['retryable', 'queued'])
  delivery.enqueueNotification(source, 'session')
  delivery.enqueueIntent({ instanceId: 'a', path: '/tmp/a' }, source)
  assert.equal(delivery.notificationReady(), false)
  assert.equal(delivery.intentReady(), true)
  assert.equal(frames.length, 2)
  assert.equal(frames[1].channel, IPC_CHANNELS.DEEP_LINK_INTENT)
})

test('a reentrant navigation stops the old document drain', () => {
  const frames: unknown[] = []
  const delivery = createRendererDelivery(() => true, () => false)
  delivery.configure({
    mainWindowAlive: () => true, webViewLoading: () => false, webViewContentAlive: () => true,
    rendererPush: (_channel, payload) => {
      frames.push(payload)
      if (frames.length === 1) delivery.reset()
      return true
    },
  })
  delivery.enqueueNotification(source, 'first')
  delivery.enqueueNotification(source, 'second')
  delivery.notificationReady()
  assert.equal(frames.length, 1)
  delivery.notificationReady()
  assert.equal(frames.length, 3)
})

test('quit raised during a send stops the remaining drain', () => {
  let quitting = false
  let sends = 0
  const delivery = createRendererDelivery(() => true, () => quitting)
  delivery.configure({
    mainWindowAlive: () => true, webViewLoading: () => false, webViewContentAlive: () => true,
    rendererPush: () => { sends += 1; quitting = true; return true },
  })
  delivery.enqueueNotification(source, 'first')
  delivery.enqueueNotification(source, 'second')
  delivery.notificationReady()
  assert.equal(sends, 1)
})

test('a reentrant new-document handshake schedules a fresh drain', async () => {
  const sessions: string[] = []
  const delivery = createRendererDelivery(() => true, () => false)
  delivery.configure({
    mainWindowAlive: () => true, webViewLoading: () => false, webViewContentAlive: () => true,
    rendererPush: (_channel, payload) => {
      sessions.push((payload as { sessionId: string }).sessionId)
      if (sessions.length === 1) {
        delivery.reset()
        delivery.notificationReady()
      }
      return true
    },
  })
  delivery.enqueueNotification(source, 'first')
  delivery.enqueueNotification(source, 'second')
  assert.equal(delivery.notificationReady(), false)
  await new Promise<void>(resolve => queueMicrotask(resolve))
  assert.deepEqual(sessions, ['first', 'first', 'second'])
})

test('deep links wait for readiness and a live, fully loaded document', () => {
  let alive = true
  let loading = true
  let contentAlive = true
  const frames: unknown[] = []
  const delivery = createRendererDelivery(() => true, () => false)
  delivery.configure({
    mainWindowAlive: () => alive,
    webViewLoading: () => loading,
    webViewContentAlive: () => contentAlive,
    rendererPush: (_channel, payload) => { frames.push(payload); return true },
  })
  delivery.enqueueIntent({ instanceId: 'a', path: '/cold-start' }, source)
  delivery.retry()
  assert.equal(frames.length, 0, 'no handshake holds the intent')
  delivery.intentReady()
  assert.equal(frames.length, 0, 'ready before finish holds the intent')
  loading = false
  alive = false
  delivery.retry()
  assert.equal(frames.length, 0, 'a closed window cannot receive the intent')
  alive = true
  contentAlive = false
  delivery.retry()
  assert.equal(frames.length, 0, 'a crashed document cannot receive the intent')
  contentAlive = true
  delivery.retry()
  assert.equal(frames.length, 1)
  assert.equal((frames[0] as { path: string }).path, '/cold-start')
})
