import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createConnectionRows, loadConnectionSnapshot } from '../../src/client/connection-rows.ts'
import type { DesktopSshSurface, SshInstanceSpec, SshStatusProjection } from '../../src/global.d.ts'

test('one roster call supplies ordered rows and SSH capability, including an explicit unsupported value', async () => {
  for (const sshPasswordSupported of [true, false]) {
    const snapshot = { version: 1, instances: [], status: {} }
    let calls = 0
    const bridge = {
      rosterSnapshot: async () => {
        calls++
        return { degraded: false, rosterIncomplete: false, sshPasswordSupported, snapshot }
      },
      instances_get() { throw new Error('unexpected second query') },
    } as unknown as DesktopSshSurface
    assert.deepEqual(await loadConnectionSnapshot(bridge), { ...snapshot, sshPasswordSupported })
    assert.equal(calls, 1)
  }
  const legacy = { instances_get: async () => [] } as unknown as DesktopSshSurface
  assert.equal((await loadConnectionSnapshot(legacy)).sshPasswordSupported, undefined)
})

test('settings accepts current roster reads and merges operation replies and pushes by owner and revision', () => {
  const rows = createConnectionRows()
  const first = rows.beginRead()
  const second = rows.beginRead()
  assert.equal(rows.current(first), false)
  assert.equal(rows.current(second), true)
  const row = (owner: string): SshInstanceSpec => ({
    id: 'alpha', sourceFingerprint: 'same-logical-source', kind: 'dsh', transport: 'ssh', statusOwner: owner,
  } as SshInstanceSpec)
  const status = (owner: string, revision: number): SshStatusProjection => ({
    order: { owner, revision }, phase: 'ready', kind: 'dsh', transport: 'ssh',
  } as SshStatusProjection)
  const original = row('old')
  rows.setInstances([original])
  assert.equal(rows.publish('alpha', status('old', 9)), true)
  rows.setInstances([row('new')])
  assert.equal(rows.getSnapshot().statuses.alpha, undefined)
  assert.equal(rows.owns(original), false)
  assert.equal(rows.publish('alpha', status('old', 10)), false)
  assert.equal(rows.publish('alpha', status('new', 2)), true)
  assert.equal(rows.publish('alpha', status('new', 1)), false)
  assert.equal(rows.publish('alpha', status('new', 2)), false)
  assert.equal(rows.getSnapshot().statuses.alpha?.order?.revision, 2)
})
