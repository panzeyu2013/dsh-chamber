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

import { createRemotesStore } from '../../src/host/remotes-store.ts'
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

test('the status writer returns the ready edge exactly once across pull and push', () => {
  const store = createRemotesStore({ instances: [spec('a')] })
  const source = { id: 'a', live: new Set(['dsh-a']), ownerHeld: true }
  const ready = projection('ready')
  // The first ready observation builds the baseline. It has no earlier failure to recover from.
  assert.equal(store.receiveStatus({ ...source, projection: ready }), undefined)
  const down: SshStatusProjection = { ...ready, link: { state: 'down', linkEpoch: 1 } }
  assert.equal(store.receiveStatus({ ...source, projection: down }), undefined)

  assert.equal(store.receiveStatus({ ...source, projection: ready, ownerHeld: false }), undefined)
  assert.equal(store.receiveStatus({ ...source, projection: { ...ready, transport: 'http' } }), undefined)
  assert.equal(store.getSnapshot().status.a, down, 'rejected observations cannot erase the edge')

  assert.equal(store.receiveStatus({ ...source, projection: ready, expectedSourceId: 'dsh-a' }), 'dsh-a',
    'a status read can observe recovery before the bridge push')
  assert.equal(store.receiveStatus({ ...source, projection: { ...ready } }), undefined,
    'the subsequent push sees the ready baseline')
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
