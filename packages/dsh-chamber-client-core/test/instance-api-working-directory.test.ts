/**
 * unary workingDirectory extraction (design 08 / P0-2): `session/list`
 * carries the alpha.2 projection in `projections.values`, and the unary row
 * must expose it (SPARSE) so cold/unmounted sources place sessions identically
 * to the mounted producer.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fetchInstanceSnapshot } from '../src/instance-api.ts'
import { findReusableBlankSession, projectInstanceSnapshot } from '../src/derive.ts'

function summary(overrides: Record<string, unknown>): Record<string, unknown> {
  return { sessionId: 's1', updatedAt: 100, running: false, blank: false, ...overrides }
}

function listClient(items: readonly unknown[]) {
  return { session: { list: async () => ({ ok: true as const, value: { items } }) } }
}

test('a rewind replacement stays visible in both snapshot paths and cannot become a reusable draft', async () => {
  const origins = ['subagent', 'side', 'rewind'] as const
  const pulled = await fetchInstanceSnapshot(listClient(origins.map(origin =>
    summary({ sessionId: origin, cwd: '/repo', origin, parentSessionId: 'source' }))) as never)
  const mounted = projectInstanceSnapshot(
    { state: 'idle', phase: 'ready', archivedSessionIds: ['source'] },
    { phase: 'ready', ids: origins, byId: Object.fromEntries(origins.map(origin =>
      [origin, { id: origin, origin, cwd: '/repo', parentId: 'source' }])) },
  )
  assert.ok(mounted)
  for (const snapshot of [pulled, mounted]) {
    assert.deepEqual(snapshot.sessions.map(({ sessionId, origin, parentSessionId }) =>
      [sessionId, origin, parentSessionId]), [['rewind', 'rewind', 'source']])
    const { parentSessionId: _, ...row } = snapshot.sessions[0]!
    assert.equal(findReusableBlankSession(
      { path: '/repo', sessionIds: ['rewind'] }, [{ ...row, blank: true }], new Set(),
    ), undefined, 'even a sparse listing with no parent id must preserve the fork')
  }
})

test('fetchInstanceSnapshot carries projections.values.workingDirectory (sparse, non-empty strings only)', async () => {
  const snapshot = await fetchInstanceSnapshot(listClient([
    summary({ sessionId: 'projected', cwd: '/repo', projections: { values: { workingDirectory: '/repo/.agents/worktrees/feat' } } }),
    summary({ sessionId: 'empty', cwd: '/repo', projections: { values: { workingDirectory: '' } } }),
    summary({ sessionId: 'number', cwd: '/repo', projections: { values: { workingDirectory: 42 } } }),
    summary({ sessionId: 'absent', cwd: '/repo', projections: { values: {} } }),
    summary({ sessionId: 'no-projections', cwd: '/repo' }),
  ]) as never)
  const byId = new Map(snapshot.sessions.map(row => [row.sessionId, row]))
  assert.equal(byId.get('projected')?.workingDirectory, '/repo/.agents/worktrees/feat')
  assert.equal(byId.get('projected')?.cwd, '/repo', 'the header cwd fact is kept')
  for (const id of ['empty', 'number', 'absent', 'no-projections']) {
    assert.equal(byId.get(id)?.workingDirectory, undefined, `${id} must stay sparse (no fabricated fact)`)
  }
  // No workingDirectory is synthesized by the cwd-derived workspace groups.
  assert.deepEqual(snapshot.workspaces.map(row => row.workspaceId), ['__cwd__:/repo'])
})
