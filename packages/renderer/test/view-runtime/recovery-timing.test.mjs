import assert from 'node:assert/strict'
import { test } from 'node:test'
import { observeConversationRecovery } from '../../src/conversation-recovery-timing.ts'
import { observeReturnInteraction } from '../../src/return-interaction-timing.ts'
import { createViewStore } from '../../src/host/view-store.ts'
import { createFactsStore } from '../../src/host/facts-store.ts'
import { createRemotesStore } from '../../src/host/remotes-store.ts'

class Events {
  listeners = new Map()
  addEventListener(type, listener, options) {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
    options?.signal?.addEventListener('abort', () => set.delete(listener), { once: true })
  }
  removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener) }
  emit(type, event = {}) { for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event) }
}

class El {
  isConnected = true
  dataset = {}
  scrollHeight = 100
  clientHeight = 100
  scrollTop = 0
  constructor(kind, parent) { this.kind = kind; this.parent = parent }
  contains(node) { for (; node; node = node.parent) if (node === this) return true; return false }
  closest(selector) {
    for (let el = this; el; el = el.parent) {
      if (selector.startsWith('[data-instance=') && el.kind === 'owner') return el
      if (selector.startsWith('[data-conversation-session]') && el.kind === 'session') return el
      if (selector.startsWith('[data-composer-input]') && el.kind === 'editor') return el
    }
    return null
  }
  getBoundingClientRect() { return { x: 0, y: 0, width: 10, height: 10 } }
}

function browser(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  let dispose
  t.after(() => dispose?.())
  const setGlobal = (key, value) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true })
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  const win = new Events(), doc = new Events()
  const owner = new El('owner'), session = new El('session', owner), editor = new El('editor', session)
  session.dataset.conversationSession = 'chat'
  session.querySelectorAll = () => [editor]
  let showing = true
  doc.visibilityState = 'visible'
  doc.hasFocus = () => doc.visibilityState === 'visible'
  doc.querySelector = () => showing ? session : null
  doc.elementFromPoint = () => editor
  const measures = new Map(), frames = new Map(), mutations = new Set()
  let id = 0
  setGlobal('window', win)
  setGlobal('document', doc)
  setGlobal('CSS', { escape: value => value })
  setGlobal('navigator', { onLine: false })
  setGlobal('Element', El)
  setGlobal('HTMLElement', El)
  setGlobal('getComputedStyle', el => ({ overflowY: el.scrollHeight > el.clientHeight ? 'auto' : 'visible', overflowX: 'visible',
    overscrollBehaviorY: el.kind === 'chat-inner' ? 'none' : 'auto' }))
  setGlobal('performance', { now: Date.now, clearMeasures: name => measures.delete(name), measure: (name, params) => measures.set(name.slice(4), params) })
  setGlobal('requestAnimationFrame', run => { frames.set(++id, run); return id })
  setGlobal('cancelAnimationFrame', handle => frames.delete(handle))
  setGlobal('MutationObserver', class {
    constructor(run) { this.run = run }
    observe() { mutations.add(this) }
    disconnect() { mutations.delete(this) }
  })
  const view = createViewStore('dsh-server')
  const facts = createFactsStore()
  const row = { id: 'server', kind: 'dsh', transport: 'ssh', sourceFingerprint: 'fixture' }
  const up = { kind: 'dsh', transport: 'ssh', phase: 'ready', link: { state: 'healthy' } }
  const remotes = createRemotesStore({ instances: [row], status: { server: up } })
  const attention = visible => {
    doc.visibilityState = visible ? 'visible' : 'hidden'
    doc.emit('visibilitychange')
  }
  const stream = kind => win.emit('dsh-chamber:stream-forensics', { detail: { kind, instanceId: 'dsh-server' } })
  const paint = () => { for (const [key, fn] of [...frames]) { frames.delete(key); fn() } }
  return { view, facts, remotes, doc, win, owner, session, editor, measures, mutations, attention, paint, stream,
    cleanup: fn => { dispose = fn },
    show: next => { showing = next }, tick: ms => t.mock.timers.tick(ms) }
}

const liveGeneration = {}
const open = () => ({ openState: 'open', openInFlight: false, resyncInFlight: false })
const ready = { ok: true, value: { kind: 'sequenced', values: {}, asOfSeq: 10 } }

