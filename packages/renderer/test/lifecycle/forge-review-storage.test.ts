import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyForgeReviewStoragePatch } from '../../src/client-plugin-patches.ts'
import { FORGE_REVIEW_STORAGE_FIXTURE } from '../support/forge-review-storage.ts'

type Context = { get(key: string): string | undefined }
type Write = { kind: 'review'; body: string }
type ReviewSurface = [
  {
    key: string
    getSnapshot(): { body: string; uncertain: Write | null }
    begin(request: Write): boolean
    finish(submitted: boolean): boolean
    close(): void
  },
  { key: string; remember(): void },
]

const reviewId = 'review:https://gitlab.example.com/team/repo/-/merge_requests/1'
const session = 'same-session'

test('the Forge patch refuses an upstream rename of the empty review state', () => {
  const renamed = FORGE_REVIEW_STORAGE_FIXTURE.replaceAll('EMPTY_REVIEW', 'DEFAULT_REVIEW')
  assert.equal(applyForgeReviewStoragePatch(renamed), null)
})

function source(id: string, fingerprint: string): Context {
  const values = new Map([['chamberInstanceId', id], ['chamberSourceFingerprint', fingerprint]])
  return { get: key => values.get(key) }
}

function runtime(fixture = FORGE_REVIEW_STORAGE_FIXTURE) {
  const patched = applyForgeReviewStoragePatch(fixture)
  assert.ok(patched)
  const data = new Map<string, string>()
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  }
  const { page, tab } = new Function('localStorage', patched)(storage) as {
    page(ctx: Context, id: string): ReviewSurface
    tab(ctx: Context, sessionId: string, id: string): ReviewSurface
  }
  return { page: (ctx: Context) => page(ctx, reviewId), tab: (ctx: Context, sessionId = session) => tab(ctx, sessionId, reviewId), storage }
}

test('Forge queues and viewed-file eviction stay within the owning source', () => {
  const { page, tab, storage } = runtime()
  const a = source('a', 'endpoint-a')
  const b = source('b', 'endpoint-b')
  const replacedA = source('a', 'replacement')
  const draft = (body: string) => JSON.stringify({ body, uncertain: null })
  const legacyDraft = draft('draft with unknown owner')
  const legacyDraftKeys = [
    'dsh.forge-review.page.v1.' + JSON.stringify(reviewId),
    'dsh.forge-review.tab.v1.' + JSON.stringify([session, reviewId]),
  ]
  for (const key of legacyDraftKeys) storage.setItem(key, legacyDraft)

  for (const open of [page, tab]) {
    const [aQueue] = open(a)
    const [bQueue] = open(b)
    assert.equal(aQueue.getSnapshot().body, '')
    assert.equal(aQueue.getSnapshot().uncertain, null)
    assert.notEqual(aQueue.key, bQueue.key)
    storage.setItem(aQueue.key, draft('draft a'))
    storage.setItem(bQueue.key, draft('draft b'))
    assert.equal(open(a)[0].getSnapshot().body, 'draft a')
    assert.equal(open(b)[0].getSnapshot().body, 'draft b')
    assert.equal(open(replacedA)[0].getSnapshot().body, '')

    aQueue.close()
    assert.equal(open(a)[0].getSnapshot().body, '')
    assert.equal(open(b)[0].getSnapshot().body, 'draft b')
  }
  for (const key of legacyDraftKeys) assert.equal(storage.getItem(key), legacyDraft)

  const legacyViewedKeys = ['forge-review-page', session].map(id => 'dsh.forge-viewed.v1.' + JSON.stringify(id))
  const legacyViewedIndex = 'dsh.forge-viewed.v1.sessions'
  const legacyIndex = JSON.stringify(['forge-review-page', session])
  for (const key of legacyViewedKeys) storage.setItem(key, 'marks with unknown owner')
  storage.setItem(legacyViewedIndex, legacyIndex)
  const [, aMarks] = page(a)
  const [, bMarks] = page(b)
  assert.notEqual(aMarks.key, bMarks.key)
  assert.notEqual(aMarks.key, page(replacedA)[1].key)
  assert.equal(storage.getItem(aMarks.key), null)
  assert.equal(storage.getItem(bMarks.key), null)
  assert.equal(storage.getItem(tab(a)[1].key), null)
  storage.setItem(aMarks.key, 'a marks')
  storage.setItem(bMarks.key, 'b marks')
  aMarks.remember()
  bMarks.remember()
  tab(a, 'new-session')[1].remember()
  assert.equal(storage.getItem(aMarks.key), null)
  assert.equal(storage.getItem(bMarks.key), 'b marks')
  for (const key of legacyViewedKeys) assert.equal(storage.getItem(key), 'marks with unknown owner')
  assert.equal(storage.getItem(legacyViewedIndex), legacyIndex)
  assert.throws(() => page({ get: () => undefined }), /source storage scope unavailable/)
})

