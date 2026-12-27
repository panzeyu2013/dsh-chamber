/**
 * Session-state observer: the store is driven end-to-end through the REAL
 * control-plane mux (createSessionMux) with injected socket/unary seams, so
 * these tests lock the contract's hard edges: one follow read per true->false edge,
 * the turn/end classification outcomes, gap reconstruction, waterfall holding
 * and the 0-downstream rule, event-silence resubscription (R21) and host-down
 * semantics.
 *
 * Run directly:
 *   node --import ./test/session-state/workspace-loader.mjs test/session-state/session-state-observer.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createChamberSessionState, createSessionStateObserver, createSessionStateStore } from '../../src/session-state.ts'
import type { MuxUnaryCall } from '@dsh-chamber/control-plane'
import { FakeRequest, FakeResponse } from '../support/utils.ts'
import {
  OPEN_EVENTS_FRAME,
  baselineItem,
  delay,
  fakeCall,
  fakeSocketFactory,
  settle,
  silentLogger,
  scratch,
} from './harness.ts'

interface ObserverHarness {
  store: ReturnType<typeof createSessionStateStore>
  observer: ReturnType<typeof createSessionStateObserver>
  sockets: ReturnType<typeof fakeSocketFactory>
  calls: ReturnType<typeof fakeCall>
  setItems(items: unknown[]): void
  setAttached(value: boolean): void
  setBase(value: string | null): void
  clock: number
}

function harnessFor(
  t: { after(fn: () => void): void },
  options: {
    stateDir?: string
    attached?: boolean
    base?: string | null
    silenceTimeoutMs?: number
    waterfallGraceMs?: number
    reconcileMs?: number
    pollMs?: number
    tickMs?: number
    reconnectMinMs?: number
    reconnectMaxMs?: number
    items?: unknown[]
    call?: MuxUnaryCall
  } = {},
): ObserverHarness {
  const realStart = Date.now()
  let clock = 1_000
  const now = (): number => clock + (Date.now() - realStart)
  let items: unknown[] = options.items ?? []
  let attached = options.attached ?? false
  let base: string | null = options.base === undefined ? 'http://127.0.0.1:1234' : options.base
  const store = createSessionStateStore({ stateDir: options.stateDir ?? scratch(t), logger: silentLogger, now })
  const sockets = fakeSocketFactory()
  const calls = fakeCall(() => items)
  const observer = createSessionStateObserver({
    logger: silentLogger,
    store,
    getBaseUrl: () => base,
    getHostState: () => 'ready',
    otherMuxClientsAttached: () => attached,
    openSocket: sockets.openSocket,
    call: options.call ?? calls.call,
    now,
    silenceTimeoutMs: options.silenceTimeoutMs ?? 60_000,
    waterfallGraceMs: options.waterfallGraceMs,
    reconcileMs: options.reconcileMs,
    pollMs: options.pollMs,
    tickMs: options.tickMs,
    reconnectMinMs: options.reconnectMinMs,
    reconnectMaxMs: options.reconnectMaxMs,
  })
  t.after(() => { observer.stop(); store.dispose() })
  return {
    store,
    observer,
    sockets,
    calls,
    get clock() { return now() },
    setItems(next) { items = next },
    setAttached(value) { attached = value },
    setBase(value) { base = value },
  }
}

async function connect(harness: ObserverHarness, clientId = 'mux-client-1'): Promise<void> {
  harness.observer.start()
  const socket = harness.sockets.sockets[0]
  socket.emitOpen()
  socket.emitItem('events', { type: 'ready', clientId })
  await settle()
}

function followFrames(harness: ObserverHarness): Array<Record<string, unknown>> {
  return harness.sockets.sockets
    .flatMap(socket => socket.parsed() as Array<Record<string, unknown>>)
    .filter(frame => frame['endpoint'] === 'session/follow')
}

// ---------------------------------------------------------------------------
// Connection + baseline protocol
// ---------------------------------------------------------------------------

test('start sends the exact $events open frame and reconciles a full baseline on ready', async t => {
  const harness = harnessFor(t, { items: [baselineItem('s1', true, 5)] })
  harness.observer.start()
  const socket = harness.sockets.sockets[0]
  socket.emitOpen()
  assert.deepEqual(socket.parsed()[0], OPEN_EVENTS_FRAME, 'the open frame is the frozen {open,$events,{args:{}}} shape')
  assert.equal(harness.calls.calls.length, 0, 'no baseline before the ready frame')
  socket.emitItem('events', { type: 'ready', clientId: 'mux-client-1' })
  await settle()
  const baseline = harness.calls.calls.find(entry => entry.method === 'session/list')
  assert.deepEqual(baseline?.payload, { args: { _request: {} } }, 'zero-argument session/list payload')
  assert.equal(harness.observer.status().mode, 'sse')
  assert.equal(harness.observer.status().ready, true)
  assert.equal(harness.observer.status().clientId, 'mux-client-1')
  assert.equal(harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions.length, 1)
})

test('suspend: host-down reports serviceable false and stop() closes the watcher', async t => {
  const harness = harnessFor(t, { base: null })
  const hostDeltas: number[] = []
  harness.store.subscribe(delta => { if (delta.host !== null) hostDeltas.push(delta.host.serviceable ? 1 : 0) })
  harness.observer.start()
  assert.equal(harness.sockets.sockets.length, 0, 'a null base URL opens no socket')
  assert.equal(harness.observer.hostInfo().serviceable, false)
  assert.equal(harness.observer.status().mode, 'poll')
  harness.setBase('http://127.0.0.1:1234')
  harness.observer.kick('host-ready')
  assert.equal(harness.sockets.sockets.length, 1, 'a recovered host opens the mux')
  assert.equal(harness.observer.hostInfo().serviceable, true)
  harness.observer.stop()
  assert.equal(harness.observer.hostInfo().serviceable, false)
  assert.equal(harness.observer.hostInfo().state, 'stopped')
  assert.equal(hostDeltas.includes(0), true, 'the host gate flip is a delta, never a silent change')
})

// ---------------------------------------------------------------------------
// Completion edges: exactly one follow read, classified (R12)
// ---------------------------------------------------------------------------

test('each true->false edge opens exactly one session/follow and a completed tail arms completedAt', async t => {
  const harness = harnessFor(t, { items: [baselineItem('s1', true, 5)] })
  await connect(harness)
  const socket = harness.sockets.sockets[0]
  socket.emitItem('events', { type: 'emit', event: 'api-session/status', args: ['s1', false] })
  const follows = followFrames(harness)
  assert.equal(follows.length, 1, 'one follow read per edge, never N resident follow streams')
  assert.deepEqual(follows[0]['payload'], {
    args: { request: { address: { kind: 'session', sessionId: 's1' }, maxMessages: 8 } },
  })
  const rowBefore = harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions[0]
  assert.equal(rowBefore.running, false)
  assert.equal(rowBefore.completedAt, null, 'the raw edge arms nothing until the read settles')
  // Duplicate edge before the read settles must not open a second follow.
  socket.emitItem('events', { type: 'emit', event: 'api-session/status', args: ['s1', false] })
  assert.equal(followFrames(harness).length, 1)
  socket.emitItem('follow-1', {
    type: 'snapshot',
    records: [{ type: 'event', event: { type: 'turn/end', seq: 7, time: 9, data: { turn: 1, reason: { kind: 'completed' } } } }],
  })
  await settle()
  const row = harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions[0]
  // 观察者用**结算时刻**的时钟打戳，而 harness.clock 是持续走的真实时钟：精确相等
  // 只在"恰好同一毫秒"时成立。断言落在本次交互的
  // 时间窗内：既排除 0/陈旧戳，也不依赖同毫秒。
  assert.ok((row.completedAt ?? 0) >= 1_000 && (row.completedAt ?? 0) <= harness.clock,
    `completedAt 必须在本次运行的时间窗内（得到 ${row.completedAt}，窗上限 ${harness.clock}）`)
  assert.equal(row.completedAtSource, 'observed')
  assert.equal(row.lastTurnEnd?.kind, 'completed')
  assert.equal(row.lastTurnEnd?.seq, 7)
  assert.equal(harness.observer.status().followReads, 1)
  assert.equal(harness.observer.status().degraded, false)
})

test('an aborted+user tail never arms unread but is recorded as lastTurnEnd', async t => {
  const harness = harnessFor(t, { items: [baselineItem('s1', true, 5)] })
  await connect(harness)
  const socket = harness.sockets.sockets[0]
  socket.emitItem('events', { type: 'emit', event: 'api-session/status', args: ['s1', false] })
  socket.emitItem('follow-1', {
    type: 'snapshot',
    records: [{ type: 'event', event: { type: 'turn/end', seq: 8, time: 1, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } } }],
  })
  await settle()
  const row = harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions[0]
  assert.equal(row.completedAt, null)
  assert.equal(row.completedAtSource, null)
  assert.equal(row.lastTurnEnd?.kind, 'aborted')
  assert.equal(row.lastTurnEnd?.cause, 'user')
})

test('a neutral (blocked) tail arms nothing', async t => {
  const harness = harnessFor(t, { items: [baselineItem('s1', true, 5)] })
  await connect(harness)
  const socket = harness.sockets.sockets[0]
  socket.emitItem('events', { type: 'emit', event: 'api-session/status', args: ['s1', false] })
  socket.emitItem('follow-1', {
    type: 'snapshot',
    records: [{ type: 'event', event: { type: 'turn/end', seq: 2, time: 1, data: { turn: 1, reason: { kind: 'blocked' } } } }],
  })
  await settle()
  const row = harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions[0]
  assert.equal(row.completedAt, null)
  assert.equal(row.lastTurnEnd?.kind, 'blocked')
})

test('an unreadable follow falls back to arming with the degraded marker', async t => {
  const harness = harnessFor(t, { items: [baselineItem('s1', true, 5)], reconcileMs: 1 })
  await connect(harness)
  const socket = harness.sockets.sockets[0]
  socket.emitItem('events', { type: 'emit', event: 'api-session/status', args: ['s1', false] })
  socket.emitEnd('follow-1')
  await settle()
  const row = harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions[0]
  // 真实完成不得丢，但戳记是结算时刻而非 harness.clock 的读数。
  assert.ok((row.completedAt ?? 0) >= 1_000 && (row.completedAt ?? 0) <= harness.clock,
    `a real completion must not be lost（得到 ${row.completedAt}）`)
  assert.equal(row.lastTurnEnd, null, 'but it is never fabricated as a completed reason')
  assert.equal(row.completedAtSource, 'reconstructed', 'without turn/end this cannot authorize a native notification')
  assert.equal(harness.observer.status().degraded, true)
  assert.equal(harness.observer.status().followFailures, 1)

  harness.setItems([baselineItem('s1', false, 5)])
  await delay(5)
  harness.observer.kick('tick')
  await settle()
  assert.equal(followFrames(harness).length, 2, 'a later baseline retries the same pending classification')
  socket.emitItem('follow-2', {
    type: 'snapshot',
    records: [{ type: 'event', event: { type: 'turn/end', seq: 9, time: 2,
      data: { turn: 1, reason: { kind: 'completed' } } } }],
  })
  await settle()
  assert.equal(harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions[0]?.completedAtSource,
    'observed', 'only a classified tail may authorize the live completion')
})

test('a delayed old follow cannot write a completion into a newly running row', async t => {
  const harness = harnessFor(t, { items: [baselineItem('s1', true, 5)] })
  await connect(harness)
  const socket = harness.sockets.sockets[0]
  socket.emitItem('events', { type: 'emit', event: 'api-session/status', args: ['s1', false] })
  assert.equal(followFrames(harness).length, 1)
  socket.emitItem('events', { type: 'emit', event: 'api-session/status', args: ['s1', true] })
  socket.emitItem('follow-1', {
    type: 'snapshot',
    records: [{ type: 'event', event: { type: 'turn/end', seq: 7, time: 1,
      data: { turn: 1, reason: { kind: 'completed' } } } }],
  })
  await settle()
  const row = harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions[0]
  assert.equal(row?.running, true)
  assert.equal(row?.completedAt, null)
})

test('a baseline-found stop after a restart is re-classified (gap reconstruction, R3)', async t => {
  const stateDir = scratch(t)
  const seed = harnessFor(t, { stateDir, items: [baselineItem('s1', true, 5)] })
  await connect(seed)
  await seed.store.flush()
  seed.observer.stop()
  seed.store.dispose()

  const restart = harnessFor(t, { stateDir, items: [baselineItem('s1', false, 5)] })
  await connect(restart)
  assert.equal(followFrames(restart).length, 1, 'the stored running candidate is re-read, never armed raw')
  restart.sockets.sockets[0].emitItem('follow-1', {
    type: 'snapshot',
    records: [{ type: 'event', event: { type: 'turn/end', seq: 3, time: 1, data: { turn: 1, reason: { kind: 'completed' } } } }],
  })
  await settle()
  const row = restart.store.snapshotFor('sse', restart.observer.hostInfo()).sessions[0]
  assert.equal(row.completedAtSource, 'reconstructed')
  assert.equal(row.completedAt !== null, true)
})

// ---------------------------------------------------------------------------
// Waterfall observer discipline
// ---------------------------------------------------------------------------

test('a waterfall is held while no downstream mux client exists (never settled)', async t => {
  const stateDir = scratch(t)
  const harness = harnessFor(t, { stateDir, items: [baselineItem('s1', false, 5)], attached: false, waterfallGraceMs: 0 })
  await connect(harness)
  harness.sockets.sockets[0].emitItem('events', {
    type: 'waterfall', event: 'approval/request', eventId: 'w1', agentId: 's1', request: { question: 'TOP-SECRET-QUESTION' },
  })
  await settle()
  const row = harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions[0]
  assert.equal(row.pendingKind, 'approval')
  assert.equal(harness.calls.calls.some(entry => entry.method === '$events/result'), false,
    'no downstream client: never answer next (that would settle the approval as unavailable)')
  assert.equal(harness.observer.status().heldWaterfalls, 1)
  // The request payload is never stored: flush and scan the snapshot bytes.
  await harness.store.flush()
  const text = readFileSync(join(stateDir, 'session-state', 'state.json'), 'utf8')
  assert.equal(text.includes('TOP-SECRET-QUESTION'), false, 'waterfall request payloads never reach the snapshot')
  assert.equal(text.includes('TOP-SECRET'), false)
})

test('a held waterfall is delegated with next once a downstream client exists and the grace elapsed', async t => {
  const harness = harnessFor(t, { items: [baselineItem('s1', false, 5)], attached: true, waterfallGraceMs: 0 })
  await connect(harness)
  harness.sockets.sockets[0].emitItem('events', {
    type: 'waterfall', event: 'user-questions/request', eventId: 'w2', agentId: 's1', request: { question: 'x' },
  })
  await settle()
  const resultCalls = harness.calls.calls.filter(entry => entry.method === '$events/result')
  assert.equal(resultCalls.length, 1)
  assert.deepEqual(resultCalls[0].payload, {
    args: { clientId: 'mux-client-1', eventId: 'w2', outcome: { kind: 'next' } },
  })
  harness.sockets.sockets[0].emitItem('events', { type: 'cancel', eventId: 'w2' })
  await settle()
  assert.equal(harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions[0].pendingKind, null)
})

test('cancelling one request preserves other requests and never clears the next run', async t => {
  const harness = harnessFor(t, { items: [baselineItem('s1', false, 5)] })
  await connect(harness)
  const socket = harness.sockets.sockets[0]
  const pending = () => harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions[0].pendingKind
  const request = (eventId: string, event: string) =>
    socket.emitItem('events', { type: 'waterfall', event, eventId, agentId: 's1', request: {} })
  const cancel = (eventId: string) => socket.emitItem('events', { type: 'cancel', eventId })
  request('old', 'approval/request')
  request('new', 'user-questions/request')
  cancel('old')
  await settle()
  assert.equal(pending(), 'question')
  request('latest', 'approval/request')
  cancel('latest')
  await settle()
  assert.equal(pending(), 'question', 'the older request is still pending')
  socket.emitItem('events', { type: 'emit', event: 'api-session/status', args: ['s1', true] })
  request('next', 'approval/request')
  cancel('new')
  await settle()
  assert.equal(pending(), 'approval')
  cancel('next')
  await settle()
  assert.equal(pending(), null)
})

test('CC2-6: a baseline-absent retirement retires the waterfall pairing, so a stale cancel is inert', async t => {
  // 行退役（基线缺席单阶段删除）后，旧 eventId 的配对必须随行消亡：否则同 id 重建 + 新
  // waterfall 之后，过期 eventId 的 cancel 会清掉**新**待决位（renderer pendingWaterfalls 同规）。
  const harness = harnessFor(t, { items: [baselineItem('s1', false, 5)] })
  await connect(harness)
  const socket = harness.sockets.sockets[0]
  const row = () => harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions[0]
  socket.emitItem('events', { type: 'waterfall', event: 'approval/request', eventId: 'old', agentId: 's1', request: {} })
  await settle()
  assert.equal(row().pendingKind, 'approval')

  harness.setItems([])
  harness.observer.kick('tick')
  await settle()
  assert.equal(harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions.length, 0, '基线缺席即单阶段删除')

  harness.setItems([baselineItem('s1', false, 7)])
  harness.observer.kick('tick')
  await settle()
  socket.emitItem('events', { type: 'waterfall', event: 'user-questions/request', eventId: 'new', agentId: 's1', request: {} })
  await settle()
  assert.equal(row().pendingKind, 'question', '重建后的新待决位')

  socket.emitItem('events', { type: 'cancel', eventId: 'old' })
  await settle()
  assert.equal(row().pendingKind, 'question', '过期 eventId 的 cancel 必须惰性（回退即红：清掉重建后的新待决位）')
  socket.emitItem('events', { type: 'cancel', eventId: 'new' })
  await settle()
  assert.equal(row().pendingKind, null, '真 cancel 照常生效')
})

test('CC2-6: an explicit api-session/removed retires the waterfall pairing too', async t => {
  const harness = harnessFor(t, { items: [baselineItem('s1', false, 5)] })
  await connect(harness)
  const socket = harness.sockets.sockets[0]
  const row = () => harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions[0]
  socket.emitItem('events', { type: 'waterfall', event: 'approval/request', eventId: 'old', agentId: 's1', request: {} })
  await settle()
  assert.equal(row().pendingKind, 'approval')

  socket.emitItem('events', { type: 'emit', event: 'api-session/removed', args: ['s1'] })
  await settle()
  assert.equal(harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions.length, 0)

  socket.emitItem('events', { type: 'emit', event: 'api-session/added', args: [baselineItem('s1', false, 9)] })
  await settle()
  assert.equal(harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions.length, 1, '同 id 重建')
  socket.emitItem('events', { type: 'waterfall', event: 'user-questions/request', eventId: 'new', agentId: 's1', request: {} })
  await settle()
  assert.equal(row().pendingKind, 'question')

  socket.emitItem('events', { type: 'cancel', eventId: 'old' })
  await settle()
  assert.equal(row().pendingKind, 'question', '过期 eventId 的 cancel 必须惰性（回退即红）')
  socket.emitItem('events', { type: 'cancel', eventId: 'new' })
  await settle()
  assert.equal(row().pendingKind, null)
})

test('the grace window is honoured: no delegation before waterfallGraceMs', async t => {
  const harness = harnessFor(t, { items: [baselineItem('s1', false, 5)], attached: true, waterfallGraceMs: 120 })
  await connect(harness)
  harness.sockets.sockets[0].emitItem('events', {
    type: 'waterfall', event: 'approval/request', eventId: 'w3', agentId: 's1', request: {},
  })
  harness.observer.kick('tick')
  await settle()
  assert.equal(harness.calls.calls.some(entry => entry.method === '$events/result'), false)
  // The mux grace timer is a real timer (120 ms here). A fixed 200 ms sleep
  // races it under load: poll for the delegation instead. The assertions hold:
  // none before the window, exactly one after it.
  // The deadline is 5 s: the mux grace timer is real and the suite runs its
  // files concurrently, so a loaded machine can push the first tick past a
  // tighter deadline. A genuinely stuck observer still fails here.
  const deadline = Date.now() + 5_000
  let resultCalls: typeof harness.calls.calls = []
  do {
    await delay(20)
    resultCalls = harness.calls.calls.filter(entry => entry.method === '$events/result')
  } while (resultCalls.length === 0 && Date.now() < deadline)
  assert.equal(resultCalls.length, 1, 'the mux grace timer delegates after the window')
  assert.equal((resultCalls[0].payload as { args: { eventId: string } }).args.eventId, 'w3')
})

// ---------------------------------------------------------------------------
// Poll-mode cadence (R18/R20)
// ---------------------------------------------------------------------------

test('poll mode owns the unary baseline cadence while $events never becomes ready (R18)', async t => {
  const harness = harnessFor(t, { items: [baselineItem('s1', false, 5)], tickMs: 10, pollMs: 20 })
  harness.observer.start()
  harness.sockets.sockets[0].emitOpen() // socket open, ready frame never arrives
  await delay(70)
  assert.equal(harness.observer.status().mode, 'poll')
  assert.equal(harness.calls.calls.filter(entry => entry.method === 'session/list').length >= 1, true,
    'the observer polls session/list while the event stream is unavailable')
  assert.equal(harness.store.snapshotFor('poll', harness.observer.hostInfo()).sessions.length, 1)
})

test('S4/T2: a poll-mode wire snapshot latches diagnostics.baselines from the store, not the mux count', async t => {
  const harness = harnessFor(t, { items: [baselineItem('s1', false, 5)], tickMs: 10, pollMs: 20 })
  const surface = createChamberSessionState({
    logger: silentLogger, store: harness.store, observer: harness.observer, enabled: true,
  })
  t.after(() => surface.closeAllStreams())
  harness.observer.start()
  harness.sockets.sockets[0].emitOpen() // socket open, ready frame never arrives
  await delay(70)
  assert.equal(harness.observer.status().mode, 'poll')
  // mux 自己的 reconcile 计数恒 0（没有 ready 帧）——旧实现只认它，wire 闩锁被钉死在 0，
  // 渲染侧 listComplete 永假 ⇒ 离表清臂永久失效（已完成且随后离表的行残留蓝点）。
  assert.equal(harness.observer.status().muxBaselines, 0)
  assert.equal(harness.store.status().baselines >= 1, true,
    'a successful poll baseline must count in the store complete-baseline counter')
  const req = new FakeRequest('GET', '/chamber/session-state', {})
  const res = new FakeResponse()
  const pending = surface.handle(req as never, res as never, '/chamber/session-state')
  req.emit('end')
  await pending
  const body = res.json() as { mode: string; diagnostics: { baselines: number } }
  assert.equal(body.mode, 'poll')
  assert.equal(body.diagnostics.baselines >= 1, true,
    'wire diagnostics.baselines must be >= 1 ⇒ the renderer latches listComplete=true ⇒ 离表清臂生效')
  assert.equal(body.diagnostics.baselines, harness.store.status().baselines, 'single source: the store counter')
})

test('poll mode rejects a partial baseline without changing a previously running row', async t => {
  const harness = harnessFor(t, { items: [baselineItem('s1', true, 5)], tickMs: 10, pollMs: 20 })
  harness.observer.start()
  harness.sockets.sockets[0].emitOpen()
  await delay(70)
  assert.equal(harness.store.snapshotFor('poll', harness.observer.hostInfo()).sessions[0]?.running, true)
  harness.setItems([
    baselineItem('s1', false, 6),
    { sessionId: 's2', updatedAt: 6 },
  ])
  await delay(70)
  assert.equal(harness.store.snapshotFor('poll', harness.observer.hostInfo()).sessions[0]?.running, true,
    'a partial response must not be applied as a successful baseline')
  assert.equal(harness.observer.status().degraded, true)
})

test('a poll-mode running edge degrades to unknown instead of fabricating unread (R20)', async t => {
  const stateDir = scratch(t)
  const seed = createSessionStateStore({ stateDir, logger: silentLogger, now: () => 100 })
  seed.applyBaseline([baselineItem('s1', true, 5)], { at: 100 })
  await seed.flush()
  seed.dispose()
  const harness = harnessFor(t, { stateDir, items: [baselineItem('s1', false, 5)], tickMs: 10, pollMs: 15 })
  harness.observer.start()
  harness.sockets.sockets[0].emitOpen()
  await delay(70)
  const row = harness.store.snapshotFor('poll', harness.observer.hostInfo()).sessions[0]
  assert.equal(row.running, false)
  assert.equal(row.completedAt, null, 'no completion classification without a session/follow carrier')
  assert.equal(followFrames(harness).length, 0)
  assert.equal(harness.observer.status().degraded, true)
})

// ---------------------------------------------------------------------------
// R21 event silence
// ---------------------------------------------------------------------------

test('event silence triggers a resubscribe and a fresh baseline (R21)', async t => {
  const harness = harnessFor(t, { items: [baselineItem('s1', false, 5)], silenceTimeoutMs: 40 })
  await connect(harness)
  assert.equal(harness.sockets.sockets.length, 1)
  await delay(120)
  assert.equal(harness.sockets.sockets.length >= 2, true, 'silence resubscribes')
  assert.equal(harness.observer.status().degraded, true)
  assert.equal(harness.observer.status().ready, false, 'the new socket has not seen a ready frame yet')
  // The resubscribed socket reconciles a full baseline on its own ready frame.
  const second = harness.sockets.sockets[1]
  second.emitOpen()
  second.emitItem('events', { type: 'ready', clientId: 'mux-client-2' })
  await settle()
  assert.equal(harness.calls.calls.filter(entry => entry.method === 'session/list').length >= 2, true,
    'full reconciliation on every (re)connect')
})
// ---------------------------------------------------------------------------
// Goal facts (P2a): activation edges + epoch reset
// ---------------------------------------------------------------------------

test('goal activation edges reach the wire row and degrade to unknown on a fresh $events ready', async t => {
  // The raw session/list row (the mux projector reads
  // projections.values.goal, not the already-projected goal field).
  const items = [{
    sessionId: 's1', running: true, updatedAt: 5,
    projections: {
      values: {
        title: 'SECRET-TITLE',
        goal: {
          goal: { id: 'g1', revision: 1, phase: 'active', objective: 'SECRET-OBJECTIVE', maxGoalRounds: 10 },
          roundsStarted: 0, createdAt: 1, updatedAt: 5,
        },
      },
    },
  }]
  const harness = harnessFor(t, { items, silenceTimeoutMs: 40 })
  await connect(harness)
  harness.sockets.sockets[0].emitItem('events', {
    type: 'emit', event: 'goal/activation-changed',
    args: [{ sessionId: 's1', goal: { id: 'g1', revision: 1, activation: 'armed' } }],
  })
  await settle()
  let row = harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions[0]
  assert.deepEqual(row.goal, { goalId: 'g1', revision: 1, phase: 'active', updatedAt: 5, activation: 'armed' })

  // Silence resubscribe creates a NEW $events generation. Its emit frames have
  // no replay, so the process-local activation can no longer be trusted; the
  // durable phase/watermark come back from the fresh baseline.
  await delay(120)
  assert.equal(harness.sockets.sockets.length >= 2, true, 'silence resubscribes')
  const second = harness.sockets.sockets[1]
  second.emitOpen()
  second.emitItem('events', { type: 'ready', clientId: 'mux-client-2' })
  await settle()
  row = harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions[0]
  assert.deepEqual(row.goal, { goalId: 'g1', revision: 1, phase: 'active', updatedAt: 5 })
  assert.equal(row.goal?.activation, undefined)
})

test('goal activation identity survives the mux end-to-end: complete then a new goal never reads complete+armed', async t => {
  const rawItem = (goalId: string, updatedAt: number) => ({
    sessionId: 's1', running: true, updatedAt,
    projections: {
      values: {
        goal: {
          goal: { id: goalId, revision: 1, phase: 'active' },
          // Privacy: objective must never reach the row.
          objective: 'SECRET-OBJECTIVE',
          roundsStarted: 0, createdAt: 1, updatedAt,
        },
      },
    },
  })
  const harness = harnessFor(t, { items: [rawItem('g1', 5)] })
  await connect(harness)
  const socket = harness.sockets.sockets[0]
  // g1 completes (one follow read classifies the tail).
  socket.emitItem('events', { type: 'emit', event: 'api-session/status', args: ['s1', false] })
  socket.emitItem('follow-1', {
    type: 'snapshot',
    records: [{ type: 'event', event: { type: 'turn/end', seq: 3, time: 110, data: { turn: 1, reason: { kind: 'completed' } } } }],
  })
  await settle()

  // The new goal's armed edge arrives BEFORE session/list projects it. Binding
  // must keep it off the completed g1 row (no complete+armed wire row).
  socket.emitItem('events', {
    type: 'emit', event: 'goal/activation-changed',
    args: [{ sessionId: 's1', goal: { id: 'g2', revision: 1, activation: 'armed' } }],
  })
  await settle()
  let row = harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions[0]
  assert.equal(row.goal?.goalId, 'g1')
  assert.equal(row.goal?.activation, undefined, 'the previous goal never reads armed')
  assert.notEqual(row.completedAt, null, 'the completion is still on the wire')

  // The projection catches up (resync baseline): the retained edge lands on the
  // matching identity, so the new goal is known and armed — never unknown forever.
  harness.setItems([rawItem('g2', 7)])
  harness.observer.kick('resync')
  await settle()
  row = harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions[0]
  assert.deepEqual(row.goal, { goalId: 'g2', revision: 1, phase: 'active', updatedAt: 7, activation: 'armed' })
  assert.equal(JSON.stringify(row).includes('SECRET-OBJECTIVE'), false)
})

test('a host $events end releases the held waterfall pending row and never answers across generations', async t => {
  const stateDir = scratch(t)
  const harness = harnessFor(t, {
    stateDir,
    items: [baselineItem('s1', false, 5)],
    attached: false,
    waterfallGraceMs: 0,
    reconnectMinMs: 5,
    reconnectMaxMs: 5,
  })
  await connect(harness)
  harness.sockets.sockets[0].emitItem('events', {
    type: 'waterfall', event: 'approval/request', eventId: 'w-end', agentId: 's1', request: { question: 'x' },
  })
  await settle()
  assert.equal(harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions[0].pendingKind, 'approval')

  // 宿主流结束 $events：该代已死。hold 必须本地 cancel 收尾，gateway 的
  // pendingKind 不得滞留到下一代（否则该审批永远显示为待处理）。
  harness.sockets.sockets[0].emitEnd('events')
  await settle()
  assert.equal(harness.store.snapshotFor('poll', harness.observer.hostInfo()).sessions[0].pendingKind, null)
  assert.equal(harness.observer.status().ready, false)
  assert.equal(harness.observer.status().clientId, null)
  assert.equal(harness.calls.calls.some(entry => entry.method === '$events/result'), false)

  // 新代 ready 后即使下游客户端已挂上，旧 hold 也不补答（否则会以新 clientId
  // 定居一个已死的审批）。
  harness.setAttached(true)
  const deadline = Date.now() + 2_000
  while (harness.sockets.sockets.length < 2 && Date.now() < deadline) await delay(5)
  assert.equal(harness.sockets.sockets.length >= 2, true, 'the ended generation reconnects')
  const second = harness.sockets.sockets[1]
  second.emitOpen()
  second.emitItem('events', { type: 'ready', clientId: 'mux-client-2' })
  harness.observer.kick('tick')
  await settle()
  assert.equal(harness.calls.calls.some(entry => entry.method === '$events/result'), false)
  assert.equal(harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions[0].pendingKind, null)
})

test('a $events death withdraws the process-local activation and never resurrects it in poll mode', async t => {
  const rawItem = {
    sessionId: 's1', running: true, updatedAt: 5,
    projections: {
      values: {
        title: 'SECRET-TITLE',
        goal: {
          goal: { id: 'g1', revision: 1, phase: 'active', objective: 'SECRET-OBJECTIVE', maxGoalRounds: 10 },
          roundsStarted: 0, createdAt: 1, updatedAt: 5,
        },
      },
    },
  }
  const harness = harnessFor(t, {
    items: [rawItem], attached: false,
    reconnectMinMs: 5, reconnectMaxMs: 5, tickMs: 10, pollMs: 20,
  })
  await connect(harness)
  const socket = harness.sockets.sockets[0]
  socket.emitItem('events', {
    type: 'emit', event: 'goal/activation-changed',
    args: [{ sessionId: 's1', goal: { id: 'g1', revision: 1, activation: 'armed' } }],
  })
  await settle()
  let row = harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions[0]
  assert.deepEqual(row.goal, { goalId: 'g1', revision: 1, phase: 'active', updatedAt: 5, activation: 'armed' })

  // ready true -> false 同样是一次代际切换：emit 帧没有重放，死亡窗口里的
  // poll 基线不得继续携带上一代的 armed。撤回必须立即发生。
  socket.emitEnd('events')
  await settle()
  assert.equal(harness.observer.status().ready, false)
  assert.equal(harness.observer.status().mode, 'poll')
  // serviceable 语义：死的是事件流而不是宿主，poll 模式仍可服务。
  assert.equal(harness.observer.hostInfo().serviceable, true)
  assert.equal(harness.observer.hostInfo().state, 'ready')
  row = harness.store.snapshotFor('poll', harness.observer.hostInfo()).sessions[0]
  assert.equal(row.goal?.goalId, 'g1')
  assert.equal(row.goal?.activation, undefined)

  // 死亡窗口内 poll 基线继续对账：陈旧 activation 不回流。
  await delay(60)
  row = harness.store.snapshotFor('poll', harness.observer.hostInfo()).sessions[0]
  assert.equal(row.goal?.activation, undefined)
  assert.equal(JSON.stringify(row).includes('SECRET-OBJECTIVE'), false)

  // 新代 ready 是新的 $events 生命：host 的 emit 边沿重新建立 activation。
  const deadline = Date.now() + 2_000
  while (harness.sockets.sockets.length < 2 && Date.now() < deadline) await delay(5)
  assert.equal(harness.sockets.sockets.length >= 2, true, 'the ended generation reconnects')
  const second = harness.sockets.sockets[1]
  second.emitOpen()
  second.emitItem('events', { type: 'ready', clientId: 'mux-client-2' })
  await settle()
  second.emitItem('events', {
    type: 'emit', event: 'goal/activation-changed',
    args: [{ sessionId: 's1', goal: { id: 'g1', revision: 1, activation: 'disarmed' } }],
  })
  await settle()
  row = harness.store.snapshotFor('sse', harness.observer.hostInfo()).sessions[0]
  assert.deepEqual(row.goal, { goalId: 'g1', revision: 1, phase: 'active', updatedAt: 5, activation: 'disarmed' })
})

function deferredPoll() {
  type Result = Awaited<ReturnType<MuxUnaryCall>>
  const pending: Array<{ signal?: AbortSignal; resolve(value: Result): void; reject(error: Error): void }> = []
  const call: MuxUnaryCall = (_url, _method, _payload, options) =>
    new Promise<Result>((resolve, reject) => { pending.push({ signal: options?.signal, resolve, reject }) })
  const response = (id: string): Result => ({ result: { ok: true, value: { items: [baselineItem(id, false)] } } })
  return { pending, call, response }
}

test('a poll superseded by a ready mux cannot overwrite a newer complete baseline or its host gate', async t => {
  for (const rejectLate of [false, true]) {
    const { call, pending, response } = deferredPoll()
    const harness = harnessFor(t, { call })
    harness.observer.start()
    harness.observer.kick('host-ready')
    harness.observer.kick('host-ready')
    assert.equal(pending.length, 1, 'single poll for the same origin')
    const socket = harness.sockets.sockets[0]
    socket.emitOpen()
    socket.emitItem('events', { type: 'ready', clientId: 'fresh' })
    assert.equal(pending[0].signal?.aborted, true)
    pending[1].resolve(response('fresh'))
    await settle()
    const cursor = harness.store.status().cursor
    if (rejectLate) pending[0].reject(new Error('expired poll'))
    else pending[0].resolve(response('stale'))
    await settle()
    assert.equal(harness.store.status().cursor, cursor)
    assert.equal(harness.store.status().baselines, 1)
    assert.equal(harness.store.host().serviceable, true)
    assert.equal(harness.observer.status().degraded, false)
    assert.deepEqual(harness.store.snapshotFor('sse', harness.store.host()).sessions.map(row => row.sessionId), ['fresh'])
  }
})

test('poll cancellation on host replacement or stop leaves the new request in charge', async t => {
  const { call, pending, response } = deferredPoll()
  const harness = harnessFor(t, { call })
  harness.observer.start()
  harness.observer.kick('host-ready')
  harness.setBase('http://127.0.0.1:2222')
  harness.observer.kick('host-ready')
  assert.equal(pending[0].signal?.aborted, true)
  assert.equal(pending.length, 2)
  pending[0].resolve(response('old'))
  await settle()
  harness.observer.kick('host-ready')
  assert.equal(pending.length, 2, 'a late finally cannot clear the next single-flight slot')
  harness.observer.stop()
  assert.equal(pending[1].signal?.aborted, true)
  harness.observer.start()
  harness.observer.kick('host-ready')
  pending[2].resolve(response('new'))
  await settle()
  pending[1].resolve(response('stopped'))
  await settle()
  assert.deepEqual(harness.store.snapshotFor('poll', harness.store.host()).sessions.map(row => row.sessionId), ['new'])
  assert.equal(harness.store.status().baselines, 1)
})

test('stopping the observer during a follow keeps the old cancellation out of the next baseline', async t => {
  const harness = harnessFor(t, { items: [baselineItem('s', true, 1)] })
  await connect(harness)
  const socket = harness.sockets.sockets[0]
  socket.emitItem('events', { type: 'emit', event: 'api-session/status', args: ['s', false] })
  assert.equal(followFrames(harness).length, 1)
  harness.observer.stop()
  await settle()
  assert.equal(harness.store.status().turnEnds.unreadable, 0, 'cancelled reads carry no completion evidence')
  assert.equal(harness.store.snapshotFor('poll', harness.store.host()).sessions[0].completedAt, null)
  harness.setItems([baselineItem('s', false, 1)])
  harness.observer.start()
  const next = harness.sockets.sockets[1]
  next.emitOpen()
  next.emitItem('events', { type: 'ready', clientId: 'new' })
  await settle()
  assert.equal(followFrames(harness).length, 2, 'a confirmed stopped session can retry the edge')
  next.emitEnd('follow-2')
  await settle()
  assert.equal(harness.store.status().turnEnds.unreadable, 1)
})

test('a socket closing during a follow does not turn the mux cancellation into unread', async t => {
  const harness = harnessFor(t, { items: [baselineItem('s', true, 1)], reconnectMinMs: 60_000 })
  await connect(harness)
  const socket = harness.sockets.sockets[0]
  socket.emitItem('events', { type: 'emit', event: 'api-session/status', args: ['s', false] })
  assert.equal(followFrames(harness).length, 1)
  socket.emitEnd('events')
  await settle()
  assert.equal(harness.observer.status().ready, false)
  assert.equal(harness.observer.status().followFailures, 0)
  assert.equal(harness.store.status().turnEnds.unreadable, 0)
  assert.equal(harness.store.snapshotFor('poll', harness.store.host()).sessions[0].completedAt, null)
  harness.setItems([baselineItem('s', false, 1)])
  harness.observer.kick('host-ready')
  const next = harness.sockets.sockets[1]
  next.emitOpen()
  next.emitItem('events', { type: 'ready', clientId: 'new' })
  await settle()
  assert.equal(followFrames(harness).length, 2)
})

test('a pending follow loses authority immediately when the host endpoint changes', async t => {
  const harness = harnessFor(t, { items: [baselineItem('shared', true, 1)] })
  await connect(harness)
  const socket = harness.sockets.sockets[0]
  socket.emitItem('events', { type: 'emit', event: 'api-session/status', args: ['shared', false] })
  assert.equal(followFrames(harness).length, 1)
  harness.setBase('http://127.0.0.1:4444')
  assert.equal(harness.observer.hostInfo().serviceable, false)
  socket.emitEnd('follow-1')
  await settle()
  assert.equal(harness.observer.status().ready, false, 'the old carrier lost its endpoint')
  assert.equal(harness.observer.status().followFailures, 0)
  assert.equal(harness.store.status().turnEnds.unreadable, 0)
  assert.equal(harness.store.snapshotFor('poll', harness.store.host()).sessions[0].completedAt, null)
})

test('a changed address fences a pending live baseline and its queued events before the socket closes', async t => {
  const { call, pending, response } = deferredPoll()
  const harness = harnessFor(t, { call })
  await connect(harness)
  const first = harness.sockets.sockets[0]
  first.emitItem('events', { type: 'emit', event: 'api-session/status', args: ['old', true] })
  harness.setBase('http://127.0.0.1:4444')
  pending[0].resolve(response('old'))
  await settle()
  assert.equal(harness.store.status().baselines, 0)
  assert.equal(harness.store.snapshotFor('poll', harness.store.host()).sessions.length, 0)
  assert.equal(pending[0].signal?.aborted, true)
  const next = harness.sockets.sockets[1]
  next.emitOpen()
  next.emitItem('events', { type: 'ready', clientId: 'new' })
  first.emitItem('events', { type: 'emit', event: 'api-session/status', args: ['old', true] })
  pending[1].resolve(response('fresh'))
  await settle()
  assert.deepEqual(harness.store.snapshotFor('sse', harness.store.host()).sessions.map(row => row.sessionId), ['fresh'])
})

test('a repeated ready edge or an unsolicited event can reveal a replaced host without a close', async t => {
  for (const edge of ['ready', 'event']) {
    const harness = harnessFor(t, { items: [baselineItem('shared', false)] })
    await connect(harness)
    const first = harness.sockets.sockets[0]
    harness.setBase('http://127.0.0.1:4444')
    if (edge === 'ready') harness.observer.start()
    else first.emitItem('events', { type: 'emit', event: 'api-session/status', args: ['shared', true] })
    assert.equal(harness.store.snapshotFor('poll', harness.store.host()).sessions[0]?.running, false)
    assert.equal(harness.sockets.sockets.length, 2, edge)
    harness.observer.start()
    assert.equal(harness.sockets.sockets.length, 2, 'each replacement opens just one socket')
  }
})
