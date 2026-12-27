import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { test } from 'node:test'
import { ClientRemoteEvents } from '../../src/client/remote-events.ts'
import { RemoteStream } from '../../src/client/remote-stream.ts'
import { RemoteStreamCarrierError, RemoteStreamMuxClient } from '../../src/client/stream-client.ts'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { applyVendorPatches } from '../../../renderer/scripts/vendor-patches.mjs'

const vendor = path => new URL('../../../../vendor/harness-checkout/packages/' + path, import.meta.url).href
const gateway = file => new URL('../../src/client/' + file, import.meta.url).href
const vendorGateway = file => vendor('api/gateway/src/client/' + file)
const sourceModule = code => 'data:text/javascript,' + encodeURIComponent(code)
const gatewayExports = locate => sourceModule(
  `export { RemoteJournalStream } from '${locate('journal-stream.ts')}'
   export { RemoteSnapshotStream } from '${locate('snapshot-stream.ts')}'
   export { RemoteStreamCarrierError } from '${locate('stream-client.ts')}'`,
)
const upstreamTransport = vendor('api/session-controller/src/client/transport.ts')
const chamberTransport = upstreamTransport + '?chamber'
const upstreamClient = gatewayExports(vendorGateway)
const chamberClient = gatewayExports(gateway)
// Execute the pinned journal, Host paginator and assistant accumulator from
// source. Only the dependency resolver and the fake transport are test seams.
const aliases = new Map([
  ['@deepseek-ai/dsh-brand', vendor('util/brand/src/index.ts')],
  ['@deepseek-ai/dsh-error', vendor('util/error/src/index.ts')],
  ['@deepseek-ai/dsh-llm', vendor('llm/llm/src/assistant-stream.ts')],
  ['@deepseek-ai/dsh-session/surface', vendor('core/session/src/surface.ts')],
  ['@deepseek-ai/dsh-session/types', vendor('core/session/src/types.ts')],
  ['@deepseek-ai/dsh-session', vendor('core/session/src/types.ts')],
])
registerHooks({
  resolve(specifier, context, next) {
    const url = specifier === '@deepseek-ai/dsh-api-gateway/client'
      ? context.parentURL?.endsWith('/api/session-controller/src/client/transport.ts?chamber') ? chamberClient : upstreamClient
      : aliases.get(specifier)
    return url === undefined ? next(specifier, context) : { url, shortCircuit: true }
  },
  load(url, context, next) {
    if (!url.endsWith('/api/session-controller/src/client/transport.ts?chamber')) return next(url, context)
    const file = new URL(upstreamTransport)
    const patched = applyVendorPatches(file.pathname, readFileSync(file, 'utf8'))
    assert.ok(patched)
    return { shortCircuit: true, format: 'module', source: stripTypeScriptTypes(patched.code, { mode: 'transform' }) }
  },
})

const { paginate, pageRecords } = await import(vendor('api/session-controller/src/history.ts'))
const { RemoteStream: UpstreamStream } = await import(vendor('api/gateway/src/client/remote-stream.ts'))
const { RemoteStreamMuxClient: UpstreamMux } = await import(vendor('api/gateway/src/client/stream-client.ts'))
const { SessionAssistantStreamAccumulator } = await import(vendor('api/session-controller/src/assistant-stream.ts'))
const { SessionEventStream: UpstreamSession } = await import(upstreamTransport)
const { SessionEventStream: ChamberSession } = await import(chamberTransport)
const connection = { generation: { getSnapshot: () => undefined, subscribe: () => () => {} } }

