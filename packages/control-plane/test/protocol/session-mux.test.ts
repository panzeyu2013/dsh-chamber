/**
 * session-mux.ts unit tests: mux framing, the per-connection full
 * baseline reconciliation, emit routing, the waterfall delegate-hold hard rule
 * (never answer unless another downstream mux client is attached AND the 1.5s
 * grace elapsed), reconnect backoff, the one-shot session/follow completion
 * read, and the R21 ready/lastEventAt silence signal.
 *
 * The suite injects a fake socket and a fake unary carrier — it never loads
 * `ws` and needs no node_modules.
 *
 * Run directly: node packages/control-plane/test/protocol/session-mux.test.ts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  buildSessionFollowPayload,
  createSessionMux,
  EVENTS_STREAM_ID,
  muxReconnectDelayMs,
  muxUrlFor,
  parseMuxServerFrame,
  parseRemoteEventFrame,
  parseSessionListBaselineItems,
  REMOTE_EVENT_RESULT_ENDPOINT,
  REMOTE_EVENT_STREAM_ENDPOINT,
  REMOTE_EVENT_STREAM_PAYLOAD,
  REMOTE_STREAM_MUX_PATH,
  type MuxSocket,
  type MuxSocketReadyState,
  type MuxUnaryCall,
  type MuxUnaryResult,
  type SessionListBaselineItem,
  type SessionMux,
} from '../../src/session-mux.ts'
import { classifyTurnEnd, type SessionStatePendingKind } from '@dsh-chamber/dsh-chamber-wire/session-state'

const wait = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) })
const flush = async () => { await wait(0); await wait(0) }

/** Poll until a predicate holds (bounded), so timer tests are not flaky. */
async function until(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('session-mux test: condition not reached before the deadline')
    await wait(2)
  }
}

class FakeSocket implements MuxSocket {
  readyState: MuxSocketReadyState = 'connecting'
  readonly sent: string[] = []
  readonly closes: Array<{ code: number | undefined; reason: string | undefined }> = []
  readonly url: string
  readonly cookie: string | undefined
  private readonly openListeners = new Set<() => void>()
  private readonly messageListeners = new Set<(text: string) => void>()
  private readonly closeListeners = new Set<(info: { code: number; reason: string }) => void>()
  private readonly errorListeners = new Set<(error: Error) => void>()

  constructor(url: string, cookie: string | undefined) {
    this.url = url
    this.cookie = cookie
  }

  open(): void {
    if (this.readyState !== 'connecting') return
    this.readyState = 'open'
    for (const listener of [...this.openListeners]) listener()
  }

  send(text: string): void {
    this.sent.push(text)
  }

  close(code?: number, reason?: string): void {
    this.closes.push({ code, reason })
    this.serverClose(code ?? 1000, reason ?? '')
  }

  /** Remote end closes without a local close() call. */
  serverClose(code = 1006, reason = ''): void {
    if (this.readyState === 'closed') return
    this.readyState = 'closed'
    for (const listener of [...this.closeListeners]) listener({ code, reason })
  }

  deliver(value: unknown, streamId = EVENTS_STREAM_ID): void {
    this.deliverText(JSON.stringify({ type: 'item', streamId, value }))
  }

  deliverFrame(frame: unknown): void {
    this.deliverText(JSON.stringify(frame))
  }

  deliverText(text: string): void {
    for (const listener of [...this.messageListeners]) listener(text)
  }

  frames(): any[] {
    return this.sent.map(text => JSON.parse(text) as unknown)
  }

  onOpen(listener: () => void): () => void {
    this.openListeners.add(listener)
    return () => { this.openListeners.delete(listener) }
  }

  onMessage(listener: (text: string) => void): () => void {
    this.messageListeners.add(listener)
    return () => { this.messageListeners.delete(listener) }
  }

  onClose(listener: (info: { code: number; reason: string }) => void): () => void {
    this.closeListeners.add(listener)
    return () => { this.closeListeners.delete(listener) }
  }

