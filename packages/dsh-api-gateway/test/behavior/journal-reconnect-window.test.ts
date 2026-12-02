import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { RemoteJournalStream, type RemoteJournalChange, type RemoteJournalFrame } from '../../src/client/journal-stream.ts'
import { RemoteStream, type RemoteStreamOptions } from '../../src/client/remote-stream.ts'

interface Entry { readonly seq: number }
type Page = readonly Entry[]
interface Request { readonly maxMessages: number; readonly before?: number }
type Frame = RemoteJournalFrame<Entry, number, Page>
type Generation = readonly Frame[] | AsyncIterable<Frame>

const compact = { maxMessages: 18 }
const normal = { maxMessages: 240 }
const older = { maxMessages: 500, before: 20 }
const page = (...cursors: number[]): Page => cursors.map(seq => ({ seq }))
const opening = (...cursors: number[]): Frame => ({ type: 'opened', cursor: cursors.at(-1) ?? -1, page: page(...cursors) })

function fixture(t: TestContext, generations: Generation[], history: Page[] = []) {
  const followRequests: Request[] = []
  const pageRequests: Request[] = []
  const changes: RemoteJournalChange<Page, Entry>[] = []
  let nextChange = Promise.withResolvers<RemoteJournalChange<Page, Entry>>()
  const connection = { generation: { getSnapshot: () => undefined, subscribe: () => () => {} } }
  class Journal extends RemoteJournalStream<Page, Entry, number, Request> {
    constructor() {
      super({ $stream: <Item>(options: RemoteStreamOptions<Item>) => new RemoteStream(connection, options) }, {
        name: 'fixture journal', emptyCursor: -1,
        entries: value => value, hasMore: () => true,
        first: entry => entry.seq, last: entry => entry.seq,
        compare: (left, right) => left - right, follows: (left, right) => right === left + 1,
        publish: change => { changes.push(change); nextChange.resolve(change) },
        failed: error => { nextChange.reject(error) },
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

    protected override async readPage(request: Request): Promise<Page> {
      pageRequests.push(request)
      const result = history.shift()
      assert.ok(result, 'unexpected history request')
      return result
    }

    protected override repairRequest(request: Request): Request { return { maxMessages: request.maxMessages } }
  }

  const journal = new Journal()
  t.after(() => journal.dispose())
  const observeNext = () => {
    nextChange = Promise.withResolvers<RemoteJournalChange<Page, Entry>>()
    return nextChange.promise
  }
  return { journal, followRequests, pageRequests, changes, observeNext }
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