function journalFixture(Session, Stream, events, { afterOpening, beforePage } = {}) {
  const requests = []
  const reads = []
  const readSizes = []
  const changes = []
  const failures = []
  let change
  const read = (request, through) => {
    const { events: page, hasMore } = paginate(events, request.beforeSeq, request.maxMessages, through, request.turnWindow)
    return { cursor: through, records: pageRecords(page), hasMore }
  }
  const journal = new Session({
    $stream: options => new Stream({
      generation: { getSnapshot: () => ({ id: 1 }), subscribe: () => () => {} },
    }, options),
    session: {
      async *follow(request, signal) {
        requests.push(request.maxMessages)
        const attempt = requests.length
        yield { type: 'snapshot', ...read(request, events.length - 1), assistantStream: { revision: attempt } }
        for (const frame of await afterOpening?.(attempt) ?? []) yield frame
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      },
      async events(request, signal) {
        reads.push(request.throughSeq)
        const value = read(request, request.throughSeq)
        readSizes.push(value.records.length)
        await beforePage?.(reads.length, signal)
        return { ok: true, value }
      },
    },
  }, { kind: 'session', sessionId: 'fixture' }, {
    publish(value) { changes.push(value); change?.resolve(value) },
    failed(error) { failures.push(error); change?.reject(error) },
  })
  return {
    journal, changes, requests, reads, readSizes, failures,
    nextChange() { change = Promise.withResolvers(); return change.promise },
  }
}

test('reconnect keeps the pinned upstream history window after a compact opening and explicit paging', { timeout: 3000 }, async t => {
  // One long turn reaches the real paginator's message caps, so keeping only
  // the 240-message replacement would discard the first 60 visible messages.
  const log = Array.from({ length: 300 }, (_, seq) => ({
    seq, time: seq, type: 'assistant/message', surfaceOp: 'append', data: {},
  }))
  const stock = journalFixture(UpstreamSession, UpstreamStream, log)
  const chamber = journalFixture(ChamberSession, RemoteStream, log)
  t.after(async () => { await Promise.all([stock.journal.dispose(), chamber.journal.dispose()]) })
  const upstream = { maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } }
  const normal = { ...upstream, maxMessages: 240 }
  const compact = { maxMessages: 18, turnWindow: { minMessages: 14, minTurns: 2 } }
  await stock.journal.open(upstream)
  await chamber.journal.open(normal, compact, compact)
  assert.deepEqual(chamber.requests, [18])
  assert.deepEqual(chamber.changes[0].entries, pageRecords(log.slice(282)))
  const compactResume = chamber.nextChange()
  chamber.journal.restart()
  assert.deepEqual((await compactResume).entries, pageRecords(log.slice(282)))
  assert.deepEqual(chamber.requests, [18, 18])
  assert.deepEqual(chamber.reads, [])

  await chamber.journal.prepend({ maxMessages: 500, beforeSeq: 282 })
  assert.deepEqual(chamber.changes.at(-1).entries, pageRecords(log.slice(0, 282)))
  const both = Promise.all([stock.nextChange(), chamber.nextChange()])
  stock.journal.restart()
  chamber.journal.restart()
  const [upstreamResume, chamberResume] = await both
  assert.equal(chamberResume.type, 'replace')
  assert.deepEqual(chamberResume.entries, upstreamResume.entries)
  assert.deepEqual(chamberResume.entries, pageRecords(log))
  assert.equal(chamberResume.hasMore, upstreamResume.hasMore)
  assert.equal(chamberResume.page.assistantStream.revision, 3, 'assistant metadata comes from the new follow')
  assert.deepEqual(chamber.requests, [18, 18, 240])
  assert.deepEqual(chamber.reads, [299, 59], 'the reconnect read is pinned to the missing prefix')
})

class FixtureSocket extends EventTarget {
  readyState = 0
  sent = []

  send(data) { this.sent.push(JSON.parse(data)) }
  open() { this.readyState = 1; this.dispatchEvent(new Event('open')) }
  close() {
    this.readyState = 3
    queueMicrotask(() => this.dispatchEvent(new Event('close')))
  }
  item(streamId, value) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'item', streamId, value }) }))
  }
}

