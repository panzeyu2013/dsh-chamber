/**
 * `workspace/archiveAllSessions` (alpha.4) client extraction: both lists must be
 * string arrays; malformed values become `invalid-response`; the official
 * `workspace/sessions-active` refusal keeps its code for the UI to distinguish.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { archiveAllSessions } from '../src/workspace-mutations.ts'
import { InstanceRpcError } from '../src/instance-rpc-error.ts'
import { isWorkspaceSessionsActiveRefusal } from '../src/session-mutations.ts'

function clientReturning(result: unknown) {
  const calls: Array<{ endpoint: string; args: unknown; options: unknown }> = []
  return {
    calls,
    callUnary: async (endpoint: string, args: unknown, _signal?: AbortSignal, options?: unknown) => {
      calls.push({ endpoint, args, options })
      return result
    },
  }
}

test('archiveAllSessions extracts the complete and newly archived id lists', async () => {
  const client = clientReturning({
    ok: true,
    value: { archivedSessionIds: ['a', 'b'], newlyArchivedSessionIds: ['b'] },
  })
  const value = await archiveAllSessions(client as never, 'w1')
  assert.deepEqual(value, { archivedSessionIds: ['a', 'b'], newlyArchivedSessionIds: ['b'] })
  assert.deepEqual(client.calls, [{
    endpoint: 'workspace/archiveAllSessions', args: { request: { workspaceId: 'w1' } }, options: { mutation: true },
  }])
})

test('archiveAllSessions refuses malformed lists instead of fabricating a result', async () => {
  await assert.rejects(
    archiveAllSessions(clientReturning({ ok: true, value: { archivedSessionIds: ['a'] } }) as never, 'w1'),
    (error: unknown) => error instanceof InstanceRpcError && error.code === 'invalid-response',
  )
  await assert.rejects(
    archiveAllSessions(clientReturning({ ok: true, value: { archivedSessionIds: ['a', 42], newlyArchivedSessionIds: [] } }) as never, 'w1'),
    (error: unknown) => error instanceof InstanceRpcError && error.code === 'invalid-response',
  )
})

test('a workspace/sessions-active refusal keeps the official code for the UI', async () => {
  try {
    await archiveAllSessions(clientReturning({
      ok: false,
      error: { code: 'workspace/sessions-active', message: 'running', details: { sessions: [] } },
    }) as never, 'w1')
    assert.fail('expected a refusal')
  } catch (error) {
    assert.equal(isWorkspaceSessionsActiveRefusal(error), true)
  }
})
