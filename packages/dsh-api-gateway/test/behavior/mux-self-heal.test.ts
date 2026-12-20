/**
 * Behavioural coverage for the mux's own recovery (design 14 §D4).
 *
 * WHY THIS FILE EXISTS. The connection lane's generation source is the $events
 * logical stream ON THIS MUX, so when the lane is parked (browser offline, or
 * between attempts) the mux must heal itself — and a single throttled attempt is
 * not enough: a socket that opens and dies inside the interval, or a replacement
 * connect that fails before opening, would park the mux (and every session) with
 * no error edge. This suite drives the REAL
 * `RemoteStreamMuxClient` through a fake WebSocket and asserts the recovery.
 */
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { RemoteStream } from '../../src/client/remote-stream.ts'
import { ClientUplinkQueue, RemoteStreamAuthError, RemoteStreamCarrierError, RemoteStreamMuxClient, RemoteStreamSocketLostError } from '../../src/client/stream-client.ts'
import { createStreamForensicsReporter } from '../../src/client/stream-forensics.ts'
import { createPageRecovery } from '../../../dsh-chamber-client-core/src/page-recovery.ts'
import { apply } from '../../src/client/index.ts'
import { createFakeContext } from '../support/client-service-context.ts'
import { mountProbe } from '../support/generated-probe.ts'
import {
  REMOTE_STREAM_MAINTAIN_MAX_INTERVAL_MS,
  REMOTE_STREAM_MAINTAIN_MIN_INTERVAL_MS,
  REMOTE_STREAM_NO_GENERATION_WAIT_MAX_MS,
  REMOTE_STREAM_RETRY_BASE_MS,
  REMOTE_STREAM_STABLE_CARRIER_MIN_MS,
} from '../../src/client/remote-retry-policy.ts'
// The opening deadline and the teardown floor are table values now (the old fork
// copies are gone; the tables are the single source).
import { CARRIER_ENV, OPENING_TIMEOUT_MS, SILENT_TEARDOWN_MIN_MS } from '@dsh-chamber/dsh-stream-state'

class FakeSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static instances: FakeSocket[] = []

  readyState: number = FakeSocket.CONNECTING
  readonly sent: string[] = []
  #listeners = new Map<string, Array<(event: unknown) => void>>()

  constructor(readonly url: string) {
    FakeSocket.instances.push(this)
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    const list = this.#listeners.get(type) ?? []
    list.push(listener as (event: unknown) => void)
    this.#listeners.set(type, list)
  }

  removeEventListener(type: string, listener: (event: never) => void): void {
    const list = this.#listeners.get(type)
    if (list === undefined) return
    this.#listeners.set(type, list.filter(entry => entry !== listener))
  }

  send(data: string): void {
    if (this.readyState !== FakeSocket.OPEN) throw new Error('FakeSocket.send on a non-open socket')
    this.sent.push(data)
  }

  close(): void {
    if (this.readyState === FakeSocket.CLOSED) return
    this.readyState = FakeSocket.CLOSED
    // alpha.3: the mux awaits one closure promise per socket (socketClosures) before
    // disposal completes. Browsers deliver 'close' after close(); the fake must too,
    // or client.close() never settles.
    queueMicrotask(() => { this.#dispatch('close') })
  }

  /** Test helper: complete the handshake. */
  openNow(): void {
    this.readyState = FakeSocket.OPEN
    this.#dispatch('open')
  }

  /** Test helper: the Host delivers one frame on this socket (any frame is liveness evidence). */
  deliverNow(): void {
    this.#dispatch('message', { type: 'message', data: JSON.stringify({ type: 'item', streamId: 'liveness', value: {} }) })
  }

  /** Test helper: the Host answers one logical stream's open with its opening item. */
  answerNow(streamId: string): void {
    this.#dispatch('message', {
      type: 'message',
      data: JSON.stringify({ type: 'item', streamId, value: { type: 'opened' } }),
    })
  }

  /** Test helper: the streamId of the n-th open frame sent on this socket (0-based). */
  openStreamId(index = 0): string {
    const frame = this.sent.filter(entry => entry.includes('"type":"open"'))[index]
    assert.ok(frame !== undefined, 'the open frame must have reached the socket')
    return (JSON.parse(frame) as { streamId: string }).streamId
  }

  /** Test helper: deliver one raw Host text frame on this socket. */
  messageNow(text: string): void {
    this.#dispatch('message', { type: 'message', data: text })
  }

  /** Test helper: the streamId of the last open frame this socket carried. */
  lastOpenStreamId(): string {
    const frames = this.sent.filter(entry => entry.includes('"type":"open"'))
    const frame = JSON.parse(frames[frames.length - 1] ?? '{}') as { streamId?: string }
    assert.equal(typeof frame.streamId, 'string', 'an open frame must have reached this socket')
    return frame.streamId as string
  }

  /** Test helper: the socket dies after a successful handshake. */
  dieNow(): void {
    this.readyState = FakeSocket.CLOSED
    this.#dispatch('close')
  }

  /** Test helper: the upstream rejected auth on an already-open socket. */
  closeWithCode(code: number): void {
    this.readyState = FakeSocket.CLOSED
    this.#dispatch('close', { code })
  }

  /** Test helper: the socket fails BEFORE opening. */
  failNow(): void {
    this.readyState = FakeSocket.CLOSED
    this.#dispatch('error')
    this.#dispatch('close')
  }

  #dispatch(type: string, event: unknown = { type }): void {
    for (const listener of [...(this.#listeners.get(type) ?? [])]) listener(event)
  }
}

const installFakeSocket = (): void => {
  FakeSocket.instances = []
  ;(globalThis as { WebSocket?: unknown }).WebSocket = FakeSocket
  ;(globalThis as { location?: unknown }).location = { origin: 'http://127.0.0.1:17500' }
}

const count = (facts: readonly string[], kind: string): number =>
  facts.filter(entry => entry === kind).length

const flushMicrotasks = async (): Promise<void> => {
  for (let index = 0; index < 50; index++) await Promise.resolve()
}

/** The Connection surface apply() sees when the service owns the mux. */
function generatedMuxConnection(): Record<string, unknown> {
  return {
    openWebSocket: (path: string) => new FakeSocket('ws://127.0.0.1:17500' + path),
    rpc: {},
    generation: { subscribe: () => () => {}, getSnapshot: () => undefined },
    registerGenerationSource: () => () => {},
    start: () => ({ stop: () => {} }),
    isLoopback: true,
    interactions: 'none',
  }
}

test('a generated stream uplink sends item and end frames on the mux', async () => {
  installFakeSocket()
  const client = new RemoteStreamMuxClient({ waitForReconnect: true })
  client.start()
  await flushMicrotasks()
  const socket = FakeSocket.instances[0]!
  socket.openNow()
  await flushMicrotasks()

  const controller = new AbortController()
  const uplink = new ClientUplinkQueue('probe/attach')
  const iterator = client.open(
    'probe/attach',
    { args: {} },
    controller.signal,
    uplink,
  )[Symbol.asyncIterator]()
  const opening = iterator.next()
  await flushMicrotasks()
  const streamId = socket.openStreamId()

  const item = { type: 'write', data: 'ls' }
  uplink.push(item)
  uplink.end()
  await flushMicrotasks()
  const frames = socket.sent.map(text => JSON.parse(text) as {
    type: string
    streamId?: string
    value?: unknown
  })
  assert.deepEqual(frames.map(frame => frame.type), ['open', 'item', 'end'],
    'the open frame precedes every queued uplink frame')
  assert.deepEqual(frames.filter(frame => frame.type === 'item'), [
    { type: 'item', streamId, value: item },
  ], 'send() reaches the wire as an item frame after the open frame')
  assert.deepEqual(frames.filter(frame => frame.type === 'end'), [
    { type: 'end', streamId },
  ], 'end() reaches the wire as the uplink half-close')

  socket.answerNow(streamId)
  assert.deepEqual(await opening, { value: { type: 'opened' }, done: false })
  await iterator.return?.(undefined)
  controller.abort()
  await client.close()
})

test('a generated handle drives the mux wire: open, then item/end, then cancel on dispose', async () => {
  // The seam the two focused suites miss: the REAL apply() service owns this mux,
  // so the generated handle's priming and disposal are observed on the wire.
  installFakeSocket()
  const { ctx, probe } = await mountProbe(generatedMuxConnection(), true)
  await flushMicrotasks()
  const socket = FakeSocket.instances[0]
  assert.ok(socket !== undefined, 'the service-owned mux must construct its socket through Connection.openWebSocket')
  socket.openNow()
  await flushMicrotasks()

  const frameTypes = (): string[] => socket.sent.map(text => (JSON.parse(text) as { type: string }).type)
  const handle = probe.attach('topic')
  handle.send({ type: 'write', data: 'ls' })
  handle.end()
  await flushMicrotasks()
  assert.deepEqual(frameTypes(), ['open', 'item', 'end'],
    'the primed open frame precedes the queued uplink frames, and end() half-closes after them')

  handle.dispose()
  await flushMicrotasks()
  const cancel = JSON.parse(socket.sent[socket.sent.length - 1] ?? '{}') as { type?: string; streamId?: string }
  assert.equal(cancel.type, 'cancel', 'dispose() cancels the logical stream instead of leaving it to the host')
  assert.equal(cancel.streamId, socket.openStreamId(), 'the cancel names the one logical stream the handle opened')
  await ctx.disposeAll()
  assert.equal(socket.readyState, FakeSocket.CLOSED, 'teardown closes the service-owned mux socket')
})

test('dispose from the delivered-item state cancels once and is idempotent', async () => {
  installFakeSocket()
  const { ctx, probe } = await mountProbe(generatedMuxConnection(), true)
  await flushMicrotasks()
  const socket = FakeSocket.instances[0]
  assert.ok(socket !== undefined)
  socket.openNow()
  await flushMicrotasks()

  const handle = probe.attach('topic')
  const iterator = handle[Symbol.asyncIterator]()
  await flushMicrotasks()
  const streamId = socket.openStreamId()
  socket.answerNow(streamId)
  assert.deepEqual(await iterator.next(), { value: { type: 'opened' }, done: false })

  // The handle is suspended at yield now: abort alone cannot reach the mux
  // finally there, so this is the state that pins dispose's downlink return.
  handle.dispose()
  await flushMicrotasks()
  const cancels = (): Array<{ type?: string; streamId?: string }> =>
    socket.sent.map(text => JSON.parse(text) as { type?: string; streamId?: string })
      .filter(frame => frame.type === 'cancel')
  assert.equal(cancels().length, 1, 'dispose sends one cancel from the yield state')
  assert.equal(cancels()[0]?.streamId, streamId, 'the cancel names the open logical stream')
  assert.deepEqual(await iterator.next(), { value: undefined, done: true })

  handle.dispose()
  await flushMicrotasks()
  assert.equal(cancels().length, 1, 'a second dispose must not duplicate the cancel')

  await ctx.disposeAll()
  assert.equal(socket.readyState, FakeSocket.CLOSED, 'teardown closes the service-owned mux socket')
})

test('a host terminal frame suppresses the dispose cancel', async () => {
  installFakeSocket()
  const { ctx, probe } = await mountProbe(generatedMuxConnection(), true)
  await flushMicrotasks()
  const socket = FakeSocket.instances[0]
  assert.ok(socket !== undefined)
  socket.openNow()
  await flushMicrotasks()

  const handle = probe.attach('topic')
  const iterator = handle[Symbol.asyncIterator]()
  await flushMicrotasks()
  const streamId = socket.openStreamId()
  socket.answerNow(streamId)
  assert.deepEqual(await iterator.next(), { value: { type: 'opened' }, done: false })
  socket.messageNow(JSON.stringify({ type: 'end', streamId }))
  assert.deepEqual(await iterator.next(), { value: undefined, done: true },
    'the host terminal frame ends the downlink')

  handle.dispose()
  await flushMicrotasks()
  const types = socket.sent.map(text => (JSON.parse(text) as { type?: string }).type)
  assert.equal(types.includes('cancel'), false, 'a terminal frame suppresses the cancel')
  await ctx.disposeAll()
  assert.equal(socket.readyState, FakeSocket.CLOSED, 'teardown closes the service-owned mux socket')
})

test('a socket that dies inside the heal interval is still replaced', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const client = new RemoteStreamMuxClient({ waitForReconnect: true })
  client.start()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 1, 'the first attempt must start')
  FakeSocket.instances[0].openNow()
  // Let the settled-open bookkeeping clear keepAlive before the death, exactly
  // as the real cadence does between open and a later close.
  await flushMicrotasks()
  // The death lands well inside REMOTE_STREAM_MAINTAIN_MIN_INTERVAL_MS: a one-shot
  // throttle would drop the heal entirely and park the mux.
  t.mock.timers.tick(20)
  FakeSocket.instances[0].dieNow()
  await flushMicrotasks()
  // runAll drains the freshly armed heal timer (and any re-arm the partially
  // elapsed interval needs) without depending on tick's nested-timer semantics.
  t.mock.timers.runAll()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 2, 'the mux must reschedule its own reconnect')
  await client.close()
})