test('a quiet socket accepts a valid first frame after 30 seconds as upstream does', { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.mock.method(performance, 'now', () => Date.now())
  const stockSocket = new FixtureSocket()
  const chamberSocket = new FixtureSocket()
  const stock = new UpstreamMux(() => stockSocket, true)
  const chamber = new RemoteStreamMuxClient({ openSocket: () => chamberSocket, waitForReconnect: true })
  const lifetime = new AbortController()
  t.after(async () => { lifetime.abort(); await Promise.all([stock.close(), chamber.close()]) })
  const flush = () => new Promise(resolve => setImmediate(resolve))
  stock.start()
  chamber.start()
  await flush()
  stockSocket.open()
  chamberSocket.open()
  await flush()
  const pending = [stock, chamber].map(client => {
    const stream = client.open('session/follow', { args: {} }, lifetime.signal)
    const opening = stream.next()
    void opening.catch(() => {})
    return { opening, stream }
  })
  await flush()
  const sockets = [stockSocket, chamberSocket]
  const openings = sockets.map(socket => socket.sent.find(frame => frame.type === 'open'))
  assert.ok(openings.every(frame => frame !== undefined))
  const probeAbort = new AbortController()
  const probe = chamber.open('session/follow', { args: {} }, probeAbort.signal).next()
  void probe.catch(() => {})
  await flush()
  t.mock.timers.tick(20_000)
  probeAbort.abort(new Error('passive probe expired'))
  await assert.rejects(probe)
  t.mock.timers.tick(10_000)
  await flush()
  sockets.forEach((socket, index) => {
    assert.equal(socket.readyState, 1)
    assert.deepEqual(socket.sent.filter(frame => frame.streamId === openings[index].streamId).map(frame => frame.type), ['open'])
  })
  t.mock.timers.tick(1000)
  const snapshot = { type: 'snapshot', cursor: 3 }
  sockets.forEach((socket, index) => socket.item(openings[index].streamId, snapshot))
  const [stockItem, chamberItem] = await Promise.all(pending.map(item => item.opening))
  assert.deepEqual(chamberItem, stockItem)
  assert.deepEqual(chamberItem, { done: false, value: snapshot })
  for (const item of pending) await item.stream.return()
})

const flush = () => new Promise(resolve => setImmediate(resolve))
const durableCursor = 5
const durableRecord = { type: 'event', event: { type: 'fixture/record', seq: durableCursor, time: 0, data: {}, ignorable: true } }
const attemptStart = (attemptId, revision) => ({ type: 'start', attemptId, revision, turn: 1, step: 0 })
const attemptChunk = (attemptId, revision) => ({
  type: 'chunk', attemptId, revision, index: revision - 2, time: revision,
  chunk: { type: 'text-delta', index: 0, text: 'a' },
})

function assistantBaselines() {
  const host = new SessionAssistantStreamAccumulator()
  host.accept(attemptStart('old-attempt', 1), durableCursor)
  for (let revision = 2; revision <= 9; revision++) host.accept(attemptChunk('old-attempt', revision), durableCursor)
  const old = host.snapshot()
  host.accept(attemptStart('new-attempt', 1), durableCursor)
  const fresh = host.snapshot()
  host.accept(attemptChunk('new-attempt', 2), durableCursor)
  return { old, fresh, advanced: host.snapshot() }
}

function assistantFixture(Session, Stream, initial, { probeReply, liveFrame } = {}) {
  const requests = []
  const changes = []
  const failure = []
  let baseline = initial
  const session = new Session({
    $stream: options => new Stream(connection, options),
    session: {
      async *follow(request, signal) {
        requests.push(request.activate)
        const assistantStream = request.activate === false && probeReply !== undefined ? await probeReply : baseline
        yield { type: 'snapshot', cursor: durableCursor, records: [durableRecord], hasMore: true, assistantStream }
        if (request.activate === false) return
        if (liveFrame !== undefined) yield { type: 'assistant-stream', frame: await liveFrame }
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      },
    },
  }, { kind: 'session', sessionId: 'fixture' }, {
    publish: change => { changes.push(change) },
    failed: error => { failure.push(error) },
  })
  return { session, requests, changes, failure, setBaseline(value) { baseline = value } }
}

