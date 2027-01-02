import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deleteSelection } from '../../src/client/session-delete.ts'

test('the host decides the closure, one request per remaining selected root, serially', async () => {
  const calls: string[] = []
  const published: string[] = []
  let active = false
  const result = await deleteSelection(
    {
      retain: () => () => {},
      allowed: (id, archivedOnly) => archivedOnly && id !== 'restored',
      async remove(id) {
        assert.equal(active, false)
        active = true
        calls.push(id)
        await Promise.resolve()
        active = false
        return id === 'root' ? [id, 'side', 'agent'] : [id]
      },
      publish: ids => published.push(...ids),
    },
    ['root', 'restored', 'root', 'side', 'other'],
    true,
  )
  assert.deepEqual(calls, ['root', 'other'])
  assert.deepEqual(published, ['root', 'side', 'agent', 'other'])
  assert.equal(result.get('side'), 'deleted')
  assert.equal(result.get('restored'), 'changed')
})

test('partial failures, busy and missing are distinct, transport uncertainty never retries', async () => {
  const calls: string[] = []
  const result = await deleteSelection(
    {
      retain: () => () => {},
      allowed: () => true,
      async remove(id) {
        calls.push(id)
        if (id === 'offline') throw new Error('offline')
        if (id === 'bad') return []
        if (id === 'ok') return ['ok']
        throw { rpcError: { code: id } }
      },
      publish: () => {},
    },
    [
      'workspace/session-delete-failed',
      'workspace/session-delete-busy',
      'session/not-found',
      'offline',
      'gateway/internal',
      'gateway/carrier-lost',
      'gateway/cancelled',
      'bad',
      'ok',
    ],
    true,
  )
  assert.deepEqual(
    [...result.values()],
    ['failed', 'busy', 'deleted', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'deleted'],
  )
  assert.equal(calls.length, 9)
})
