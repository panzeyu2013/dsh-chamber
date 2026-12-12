import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ChamberServerAggregate, InstanceRuntimeReport } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { loadViewPrefs } from '@dsh-chamber/dsh-chamber-client-core/view-prefs'
import { SIDEBAR_TODO_PREFS_DEFAULTS } from '@dsh-chamber/dsh-chamber-client-core/todo-prefs'
import { createActivitySourceSelector, createSidebarProjectionStore, createSidebarTodoSelector, keepOrderOverride } from '../../src/client/sidebar-projection-store.ts'
import { windowAttentionCandidates } from '../../src/client/server-section-attention.ts'

function fixture() {
  let sources: ChamberServerAggregate[] = []
  const listeners = new Set<() => void>()
  const store = createSidebarProjectionStore({
    getServers: () => sources,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  })
  return {
    store,
    listeners,
    publish(next: ChamberServerAggregate[]) {
      sources = next
      for (const listener of [...listeners]) listener()
    },
  }
}

function source(id: string, sessions: InstanceRuntimeReport['sessions']): ChamberServerAggregate {
  return {
    id, sourceFingerprint: id, label: id, kind: 'dsh', transport: 'ssh', connected: true, phase: 'ready',
    updatedAt: 0, workspaces: [], pinnedSessionIds: ['a'], runtime: { current: 'a', sessions },
  }
}

test('a completion notifies only that source and row, preserving browse snapshots', () => {
  const { store, listeners, publish } = fixture()
  const first = source('first', { a: { running: true }, b: { completed: false } })
  const other = source('other', { a: { running: true } })
  publish([first, other])
  const browse = store.getBrowseSources()
  const calls: string[] = []
  const stop = [
    store.subscribeRow('first', 'a', () => calls.push('first/a')),
    store.subscribeRow('first', 'b', () => calls.push('first/b')),
    store.subscribeRow('other', 'a', () => calls.push('other/a')),
  ]
  assert.equal(listeners.size, 1)

  const runtime = { current: 'a', sessions: { a: { completed: true }, b: { completed: false } } }
  publish([{ ...first, updatedAt: 1, pinnedSessionIds: ['a'], runtime }, other])
  assert.deepEqual(calls, ['first/a'])
  assert.equal(store.getBrowseSources(), browse)
  assert.equal(store.getSource(first)?.runtime?.sessions.a.completed, true)

  publish([{ ...first, runtime: { ...runtime, current: 'b' } }, other])
  assert.equal(store.getBrowseSources()[0].runtime?.current, 'b')
  assert.equal(store.getBrowseSources()[1], browse[1])
  assert.deepEqual(calls, ['first/a'], 'current-only reports are not runtime-cell updates')

  for (const unsubscribe of stop) unsubscribe()
  assert.equal(listeners.size, 0)
})

test('changing selection across visible shells reuses updated-order inputs for both sources', () => {
  const { store, publish } = fixture()
  const select = createActivitySourceSelector()
  const prefs = { ...loadViewPrefs(), orderBy: { a: 'updated', b: 'updated' } as const }
  const a = source('a', {})
  const b = source('b', {})
  const manual = source('manual', {})
  const read = () => select(store.getBrowseSources(), prefs).map(value => value.id)
  publish([a, b, manual])
  assert.deepEqual(read(), ['a', 'b'])
  publish([{ ...a, runtime: { current: 'b', sessions: {} } }, { ...b, phase: 'reconnecting' }, manual])
  assert.deepEqual(read(), [], 'current and connection status cannot affect activity ordering')
  publish([a, { ...b, workspaces: [{ id: 'w', title: 'Workspace', sessions: [] }] }, manual])
  assert.deepEqual(read(), ['b'])
  publish([a, b])
  assert.deepEqual(read(), ['b'], 'returning to an older roster must supersede an intervening pending write')
  publish([{ ...a, archivedSessions: [] }, b])
  assert.deepEqual(read(), ['a'], 'archive membership controls hidden-session bookkeeping')
})