test('a passive probe sees an upstream assistant handoff at the same durable cursor', { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.mock.method(performance, 'now', () => Date.now())
  const { old, fresh, advanced } = assistantBaselines()
  assert.deepEqual([old.revision, fresh.revision], [9, 1])
  const stock = assistantFixture(UpstreamSession, UpstreamStream, old)
  const chamber = assistantFixture(ChamberSession, RemoteStream, old)
  t.after(async () => { await Promise.all([stock.session.dispose(), chamber.session.dispose()]) })
  await Promise.all([stock.session.open({ maxMessages: 500 }), chamber.session.open({ maxMessages: 240 })])
  t.mock.timers.tick(45_000)
  await flush()
  assert.deepEqual(chamber.requests, [true, false], 'the same attempt and revision is legal silence')

  stock.setBaseline(fresh)
  chamber.setBaseline(fresh)
  stock.session.restart()
  t.mock.timers.tick(90_000)
  await flush()
  assert.deepEqual(chamber.requests, [true, false, false, true])
  assert.deepEqual(chamber.changes, stock.changes)
  assert.equal(chamber.changes.at(-1).page.assistantStream.activeAttempt.attemptId, 'new-attempt')
  assert.deepEqual(chamber.failure, [])

  stock.setBaseline(advanced)
  chamber.setBaseline(advanced)
  stock.session.restart()
  t.mock.timers.tick(60_000)
  await flush()
  assert.deepEqual(chamber.requests, [true, false, false, true, false, true])
  assert.deepEqual(chamber.changes, stock.changes, 'same-attempt progress still reopens the follow')
})

test('a probe result cannot restart the Session after new live assistant output was applied', { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.mock.method(performance, 'now', () => Date.now())
  const { old, fresh } = assistantBaselines()
  const probeReply = Promise.withResolvers()
  const liveFrame = Promise.withResolvers()
  const chamber = assistantFixture(ChamberSession, RemoteStream, old, { probeReply: probeReply.promise, liveFrame: liveFrame.promise })
  t.after(async () => {
    liveFrame.resolve(attemptChunk('old-attempt', 10))
    probeReply.resolve(fresh)
    await chamber.session.dispose()
  })
  await chamber.session.open({ maxMessages: 240 })
  t.mock.timers.tick(45_000)
  await flush()
  assert.deepEqual(chamber.requests, [true, false])
  liveFrame.resolve(attemptChunk('old-attempt', 10))
  await flush()
  assert.equal(chamber.changes.at(-1).frame.revision, 10)
  probeReply.resolve(fresh)
  await flush()
  assert.deepEqual(chamber.requests, [true, false])
  assert.deepEqual(chamber.failure, [])
})

test('a passive snapshot can clear an old attempt after the replacement already ended upstream', { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.mock.method(performance, 'now', () => Date.now())
  const { old } = assistantBaselines()
  const host = new SessionAssistantStreamAccumulator()
  host.accept(attemptStart('gone-attempt', 1), durableCursor)
  host.accept({ type: 'end', attemptId: 'gone-attempt', revision: 2, index: 0, outcome: { kind: 'abandoned' } }, durableCursor)
  const settled = host.snapshot()
  assert.deepEqual(settled, { revision: 2 })
  const stock = assistantFixture(UpstreamSession, UpstreamStream, old)
  const chamber = assistantFixture(ChamberSession, RemoteStream, old)
  t.after(async () => { await Promise.all([stock.session.dispose(), chamber.session.dispose()]) })
  await Promise.all([stock.session.open({ maxMessages: 500 }), chamber.session.open({ maxMessages: 240 })])
  stock.setBaseline(settled)
  chamber.setBaseline(settled)
  stock.session.restart()
  t.mock.timers.tick(45_000)
  await flush()
  assert.deepEqual(chamber.requests, [true, false, true])
  assert.deepEqual(chamber.changes, stock.changes)
  assert.deepEqual(chamber.changes.at(-1).page.assistantStream, { revision: 2 })

  t.mock.timers.tick(60_000)
  await flush()
  assert.deepEqual(chamber.requests, [true, false, true, false], 'a cleared attempt does not restart repeatedly')
})