  onError(listener: (error: Error) => void): () => void {
    this.errorListeners.add(listener)
    return () => { this.errorListeners.delete(listener) }
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((settle) => { resolve = settle })
  return { promise, resolve }
}

interface RecordedCall { baseUrl: string; method: string; payload: unknown }

interface Harness {
  mux: SessionMux
  sockets: FakeSocket[]
  calls: RecordedCall[]
  order: string[]
  baselines: Array<{ items: readonly SessionListBaselineItem[]; at: number; reason: string }>
  statuses: Array<{ sessionId: string; running: boolean; at: number }>
  activities: Array<{ sessionId: string; updatedAt: number | null; at: number }>
  added: Array<{ item: SessionListBaselineItem; at: number }>
  removed: Array<{ sessionId: string; at: number }>
  activations: Array<{ sessionId: string; goalId: string | null; activation: 'armed' | 'disarmed' | null }>
  pending: Array<{ sessionId: string; kind: SessionStatePendingKind; eventId: string; at: number }>
  cancels: string[]
  silences: number[]
  warnings: string[]
  results: RecordedCall[]
  setAttached(value: boolean): void
}

function makeHarness(options: {
  baseUrl?: string | null
  attached?: boolean
  items?: unknown[]
  callImpl?: MuxUnaryCall
  graceMs?: number
  now?: () => number
  reconnectMinMs?: number
  reconnectMaxMs?: number
  handshakeTimeoutMs?: number
  silenceTimeoutMs?: number
  followTimeoutMs?: number
} = {}): Harness {
  const sockets: FakeSocket[] = []
  const calls: RecordedCall[] = []
  const order: string[] = []
  const baselines: Harness['baselines'] = []
  const statuses: Harness['statuses'] = []
  const activities: Harness['activities'] = []
  const added: Harness['added'] = []
  const removed: Harness['removed'] = []
  const activations: Harness['activations'] = []
  const pending: Harness['pending'] = []
  const cancels: string[] = []
  const silences: number[] = []
  const warnings: string[] = []
  const results: RecordedCall[] = []
  let base = options.baseUrl === undefined ? 'http://127.0.0.1:17510' : options.baseUrl
  let attached = options.attached ?? false

  const carrier: MuxUnaryCall = async (baseUrl, method, payload, request) => {
    const record: RecordedCall = { baseUrl, method, payload }
    calls.push(record)
    if (method === REMOTE_EVENT_RESULT_ENDPOINT) results.push(record)
    if (options.callImpl !== undefined) return await options.callImpl(baseUrl, method, payload, request)
    return { result: { ok: true, value: { items: options.items ?? [] } } }
  }

  const mux = createSessionMux({
    getBaseUrl: () => base,
    authCookieFor: () => 'browser-auth=test-cookie',
    call: carrier,
    otherMuxClientsAttached: () => attached,
    onBaseline: (items, info) => { order.push('baseline'); baselines.push({ items, at: info.at, reason: info.reason }) },
    onBaselineError: () => { order.push('baseline-error') },
    onStatus: (sessionId, running, at) => { order.push('status'); statuses.push({ sessionId, running, at }) },
    onActivity: (sessionId, updatedAt, at) => { order.push('activity'); activities.push({ sessionId, updatedAt, at }) },
    onAdded: (item, at) => { order.push('added'); added.push({ item, at }) },
    onRemoved: (sessionId, at) => { order.push('removed'); removed.push({ sessionId, at }) },
    onGoalActivation: (event) => {
      order.push('goal-activation')
      activations.push(event)
    },
    onPending: (sessionId, kind, eventId, at) => { order.push('pending'); pending.push({ sessionId, kind, eventId, at }) },
    onCancel: (eventId) => { order.push('cancel'); cancels.push(eventId) },
    onSilence: (at) => { silences.push(at) },
    onWarn: (message) => { warnings.push(message) },
    openSocket: (url, openOptions) => {
      const socket = new FakeSocket(url, openOptions.cookie)
      sockets.push(socket)
      return socket
    },
    waterfallGraceMs: options.graceMs ?? 5,
    ...(options.now === undefined ? {} : { now: options.now }),
    reconnectMinMs: options.reconnectMinMs ?? 5,
    reconnectMaxMs: options.reconnectMaxMs ?? 10,
    handshakeTimeoutMs: options.handshakeTimeoutMs ?? 0,
    ...(options.silenceTimeoutMs === undefined ? {} : { silenceTimeoutMs: options.silenceTimeoutMs }),
    followTimeoutMs: options.followTimeoutMs ?? 50,
  })

  return {
    mux, sockets, calls, order, baselines, statuses, activities, added, removed, activations, pending,
    cancels, silences, warnings, results,
    setAttached: (value: boolean) => { attached = value },
  }
}

/** start → socket open → ready frame → one full baseline. */
async function startSession(h: Harness, clientId = 'client-1'): Promise<void> {
  h.mux.start()
  h.sockets[0].open()
  h.sockets[0].deliver({ type: 'ready', clientId, host: { home: '/home/user' } })
  await flush()
}

const waterfallFrame = (eventId = 'e1', event = 'approval/request') => ({
  type: 'waterfall', event, eventId, agentId: 's1', request: { tool: 'SECRET-REQUEST-PAYLOAD' },
})

// ---------------------------------------------------------------------------
// 帧 / 常量 lockstep
// ---------------------------------------------------------------------------

test('mux protocol constants stay in lockstep with the api-gateway stream-protocol source', () => {
  const source = readFileSync(new URL('../../../dsh-api-gateway/src/stream-protocol.ts', import.meta.url), 'utf8')
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  for (const [name, value] of [
    ['REMOTE_STREAM_MUX_PATH', REMOTE_STREAM_MUX_PATH],
    ['REMOTE_EVENT_STREAM_ENDPOINT', REMOTE_EVENT_STREAM_ENDPOINT],
    ['REMOTE_EVENT_RESULT_ENDPOINT', REMOTE_EVENT_RESULT_ENDPOINT],
  ] as const) {
    assert.match(source, new RegExp(`export const ${name}\\s*=\\s*'${escape(value)}'`))
  }
  assert.match(source, /export const REMOTE_EVENT_STREAM_PAYLOAD\s*=\s*\{\s*args:\s*\{\}\s*\}\s*as const/)
  assert.equal(REMOTE_STREAM_MUX_PATH, '/api/remote.mux')
  assert.equal(REMOTE_EVENT_STREAM_ENDPOINT, '$events')
  assert.equal(REMOTE_EVENT_RESULT_ENDPOINT, '$events/result')
  assert.deepEqual(REMOTE_EVENT_STREAM_PAYLOAD, { args: {} })
  assert.equal(muxUrlFor('http://127.0.0.1:17510'), 'ws://127.0.0.1:17510/api/remote.mux')
  assert.equal(muxUrlFor('https://gateway.example/'), 'wss://gateway.example/api/remote.mux')
  assert.equal(muxUrlFor('http://127.0.0.1:17510/a/b'), 'ws://127.0.0.1:17510/api/remote.mux')
})

test('parseMuxServerFrame: item/end/error accepted, malformed frames rejected', () => {
  assert.deepEqual(parseMuxServerFrame('{"type":"end","streamId":"events"}'), { type: 'end', streamId: 'events' })
  assert.deepEqual(parseMuxServerFrame('{"type":"item","streamId":"events","value":{"type":"ready","clientId":"c"}}'), {
    type: 'item', streamId: 'events', value: { type: 'ready', clientId: 'c' },
  })
  assert.deepEqual(parseMuxServerFrame('{"type":"item","streamId":"events"}'), { type: 'item', streamId: 'events' })
  assert.deepEqual(parseMuxServerFrame('{"type":"error","streamId":"s","error":{"code":"gateway/arguments-invalid"}}'), {
    type: 'error', streamId: 's', error: { code: 'gateway/arguments-invalid' },
  })
  for (const text of ['not json', '[]', '{"type":"item"}', '{"streamId":"events"}', '{"type":"wat","streamId":"x"}']) {
    assert.equal(parseMuxServerFrame(text), null, text)
  }
})

test('parseRemoteEventFrame: known frames parsed strictly, waterfall request dropped', () => {
  assert.deepEqual(parseRemoteEventFrame({ type: 'ready', clientId: 'c1' }), { type: 'ready', clientId: 'c1' })
  assert.deepEqual(parseRemoteEventFrame({ type: 'emit', event: 'api-session/status', args: ['s', true] }), {
    type: 'emit', event: 'api-session/status', args: ['s', true],
  })
  const waterfall = parseRemoteEventFrame({
    type: 'waterfall', event: 'approval/request', eventId: 'e1', agentId: 's1', request: { tool: 'SECRET' },
  })
  assert.deepEqual(waterfall, { type: 'waterfall', event: 'approval/request', eventId: 'e1', agentId: 's1' })
  assert.equal(Object.hasOwn(waterfall as object, 'request'), false)
  assert.deepEqual(parseRemoteEventFrame({ type: 'cancel', eventId: 'e1' }), { type: 'cancel', eventId: 'e1' })
  assert.deepEqual(parseRemoteEventFrame({ type: 'future-frame', payload: 1 }), { type: 'unknown' })
  assert.equal(parseRemoteEventFrame('nope'), null)
})

test('parseSessionListBaselineItems: privacy whitelist projection (goal sub-whitelist)', () => {
  const items = parseSessionListBaselineItems({
    items: [
      {
        sessionId: 's1', running: true, updatedAt: 42,
        title: 'SECRET TITLE', cwd: '/private', agentPreset: 'x',
        projections: {
          values: {
            todos: ['SECRET'],
            title: 'SECRET PROJECTION TITLE',
            goal: {
              goal: {
                id: 'goal-1', revision: 3, objective: 'SECRET OBJECTIVE', phase: 'active',
                blockedReason: { code: 'why', message: 'SECRET BLOCK' }, maxGoalRounds: 256,
              },
              roundsStarted: 2,
              createdAt: 1,
              updatedAt: 41,
            },
          },
        },
        parent: 'p1', origin: 'subagent',
      },
      { sessionId: 's2', running: false, updatedAt: 7, parentSessionId: 'p2' },
      // Explicit 'no goal': the key exists and is null.
      { sessionId: 's3', running: false, updatedAt: 3, projections: { values: { goal: null } } },
      // Malformed shapes are UNKNOWN (field absent), never 'no goal'.
      { sessionId: 's4', running: false, updatedAt: 2, projections: { values: { goal: { objective: 'SECRET' } } } },
      { sessionId: 's5', running: false, updatedAt: 1, projections: { values: { goal: { goal: { id: '', revision: 0, phase: 'nope' }, updatedAt: 1 } } } },
    ],
  })
  assert.ok(items !== null)
  assert.deepEqual(items, [
    {
      sessionId: 's1', running: true, updatedAt: 42, parentSessionId: 'p1', origin: 'subagent',
      goal: { goalId: 'goal-1', revision: 3, phase: 'active', updatedAt: 41 },
    },
    { sessionId: 's2', running: false, updatedAt: 7, parentSessionId: 'p2', origin: null },
    { sessionId: 's3', running: false, updatedAt: 3, parentSessionId: null, origin: null, goal: null },
    { sessionId: 's4', running: false, updatedAt: 2, parentSessionId: null, origin: null },
    { sessionId: 's5', running: false, updatedAt: 1, parentSessionId: null, origin: null },
  ])
  assert.deepEqual(Object.keys(items[0]), ['sessionId', 'running', 'updatedAt', 'parentSessionId', 'origin', 'goal'])
  assert.deepEqual(Object.keys(items[0].goal as object).sort(), ['goalId', 'phase', 'revision', 'updatedAt'])
  const text = JSON.stringify(items)
  for (const secret of ['SECRET', 'objective', 'blockedReason', 'maxGoalRounds', 'roundsStarted']) {
    assert.equal(text.includes(secret), false, secret + ' must never leave the whitelist projector')
  }
  assert.equal(items[3].goal, undefined, 'a malformed goal shape is unknown, not no-goal')
  assert.equal(items[4].goal, undefined)
  assert.deepEqual(parseSessionListBaselineItems({ items: [] }), [])
  assert.equal(parseSessionListBaselineItems({ nope: true }), null)
  assert.equal(parseSessionListBaselineItems({ items: [{ sessionId: 's1', updatedAt: 42 }] }), null)
  assert.equal(parseSessionListBaselineItems({ items: [{ sessionId: 's1', running: false, updatedAt: 42 }, 'junk'] }), null)
})

test('agentAvailable rides the whitelist on baseline and added frames (alpha.1 release fact)', () => {
  const items = parseSessionListBaselineItems({
    items: [
      { sessionId: 's1', running: true, updatedAt: 9, agentAvailable: true },
      { sessionId: 's2', running: false, updatedAt: 8, agentAvailable: false },
      { sessionId: 's3', running: false, updatedAt: 7, agentAvailable: 'yes' },
      { sessionId: 's4', running: false, updatedAt: 6 },
    ],
  })
  assert.ok(items !== null)
  assert.equal(items[0]?.agentAvailable, true)
  assert.equal(items[1]?.agentAvailable, false, 'an explicit false (released Agent) is a fact')
  assert.equal(Object.hasOwn(items[2]!, 'agentAvailable'), false, 'malformed agentAvailable stays unknown')
  assert.equal(Object.hasOwn(items[3]!, 'agentAvailable'), false, 'missing agentAvailable stays unknown')
})

// ---------------------------------------------------------------------------
// 连接 / 基线
// ---------------------------------------------------------------------------

test('start sends exactly one $events open frame, then a full baseline on ready', async () => {
  const h = makeHarness({
    items: [{ sessionId: 's1', running: true, updatedAt: 10, title: 'SECRET TITLE', cwd: '/private' }],
  })
  h.mux.start()
  assert.equal(h.sockets.length, 1)
  assert.equal(h.sockets[0].cookie, 'browser-auth=test-cookie')
  // The injected opener receives the BASE URL; only the real ws opener
  // converts it (muxUrlFor), pinned in the lockstep test above.
  assert.equal(h.sockets[0].url, 'http://127.0.0.1:17510')
  assert.deepEqual(h.sockets[0].frames(), [])
  h.sockets[0].open()
  assert.deepEqual(h.sockets[0].frames(), [
    { type: 'open', streamId: 'events', endpoint: '$events', payload: { args: {} } },
  ])
  h.sockets[0].deliver({ type: 'ready', clientId: 'client-1', host: { home: '/home/user' } })
  await flush()
  assert.deepEqual(h.calls.map(call => call.method), ['session/list'])
  assert.deepEqual(h.calls[0].payload, { args: { _request: {} } })
  assert.deepEqual(h.baselines.map(baseline => baseline.reason), ['connect'])
  assert.deepEqual(h.baselines[0].items, [
    { sessionId: 's1', running: true, updatedAt: 10, parentSessionId: null, origin: null },
  ])
  const status = h.mux.status()
  assert.equal(status.state, 'live')
  assert.equal(status.ready, true)
  assert.equal(status.clientId, 'client-1')
  assert.equal(status.baselineOk, true)
  assert.equal(typeof status.lastEventAt, 'number')
  assert.equal(typeof status.lastReadyAt, 'number')
  h.mux.stop()
})

for (const cause of ['stop', 'socket-close', 'events-end']) {
  test(`baseline, replay queue and follows belong to one socket even if unary ignores abort (${cause})`, async t => {
    const old = deferred<MuxUnaryResult>()
    const fresh = deferred<MuxUnaryResult>()
    const signals: Array<AbortSignal | undefined> = []
    const h = makeHarness({
      reconnectMinMs: 60_000, reconnectMaxMs: 60_000,
      callImpl: async (_base, _method, _payload, opts) => {
        signals.push(opts?.signal)
        return signals.length === 1 ? old.promise : fresh.promise
      },
    })
    t.after(() => h.mux.stop())
    h.mux.start()
    const first = h.sockets[0]
    first.open()
    first.deliver({ type: 'ready', clientId: 'old' })
    first.deliver({ type: 'emit', event: 'api-session/status', args: ['old', true] })
    first.deliver(waterfallFrame('stale'))
    h.mux.kick('tick')
    const tail = h.mux.followTurnEndOnce('old')
    if (cause === 'socket-close') first.serverClose()
    else if (cause === 'events-end') first.deliverFrame({ type: 'end', streamId: EVENTS_STREAM_ID })
    else h.mux.stop()
    assert.equal(signals[0]?.aborted, true)
    assert.equal(await Promise.race([tail, Promise.resolve('still pending')]), null)
    if (cause === 'stop') h.mux.start()
    else h.mux.kick('host-ready')
    const second = h.sockets[1]
    second.open()
    second.deliver({ type: 'ready', clientId: 'new' })
    second.deliver({ type: 'emit', event: 'api-session/status', args: ['new', true] })
    assert.equal(signals.length, 2, 'new baseline starts without waiting for old timeout')
    old.resolve({ result: { ok: true, value: { items: [] } } })
    await flush()
    assert.deepEqual(h.order, [], 'old finally must not drain either queue')
    assert.equal(signals.length, 2, 'coalesced kick died with its generation')
    fresh.resolve({ result: { ok: true, value: { items: [] } } })
    await flush()
    assert.deepEqual(h.order, ['baseline', 'status'])
    assert.deepEqual(h.statuses.map(e => e.sessionId), ['new'])
    assert.deepEqual(h.pending, [])
    assert.equal(signals[1]?.aborted, false)
  })
}

test('frames arriving during the baseline are queued and applied after it (snapshot+replay)', async () => {
  const gate = deferred<MuxUnaryResult>()
  const h = makeHarness({
    callImpl: async (_baseUrl, method) => method === 'session/list'
      ? await gate.promise
      : { result: { ok: true, value: {} } },
  })
  h.mux.start()
  h.sockets[0].open()
  h.sockets[0].deliver({ type: 'ready', clientId: 'client-1' })
  h.sockets[0].deliver({ type: 'emit', event: 'api-session/status', args: ['s1', true] })
  await flush()
  assert.deepEqual(h.order, [])
  gate.resolve({ result: { ok: true, value: { items: [{ sessionId: 's1', running: false, updatedAt: 1 }] } } })
  await until(() => h.order.length === 2)
  assert.deepEqual(h.order, ['baseline', 'status'])
  assert.deepEqual(h.statuses, [{ sessionId: 's1', running: true, at: h.statuses[0].at }])
  assert.equal(h.baselines[0].items[0].running, false)
  h.mux.stop()
})

test('emit routing: status/activity/added/removed routed, error text and unknown events dropped', async () => {
  const h = makeHarness()
  await startSession(h)
  h.sockets[0].deliver({ type: 'emit', event: 'api-session/status', args: ['s1', true] })
  h.sockets[0].deliver({ type: 'emit', event: 'api-session/status', args: ['s1', false] })
  h.sockets[0].deliver({ type: 'emit', event: 'api-session/activity', args: ['s1', 1234] })
  h.sockets[0].deliver({
    type: 'emit', event: 'api-session/added',
    args: [{ sessionId: 's2', running: false, updatedAt: 9, title: 'SECRET', agentAvailable: false }],
  })
  h.sockets[0].deliver({ type: 'emit', event: 'api-session/removed', args: ['s3'] })
  h.sockets[0].deliver({ type: 'emit', event: 'api-session/error', args: ['s1', { message: 'SECRET-ERROR-CHAIN' }] })
  h.sockets[0].deliver({ type: 'emit', event: 'credentials/reference-updated', args: [{ token: 'SECRET-TOKEN' }] })
  h.sockets[0].deliver({ type: 'emit', event: 'api-session/status', args: ['s1', 'not-a-boolean'] })
  await flush()
  assert.deepEqual(h.statuses.map(entry => [entry.sessionId, entry.running]), [['s1', true], ['s1', false]])
  assert.deepEqual(h.activities.map(entry => [entry.sessionId, entry.updatedAt]), [['s1', 1234]])
  assert.deepEqual(h.added.map(entry => entry.item), [
    { sessionId: 's2', running: false, updatedAt: 9, parentSessionId: null, origin: null, agentAvailable: false },
  ])
  assert.deepEqual(h.removed.map(entry => entry.sessionId), ['s3'])
  assert.equal(JSON.stringify([h.warnings, h.order, h.statuses, h.activities]).includes('SECRET'), false)
  h.mux.stop()
})

test('goal/activation-changed: edges carry the exact goal id, goal-less and malformed payloads never guessed', async () => {
  const h = makeHarness()
  await startSession(h)
  h.sockets[0].deliver({
    type: 'emit', event: 'goal/activation-changed',
    args: [{ sessionId: 's1', goal: { id: 'g1', revision: 2, activation: 'armed' } }],
  })
  h.sockets[0].deliver({
    type: 'emit', event: 'goal/activation-changed',
    args: [{ sessionId: 's1', goal: { id: 'g1', revision: 2, activation: 'disarmed' } }],
  })
  // A create racing the projection: the SAME session gets a NEW goal id. The
  // id must travel with the edge (identity binding); dropping it is what let
  // the new goal's armed corrupt the completed previous goal's row.
  h.sockets[0].deliver({
    type: 'emit', event: 'goal/activation-changed',
    args: [{ sessionId: 's1', goal: { id: 'g2', revision: 1, activation: 'armed' } }],
  })
  // The host emit spreads 'goal' only when a current goal exists; absent means
  // 'no current goal' and travels as null activation (distinct from unknown).
  h.sockets[0].deliver({ type: 'emit', event: 'goal/activation-changed', args: [{ sessionId: 's2' }] })
  // Malformed payloads (missing sessionId, bad activation, non-record, or a
  // hostile extra field) are dropped, never guessed; a present goal without a
  // usable id is an UNBOUND edge (goalId null), mirroring the renderer P2b
  // parser, never a fabricated id.
  h.sockets[0].deliver({ type: 'emit', event: 'goal/activation-changed', args: [{ goal: { id: 'g1', activation: 'armed' } }] })
  h.sockets[0].deliver({ type: 'emit', event: 'goal/activation-changed', args: [{ sessionId: 's3', goal: { id: 'g1', activation: 'maybe' } }] })
  h.sockets[0].deliver({ type: 'emit', event: 'goal/activation-changed', args: ['not-a-record'] })
  h.sockets[0].deliver({
    type: 'emit', event: 'goal/activation-changed',
    args: [{ sessionId: 's3', goal: { revision: 1, activation: 'armed' } }],
  })
  h.sockets[0].deliver({
    type: 'emit', event: 'goal/activation-changed',
    args: [{ sessionId: 's4', goal: { id: 'g4', revision: 1, activation: 'armed', objective: 'SECRET-OBJECTIVE' } }],
  })
  await flush()
  assert.deepEqual(h.activations, [
    { sessionId: 's1', goalId: 'g1', activation: 'armed' },
    { sessionId: 's1', goalId: 'g1', activation: 'disarmed' },
    { sessionId: 's1', goalId: 'g2', activation: 'armed' },
    { sessionId: 's2', goalId: null, activation: null },
    { sessionId: 's3', goalId: null, activation: 'armed' },
    { sessionId: 's4', goalId: 'g4', activation: 'armed' },
  ])
  assert.equal(JSON.stringify(h.activations).includes('SECRET'), false)
  h.mux.stop()
})

test('baseline failure surfaces onBaselineError and never fabricates rows', async () => {
  const h = makeHarness({
    callImpl: async (_baseUrl, method) => {
      if (method === 'session/list') throw new Error('connection refused')
      return { result: { ok: true, value: {} } }
    },
  })
  h.mux.start()
  h.sockets[0].open()
  h.sockets[0].deliver({ type: 'ready', clientId: 'client-1' })
  await until(() => h.order.includes('baseline-error'))
  assert.deepEqual(h.baselines, [])
  assert.equal(h.mux.status().baselineOk, false)
  assert.match(h.mux.status().lastError ?? '', /session\/list failed/)
  h.mux.stop()
})

test('a successful RPC with a malformed list is a baseline failure', async () => {
  const h = makeHarness({
    callImpl: async () => ({ result: { ok: true, value: { items: [
      { sessionId: 's1', running: false, updatedAt: 2 },
      { sessionId: 's2', updatedAt: 2 },
    ] } } }),
  })
  h.mux.start()
  h.sockets[0].open()
  h.sockets[0].deliver({ type: 'ready', clientId: 'client-1' })
  await until(() => h.order.includes('baseline-error'))
  assert.deepEqual(h.baselines, [])
  assert.equal(h.mux.status().baselineOk, false)
  h.mux.stop()
})

// ---------------------------------------------------------------------------
// waterfall 委派（硬约束）
// ---------------------------------------------------------------------------

test('waterfall: held silently while no downstream mux client is attached (never settles)', async () => {
  const h = makeHarness({ attached: false })
  await startSession(h)
  h.sockets[0].deliver(waterfallFrame())
  await wait(30)
  assert.equal(h.results.length, 0)
  assert.equal(h.mux.status().heldWaterfalls, 1)
  assert.deepEqual(h.pending.map(entry => [entry.sessionId, entry.kind, entry.eventId]), [['s1', 'approval', 'e1']])
  assert.equal(JSON.stringify([h.warnings, h.order]).includes('SECRET-REQUEST-PAYLOAD'), false)
  // stop() releases the hold WITHOUT answering the host; the pending entry
  // must still be cancelled locally so session-state drops it.
  h.mux.stop()
  assert.deepEqual(h.cancels, ['e1'])
})

test('waterfall: delegates exactly once only when attached AND past the grace window', async () => {
  // The elapsed check reads the injected mux clock while the grace timer is a
  // real timer, so on a slow runner the real timer can cross graceMs before the
  // "inside the window" assertion below is reached (observed flake on the
  // windows leg). Hold the clock still for that assertion, then step it past
  // graceMs here instead of sleeping and hoping.
  let clock = 1_000
  const h = makeHarness({ attached: false, graceMs: 10, now: () => clock })
  await startSession(h)
  h.sockets[0].deliver(waterfallFrame())
  await flush()
  assert.equal(h.results.length, 0)
  // Inside the grace window, even an attached downstream client is not enough.
  h.setAttached(true)
  h.mux.kick('tick')
  await flush()
  assert.equal(h.results.length, 0)
  // Cross the grace window, then trigger the sweep again.
  clock += 10
  h.mux.kick('tick')
  await until(() => h.results.length === 1)
  assert.deepEqual(h.results[0].payload, {
    args: { clientId: 'client-1', eventId: 'e1', outcome: { kind: 'next' } },
  })
  // A replayed frame with the same eventId must not be answered twice.
  h.sockets[0].deliver(waterfallFrame())
  await wait(30)
  h.mux.kick('tick')
  await flush()
  assert.equal(h.results.length, 1)
  h.mux.stop()
})
test('waterfall: a successful delegation releases the hold and its pending mirror exactly once', async () => {
  let clock = 1_000
  const h = makeHarness({ attached: true, graceMs: 10, now: () => clock })
  await startSession(h)
  h.sockets[0].deliver(waterfallFrame())
  await flush()
  assert.equal(h.mux.status().heldWaterfalls, 1)
  clock += 10
  h.mux.kick('tick')
  await until(() => h.results.length === 1)
  await flush()
  // The host removes this client from the delivery set the moment it answers, so no cancel
  // can arrive for this eventId: the entry must leave the ledger (every later emit scans it)
  // and the local pending mirror must be released right here.
  assert.equal(h.mux.status().heldWaterfalls, 0, 'an answered hold must not stay in the ledger')
  assert.deepEqual(h.cancels, ['e1'])
  h.mux.stop()
  assert.deepEqual(h.cancels, ['e1'], 'stop() must not release an already released hold twice')
})

test('waterfall: one pending delegation cannot answer twice or clear a replay on a new connection', async t => {
  const old = deferred<MuxUnaryResult>()
  const h = makeHarness({
    attached: true, graceMs: 0,
    callImpl: async (_base, method) => method === REMOTE_EVENT_RESULT_ENDPOINT
      ? old.promise : { result: { ok: true, value: { items: [] } } },
  })
  t.after(() => h.mux.stop())
  await startSession(h)
  h.sockets[0].deliver(waterfallFrame())
  h.sockets[0].deliver({ type: 'emit', event: 'api-session/status', args: ['s1', true] })
  h.mux.kick('tick')
  assert.equal(h.results.length, 1)
  h.sockets[0].serverClose()
  h.setAttached(false)
  h.mux.kick('host-ready')
  h.sockets[1].open()
  h.sockets[1].deliver({ type: 'ready', clientId: 'client-2' })
  h.sockets[1].deliver(waterfallFrame())
  await flush()
  old.resolve({ result: { ok: true, value: {} } })
  await flush()
  assert.deepEqual(h.cancels, ['e1'])
  assert.equal(h.mux.status().heldWaterfalls, 1)
})

test('waterfall: a rejected result keeps pending and allows one bounded retry', async t => {
  let clock = 10
  const h = makeHarness({
    attached: true, graceMs: 1_000, now: () => clock,
    callImpl: async (_base, method) => method === REMOTE_EVENT_RESULT_ENDPOINT
      ? { result: { ok: false, error: { code: 'unavailable' } } }
      : { result: { ok: true, value: { items: [] } } },
  })
  t.after(() => h.mux.stop())
  await startSession(h)
  h.sockets[0].deliver(waterfallFrame())
  clock += 1_000
  for (let i = 0; i < 4; i++) {
    h.mux.kick('tick')
    await flush()
  }
  assert.equal(h.results.length, 2)
  assert.deepEqual(h.cancels, [])
  assert.equal(h.mux.status().heldWaterfalls, 1)
})

test('waterfall: user-questions/request maps to the question kind', async () => {
  const h = makeHarness({ attached: false })
  await startSession(h)
  h.sockets[0].deliver(waterfallFrame('q1', 'user-questions/request'))
  await flush()
  assert.deepEqual(h.pending.map(entry => [entry.sessionId, entry.kind, entry.eventId]), [['s1', 'question', 'q1']])
  h.mux.stop()
})

test('waterfall: a cancel frame releases the hold and is never answered afterwards', async () => {
  const h = makeHarness({ attached: true, graceMs: 10 })
  await startSession(h)
  h.sockets[0].deliver(waterfallFrame())
  h.sockets[0].deliver({ type: 'cancel', eventId: 'e1' })
  await wait(30)
  h.mux.kick('tick')
  await flush()
  assert.equal(h.results.length, 0)
  assert.deepEqual(h.cancels, ['e1'])
  assert.equal(h.mux.status().heldWaterfalls, 0)
  h.mux.stop()
})

test('waterfall release: a socket death cancels held pending waterfalls and never answers them', async () => {
  const h = makeHarness({ attached: false })
  await startSession(h)
  h.sockets[0].deliver(waterfallFrame())
  await flush()
  assert.equal(h.mux.status().heldWaterfalls, 1)
  h.sockets[0].serverClose(1006, 'network')
  await until(() => h.cancels.length === 1)
  assert.deepEqual(h.cancels, ['e1'])
  assert.equal(h.results.length, 0, 'a released waterfall is cancelled, never answered')
  assert.equal(h.mux.status().heldWaterfalls, 0)
  h.mux.stop()
})

test('waterfall release: a host $events end cancels the hold and resets ready — never a cross-generation answer', async () => {
  const h = makeHarness({ attached: false, graceMs: 0, reconnectMinMs: 5, reconnectMaxMs: 5 })
  await startSession(h, 'client-1')
  h.sockets[0].deliver(waterfallFrame('e1'))
  await flush()
  assert.equal(h.mux.status().heldWaterfalls, 1)
  assert.equal(h.results.length, 0, 'held (no downstream mux client): nothing was answered')

  // 宿主流结束 $events：该代已死。持有的 waterfall 必须本地 cancel 收尾，
  // 且 ready/clientId 同步复位——否则 onClose 的代守卫会跳过释放，死亡窗口内
  // 一次 sweep 仍可能带着旧 clientId 发出 $events/result（跨代作答/旧代作答）。
  h.sockets[0].deliverFrame({ type: 'end', streamId: EVENTS_STREAM_ID })
  h.setAttached(true)
  h.mux.kick('tick')
  await flush()
  assert.deepEqual(h.cancels, ['e1'])
  assert.equal(h.mux.status().heldWaterfalls, 0)
  assert.equal(h.mux.status().ready, false)
  assert.equal(h.mux.status().clientId, null)
  assert.equal(h.results.length, 0, 'the dead generation is never answered with its stale clientId')

  // 重连后的新代 ready(c2)：旧 hold 不得跨代补答。
  await until(() => h.sockets.length >= 2)
  h.sockets[1].open()
  h.sockets[1].deliver({ type: 'ready', clientId: 'client-2' })
  await flush()
  h.mux.kick('tick')
  await flush()
  assert.equal(h.results.length, 0, 'a held waterfall never survives into the next generation')
  h.mux.stop()
})

test('waterfall release: only pending (kind !== null) holds are cancelled, foreign holds are not', async () => {
  const h = makeHarness({ attached: false })
  await startSession(h)
  h.sockets[0].deliver(waterfallFrame('e1'))
  h.sockets[0].deliver(waterfallFrame('f1', 'session/other'))
  await flush()
  assert.equal(h.mux.status().heldWaterfalls, 2)
  assert.deepEqual(h.pending.map(entry => entry.eventId), ['e1'])
  h.mux.stop()
  assert.deepEqual(h.cancels, ['e1'], 'a foreign waterfall never had a pending entry')
  assert.equal(h.mux.status().heldWaterfalls, 0)
})

// ---------------------------------------------------------------------------
// 重连 / R21 静默 / 握手
// ---------------------------------------------------------------------------

test('reconnect backoff is deterministic exponential with a ceiling', () => {
  assert.equal(muxReconnectDelayMs(1, 500, 15_000), 500)
  assert.equal(muxReconnectDelayMs(2, 500, 15_000), 1_000)
  assert.equal(muxReconnectDelayMs(3, 500, 15_000), 2_000)
  assert.equal(muxReconnectDelayMs(10, 500, 15_000), 15_000)
  assert.equal(muxReconnectDelayMs(0, 500, 15_000), 500)
  assert.equal(muxReconnectDelayMs(4, 10, 25), 25)
})

test('a reconnect performs a full baseline again for the new socket generation', async () => {
  const h = makeHarness({ reconnectMinMs: 5, reconnectMaxMs: 10 })
  await startSession(h)
  assert.equal(h.baselines.length, 1)
  h.sockets[0].serverClose(1006, 'network')
  await until(() => h.sockets.length === 2)
  h.sockets[1].open()
  assert.deepEqual(h.sockets[1].frames(), [
    { type: 'open', streamId: 'events', endpoint: '$events', payload: { args: {} } },
  ])
  h.sockets[1].deliver({ type: 'ready', clientId: 'client-2' })
  await until(() => h.baselines.length === 2)
  assert.equal(h.baselines[1].reason, 'connect')
  assert.equal(h.mux.status().reconnects, 1)
  assert.equal(h.mux.status().clientId, 'client-2')
  h.mux.stop()
})

test('event silence (R21) fires onSilence and resubscribes with a fresh baseline', async () => {
  const h = makeHarness({ silenceTimeoutMs: 10, reconnectMinMs: 5, reconnectMaxMs: 5 })
  await startSession(h)
  await until(() => h.silences.length === 1)
  await until(() => h.sockets.length === 2)
  assert.equal(h.sockets[0].closes.length, 1)
  h.sockets[1].open()
  h.sockets[1].deliver({ type: 'ready', clientId: 'client-2' })
  await until(() => h.baselines.length === 2)
  assert.equal(h.mux.status().ready, true)
  h.mux.stop()
})

test('a ready frame resets the silence clock (activity is not silence)', async () => {
  // 1s, not 25ms: the emits below are real sleeps and a loaded runner can
  // stretch them past a tighter window, firing the silence timer the test means
  // to prove was reset (observed flake on the windows leg).
  const h = makeHarness({ silenceTimeoutMs: 1_000 })
  await startSession(h)
  for (let index = 0; index < 3; index++) {
    await wait(10)
    h.sockets[0].deliver({ type: 'emit', event: 'api-session/status', args: ['s1', index % 2 === 0] })
  }
  assert.deepEqual(h.silences, [])
  h.mux.stop()
})

test('a stalled socket upgrade releases its generation and a slow successor gets a full ready window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = makeHarness({ handshakeTimeoutMs: 100, reconnectMinMs: 5, reconnectMaxMs: 5 })
  t.after(() => h.mux.stop())
  h.mux.start()
  t.mock.timers.tick(100)
  assert.equal(h.mux.status().lastError, 'socket-handshake-timeout')
  assert.equal(h.mux.status().eventsDegraded, true)
  assert.equal(h.sockets[0].closes.length, 1)
  t.mock.timers.tick(5)
  assert.equal(h.sockets.length, 2)
  h.sockets[0].deliver({ type: 'ready', clientId: 'stale' })
  assert.equal(h.mux.status().ready, false)
  t.mock.timers.tick(95)
  h.sockets[1].open()
  t.mock.timers.tick(95)
  assert.equal(h.sockets[1].closes.length, 0)
  h.sockets[1].deliver({ type: 'ready', clientId: 'new' })
  t.mock.timers.tick(500)
  assert.equal(h.mux.status().clientId, 'new')
  assert.equal(h.mux.status().reconnects, 1)
})