test('an eager carrier that opens and dies in one turn recovers alongside a healthy source', async t => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const page = createPageRecovery()
  page.setFocus('healthy', 'healthy')
  const clients = ['healthy', 'weak'].map(id => {
    page.setRoute(id, id, 'ready')
    return new RemoteStreamMuxClient({
      basePath: '/' + id, waitForReconnect: true, admitCarrier: page.forSource(id, id).acquireCarrier,
    })
  })
  try {
    for (const client of clients) client.start()
    await flushMicrotasks()
    const [healthy, weak] = FakeSocket.instances
    healthy!.openNow()
    weak!.openNow()
    weak!.dieNow()
    await flushMicrotasks()
    t.mock.timers.tick(REMOTE_STREAM_MAINTAIN_MIN_INTERVAL_MS - 1)
    await flushMicrotasks()
    assert.equal(FakeSocket.instances.length, 2)
    t.mock.timers.tick(1)
    await flushMicrotasks()
    assert.equal(FakeSocket.instances.length, 3, 'the weak source gets one replacement at the first rung')
    assert.equal(FakeSocket.instances[2]!.url, weak!.url)
    assert.notEqual(healthy!.url, weak!.url)
    assert.equal(healthy!.readyState, FakeSocket.OPEN)
  } finally {
    await Promise.all(clients.map(client => client.close()))
  }
})

test('repeated startup shares both the eager attempt and its failure backoff', async t => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const client = new RemoteStreamMuxClient({ waitForReconnect: true })
  try {
    client.start()
    client.start()
    FakeSocket.instances[0]!.failNow()
    await flushMicrotasks()
    client.start()
    t.mock.timers.tick(REMOTE_STREAM_MAINTAIN_MIN_INTERVAL_MS * 2 - 1)
    await flushMicrotasks()
    assert.equal(FakeSocket.instances.length, 1)
    t.mock.timers.tick(1)
    await flushMicrotasks()
    assert.equal(FakeSocket.instances.length, 2)
  } finally {
    await client.close()
  }
})

test('a reconnect that fails before opening is retried', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const client = new RemoteStreamMuxClient({ waitForReconnect: true })
  client.start()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 1)
  FakeSocket.instances[0].openNow()
  // This case exercises a later close once the handshake has settled.
  await flushMicrotasks()
  t.mock.timers.tick(20)
  FakeSocket.instances[0].dieNow()
  await flushMicrotasks()
  t.mock.timers.runAll()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 2, 'the heal attempt must start')
  FakeSocket.instances[1].failNow()
  await flushMicrotasks()
  // The failed attempt earned the doubled cadence; the next timer still fires.
  t.mock.timers.runAll()
  await flushMicrotasks()
  assert.ok(FakeSocket.instances.length >= 3, 'a failed attempt must not end the recovery')
  await client.close()
})

test('close disposes the mux and stops the self-heal', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const client = new RemoteStreamMuxClient({ waitForReconnect: true })
  client.start()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 1)
  FakeSocket.instances[0].openNow()
  t.mock.timers.tick(20)
  FakeSocket.instances[0].dieNow()
  await client.close()
  await flushMicrotasks()
  t.mock.timers.tick(60_000)
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 1, 'a disposed mux must not keep reconnecting')
})

test('a handshake that never settles is abandoned on its own deadline', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const client = new RemoteStreamMuxClient({ waitForReconnect: true })
  client.start()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 1)
  const iterator = client.open('$events', { args: {} }, new AbortController().signal)
  const pending = iterator.next()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 1)
  // The socket never fires open/error/close. Without a handshake deadline the
  // waiting stream would park until the connection lane's readiness timeout
  // (15 s/45 s) — and no carrier error would ever reach its retry lane.
  t.mock.timers.tick(30_000)
  await assert.rejects(
    pending,
    (error: unknown) => error instanceof Error && error.name === 'RemoteStreamCarrierError',
  )
  await client.close()
  t.mock.timers.reset()
})

test('a lane-commanded reconnect does not widen the mux heal cadence', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const client = new RemoteStreamMuxClient({ waitForReconnect: true })
  client.start()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 1)
  // The connection lane restarts the socket while the FIRST attempt is still
  // connecting: that cancellation is not a connect failure.
  client.reconnect()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 2, 'reconnect must start a fresh attempt')
  FakeSocket.instances[1].failNow()
  await flushMicrotasks()
  // Base 1 s; ONE genuine failure doubles to 2 s — and the assertion is exact
  // now: no third attempt before 2 s, and one after it. A cancelled attempt that
  // widened the cadence would push the retry to 4 s and fail the first line.
  t.mock.timers.tick(REMOTE_STREAM_MAINTAIN_MIN_INTERVAL_MS * 2 - 1)
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 2, 'the cancelled attempt must not widen the cadence')
  t.mock.timers.tick(1)
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 3, 'a genuine failure must be retried at the doubled interval')
  await client.close()
})

test('a denied LANE rebuild is not rescheduled (no 60s carrier metronome)', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const facts: string[] = []
  const client = new RemoteStreamMuxClient({
    forensics: createStreamForensicsReporter({ dispatch: ({ kind }) => { facts.push(kind) } }),
    waitForReconnect: true,
  })
  client.start()
  await flushMicrotasks()
  FakeSocket.instances[0].openNow()
  await flushMicrotasks()

  // First lane reconnect is admitted and replaces the carrier.
  client.reconnect()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 2, 'first reconnect replaces the socket')
  FakeSocket.instances[1].openNow()
  await flushMicrotasks()

  // Second reconnect lands inside the one-rebuild 60s window: the reducer denies it.
  client.reconnect()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 2, 'the throttle must not replace immediately')
  assert.ok(facts.includes('carrier-throttled'), 'the denial is observable')

  // REGRESSION (design 27 §3.6): a lane request is a heuristic, not carrier evidence.
  // Re-arming this refusal is the 60s metronome — the deferred replacement fails the
  // live generation on the new socket, the lane retries inside the window, is refused,
  // and arms the next edge forever. Five windows later nothing may have been armed.
  t.mock.timers.tick(300_000)
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 2, 'a refused LANE request must not be rescheduled')
  assert.equal(facts.includes('carrier-throttle-expired'), false,
    'no deferred replacement may fire for a heuristic request')

  // The lane's next attempt needs no carrier: the window is free again, the guard never
  // touched the budget, so this request is ADMITTED and replaces the socket.
  client.reconnect()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 3,
    'the next lane edge is admitted once the window has freed')

  // And a logical stream still lands on the live socket (no reboot of the mux).
  FakeSocket.instances[2].openNow()
  await flushMicrotasks()
  const controller = new AbortController()
  const iterator = client.open('events', { args: {} }, controller.signal)[Symbol.asyncIterator]()
  const opening = iterator.next()
  await flushMicrotasks()
  const streamId = FakeSocket.instances[2].openStreamId()
  FakeSocket.instances[2].answerNow(streamId)
  assert.deepEqual(await opening, { value: { type: 'opened' }, done: false })
  await iterator.return?.(undefined)
  controller.abort()
  await client.close()
})

