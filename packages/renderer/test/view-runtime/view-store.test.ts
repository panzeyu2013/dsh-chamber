/**
 * View pair store contract (host/view-store.ts): active (selection) and painted
 * (on screen) are ONE authority for render and callbacks. The load-bearing case
 * is retire: an authoritative roster removal must fall back for BOTH fields in
 * the same snapshot, so a callback firing before React commits can never act on
 * a retired view.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { createViewStore, scopeWarmHistoryOpening, shouldPresentConversation, type SessionReveal, type ViewSnapshot } from '../../src/host/view-store.ts'
import { createSessionOpenGate, createSessionOpenPacer } from '../../src/session-open-pacer.ts'

test('a parked chat wakes after workspace dispatch, independently of history, and only for the latest source', () => {
  const store = createViewStore('A')
  const controller = new AbortController()
  const reveal = { sessionId: 'next', signal: controller.signal, stageHistory: true }
  const shown = (id: string, intent?: string) => shouldPresentConversation(store.getSnapshot(), id, intent)
  assert.equal(shown('A', 'local'), true)
  store.select('B', false, reveal)
  assert.equal(shown('A'), true)
  assert.equal(shown('B', 'next'), false, 'must not wake B with the previous workspace selection')
  assert.equal(shown('B'), true, 'do not wait for the transcript or the aggregate current projection')
  controller.abort()
  store.select('C', false, { ...reveal, signal: new AbortController().signal })
  assert.equal(shown('B'), false)
  assert.equal(shown('C', 'next'), false)
  store.select('A')
  assert.equal(shown('C'), false)
  store.select('B')
  assert.equal(shown('B'), true, 'source-only navigation has no session dispatch')
  store.select('B', true)
  assert.equal(shown('B'), true)
  assert.equal(shown('A'), false)
})

function replayFixture(local = false) {
  const row = { running: false, retainedBy: { recentViews: 1, commandCatalog: 1, draft: 1 } as Record<string, number> }
  const session = { openState: 'open' }
  const status = new Map<string, object>()
  const listeners = new Set<() => void>()
  function observable<T>(snapshot: T) {
    return {
      getSnapshot: () => snapshot,
      subscribe(fn: () => void) {
        const listener = () => fn()
        listeners.add(listener)
        fn()
        return () => listeners.delete(listener)
      },
    }
  }
  const sibling = { ...row, retainedBy: { ...row.retainedBy } }
  const sessions = { list: observable({ byId: { s: row, sibling } }), binding: () => ({ session: observable(session) }) }
  const services = new Map<string, unknown>([['sessions', sessions], ['uiSession.sessionStatus', observable(status)]])
  const ctx = { reflect: services }
  const request = { address: { kind: 'session', sessionId: 's' }, activate: true, assistantStream: true }
  const controller = new AbortController()
  const paced: string[] = []
  const gate = createSessionOpenGate(ctx, 'source', local, id => { paced.push(id); return undefined })
  const wait = () => gate.wait(controller.signal, request)
  return { row, sibling, gate, paced, session, status, services, request, controller, wait, listeners, emit: () => listeners.forEach(fn => fn()) }
}

test('only cached idle replays wait, even during slash-command warmup, and promotion is scoped to one boot', async () => {
  for (const promote of [
    (f: ReturnType<typeof replayFixture>) => { f.row.retainedBy.mainView = 1 },
    (f: ReturnType<typeof replayFixture>) => { f.row.running = true },
    (f: ReturnType<typeof replayFixture>) => { f.status.set('s', { pendingInteraction: {} }) },
    (f: ReturnType<typeof replayFixture>) => { f.status.set('s', { completionUnread: true }) },
    (f: ReturnType<typeof replayFixture>) => { f.status.set('s', { running: true }) },
  ]) {
    const f = replayFixture()
    const other = replayFixture()
    const opening = f.wait()
    const cancelled = other.wait()
    assert.ok(opening instanceof Promise && cancelled instanceof Promise)
    f.emit()
    assert.equal(f.listeners.size, 2)
    promote(f)
    f.emit()
    await opening
    assert.equal(f.listeners.size, 0)
    assert.equal(other.listeners.size, 2, 'same id on another source stays parked')
    other.controller.abort()
    await assert.rejects(cancelled, { name: 'AbortError' })
    assert.equal(other.listeners.size, 0)
  }
})

test('cold opens, ordinary passive reads, other consumers and missing contracts go straight to the ordinary pacer', () => {
  const f = replayFixture()
  f.session.openState = 'loading'
  assert.equal(f.wait(), undefined)
  f.session.openState = 'open'
  f.request.activate = false
  assert.equal(f.wait(), undefined)
  f.request.activate = true
  f.request.address.kind = 'subagent'
  assert.equal(f.wait(), undefined)
  f.request.address.kind = 'session'
  f.row.retainedBy.sidebarView = 1
  assert.equal(f.wait(), undefined)
  delete f.row.retainedBy.sidebarView
  f.services.delete('uiSession.sessionStatus')
  assert.equal(f.wait(), undefined)
  assert.equal(f.listeners.size, 0)
})

test('idle remote probes share the replay observers, never the replay lease or cancellation', async () => {
  const f = replayFixture()
  const live = new AbortController()
  const replay = f.wait()
  const probe = f.gate.waitForProbe(live.signal, { kind: 'session', sessionId: 'sibling' })
  assert.ok(replay instanceof Promise && probe)
  assert.equal(f.listeners.size, 2)
  assert.deepEqual(f.paced, [])
  f.row.retainedBy.mainView = 1
  f.emit()
  await replay
  assert.deepEqual(f.paced, ['source'])
  assert.equal(f.listeners.size, 2, 'a different cached session is still idle')
  live.abort()
  await assert.rejects(probe, { name: 'AbortError' })
  assert.equal(f.listeners.size, 0)
  assert.deepEqual(f.paced, ['source'])
})

test('only the watchdog waits for remote recent views, promotion drains without polling', async () => {
  const f = replayFixture()
  const probe = () => f.gate.waitForProbe(f.controller.signal, f.request.address)
  const dormant = probe()
  assert.ok(dormant)
  f.status.set('s', { pendingInteraction: { kind: 'approval' } })
  f.emit()
  await dormant
  assert.equal(probe(), undefined)
  assert.equal(f.listeners.size, 0)
  assert.deepEqual(f.paced, [])
  f.status.clear()
  f.row.retainedBy.mainView = 1
  assert.equal(probe(), undefined)
  delete f.row.retainedBy.mainView
  f.session.openState = 'loading'
  assert.equal(probe(), undefined)
  f.session.openState = 'open'
  f.request.address.kind = 'subagent'
  assert.equal(probe(), undefined)
  f.request.address.kind = 'session'
  f.services.delete('uiSession.sessionStatus')
  assert.equal(probe(), undefined)
  const local = replayFixture(true)
  assert.equal(local.gate.waitForProbe(local.controller.signal, local.request.address), undefined)
  assert.equal(local.wait(), undefined)
  assert.equal(local.listeners.size, 0)
})

test('partial demand registration failure releases its first subscription and continues the open', async () => {
  const f = replayFixture()
  f.services.set('uiSession.sessionStatus', {
    getSnapshot: () => f.status,
    subscribe() { throw new Error('retired') },
  })
  await f.wait()
  assert.equal(f.listeners.size, 0)
  assert.deepEqual(f.paced, ['source'])
})

function sessionReveal(sessionId: string, signal = new AbortController().signal): SessionReveal {
  return { sessionId, signal, stageHistory: true }
}

function trackWarmHistory() {
  const store = createViewStore('local')
  const tasks: Array<{ run(): void; cancelled: boolean }> = []
  let ownsShell = true
  let subscriptions = 0
  const open = scopeWarmHistoryOpening({
    ...store,
    subscribe(listener) {
      subscriptions += 1
      const unsubscribe = store.subscribe(listener)
      return () => { subscriptions -= 1; unsubscribe() }
    },
  }, 'remote', () => ownsShell, run => {
    const task = { run, cancelled: false }
    tasks.push(task)
    return () => { task.cancelled = true }
  })
  return { store, open, tasks, invalidateShell: () => { ownsShell = false }, subscriptions: () => subscriptions }
}

test('only an exact withheld target waits for the composer paint opportunity', () => {
  const { store, open, tasks, subscriptions } = trackWarmHistory()
  assert.equal(open('first'), undefined)
  store.select('remote', true, sessionReveal('first'))
  assert.equal(open('first'), undefined)
  store.select('local', true)
  store.select('remote', false, sessionReveal('first'))
  assert.equal(open('second'), undefined)
  assert.equal(subscriptions(), 0)
  const opening = open('first')
  assert.ok(opening)
  let updates = 0
  opening.subscribe(() => { updates += 1 })
  const stop = opening.start()
  assert.equal(opening.getSnapshot(), false)
  assert.equal(tasks.length, 1)
  tasks[0].run()
  assert.equal(opening.getSnapshot(), true)
  assert.equal(updates, 1)
  stop()
  assert.equal(subscriptions(), 0)
})

test('a replaced reveal parks loaded history and cannot publish for a later request', () => {
  const { store, open, tasks, subscriptions } = trackWarmHistory()
  store.select('remote', false, sessionReveal('first'))
  const opening = open('first')
  assert.ok(opening)
  const stop = opening.start()
  store.select('local', true)
  assert.equal(tasks[0].cancelled, true)
  tasks[0].run()
  assert.equal(opening.getSnapshot(), false)
  store.select('remote', false, sessionReveal('first'))
  assert.equal(tasks.length, 2)
  store.select('remote', false, sessionReveal('second'))
  assert.equal(tasks[1].cancelled, true)
  store.select('remote', false, sessionReveal('first'))
  tasks[1].run()
  assert.equal(opening.getSnapshot(), false)
  tasks[2].run()
  assert.equal(opening.getSnapshot(), true)
  stop()
  assert.equal(subscriptions(), 0)
})

test('returning to an open binding does not wait for a second composer layout', () => {
  const { store, open, tasks } = trackWarmHistory()
  const remount: SessionReveal = { ...sessionReveal('first'), stageHistory: false }
  store.select('remote', false, remount)
  assert.equal(open('first'), undefined)
  assert.equal(tasks.length, 0)
  store.select('remote', false, sessionReveal('first'))
  const waiting = open('first')
  assert.ok(waiting)
  waiting.start()
  store.select('remote', false, remount)
  assert.equal(tasks[0].cancelled, true)
  assert.equal(waiting.getSnapshot(), true)
})

test('aborting the reveal stops the old warm transcript before a new selection commits', () => {
  const { store, open, tasks } = trackWarmHistory()
  const request = new AbortController()
  store.select('remote', false, sessionReveal('first', request.signal))
  const opening = open('first')
  assert.ok(opening)
  const stop = opening.start()
  request.abort()
  tasks[0].run()
  assert.equal(opening.getSnapshot(), false)
  assert.equal(open('first'), undefined)
  stop()
})

test('direct paint, a retired boot and unmount each close the pending watch', () => {
  const { store, open, tasks, subscriptions, invalidateShell } = trackWarmHistory()
  store.select('remote', false, sessionReveal('first'))
  const opening = open('first')
  assert.ok(opening)
  opening.start()
  store.select('local', true)
  store.select('remote', true)
  assert.equal(opening.getSnapshot(), true)
  assert.equal(subscriptions(), 0)
  store.select('local', true)
  store.select('remote', false, sessionReveal('second'))
  const pending = open('second')
  assert.ok(pending)
  pending.start()()
  assert.equal(tasks[1].cancelled, true)
  tasks[1].run()
  assert.equal(pending.getSnapshot(), false)
  assert.equal(subscriptions(), 0)
  pending.start()
  invalidateShell()
  tasks[2].run()
  assert.equal(pending.getSnapshot(), false)
  assert.equal(subscriptions(), 0)
})

test('a later click replaces the reveal target even within the same incoming source', () => {
  const store = createViewStore('local')
  store.select('remote', false, sessionReveal('first'))
  const superseded = store.getSnapshot()
  const replacement = sessionReveal('second')
  store.select('remote', false, replacement)
  assert.notEqual(store.getSnapshot(), superseded)
  assert.deepEqual(store.getSnapshot(), { active: 'remote', painted: 'local', sessionReveal: replacement })
  store.select('local')
  assert.deepEqual(store.getSnapshot(), { active: 'local', painted: 'local' })
  store.select('remote', true, sessionReveal('second'))
  assert.deepEqual(store.getSnapshot(), { active: 'remote', painted: 'remote' })
})

test('queued background streams are promoted immediately when their source is selected', async () => {
  const store = createViewStore('local')
  const pace = createSessionOpenPacer(store)
  const controller = new AbortController()
  const release = pace('remote-a', controller.signal)
  assert.equal(typeof release, 'function')
  const waiting = pace('remote-b', controller.signal)
  assert.ok(waiting)
  store.select('remote-b')
  assert.equal(await waiting, undefined)
  assert.equal(pace('remote-b', controller.signal), undefined)
  const aborted = pace('remote-c', controller.signal)
  assert.ok(aborted instanceof Promise)
  controller.abort()
  await assert.rejects(aborted, { name: 'AbortError' })
  if (typeof release === 'function') release()
})

test('background first-item leases cap openings and expired leases unblock the queue at a stagger', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 })
  t.mock.method(performance, 'now', () => Date.now())
  const store = createViewStore('local')
  const pace = createSessionOpenPacer(store)
  const signal = new AbortController().signal
  const first = pace('a', signal)
  assert.equal(typeof first, 'function')
  const second = pace('b', signal)
  const third = pace('c', signal)
  const fourth = pace('d', signal)
  let thirdReleased: (() => void) | undefined
  let fourthReleased: (() => void) | undefined
  void Promise.resolve(third).then(release => { thirdReleased = release })
  void Promise.resolve(fourth).then(release => { fourthReleased = release })

  t.mock.timers.tick(120)
  const secondReleased = await second
  assert.equal(typeof secondReleased, 'function')
  assert.equal(thirdReleased, undefined)
  assert.equal(fourthReleased, undefined)

  t.mock.timers.tick(1_080)
  await Promise.resolve()
  assert.equal(typeof thirdReleased, 'function', 'first lease expires when the host is slow')
  assert.equal(fourthReleased, undefined)
  secondReleased?.()
  t.mock.timers.tick(119)
  await Promise.resolve()
  assert.equal(fourthReleased, undefined)
  t.mock.timers.tick(1)
  await Promise.resolve()
  assert.equal(typeof fourthReleased, 'function')
  const releaseThird = await third
  const releaseFourth = await fourth
  releaseThird?.()
  releaseFourth?.()
})

test('select and paint move one field each, publishing once per real change', () => {
  const store = createViewStore('local')
  assert.deepEqual(store.getSnapshot(), { active: 'local', painted: 'local' })
  let notifications = 0
  store.subscribe(() => { notifications += 1 })
  store.select('a')
  assert.deepEqual(store.getSnapshot(), { active: 'a', painted: 'local' }, 'a selection does not paint')
  store.select('a')
  store.paint('local')
  assert.equal(notifications, 1, 're-selecting the same view / painting the current one are no-ops')
  store.paint('a')
  assert.deepEqual(store.getSnapshot(), { active: 'a', painted: 'a' })
  assert.equal(notifications, 2)
})

test('retire falls back BOTH fields in one synchronous snapshot', () => {
  const store = createViewStore('local')
  store.select('a')
  store.paint('a')
  const seen = []
  store.subscribe(() => { seen.push(store.getSnapshot()) })
  store.retire(new Set(['a']), 'local')
  assert.deepEqual(store.getSnapshot(), { active: 'local', painted: 'local' },
    'event callbacks read the fallback immediately, before React commits')
  assert.equal(seen.length, 1, 'active and painted fall back together — no intermediate pair')
})

test('retiring a pending session source leaves the outgoing source selected', () => {
  const store = createViewStore('local')
  store.select('outgoing', true)
  const request = new AbortController()
  store.select('incoming', false, sessionReveal('chat', request.signal))
  request.abort()
  store.retire(new Set(['incoming']), 'local')
  assert.deepEqual(store.getSnapshot(), { active: 'outgoing', painted: 'outgoing' })
})

test('a ready presentation publishes selection and paint in one snapshot', () => {
  const store = createViewStore('local')
  const seen: ViewSnapshot[] = []
  store.subscribe(() => { seen.push(store.getSnapshot()) })
  store.select('ready', true)
  assert.deepEqual(seen, [{ active: 'ready', painted: 'ready' }])
  const hidden = store.getLastHidden()
  assert.equal(hidden?.sourceId, 'local')
  store.select('local')
  assert.equal(store.getLastHidden(), hidden, 'requesting a source does not change the last hidden view')
  store.paint('local')
  assert.equal(store.getLastHidden()?.sourceId, 'ready')
})

test('retire leaves a non-retired pair untouched and identity-preserving', () => {
  const store = createViewStore('local')
  store.select('a')
  store.paint('b')
  const before = store.getSnapshot()
  store.retire(new Set(['missing']), 'local')
  assert.equal(store.getSnapshot(), before)
})

test('the App and its hooks keep ONE view store, not render-time ref mirrors', () => {
  const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
  const app = read('../../src/App.tsx')
  assert.match(app, /createViewStore\(LOCAL_INSTANCE_ID\)/, 'one store instance')
  assert.match(app, /viewStore\.retire\(retired, LOCAL_INSTANCE_ID\)/, 'retirement is one domain operation')
  for (const file of [
    app,
    read('../../src/app-hooks/use-view-scheduler.ts'),
    read('../../src/app-hooks/use-notifications.ts'),
  ]) {
    assert.doesNotMatch(file, /activeViewRef|paintedViewRef|setActiveView|setPaintedView/,
      'the render-time ref mirrors and their setters must not come back')
  }
})