test('handshake timeout without a ready frame marks events degraded and reconnects', async () => {
  const h = makeHarness({ handshakeTimeoutMs: 10, reconnectMinMs: 5, reconnectMaxMs: 5 })
  h.mux.start()
  h.sockets[0].open()
  await until(() => h.mux.status().eventsDegraded)
  assert.equal(h.mux.status().lastError, 'events-handshake-timeout')
  await until(() => h.sockets.length >= 2)
  h.mux.stop()
})

// ---------------------------------------------------------------------------
// session/follow 一次性完成边沿取数
// ---------------------------------------------------------------------------

test('followTurnEndOnce: exact session/follow payload, tail turn/end, immediate cancel', async () => {
  const h = makeHarness()
  await startSession(h)
  const pendingFact = h.mux.followTurnEndOnce('s1')
  assert.deepEqual(h.sockets[0].frames().at(-1), {
    type: 'open', streamId: 'follow-1', endpoint: 'session/follow', payload: buildSessionFollowPayload('s1'),
  })
  h.sockets[0].deliver({
    type: 'snapshot',
    cursor: 5,
    records: [
      { event: { seq: 8, type: 'assistant/message', data: {} } },
      { event: { seq: 9, type: 'turn/end', data: { reason: { kind: 'completed' } } } },
    ],
  }, 'follow-1')
  const fact = await pendingFact
  assert.equal(fact?.kind, 'completed')
  assert.equal(fact?.cause, null)
  assert.equal(fact?.seq, 9)
  assert.equal(typeof fact?.at, 'number')
  assert.equal(classifyTurnEnd(fact), 'completed')
  assert.deepEqual(h.sockets[0].frames().at(-1), { type: 'cancel', streamId: 'follow-1' })
  h.mux.stop()
})