test('a denied opening expiry rebuild is retried at the carrier window edge', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const facts: string[] = []
  // kind|cause, so the refusal's REASON (not just its existence) is asserted below.
  const causes: string[] = []
  const client = new RemoteStreamMuxClient({
    forensics: createStreamForensicsReporter({ dispatch: ({ kind, cause }) => { facts.push(kind); causes.push(kind + '|' + cause) } }),
    waitForReconnect: true,
  })
  // Keep the deadline inside the rebuild window in this fixture so it exercises
  // the evidence refusal. Both intervals normally end together.
  Reflect.set(client, 'carrierEnv', { ...CARRIER_ENV, rebuildWindowMs: OPENING_TIMEOUT_MS + 30_000 })
  client.start()
  await flushMicrotasks()
  FakeSocket.instances[0].openNow()
  await flushMicrotasks()

  // Consume the one-rebuild budget so the next request is refused.
  client.reconnect()
  await flushMicrotasks()
  FakeSocket.instances[1].openNow()
  await flushMicrotasks()

  // A refused LANE request in the same window must not spend the evidence budget: the
  // guard returns before the per-socket latch is set, so the evidence arm below still
  // schedules. (This is the "shared latch" hazard the old shape had.)
  client.reconnect()
  await flushMicrotasks()
  assert.equal(count(facts, 'carrier-throttled'), 1, 'the lane refusal is observable')

  // One stream whose opening item never arrives on a socket that delivers no frame:
  // the opening deadline is real evidence, and the extended window refuses it.
  const controller = new AbortController()
  const iterator = client.open('hang', { args: {} }, controller.signal)[Symbol.asyncIterator]()
  void iterator.next().catch(() => {})
  await flushMicrotasks()
  t.mock.timers.tick(OPENING_TIMEOUT_MS)
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 2, 'an evidence refusal never replaces immediately')
  assert.equal(count(facts, 'carrier-throttled'), 2, 'the evidence-backed request is refused')

  // Check the exact boundary of the extended window.
  t.mock.timers.tick(29_999)
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 2, 'no replacement before the window edge')
  t.mock.timers.tick(1)
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 3, 'the replacement fires exactly at the window edge')
  assert.ok(facts.includes('carrier-throttle-expired'), 'the evidence-backed retry is observable')
  // The arm reports the reducer's VERDICT, not the caller's request: a frame-less
  // expiry is `socketNoFrame`, so the deferred retry is classified as evidence even if
  // `openingStall` were ever reclassified (design 14 §D4 / carrier REBUILD_REASON_KIND).
  assert.ok(causes.includes('carrier-throttle-expired|socketNoFrame'),
    'the deferred retry carries the verdict reason')
  assert.equal(causes.includes('carrier-throttle-expired|openingStall'), false,
    'the request-side literal must not leak into the arm')
  await client.close()
})

test('a denied teardownNoFrame rebuild is still retried at the 60s carrier window edge', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.mock.method(performance, 'now', () => Date.now())
  t.after(() => t.mock.timers.reset())
  const facts: string[] = []
  const client = new RemoteStreamMuxClient({
    forensics: createStreamForensicsReporter({ dispatch: ({ kind }) => { facts.push(kind) } }),
    waitForReconnect: true,
  })
  client.start()
  await flushMicrotasks()
  FakeSocket.instances[0].openNow()
  await flushMicrotasks()

  // Consume the one-rebuild budget.
  client.reconnect()
  await flushMicrotasks()
  FakeSocket.instances[1].openNow()
  await flushMicrotasks()

  // A stream that never sees a frame is torn down by its consumer after the silent
  // floor: that is the teardown evidence leg, whose refusal must still be rescheduled.
  const controller = new AbortController()
  const iterator = client.open('teardown', { args: {} }, controller.signal)[Symbol.asyncIterator]()
  void iterator.next().catch(() => {})
  await flushMicrotasks()
  t.mock.timers.tick(SILENT_TEARDOWN_MIN_MS)
  await flushMicrotasks()
  // Abort (not return()): the generator is suspended in inbox.next(), where return()
  // cannot run the finally; the abort listener settles the episode.
  controller.abort()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 2, 'the teardown evidence does not replace immediately')
  assert.ok(facts.includes('carrier-throttled'), 'the teardown refusal is observable')

  t.mock.timers.tick(60_000 - SILENT_TEARDOWN_MIN_MS - 1)
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 2, 'no replacement before the window edge')
  t.mock.timers.tick(1)
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 3, 'the teardown evidence fires at the window edge')
  assert.ok(facts.includes('carrier-throttle-expired'), 'the teardown retry is observable')
  await client.close()
})

test('a closed socket bypasses the rebuild window instead of being throttled', async (t) => {
  installFakeSocket()
  const facts: string[] = []
  const client = new RemoteStreamMuxClient({
    forensics: createStreamForensicsReporter({ dispatch: ({ kind }) => { facts.push(kind) } }),
    waitForReconnect: true,
  })
  client.start()
  await flushMicrotasks()
  FakeSocket.instances[0].openNow()
  await flushMicrotasks()
  // First lane reconnect consumes the one-per-window rebuild budget.
  client.reconnect()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 2)
  FakeSocket.instances[1].openNow()
  await flushMicrotasks()
  // The replacement dies, then the lane asks again inside the 60s window. A
  // closed socket must bypass the reducer, not be swallowed as throttled.
  FakeSocket.instances[1].dieNow()
  await flushMicrotasks()
  client.reconnect()
  await flushMicrotasks()
  assert.ok(FakeSocket.instances.length >= 3, 'a closed carrier is replaced immediately')
  assert.equal(facts.includes('carrier-throttled'), false, 'closed bypass never reports throttled')
  assert.ok(facts.includes('carrier-rebuild-bypass'), 'the bypass is visible in the forensics trace')
  await client.close()
})

test('a burst of non-open lane reconnects does not cancel the in-flight attempt repeatedly', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const client = new RemoteStreamMuxClient({ waitForReconnect: true })
  client.start()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 1)
  client.reconnect()
  client.reconnect()
  client.reconnect()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 2, 'the first reconnect replaces; the same-tick burst is debounced')
  await client.close()
})

test('the burst guard spans the CONNECTING window (macrotask gap), not just one tick', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const client = new RemoteStreamMuxClient({ waitForReconnect: true })
  client.start()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 1)
  // First reconnect replaces the connecting attempt: the replacement is now ALSO
  // connecting (this.socket stays undefined until open).
  client.reconnect()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 2)
  // 1ms later, still inside the 50ms window: a second replace would cancel the
  // fresh attempt for no gain. Before the fix this produced a third attempt.
  t.mock.timers.tick(1)
  client.reconnect()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 2, 'a reconnect 1ms apart stays debounced while CONNECTING')
  // Past the window the NEXT reconnect is honoured again.
  t.mock.timers.tick(60)
  client.reconnect()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 3, 'the window expires and recovery continues')
  await client.close()
})

test('a synchronous socket construction failure still recovers', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  let attempts = 0
  class ThrowingSocket {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSING = 2
    static readonly CLOSED = 3
    constructor() {
      attempts += 1
      throw new Error('constructor refused')
    }
  }
  ;(globalThis as { WebSocket?: unknown }).WebSocket = ThrowingSocket
  const client = new RemoteStreamMuxClient({ waitForReconnect: true })
  // A constructor throw must not escape into the caller (an uncaught throw inside
  // the heal timer would kill recovery silently) and must still schedule retries.
  assert.doesNotThrow(() => { client.start() }, 'a construction failure must not escape the mux')
  await flushMicrotasks()
  assert.equal(attempts, 1)
  // One wide tick covers whichever cadence the failed attempt earned.
  t.mock.timers.tick(REMOTE_STREAM_MAINTAIN_MAX_INTERVAL_MS)
  await flushMicrotasks()
  assert.ok(attempts >= 2, 'recovery must keep retrying after a construction failure')
  await client.close()
})

test('a synchronous construction failure is an ordinary carrier loss, never a socket loss', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  let attempts = 0
  class ThrowingSocket {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSING = 2
    static readonly CLOSED = 3
    constructor() {
      attempts += 1
      throw new Error('constructor refused')
    }
  }
  ;(globalThis as { WebSocket?: unknown }).WebSocket = ThrowingSocket
  // A LIVE generation makes the classification observable: a socket loss would record
  // this snapshot as the lost generation and park the retry lane on the 30 s stale wait,
  // while an ordinary carrier failure reopens on attempt 1 at once.
  const source = switchableGeneration()
  const failures: Error[] = []
  const client = new RemoteStreamMuxClient({
    waitForReconnect: true,
    generation: () => source.generation.getSnapshot(),
  })
  client.start()
  let opens = 0
  const stream = new RemoteStream(source, {
    name: 'session/follow',
    open: (signal) => {
      opens += 1
      return client.open('session/follow', {}, signal)
    },
    ended: () => new Error('ended'),
    carrierFailed: (error: Error) => { failures.push(error) },
  })
  void stream[Symbol.asyncIterator]().next().catch(() => undefined)
  await flushMicrotasks()
  assert.equal(attempts, 1)
  const failure = failures[0]
  assert.ok(failure instanceof RemoteStreamCarrierError, 'a construction failure is a carrier failure')
  assert.ok(!(failure instanceof RemoteStreamSocketLostError),
    'no physical socket existed, so it must not enter the lost-generation gate')
  assert.equal(opens, 2, 'a live generation reopens at once instead of waiting 30 s for a lost generation')
  await stream.dispose()
  await client.close()
})

test('an initial connect failure is a socket loss carrying the stale generation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  installFakeSocket()
  const source = switchableGeneration()
  const client = new RemoteStreamMuxClient({
    waitForReconnect: true,
    generation: () => source.generation.getSnapshot(),
  })
  client.start()
  const opening = client.open('session/follow', {}, new AbortController().signal).next()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 1, 'the first connect attempt is in flight')
  FakeSocket.instances[0].failNow()
  await assert.rejects(opening, (error: unknown) => error instanceof RemoteStreamSocketLostError
    && error.lostGeneration === source.generation.getSnapshot())
  await client.close()
})

test('a silent socket is REPLACED when an opening item times out on it', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const facts: Array<{ kind: string; cause: string }> = []
  const client = new RemoteStreamMuxClient({ basePath: '', forensics: createStreamForensicsReporter({ dispatch: ({ kind, cause }) => { facts.push({ kind, cause }) } }), waitForReconnect: true })
  client.start()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 1)
  FakeSocket.instances[0].openNow()
  await flushMicrotasks()
  const iterator = client.open('session/follow', { args: {} }, new AbortController().signal)
  const pending = iterator.next()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 1, 'no replacement happens before the deadline')
  t.mock.timers.tick(OPENING_TIMEOUT_MS)
  await assert.rejects(
    pending,
    (error: unknown) => error instanceof Error && error.name === 'RemoteStreamCarrierError',
  )
  // Re-issuing the request is only a cure while the socket still delivers: a socket
  // that stayed silent through the whole window is dead, so the mux must drop it and
  // start a fresh attempt.
  assert.equal(FakeSocket.instances.length, 2, 'the silent socket must be replaced at once')
  assert.equal(FakeSocket.instances[0].readyState, FakeSocket.CLOSED)
  // P5/P3: the executor records the reducer's decision when it executes it, and the
  // caller labels the evidence afterwards — so `carrier-rebuild` precedes the label.
  // R2: every expiry publishes the ONE non-terminal `opening-timeout` diagnostic; the
  // retired F1 verdict names have no successor.
  assert.deepEqual(facts.map(fact => fact.kind), ['opening-timeout', 'carrier-rebuild', 'socket-silent'])
  await client.close()
  t.mock.timers.reset()
})

