import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { chamberBridge, emptyAggregate, type WorkspaceRow } from '@dsh-chamber/dsh-chamber-client-core'
import { reportSessionRestored } from '@dsh-chamber/dsh-chamber-client-core/session-restore'
import { subscribeEchoEvents } from '../../src/host/echo-bridge.ts'
import { createEchoStore, type EchoSnapshot } from '../../src/host/echo-store.ts'

const sourceId = 'one'
const workspace = { sourceId, workspaceId: 'w', path: '/real' }
const placement = { sourceId, path: '/alias', afterWorkspaceId: 'anchor' }
const session = { sourceId, sessionId: 's', blank: true }
const row: WorkspaceRow = { workspaceId: 'w', path: '/real', title: 'real', sessionIds: ['s'], createdAt: '', updatedAt: '' }

function connect(t: TestContext) {
  const store = createEchoStore()
  const aggregate = emptyAggregate('ok')
  const live = new Set([sourceId, 'two'])
  const seen: EchoSnapshot[] = []
  const off = subscribeEchoEvents(store, { accepts: id => live.has(id), aggregate: () => aggregate })
  const unsubscribe = store.subscribe(() => seen.push(store.getSnapshot()))
  t.after(off)
  t.after(unsubscribe)
  return { store, aggregate, seen, live, off, unsubscribe }
}

test('workspace creation and deletion each publish the row and its placement atomically', t => {
  const { store, seen } = connect(t)
  chamberBridge.reportWorkspacePlacement(placement)
  chamberBridge.reportWorkspaceCreated({ ...workspace, requestedPath: placement.path, afterWorkspaceId: 'anchor' })
  assert.equal(seen.length, 2)
  assert.equal(seen[0].placement.one[0].workspaceId, undefined)
  assert.equal(seen[1], store.getSnapshot())
  assert.equal(seen[1].workspace.one[0].path, '/real')
  assert.deepEqual(seen[1].placement.one.map(item => item.workspaceId), ['w'])
  chamberBridge.reportWorkspaceRenamed({ ...workspace, title: 'new name' })
  assert.equal(store.getSnapshot().workspace.one[0].title, 'new name')
  chamberBridge.reportWorkspaceRemoving(workspace)
  chamberBridge.reportWorkspaceRemoved(workspace)
  assert.equal(seen.length, 5)
  assert.equal(seen[4].placement.one, undefined)
  assert.equal(seen[4].workspace.one, undefined)
  assert.equal(seen[4].removal, seen[3].removal, 'the follow frame retires a committed removal')
  store.reconcilePush(sourceId, { workspaces: [{ ...row, workspaceId: 'other' }], sessions: [], archivedSessionIds: [] }, Date.now())
  assert.deepEqual(store.getSnapshot().removal, {})
})

test('the removal clocks, failure, convergence and retirement operate on the host id', t => {
  const { store, aggregate } = connect(t)
  let now = 1_000
  t.mock.method(Date, 'now', () => now)
  const removing = (workspaceId: string) => chamberBridge.reportWorkspaceRemoving({ sourceId, workspaceId })
  const ids = () => store.getSnapshot().removal.one?.map(item => item.workspaceId) ?? []
  removing('old')
  now += 3_600_000
  removing('w')
  removing('other')
  assert.deepEqual(ids(), ['w', 'other'])
  chamberBridge.reportWorkspaceRemovingFailed({ sourceId, workspaceId: 'other' })
  chamberBridge.reportWorkspaceRemoved(workspace)
  assert.deepEqual(ids(), ['w'])
  store.reconcilePush(sourceId, aggregate, now)
  assert.deepEqual(ids(), ['w'], 'an empty list is not proof that the host removed the row')
  store.reconcilePush(sourceId, { ...aggregate, workspaces: [row] }, now + 3_600_000)
  assert.deepEqual(ids(), [], 'a push expires the intent even when the host still lists the id')
  removing('w')
  store.reconcilePull(sourceId, aggregate, true, now + 3_600_000)
  assert.deepEqual(ids(), [], 'the fallback pull also expires unconfirmed intents')
  removing('w')
  store.retire(new Set([sourceId]))
  assert.deepEqual(ids(), [])
})