test('updated-order inputs are invalidated on source replacement, removal and preference writes', () => {
  const select = createActivitySourceSelector()
  const prefs = { ...loadViewPrefs(), orderBy: { a: 'updated' } as const }
  const a = source('a', {})
  assert.deepEqual(select([a], prefs), [a])
  const replacement = { ...a, sourceFingerprint: 'different' }
  assert.deepEqual(select([replacement], prefs), [replacement])
  assert.deepEqual(select([], prefs), [])
  assert.deepEqual(select([replacement], prefs), [replacement])
  assert.deepEqual(select([replacement], prefs), [])
  const flat = { ...prefs, groupBy: { a: 'flat' } as const }
  assert.deepEqual(select([replacement], flat), [replacement])
  assert.deepEqual(select([replacement], { ...flat, updatedOrder: {} }), [replacement])
  assert.deepEqual(select([replacement], { ...prefs, orderBy: {} }), [])
  assert.deepEqual(select([replacement], prefs), [replacement])
})

test('identical presentation fields absorb cloned facts, while failure, goal and generation changes publish', () => {
  const { store, publish } = fixture()
  const first = source('first', { a: { completed: true } })
  publish([first])
  let calls = 0
  const unsubscribe = store.subscribeRow('first', 'a', () => { calls++ })
  publish([{ ...first, runtime: { sessions: { a: { completed: true, runId: 'new-clock-only' } } } }])
  assert.equal(calls, 0)
  publish([{ ...first, runtime: { sessions: { a: { completed: true, failed: true } } } }])
  assert.equal(calls, 1)
  const active = { goalId: 'g', revision: 1, phase: 'active' as const }
  publish([{ ...first, runtime: { sessions: { a: { completed: true, failed: true, goal: active } } } }])
  assert.equal(calls, 2)
  publish([{ ...first, sourceFingerprint: 'next' }])
  assert.equal(calls, 3)
  assert.equal(store.getSource(first), undefined)
  unsubscribe()
})

test('a repeated row cleanup preserves a new subscription of the same callback', () => {
  const { store, listeners, publish } = fixture()
  publish([source('first', { a: { completed: false } })])
  let calls = 0
  const onChange = () => { calls++ }
  const stopFirst = store.subscribeRow('first', 'a', onChange)
  stopFirst()
  const stopSecond = store.subscribeRow('first', 'a', onChange)
  stopFirst()
  publish([source('first', { a: { completed: true } })])
  assert.equal(calls, 1)
  assert.equal(listeners.size, 1)
  stopSecond()
  assert.equal(listeners.size, 0)
})

test('a row subscriber error cannot prevent another changed row from updating', (t) => {
  const { store, publish } = fixture()
  const logged = t.mock.method(console, 'error', () => {})
  publish([source('first', { a: {}, b: {} })])
  store.subscribeRow('first', 'a', () => { throw new Error('row error') })
  let calls = 0
  store.subscribeRow('first', 'b', () => { calls++ })
  publish([source('first', { a: { completed: true }, b: { completed: true } })])
  assert.equal(logged.mock.callCount(), 1)
  assert.equal(calls, 1)
})

test('the leading blank does not shift regular attention seats out of the default window', () => {
  const sessions = Array.from({ length: 270 }, (_, index) => ({
    id: String(index), title: '', displayTitle: String(index),
  }))
  assert.deepEqual(windowAttentionCandidates(sessions), [])
  assert.deepEqual(windowAttentionCandidates([{ id: 'blank', title: '', displayTitle: '', blank: true }, ...sessions]), [])
})

