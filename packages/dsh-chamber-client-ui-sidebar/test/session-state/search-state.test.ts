/**
 * shared/search-state.ts unit tests (plain node:test, no dsh, no DOM): expand/collapse/clear/
 * setQuery transitions + notifications, sanitized queries, the disconnect prune, and the debounced
 * fetch jobs — driven through the INJECTED `setSearchFetcher`, so jobs arm in node without any
 * wire (success → ready, failure → error, superseded → silent, disconnect aborts the in-flight job).
 */

import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  acknowledgeSearchFocus,
  clearSearch,
  collapseSearch,
  expandSearch,
  getSearchStates,
  getSourceSearch,
  setSearchFetcher,
  setSearchQuery,
  subscribeSearch,
  subscribeSourceSearch,
} from '@dsh-chamber/dsh-chamber-client-core/search-state'
import { chamberBridge, type ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import {
  bindInstanceClient, getInstanceClient, InstanceRpcError, releaseInstanceClient,
} from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import { clearSearchReveal, getSearchReveal, requestSearchReveal } from '@dsh-chamber/dsh-chamber-client-core/search-reveal'
import { resetEvidenceLogForTests } from '../../../dsh-chamber-client-core/src/evidence-log.ts'

function server(id: string, connected: boolean): ChamberServerAggregate {
  return { id, sourceFingerprint: 'a'.repeat(64), kind: 'dsh', transport: 'ssh', label: id, connected,
    phase: connected ? 'ready' : 'stopped', workspaces: [], updatedAt: 0 }
}

test('a new non-empty query cancels the old reveal only for that source', () => {
  const sourceId = 'new-query'
  const otherId = 'other-query'
  try {
    expandSearch(sourceId)
    requestSearchReveal(sourceId, 'old')
    requestSearchReveal(otherId, 'other')
    setSearchQuery(sourceId, '  ')
    assert.equal(getSearchReveal(sourceId)?.sessionId, 'old')
    setSearchQuery(sourceId, 'replacement')
    assert.equal(getSearchReveal(sourceId), undefined)
    assert.equal(getSearchReveal(otherId)?.sessionId, 'other')
  } finally {
    clearSearch(sourceId)
    clearSearchReveal(sourceId)
    clearSearchReveal(otherId)
  }
})

test('search-state: expand/collapse/clear transitions notify and are idempotent', () => {
  clearSearch('s1') // clean slate
  let notified = 0
  const unsubscribe = subscribeSearch(() => { notified += 1 })
  assert.equal(getSearchStates().get('s1'), undefined)

  expandSearch('s1')
  assert.equal(notified, 1)
  const state = getSearchStates().get('s1')
  assert.ok(state !== undefined)
  assert.equal(state.expanded, true)
  assert.equal(state.query, '')
  assert.equal(state.status, 'idle')

  // Idempotent expand: no duplicate notification, no state churn.
  expandSearch('s1')
  assert.equal(notified, 1)

  collapseSearch('s1')
  assert.equal(notified, 2)
  assert.equal(getSearchStates().get('s1'), undefined)

  unsubscribe()
})

test('search notifies only the changed source and disconnect drops each affected snapshot', (t) => {
  chamberBridge.publish([server('a', true), server('b', true)])
  expandSearch('a')
  expandSearch('b')
  const beforeB = getSourceSearch('b')
  const notifications: string[] = []
  const offA = subscribeSourceSearch('a', () => { notifications.push('a') })
  const offB = subscribeSourceSearch('b', () => { notifications.push('b') })
  const offPage = subscribeSearch(() => { notifications.push('page') })
  t.after(() => { offA(); offB(); offPage(); clearSearch('a'); clearSearch('b') })

  setSearchQuery('a', 'one')
  assert.deepEqual(notifications, ['a', 'page'])
  assert.equal(getSourceSearch('a')?.query, 'one')
  assert.equal(getSourceSearch('b'), beforeB)
  notifications.length = 0

  chamberBridge.publish([server('a', false), server('b', false)])
  assert.deepEqual(notifications, ['a', 'b', 'page'])
  assert.equal(getSourceSearch('a'), undefined)
  assert.equal(getSourceSearch('b'), undefined)

  offB()
  notifications.length = 0
  expandSearch('b')
  assert.deepEqual(notifications, ['page'])
})

test('search-state: focus request is one-shot and the ack is monotonic', () => {
  clearSearch('s1')
  expandSearch('s1', { focus: true })
  let state = getSearchStates().get('s1')
  assert.equal(state?.focusRequest, 1)
  assert.equal(state?.focusRequestAcknowledged, undefined)
  acknowledgeSearchFocus('s1', 1)
  state = getSearchStates().get('s1')
  assert.equal(state?.focusRequestAcknowledged, 1)

  let notified = 0
  const unsubscribe = subscribeSearch(() => { notified += 1 })
  acknowledgeSearchFocus('s1', 1)
  assert.equal(notified, 0, 'a repeated ack is a no-op')
  expandSearch('s1', { focus: true })
  assert.equal(getSearchStates().get('s1')?.focusRequest, 2)
  assert.equal(getSearchStates().get('s1')?.focusRequestAcknowledged, 1)
  acknowledgeSearchFocus('s1', 1)
  assert.equal(getSearchStates().get('s1')?.focusRequestAcknowledged, 1, 'stale ack is ignored')
  acknowledgeSearchFocus('s1', 2)
  assert.equal(getSearchStates().get('s1')?.focusRequestAcknowledged, 2)
  unsubscribe()
  clearSearch('s1')
})

test('search-state: setSearchQuery sanitizes, marks loading, and clear drops the state', () => {
  expandSearch('s1')
  setSearchQuery('s1', '  foo\0bar  ')
  const state = getSearchStates().get('s1')
  assert.ok(state !== undefined)
  assert.equal(state.query, 'foobar') // NULs stripped, trimmed
  assert.equal(state.status, 'loading')
  assert.deepEqual(state.items, [])

  // No-op for the identical sanitized query (no re-notify beyond the above).
  setSearchQuery('s1', '  foobar  ')
  assert.equal(getSearchStates().get('s1')?.query, 'foobar')

  clearSearch('s1')
  assert.equal(getSearchStates().get('s1'), undefined)
})

test('search-state: a disconnected source drops its state on projection publish', () => {
  chamberBridge.publish([server('a', true), server('b', true)])
  expandSearch('a')
  expandSearch('b')
  assert.equal(getSearchStates().get('a')?.expanded, true)
  assert.equal(getSearchStates().get('b')?.expanded, true)

  // b's tunnel drops: the publish prunes b's state (a reconnect starts collapsed); a's survives.
  chamberBridge.publish([server('a', true), server('b', false)])
  assert.equal(getSearchStates().get('a')?.expanded, true)
  assert.equal(getSearchStates().get('b'), undefined)

  // Cleanup for later tests.
  chamberBridge.publish([server('a', true), server('b', true)])
  collapseSearch('a')
  assert.equal(getSearchStates().get('a'), undefined)
})

function searchClock(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 })
  t.after(resetEvidenceLogForTests)
  return async (ms = 250) => {
    t.mock.timers.tick(ms)
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

test('search-state: a replacement before debounce settles as an error without querying the new host', async t => {
  const advance = searchClock(t)
  const id = 'dsh-search-fixture'
  const original = server(id, true)
  const replacement = { ...original, sourceFingerprint: 'b'.repeat(64) }
  const queries: string[] = []
  t.after(() => {
    collapseSearch(id)
    releaseInstanceClient(id)
    chamberBridge.publish([])
  })
  setSearchFetcher((sourceId, query, _signal, sourceFingerprint) => {
    const client = getInstanceClient(sourceId, sourceFingerprint)
    assert.equal(client.fingerprint, replacement.sourceFingerprint)
    queries.push(query)
    return Promise.resolve({ items: [], hasMore: false })
  })

  bindInstanceClient(id, original.sourceFingerprint)
  chamberBridge.publish([original])
  expandSearch(id)
  setSearchQuery(id, 'old source query')
  bindInstanceClient(id, replacement.sourceFingerprint)
  await advance()
  assert.equal(getSourceSearch(id)?.status, 'error')
  assert.deepEqual(queries, [])

  chamberBridge.publish([replacement])
  expandSearch(id)
  setSearchQuery(id, 'new source query')
  await advance()
  assert.equal(getSourceSearch(id)?.status, 'ready')
  assert.deepEqual(queries, ['new source query'])
})

test('search-state: one debounced job per expanded connected source, results land via the injected fetcher', async t => {
  const advance = searchClock(t)
  chamberBridge.publish([server('a', true)])
  const seen: Array<{ sourceId: string; query: string; aborted: boolean }> = []
  setSearchFetcher(async (sourceId, query, signal) => { seen.push({ sourceId, query, aborted: signal.aborted })
    return { items: [{ sessionId: 's1', snippet: 'hit' }], hasMore: false } })
  expandSearch('a')
  setSearchQuery('a', 'foo')
  assert.equal(getSearchStates().get('a')?.status, 'loading')
  assert.equal(seen.length, 0) // debounce has not fired yet (assert.equal — no assertion-signature narrowing)

  await advance(249)
  assert.equal(seen.length, 0, 'the debounce has not reached 250 ms')
  await advance(1)
  const state = getSearchStates().get('a')
  assert.equal(state?.status, 'ready')
  assert.deepEqual(state?.items, [{ sessionId: 's1', snippet: 'hit' }])
  assert.deepEqual(seen, [{ sourceId: 'a', query: 'foo', aborted: false }])

  // Re-querying supersedes the finished job: a NEW job is armed for the new query.
  setSearchQuery('a', 'bar')
  assert.equal(getSearchStates().get('a')?.status, 'loading')
  await advance()
  assert.equal(getSearchStates().get('a')?.status, 'ready')
  assert.deepEqual(seen.map(entry => entry.query), ['foo', 'bar'])

  collapseSearch('a')
  assert.equal(getSearchStates().get('a'), undefined)
})

test('search-state: a transient host failure remains retryable on new input', async t => {
  const advance = searchClock(t)
  chamberBridge.publish([server('a', true)])
  setSearchFetcher(async (_source, query) => {
    if (query === 'foo') throw new InstanceRpcError('gateway/internal', 'search failed temporarily')
    return { items: [{ sessionId: 'found', snippet: query }], hasMore: false }
  })
  expandSearch('a')
  setSearchQuery('a', 'foo')
  await advance()
  assert.equal(getSearchStates().get('a')?.status, 'error')
  assert.deepEqual(getSearchStates().get('a')?.items, [])
  setSearchQuery('a', 'new query')
  await advance()
  assert.equal(getSearchStates().get('a')?.status, 'ready')
  assert.deepEqual(getSearchStates().get('a')?.items, [{ sessionId: 'found', snippet: 'new query' }])
  collapseSearch('a')
})

test('search-state: the disabled-index lease only retries on this source’s new input', async (t) => {
  chamberBridge.publish([server('a', true), server('b', true)])
  const advance = searchClock(t)
  const calls: string[] = []
  setSearchFetcher(async (sourceId, query) => {
    calls.push(`${sourceId}:${query}`)
    if (sourceId === 'a') {
      throw new InstanceRpcError('gateway/internal',
        'session search failed: SessionQueryError: session search is disabled: this deployment configures the session-query index with openAt "never"')
    }
    return { items: [{ sessionId: 'found', snippet: '正文' }], hasMore: false }
  })
  expandSearch('a')
  setSearchQuery('a', 'first')
  await advance()
  assert.equal(getSearchStates().get('a')?.status, 'disabled')
  setSearchQuery('a', 'second')
  assert.equal(getSearchStates().get('a')?.status, 'disabled')

  await advance(30_001)
  expandSearch('b')
  setSearchQuery('b', 'first')
  await advance()
  assert.equal(getSearchStates().get('b')?.status, 'ready')
  assert.deepEqual(calls, ['a:first', 'b:first'])

  setSearchQuery('a', 'after expiry')
  assert.equal(getSearchStates().get('a')?.status, 'loading')
  await advance()
  assert.equal(getSearchStates().get('a')?.status, 'disabled')
  assert.deepEqual(calls, ['a:first', 'b:first', 'a:after expiry'])

  collapseSearch('a')
  expandSearch('a')
  setSearchQuery('a', 'retry')
  await advance()
  assert.equal(getSearchStates().get('a')?.status, 'disabled')
  assert.deepEqual(calls, ['a:first', 'b:first', 'a:after expiry', 'a:retry'])
  collapseSearch('a')
  collapseSearch('b')
})

test('search-state: replacing a source incarnation clears the old query and ignores its late response', async t => {
  const advance = searchClock(t)
  chamberBridge.publish([server('a', true)])
  let settleOld: (() => void) | undefined
  let oldSignal: AbortSignal | undefined
  setSearchFetcher((_sourceId, _query, signal) => new Promise(resolve => {
    oldSignal = signal
    settleOld = () => resolve({ items: [{ sessionId: 'old', snippet: '' }], hasMore: false })
  }))
  expandSearch('a')
  setSearchQuery('a', 'old query')
  await advance()
  assert.equal(typeof settleOld, 'function')
  chamberBridge.publish([{ ...server('a', true), sourceFingerprint: 'b'.repeat(64) }])
  assert.equal(oldSignal?.aborted, true)
  assert.equal(getSearchStates().get('a'), undefined)
  settleOld?.()

  setSearchFetcher(async (_sourceId, query) => ({ items: [{ sessionId: 'new', snippet: query }], hasMore: false }))
  expandSearch('a')
  setSearchQuery('a', 'new query')
  await advance()
  assert.equal(getSearchStates().get('a')?.status, 'ready')
  assert.deepEqual(getSearchStates().get('a')?.items, [{ sessionId: 'new', snippet: 'new query' }])
  collapseSearch('a')
})

test('search-state: a superseded job exits silently while the new job owns the state (P2-6)', async t => {
  const advance = searchClock(t)
  chamberBridge.publish([server('a', true)])
  const pending: Array<{ resolve: (value: { items: { sessionId: string; snippet: string }[]; hasMore: boolean }) => void
    reject: (err: Error) => void; signal: AbortSignal }> = []
  setSearchFetcher((_sourceId, _query, signal) => new Promise((resolve, reject) => { pending.push({ resolve, reject, signal }) }))
  expandSearch('a')
  setSearchQuery('a', 'one')
  await advance()
  assert.equal(pending.length, 1) // debounce fired, job one in flight
  const first = pending[0]

  setSearchQuery('a', 'two') // supersedes: aborts + removes job one, arms job two
  assert.equal(first.signal.aborted, true)
  await advance()
  assert.equal(pending.length, 2)
  const second = pending[1]

  // Job one rejects AFTER being superseded — its abort must land silently; the state stays on job two's loading.
  first.reject(new Error('Aborted'))
  await advance(0)
  assert.equal(getSearchStates().get('a')?.status, 'loading')

  second.resolve({ items: [{ sessionId: 's2', snippet: 'hit-2' }], hasMore: false })
  await advance(0)
  assert.equal(getSearchStates().get('a')?.status, 'ready')
  assert.deepEqual(getSearchStates().get('a')?.items, [{ sessionId: 's2', snippet: 'hit-2' }])
  assert.equal(getSearchStates().get('a')?.query, 'two')

  collapseSearch('a')
})

test('search-state: a disconnect aborts the in-flight job and drops the state', async t => {
  const advance = searchClock(t)
  chamberBridge.publish([server('a', true)])
  const signals: AbortSignal[] = []
  setSearchFetcher((_sourceId, _query, signal) => new Promise(() => { signals.push(signal) })) // never settles: disconnect abort cleans it up
  expandSearch('a')
  setSearchQuery('a', 'foo')
  await advance()
  assert.equal(signals.length, 1)
  assert.equal(getSearchStates().get('a')?.status, 'loading')

  chamberBridge.publish([server('a', false)]) // tunnel drops
  assert.equal(signals[0].aborted, true)      // in-flight job aborted
  assert.equal(getSearchStates().get('a'), undefined) // state dropped (clean reconnect)

  chamberBridge.publish([server('a', true)])
})