test('an end delivered on the live stream settles the active attempt before a passive probe', { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.mock.method(performance, 'now', () => Date.now())
  const { old } = assistantBaselines()
  const ended = { type: 'end', revision: 10, attemptId: 'old-attempt', index: 8, outcome: { kind: 'abandoned' } }
  const chamber = assistantFixture(ChamberSession, RemoteStream, old, { liveFrame: Promise.resolve(ended) })
  t.after(() => chamber.session.dispose())
  await chamber.session.open({ maxMessages: 240 })
  await flush()
  assert.deepEqual(chamber.changes.at(-1).frame, ended)
  chamber.setBaseline({ revision: 10 })
  t.mock.timers.tick(45_000)
  await flush()
  assert.deepEqual(chamber.requests, [true, false])
})

const logOf = count => Array.from({ length: count }, (_, seq) => ({
  seq, time: seq, type: 'assistant/message', surfaceOp: 'append', data: {},
}))

test('a socket loss can supersede a blocked prefix read and reach the next opening', { timeout: 3000 }, async t => {
  const log = logOf(6)
  const lost = Promise.withResolvers()
  const held = Promise.withResolvers()
  const readSignal = Promise.withResolvers()
  const chamber = journalFixture(ChamberSession, RemoteStream, log, {
    async afterOpening(attempt) {
      if (attempt !== 2) return
      await lost.promise
      throw new RemoteStreamCarrierError('fixture socket lost during history restoration')
    },
    async beforePage(attempt, signal) {
      if (attempt !== 1) return
      readSignal.resolve(signal)
      await held.promise
    },
  })
  t.after(async () => { lost.resolve(); held.resolve(); await chamber.journal.dispose() })
  await chamber.journal.open({ maxMessages: 2 })
  log.push(...logOf(8).slice(6))
  chamber.journal.restart()
  const signal = await readSignal.promise
  assert.equal(chamber.changes.length, 1)
  const published = chamber.nextChange()
  lost.resolve()
  const replacement = await published
  assert.equal(signal.aborted, true)
  assert.equal(replacement.page.assistantStream.revision, 3)
  assert.deepEqual(replacement.entries, pageRecords(log.slice(4)))
  assert.deepEqual(chamber.failures, [])
  held.resolve()
  await flush()
  assert.equal(chamber.changes.length, 2, 'the superseded read cannot publish its late result')
})

test('a missing durable event and a lost repair page recover through the pinned session follow', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.mock.method(performance, 'now', () => Date.now())
  const log = logOf(6)
  const held = Promise.withResolvers()
  let signal
  const chamber = journalFixture(ChamberSession, RemoteStream, log, {
    afterOpening(attempt) {
      if (attempt !== 1) return
      log.push(...logOf(9).slice(6))
      return pageRecords(log.slice(7)) // record 6 is missing on the live stream
    },
    async beforePage(attempt, pageSignal) {
      if (attempt !== 1) return
      signal = pageSignal
      await held.promise // transport ignores cancellation
    },
  })
  t.after(async () => { held.resolve(); await chamber.journal.dispose() })
  await chamber.journal.open({ maxMessages: 2 })
  await flush()
  assert.deepEqual(chamber.reads, [7])
  t.mock.timers.tick(60_000)
  await flush()
  assert.equal(signal?.aborted, true)
  assert.deepEqual(chamber.requests, [2, 2])
  assert.deepEqual(chamber.reads, [7, 6, 4])
  assert.deepEqual(chamber.changes[1].entries, pageRecords(log.slice(4)))
  assert.equal(chamber.changes[1].page.assistantStream.revision, 2)
  held.resolve()
  await flush()
  assert.equal(chamber.changes.length, 2)
  assert.deepEqual(chamber.failures, [])
})

