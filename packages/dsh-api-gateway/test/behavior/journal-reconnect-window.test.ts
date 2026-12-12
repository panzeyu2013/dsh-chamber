import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { RemoteJournalStream, type RemoteJournalChange, type RemoteJournalFrame } from '../../src/client/journal-stream.ts'
import { RemoteStream, type RemoteStreamOptions } from '../../src/client/remote-stream.ts'

interface Entry { readonly seq: number }
type Page = readonly Entry[]
interface Request { readonly maxMessages: number; readonly before?: number }
type Frame = RemoteJournalFrame<Entry, number, Page, string>
type PageRead = (through: number, signal: AbortSignal) => Promise<Page>
type Generation = readonly Frame[] | AsyncIterable<Frame>

const compact = { maxMessages: 18 }
const normal = { maxMessages: 240 }
const older = { maxMessages: 500, before: 20 }
const page = (...cursors: number[]): Page => cursors.map(seq => ({ seq }))
const opening = (...cursors: number[]): Frame => ({ type: 'opened', cursor: cursors.at(-1) ?? -1, page: page(...cursors) })

function fixture(
  t: TestContext,
  generations: Generation[],
  history: (Page | PageRead)[] = [],
  reconnectPage?: (before: number, signal: AbortSignal) => Promise<Page>,
  afterPublish?: (change: RemoteJournalChange<Page, Entry, string>) => void,
) {
  const followRequests: Request[] = []
  const pageRequests: Request[] = []
  const failures: unknown[] = []
  const changes: RemoteJournalChange<Page, Entry, string>[] = []
  let nextChange = Promise.withResolvers<RemoteJournalChange<Page, Entry, string>>()
  const connection = { generation: { getSnapshot: () => undefined, subscribe: () => () => {} } }
  class Journal extends RemoteJournalStream<Page, Entry, number, Request, string> {
    constructor() {
      super({ $stream: <Item>(options: RemoteStreamOptions<Item>) => new RemoteStream(connection, options) }, {
        name: 'fixture journal', emptyCursor: -1,
        entries: value => value, hasMore: () => true,
        first: entry => entry.seq, last: entry => entry.seq,
        compare: (left, right) => left - right, follows: (left, right) => right === left + 1,
        publish: change => { changes.push(change); nextChange.resolve(change); afterPublish?.(change) },
        failed: error => { failures.push(error); nextChange.reject(error) },
      })
    }

    protected override async *follow(request: Request, signal: AbortSignal): AsyncIterable<Frame> {
      followRequests.push(request)
      const generation = generations.shift()
      assert.ok(generation, 'unexpected follow request')
      yield* generation
      if (!signal.aborted) {
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      }
    }

    protected override async readPage(request: Request, through: number, signal: AbortSignal): Promise<Page> {
      pageRequests.push(request)
      const result = history.shift()
      assert.ok(result, 'unexpected history request')
      return typeof result === 'function' ? result(through, signal) : result
    }

    protected override readReconnectPage(_request: Request, before: number, _retainFrom: number, signal: AbortSignal): Promise<Page> | undefined {
      return reconnectPage?.(before, signal)
    }

    protected override repairRequest(request: Request): Request { return { maxMessages: request.maxMessages } }
  }

  const journal = new Journal()
  t.after(() => journal.dispose())
  const observeNext = () => {
    nextChange = Promise.withResolvers<RemoteJournalChange<Page, Entry, string>>()
    return nextChange.promise
  }
  return { journal, followRequests, pageRequests, changes, observeNext, failures }
}

test('a tail-only journal reopens compact until it pages older history', { timeout: 2000 }, async t => {
  const { journal, followRequests, pageRequests, observeNext } = fixture(t,
    [[opening(20, 21)], [opening(20, 21)], [opening(19, 20, 21)]], [page(19)])
  await journal.open(normal, compact, compact)
  const resumed = observeNext()
  journal.restart()
  assert.equal((await resumed).type, 'replace')
  assert.deepEqual(followRequests, [compact, compact])

  await journal.prepend(older)
  const paged = observeNext()
  journal.restart()
  assert.deepEqual(await paged, { type: 'replace', page: page(19, 20, 21), entries: page(19, 20, 21), hasMore: true })
  assert.deepEqual(pageRequests, [older])
  assert.deepEqual(followRequests, [compact, compact, normal])
})