test('placement upgrade follows a canonicalized path, failure and push retire only matching requests', t => {
  const { store, aggregate } = connect(t)
  chamberBridge.reportWorkspacePlacement(placement)
  const unrelated = { ...placement, path: '/unrelated' }
  chamberBridge.reportWorkspacePlacement(unrelated)
  chamberBridge.reportWorkspaceCreated({ ...workspace, requestedPath: placement.path, afterWorkspaceId: 'anchor' })
  assert.equal(store.getSnapshot().placement.one.length, 2)
  chamberBridge.reportWorkspacePlacementFailed(unrelated)
  assert.deepEqual(store.getSnapshot().placement.one.map(item => item.workspaceId), ['w'])
  store.reconcilePush(sourceId, {
    ...aggregate,
    workspaces: [{ ...row, workspaceId: 'anchor', path: '/anchor' }, row],
  }, Date.now())
  assert.deepEqual(store.getSnapshot().placement, {})
})

test('failed actions withdraw only their own intent, and stale or detached subscriptions stay silent', t => {
  const { store, live, seen, off, unsubscribe } = connect(t)
  chamberBridge.reportWorkspacePlacement(placement)
  chamberBridge.reportWorkspaceRemoving(workspace)
  chamberBridge.reportWorkspacePlacementFailed(placement)
  assert.deepEqual(store.getSnapshot().placement, {})
  assert.ok(store.getSnapshot().removal.one)
  chamberBridge.reportWorkspaceRemovingFailed(workspace)
  assert.deepEqual(store.getSnapshot().removal, {})
  live.delete(sourceId)
  const before = store.getSnapshot()
  chamberBridge.reportWorkspaceCreated(workspace)
  chamberBridge.reportSessionCreated(session)
  assert.equal(store.getSnapshot(), before)
  live.add(sourceId)
  unsubscribe()
  chamberBridge.reportWorkspaceCreated(workspace)
  assert.equal(seen.length, 4)
  off()
  const detached = store.getSnapshot()
  chamberBridge.reportSessionCreated(session)
  assert.equal(store.getSnapshot(), detached)
})

test('session refresh observes the committed echo, archive publishes once and restore clears the tombstone', t => {
  const { store, aggregate, seen } = connect(t)
  const refreshes: unknown[] = []
  t.after(chamberBridge.onRequestSessionListRefresh((id, reason, expected) => {
    refreshes.push([id, reason, expected, store.getSnapshot().session.one?.[0].sessionId])
  }))
  aggregate.workspaces = [row]
  chamberBridge.reportSessionCreated({ ...session, workspaceId: 'w' })
  assert.deepEqual(refreshes, [['one', 'create', 's', 's']])
  assert.equal(store.getSnapshot().session.one[0].path, row.path)
  chamberBridge.reportSessionRemoved(session)
  assert.equal(seen.length, 2)
  assert.deepEqual(seen[1].session, {})
  assert.equal(seen[1].archive.one[0].sessionId, 's')
  reportSessionRestored(session)
  assert.deepEqual(store.getSnapshot().archive, {})
})

test('fork attribution accepts a display hint from a cwd group but never its synthetic id', t => {
  const { store, aggregate } = connect(t)
  aggregate.workspaces = [{ ...row, synthetic: true, workspaceId: '__cwd__:/real' }]
  const fork = { ...session, parentSessionId: 's', sessionId: 'fork', blank: false }
  chamberBridge.reportSessionCreated(fork)
  assert.equal(store.getSnapshot().session.one[0].workspaceId, undefined)
  assert.equal(store.getSnapshot().session.one[0].path, '/real')
  chamberBridge.reportSessionCreated({ ...fork, workspaceId: 'missing', workingDirectory: '/checkout' })
  const pending = store.getSnapshot().session.one[0]
  assert.equal(pending.workspaceId, 'missing')
  assert.equal(pending.path, undefined)
  chamberBridge.reportSessionPlacementFailed(fork)
  assert.equal(store.getSnapshot().session.one[0].workingDirectory, undefined)
})

