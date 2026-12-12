/**
 * Remotes store contract (host/remotes-store.ts): ONE snapshot for the
 * authoritative instance list and the per-raw-id tunnel projections. Pins the
 * synchronous read (what the event callbacks used the render-time ref mirrors
 * for), the identity contract, and a source lock that those mirrors do not
 * come back.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { createRemotesStore, transportRecovered } from '../../src/host/remotes-store.ts'
import { appWiringFrame } from '../support/wiring-sources.ts'
import type { SshInstanceSpec, SshStatusProjection } from '../../src/global.d.ts'

const spec = (id: string): SshInstanceSpec => ({
  id,
  label: id,
  kind: 'dsh',
  transport: 'ssh',
  host: '127.0.0.1',
  user: null,
  sshPort: null,
  remotePort: 22,
  serviceName: null,
  remoteDshHome: null,
  sourceFingerprint: 'fp',
  insecureHttp: false,
})

const projection = (phase: SshStatusProjection['phase']): SshStatusProjection => ({
  kind: 'dsh',
  transport: 'ssh',
  insecureHttp: false,
  phase,
  localPort: null,
  transportSocket: 'tcp',
  sshPort: null,
  remotePort: 22,
  remoteDshHome: null,
  retryAttempt: 0,
  requiresUserAction: false,
  userActionKind: null,
  serviceActive: null,
  logSummary: '',
})

test('a fresh store is an empty registry', () => {
  assert.deepEqual(createRemotesStore().getSnapshot(), { instances: [], status: {} })
})

test('setInstances/setStatus are visible to the synchronous read', () => {
  const store = createRemotesStore()
  const list = [spec('a')]
  store.setInstances(list)
  assert.equal(store.getSnapshot().instances, list)
  store.setStatus(prev => ({ ...prev, a: projection('ready') }))
  assert.equal(store.getSnapshot().status.a?.phase, 'ready', 'the event-side read sees the push immediately')
})

test('identity-preserving writes stay silent, real changes notify once', () => {
  const store = createRemotesStore()
  const list = [spec('a')]
  store.setInstances(list)
  let notifications = 0
  store.subscribe(() => { notifications += 1 })
  store.setInstances(list)
  store.setStatus(prev => prev)
  assert.equal(notifications, 0, 'same list / same table is not a change')
  store.setStatus(prev => ({ ...prev, a: projection('connecting') }))
  assert.equal(notifications, 1)
})

test('push and pull publish only newer snapshots of the live transport', () => {
  const store = createRemotesStore({ instances: [{ ...spec('a'), statusOwner: 'owner' }] })
  const source = { id: 'a', live: new Set(['dsh-a']), ownerHeld: true }
  const update = (revision: number, phase: SshStatusProjection['phase']) => ({
    ...projection(phase), order: { owner: 'owner', revision },
  })
  let notifications = 0
  store.subscribe(() => { notifications++ })
  const down = update(1, 'degraded')
  const ready = update(2, 'ready')
  assert.equal(store.receiveStatus({ ...source, projection: down }), true)
  assert.equal(store.receiveStatus({ ...source, projection: ready, ownerHeld: false }), false)
  assert.equal(store.receiveStatus({ ...source, projection: { ...ready, transport: 'http' } }), false)
  assert.equal(store.getSnapshot().status.a, down)
  assert.equal(store.receiveStatus({ ...source, projection: ready, expectedSourceId: 'dsh-a' }), true)
  assert.equal(store.receiveStatus({ ...source, projection: { ...ready } }), false)
  assert.equal(store.receiveStatus({ ...source, projection: down }), false)
  assert.equal(store.getSnapshot().status.a, ready)
  assert.equal(notifications, 2)
})

test('timing attributes recovery only to fresh evidence of the same source', () => {
  const ready = projection('ready')
  const down: SshStatusProjection = { ...ready, link: { state: 'down', linkEpoch: 1 } }
  const verified: SshStatusProjection = { ...ready, link: { state: 'healthy', linkEpoch: 1, verifiedAt: 100 } }
  assert.equal(transportRecovered(undefined, ready), false)
  assert.equal(transportRecovered(down, ready), true)
  assert.equal(transportRecovered(ready, verified), true)
  assert.equal(transportRecovered(verified, { ...verified }), false)
  assert.equal(transportRecovered(verified, { ...ready, link: { state: 'healthy', linkEpoch: 2 } }), true)
  assert.equal(transportRecovered(down, { ...ready, link: { state: 'suspect', linkEpoch: 2 } }), false)
  assert.equal(transportRecovered(down, { ...verified, order: { owner: 'new', revision: 1 } }), false)
})

test('same-id replacement or a restarted sidecar retires the old status before any subscriber reads the roster', () => {
  const source = { id: 'a', live: new Set(['dsh-a']), ownerHeld: true }
  const row = spec('a')
  const store = createRemotesStore({ instances: [{ ...row, statusOwner: 'old' }] })
  const update = (owner: string, revision: number, phase: SshStatusProjection['phase']) =>
    store.receiveStatus({ ...source, projection: { ...projection(phase), order: { owner, revision } } })
  update('old', 21, 'ready')
  let notifications = 0
  store.subscribe(() => {
    const snapshot = store.getSnapshot()
    const status = snapshot.status.a
    assert.ok(!status || status.order?.owner === snapshot.instances[0]?.statusOwner)
    notifications++
  })
  store.setInstances([{ ...row, statusOwner: 'new' }])
  assert.equal(store.getSnapshot().status.a, undefined)
  update('old', 25, 'ready')
  store.receiveStatus({ ...source, projection: projection('ready') })
  assert.equal(store.getSnapshot().status.a, undefined, 'a delayed push or unstamped reply cannot restore stale status')
  update('new', 1, 'connecting')
  update('new', 3, 'ready')
  update('new', 2, 'degraded')
  update('new', 3, 'ready')
  assert.equal(notifications, 3, 'the new roster, connecting and ready each publish once')
  assert.equal(store.getSnapshot().status.a?.phase, 'ready')
})

test('the App and the bridge hook keep ONE remotes store, not ref mirrors', () => {
  const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
  // The store is created in app-hooks/use-app-registry.ts now; the enumerated frame
  // (App + every app-hook) is the wiring surface the lock reads.
  const app = appWiringFrame().text
  assert.match(app, /createRemotesStore/, 'one store instance')
  assert.match(app, /remotesStore\.getSnapshot\(\)/, 'event-side reads go through the store snapshot')
  for (const file of [app, read('../../src/app-hooks/use-bridge-subscriptions.ts')]) {
    assert.doesNotMatch(file, /remoteInstancesRef|remoteStatusRef|setRemoteInstances|setRemoteStatus/,
      'the render-time ref mirrors and their setters must not come back')
  }
})

test('a roster installs rows with statuses atomically and a stale sample leaves the newer snapshot untouched', () => {
  const store = createRemotesStore()
  const row = { ...spec('a'), statusOwner: 'owner' }
  const status = { ...projection('ready'), order: { owner: 'owner', revision: 3 } }
  const seen: unknown[] = []
  store.subscribe(() => { seen.push(store.getSnapshot().status.a) })
  store.setInstances([row], { a: status })
  const installed = store.getSnapshot()
  store.setInstances([row], { a: { ...projection('error'), order: { owner: 'owner', revision: 2 } } })
  assert.equal(store.getSnapshot(), installed)
  assert.equal(store.getSnapshot().status.a, status)
  store.setInstances([{ ...row, statusOwner: 'replacement' }], { a: status })
  assert.deepEqual(seen, [status, undefined])
})

const ordered = (owner: string, revision: number, phase: SshStatusProjection['phase'] = 'ready') =>
  ({ ...projection(phase), order: { owner, revision } })

test('a ready push between snapshot capture and first installation publishes with its row, once', () => {
  const store = createRemotesStore()
  const input = { id: 'a', live: new Set(['local']), push: true, ownerHeld: true } as const
  const phases: unknown[] = []
  store.subscribe(() => phases.push(store.getSnapshot().status.a?.phase))
  const finish = store.beginRosterRead()
  const ready = ordered('new', 3)
  assert.equal(store.receiveStatus({ ...input, projection: ready }), false)
  store.receiveStatus({ ...input, projection: ordered('new', 2, 'connecting') })
  store.receiveStatus({ ...input, projection: ordered('retired', 21, 'error') })
  assert.deepEqual(store.getSnapshot(), { instances: [], status: {} })
  store.setInstances([{ ...spec('a'), statusOwner: 'new' }], { a: ordered('new', 2, 'connecting') })
  finish()
  assert.deepEqual(phases, ['ready'])
  assert.equal(store.getSnapshot().status.a, ready)
})

test('a new transport replaces its predecessor without publishing the older sampled phase', () => {
  const store = createRemotesStore()
  const input = { id: 'a', live: new Set(['dsh-a']), push: true, ownerHeld: true } as const
  store.setInstances([{ ...spec('a'), statusOwner: 'old' }], { a: ordered('old', 20) })
  const finish = store.beginRosterRead()
  store.receiveStatus({ ...input, projection: ordered('new', 2) })
  assert.equal(store.getSnapshot().status.a?.order?.owner, 'old')
  const later = ordered('new', 3, 'idle')
  store.setInstances([{ ...spec('a'), statusOwner: 'new' }], { a: later })
  finish()
  assert.equal(store.getSnapshot().status.a, later, 'a later manual disconnect wins over a delayed ready')
})

test('failed, superseded or unrelated reads cannot carry a push into another source', () => {
  const input = { id: 'a', live: new Set<string>(), push: true, ownerHeld: true } as const
  const store = createRemotesStore()
  const rows = [{ ...spec('a'), statusOwner: 'owner' }]
  const failed = store.beginRosterRead()
  store.receiveStatus({ ...input, projection: ordered('owner', 50) })
  failed()
  const first = store.beginRosterRead()
  store.receiveStatus({ ...input, projection: ordered('owner', 49) })
  const second = store.beginRosterRead()
  first()
  const ready = ordered('owner', 4)
  store.receiveStatus({ ...input, projection: ready })
  store.setInstances(rows, { a: null })
  second()
  assert.equal(store.getSnapshot().status.a, ready)
  store.setInstances([])
  const end = store.beginRosterRead()
  for (const invalid of [
    { id: 'other', projection: ordered('owner', 6) },
    { projection: { ...ordered('owner', 7), transport: 'http' as const } },
    { projection: ordered('owner', 8), ownerHeld: false },
    { projection: ordered('owner', 9), push: undefined },
    { projection: ordered('owner', Infinity) },
    { projection: projection('ready') },
  ]) store.receiveStatus({ ...input, ...invalid })
  store.setInstances(rows, { a: null })
  end()
  assert.deepEqual(store.getSnapshot().status, {})
})

test('resume reads preserve the gateway probe owner across fresh copies and newer status samples', () => {
  const row: SshInstanceSpec = { ...spec('g'), kind: 'gateway', statusOwner: 'owner' }
  const status: SshStatusProjection = { ...projection('ready'), kind: 'gateway', order: { owner: 'owner', revision: 1 } }
  const store = createRemotesStore()
  store.setInstances([row, spec('b')], { g: status })
  const initial = store.getSnapshot()
  const seen: unknown[] = []
  store.subscribe(() => { seen.push(store.getSnapshot()) })
  const fresh = () => structuredClone(initial.instances)
  store.setInstances(fresh(), { g: structuredClone(status) })
  assert.equal(store.getSnapshot(), initial)
  assert.deepEqual(seen, [])
  const newer = { ...status, order: { owner: 'owner', revision: 2 } }
  store.setInstances(fresh(), { g: newer })
  assert.equal(store.getSnapshot().instances, initial.instances)
  assert.equal(store.getSnapshot().status.g, newer)
  assert.equal(seen.length, 1)

  for (const rows of [
    fresh().reverse(), fresh(), [{ ...row, label: 'renamed' }, spec('b')],
    [{ ...row, label: 'renamed', tokenSet: true }, spec('b')],
    [{ ...row, label: 'renamed', passwordSet: true }, spec('b')],
    [{ ...row, label: 'renamed', passwordSet: true, sourceFingerprint: 'replacement' }, spec('b')],
    [row], [],
  ]) {
    const prior = store.getSnapshot()
    store.setInstances(rows)
    assert.notEqual(store.getSnapshot(), prior)
    assert.deepEqual(store.getSnapshot().instances, rows)
  }
  assert.deepEqual(store.getSnapshot().status, {})
})

test('an accepted single status identifies its source, bulk writes never narrow a notification', () => {
  const row = { ...spec('a'), statusOwner: 'owner' }
  const remotes = createRemotesStore({ instances: [row] })
  const changes: Array<string | undefined> = []
  const stop = remotes.subscribe(source => { changes.push(source) })
  const push = {
    id: row.id, live: new Set(['dsh-a']), ownerHeld: true,
    projection: { ...projection('ready'), order: { owner: 'owner', revision: 1 } },
  }
  assert.equal(remotes.receiveStatus(push), true)
  assert.equal(remotes.receiveStatus(push), false)
  remotes.setStatus(() => ({}))
  remotes.setInstances([{ ...row, kind: 'gateway' }])
  assert.equal(remotes.receiveStatus(push), false)
  assert.equal(remotes.receiveStatus({
    ...push, live: new Set(['gateway-a']), projection: { ...push.projection, kind: 'gateway' },
  }), true)
  stop()
  remotes.setInstances([])
  assert.deepEqual(changes, ['dsh-a', undefined, undefined, 'gateway-a'])
})