test('a generation restored while occluded keeps its original wall start across minutes, then proves the session on return', async t => {
  const b = browser(t)
  let reads = 0, generation
  const stop = observeConversationRecovery(b.view, b.remotes, b.facts, {
    generation: () => generation, health: open,
    read: async (source, session, _signal, dispatch) => {
      assert.equal(source, 'dsh-server'); assert.equal(session, 'chat')
      dispatch(); reads++; return ready
    },
  })
  b.cleanup(stop)
  b.stream('generation-lost')
  b.attention(false)
  generation = liveGeneration
  b.stream('generation-ready')
  b.tick(180_000)
  assert.equal(reads, 0)
  assert.equal(b.measures.size, 0)
  b.attention(true)
  await Promise.resolve()
  b.paint()
  const measure = b.measures.get('recovery:conversation-operable')
  assert.equal(reads, 1)
  assert.equal(measure.detail.startEvidence, 'generation-ready')
  assert.equal(measure.end - measure.start, 180_000)
  assert.equal(measure.detail.attendedMs, 0)
  assert.equal(measure.detail.generationMs, 0)
})

test('after an attended waiting timeout, a lost ready event can settle using the current generation; a stale read is ignored', async t => {
  const b = browser(t)
  let phase = 'waiting', done
  const requests = []
  const stop = observeConversationRecovery(b.view, b.remotes, b.facts, {
    generation: () => phase === 'healthy' ? liveGeneration : undefined, health: open,
    read: (_source, _session, signal, dispatch) => {
      dispatch(); requests.push(signal)
      return new Promise(resolve => { done = resolve })
    },
  })
  b.cleanup(stop)
  b.stream('generation-lost')
  b.tick(60_000)
  assert.ok(b.measures.has('recovery:conversation-waiting-timeout'))
  b.attention(false)
  phase = 'healthy'
  b.tick(180_000)
  b.attention(true)
  assert.equal(requests.length, 1)
  const stale = done
  b.stream('generation-lost')
  assert.equal(requests[0].aborted, true)
  b.stream('generation-ready')
  stale(ready)
  await Promise.resolve()
  b.paint()
  assert.equal(b.measures.has('recovery:conversation-operable'), false)
  done(ready)
  await Promise.resolve()
  b.paint()
  assert.equal(b.measures.get('recovery:conversation-operable').detail.startEvidence, 'generation-observed')
})

test('a late transport proof preserves the whole current foreground wait as well as the actual evidence-to-operable segment', async t => {
  const b = browser(t)
  const up = { kind: 'dsh', transport: 'ssh', phase: 'ready', link: { state: 'healthy' } }
  b.remotes.setStatus(() => ({ server: up }))
  let phase = 'waiting', reply
  b.cleanup(observeConversationRecovery(b.view, b.remotes, b.facts, {
    generation: () => phase === 'healthy' ? liveGeneration : undefined, health: open,
    read: () => new Promise(resolve => { reply = resolve }),
  }))
  b.remotes.setStatus(() => ({ server: { ...up, link: { state: 'down' } } }))
  b.tick(2_000) // Earlier attended wait ends here.
  b.attention(false)
  b.tick(180_000)
  b.attention(true)
  b.tick(13_000) // No online event, generation edge or observation of physical recovery.
  phase = 'healthy'
  b.remotes.setStatus(() => ({ server: up }))
  b.tick(101)
  reply(ready)
  await Promise.resolve()
  b.paint()
  const measure = b.measures.get('recovery:conversation-operable')
  assert.equal(measure.detail.foregroundWaitMs, 13_101)
  assert.equal(measure.detail.interruptionMs, 195_101)
  assert.equal(measure.detail.startEvidence, 'transport-ready')
  assert.equal(measure.end - measure.start, 101)
})

test('a missing or migration-only session projection cannot report success; a later transport generation may retry', async t => {
  const b = browser(t)
  let value = null
  const stop = observeConversationRecovery(b.view, b.remotes, b.facts, {
    generation: () => liveGeneration, health: open, read: async () => ({ ok: true, value }),
  })
  b.cleanup(stop)
  b.stream('generation-lost')
  for (value of [null, { kind: 'migration-required' }, { kind: 'sequenced' }, { kind: 'sequenced', values: {}, asOfSeq: -2 }, ready.value]) {
    b.stream('generation-ready'); await Promise.resolve(); b.paint()
    assert.equal(b.measures.has('recovery:conversation-operable'), value === ready.value)
  }
  assert.ok(b.measures.has('recovery:conversation-read-failed'))
})