test('one push or retirement commits all affected ledgers once, preserving unrelated rows and no-op identity', t => {
  const { store, seen, aggregate } = connect(t)
  chamberBridge.reportWorkspaceCreated(workspace)
  chamberBridge.reportWorkspaceCreated({ ...workspace, sourceId: 'two' })
  chamberBridge.reportSessionCreated(session)
  chamberBridge.reportSessionRemoved({ ...session, sessionId: 'archived' })
  const other = store.getSnapshot().workspace.two
  aggregate.workspaces = [row]
  aggregate.archivedSessionIds = ['archived']
  const now = Date.now()
  store.reconcilePush(sourceId, aggregate, now)
  assert.equal(seen.length, 5)
  const after = store.getSnapshot()
  assert.equal(after.workspace.one, undefined)
  assert.equal(after.session.one, undefined)
  assert.ok(after.archive.one, 'unverified archive set cannot converge a tombstone')
  store.reconcilePush(sourceId, aggregate, now)
  store.retire(new Set(['missing']))
  assert.equal(store.getSnapshot(), after)
  store.reconcilePush(sourceId, { ...aggregate, archiveSetKnown: true }, now)
  assert.deepEqual(store.getSnapshot().archive, {})
  chamberBridge.reportWorkspaceCreated(workspace)
  chamberBridge.reportSessionCreated(session)
  store.retire(new Set([sourceId]))
  assert.equal(seen.length, 9)
  assert.equal(store.getSnapshot().workspace.two, other)
  assert.deepEqual(store.getSnapshot().session, {})
})

test('fallback pulls keep mounted membership, renew archive leases before expiry and sweep stale intents', t => {
  const { store, aggregate } = connect(t)
  chamberBridge.reportSessionCreated(session)
  aggregate.workspaces = [{ ...row, synthetic: true }]
  const before = store.getSnapshot()
  store.reconcilePull(sourceId, aggregate, true, Date.now())
  assert.equal(store.getSnapshot(), before)
  store.reconcilePull(sourceId, aggregate, false, Date.now())
  assert.deepEqual(store.getSnapshot().session, {})
  chamberBridge.reportSessionRemoved(session)
  chamberBridge.reportWorkspacePlacement(placement)
  const later = Date.now() + 3_600_000
  aggregate.sessions = [{ ...session, running: false }]
  store.reconcilePull(sourceId, aggregate, false, later)
  assert.equal(store.getSnapshot().archive.one[0].at, later)
  assert.deepEqual(store.getSnapshot().placement, {})
  store.reconcilePull(sourceId, { ...aggregate, sessions: [] }, false, later + 3_600_000)
  assert.deepEqual(store.getSnapshot().archive, {})
})

test('the App and its hooks keep ONE echo store, not per-ledger mirrors', () => {
  const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
  const app = read('../../src/App.tsx')
  assert.match(app, /const \[echoStore\] = useState\(createEchoStore\)/u,
    'the store is created once as the useState initializer (import + initializer = exactly two mentions)')
  assert.equal(app.match(/\bcreateEchoStore\b/gu)?.length, 2,
    'a second store anywhere (per-ledger mirror, ad-hoc call in the body) would raise this count')
  assert.match(app, /useSyncExternalStore\(echoStore\.subscribe, echoStore\.getSnapshot/u)
  assert.match(app, /echoStore\.retire\(retired\)/u)
  assert.doesNotMatch(app, /workspaceEchoRef|sessionEchoRef|sessionArchiveRef/, 'the mirrored refs must not come back')
  const bridge = read('../../src/app-hooks/use-bridge-subscriptions.ts')
  const aggregates = read('../../src/app-hooks/use-aggregate-refresh.ts')
  assert.match(bridge, /subscribeEchoEvents\(echoStore,/u)
  assert.match(bridge, /echoStore\.reconcilePush\(sourceId, snapshot, receivedAt\)/u)
  assert.match(aggregates, /echoStore\.reconcilePull\(instanceId, snapshot,/u)
  for (const file of [bridge, aggregates]) {
    assert.doesNotMatch(file, /workspaceEchoRef|sessionEchoRef|sessionArchiveRef/, 'the hooks must read the store, not a ref mirror')
  }
})