test('closing a review retains a pending write until its outcome is confirmed', () => {
  const { page, tab, storage } = runtime()
  const a = source('a', 'endpoint-a')
  const b = source('b', 'endpoint-b')
  const request = { kind: 'review' as const, body: 'pending write' }
  for (const open of [page, tab]) {
    const [first] = open(a)
    assert.ok(first.begin(request))
    first.close()
    const [resumed] = open(a)
    assert.deepEqual(resumed.getSnapshot().uncertain, request)
    assert.equal(resumed.begin(request), false)
    assert.equal(open(b)[0].getSnapshot().uncertain, null)

    assert.ok(resumed.finish(false))
    resumed.close()
    assert.equal(storage.getItem(first.key), null)
  }
})

test('a legacy unknown write is acknowledged per source without restoring its content', () => {
  const { page, tab, storage } = runtime()
  const a = source('a', 'endpoint-a')
  const b = source('b', 'endpoint-b')
  const cases = [
    { open: page, legacyKey: 'dsh.forge-review.page.v1.' + JSON.stringify(reviewId) },
    { open: tab, legacyKey: 'dsh.forge-review.tab.v1.' + JSON.stringify([session, reviewId]) },
  ]
  for (const { open, legacyKey } of cases) {
    const request = { kind: 'review' as const, body: 'old write from an unknown source' }
    const legacy = JSON.stringify({ body: 'old draft', uncertain: request })
    storage.setItem(legacyKey, legacy)

    const [blocked] = open(a)
    assert.equal(blocked.getSnapshot().body, '')
    assert.equal(blocked.getSnapshot().uncertain?.body, '')
    assert.equal(blocked.begin(request), false)
    blocked.close()
    assert.ok(open(a)[0].getSnapshot().uncertain)

    const [confirmed] = open(a)
    assert.ok(confirmed.finish(false))
    confirmed.close()
    assert.equal(open(a)[0].getSnapshot().uncertain, null)
    assert.ok(open(b)[0].getSnapshot().uncertain)
    assert.equal(storage.getItem(legacyKey), legacy)
  }
})

test('Forge storage supports the previous host without rewriting the current review URL prefix', () => {
  const fixture = FORGE_REVIEW_STORAGE_FIXTURE.replace('const PREFIX=`dsh-resource://forge-review/`;', '')
  const legacy = fixture.replaceAll('PREFIX$1', 'PREFIX')
  const ctx = source('a', 'endpoint-a')
  assert.equal(runtime(legacy).page(ctx)[1].key, runtime().page(ctx)[1].key)
  assert.equal(applyForgeReviewStoragePatch(fixture.replace('PREFIX$1', 'PREFIX')), null)
  const patched = applyForgeReviewStoragePatch(FORGE_REVIEW_STORAGE_FIXTURE)
  assert.ok(patched?.includes('const PREFIX=`dsh-resource://forge-review/`;'))
})
