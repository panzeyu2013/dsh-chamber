import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ChamberServerAggregate, InstanceRuntimeReport } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { createSidebarProjectionStore } from '../../src/client/sidebar-projection-store.ts'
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

test('only attention seats that can extend the default window enter the layout subscription', () => {
  const sessions = Array.from({ length: 270 }, (_, index) => ({
    id: String(index), title: '', displayTitle: String(index),
  }))
  assert.deepEqual(windowAttentionCandidates(sessions), [])
  const withGhosts = sessions.map((session, index) => ({ ...session, blank: index < 205 }))
  const candidates = windowAttentionCandidates(withGhosts)
  assert.equal(candidates.length, 50)
  assert.deepEqual(candidates[0], { sessionId: '205', index: 205 })
  assert.deepEqual(candidates.at(-1), { sessionId: '254', index: 254 })
})