test('a logical stream torn down on a socket that never delivered a frame replaces it', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.mock.method(performance, 'now', () => Date.now())
  const facts: Array<{ kind: string; cause: string }> = []
  const client = new RemoteStreamMuxClient({ basePath: '', forensics: createStreamForensicsReporter({ dispatch: ({ kind, cause }) => { facts.push({ kind, cause }) } }), waitForReconnect: true })
  client.start()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 1)
  FakeSocket.instances[0].openNow()
  await flushMicrotasks()
  const controller = new AbortController()
  const iterator = client.open('session/follow', { args: {} }, controller.signal)
  const pending = iterator.next()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 1, 'nothing is replaced while the stream is live')
  // The journal watchdog aborts its sibling follow at 20 s — BEFORE the opening
  // deadline can fire — so that abort is the only teardown signal this attempt gets.
  // A socket that delivered nothing for the whole life of the stream is dead even
  // though no opening deadline ever expired; the teardown must escalate it exactly
  // like the deadline path does, or an already-open session keeps a dead carrier
  // until the transport watchdog (http ~120 s / ssh ~300 s) notices.
  t.mock.timers.tick(20_000)
  controller.abort(new Error('sibling probe gave up'))
  await pending.then(
    () => { throw new Error('the torn-down stream must reject') },
    () => undefined,
  )
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 2, 'the silent socket must be replaced on teardown')
  assert.equal(FakeSocket.instances[0].readyState, FakeSocket.CLOSED)
  assert.deepEqual(facts.map(fact => fact.kind), ['carrier-rebuild', 'socket-silent'])
  await client.close()
  t.mock.timers.reset()
})
test('a slow opening on a live socket has a bounded monotonic deadline', async (t) => {
  installFakeSocket()
  const client = new RemoteStreamMuxClient({ waitForReconnect: true })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let elapsed = 0
  let wallClock = 0
  t.mock.method(performance, 'now', () => elapsed)
  t.mock.method(Date, 'now', () => wallClock)
  t.after(() => client.close())
  client.start()
  await flushMicrotasks()
  const socket = FakeSocket.instances[0]
  socket.openNow()
  await flushMicrotasks()

  const first = client.open('session/follow', { args: {} }, new AbortController().signal)
  const opening = observe(first.next())
  await flushMicrotasks()
  socket.deliverNow()
  wallClock += 120_000
  elapsed = OPENING_TIMEOUT_MS - 1
  t.mock.timers.tick(elapsed)
  await flushMicrotasks()
  assert.equal(opening.read(), PENDING)
  assert.deepEqual(socket.sent.map(frame => JSON.parse(frame).type), ['open'])
  elapsed += 1
  t.mock.timers.tick(1)
  await flushMicrotasks()
  const timeout = asError(opening.read())
  assert.equal(timeout.name, 'RemoteStreamOpeningTimeoutError')
  assert.match(timeout.message, /within 60000ms/u)
  assert.deepEqual(socket.sent.map(frame => JSON.parse(frame).type), ['open', 'cancel'])
  assert.equal(FakeSocket.instances.length, 1)
})

test('a live-carrier opening timeout retries only that logical stream', async (t) => {
  installFakeSocket()
  const client = new RemoteStreamMuxClient({ waitForReconnect: true })
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => client.close())
  client.start()
  await flushMicrotasks()
  const socket = FakeSocket.instances[0]
  socket.openNow()
  await flushMicrotasks()

  const lifetime = new AbortController()
  const sibling = client.open('$events', { args: {} }, lifetime.signal)
  const siblingOpening = sibling.next()
  const failureReports: Error[] = []
  const openingTimeouts: Error[] = []
  const stream = new RemoteStream({
    generation: { getSnapshot: () => undefined, subscribe: () => () => {} },
  }, {
    name: 'fixture journal',
    open: signal => client.open('session/follow', { args: {} }, signal),
    ended: () => new Error('unexpected end'),
    carrierFailed: error => { failureReports.push(error) },
    openingTimedOut: error => { openingTimeouts.push(error) },
  })
  t.after(async () => { lifetime.abort(); await stream.dispose() })
  const journal = stream[Symbol.asyncIterator]()
  const opening = journal.next()
  void opening.catch(() => {})
  await flushMicrotasks()
  const siblingId = socket.openStreamId(0)
  socket.answerNow(siblingId)
  await siblingOpening

  for (let attempt = 0; attempt < 2; attempt++) {
    const received = sibling.next()
    socket.messageNow(JSON.stringify({ type: 'item', streamId: siblingId, value: attempt }))
    assert.deepEqual(await received, { done: false, value: attempt })
    t.mock.timers.tick(OPENING_TIMEOUT_MS)
    await flushMicrotasks()
    assert.equal(openingTimeouts.length, attempt + 1)
    assert.equal(openingTimeouts[attempt]?.name, 'RemoteStreamOpeningTimeoutError')
    t.mock.timers.tick(250)
    await flushMicrotasks()
    assert.equal(FakeSocket.instances.length, 1)
    assert.equal(socket.sent.filter(frame => JSON.parse(frame).type === 'open').length, 3 + attempt)
  }
  socket.answerNow(socket.lastOpenStreamId())
  assert.equal((await opening).value?.generation, 3)
  assert.deepEqual(failureReports, [])
  await sibling.return(undefined)
})

/** Sentinel for an iterator step that has not settled yet. */
const PENDING = Symbol('pending')

/**
 * Attach a settling observer to one pending iterator step. The outcome is readable
 * after `flushMicrotasks()`; a step that is still parked stays {@link PENDING}, so a
 * broken escalation fails the assertion instead of hanging the suite.
 * @param pending - the pending `iterator.next()` call.
 * @returns the outcome reader.
 */
function observe(pending: Promise<unknown>): { read(): unknown } {
  let outcome: unknown = PENDING
  void pending.then(
    (value) => { outcome = value },
    (error: unknown) => { outcome = error },
  )
  return { read: () => outcome }
}

/** A settled failure, or a hard test failure when the step did not fail at all. */
function asError(outcome: unknown): Error {
  assert.ok(outcome instanceof Error, 'expected the step to fail with an Error')
  return outcome
}

/** The carrier-error message must name the single-tier deadline the stream was given. */
function deadlineError(ms: number): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof Error
    && error.name === 'RemoteStreamCarrierError'
    && error.message.includes('within ' + String(ms) + 'ms')
}

// ---------------------------------------------------------------------------
// The teardown escalation's TWO bounds (design 14 §D4). The positive case
// — the journal watchdog's sibling probe aborting at 20 s, before the opening
// deadline — is the test above; these pin the guards that keep the same evidence from
// churning a healthy carrier: a minimum life, and zero frames on the socket.
// ---------------------------------------------------------------------------

test('a stream aborted inside the evidence window never judges the socket', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.mock.method(performance, 'now', () => Date.now())
  const facts: Array<{ kind: string; cause: string }> = []
  const client = new RemoteStreamMuxClient({ basePath: '', forensics: createStreamForensicsReporter({ dispatch: ({ kind, cause }) => { facts.push({ kind, cause }) } }), waitForReconnect: true })
  client.start()
  await flushMicrotasks()
  FakeSocket.instances[0].openNow()
  await flushMicrotasks()
  const deadline = new AbortController()
  const iterator = client.open('session/follow', { args: {} }, deadline.signal)
  const pending = iterator.next()
  await flushMicrotasks()
  // A consumer that gives up inside the evidence window (a session switch, an
  // aborted unary-style read) must not churn a carrier that may simply be young.
  t.mock.timers.tick(SILENT_TEARDOWN_MIN_MS - 1)
  deadline.abort(new Error('consumer gave up'))
  await assert.rejects(pending)
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 1, 'a young stream must not replace the socket')
  assert.deepEqual(facts, [])
  await client.close()
  t.mock.timers.reset()
})

test('a teardown on a socket that delivered a frame in the meantime leaves it alone', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.mock.method(performance, 'now', () => Date.now())
  const facts: Array<{ kind: string; cause: string }> = []
  const client = new RemoteStreamMuxClient({ basePath: '', forensics: createStreamForensicsReporter({ dispatch: ({ kind, cause }) => { facts.push({ kind, cause }) } }), waitForReconnect: true })
  client.start()
  await flushMicrotasks()
  FakeSocket.instances[0].openNow()
  await flushMicrotasks()
  const deadline = new AbortController()
  const iterator = client.open('session/follow', { args: {} }, deadline.signal)
  const pending = iterator.next()
  await flushMicrotasks()
  // Any frame on the socket — here for another stream — is liveness evidence.
  t.mock.timers.tick(10_000)
  FakeSocket.instances[0].deliverNow()
  t.mock.timers.tick(10_000)
  deadline.abort(new Error('journal stall probe deadline'))
  await assert.rejects(pending)
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 1, 'a socket that served another stream is alive')
  assert.deepEqual(facts, [])
  await client.close()
  t.mock.timers.reset()
})

test('replacing a silent socket fails EVERY logical stream, not only the timed-out one', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const client = new RemoteStreamMuxClient({ waitForReconnect: true })
  client.start()
  await flushMicrotasks()
  FakeSocket.instances[0].openNow()
  await flushMicrotasks()
  const first = client.open('session/follow', { args: { a: 1 } }, new AbortController().signal)
  const firstSeen = observe(first.next())
  await flushMicrotasks()
  // The sibling opens 25 s later, so its own deadline cannot fire in the same
  // tick: any failure it observes here can only come from the replacement.
  t.mock.timers.tick(25_000)
  const second = client.open('$events', { args: { b: 2 } }, new AbortController().signal)
  const secondSeen = observe(second.next())
  await flushMicrotasks()
  t.mock.timers.tick(OPENING_TIMEOUT_MS - 25_000)
  await flushMicrotasks()
  assert.ok(
    deadlineError(OPENING_TIMEOUT_MS)(firstSeen.read()),
    'the timed-out stream reaches its retry lane',
  )
  const secondError = asError(secondSeen.read())
  assert.equal(secondError.name, 'RemoteStreamCarrierError')
  assert.ok(
    !secondError.message.includes('delivered no opening item'),
    'the sibling was failed BY the replacement, not by its own deadline',
  )
  assert.equal(FakeSocket.instances.length, 2, 'the silent socket is replaced exactly once')
  await client.close()
  t.mock.timers.reset()
})