test('a collapsed todo strip observes only rendered rows and count, with live data on expansion', () => {
  const select = createSidebarTodoSelector(SIDEBAR_TODO_PREFS_DEFAULTS, 'first', undefined, 3)
  const first = source('first', {
    a: { pending: 'approval' }, b: { pending: 'question' }, c: { completed: true },
    d: { completed: true }, e: { completed: true }, f: { running: true },
  })
  first.workspaces = [{
    id: 'w', title: 'Workspace',
    sessions: Object.keys(first.runtime!.sessions).map(id => ({ id, title: id, displayTitle: id })),
  }]
  const initial = select([first])
  assert.equal(initial.total, 4)
  assert.deepEqual(initial.entries.map(item => item.sessionId), ['b', 'c', 'd'])
  const count = createSidebarTodoSelector(SIDEBAR_TODO_PREFS_DEFAULTS, 'first', undefined, 0)
  assert.deepEqual(count([first]), { entries: [], total: 4, showSourceDot: false })
  assert.equal(select([{ ...first, updatedAt: 5 }]), initial)
  const updated = {
    ...first,
    workspaces: first.workspaces.map(group => ({
      ...group, sessions: group.sessions.map(row => row.id === 'e' ? { ...row, displayTitle: 'Changed' } : row),
    })),
  }
  assert.equal(select([updated]), initial, 'the collapsed overflow has no rendered title')
  const expand = createSidebarTodoSelector(SIDEBAR_TODO_PREFS_DEFAULTS, 'first', undefined, Infinity)
  assert.equal(expand([updated]).entries.at(-1)?.displayTitle, 'Changed')
  const runtime = { ...first.runtime!, sessions: { ...first.runtime!.sessions, f: { completed: true } } }
  const added = select([{ ...updated, runtime }])
  assert.equal(added.total, 5, 'overflow count is visible even when the first three rows stay put')
  assert.notEqual(added, initial)
  const changedLabel = select([{ ...updated, runtime, label: 'Live label' }])
  assert.equal(changedLabel.entries[0]?.sourceLabel, 'Live label')
  assert.notEqual(changedLabel, added)
  const withOther = select([{ ...updated, runtime, label: 'Live label' }, source('other', {})])
  assert.ok(withOther.showSourceDot)
  assert.notEqual(withOther, changedLabel)
})

test('the todo strip tracks ordering, replacement and stale facts across sources', () => {
  const select = createSidebarTodoSelector(SIDEBAR_TODO_PREFS_DEFAULTS, 'second', ['second'], 3)
  const first = source('first', { a: { completed: true }, b: { pending: 'question' } })
  const second = source('second', { a: { pending: 'approval' }, b: { pending: 'plan-review' } })
  for (const row of [first, second]) {
    row.workspaces = [{ id: 'w', title: 'Workspace', sessions: ['a', 'b'].map(id => ({ id, title: id, displayTitle: id })) }]
  }
  const selection = select([first, second])
  assert.deepEqual(selection.entries.map(e => e.sourceId + '/' + e.sessionId), ['second/b', 'first/b', 'first/a'])
  const stale = select([first, { ...second, connected: false, runtime: { ...second.runtime!, stale: true } }])
  assert.equal(stale.entries[0]?.stale, true)
  assert.notEqual(stale, selection)
  const replaced = select([first, { ...second, sourceFingerprint: 'new-owner' }])
  assert.equal(replaced.entries[0]?.sourceFingerprint, 'new-owner')
  assert.notEqual(replaced, selection)
  assert.notEqual(select([first, { ...second, sourceFingerprint: 'third' }]), replaced)
  const offline = select([first, { ...second, connected: false }])
  assert.deepEqual(offline.entries.map(e => e.sourceId), ['first', 'first'])
})


test('a pending drag survives stale order only, with at most two host scans even for large lists', () => {
  const moved = ['c', 'a', 'b']
  assert.equal(keepOrderOverride(undefined, moved), false)
  assert.equal(keepOrderOverride([], []), false)
  assert.equal(keepOrderOverride(['a', 'b'], moved), false)
  assert.equal(keepOrderOverride(['a', 'b', 'd'], moved), false)
  assert.equal(keepOrderOverride(['a', 'b', 'c'], moved), true)
  assert.equal(keepOrderOverride([...moved], moved), false)
  const ids = Array.from({ length: 4_096 }, (_, index) => String(index))
  let reads = 0
  const wire = new Proxy(ids, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) {
        assert.ok(++reads <= 2 * ids.length, 'membership must not rescan the host for each id')
      }
      return Reflect.get(target, key, receiver)
    },
  })
  assert.equal(keepOrderOverride(wire, ids), false)
  assert.equal(reads, ids.length)
  reads = 0
  assert.equal(keepOrderOverride(wire, [...ids].reverse()), true)
})