test('the compact reconnect cannot discard published history', { timeout: 2000 }, async t => {
  const { journal, followRequests, changes, observeNext } = fixture(t,
    [[opening(20, 21)], [opening(21, 22)], [opening(20, 21, 22)]])
  await journal.open(normal, compact, compact)
  const resumed = observeNext()
  journal.restart()
  assert.deepEqual(await resumed, { type: 'replace', page: page(20, 21, 22), entries: page(20, 21, 22), hasMore: true })
  assert.equal(changes.length, 2)
  assert.deepEqual(followRequests, [compact, compact, normal])
})

test('paging during a compact reopen switches the in-flight request to the normal window', { timeout: 2000 }, async t => {
  const openingRequested = Promise.withResolvers<void>()
  const openingPage = Promise.withResolvers<Frame>()
  async function* delayedOpening() {
    openingRequested.resolve()
    yield await openingPage.promise
  }
  t.after(() => openingPage.resolve(opening(20, 21)))
  const { journal, followRequests, observeNext } = fixture(t,
    [[opening(20, 21)], delayedOpening(), [opening(19, 20, 21)]], [page(19)])
  await journal.open(normal, compact, compact)
  journal.restart()
  await openingRequested.promise
  await journal.prepend(older)
  const resumed = observeNext()
  openingPage.resolve(opening(20, 21))
  assert.deepEqual(await resumed, { type: 'replace', page: page(19, 20, 21), entries: page(19, 20, 21), hasMore: true })
  assert.deepEqual(followRequests, [compact, compact, normal])
})

test('gap repair and subsequent reconnects use the normal window', { timeout: 2000 }, async t => {
  const gap = { type: 'entry', entry: { seq: 23 } } as const
  const repairEntry = Promise.withResolvers<Frame>()
  async function* openingWithGap() {
    yield opening(20, 21)
    yield await repairEntry.promise
  }
  t.after(() => repairEntry.resolve(gap))
  const { journal, followRequests, pageRequests, observeNext } = fixture(t,
    [[opening(20, 21)], openingWithGap(), [opening(20, 21, 22, 23)]], [page(20, 21, 22, 23)])
  await journal.open(normal, compact, compact)
  const resumed = observeNext()
  journal.restart()
  await resumed
  const repaired = observeNext()
  repairEntry.resolve(gap)
  assert.equal((await repaired).type, 'replace')
  assert.deepEqual(pageRequests, [normal])
  const reopened = observeNext()
  journal.restart()
  await reopened
  assert.deepEqual(followRequests, [compact, compact, normal])
})

test('a first-page-only request keeps the normal reconnect budget', { timeout: 2000 }, async t => {
  const { journal, followRequests, observeNext } = fixture(t, [[opening(20, 21)], [opening(19, 20, 21)]])
  await journal.open(normal, compact)
  const resumed = observeNext()
  journal.restart()
  assert.equal((await resumed).type, 'replace')
  assert.deepEqual(followRequests, [compact, normal])
})

test('multiple prefix pages preserve the previous start and the new opening tail', { timeout: 2000 }, async t => {
  const reads: number[] = []
  const pages = [page(4, 5), page(1, 2, 3)]
  const { journal, changes, observeNext } = fixture(t,
    [[opening(2, 3, 4, 5)], [opening(6, 7)]], [], async before => {
      reads.push(before)
      const next = pages.shift()
      assert.ok(next)
      return next
    })
  await journal.open(normal)
  const resumed = observeNext()
  journal.restart()
  assert.deepEqual(await resumed, {
    type: 'replace', page: page(6, 7), entries: page(2, 3, 4, 5, 6, 7), hasMore: true,
  })
  assert.deepEqual(reads, [6, 4])
  assert.equal(changes.length, 2, 'only the completed contiguous window replaces the visible one')
})

test('a superseded history read cannot block or overwrite a later opening', { timeout: 2000 }, async t => {
  const pending = Promise.withResolvers<Page>()
  const requested = Promise.withResolvers<AbortSignal>()
  const { journal, changes, observeNext } = fixture(t,
    [[opening(2, 3)], [opening(4, 5)], [opening(2, 3, 4, 5, 6)]], [], async (_before, signal) => {
      requested.resolve(signal)
      return pending.promise
    })
  t.after(() => pending.resolve(page(2, 3)))
  await journal.open(normal)
  journal.restart()
  const signal = await requested.promise
  assert.equal(changes.length, 1)
  const replacement = observeNext()
  journal.restart()
  assert.equal(signal.aborted, true)
  const reopened = await replacement
  assert.equal(reopened.type, 'replace')
  assert.equal(reopened.entries[0]?.seq, 2)
  pending.resolve(page(2, 3))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(changes.map(value => value.type === 'replace' ? value.entries.at(-1)?.seq : undefined), [3, 6])
})

