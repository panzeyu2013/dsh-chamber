import test from 'node:test'
import assert from 'node:assert/strict'
import { Writable } from 'node:stream'
import { createProtocolWriter } from '../../sidecar-protocol-writer.ts'
import { createNodeEdges } from '../../node-edges.ts'
import { createRendererDelivery } from '../../renderer-delivery.ts'
import { IPC_CHANNELS } from '../../ipc-events.ts'

/** A real Node Writable: writes remain buffered until the test releases the sink. */
class PausedSink extends Writable {
  chunks: string[] = []
  releaseCurrent: (() => void) | null = null
  constructor(highWaterMark: number) { super({ highWaterMark }) }
  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    this.chunks.push(chunk.toString())
    this.releaseCurrent = () => { this.releaseCurrent = null; callback() }
  }
  release() { assert.ok(this.releaseCurrent); this.releaseCurrent() }
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

test('real writable quota refusal resumes the same page after the buffer clears', async () => {
  const sink = new PausedSink(16 * 1024 * 1024)
  let retry = () => {}
  const writer = createProtocolWriter(sink, () => retry(), String)
  const edges = createNodeEdges({
    hostFacts: { mainWindowAlive: true, webViewContentAlive: true },
    sendEdge: async () => null,
    sendNotify: (event, payload) => writer.writeProtocolLineResult({ notify: event, payload }),
  })
  const delivery = createRendererDelivery(() => true, () => false)
  delivery.configure(edges)
  retry = () => delivery.retry()
  const filler = 'x'.repeat(4 * 1024 * 1024 - 256)
  assert.equal(writer.writeProtocolLineResult({ filler }), 'queued')
  assert.equal(writer.writeProtocolLineResult({ filler }), 'queued')
  delivery.notificationReady()
  delivery.enqueueNotification({ sourceId: 'dsh-a', fingerprint: 'a'.repeat(64), generation: 1 }, 's'.repeat(1024))
  assert.equal(sink.chunks.length, 1, 'the event was refused before entering the writable')
  sink.release()
  await tick()
  sink.release()
  await tick()
  assert.equal(sink.chunks.length, 3, 'write completion retried and enqueued the held event')
  const event = JSON.parse(sink.chunks[2])
  assert.equal(event.payload.channel, IPC_CHANNELS.NOTIFICATION_OPEN)
  assert.equal(event.payload.payload.attempt, 2)
  delivery.retry()
  sink.release()
  await tick()
  assert.equal(sink.chunks.length, 3, 'an accepted event is not written twice')
})

test('a false return from Writable.write still means the frame was queued', async () => {
  const sink = new PausedSink(1)
  const writer = createProtocolWriter(sink, () => {}, String)
  assert.equal(writer.writeProtocolLineResult({ notify: 'one' }), 'queued')
  assert.equal(sink.writableNeedDrain, true)
  sink.release()
  await tick()
  assert.equal(sink.chunks.length, 1)
})

test('renderer retries wait until the refused frame fits the byte budget', async () => {
  const sink = new PausedSink(16 * 1024 * 1024)
  let retries = 0
  const writer = createProtocolWriter(sink, () => { retries++ }, String)
  const filler = 'x'.repeat(5 * 1024 * 1024 / 2)
  for (let i = 0; i < 3; i++) assert.equal(writer.writeProtocolLineResult({ filler }), 'queued')
  const notify = { notify: 'renderer', payload: 'x'.repeat(4 * 1024 * 1024 - 256) }
  assert.equal(writer.writeProtocolLineResult(notify), 'retryable')
  sink.release()
  await tick()
  assert.equal(retries, 0, 'five pending MiB still leave too little room')
  sink.release()
  await tick()
  assert.equal(retries, 1)
  assert.equal(writer.writeProtocolLineResult(notify), 'queued')
  sink.release()
  await tick()
  sink.release()
  await tick()
  assert.equal(retries, 1)
})

test('frame-count refusal recovers even when Node never emits drain', async () => {
  class BatchedSink extends PausedSink {
    override _writev(chunks: Array<{ chunk: Buffer; encoding: BufferEncoding }>, callback: (error?: Error | null) => void) {
      this.chunks.push(...chunks.map(entry => entry.chunk.toString()))
      this.releaseCurrent = () => { this.releaseCurrent = null; callback() }
    }
  }
  const sink = new BatchedSink(16 * 1024 * 1024)
  let retry = () => {}
  const writer = createProtocolWriter(sink, () => retry(), String)
  const edges = createNodeEdges({
    hostFacts: { mainWindowAlive: true, webViewContentAlive: true },
    sendEdge: async () => null,
    sendNotify: (event, payload) => writer.writeProtocolLineResult({ notify: event, payload }),
  })
  const delivery = createRendererDelivery(() => true, () => false)
  delivery.configure(edges)
  retry = () => delivery.retry()
  for (let i = 0; i < 4096; i++) assert.equal(writer.writeProtocolLineResult({ i }), 'queued')
  assert.equal(sink.writableNeedDrain, false)
  delivery.notificationReady()
  delivery.enqueueNotification({ sourceId: 'dsh-a', fingerprint: 'a'.repeat(64), generation: 1 }, 'session')
  sink.release()
  await tick()
  sink.release()
  await tick()
  assert.equal(sink.chunks.length, 4097)
  const event = JSON.parse(sink.chunks[4096])
  assert.equal(event.payload.channel, IPC_CHANNELS.NOTIFICATION_OPEN)
  assert.ok(event.payload.payload.attempt >= 2)
  sink.release()
  await tick()
})
