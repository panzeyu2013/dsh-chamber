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
  editSearchInput,
  loadMoreSearch,
  retrySearch,
  collapseSearch,
  expandSearch,
  getSearchStates,
  getSourceSearch,
  type SearchFetcher,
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
import { updateViewPrefs } from '@dsh-chamber/dsh-chamber-client-core/view-prefs'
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

test('search-state: a replacement before debounce retires the search without querying the new host', async t => {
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
  assert.equal(getSourceSearch(id), undefined)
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

test('streaming is source-local across pagination, archive filters and a late producer', async t => {
  const tick = searchClock(t)
  const pending: Array<{
    args: Parameters<SearchFetcher>
    resolve: (value: Awaited<ReturnType<SearchFetcher>>) => void
  }> = []
  setSearchFetcher((...args) => new Promise(resolve => pending.push({ args, resolve })))
  chamberBridge.publish([server('a', true), server('b', true)])
  for (const id of ['a', 'b']) {
    expandSearch(id)
    editSearchInput(id, 'hello ')
    assert.equal(getSourceSearch(id)?.input, 'hello ')
    editSearchInput(id, 'hello world')
  }
  t.after(() => chamberBridge.publish([]))
  await tick()
  assert.equal(pending.length, 2)
  const a = pending[0]!,
    b = pending[1]!
  const first = [{ sessionId: 'a1', snippet: 'hello' }]
  const second = [{ sessionId: 'a2', snippet: 'world' }]
  a.args[4].onMatches(first)
  assert.equal(getSourceSearch('a')?.status, 'loading')
  assert.deepEqual(getSourceSearch('a')?.items, first)
  assert.deepEqual(getSourceSearch('b')?.items, [])
  a.resolve({ items: first, hasMore: true })
  await tick(0)
  const rendered = getSourceSearch('a')!
  loadMoreSearch('a', 20, true, rendered)
  loadMoreSearch('a', 20, true, rendered)
  assert.equal(getSourceSearch('a')?.limit, 40)
  assert.equal(pending.length, 2)
  loadMoreSearch('a', 20, false, getSourceSearch('a')!)
  loadMoreSearch('a', 20, false, getSourceSearch('a')!)
  await tick(0)
  assert.equal(pending.length, 3)
  const more = pending[2]!
  assert.deepEqual(more.args[4].seen, ['a1'])
  more.args[4].onMatches(second)
  assert.deepEqual(getSourceSearch('a')?.items, [...first, ...second])
  chamberBridge.publish([{ ...server('a', true), archiveSetKnown: true }, server('b', true)])
  updateViewPrefs(prev => ({ ...prev, archivedFilter: { a: 'only' } }))
  t.after(() => updateViewPrefs(prev => ({ ...prev, archivedFilter: {} })))
  assert.ok(more.args[2].aborted)
  assert.equal(b.args[2].aborted, false)
  more.args[4].onMatches(first)
  more.resolve({ items: second, hasMore: false })
  b.resolve({ items: [], hasMore: false, unavailable: true })
  await tick()
  assert.equal(pending[3]?.args[4].archived, 'only')
  assert.deepEqual(getSourceSearch('a')?.items, [])
  assert.equal(getSourceSearch('b')?.status, 'disabled')
  chamberBridge.publish([server('a', false), server('b', true)])
  assert.ok(pending[3]?.args[2].aborted)
  assert.equal(getSourceSearch('a'), undefined)
  assert.equal(getSourceSearch('b')?.status, 'disabled')
})

test('indexing backs off per source, stops on replacement, and the deadline fences an uncooperative stream', async t => {
  const tick = searchClock(t)
  chamberBridge.publish([server('a', true)])
  t.after(() => chamberBridge.publish([]))
  const runs: Parameters<SearchFetcher>[] = []
  setSearchFetcher(async (...args) => {
    runs.push(args)
    if (args[1] === 'hung') return new Promise(() => {})
    return { items: [{ sessionId: 'found', snippet: 'ok' }], hasMore: false, incomplete: true, indexing: true }
  })
  expandSearch('a')
  setSearchQuery('a', 'wait')
  await tick()
  await tick(1999)
  assert.equal(runs.length, 1)
  await tick(1)
  assert.equal(runs[1]?.[4].refresh, true)
  assert.equal(getSourceSearch('a')?.items.length, 1)
  await tick(3999)
  assert.equal(runs.length, 2)
  setSearchQuery('a', 'hung')
  await tick()
  await tick(30001)
  assert.equal(runs.length, 3)
  assert.ok(runs[2]?.[2].aborted)
  runs[2]?.[4].onMatches([{ sessionId: 'late', snippet: 'old' }])
  assert.equal(getSourceSearch('a')?.status, 'error')
  assert.deepEqual(getSourceSearch('a')?.items, [])
})

test('a late source binding starts the waiting query once and index refreshes keep established positions', async t => {
  const tick = searchClock(t)
  chamberBridge.publish([])
  t.after(() => chamberBridge.publish([]))
  const id = 'late'
  const row = (sessionId: string, snippet = '') => ({ sessionId, snippet })
  const calls: string[] = []
  setSearchFetcher(async (_, query, _signal, _fingerprint, page) => {
    calls.push(query)
    if (!page.refresh) return { items: [row('b'), row('a'), row('gone')], hasMore: false, indexing: true }
    return { items: [row('new'), row('a'), row('b', 'updated')], hasMore: false }
  })
  expandSearch(id)
  setSearchQuery(id, 'late query')
  await tick()
  assert.deepEqual(calls, [])
  chamberBridge.publish([server(id, true)])
  chamberBridge.publish([server(id, true)])
  await tick()
  assert.deepEqual(calls, ['late query'])
  await tick(2000)
  assert.deepEqual(calls, ['late query', 'late query'])
  assert.deepEqual(getSourceSearch(id)?.items, [row('b', 'updated'), row('a'), row('new')])
})

test('search lifetime ends at roster retirement even when the same fingerprint rejoins before paint', async t => {
  const advance = searchClock(t)
  const source = server('dsh-readded', true)
  const id = source.id
  t.after(() => { chamberBridge.publish([]); releaseInstanceClient(id) })
  bindInstanceClient(id, source.sourceFingerprint)
  chamberBridge.publish([source])
  const sent: string[] = []
  setSearchFetcher(async (_id, query) => {
    sent.push(query)
    return { items: [], hasMore: false, unavailable: true }
  })
  expandSearch(id)
  editSearchInput(id, 'private')
  releaseInstanceClient(id)
  bindInstanceClient(id, source.sourceFingerprint)
  chamberBridge.publish([{ ...source }])
  await advance()
  assert.deepEqual(sent, [])
  assert.equal(getSourceSearch(id), undefined)
  expandSearch(id)
  editSearchInput(id, 'fresh')
  await advance()
  assert.equal(getSourceSearch(id)?.status, 'disabled')
  releaseInstanceClient(id)
  assert.equal(getSourceSearch(id), undefined, 'retirement clears a cached capability too')
})

test('a down link cancels only its own job, keeps input local and resumes the latest query once', async t => {
  const tick = searchClock(t)
  const a = server('a', true), b = server('b', true)
  chamberBridge.publish([a, b])
  t.after(() => chamberBridge.publish([]))
  const runs: Parameters<SearchFetcher>[] = []
  setSearchFetcher(async (...args) => {
    runs.push(args)
    return new Promise(() => {})
  })
  for (const id of ['a', 'b']) {
    expandSearch(id)
    editSearchInput(id, 'first')
  }
  await tick()
  const down = { ...a, linkUp: false, linkState: 'down' as const }
  chamberBridge.publish([down, b])
  assert.ok(runs[0]![2].aborted)
  assert.equal(runs[1]![2].aborted, false)
  editSearchInput('a', 'next')
  editSearchInput('a', 'latest ')
  await tick(31000)
  assert.equal(runs.length, 2, 'no request or retry on the unavailable link')
  assert.equal(getSourceSearch('a')?.input, 'latest ')
  chamberBridge.publish([{ ...a, linkUp: true }, b])
  chamberBridge.publish([{ ...a, linkUp: true }, b])
  await tick()
  assert.deepEqual(runs.map(args => args[1]), ['first', 'first', 'latest'])
  runs[0]![4].onMatches([{ sessionId: 'obsolete', snippet: '' }])
  assert.deepEqual(getSourceSearch('a')?.items, [])
})

test('archive membership drives the host search, independent of painted shells, row labels and order', async t => {
  const tick = searchClock(t)
  const id = 'search-archive'
  const source = { ...server(id, true), archiveSetKnown: true }
  const publish = (...ids: string[]) => chamberBridge.publish([{
    ...source, archivedSessions: ids.map(sessionId => ({ sessionId, updatedAt: Date.now() })),
  }])
  const filter = (value: 'default' | 'only' | 'show') => updateViewPrefs(prev => ({
    ...prev, archivedFilter: { ...prev.archivedFilter, [id]: value },
  }))
  t.after(() => { chamberBridge.publish([]); filter('default') })
  publish('x', 'y')
  const runs: Parameters<SearchFetcher>[] = []
  setSearchFetcher(async (...args) => {
    runs.push(args)
    return new Promise(() => {})
  })
  expandSearch(id)
  editSearchInput(id, 'word ')
  await tick()
  publish('y', 'x')
  await tick()
  assert.equal(runs.length, 1)
  publish('y', 'z')
  assert.ok(runs[0]![2].aborted, 'membership changed with the same count')
  await tick()
  filter('only')
  editSearchInput(id, 'updated ')
  await tick()
  assert.equal(getSourceSearch(id)?.input, 'updated ')
  assert.deepEqual(runs.map(run => run[4].archived), ['exclude', 'exclude', 'only'])
  filter('show')
  await tick()
  publish('z')
  await tick()
  assert.equal(runs.length, 4)
  assert.equal(runs[3]![4].archived, 'include')
  assert.equal(runs[3]![2].aborted, false)
})

test('late gestures cannot acknowledge or restart a reopened search with identical text', async t => {
  const tick = searchClock(t)
  const id = 'reopened'
  chamberBridge.publish([server(id, true)])
  t.after(() => chamberBridge.publish([]))
  let calls = 0
  setSearchFetcher(async () => {
    if (++calls < 3) throw new Error('lost')
    return { items: [], hasMore: false }
  })
  const open = async () => {
    expandSearch(id, { focus: true })
    editSearchInput(id, 'query')
    await tick()
    return getSourceSearch(id)!
  }
  const first = await open()
  collapseSearch(id)
  const latest = await open()
  assert.notEqual(first.revision, latest.revision)
  acknowledgeSearchFocus(id, first.focusRequest!)
  retrySearch(id, first)
  assert.equal(getSourceSearch(id), latest)
  retrySearch(id, latest)
  retrySearch(id, latest)
  await tick()
  assert.equal(calls, 3)
  assert.equal(getSourceSearch(id)?.status, 'ready')
})

test('buffered metadata pages stay available while a slow content stream is pending', async t => {
  const tick = searchClock(t)
  const id = 'metadata'
  chamberBridge.publish([server(id, true)])
  t.after(() => chamberBridge.publish([]))
  let finish!: (value: Awaited<ReturnType<SearchFetcher>>) => void
  setSearchFetcher(() => new Promise(resolve => { finish = resolve }))
  expandSearch(id)
  editSearchInput(id, 'query')
  await tick()
  const first = getSourceSearch(id)!
  loadMoreSearch(id, 20, true, first)
  loadMoreSearch(id, 20, true, first)
  assert.equal(getSourceSearch(id)?.limit, 40)
  finish({ items: [], hasMore: false })
  await tick(0)
  assert.equal(getSourceSearch(id)?.limit, 40)
})

test('a fast reconnect with no published down state retires the old search exactly once', async t => {
  const tick = searchClock(t)
  const a = { ...server('a', true), linkEpoch: 1 }
  const b = { ...server('b', true), linkEpoch: 7 }
  chamberBridge.publish([a, b])
  t.after(() => chamberBridge.publish([]))
  const calls: Parameters<SearchFetcher>[] = []
  setSearchFetcher(async (...args) => {
    calls.push(args)
    return new Promise(() => {})
  })
  for (const id of ['a', 'b']) {
    expandSearch(id)
    editSearchInput(id, 'query')
  }
  await tick()
  chamberBridge.publish([{...a, linkState:'suspect'}, b])
  await tick()
  assert.equal(calls.length, 2, 'suspect still forwards')
  chamberBridge.publish([{...a, linkEpoch:2}, b])
  chamberBridge.publish([{...a, linkEpoch:2}, b])
  await tick()
  assert.equal(calls[0]![2].aborted, true)
  assert.equal(calls[1]![2].aborted, false)
  assert.deepEqual(calls.map(args => args[0]), ['a','b','a'])
  calls[0]![4].onMatches([{ sessionId: 'old', snippet: '' }])
  assert.deepEqual(getSourceSearch('a')?.items, [])
})
