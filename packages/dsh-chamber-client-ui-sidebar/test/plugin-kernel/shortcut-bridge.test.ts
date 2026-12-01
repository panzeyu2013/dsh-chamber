/** Shortcut bridge lifecycle: winner face, baselines, add ack, readiness and dispose. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  asShortcutFace, createShortcutBridge, readShortcutFace,
  type ShortcutFace, type WorkspaceShortcutSnapshot, type WorkspaceShortcutStore,
} from '../../src/client/shortcut-bridge.ts'
import { decidePageShortcut } from '../../src/client/sidebar-shortcut-decision.ts'

function createStore(initial: WorkspaceShortcutSnapshot): {
  store: Omit<WorkspaceShortcutStore, 'getSnapshot'> & { getSnapshot(): WorkspaceShortcutSnapshot }
  set(next: Partial<WorkspaceShortcutSnapshot>): void
  listeners(): number
  subscribeCalls(): number
} {
  let state = initial
  const subscriptions = new Set<() => void>()
  let calls = 0
  return {
    store: {
      getSnapshot: () => state,
      subscribe: (listener) => {
        calls += 1
        subscriptions.add(listener)
        return () => { subscriptions.delete(listener) }
      },
    },
    set: (next) => {
      state = { ...state, ...next }
      for (const listener of [...subscriptions]) listener()
    },
    listeners: () => subscriptions.size,
    subscribeCalls: () => calls,
  }
}

function createFace(store: WorkspaceShortcutStore, onClose?: () => void): ShortcutFace {
  return {
    closeAddWorkspace: () => { onClose?.() },
    hooks: { workspaceShortcuts: store },
  }
}

test('readShortcutFace uses only the winning entry, never shadowed raw entries', () => {
  const { store } = createStore({ searchRequest: 0, addRequested: false })
  const winner = createFace(store)
  assert.equal(readShortcutFace({ entriesOfSlot: () => [{ inject: () => winner }] }), winner)
  assert.equal(readShortcutFace({ entriesOfSlot: () => [] }), undefined)
  assert.equal(readShortcutFace({ entriesOfSlot: () => [{ inject: () => ({}) }] }), undefined)
  assert.equal(readShortcutFace({ entriesOfSlot: () => [{}, { inject: () => winner }] }), undefined,
    'a shadowed later entry is never a fallback')
  assert.equal(asShortcutFace({ hooks: { workspaceShortcuts: store } }), undefined)
})

test('search edge publishes, add edge publishes once then acks, ready flips on start/dispose', () => {
  const { store, set } = createStore({ searchRequest: 0, addRequested: false })
  let closeCalls = 0
  const face = createFace(store, () => { closeCalls += 1; set({ addRequested: false }) })
  const events: string[] = []
  const bridge = createShortcutBridge({
    readFace: () => face,
    subscribeSlots: () => () => {},
    publish: kind => { events.push(kind) },
    warn: () => {},
  })
  assert.equal(bridge.ready.getSnapshot().search, false)
  const stop = bridge.start()
  assert.deepEqual(bridge.ready.getSnapshot(), { search: true, add: true })
  set({ searchRequest: 1 })
  assert.deepEqual(events, ['search'])
  set({ addRequested: true })
  assert.deepEqual(events, ['search', 'add'])
  assert.equal(closeCalls, 1)
  assert.equal(store.getSnapshot().addRequested, false)
  stop()
  assert.deepEqual(bridge.ready.getSnapshot(), { search: false, add: false })
})

test('initial addRequested=true is acked without replay and does not wedge the bridge', () => {
  const { store, set } = createStore({ searchRequest: 0, addRequested: true })
  let closeCalls = 0
  const face = createFace(store, () => { closeCalls += 1; set({ addRequested: false }) })
  const events: string[] = []
  const bridge = createShortcutBridge({
    readFace: () => face,
    subscribeSlots: () => () => {},
    publish: kind => { events.push(kind) },
    warn: () => {},
  })
  const stop = bridge.start()
  assert.equal(closeCalls, 1)
  assert.deepEqual(events, [])
  assert.equal(bridge.ready.getSnapshot().add, true)
  set({ addRequested: true })
  assert.deepEqual(events, ['add'])
  assert.equal(closeCalls, 2)
  stop()
})

test('a replacement face for the same store keeps one subscription and baselines', () => {
  const { store, listeners, subscribeCalls } = createStore({ searchRequest: 0, addRequested: false })
  let face = createFace(store)
  let attach: (() => void) | undefined
  let slotsSubscribed = false
  const bridge = createShortcutBridge({
    readFace: () => face,
    subscribeSlots: (next) => { slotsSubscribed = true; attach = next; return () => {} },
    publish: () => {},
    warn: () => {},
  })
  const stop = bridge.start()
  assert.equal(slotsSubscribed, true)
  assert.equal(attach !== undefined, true)
  assert.equal(listeners(), 1)
  face = createFace(store)
  attach?.()
  assert.equal(listeners(), 1)
  assert.equal(subscribeCalls(), 1)
  stop()
})

test('a throwing face snapshot/subscribe degrades ready and can reattach later', () => {
  const warnings: string[] = []
  const throwing: WorkspaceShortcutStore = {
    getSnapshot: () => { throw new Error('snapshot') },
    subscribe: () => () => {},
  }
  const face = createFace(throwing)
  const bridge = createShortcutBridge({
    readFace: () => face,
    subscribeSlots: () => () => {},
    publish: () => {},
    warn: message => { warnings.push(message) },
  })
  const stop = bridge.start()
  assert.deepEqual(bridge.ready.getSnapshot(), { search: false, add: false })
  assert.equal(warnings.length, 1)
  stop()
})

test('a throwing store subscribe degrades ready instead of breaking start', () => {
  const warnings: string[] = []
  const throwing: WorkspaceShortcutStore = {
    getSnapshot: () => ({ searchRequest: 0, addRequested: false }),
    subscribe: () => { throw new Error('subscribe') },
  }
  const bridge = createShortcutBridge({
    readFace: () => createFace(throwing),
    subscribeSlots: () => () => {},
    publish: () => {},
    warn: message => { warnings.push(message) },
  })
  const stop = bridge.start()
  assert.deepEqual(bridge.ready.getSnapshot(), { search: false, add: false })
  assert.equal(warnings.length, 1)
  stop()
})

test('malformed snapshots neither advertise shortcuts nor abort the slot lifecycle', () => {
  let snapshot: unknown = null
  let notify = () => {}
  let attach = () => {}
  const events: string[] = []
  const face = createFace({
    getSnapshot: () => snapshot,
    subscribe: listener => { notify = listener; return () => {} },
  })
  const bridge = createShortcutBridge({
    readFace: () => face,
    subscribeSlots: listener => { attach = listener; return () => {} },
    publish: kind => { events.push(kind) },
    warn: () => {},
  })
  const stop = bridge.start()
  const unavailable = { search: false, add: false }
  assert.deepEqual(bridge.ready.getSnapshot(), unavailable)
  snapshot = {}
  attach()
  assert.deepEqual(bridge.ready.getSnapshot(), unavailable)
  snapshot = { searchRequest: 1, addRequested: false }
  attach()
  assert.deepEqual(bridge.ready.getSnapshot(), { search: true, add: true })
  snapshot = { searchRequest: '2', addRequested: true }
  notify()
  assert.deepEqual(bridge.ready.getSnapshot(), unavailable)
  assert.deepEqual(events, [])
  snapshot = { searchRequest: 2, addRequested: false }
  notify()
  assert.deepEqual(events, ['search'])
  stop()
})

test('a subscription snapshot failure degrades ready and a later success recovers it', () => {
  let fail = false
  let notify: (() => void) | undefined
  const store: WorkspaceShortcutStore = {
    getSnapshot: () => {
      if (fail) throw new Error('transient snapshot')
      return { searchRequest: 0, addRequested: false }
    },
    subscribe: (listener) => { notify = listener; return () => { notify = undefined } },
  }
  const warnings: string[] = []
  const bridge = createShortcutBridge({
    readFace: () => createFace(store),
    subscribeSlots: () => () => {},
    publish: () => {},
    warn: message => { warnings.push(message) },
  })
  const stop = bridge.start()
  assert.deepEqual(bridge.ready.getSnapshot(), { search: true, add: true })
  fail = true
  notify?.()
  assert.deepEqual(bridge.ready.getSnapshot(), { search: false, add: false })
  fail = false
  notify?.()
  assert.deepEqual(bridge.ready.getSnapshot(), { search: true, add: true })
  assert.equal(warnings.length, 1)
  stop()
})

test('closeAdd failure hides only add and warns; search stays ready', () => {
  const { store, set } = createStore({ searchRequest: 0, addRequested: false })
  const warnings: string[] = []
  const events: string[] = []
  const face = createFace(store, () => { throw new Error('no close') })
  const bridge = createShortcutBridge({
    readFace: () => face,
    subscribeSlots: () => () => {},
    publish: kind => { events.push(kind) },
    warn: message => { warnings.push(message) },
  })
  const stop = bridge.start()
  set({ addRequested: true })
  assert.equal(bridge.ready.getSnapshot().search, true)
  assert.equal(bridge.ready.getSnapshot().add, false)
  assert.equal(warnings.length, 1)
  set({ searchRequest: 1 })
  assert.deepEqual(events, ['add', 'search'], 'a later search edge must not replay the stuck add')
  stop()
})

test('initial addRequested=true with a throwing close hides add and warns', () => {
  const { store, set } = createStore({ searchRequest: 0, addRequested: true })
  const warnings: string[] = []
  const face = createFace(store, () => { throw new Error('no initial close') })
  const events: string[] = []
  const bridge = createShortcutBridge({
    readFace: () => face,
    subscribeSlots: () => () => {},
    publish: kind => { events.push(kind) },
    warn: message => { warnings.push(message) },
  })
  const stop = bridge.start()
  assert.deepEqual(events, [])
  assert.deepEqual(bridge.ready.getSnapshot(), { search: true, add: false })
  assert.equal(warnings.length, 1)
  set({ searchRequest: 1 })
  assert.deepEqual(events, ['search'], 'the initial stuck add is never replayed')
  stop()
})

test('dispose notifies ready=false before clearing listeners', () => {
  const { store } = createStore({ searchRequest: 0, addRequested: false })
  const face = createFace(store)
  const bridge = createShortcutBridge({
    readFace: () => face,
    subscribeSlots: () => () => {},
    publish: () => {},
    warn: () => {},
  })
  const snapshots: boolean[] = []
  bridge.ready.subscribe(() => { snapshots.push(bridge.ready.getSnapshot().search) })
  bridge.start()
  bridge.dispose()
  assert.deepEqual(snapshots, [true, false])
})

test('stop unsubscribes the store and the slot subscription', () => {
  const { store, set, listeners } = createStore({ searchRequest: 0, addRequested: false })
  const events: string[] = []
  let slotOff = 0
  const bridge = createShortcutBridge({
    readFace: () => createFace(store),
    subscribeSlots: () => () => { slotOff += 1 },
    publish: kind => { events.push(kind) },
    warn: () => {},
  })
  const stop = bridge.start()
  assert.equal(listeners(), 1)
  stop()
  assert.equal(listeners(), 0, 'the vendor store listener must be released')
  assert.equal(slotOff, 1, 'the slot subscription disposer must run')
  set({ searchRequest: 1 })
  assert.deepEqual(events, [], 'a disposed bridge must not publish')
})

test('two instance bridges publish the duplicate edge but the painted consumer acts once', () => {
  const a = createStore({ searchRequest: 0, addRequested: false })
  const b = createStore({ searchRequest: 0, addRequested: false })
  const events: ('search' | 'add')[] = []
  const bridgeA = createShortcutBridge({
    readFace: () => createFace(a.store),
    subscribeSlots: () => () => {},
    publish: kind => { events.push(kind) },
    warn: () => {},
  })
  const bridgeB = createShortcutBridge({
    readFace: () => createFace(b.store),
    subscribeSlots: () => () => {},
    publish: kind => { events.push(kind) },
    warn: () => {},
  })
  const stopA = bridgeA.start()
  const stopB = bridgeB.start()
  a.set({ searchRequest: 1 })
  b.set({ searchRequest: 1 })
  assert.deepEqual(events, ['search', 'search'])

  let stamp: { kind: 'search' | 'add' | ''; at: number } = { kind: '', at: 0 }
  const actions: string[] = []
  for (const kind of events) {
    const action = decidePageShortcut({
      kind, paintedSource: 'a', instanceId: 'a', searchWired: true, addWired: true,
      connected: true, aggregateError: false, searchExpanded: false, stamp, now: 1_000,
    })
    if (action === null) continue
    actions.push(action)
    stamp = { kind: action, at: 1_000 }
  }
  assert.deepEqual(actions, ['search'], 'the second native edge is coalesced by the painted consumer')
  stopA()
  stopB()
})