test('a transient prefix failure reopens once and a one-entry gap reads a one-message page', { timeout: 3000 }, async t => {
  const log = logOf(1000)
  const chamber = journalFixture(ChamberSession, RemoteStream, log, {
    beforePage(attempt) {
      if (attempt === 1) throw new RemoteError('gateway/internal', 'fixture temporary history read failure', {})
    },
  })
  t.after(() => chamber.journal.dispose())
  await chamber.journal.open({ maxMessages: 240 })
  log.push(logOf(1001)[1000])
  const published = chamber.nextChange()
  chamber.journal.restart()
  const replacement = await published
  assert.deepEqual(chamber.requests, [240, 240, 240])
  assert.deepEqual(chamber.reads, [760, 760])
  assert.deepEqual(chamber.readSizes, [1, 1])
  assert.deepEqual(replacement.entries, pageRecords(log.slice(760)))
  assert.deepEqual(chamber.failures, [])
})

test('a follow keeps reading while history fills and then publishes live frames in their original order', { timeout: 3000 }, async t => {
  const log = logOf(6)
  const tailRead = Promise.withResolvers()
  const prefix = Promise.withResolvers()
  const nextDurable = pageRecords(logOf(9).slice(8))[0]
  const chamber = journalFixture(ChamberSession, RemoteStream, log, {
    afterOpening(attempt) {
      if (attempt !== 2) return
      tailRead.resolve()
      return [
        { type: 'assistant-stream', frame: { ...attemptStart('live', 3), startedAfterSeq: 7 } },
        nextDurable,
        { type: 'assistant-stream', frame: { ...attemptChunk('live', 4), index: 0 } },
      ]
    },
    async beforePage() { await prefix.promise },
  })
  t.after(async () => { prefix.resolve(); await chamber.journal.dispose() })
  await chamber.journal.open({ maxMessages: 2 })
  log.push(...logOf(8).slice(6))
  chamber.journal.restart()
  await tailRead.promise
  await flush()
  assert.equal(chamber.changes.length, 1, 'publish only after the restored opening is ready')
  const published = chamber.nextChange()
  prefix.resolve()
  const replacement = await published
  await flush()
  assert.deepEqual(replacement.entries, pageRecords(log.slice(4)))
  assert.deepEqual(chamber.changes.slice(1).map(change => change.type), [
    'replace', 'assistant-stream', 'append', 'assistant-stream',
  ])
  assert.deepEqual(chamber.changes[3].entry, nextDurable)
  assert.deepEqual(chamber.failures, [])
})

test('ending an event generation cancels an unresolved plugin without blocking its successor or sending a stale reply', { timeout: 2000 }, async () => {
  const invoked = Promise.withResolvers()
  const disconnected = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const cleaned = Promise.withResolvers()
  let pump, receivedSignal, opens = 0, replies = 0
  const target = { events: { waterfall(_ctx, _key, { signal }) {
    receivedSignal = signal
    invoked.resolve()
    return finish.promise
  } } }
  const owned = { [Symbol.for('dsh.typert.owned-value')]: true, value: target, [Symbol.dispose]: cleaned.resolve }
  const ctx = { typert: { contexts: { getClient: () => ({ resolve: () => owned }) } } }
  const events = new ClientRemoteEvents(ctx, {
    registerGenerationSource(source) { pump = source; return () => {} },
    rpc: { call() { replies++; return Promise.resolve({ ok: true }) } },
  }, async function* (_endpoint, _payload, signal) {
    const generation = ++opens
    yield { type: 'ready', clientId: 'client', host: { home: '/fixture' } }
    if (generation === 1) {
      yield { type: 'waterfall', eventId: 'question', agentId: 'agent', event: 'approval', request: {} }
      await disconnected.promise
      throw new Error('connection closed')
    }
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  })
  const first = pump(new AbortController().signal, () => {})
  await invoked.promise
  disconnected.resolve()
  await assert.rejects(first, /connection closed/)
  assert.equal(receivedSignal.aborted, true)
  const next = new AbortController()
  const ready = Promise.withResolvers()
  const second = pump(next.signal, ready.resolve)
  await ready.promise
  assert.equal(opens, 2)
  finish.resolve('late answer')
  await cleaned.promise
  assert.equal(replies, 0)
  next.abort()
  await second
  await events.dispose()
})