test('a prepend completed during reconnect also stays in the published window', { timeout: 2000 }, async t => {
  const requested = Promise.withResolvers<void>()
  const near = Promise.withResolvers<Page>()
  const reads: number[] = []
  const { journal, observeNext } = fixture(t,
    [[opening(4, 5)], [opening(6, 7)]], [page(2, 3)], async before => {
      reads.push(before)
      if (before === 4) return page(2, 3)
      requested.resolve()
      return near.promise
    })
  t.after(() => near.resolve(page(4, 5)))
  await journal.open(normal)
  journal.restart()
  await requested.promise
  await journal.prepend({ ...older, before: 4 })
  const resumed = observeNext()
  near.resolve(page(4, 5))
  assert.deepEqual(await resumed, {
    type: 'replace', page: page(6, 7), entries: page(2, 3, 4, 5, 6, 7), hasMore: true,
  })
  assert.deepEqual(reads, [6, 4])
})

const entry = (seq: number): Frame => ({ type: 'entry', entry: { seq } })
const note = (notification: string): Frame => ({ type: 'notification', notification })
const settle = () => new Promise<void>(resolve => { setImmediate(resolve) })

function virtualClock(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.mock.method(performance, 'now', () => Date.now())
  return async (ms: number) => { t.mock.timers.tick(ms); await settle() }
}

test('a legitimate slow gap read drains the tail once and temporarily replaces passive probing', async t => {
  const tick = virtualClock(t)
  const pending = Promise.withResolvers<Page>()
  const { journal, changes, followRequests, failures } = fixture(t,
    [[opening(1), entry(3), note('behind gap'), entry(4)], [opening(4)]],
    [async () => pending.promise])
  await journal.open(normal)
  await settle()
  await tick(55_000)
  assert.deepEqual(followRequests, [normal], '45s of silence during an active repair cannot trigger a second follow')
  assert.equal(changes.length, 1)
  pending.resolve(page(1, 2, 3))
  await settle()
  assert.deepEqual(changes.slice(1), [
    { type: 'replace', page: page(1, 2, 3), entries: page(1, 2, 3, 4), hasMore: true },
    note('behind gap'),
  ])
  await tick(45_000)
  assert.equal(followRequests.length, 2, 'passive probing resumes after publication')
  assert.deepEqual(failures, [])
})

test('both gap pages share one deadline and late results cannot overwrite the fresh opening', async t => {
  const tick = virtualClock(t)
  const first = Promise.withResolvers<Page>()
  const last = Promise.withResolvers<Page>()
  const reads: { through: number; signal: AbortSignal }[] = []
  const read: PageRead = (through, signal) => {
    reads.push({ through, signal })
    return reads.length === 1 ? first.promise : last.promise
  }
  const { journal, changes, followRequests, failures } = fixture(t,
    [[opening(1), entry(3), entry(5), note('old')], [opening(1, 2, 3, 4, 5, 6)]], [read, read])
  await journal.open(normal, compact, compact)
  await settle()
  await tick(50_000)
  first.resolve(page(1, 2, 3))
  await settle()
  assert.deepEqual(reads.map(r => r.through), [3, 5])
  await tick(9_999)
  assert.equal(reads[1]?.signal.aborted, false)
  await tick(1)
  assert.equal(reads[1]?.signal.aborted, true)
  assert.deepEqual(followRequests, [compact, normal])
  last.resolve(page(1, 2, 3, 4, 5))
  await settle()
  assert.deepEqual(changes.map(change => change.type === 'replace' && change.entries.at(-1)?.seq), [1, 6])
  assert.deepEqual(failures, [])
})

test('an unresolved gap can request only one fresh opening, even if that opening repeats the gap', async t => {
  const tick = virtualClock(t)
  const pending: PageRead = () => new Promise(() => {})
  const { journal, followRequests, changes, failures } = fixture(t,
    [[opening(1), entry(3)], [opening(1), entry(3)]], [pending, pending])
  await journal.open(normal)
  await settle()
  await tick(60_000)
  assert.equal(followRequests.length, 2)
  await tick(60_000)
  assert.equal(failures.length, 1)
  assert.match(String(failures[0]), /history read exceeded 60000ms/u)
  assert.equal(journal.signal.aborted, true)
  await tick(180_000)
  assert.equal(followRequests.length, 2, 'terminal failure leaves no background subscription or probe')
  assert.equal(changes.length, 2)
})