test('an open frame is refused when the socket was replaced before the send', async () => {
  installFakeSocket()
  const client = new RemoteStreamMuxClient({ waitForReconnect: true })
  client.start()
  await flushMicrotasks()
  FakeSocket.instances[0].openNow()
  await flushMicrotasks()
  const iterator = client.open('$events', { args: {} }, new AbortController().signal)
  const pending = iterator.next()
  // The waiter already resolved with socket 1; the lane restarts before the
  // continuation runs. RFC 6455 would DISCARD the open frame on a CLOSED socket
  // (only CONNECTING throws), so the guard must turn it into a carrier failure.
  client.reconnect()
  await assert.rejects(
    pending,
    (error: unknown) => error instanceof Error
      && error.name === 'RemoteStreamCarrierError'
      && error.message.includes('replaced before its open frame'),
  )
  assert.equal(FakeSocket.instances.length, 2, 'the replacement attempt must still start')
  await client.close()
})

test('a pre-send refusal is a socket loss: the replacement waits for the next generation', async (t) => {
  installFakeSocket()
  const source = switchableGeneration()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  let client: RemoteStreamMuxClient | undefined
  try {
    const answering = await startAnsweringMux(source, { generationRecovery: true })
    client = answering.client
    const mux = answering.client
    const lostGeneration = source.generation.getSnapshot()
    const failures: Error[] = []
    const stream = startRemoteStream(
      source,
      signal => mux.open('session/follow', {}, signal),
      { carrierFailed: (error: Error) => { failures.push(error) } },
    )
    // The waiter already resolved against the live socket; the lane replaces it before the
    // opening frame is written. The pre-send refusal must carry the replaced socket's
    // generation, exactly like every other physical loss, or the retry lane would re-issue
    // the opening item on the replacement ahead of that generation's readiness item.
    mux.reconnect()
    await flushMicrotasks()
    assert.equal(failures.length, 1, 'the refused opening reaches the retry lane')
    const refusal = failures[0]!
    assert.ok(refusal instanceof RemoteStreamSocketLostError, 'a pre-send refusal is a socket loss')
    assert.equal(refusal.lostGeneration, lostGeneration, 'the refusal records the replaced socket generation')
    const replacement = FakeSocket.instances[1]!
    replacement.openNow()
    await flushMicrotasks()
    assert.equal(openFrameCount(replacement), 0, 'no reopen while the lost generation is still current')
    source.set({ id: 2, host: { home: '/h2' } })
    await flushMicrotasks()
    assert.equal(openFrameCount(replacement), 1, 'the replacement generation releases exactly one reopen')
    await stream.dispose()
  } finally {
    await client?.close()
  }
})

/* ---------------------------------------------------------------------------
 * The self-heal cadence resets only on recovery EVIDENCE. A bare open (a
 * listener that accepts and immediately drops) or a lane-driven replacement is
 * not evidence; a delivered frame or a socket that outlives the stability window
 * is. These tests drive the REAL mux on a virtual clock and pin the exact rungs,
 * so removing either evidence arm makes them red (a negative control removes the
 * gate and the first test fails here).
 * ------------------------------------------------------------------------- */

/**
 * Drive the mux to "two failed attempts behind it, third socket OPEN and
 * frame-less": the cadence has doubled to 2 s, so a reset is observable.
 * @param t - test context owning the virtual clock.
 * @returns the live client and the third (open) socket.
 */
async function openThirdAttemptWithWidenedCadence(
  t: TestContext,
): Promise<{ client: RemoteStreamMuxClient; socket: FakeSocket }> {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const client = new RemoteStreamMuxClient({ waitForReconnect: true })
  client.start()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 1)
  // A frame-less OPEN that dies at once: no reset, the heal rung is the base 1 s.
  FakeSocket.instances[0].openNow()
  await flushMicrotasks()
  FakeSocket.instances[0].dieNow()
  await flushMicrotasks()
  t.mock.timers.tick(REMOTE_STREAM_MAINTAIN_MIN_INTERVAL_MS)
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 2)
  // One genuine pre-open failure doubles the rung to 2 s.
  FakeSocket.instances[1].failNow()
  await flushMicrotasks()
  t.mock.timers.tick(REMOTE_STREAM_MAINTAIN_MIN_INTERVAL_MS * 2)
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 3)
  return { client, socket: FakeSocket.instances[2] }
}

test('an open socket that never delivered a frame does not reset the self-heal cadence', async (t) => {
  const { client, socket } = await openThirdAttemptWithWidenedCadence(t)
  t.after(() => t.mock.timers.reset())
  // An accept-then-drop path completes the handshake and dies with zero frames. That is
  // exactly the flapping shape the widening exists for: resetting here would reconnect at
  // the 1 s floor forever (the regression this gate removes).
  socket.openNow()
  await flushMicrotasks()
  socket.dieNow()
  await flushMicrotasks()
  t.mock.timers.tick(REMOTE_STREAM_MAINTAIN_MIN_INTERVAL_MS * 2 - 1)
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 3, 'a frame-less open must NOT reset the widened cadence')
  t.mock.timers.tick(1)
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 4, 'the doubled rung stays the retry pace')
  await client.close()
})

test('a delivered frame on the new socket resets the self-heal cadence', async (t) => {
  const { client, socket } = await openThirdAttemptWithWidenedCadence(t)
  t.after(() => t.mock.timers.reset())
  // One frame on ANY logical stream proves the socket is serving this page.
  socket.openNow()
  await flushMicrotasks()
  socket.deliverNow()
  await flushMicrotasks()
  socket.dieNow()
  await flushMicrotasks()
  t.mock.timers.tick(REMOTE_STREAM_MAINTAIN_MIN_INTERVAL_MS - 1)
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 3, 'the next attempt must wait the base rung')
  t.mock.timers.tick(1)
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 4, 'a frame is recovery evidence: the cadence is back to base')
  await client.close()
})

test('a socket that outlives the stability window resets the cadence when it is lost', async (t) => {
  const { client, socket } = await openThirdAttemptWithWidenedCadence(t)
  t.after(() => t.mock.timers.reset())
  // No frame at all: the sole evidence is the OPEN socket living past the window.
  socket.openNow()
  await flushMicrotasks()
  t.mock.timers.tick(REMOTE_STREAM_STABLE_CARRIER_MIN_MS)
  await flushMicrotasks()
  socket.dieNow()
  await flushMicrotasks()
  // The rung was reset to 1 s AND 30 s have elapsed since the attempt started, so the
  // replacement starts at once; the NEXT failure proves which rung survived.
  assert.equal(FakeSocket.instances.length, 4, 'the stable socket is replaced immediately')
  FakeSocket.instances[3].failNow()
  await flushMicrotasks()
  t.mock.timers.tick(REMOTE_STREAM_MAINTAIN_MIN_INTERVAL_MS * 2 - 1)
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 4, 'with the lifetime reset the failure doubles 1 s -> 2 s')
  t.mock.timers.tick(1)
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 5, 'without the reset this retry would have waited 4 s')
  await client.close()
})

test('one carrier loss waits for a new generation before spreading the first reopens', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  // ONE lane replacement fails BOTH logical streams in the same tick. Attempt 1 has no
  // backoff, so without the per-stream spread both would re-issue together; the injected
  // draws (0.2 / 0.8 of the 250 ms bound) put them at 50 ms and 200 ms.
  const draws = [0.2, 0.8]
  const originalGeneration = { id: 1, host: { home: '/fixture' } }
  let current: typeof originalGeneration | undefined = originalGeneration
  const listeners = new Set<() => void>()
  const generation = {
    getSnapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const client = new RemoteStreamMuxClient({
    waitForReconnect: true,
    generation: generation.getSnapshot,
    random: () => draws.shift() ?? 0,
  })
  client.start()
  await flushMicrotasks()
  const original = FakeSocket.instances[0]
  assert.ok(original !== undefined)
  original.openNow()
  await flushMicrotasks()

  const createStream = (): RemoteStream<unknown> => new RemoteStream({ generation }, {
    name: 'session/follow',
    open: signal => client.open('session/follow', { args: {} }, signal),
    ended: () => new Error('ended'),
  })
  const streamA = createStream()
  const streamB = createStream()
  const first = streamA[Symbol.asyncIterator]()
  const second = streamB[Symbol.asyncIterator]()
  const firstItem = first.next()
  void second.next().catch(() => undefined)
  await flushMicrotasks()
  const opensOn = (socket: FakeSocket): number =>
    socket.sent.filter(frame => frame.includes('"type":"open"')).length
  assert.equal(opensOn(original), 2, 'both logical streams opened on the original socket')
  original.answerNow(original.openStreamId())
  const item = await firstItem
  assert.ok(!item.done)
  item.value.accept()
  void first.next().catch(() => undefined)
  await flushMicrotasks()

  client.reconnect()
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 2, 'the lane replacement starts a fresh attempt at once')
  const replacement = FakeSocket.instances[1]
  assert.ok(replacement !== undefined)
  replacement.openNow()
  await flushMicrotasks()

  assert.equal(item.value.signal.aborted, true, 'the old item must expire before readiness')
  assert.equal(listeners.size, 2, 'both streams wait while the lost generation is still published')
  t.mock.timers.tick(500)
  await flushMicrotasks()
  assert.equal(opensOn(replacement), 0, 'no reopening while the stale snapshot is published')
  current = undefined
  for (const listener of listeners) listener()
  await flushMicrotasks()
  assert.equal(listeners.size, 2)
  current = { id: 2, host: originalGeneration.host }
  for (const listener of listeners) listener()
  await flushMicrotasks()
  assert.equal(listeners.size, 0)
  assert.equal(opensOn(replacement), 0)
  t.mock.timers.tick(49)
  await flushMicrotasks()
  assert.equal(opensOn(replacement), 0, 'no reopen before the first stream\'s spread')
  t.mock.timers.tick(1)
  await flushMicrotasks()
  assert.equal(opensOn(replacement), 1, 'the first stream reopens at its own 50 ms')
  t.mock.timers.tick(149)
  await flushMicrotasks()
  assert.equal(opensOn(replacement), 1, 'the second stream does not follow the first')
  t.mock.timers.tick(1)
  await flushMicrotasks()
  assert.equal(opensOn(replacement), 2, 'the second stream reopens at its own 200 ms')

  // Dispose through RemoteStream (its lifetime abort releases the generation); calling
  // return() on the outer iterator directly would queue behind the pending source read.
  await streamA.dispose()
  await streamB.dispose()
  await client.close()
})