// Follow the production error path through the upstream browser RPC, Chamber's
// generated Remote methods, and the pinned SessionEventStream. A host can repeat
// the same text or details without gaining the local transport's retry right.
test('only proven proxy loss of session/events can reopen a gap, once across repeated failures', async t => {
  const { apply } = await import('../../src/client/index.ts')
  const { createFakeContext } = await import('../support/client-service-context.ts')
  const { createWebConnectionRpc } = await import('../../../dsh-client-connection/src/client/rpc.ts')
  for (const scenario of ['timeout', 'reset', 'repeated', 'host', 'mismatched', 'unmarked', 'missing-route', 'missing-source']) {
    const calls = []
    const rpc = createWebConnectionRpc({
      basePath: '/api/i/local',
      openStream() { throw new Error('only the unary page read reaches this carrier') },
      async doFetch(input, init) {
        calls.push(input)
        const { rpcId } = JSON.parse(init.body)
        if (scenario === 'missing-route') return new Response('not found', { status: 404 })
        if (scenario === 'missing-source') return Response.json({ code: 'source_not_found' }, { status: 404 })
        const details = { phase: 'after-body', dshSessionEventsResponseLost: true }
        if (scenario === 'host') {
          const error = { code: 'gateway/internal', message: 'the host did not answer /api/session/events', details }
          return Response.json({ type: 'server-response', rpcId, result: { ok: false, error } })
        }
        const code = scenario === 'reset' || scenario === 'mismatched' ? 'upstream_failed' : 'upstream_timeout'
        return Response.json({ code, details: scenario === 'unmarked' ? {} : details }, { status: scenario === 'reset' ? 502 : 504 })
      },
    })
    const ctx = createFakeContext({
      rpc, ...connection, registerGenerationSource: () => () => {}, start: () => ({ stop() {} }), isLoopback: true,
    })
    apply(ctx)
    await ctx.remote.$mount({ package: '@fixture/events', descriptors: [{
      id: '@fixture/events#session/events', service: 'session', namespace: 'session', method: 'events',
      invocation: { kind: 'direct' }, parameters: [], cancellation: { parameter: 'signal' },
      result: { mode: 'strict', typeSymbol: 'result', create: () => ({ parse: v => v }) },
    }] })
    const log = logOf(6)
    const recoverable = scenario === 'timeout' || scenario === 'reset'
    const repeated = scenario === 'repeated'
    const chamber = journalFixture(ChamberSession, RemoteStream, log, {
      afterOpening(attempt) {
        if (attempt > (repeated ? 2 : 1)) return
        log.push(...logOf(9).slice(6))
        return pageRecords(logOf(9).slice(7))
      },
      async beforePage(_attempt, signal) {
        if (repeated) log.length = 6 // next generation repeats the old opening and gap
        const result = await ctx.remote.session.events(signal)
        if (!result.ok) throw result.error
      },
    })
    t.after(async () => { await chamber.journal.dispose(); await ctx.disposeAll() })
    await chamber.journal.open({ maxMessages: 12 })
    await flush()
    assert.deepEqual(calls, Array(repeated ? 2 : 1).fill('/api/i/local/api/session/events'), scenario)
    assert.equal(chamber.requests.length, recoverable || repeated ? 2 : 1, scenario)
    assert.deepEqual(chamber.failures.map(error => error.code), recoverable ? [] : ['gateway/internal'], scenario)
    if (scenario === 'missing-route') assert.match(chamber.failures[0].message, /dsh host is up to date/)
    if (scenario === 'missing-source') assert.doesNotMatch(chamber.failures[0].message, /up to date/)
    assert.deepEqual(chamber.changes.at(-1).entries, pageRecords(log.slice(0, recoverable ? 9 : 6)), scenario)
  }
})
