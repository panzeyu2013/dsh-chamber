import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createConnectionRows } from '../../src/client/connection-rows.ts'
import type { SshInstanceSpec, SshStatusProjection } from '../../src/global.d.ts'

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