/** A failing stream and a generation source that can flap during a fixed 100 ms spread. */
function jitteredReopen(t: TestContext, initial: 'ready' | 'stale') {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stale = { id: 1, host: { home: '/fixture' } }
  let current: typeof stale | undefined = initial === 'ready' ? { ...stale, id: 2 } : stale
  const listeners = new Set<() => void>()
  const generation = {
    getSnapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  let opens = 0
  const stream = new RemoteStream({ generation }, {
    name: 'session/follow',
    async *open() {
      if (++opens === 1) {
        const loss = new RemoteStreamSocketLostError('socket failed', stale)
        loss.reopenJitterMs = 100
        throw loss
      }
      yield 'fresh'
    },
    ended: () => new Error('ended'),
  })
  t.after(() => stream.dispose())
  return {
    result: stream[Symbol.asyncIterator]().next(),
    get opens() { return opens },
    get waiting() { return listeners.size },
    publish(id: number | undefined) {
      current = id === undefined ? undefined : { ...stale, id }
      for (const listener of listeners) listener()
    },
  }
}

test('a replacement lost during reopen jitter cannot release the request ahead of readiness', async t => {
  const retry = jitteredReopen(t, 'ready')
  await flushMicrotasks()
  for (const id of [3, 4]) {
    retry.publish(undefined)
    t.mock.timers.tick(100)
    await flushMicrotasks()
    assert.equal(retry.opens, 1)
    assert.equal(retry.waiting, 1)
    retry.publish(id)
    await flushMicrotasks()
  }
  t.mock.timers.tick(100)
  await flushMicrotasks()
  assert.equal(retry.opens, 2)
  assert.equal(retry.waiting, 0)
  assert.equal((await retry.result).value.value, 'fresh')
})

test('a short-lived ready generation cannot extend the original retry deadline', async t => {
  const retry = jitteredReopen(t, 'stale')
  await flushMicrotasks()
  t.mock.timers.tick(REMOTE_STREAM_NO_GENERATION_WAIT_MAX_MS - 150)
  retry.publish(2)
  await flushMicrotasks()
  retry.publish(undefined)
  t.mock.timers.tick(149)
  await flushMicrotasks()
  assert.equal(retry.opens, 1)
  assert.equal(retry.waiting, 1)
  t.mock.timers.tick(1)
  await flushMicrotasks()
  assert.equal(retry.opens, 2)
  assert.equal(retry.waiting, 0)
  assert.equal((await retry.result).value.value, 'fresh')
})

test('a late socket loss preserves the immediate retry for the next isolated failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const old = { id: 1, host: { home: '/fixture' } }
  const ready = { ...old, id: 2 }
  const generation = {
    getSnapshot: () => ready,
    subscribe() { throw new Error('the replacement is already live') },
  }
  let opens = 0
  const stream = new RemoteStream({ generation }, {
    name: 'session/follow',
    async *open() {
      if (++opens === 1) throw new RemoteStreamSocketLostError('late socket failure', old)
      if (opens === 2) throw new RemoteStreamCarrierError('one isolated failure')
      yield 'fresh'
    },
    ended: () => new Error('ended'),
  })
  t.after(() => stream.dispose())
  const result = stream[Symbol.asyncIterator]().next()
  await flushMicrotasks()
  assert.equal(opens, 3, 'no backoff timer should be needed')
  assert.equal((await result).value.value, 'fresh')
})

test('restart and disposal can interrupt a wait for a replacement generation', async () => {
  const stale = { id: 1, host: { home: '/fixture' } }
  let listeners = 0
  let opens = 0
  const generation = {
    getSnapshot: () => stale,
    subscribe() {
      listeners++
      return () => { listeners-- }
    },
  }
  const stream = new RemoteStream({ generation }, {
    name: 'session/follow',
    async *open() {
      opens++
      throw new RemoteStreamSocketLostError('socket closed', stale)
    },
    ended: () => new Error('ended'),
  })
  const pending = stream[Symbol.asyncIterator]().next()
  await flushMicrotasks()
  assert.equal(listeners, 1)
  stream.restart()
  await flushMicrotasks()
  assert.equal(opens, 2)
  assert.equal(listeners, 1, 'restart replaces the generation subscription')
  await stream.dispose()
  assert.equal((await pending).done, true)
  assert.equal(listeners, 0)
})

test('consecutive genuine failures double the self-heal cadence up to its cap', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const client = new RemoteStreamMuxClient({ waitForReconnect: true })
  client.start()
  await flushMicrotasks()
  FakeSocket.instances[0].openNow()
  await flushMicrotasks()
  FakeSocket.instances[0].dieNow()
  await flushMicrotasks()
  /**
   * Advance to the next attempt and fail it: the cadence doubles once per genuine
   * failure, so attempt N+1 must start exactly at the expected interval.
   * @param expectedMs - the interval the failed attempt before it earned.
   * @param index - index of the attempt instance that must appear.
   */
  const nextAttempt = async (expectedMs: number, index: number): Promise<void> => {
    t.mock.timers.tick(expectedMs - 1)
    await flushMicrotasks()
    assert.equal(FakeSocket.instances.length, index, 'attempt ' + String(index + 1) + ' must not start before ' + String(expectedMs) + 'ms')
    t.mock.timers.tick(1)
    await flushMicrotasks()
    assert.equal(FakeSocket.instances.length, index + 1, 'attempt ' + String(index + 1) + ' must start after ' + String(expectedMs) + 'ms')
    FakeSocket.instances[index].failNow()
    await flushMicrotasks()
  }
  await nextAttempt(REMOTE_STREAM_MAINTAIN_MIN_INTERVAL_MS, 1)
  await nextAttempt(REMOTE_STREAM_MAINTAIN_MIN_INTERVAL_MS * 2, 2)
  await nextAttempt(REMOTE_STREAM_MAINTAIN_MIN_INTERVAL_MS * 4, 3)
  await nextAttempt(REMOTE_STREAM_MAINTAIN_MIN_INTERVAL_MS * 8, 4)
  // Doubling stops at the ceiling: 8 s → 16 s would exceed it.
  await nextAttempt(REMOTE_STREAM_MAINTAIN_MAX_INTERVAL_MS, 5)
  await nextAttempt(REMOTE_STREAM_MAINTAIN_MAX_INTERVAL_MS, 6)
  await client.close()
  t.mock.timers.reset()
})

/* ---- the single-consumer Remote stream's bounded retry lane ---- */

/** Observable generation source whose object identity changes on demand. The
 *  optional initial value lets a parked-lane fixture start with no generation
 *  (null, not undefined: an explicit undefined would re-trigger the default). */
function switchableGeneration(
  initial: { id: number; host: { home: string } } | null = { id: 1, host: { home: '/h1' } },
): {
  generation: {
    getSnapshot: () => { id: number; host: { home: string } } | undefined
    subscribe: (listener: () => void) => () => void
  }
  set: (next: { id: number; host: { home: string } } | undefined) => void
} {
  let current: { id: number; host: { home: string } } | undefined = initial ?? undefined
  const listeners = new Set<() => void>()
  return {
    generation: {
      getSnapshot: () => current,
      subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    },
    set: (next) => { current = next; for (const listener of [...listeners]) listener() },
  }
}

const openFrameCount = (socket: FakeSocket): number =>
  socket.sent.filter(frame => frame.includes('"type":"open"')).length

/** Start an answering mux on the fake socket and complete its first handshake. */
async function startAnsweringMux(
  source: ReturnType<typeof switchableGeneration>,
  options: { random?: () => number; generationRecovery?: boolean } = {},
): Promise<{ client: RemoteStreamMuxClient; socket: FakeSocket }> {
  const client = new RemoteStreamMuxClient({
    waitForReconnect: true,
    generation: () => source.generation.getSnapshot(),
    random: options.random ?? (() => 0),
  })
  if (options.generationRecovery === true) client.useGenerationRecovery()
  client.start()
  await flushMicrotasks()
  const socket = FakeSocket.instances[0]!
  socket.openNow()
  await flushMicrotasks()
  return { client, socket }
}

/** One RemoteStream over a generation source, with its single consumer started. */
function startRemoteStream(
  source: ReturnType<typeof switchableGeneration>,
  open: (signal: AbortSignal) => AsyncIterable<unknown>,
  options: { carrierFailed?: (error: Error) => void } = {},
): RemoteStream<unknown> {
  const stream = new RemoteStream(source, {
    name: 'session/follow',
    open,
    ended: () => new Error('ended'),
    ...(options.carrierFailed === undefined ? {} : { carrierFailed: options.carrierFailed }),
  })
  void stream[Symbol.asyncIterator]().next().catch(() => undefined)
  return stream
}

test('a socket loss records the generation published at teardown and keeps the class through the fan-out spread', async (t) => {
  installFakeSocket()
  const source = switchableGeneration()
  t.after(() => t.mock.timers.reset())
  let client: RemoteStreamMuxClient | undefined
  try {
    const answering = await startAnsweringMux(source, { random: () => 0.5 })
    client = answering.client
    const { socket } = answering
    const iterator = answering.client.open('session/follow', {}, new AbortController().signal)[Symbol.asyncIterator]()
    const pending = iterator.next()
    await flushMicrotasks()
    socket.dieNow()
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof RemoteStreamSocketLostError, 'the fan-out keeps the socket-loss identity')
      assert.equal(error.lostGeneration, source.generation.getSnapshot(), 'the lost identity is the teardown snapshot')
      assert.ok((error.reopenJitterMs ?? 0) > 0, 'the per-stream spread survives the wrapping')
      return true
    })
  } finally {
    await client?.close()
  }
})