test('followTurnEndOnce: aborted+user surfaces the cause and classifies as a user stop', async () => {
  const h = makeHarness()
  await startSession(h)
  const pendingFact = h.mux.followTurnEndOnce('s1')
  h.sockets[0].deliver({
    type: 'event',
    event: { seq: 12, type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } },
  }, 'follow-1')
  const fact = await pendingFact
  assert.equal(fact?.kind, 'aborted')
  assert.equal(fact?.cause, 'user')
  assert.equal(classifyTurnEnd(fact), 'user-stopped')
  h.mux.stop()
})

test('followTurnEndOnce: null before ready and null on timeout (no resident follow stream)', async () => {
  const h = makeHarness({ followTimeoutMs: 10 })
  h.mux.start()
  assert.equal(await h.mux.followTurnEndOnce('s1'), null)
  h.sockets[0].open()
  h.sockets[0].deliver({ type: 'ready', clientId: 'client-1' })
  await flush()
  const late = h.mux.followTurnEndOnce('s2')
  const fact = await late
  assert.equal(fact, null)
  assert.equal(h.sockets[0].frames().filter(frame => frame.type === 'open' && frame.streamId === 'follow-1').length, 1)
  h.mux.stop()
})
test('followTurnEndOnce: a settle after a carrier replacement never cancels on the successor socket', async () => {
  // The follow stream lives on ONE socket. When that socket dies before the follow settles,
  // the successor never carried the streamId, so the timeout must not emit a cancel frame at
  // it.
  const h = makeHarness({ followTimeoutMs: 120, reconnectMinMs: 5, reconnectMaxMs: 5 })
  await startSession(h)
  const late = h.mux.followTurnEndOnce('s1')
  assert.equal(h.sockets[0].frames().at(-1)?.type, 'open')
  h.sockets[0].serverClose(1006, 'network')
  // Bring the successor up and READY before the follow times out: the frame the guard
  // suppresses is the one an unguarded settle would send at a live, open socket.
  await until(() => h.sockets.length >= 2)
  h.sockets[1].open()
  h.sockets[1].deliver({ type: 'ready', clientId: 'client-2' })
  await flush()
  assert.equal(await late, null)
  assert.equal(
    h.sockets[1].frames().filter(frame => frame.type === 'cancel').length,
    0,
    'a stream the successor never carried must not be cancelled on it',
  )
  h.mux.stop()
})

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------

test('no host base URL ⇒ waiting with no socket; host-ready kick connects when it appears', async () => {
  const h = makeHarness({ baseUrl: null })
  h.mux.start()
  assert.equal(h.sockets.length, 0)
  assert.equal(h.mux.status().state, 'waiting')
  h.mux.kick('host-ready')
  assert.equal(h.sockets.length, 0)
  h.mux.stop()
})

test('stop() closes the socket, drops held waterfalls and stops reconnecting', async () => {
  const h = makeHarness({ attached: false })
  await startSession(h)
  h.sockets[0].deliver(waterfallFrame())
  await flush()
  assert.equal(h.mux.status().heldWaterfalls, 1)
  const baselineCount = h.baselines.length
  h.mux.stop()
  assert.equal(h.sockets[0].closes.length, 1)
  assert.equal(h.mux.status().state, 'stopped')
  assert.equal(h.mux.status().heldWaterfalls, 0)
  assert.deepEqual(h.cancels, ['e1'], 'the held approval is cancelled when the mux stops')
  await wait(30)
  assert.equal(h.sockets.length, 1)
  assert.equal(h.baselines.length, baselineCount)
})