test('a gap superseded by an explicit restart releases its stubborn read without spending the retry', async t => {
  const tick = virtualClock(t)
  const old = Promise.withResolvers<Page>()
  const signals: AbortSignal[] = []
  const read: PageRead = (_through, signal) => { signals.push(signal); return old.promise }
  const { journal, changes, followRequests, failures } = fixture(t,
    [[opening(1), entry(3)], [opening(1), entry(3)], [opening(1, 2, 3, 4)]], [read, read])
  await journal.open(normal)
  await settle()
  journal.restart()
  await settle()
  assert.deepEqual(signals.map(s => s.aborted), [true, false])
  await tick(60_000)
  old.reject(new Error('late stale rejection'))
  await settle()
  assert.deepEqual(signals.map(s => s.aborted), [true, true])
  assert.deepEqual(changes.map(change => change.type === 'replace' && change.entries.at(-1)?.seq), [1, 1, 4])
  assert.equal(followRequests.length, 3)
  assert.deepEqual(failures, [])
})

test('an overflowing gap queue retires only that generation and discards its notifications', async t => {
  let pulled = 0
  async function* flood() {
    yield opening(1)
    yield entry(3)
    while (pulled < 5_000) yield note(String(++pulled))
  }
  const signals: AbortSignal[] = []
  const { journal, changes, followRequests, failures } = fixture(t,
    [flood(), [opening(1, 2, 3, 4)]],
    [(_cursor, signal) => { signals.push(signal); return new Promise(() => {}) }])
  await journal.open(normal)
  await settle()
  assert.equal(pulled, 4_096, 'gap entry and 4095 retained frames fill the queue, the next frame triggers replacement')
  assert.equal(signals[0]?.aborted, true)
  assert.deepEqual(changes.map(change => change.type === 'replace' && change.entries.at(-1)?.seq), [1, 4])
  assert.equal(followRequests.length, 2)
  assert.deepEqual(failures, [])
})

test('a server rejection is terminal and never retries the gap as a network timeout', async t => {
  const refused = new RemoteError('gateway/internal', 'request refused', {})
  const { journal, failures, followRequests } = fixture(t,
    [[opening(1), entry(3)]], [async () => { throw refused }])
  await journal.open(normal)
  await settle()
  assert.deepEqual(failures, [refused])
  assert.deepEqual(followRequests, [normal])
  assert.equal(journal.signal.aborted, true)
})

test('a restart during publication cannot replay the buffered notifications from the old generation', async t => {
  const held = Promise.withResolvers<Page>()
  const { journal, changes, failures } = fixture(t,
    [[opening(1), entry(3), note('obsolete')], [opening(1, 2, 3, 4)]],
    [async () => held.promise], undefined, change => {
      if (change.type === 'replace' && change.entries.at(-1)?.seq === 3) journal.restart()
    })
  await journal.open(normal)
  await settle()
  held.resolve(page(1, 2, 3))
  await settle()
  assert.deepEqual(changes.map(change => change.type === 'replace' && change.entries.at(-1)?.seq), [1, 3, 4])
  assert.deepEqual(failures, [])
})

test('reconnect prefix overflow preserves the displayed window until the next complete opening', async t => {
  const signals: AbortSignal[] = []
  async function* flood() {
    yield opening(3, 4)
    for (let index = 0; index < 4_097; index++) yield note(String(index))
  }
  const { journal, changes, followRequests, failures } = fixture(t,
    [[opening(1, 2)], flood(), [opening(1, 2, 3, 4)]], [],
    (_before, signal) => { signals.push(signal); return new Promise(() => {}) })
  await journal.open(normal)
  journal.restart()
  await settle()
  assert.equal(signals[0]?.aborted, true)
  assert.deepEqual(changes.map(change => change.type === 'replace' && change.entries.at(-1)?.seq), [2, 4])
  assert.equal(followRequests.length, 3)
  assert.deepEqual(failures, [])
})

test('prefix failure cannot spend a second reopen while the same gap is unresolved', async t => {
  const tick = virtualClock(t)
  const refused = new RemoteError('gateway/internal', 'prefix refused', {})
  const { journal, followRequests, failures, changes } = fixture(t,
    [[opening(1), entry(3)], [opening(3, 4)]],
    [() => new Promise(() => {})], async () => { throw refused })
  await journal.open(normal)
  await settle()
  await tick(60_000)
  assert.deepEqual(failures, [refused])
  assert.equal(changes.length, 1)
  assert.equal(followRequests.length, 2)
})