test('a stale-generation loss waits for the next generation before reopening', async (t) => {
  installFakeSocket()
  const source = switchableGeneration()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  let client: RemoteStreamMuxClient | undefined
  try {
    // The generation source owns recovery in the managed answer leg; the test supplies the
    // lane's replacement explicitly so the ordering is deterministic.
    const answering = await startAnsweringMux(source, { generationRecovery: true })
    client = answering.client
    const mux = answering.client
    const original = answering.socket
    const stream = startRemoteStream(source, signal => mux.open('session/follow', {}, signal))
    await flushMicrotasks()
    assert.equal(openFrameCount(original), 1)
    original.dieNow()
    await flushMicrotasks()
    mux.reconnect()
    await flushMicrotasks()
    const replacement = FakeSocket.instances[1]!
    replacement.openNow()
    await flushMicrotasks()
    // The replacement socket is OPEN, but until its $events opening item publishes the
    // generation (remote-events.ts) this stream must not queue an opening item ahead of it.
    assert.equal(openFrameCount(replacement), 0, 'no reopen on the stale generation')
    t.mock.timers.tick(29_000)
    await flushMicrotasks()
    assert.equal(openFrameCount(replacement), 0, 'the stale generation still owns the wait at the bound edge')
    source.set({ id: 2, host: { home: '/h2' } })
    await flushMicrotasks()
    assert.equal(openFrameCount(replacement), 1, 'a new generation releases exactly one reopen')
    await stream.dispose()
  } finally {
    await client?.close()
  }
})

test('an opening-timeout replacement gates the timed-out stream on the next generation', async (t) => {
  installFakeSocket()
  const source = switchableGeneration()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  let client: RemoteStreamMuxClient | undefined
  try {
    const answering = await startAnsweringMux(source, { generationRecovery: true })
    client = answering.client
    const original = answering.socket
    const stream = startRemoteStream(source, signal => answering.client.open('session/follow', {}, signal))
    await flushMicrotasks()
    assert.equal(openFrameCount(original), 1)
    // The opening deadline expires with zero frames: the reducer sanctions one replacement.
    t.mock.timers.tick(OPENING_TIMEOUT_MS)
    await flushMicrotasks()
    assert.equal(FakeSocket.instances.length, 2, 'the unanswered opening replaced the carrier')
    const replacement = FakeSocket.instances[1]!
    replacement.openNow()
    await flushMicrotasks()
    assert.equal(openFrameCount(replacement), 0, 'the timed-out lane waits for the replacement generation')
    source.set({ id: 2, host: { home: '/h2' } })
    await flushMicrotasks()
    assert.equal(openFrameCount(replacement), 1, 'the replacement generation releases the reopen')
    await stream.dispose()
  } finally {
    await client?.close()
  }
})

test('a lane-commanded reconnect gates the fan-out on the replacement generation', async (t) => {
  installFakeSocket()
  const source = switchableGeneration()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  let client: RemoteStreamMuxClient | undefined
  try {
    const answering = await startAnsweringMux(source, { generationRecovery: true })
    client = answering.client
    const mux = answering.client
    const original = answering.socket
    const stream = startRemoteStream(source, signal => mux.open('session/follow', {}, signal))
    await flushMicrotasks()
    assert.equal(openFrameCount(original), 1)
    // The connection lane asks for a replacement before it reopens its generation source;
    // the fan-out must still wait for that new generation instead of racing it.
    mux.reconnect()
    await flushMicrotasks()
    const replacement = FakeSocket.instances[1]!
    replacement.openNow()
    await flushMicrotasks()
    assert.equal(openFrameCount(replacement), 0, 'the lane request is a socket loss, not an immediate reopen')
    source.set({ id: 2, host: { home: '/h2' } })
    await flushMicrotasks()
    assert.equal(openFrameCount(replacement), 1, 'the replacement generation releases the reopen')
    await stream.dispose()
  } finally {
    await client?.close()
  }
})

test('a socket loss spends no retry: the next live-generation failure still reopens immediately (R-stale)', async (t) => {
  const source = switchableGeneration()
  let opens = 0
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  const stream = startRemoteStream(source, async function* (signal) {
    opens += 1
    if (opens === 1) throw new RemoteStreamSocketLostError('socket lost', source.generation.getSnapshot())
    if (opens === 2) throw new RemoteStreamCarrierError('plain carrier failure')
    await new Promise<void>(resolve => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
  })
  await flushMicrotasks()
  assert.equal(opens, 1)
  source.set({ id: 2, host: { home: '/h2' } })
  await flushMicrotasks()
  // The socket loss left attempt at 0, so the following plain carrier failure is attempt 1 and
  // reopens with no backoff. An incremented attempt would park opens at 2 behind the 250 ms rung.
  assert.equal(opens, 3, 'the socket loss consumed no retry attempt')
  await stream.dispose()
})

test('disposing during the stale wait cancels the retry lane without a reopen', async (t) => {
  const source = switchableGeneration()
  let opens = 0
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  const stream = startRemoteStream(source, async function* () {
    opens += 1
    throw new RemoteStreamSocketLostError('socket lost', source.generation.getSnapshot())
  })
  await flushMicrotasks()
  assert.equal(opens, 1)
  await stream.dispose()
  await flushMicrotasks()
  t.mock.timers.tick(REMOTE_STREAM_NO_GENERATION_WAIT_MAX_MS)
  await flushMicrotasks()
  assert.equal(opens, 1, 'no reopen after the owner disposed')
})

test('the stale wait is bounded: expiry publishes the carrier condition and reopens', async (t) => {
  const source = switchableGeneration()
  let opens = 0
  const failures: string[] = []
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  const stream = startRemoteStream(source, async function* (signal) {
    opens += 1
    if (opens === 1) throw new RemoteStreamSocketLostError('socket lost', source.generation.getSnapshot())
    await new Promise<void>(resolve => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
  }, { carrierFailed: (error: Error) => { failures.push(error.message) } })
  await flushMicrotasks()
  assert.equal(opens, 1)
  t.mock.timers.tick(REMOTE_STREAM_NO_GENERATION_WAIT_MAX_MS)
  await flushMicrotasks()
  assert.equal(opens, 2, 'the bound is the fallback reopen')
  assert.ok(failures.some(message => message.includes('without a connection generation')),
    'the expired wait stays observable on the carrier-failed seam')
  await stream.dispose()
})

test('restarting during the stale wait cancels it immediately without a double open', async (t) => {
  const source = switchableGeneration()
  let opens = 0
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  const stream = startRemoteStream(source, async function* (signal) {
    opens += 1
    if (opens === 1) throw new RemoteStreamSocketLostError('socket lost', source.generation.getSnapshot())
    await new Promise<void>(resolve => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
  })
  await flushMicrotasks()
  assert.equal(opens, 1)
  // The first failure is a socket loss on the CURRENT generation, so the retry lane is
  // parked on the 30 s stale wait. restart() is a domain teardown: it must abort that wait
  // through its own controller instead of waiting for the bound to expire.
  stream.restart()
  await flushMicrotasks()
  assert.equal(opens, 2, 'the restart cancels the stale wait at once')
  // The cancelled bound must not fire later and open the stream a second time.
  t.mock.timers.tick(REMOTE_STREAM_NO_GENERATION_WAIT_MAX_MS)
  await flushMicrotasks()
  assert.equal(opens, 2, 'the aborted bound cannot reopen a second time')
  await stream.dispose()
})

test('the 30 s bound keeps every stale reopen bounded (no open hot loop)', async (t) => {
  const source = switchableGeneration()
  let opens = 0
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  const stream = startRemoteStream(source, async function* () {
    opens += 1
    // Every attempt fails on the SAME current generation: with no replacement published,
    // each failure is a socket loss the stale gate must hold for the full bound.
    throw new RemoteStreamSocketLostError('socket lost', source.generation.getSnapshot())
  })
  await flushMicrotasks()
  assert.equal(opens, 1)
  t.mock.timers.tick(REMOTE_STREAM_NO_GENERATION_WAIT_MAX_MS - 1)
  await flushMicrotasks()
  assert.equal(opens, 1, 'no reopen before the bound')
  t.mock.timers.tick(1)
  await flushMicrotasks()
  assert.equal(opens, 2, 'the bound reopens exactly once')
  // The replacement fails on the same stale generation: a socket loss spends no retry, so
  // it must wait the SAME bound again rather than reopening immediately.
  await flushMicrotasks()
  assert.equal(opens, 2, 'no immediate second reopen after the first expiry')
  t.mock.timers.tick(REMOTE_STREAM_NO_GENERATION_WAIT_MAX_MS - 1)
  await flushMicrotasks()
  assert.equal(opens, 2, 'the second stale wait is still bounded')
  t.mock.timers.tick(1)
  await flushMicrotasks()
  assert.equal(opens, 3, 'each expiry reopens exactly once')
  await stream.dispose()
})

test('a parked lane no longer waits forever: the bound reopens the stream', async (t) => {
  // The patch lock pins the bound's SHAPE; this is the runtime
  // arm — a lane that never receives a generation must be reopened by the bound
  // and the condition published on the carrier-failed seam.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  let opens = 0
  const failures: string[] = []
  const stream = startRemoteStream(switchableGeneration(null), async function* () {
    opens += 1
    throw new RemoteStreamCarrierError('carrier down')
  }, { carrierFailed: (error: Error) => { failures.push(error.message) } })
  await flushMicrotasks()
  assert.equal(opens, 1, 'the first attempt ran and failed')
  await flushMicrotasks()
  assert.equal(opens, 1, 'no reopen before the bound')
  t.mock.timers.tick(REMOTE_STREAM_NO_GENERATION_WAIT_MAX_MS - 1)
  await flushMicrotasks()
  assert.equal(opens, 1, 'no reopen one tick before the bound')
  t.mock.timers.tick(1)
  await flushMicrotasks()
  assert.equal(opens, 2, 'the bound reopens the stream instead of waiting forever')
  assert.ok(failures.some(message => message.includes('without a connection generation')),
    'the expired wait is published on the carrier-failed seam')
  await stream.dispose()
})

test('a live generation paces the reopen with the episode backoff', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  let opens = 0
  const stream = new RemoteStream({ generation: { getSnapshot: () => ({ id: 1 }), subscribe: () => () => {} } } as never, {
    name: 'session/follow',
    open: async function* () {
      opens += 1
      throw new RemoteStreamCarrierError('carrier down')
    },
    ended: () => new Error('ended'),
  })
  const iterator = stream[Symbol.asyncIterator]()
  iterator.next().catch(() => {})
  // The episode's first failure reopens immediately (the upstream shape).
  await flushMicrotasks()
  assert.equal(opens, 2, 'the first failure reopens immediately')
  // The second failure is paced by the base backoff — the live-generation
  // branch, so the no-generation bound plays no part here. The half-jitter makes
  // the reopen is bounded by [half, full] of the base instead of an exact instant:
  // nothing may fire before the floor, and the ceiling guarantees it has fired.
  t.mock.timers.tick(REMOTE_STREAM_RETRY_BASE_MS / 2 - 1)
  await flushMicrotasks()
  assert.equal(opens, 2, 'no reopen before the jitter floor (half the backoff)')
  t.mock.timers.tick(REMOTE_STREAM_RETRY_BASE_MS / 2)
  await flushMicrotasks()
  assert.equal(opens, 3, 'the paced reopen happens within the base backoff')
  await stream.dispose()
})

test('an auth close on an OPEN mux rejects with RemoteStreamAuthError and does not reopen', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const client = new RemoteStreamMuxClient({ waitForReconnect: true, random: () => 0.5 })
  client.start()
  await flushMicrotasks()
  FakeSocket.instances[0].openNow()
  await flushMicrotasks()
  const controller = new AbortController()
  const iterator = client.open('events', { args: {} }, controller.signal)[Symbol.asyncIterator]()
  const opening = iterator.next()
  await flushMicrotasks()
  const streamId = FakeSocket.instances[0].openStreamId()
  FakeSocket.instances[0].answerNow(streamId)
  await opening
  const next = iterator.next()
  await flushMicrotasks()
  FakeSocket.instances[0].closeWithCode(4401)
  await assert.rejects(next, (error: unknown) => {
    assert.ok(error instanceof RemoteStreamAuthError, 'auth identity must survive the fan-out')
    assert.equal(error.closeCode, 4401)
    return true
  })
  assert.equal(FakeSocket.instances.length, 1, 'auth must not schedule a reopen')
  const later = client.open('session/list', { args: {} }, new AbortController().signal)
  await assert.rejects(later[Symbol.asyncIterator]().next(), (error: unknown) => {
    assert.ok(error instanceof RemoteStreamAuthError, 'later streams see the same terminal auth failure')
    return true
  })
  assert.equal(FakeSocket.instances.length, 1, 'a later open must not start a new socket')
  controller.abort()
  await client.close()
})

test('RemoteStream maps a pre-open auth rejection to terminal gateway/auth exactly once (R4 C-m3)', async () => {
  let opens = 0
  const stream = new RemoteStream({ generation: 0 } as never, {
    name: 'auth-close',
    open: async function* () {
      opens += 1
      throw new RemoteStreamAuthError('authentication required', 4401)
    },
    ended: () => new Error('ended'),
  })
  const iterator = stream[Symbol.asyncIterator]()
  await assert.rejects(iterator.next(), (error: unknown) => {
    const mapped = error as { code?: string; details?: { closeCode?: number }; cause?: unknown }
    assert.equal(mapped.code, 'gateway/auth')
    assert.equal(mapped.details?.closeCode, 4401)
    assert.ok(mapped.cause instanceof RemoteStreamAuthError)
    return true
  })
  assert.equal(opens, 1, 'the mapping must not retry the same credential')
  await stream.dispose()
})


test('a pre-open 4401 stops the mux self-heal ladder (R4 C-M1)', async (t) => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => t.mock.timers.reset())
  const client = new RemoteStreamMuxClient({ waitForReconnect: true })
  client.start()
  await flushMicrotasks()
  FakeSocket.instances[0].closeWithCode(4401)
  await flushMicrotasks()
  t.mock.timers.tick(30_000)
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 1, 'auth must not be retried on the 10s ladder')
  await client.close()
})

