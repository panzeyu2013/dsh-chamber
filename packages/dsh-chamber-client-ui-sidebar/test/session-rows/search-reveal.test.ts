/**
 * P1-3 search reveal: pure fold-target planning. Plain node, no DOM.
 * Run: node test/session-rows/search-reveal.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { revealFoldTargets } from '../../src/client/server-section-reveal.ts'
import { clearWorkspaceGitFlags, setWorkspaceGitFlag } from '@dsh-chamber/dsh-chamber-client-core/workspace-git-flags'

type Ws = { id: string; familyMainId?: string; sessions: { id: string }[] }
const server = (workspaces: Ws[], id = 'src') => ({ id, workspaces } as never)

test('normal workspace: target only', () => {
  const s = server([{ id: 'w1', sessions: [{ id: 's1' }] }])
  assert.deepEqual(revealFoldTargets(s, 's1', undefined), ['w1'])
})

test('checkout row: target + family main', () => {
  const s = server([
    { id: 'main', sessions: [] },
    { id: 'checkout', familyMainId: 'main', sessions: [{ id: 's1' }] },
  ])
  assert.deepEqual(revealFoldTargets(s, 's1', undefined), ['checkout', 'main'])
})

test('tree ancestors: checkout -> main -> parents', () => {
  const s = server([
    { id: 'root', sessions: [] },
    { id: 'main', familyMainId: undefined, sessions: [] },
    { id: 'checkout', familyMainId: 'main', sessions: [{ id: 's1' }] },
  ])
  const parents = new Map<string, string | undefined>([
    ['checkout', 'main'],
    ['main', 'root'],
    ['root', undefined],
  ])
  assert.deepEqual(revealFoldTargets(s, 's1', parents), ['checkout', 'main', 'root'])
})

test('missing target returns undefined', () => {
  const s = server([{ id: 'w1', sessions: [] }])
  assert.equal(revealFoldTargets(s, 'nope', undefined), undefined)
})

test('dedupes a checkout whose main is also a tree parent', () => {
  const s = server([{ id: 'checkout', familyMainId: 'main', sessions: [{ id: 's1' }] }])
  const parents = new Map<string, string | undefined>([['checkout', 'main'], ['main', undefined]])
  assert.deepEqual(revealFoldTargets(s, 's1', parents), ['checkout', 'main'])
})

test('a degenerate parent cycle terminates and still returns its nodes', () => {
  const s = server([{ id: 'a', sessions: [{ id: 's1' }] }])
  const parents = new Map<string, string | undefined>([['a', 'b'], ['b', 'a']])
  assert.deepEqual(new Set(revealFoldTargets(s, 's1', parents)), new Set(['a', 'b']))
})

test('a registered worktree uses the git flag main in default workspace mode', () => {
  const s = server([
    { id: 'main', sessions: [] },
    { id: 'wt', sessions: [{ id: 's1' }] },
  ])
  setWorkspaceGitFlag('src', 'wt', { isWorktree: true, isMain: false, mainWorkspaceId: 'main' })
  try {
    assert.deepEqual(revealFoldTargets(s, 's1', undefined), ['wt', 'main'])
  } finally {
    clearWorkspaceGitFlags('src')
  }
})