test('a late mounted return surface observes a structural IME edit and correlates a delayed scroll to its actual pane', t => {
  const b = browser(t)
  const stop = observeReturnInteraction(b.view)
  b.cleanup(stop)
  b.attention(false); b.show(false); b.tick(180_000); b.attention(true); b.paint()
  b.show(true); b.tick(250)
  assert.ok(b.measures.has('return:view-interactive'))
  b.doc.emit('beforeinput', { isTrusted: true, target: b.editor, inputType: 'insertCompositionText', timeStamp: Date.now() })
  assert.equal(b.mutations.size, 1)
  for (const obs of b.mutations) obs.run() // no textContent read, no trusted input required
  b.paint()
  assert.equal(b.measures.get('return:draft-frame').detail.composition, true)
  const chat = new El('chat-port', b.session), side = new El('side-port', b.owner), item = new El('chat-inner', side)
  chat.scrollHeight = side.scrollHeight = 250
  const wheel = (target, path) => b.doc.emit('wheel', {
    isTrusted: true, target, deltaX: 0, deltaY: 1, timeStamp: Date.now(), composedPath: () => path,
  })
  wheel(chat, [chat, b.session, b.owner])
  b.tick(20)
  const start = Date.now()
  wheel(item, [item, side, b.owner])
  b.doc.emit('scroll', { isTrusted: true, target: chat })
  b.paint()
  assert.equal(b.measures.has('return:scroll-frame'), false)
  b.tick(800) // a genuinely slow scroll must still be measured
  side.scrollTop = 40
  b.doc.emit('scroll', { isTrusted: true, target: side })
  b.paint()
  const motion = b.measures.get('return:scroll-frame')
  assert.equal(motion.start, start)
  assert.equal(motion.end - motion.start, 800)
})

test('a transport-only outage without generation events still measures the operative session', async t => {
  const b = browser(t)
  let reads = 0
  const up = { kind: 'dsh', transport: 'ssh', phase: 'ready', link: { state: 'healthy' } }
  b.remotes.setStatus(() => ({ server: up }))
  const stop = observeConversationRecovery(b.view, b.remotes, b.facts, {
    generation: () => liveGeneration, health: open, read: async () => { reads++; return ready },
  })
  b.cleanup(stop)
  b.win.emit('offline')
  b.tick(180_000)
  b.win.emit('online')
  await Promise.resolve()
  b.paint()
  assert.equal(b.measures.size, 0, 'browser network state alone cannot interrupt a healthy managed source')
  assert.equal(reads, 0)
  b.remotes.setStatus(() => ({ server: { ...up, link: { state: 'down' } } }))
  b.tick(750)
  b.remotes.setStatus(() => ({ server: up }))
  await Promise.resolve()
  b.paint()
  assert.equal(b.measures.get('recovery:conversation-operable').detail.startEvidence, 'transport-ready')
  assert.equal(b.measures.get('recovery:conversation-operable').detail.foregroundWaitMs, 750)
  assert.equal(reads, 1)
})

test('editing a different session before the first edit frame cannot be attributed to the prior session', t => {
  const b = browser(t)
  b.cleanup(observeReturnInteraction(b.view))
  b.attention(false); b.attention(true); b.paint()
  const edit = { isTrusted: true, target: b.editor, inputType: 'insertLineBreak', timeStamp: Date.now() }
  b.doc.emit('beforeinput', edit)
  b.doc.emit('input', edit)
  b.session.dataset.conversationSession = 'another-session'
  b.paint()
  assert.equal(b.measures.has('return:draft-frame'), false)
  assert.equal(b.mutations.size, 0)
})

test('an IME edit delivered by native input alone records its later start evidence', t => {
  const b = browser(t)
  b.cleanup(observeReturnInteraction(b.view))
  b.attention(false); b.attention(true); b.paint()
  b.doc.emit('input', { isTrusted: true, target: b.editor, inputType: 'insertCompositionText', timeStamp: Date.now() })
  b.paint()
  const draft = b.measures.get('return:draft-frame')
  assert.equal(draft.detail.composition, true)
  assert.equal(draft.detail.startEvidence, 'input')
})