test('a lane replacement supersedes a parked heal even if the replacement gets a pre-open 4403', async t => {
  installFakeSocket()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const client = new RemoteStreamMuxClient({ waitForReconnect: true })
  try {
    client.start()
    FakeSocket.instances[0]!.openNow()
    await flushMicrotasks()
    FakeSocket.instances[0]!.dieNow()
    t.mock.timers.tick(250)
    client.reconnect()
    FakeSocket.instances[1]!.closeWithCode(4403)
    await flushMicrotasks()
    t.mock.timers.tick(REMOTE_STREAM_MAINTAIN_MAX_INTERVAL_MS)
    await flushMicrotasks()
    assert.equal(FakeSocket.instances.length, 2, 'the expired heal must not dial again with rejected credentials')
    await assert.rejects(client.open('$events', {}, new AbortController().signal).next(), RemoteStreamAuthError)
    client.reconnect()
    assert.equal(FakeSocket.instances.length, 3, 'a new explicit request can start another attempt')
  } finally {
    await client.close()
  }
})

test('loader startup sharing an eager handshake cannot undo a terminal 4401', async () => {
  installFakeSocket()
  const client = new RemoteStreamMuxClient({ waitForReconnect: true })
  try {
    client.start()
    client.start()
    FakeSocket.instances[0]!.closeWithCode(4401)
    await flushMicrotasks()
    assert.equal(FakeSocket.instances.length, 1)
    client.start()
    assert.equal(FakeSocket.instances.length, 1)
    await assert.rejects(client.open('$events', {}, new AbortController().signal).next(), RemoteStreamAuthError)
  } finally {
    await client.close()
  }
})

test('a pre-open 4403 survives withdrawal of the shared handshake permit', async () => {
  installFakeSocket()
  const page = createPageRecovery()
  const port = page.forSource('endpoint', 'target')
  page.setRoute('endpoint', 'target', 'ready', 'one')
  const client = new RemoteStreamMuxClient({ waitForReconnect: true, admitCarrier: port.acquireCarrier })
  try {
    client.start()
    const waiting = client.open('$events', {}, new AbortController().signal).next()
    await flushMicrotasks()
    FakeSocket.instances[0]!.closeWithCode(4403)
    await assert.rejects(waiting, RemoteStreamAuthError)
    const rejected = page.authenticationRejection('endpoint')
    assert.equal(rejected?.fingerprint, 'target')
    assert.equal(rejected?.proof, 'one')
    client.useGenerationRecovery()
    client.start()
    await assert.rejects(client.open('$events', {}, new AbortController().signal).next(), RemoteStreamAuthError)
    page.retryAuthentication('endpoint')
    client.reconnect()
    await flushMicrotasks()
    assert.equal(FakeSocket.instances.length, 2)
  } finally {
    await client.close()
  }
})

test('a managed eager socket waits for its own route, withdraws an in-flight candidate and yields ordinary loss to the event generation', async () => {
  installFakeSocket()
  const page = createPageRecovery()
  const port = page.forSource('one', 'fp')
  const client = new RemoteStreamMuxClient({ waitForReconnect: true, admitCarrier: port.acquireCarrier })
  try {
    client.start()
    await flushMicrotasks()
    assert.equal(FakeSocket.instances.length, 0)
    page.setRoute('one', 'fp', 'ready')
    await flushMicrotasks()
    assert.equal(FakeSocket.instances.length, 1)
    page.setRoute('one', 'fp', 'blocked')
    assert.equal(FakeSocket.instances[0]!.readyState, FakeSocket.CLOSED)
    await flushMicrotasks()
    client.useGenerationRecovery()
    client.reconnect()
    await flushMicrotasks()
    assert.equal(FakeSocket.instances.length, 1)
    page.setRoute('one', 'fp', 'ready')
    await flushMicrotasks()
    const replacement = FakeSocket.instances[1]!
    assert.ok(replacement)
    replacement.openNow()
    await flushMicrotasks()
    replacement.dieNow()
    await flushMicrotasks()
    await assert.rejects(client.open('probe/attach', {}, new AbortController().signal).next(), RemoteStreamCarrierError)
    assert.equal(FakeSocket.instances.length, 2, 'the mux does not initiate another loss retry')
    client.reconnect()
    await flushMicrotasks()
    assert.equal(FakeSocket.instances.length, 3, 'one generation-owned replacement')
  } finally {
    await client.close()
  }
})

test('a managed 4403 blocks generation reconnect until its proxy registration changes', async () => {
  installFakeSocket()
  const page = createPageRecovery()
  const port = page.forSource('endpoint', 'target')
  page.setRoute('endpoint', 'target', 'ready', 'one')
  const client = new RemoteStreamMuxClient({ waitForReconnect: true, admitCarrier: port.acquireCarrier })
  try {
    client.start()
    await flushMicrotasks()
    FakeSocket.instances[0]!.openNow()
    await flushMicrotasks()
    FakeSocket.instances[0]!.closeWithCode(4403)
    await flushMicrotasks()
    client.reconnect()
    await flushMicrotasks()
    assert.equal(FakeSocket.instances.length, 1)
    page.setRoute('endpoint', 'target', 'ready', 'two')
    await flushMicrotasks()
    assert.equal(FakeSocket.instances.length, 2)
  } finally { await client.close() }
})

test('disposing a managed client parked on admission never constructs the retired socket', async () => {
  installFakeSocket()
  const page = createPageRecovery()
  const port = page.forSource('parked', 'fingerprint')
  const client = new RemoteStreamMuxClient({ waitForReconnect: true, admitCarrier: port.acquireCarrier })
  client.start()
  await flushMicrotasks()
  await client.close()
  page.setRoute('parked', 'fingerprint', 'ready')
  await flushMicrotasks()
  assert.equal(FakeSocket.instances.length, 0)
})

test('the gateway apply seam gates its eager carrier and starts event recovery only after loader settlement', async () => {
  installFakeSocket()
  const page = createPageRecovery()
  const port = page.forSource('managed', 'fp')
  let settleLoader!: () => void
  const readiness = new Promise<void>(resolve => { settleLoader = resolve })
  let starts = 0
  const ctx = createFakeContext({
    ...generatedMuxConnection(), interactions: 'answer',
    start: () => { starts++; return { stop() {} } },
  }, { chamberRecovery: port, loader: { await: () => readiness } })
  apply(ctx as never)
  try {
    await flushMicrotasks()
    assert.equal(FakeSocket.instances.length, 0)
    page.setRoute('managed', 'fp', 'ready')
    await flushMicrotasks()
    assert.equal(FakeSocket.instances.length, 1, 'bootstrap callers can open streams before loader settlement')
    FakeSocket.instances[0]!.openNow()
    assert.equal(starts, 0)
    settleLoader()
    await flushMicrotasks()
    assert.equal(starts, 1)
    assert.equal(FakeSocket.instances.length, 1)
    port.dispose()
    assert.equal(FakeSocket.instances[0]!.readyState, FakeSocket.CLOSED, 'an established socket is severed before root cleanup')
  } finally {
    settleLoader()
    await ctx.disposeAll()
  }
})