test('a recovery superseded during an outstanding user-session read cancels the reply and all future checks', async t => {
  const b = browser(t)
  let finish, active
  b.cleanup(observeConversationRecovery(b.view, b.remotes, b.facts, {
    generation: () => liveGeneration, health: open,
    read: (_source, _session, signal) => {
      active = signal
      return new Promise(resolve => { finish = resolve })
    },
  }))
  b.stream('generation-lost')
  b.stream('generation-ready')
  b.view.select('dsh-other', true)
  assert.equal(active.aborted, true)
  finish(ready)
  await Promise.resolve()
  b.tick(180_000); b.paint()
  assert.ok(b.measures.has('recovery:conversation-superseded'))
  assert.equal(b.measures.has('recovery:conversation-operable'), false)
  assert.equal(b.measures.has('recovery:conversation-timeout'), false)
})

test('a route that drops between session ACK and frame invalidates the proof even without generation-lost', async t => {
  const b = browser(t)
  const { status: { server: up } } = b.remotes.getSnapshot()
  const status = state => b.remotes.setStatus(() => ({ server: { ...up, link: { state } } }))
  const requests = []
  b.cleanup(observeConversationRecovery(b.view, b.remotes, b.facts, {
    generation: () => liveGeneration, health: open,
    read: (_source, _session, signal, dispatch) => {
      dispatch()
      return new Promise(resolve => requests.push({ resolve, signal }))
    },
  }))
  status('down')
  b.tick(900); status('healthy')
  b.tick(10); requests[0].resolve(ready)
  await Promise.resolve()
  b.tick(1); status('down')
  b.tick(5); b.paint()
  assert.equal(requests[0].signal.aborted, true)
  assert.equal(b.measures.has('recovery:conversation-operable'), false)
  b.tick(100); status('healthy')
  assert.equal(requests.length, 2)
  b.tick(9); requests[1].resolve(ready)
  await Promise.resolve()
  b.tick(5); b.paint()
  const measure = b.measures.get('recovery:conversation-operable')
  assert.equal(measure.detail.foregroundWaitMs, 1030)
  assert.equal(measure.detail.sessionReadMs, 125)
  assert.equal(measure.detail.startEvidence, 'transport-ready')
})

test('the final frame must prove the actual connection object and current route epoch', async t => {
  const b = browser(t)
  let generation = {}, reads = 0
  b.cleanup(observeConversationRecovery(b.view, b.remotes, b.facts, {
    generation: () => generation, health: open, read: async () => { reads++; return ready },
  }))
  b.stream('generation-lost'); b.stream('generation-ready')
  await Promise.resolve()
  generation = {}
  b.paint()
  assert.equal(reads, 2)
  assert.equal(b.measures.has('recovery:conversation-operable'), false)
  await Promise.resolve()
  b.remotes.setStatus(({ server }) => ({ server: { ...server, link: { state: 'healthy', linkEpoch: 2 } } }))
  b.paint()
  assert.equal(reads, 3)
  assert.equal(b.measures.has('recovery:conversation-operable'), false)
  await Promise.resolve()
  b.paint()
  assert.ok(b.measures.has('recovery:conversation-operable'))
})

for (const change of ['fingerprint', 'owner', 'removed', 'session', 'attention']) {
  test('an acknowledged session cannot settle after a change of ' + change, async t => {
    const b = browser(t)
    let signal
    b.cleanup(observeConversationRecovery(b.view, b.remotes, b.facts, {
      generation: () => liveGeneration, health: open, read: async (_id, _session, s) => { signal = s; return ready },
    }))
    b.stream('generation-lost'); b.stream('generation-ready')
    await Promise.resolve()
    const row = b.remotes.getSnapshot().instances[0]
    if (change === 'fingerprint') b.remotes.setInstances([{ ...row, sourceFingerprint: 'replacement' }])
    if (change === 'owner') b.remotes.setInstances([{ ...row, statusOwner: 'replacement' }])
    if (change === 'removed') b.remotes.setInstances([])
    if (change === 'session') b.session.dataset.conversationSession = 'replacement'
    if (change === 'attention') b.doc.visibilityState = 'hidden' // frame arrived before the visibility event
    b.paint()
    assert.equal(b.measures.has('recovery:conversation-operable'), false)
    if (change !== 'attention') {
      assert.ok(b.measures.has('recovery:conversation-superseded'))
      assert.equal(signal.aborted, true)
    }
  })
}
